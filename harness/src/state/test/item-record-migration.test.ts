/**
 * The migration that keeps one item for each file. The database stops at the migration before this one, then plain SQL
 * writes a row of each kind of the last release, then a host start applies the rest, and the accessors read the rows.
 *
 * The test runs in a database of its own, with the system tables of the DBOS engine: the migration cancels and deletes
 * workflows there.
 */

import { allMigrations } from "@dbos-inc/dbos-sdk/internal/sysdb_migrations/internal/migrations";
import { runSysMigrationsPg } from "@dbos-inc/dbos-sdk/internal/sysdb_migrations/migration_runner";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Kysely, PostgresDialect } from "kysely";
import { Migrator } from "kysely/migration";
import type { Pool } from "pg";

import { createDbosLedgerSeeder, type DbosLedgerSeeder } from "../../__tests__/setup/dbos-ledger.js";
import { newDatabase, workflowStatuses, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { errorOf } from "../../lib/thrown.js";
import { textOf } from "../../lib/unknown-text.js";
import { searchFiles } from "../file-search.js";
import { initCortexState } from "../init.js";
import { readListedPage, upsertListedFiles } from "../listed-files.js";
import { pathsOfRuns, queryAnalysisArtifacts, queryArtifactPage, queryStepTemplateArtifacts } from "../outputs.js";
import { cortexMigrations } from "../migrations/index.js";
import { migrateTo } from "./migration-replay.js";

const PREVIOUS = "20261222150000_guard_the_leases_with_an_object";
const MIGRATION = "20261223120000_keep_one_item_for_each_file";

let own: OwnDatabase;
let pool: Pool;

async function migrateToTheLastRelease(): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        const migrator = new Migrator({
            db,
            provider: { getMigrations: () => Promise.resolve(cortexMigrations(createNoopLogger())) },
            migrationTableName: "cortex_migration",
            migrationLockTableName: "cortex_migration_lock",
        });
        const { error } = await migrator.migrateTo(PREVIOUS);
        if (error !== undefined) throw errorOf(error) ?? new Error(textOf(error));
    } finally {
        await db.destroy();
    }
}

/** The system tables of the engine, as the SDK makes them. `before` stops at the layout of an earlier SDK. */
async function makeEngineTables(before?: string): Promise<void> {
    const all = allMigrations("dbos");
    const end = before === undefined ? all.length : all.findIndex((migration) => migration.name === before);
    if (end < 0) throw new Error(`the SDK has no migration ${String(before)}`);
    const client = await pool.connect();
    try {
        await runSysMigrationsPg(client, all.slice(0, end), "dbos", { onWarn: () => undefined });
    } finally {
        client.release();
    }
}

const VECTOR = "[1,0,0]";

/** The rows of the last release: one of each kind that its tables hold. */
async function writeRowsOfTheLastRelease(): Promise<void> {
    await pool.query(`
        INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, owner_id, file_type, artifact_id, file_id, created_at, template)
        VALUES
          ('a1', 'runs/r1/de/output/de.csv', 'sha256:de', 100, 'step_output', 'de', 'r1', 'run', NULL, 'output', 'art-1', 'file-1', '2026-12-01T10:00:00.000Z', NULL),
          ('a1', 'runs/r1/de/scripts/de.py', 'sha256:py', 10, 'step_output', 'de', 'r1', 'run', NULL, 'script', 'art-2', NULL, '2026-12-01T10:00:01.000Z',
             '{"template":"tpl@1","label":"DE"}'),
          ('a1', 'runs/r1/de/figures/plot.png', 'sha256:png', 20, 'step_output', 'de', 'r1', 'run', NULL, NULL, NULL, NULL, '2026-12-01T10:00:02.000Z', NULL),
          ('a1', 'runs/r1/de/output/summary.md', 'sha256:sum', 30, 'step_summary', 'de', 'r1', 'run', NULL, 'output', NULL, NULL, '2026-12-01T10:00:03.000Z', NULL),
          ('a1', 'conversation-sessions/t1/derived/top.csv', 'sha256:top', 40, 'step_output', NULL, NULL, 'thread', 't1', NULL, NULL, NULL, '2026-12-01T11:00:00.000Z', NULL),
          ('a1', 'notes/summary.md', 'sha256:notes', 50, 'step_output', NULL, NULL, 'analysis', NULL, NULL, NULL, NULL, '2026-12-01T12:00:00.000Z', NULL),
          ('a1', 'data/inputs/f1/counts.csv', 'sha256:in', 60, 'input', NULL, NULL, 'analysis', NULL, NULL, NULL, NULL, '2026-12-01T09:00:00.000Z', NULL),
          ('a2', 'runs/r9/s1/output/unindexed.csv', 'sha256:u', 70, 'step_output', 's1', 'r9', 'run', NULL, 'output', NULL, NULL, '2026-12-01T13:00:00.000Z', NULL)`);
    await pool.query("INSERT INTO cortex_file_index_projects (analysis_id, project_id, index_generation) VALUES ('a1', 'p1', 0)");
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status, completed_at, index_generation) VALUES ('d1', 'completed', now(), 7)");
    await pool.query("SELECT setval('cortex_file_index_generation', 7)");
    await pool.query(
        `INSERT INTO cortex_file_index (analysis_id, type, entry, owner_kind, run_id, step_id, step_title, description, data_type, format, size_bytes, columns, details, embedding)
         VALUES
          ('a1', 'output', 'runs/r1/de/output/de.csv', 'run', 'r1', 'de', 'Differential expression', 'the genes Watch out: log2', 'result-table', 'csv', 100, '{gene,padj}', NULL, $1),
          ('a1', 'output', 'runs/r1/de/figures/plot.png', 'run', 'r1', 'de', 'Differential expression', '', 'figure', 'png', 20, NULL, '{"memberOf":"runs/r1/de/g-plots"}', $1),
          ('a1', 'output', 'runs/r1/de/scripts/de.py', 'run', 'r1', 'de', 'Differential expression', 'an old script', 'script', 'py', 10, NULL, NULL, $1),
          ('a1', 'output', 'conversation-sessions/t1/derived/top.csv', 'thread', NULL, NULL, NULL, '', 'output', 'csv', 40, '{symbol}', NULL, $1),
          ('a1', 'output', 'runs/r1/de/output/never-registered.csv', 'run', 'r1', 'de', 'Differential expression', 'no ledger row', 'result-table', 'csv', 1, NULL, NULL, $1),
          ('a1', 'output-group', 'runs/r1/de/g-plots', 'run', 'r1', 'de', 'Differential expression',
             'plots: volcano plots (12 files, runs/r1/de/output/figures/{gene}.png)', 'figure', NULL, NULL, NULL,
             '{"name":"plots","pathPattern":"runs/r1/de/output/figures/{gene}.png","count":12}', $1),
          ('a1', 'summary', 'runs/r1/de/output/summary.md', 'run', 'r1', 'de', 'Differential expression', '# What the step found', NULL, 'md', 30, NULL, NULL, $1),
          ('a1', 'synthesis', 'runs/r1/synthesis.json', 'run', 'r1', NULL, NULL, 'what the run found', NULL, 'json', NULL, NULL, NULL, $1),
          ('a1', 'input', 'data/inputs/f1/counts.csv', 'analysis', NULL, NULL, NULL, 'an input note', 'count-matrix', 'csv', 60, NULL, NULL, $1),
          ('a1', 'input-group', 'group/raw', NULL, NULL, NULL, NULL, 'raw files', NULL, NULL, NULL, NULL, '{"name":"raw"}', $1)`,
        [VECTOR],
    );
    await pool.query(
        `INSERT INTO cortex_file_index (index_root_id, type, entry, description, embedding) VALUES ('d1', 'input-group', 'group/drive', 'drive files', $1)`,
        [VECTOR],
    );
    await pool.query(
        `INSERT INTO cortex_index_root_files (index_root_id, path, version_tag, size_bytes, sha256, staged_at)
         VALUES ('d1', 'raw/a.csv', 'v1', 1, repeat('a', 64), now())`,
    );
    await pool.query(
        `INSERT INTO cortex_downloads (index_root_id, path, sha256, request_key, request_path, request_files, source, analysis_id)
         VALUES ('d1', 'raw/a.csv', repeat('a', 64), 'url:x', 'raw', 1, '{"kind":"url","url":"https://example.org/a"}', 'a1')`,
    );
    await pool.query(
        `INSERT INTO cortex_analysis_state (analysis_id, status, data_profile_status, seed_input_count, data_profile_completed_at, data_profile_result, created_at, updated_at)
         VALUES ('a1', 'idle', 'completed', 2, '2026-12-01T00:00:00.000Z', '{}', '2026-12-01T00:00:00.000Z', '2026-12-01T00:00:00.000Z')`,
    );
    await pool.query(`CREATE TABLE search_a1 (id SERIAL PRIMARY KEY, vector_id TEXT UNIQUE NOT NULL, embedding vector(3), metadata JSONB DEFAULT '{}'::jsonb)`);
    await pool.query("CREATE INDEX search_a1_vector_idx ON search_a1 USING hnsw (embedding vector_cosine_ops)");
    await pool.query("CREATE TABLE search_terms (id SERIAL PRIMARY KEY, term TEXT)");
    await pool.query(`
        INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, owner_workflow_id, work_kind, work_id, requested, state)
        VALUES ('lease-a1', 'a1-key', 'a1', 'work-a1', 'profile', 'a1', '{}', 'released')`);
}

/** The workflows of the profiles of the last release, and the workflows of a lease. */
async function writeWorkflows(): Promise<void> {
    await pool.query(`
        INSERT INTO dbos.workflow_status (workflow_uuid, status, name, parent_workflow_id) VALUES
          ('dataprofile:a1:1', 'ENQUEUED', 'data-profile', NULL),
          ('indexrootprofile:d1:1', 'DELAYED', 'index-root-profile', NULL),
          ('lease-a1', 'SUCCESS', 'release', NULL),
          ('profile-child', 'PENDING', 'data-profile', 'lease-a1'),
          ('other-kind', 'PENDING', 'chat-turn', 'lease-a1')`);
}

async function tables(): Promise<string[]> {
    const { rows } = await pool.query<{ relname: string }>(
        "SELECT relname FROM pg_class WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'S') ORDER BY 1",
    );
    return rows.map((row) => row.relname);
}

/** The moves of `a1`, an analysis of this schema, and the move of an analysis of another schema on the same engine. */
const OWN_MOVES = ["file-index-move:a1:1", "file-index-move:a1:2"];
const OTHER_MOVE = "file-index-move:elsewhere:1";

async function writeMoves(ledger: DbosLedgerSeeder): Promise<void> {
    for (const id of [...OWN_MOVES, OTHER_MOVE]) await ledger.seedWorkflow(id);
    await pool.query("UPDATE dbos.workflow_status SET name = 'file-index-move'");
    await pool.query("UPDATE dbos.workflow_status SET status = 'SUCCESS' WHERE workflow_uuid = $1", [OWN_MOVES[0]]);
}

beforeEach(async () => {
    own = await newDatabase();
    pool = own.pool;
    await pool.query("CREATE EXTENSION vector");
    await makeEngineTables();
    await migrateToTheLastRelease();
});

afterEach(async () => {
    await own.drop();
});

describe("the migration that keeps one item for each file", () => {
    beforeEach(async () => {
        await writeRowsOfTheLastRelease();
        await writeWorkflows();
    });

    it("copies each ledger row but an input into an item, with the facts of its index row", async () => {
        await initCortexState(pool);

        const page = (await queryArtifactPage(pool, "a1", { sort: "path", limit: 50, offset: 0 }))._unsafeUnwrap();
        const [syntheses, others] = [true, false].map((is) => page.entries.filter(({ role }) => (role === "synthesis") === is));
        expect(syntheses).toMatchObject([{ path: "runs/r1/synthesis.json", ownerKind: "run", runId: "r1", stepId: null, size: null }]);
        expect(others?.map((entry) => [entry.path, entry.role, entry.ownerKind, entry.fileType, entry.size, entry.createdAt])).toEqual([
            ["conversation-sessions/t1/derived/top.csv", "step_output", "thread", null, 40, "2026-12-01T11:00:00.000Z"],
            ["notes/summary.md", "step_output", "analysis", null, 50, "2026-12-01T12:00:00.000Z"],
            ["runs/r1/de/figures/plot.png", "step_output", "run", "figure", 20, "2026-12-01T10:00:02.000Z"],
            ["runs/r1/de/output/de.csv", "step_output", "run", "output", 100, "2026-12-01T10:00:00.000Z"],
            ["runs/r1/de/output/summary.md", "step_summary", "run", "output", 30, "2026-12-01T10:00:03.000Z"],
            ["runs/r1/de/scripts/de.py", "step_output", "run", "script", 10, "2026-12-01T10:00:01.000Z"],
        ]);
        const { rows } = await pool.query<{
            path: string;
            origin: string;
            format: string | null;
            columns: string[] | null;
            step_title: string | null;
            group_key: string | null;
            stored_version: string | null;
            file_key: string | null;
            artifact_id: string | null;
        }>(
            `SELECT path, origin, format, columns, step_title, group_key, stored_version, file_key, artifact_id
             FROM cortex_outputs WHERE analysis_id = 'a1' ORDER BY path`,
        );
        expect(rows.every((row) => row.stored_version === null)).toBe(true);
        expect(rows.filter((row) => row.artifact_id !== null).map((row) => [row.artifact_id, row.file_key])).toEqual([
            ["art-1", "file-1"],
            ["art-2", null],
        ]);
        expect(rows.map((row) => [row.path, row.origin, row.format, row.columns, row.step_title, row.group_key])).toEqual([
            ["conversation-sessions/t1/derived/top.csv", "thread", "csv", ["symbol"], null, null],
            ["notes/summary.md", "analysis", "md", null, null, null],
            ["runs/r1/de/figures/plot.png", "step", "png", null, "Differential expression", "runs/r1/de/g-plots"],
            ["runs/r1/de/output/de.csv", "step", "csv", ["gene", "padj"], "Differential expression", null],
            ["runs/r1/de/output/summary.md", "step", "md", null, "Differential expression", null],
            ["runs/r1/de/scripts/de.py", "step", "py", null, "Differential expression", null],
            ["runs/r1/synthesis.json", "run", "json", null, null, null],
        ]);
        expect((await queryAnalysisArtifacts(pool, "a2"))._unsafeUnwrap()).toEqual([
            { path: "runs/r9/s1/output/unindexed.csv", hash: "sha256:u", fileType: "output" },
        ]);
        expect((await pool.query("SELECT step_title, format FROM cortex_outputs WHERE analysis_id = 'a2'")).rows).toEqual([
            { step_title: "s1", format: "csv" },
        ]);
        expect((await queryStepTemplateArtifacts(pool, "a1", "r1", "de"))._unsafeUnwrap().map((row) => row.path)).toEqual(["runs/r1/de/scripts/de.py"]);
        expect((await pathsOfRuns(pool, "a1", [{ runId: "r1", stepId: null }]))._unsafeUnwrap().length).toBe(5);
        expect((await readListedPage(pool, "d1", null))._unsafeUnwrap()).toEqual([]);
    });

    it("copies the notes of the outputs, the summaries, the syntheses, and the groups, with their embeddings", async () => {
        await initCortexState(pool);

        const { rows: notes } = await pool.query<{
            target: string;
            path: string | null;
            file_key: string | null;
            words: string;
            kind: string | null;
            embedding: string | null;
        }>(
            `SELECT target, path, file_key, words, kind, embedding::text AS embedding
             FROM cortex_file_notes ORDER BY path NULLS FIRST`,
        );
        expect(notes).toEqual([
            { target: "item", path: null, file_key: "file-1", words: "the genes Watch out: log2", kind: "result-table", embedding: VECTOR },
            { target: "text", path: "runs/r1/de/output/summary.md", file_key: null, words: "# What the step found", kind: null, embedding: VECTOR },
            { target: "item", path: "runs/r1/de/scripts/de.py", file_key: null, words: "an old script", kind: "other", embedding: VECTOR },
            { target: "text", path: "runs/r1/synthesis.json", file_key: null, words: "what the run found", kind: null, embedding: VECTOR },
        ]);
        const { rows: groups } = await pool.query(
            `SELECT key, words, kind, name, pattern, files, run_id, step_title, generation, embedding::text AS embedding FROM cortex_group_notes`,
        );
        expect(groups).toEqual([
            {
                key: "runs/r1/de/g-plots",
                words: "volcano plots",
                kind: "figure",
                name: "plots",
                pattern: "runs/r1/de/output/figures/{gene}.png",
                files: 12,
                run_id: "r1",
                step_title: "Differential expression",
                generation: null,
                embedding: VECTOR,
            },
        ]);

        const output = { analysisId: "a1", indexRootId: "d1", folder: "a1" };
        (
            await upsertListedFiles(pool, output.indexRootId, [
                {
                    kind: "file",
                    path: "a1/runs/r1/de/output/de.csv",
                    fileKey: "file-1",
                    sizeBytes: 100,
                    version: "v1",
                    format: "csv",
                    columns: ["gene", "padj"],
                    modifiedAt: "2026-12-01T10:00:00.000Z",
                },
            ])
        )._unsafeUnwrap();

        const found = (
            await searchFiles(pool, {
                reach: { ownAnalysisId: null, analysisIds: ["a1"], indexRootIds: ["d1"], outputs: [output], namesOnly: { analysisIds: [], indexRootIds: [] } },
                vector: [1, 0, 0],
                minSimilarity: null,
                ...searchedText("padj"),
                limit: 10,
            })
        )._unsafeUnwrap();
        expect(found.items).toBe(8);
        expect(found.hits[0]).toMatchObject({
            entry: "runs/r1/de/output/de.csv",
            why: [{ place: "column", text: "padj" }],
            words: "the genes Watch out: log2",
        });
        expect(found.hits.map((hit) => hit.type).sort()).toEqual(["output", "output", "output-group", "summary", "synthesis"]);
    });

    it("renames the records and the generation, clears the ledger of the downloads, and drops the old tables", async () => {
        // A later migration drops the columns of the profile that this test reads.
        await migrateTo(pool, MIGRATION);

        const names = await tables();
        expect(
            names.filter((name) => ["cortex_artifacts", "cortex_file_index", "cortex_index_root_files", "cortex_file_index_projects"].includes(name)),
        ).toEqual([]);
        expect(names.filter((name) => name.startsWith("search_"))).toEqual(["search_terms", "search_terms_id_seq"]);
        expect(names).toContain("cortex_notes_generation");
        expect(names).not.toContain("cortex_file_index_generation");
        expect((await pool.query("SELECT analysis_id, project_id, notes_generation FROM cortex_analysis_projects")).rows).toEqual([
            { analysis_id: "a1", project_id: "p1", notes_generation: "0" },
        ]);
        expect((await pool.query("SELECT nextval('cortex_notes_generation')::int AS n")).rows).toEqual([{ n: 8 }]);
        expect((await pool.query("SELECT status, completed_at, notes_generation::int AS generation FROM cortex_index_root_profiles")).rows).toEqual([
            { status: "pending", completed_at: null, generation: 7 },
        ]);
        expect((await pool.query("SELECT data_profile_status, data_profile_result FROM cortex_analysis_state")).rows).toEqual([
            { data_profile_status: "pending", data_profile_result: null },
        ]);
        expect((await pool.query("SELECT count(*)::int AS n FROM cortex_downloads")).rows).toEqual([{ n: 0 }]);
        expect(await workflowStatuses(pool)).toEqual({
            "dataprofile:a1:1": "CANCELLED",
            "indexrootprofile:d1:1": "CANCELLED",
            "lease-a1": "SUCCESS",
            "profile-child": "CANCELLED",
            "other-kind": "PENDING",
        });
    });

    describe("with outputs that no item can hold", () => {
        type LedgerRow = readonly [analysisId: string, path: string, step: string | null, run: string | null];

        async function writeLedgerRows(rows: readonly LedgerRow[]): Promise<void> {
            await pool.query(
                `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, created_at)
                 SELECT r.id, r.path, 'sha256:x', 1, 'step_output', r.step, r.run, CASE WHEN r.run IS NULL THEN 'analysis' ELSE 'run' END, '2026-12-01T10:00:00.000Z'
                 FROM unnest($1::text[], $2::text[], $3::text[], $4::text[]) AS r(id, path, step, run)`,
                [0, 1, 2, 3].map((column) => rows.map((row) => row[column])),
            );
        }

        const LEFT_OUT =
            "[cortex-state] the migration leaves out the records of outputs whose path or id this release refuses, and their files stay on the disk";

        async function warningsOfTheUpgrade(): Promise<Record<string, unknown>[]> {
            const logger = createCapturingLogger();
            await initCortexState(pool, logger);
            return logger.records.filter(({ level }) => level === "warn").map(({ msg, fields }) => ({ msg, ...fields }));
        }

        it("names the analysis, the run, the step, and the escaped paths, and keeps each other output", async () => {
            const many = Array.from({ length: 11 }, (_, at) => `runs/r1/qc/a\\b${String(at).padStart(2, "0")}.csv`);
            await writeLedgerRows([
                ...many.map((path): LedgerRow => ["a1", path, "qc", "r1"]),
                ["a1", "runs/r1/de/output/top\u202egenes.csv", "de", "r1"],
                ["a1", `runs/r1/de/${"d/".repeat(600)}deep.csv`, "de", "r1"],
                ["a1", "notes/a\tb\nc\u001b[2Jd\u009be.md", null, null],
                // The synthesis has an item at this path, and this row has none.
                ["a1", "runs/r1/synthesis.json", null, "r1"],
                ["a2", "notes/a\\b.md", null, null],
                ["a2", "runs/r2/s/ok.csv", "s\n1", "r2"],
            ]);

            expect(await warningsOfTheUpgrade()).toEqual([
                {
                    msg: LEFT_OUT,
                    analysisId: "a1",
                    runId: "r1",
                    stepId: "de",
                    rows: 2,
                    paths: [`runs/r1/de/${"d/".repeat(94)}d…`, String.raw`runs/r1/de/output/top\u202egenes.csv`],
                },
                {
                    msg: LEFT_OUT,
                    analysisId: "a1",
                    runId: "r1",
                    stepId: "qc",
                    rows: 11,
                    paths: many.slice(0, 10).map((path) => path.replace("\\", "\\\\")),
                },
                { msg: LEFT_OUT, analysisId: "a1", runId: "r1", stepId: null, rows: 1, paths: ["runs/r1/synthesis.json"] },
                { msg: LEFT_OUT, analysisId: "a1", runId: null, stepId: null, rows: 1, paths: [String.raw`notes/a\tb\nc\u001b[2Jd\u009be.md`] },
                { msg: LEFT_OUT, analysisId: "a2", runId: "r2", stepId: String.raw`s\n1`, rows: 1, paths: ["runs/r2/s/ok.csv"] },
                { msg: LEFT_OUT, analysisId: "a2", runId: null, stepId: null, rows: 1, paths: [String.raw`notes/a\\b.md`] },
            ]);
            expect((await pool.query("SELECT count(*)::int AS n FROM cortex_outputs")).rows).toEqual([{ n: 8 }]);
        });

        it("names the first 100 steps, and counts the rest in one more warning", async () => {
            const steps = Array.from({ length: 103 }, (_, at) => `s${String(at).padStart(3, "0")}`);
            await writeLedgerRows(steps.flatMap((step): LedgerRow[] => ["x", "y"].map((name) => ["a1", `runs/r1/${step}/${name}\\.csv`, step, "r1"])));

            const warnings = await warningsOfTheUpgrade();

            expect(warnings).toHaveLength(101);
            expect(warnings[99]).toMatchObject({ stepId: "s099", rows: 2 });
            expect(warnings[100]).toEqual({ msg: LEFT_OUT, moreSteps: 3, moreRows: 6 });
        });
    });

    it("changes nothing when it runs a second time", async () => {
        await migrateTo(pool, MIGRATION);
        await pool.query("UPDATE cortex_index_root_profiles SET status = 'completed', completed_at = now()");
        await pool.query(
            `INSERT INTO cortex_downloads (index_root_id, path, version, size_bytes, request_key, request_path, request_files, source, analysis_id)
             VALUES ('d1', 'raw/a.csv', 'v1', 1, 'url:x', 'raw', 1, '{"kind":"url","url":"https://example.org/a"}', 'a1')`,
        );
        const before = await tables();
        const counts = "SELECT (SELECT count(*) FROM cortex_items)::int AS items, (SELECT count(*) FROM cortex_file_notes)::int AS notes";
        const rowsBefore = (await pool.query(counts)).rows;

        await pool.query("DELETE FROM cortex_migration WHERE name = $1", [MIGRATION]);
        await migrateTo(pool, MIGRATION);

        expect(await tables()).toEqual(before);
        expect((await pool.query(counts)).rows).toEqual(rowsBefore);
        expect((await pool.query("SELECT status FROM cortex_index_root_profiles")).rows).toEqual([{ status: "completed" }]);
        expect((await pool.query("SELECT count(*)::int AS n FROM cortex_downloads")).rows).toEqual([{ n: 1 }]);
    });
});

it("permits a dataset of a step after the dataset migration and keeps the existing output", async () => {
    await migrateTo(pool, MIGRATION);
    await pool.query(
        `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, hash, thread_id)
         VALUES ('analysis', 'a1', 'notes.md', 'thread', 'file', 3, 'sha256:s', 't1')`,
    );
    const path = "runs/r1/s1/output/cells";
    const writeDataset = () =>
        pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, members, size_bytes, hash, run_id, step_id, step_title, role, artifact_type)
         VALUES ('analysis', 'a1', $1, 'step', 'zarr', 3, 10, 'sha256:h', 'r1', 's1', 'DE', 'output', 'output')`,
            [path],
        );
    await expect(writeDataset()).rejects.toMatchObject({ constraint: "cortex_items_kind_check" });

    await migrateTo(pool, "20261223130000_permit_a_dataset_of_a_step");
    await writeDataset();
    await initCortexState(pool);

    const { rows } = await pool.query("SELECT path, shape FROM cortex_outputs WHERE analysis_id = 'a1' ORDER BY path");
    expect(rows).toEqual([
        { path: "notes.md", shape: "file" },
        { path, shape: "zarr" },
    ]);
});

describe("the workflows that moved the old index", () => {
    const ledgerOf = (): DbosLedgerSeeder => createDbosLedgerSeeder({ pool, executorId: "item-record" });

    it("go with their rows, ended and pending, and the move of another schema stays", async () => {
        await writeRowsOfTheLastRelease();
        const ledger = ledgerOf();
        await writeMoves(ledger);

        await initCortexState(pool);

        expect(await ledger.countStatusRows(OWN_MOVES)).toBe(0);
        expect(await ledger.countDependentRows(OWN_MOVES)).toEqual(ledger.dependentRows(0));
        expect(await ledger.countStatusRows([OTHER_MOVE])).toBe(1);
        expect(await ledger.countDependentRows([OTHER_MOVE])).toEqual(ledger.dependentRows(1));
        expect((await workflowStatuses(pool))[OTHER_MOVE]).toBe("PENDING");
    });

    it("go from the tables of an SDK that kept no payload in a table of its own", async () => {
        await pool.query("DROP SCHEMA dbos CASCADE");
        await makeEngineTables("109_workflow_payload_tables");
        await writeRowsOfTheLastRelease();
        const ledger = createDbosLedgerSeeder({ pool, executorId: "item-record", dependentTables: ["notifications", "operation_outputs", "streams"] });
        await writeMoves(ledger);

        await initCortexState(pool);

        expect(await ledger.countStatusRows(OWN_MOVES)).toBe(0);
        expect(await ledger.countDependentRows(OWN_MOVES)).toEqual(ledger.dependentRows(0));
        expect(await ledger.countDependentRows([OTHER_MOVE])).toEqual(ledger.dependentRows(1));
    });

    it("are not looked for on a database with no system tables of the engine", async () => {
        await writeRowsOfTheLastRelease();
        await pool.query("DROP SCHEMA dbos CASCADE");

        await initCortexState(pool);

        expect((await queryAnalysisArtifacts(pool, "a2"))._unsafeUnwrap()).toHaveLength(1);
    });
});
