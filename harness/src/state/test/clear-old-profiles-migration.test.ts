/**
 * The migration that clears the stored data profiles of the earlier release.
 *
 * Each test runs in a database of its own, with its own `dbos.workflow_status`: the migration cancels workflows in that
 * table, thus a test in the shared database of the suite would cancel the workflows of each other test. The database
 * stops at the migration before this one, then the accessors write its rows, then a host start applies the rest.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { Kysely, PostgresDialect } from "kysely";
import { Migrator } from "kysely/migration";
import type { Pool } from "pg";

import { makeWorkflowTable, newDatabase, workflowStatuses, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { indexRootNeedsProfile } from "../../tasks/index-root-facts.js";
import { upsertAnalysis } from "../analyses.js";
import {
    clearDataProfile,
    completeDataProfile,
    completeEmptyDataProfile,
    failDataProfile,
    loadDataProfileStatus,
    recordDataProfileUser,
    recordDataProfileWorkflowId,
    tryStartDataProfile,
} from "../data-profile.js";
import { replaceFileIndexProfile, upsertFileIndexRows, type FileIndexOwner, type FileIndexProfileRow, type FileIndexRow } from "../file-index.js";
import {
    claimIndexRootProfile,
    completeIndexRootProfile,
    failIndexRootProfile,
    readIndexRootProfiles,
    requestIndexRootProfile,
} from "../index-root-profiles.js";
import { initCortexState } from "../init.js";
import { cortexMigrations } from "../migrations/index.js";

const PREVIOUS = "20261222130000_record_the_downloads";
const MIGRATION = "20261222140000_clear_the_old_data_profiles";

const OLD_RESULT = JSON.stringify({ summary: "A study of two groups.", files: [{ path: "data/inputs/f1/counts.tsv", role: "counts" }] });

async function migrateToTheEarlierRelease(pool: Pool): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        const migrator = new Migrator({
            db,
            provider: { getMigrations: () => Promise.resolve(cortexMigrations(createNoopLogger())) },
            migrationTableName: "cortex_migration",
            migrationLockTableName: "cortex_migration_lock",
            migrationTableSchema: "public",
        });
        const { error } = await migrator.migrateTo(PREVIOUS);
        if (error !== undefined) throw new Error("the migrations before this one did not apply", { cause: error });
    } finally {
        await db.destroy();
    }
}

const WORKFLOWS: readonly (readonly [id: string, name: string, status: string])[] = [
    ["dataprofile:an-running:n1", "data-profile", "PENDING"],
    // No row names it: the claim of this analysis recorded no workflow id yet.
    ["dataprofile:an-queued:n2", "data-profile", "ENQUEUED"],
    ["indexrootprofile:r-running:n3", "index-root-profile", "DELAYED"],
    // The row of its index root names an earlier attempt.
    ["indexrootprofile:r-completed:next", "index-root-profile", "PENDING"],
    ["dataprofile:an-completed:done", "data-profile", "SUCCESS"],
    // Another state schema owns these: the id of the first starts with the id of an analysis of this schema.
    ["dataprofile:an-running-2:n4", "data-profile", "PENDING"],
    ["indexrootprofile:r-elsewhere:n5", "index-root-profile", "PENDING"],
    // This schema owns these, and they are no profile.
    ["turn-live", "chat-turn", "PENDING"],
    ["lease-of-a-profile", "sandbox-lease", "PENDING"],
    ["billing", "billing-sync", "PENDING"],
];

async function seedWorkflows(pool: Pool): Promise<void> {
    await pool.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, name, status)
         SELECT * FROM unnest($1::text[], $2::text[], $3::text[])`,
        [WORKFLOWS.map(([id]) => id), WORKFLOWS.map(([, name]) => name), WORKFLOWS.map(([, , status]) => status)],
    );
}

async function oldResultOfAnalysis(pool: Pool, analysisId: string): Promise<void> {
    await pool.query("UPDATE cortex_analysis_state SET data_profile_result = $2::jsonb WHERE analysis_id = $1", [analysisId, OLD_RESULT]);
}

/** One analysis for each state that the earlier release leaves. */
async function seedAnalyses(pool: Pool): Promise<void> {
    for (const [id, seed] of [
        ["an-completed", 2],
        ["an-running", 3],
        ["an-queued", 1],
        ["an-failed", 1],
        ["an-pending", 4],
        ["an-empty", 0],
        ["an-noseed", undefined],
        ["an-cleared", 1],
    ] as const) {
        (await upsertAnalysis(pool, id, null, seed))._unsafeUnwrap();
    }

    (await tryStartDataProfile(pool, "an-completed"))._unsafeUnwrap();
    (await recordDataProfileWorkflowId(pool, "an-completed", "dataprofile:an-completed:done"))._unsafeUnwrap();
    (await recordDataProfileUser(pool, "an-completed", "u1"))._unsafeUnwrap();
    (await completeDataProfile(pool, "an-completed"))._unsafeUnwrap();
    await oldResultOfAnalysis(pool, "an-completed");

    (await tryStartDataProfile(pool, "an-running"))._unsafeUnwrap();
    (await recordDataProfileWorkflowId(pool, "an-running", "dataprofile:an-running:n1"))._unsafeUnwrap();
    await oldResultOfAnalysis(pool, "an-running");

    (await tryStartDataProfile(pool, "an-queued"))._unsafeUnwrap();

    (await tryStartDataProfile(pool, "an-failed"))._unsafeUnwrap();
    (await recordDataProfileWorkflowId(pool, "an-failed", "dataprofile:an-failed:n0"))._unsafeUnwrap();
    (await failDataProfile(pool, "an-failed", "boom"))._unsafeUnwrap();
    await oldResultOfAnalysis(pool, "an-failed");

    (await completeEmptyDataProfile(pool, "an-empty"))._unsafeUnwrap();
    await pool.query("UPDATE cortex_analysis_state SET data_profile_status = 'completed' WHERE analysis_id = 'an-noseed'");
    await oldResultOfAnalysis(pool, "an-noseed");
    (await clearDataProfile(pool, "an-cleared"))._unsafeUnwrap();
}

function analysisRows(pool: Pool): Promise<unknown[]> {
    return pool
        .query<Record<string, unknown>>(
            `SELECT analysis_id AS id, data_profile_status AS status, seed_input_count AS seed, data_profile_error AS error,
                    data_profile_started_at IS NOT NULL AS started, data_profile_completed_at IS NOT NULL AS ended,
                    data_profile_workflow_id AS workflow, data_profile_user_id AS "user", data_profile_result AS result
             FROM cortex_analysis_state ORDER BY analysis_id`,
        )
        .then(({ rows }) => rows);
}

const NO_ATTEMPT = { error: null, started: false, ended: false, workflow: null, user: null, result: null };

const ANALYSES_AFTER = [
    { id: "an-cleared", status: null, seed: null, ...NO_ATTEMPT },
    { id: "an-completed", status: "pending", seed: 2, ...NO_ATTEMPT },
    { id: "an-empty", status: null, seed: null, ...NO_ATTEMPT },
    { id: "an-failed", status: "failed", seed: 1, ...NO_ATTEMPT, error: "boom", started: true, ended: true, workflow: "dataprofile:an-failed:n0" },
    { id: "an-noseed", status: null, seed: null, ...NO_ATTEMPT },
    { id: "an-pending", status: "pending", seed: 4, ...NO_ATTEMPT },
    { id: "an-queued", status: "pending", seed: 1, ...NO_ATTEMPT },
    { id: "an-running", status: "pending", seed: 3, ...NO_ATTEMPT },
];

/** One index root for each state that the earlier release leaves. */
async function seedIndexRoots(pool: Pool): Promise<void> {
    for (const id of ["r-completed", "r-running", "r-failed"]) {
        (await claimIndexRootProfile(pool, id, `indexrootprofile:${id}:n0`))._unsafeUnwrap();
    }
    (await completeIndexRootProfile(pool, "r-completed", "indexrootprofile:r-completed:n0", null))._unsafeUnwrap();
    (await requestIndexRootProfile(pool, "r-running"))._unsafeUnwrap();
    (await failIndexRootProfile(pool, "r-failed", "indexrootprofile:r-failed:n0", "boom"))._unsafeUnwrap();
    await pool.query("INSERT INTO cortex_index_root_profiles (index_root_id, status) VALUES ('r-pending', 'pending')");
    await pool.query("UPDATE cortex_index_root_profiles SET result = $1::jsonb WHERE status <> 'pending'", [OLD_RESULT]);
}

type IndexRootRow = {
    id: string;
    status: string;
    error: string | null;
    started: boolean;
    ended: boolean;
    workflow: string | null;
    requested: boolean;
    ended_by: string | null;
    result: unknown;
    generation: string;
};

const NO_ATTEMPT_OF_AN_INDEX_ROOT = {
    error: null,
    started: false,
    ended: false,
    workflow: null,
    requested: false,
    ended_by: null,
    result: null,
};

async function indexRootRows(pool: Pool): Promise<IndexRootRow[]> {
    const { rows } = await pool.query<IndexRootRow>(
        `SELECT index_root_id AS id, status, error, started_at IS NOT NULL AS started, completed_at IS NOT NULL AS ended,
                workflow_id AS workflow, requested, ended_by, result, index_generation AS generation
         FROM cortex_index_root_profiles ORDER BY index_root_id`,
    );
    return rows;
}

async function needsProfile(pool: Pool, ids: readonly string[]): Promise<boolean[]> {
    const rows = (await readIndexRootProfiles(pool, ids))._unsafeUnwrap();
    return rows.map((row) => indexRootNeedsProfile(row));
}

const ANALYSIS_OWNER: FileIndexOwner = { kind: "analysis", analysisId: "an-completed", projectId: "p1" };
const INDEX_ROOT_OWNER: FileIndexOwner = { kind: "index_root", indexRootId: "r-completed" };

const profileRow = (type: FileIndexProfileRow["type"], entry: string): FileIndexProfileRow => ({ type, entry, description: entry, embedding: [1, 0, 0] });

const PLOTS: FileIndexRow = {
    type: "output-group",
    entry: "runs/r1/de/group/plots",
    ownerKind: "run",
    runId: "r1",
    stepId: "de",
    stepTitle: "Differential expression",
    description: "plots: One volcano plot for each contrast. (40 files, runs/r1/de/output/{contrast}.png)",
    dataType: "figure",
    details: { name: "plots", pathPattern: "runs/r1/de/output/{contrast}.png", count: 40 },
    embedding: [1, 0, 0],
};

/** The rows of a profile for each owner, and the rows that a step and a run write. */
async function seedFileIndex(pool: Pool): Promise<void> {
    (
        await replaceFileIndexProfile(pool, ANALYSIS_OWNER, [
            [
                profileRow("input", "data/inputs/f1/counts.tsv"),
                profileRow("input-group", "group/samples"),
                profileRow("input-dimension", "dimension/treatment"),
            ],
        ])
    )._unsafeUnwrap();
    // No writer of this release knows the type.
    await pool.query(
        "INSERT INTO cortex_file_index (analysis_id, type, entry, description, embedding) VALUES ('an-completed', 'input-kind', 'kind/counts', '', '[1,0,0]')",
    );
    (await replaceFileIndexProfile(pool, INDEX_ROOT_OWNER, [[profileRow("input-group", "group/reads")]]))._unsafeUnwrap();
    (
        await upsertFileIndexRows(pool, ANALYSIS_OWNER, [
            { type: "output", entry: "runs/r1/de/output/de.csv", ownerKind: "run", runId: "r1", stepId: "de", embedding: [1, 0, 0] },
            { type: "summary", entry: "runs/r1/de/output/summary.md", ownerKind: "run", runId: "r1", stepId: "de", embedding: [1, 0, 0] },
            { type: "synthesis", entry: "runs/r1/synthesis.json", ownerKind: "run", runId: "r1", embedding: [1, 0, 0] },
        ])
    )._unsafeUnwrap();
}

async function fileIndexEntries(pool: Pool): Promise<string[]> {
    const { rows } = await pool.query<{ row: string }>("SELECT type || ' ' || entry AS row FROM cortex_file_index ORDER BY type, entry");
    return rows.map((row) => row.row);
}

async function seedPauses(pool: Pool): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, index_root_id, state, cause, attempt, topic, paused_at)
         VALUES ('dataprofile:an-running:n1', 'dataprofile:an-running:n1', 'profile', 'an-running', NULL, 'paused', '{"kind":"credential"}', 0, 't', now()),
                ('indexrootprofile:r-running:n3', 'indexrootprofile:r-running:n3', 'profile', NULL, 'r-running', 'paused', '{"kind":"credential"}', 0, 't', now()),
                ('run-1', 'run-1', 'run', 'an-completed', NULL, 'paused', '{"kind":"credential"}', 0, 't', now())`,
    );
}

/** A thread with an open turn and a lease of a profile: this schema owns their workflows, and they are no profile. */
async function seedOtherWork(pool: Pool): Promise<void> {
    (await createThreadStore(pool).createThread({ threadId: "t1", analysisId: "an-completed", userId: "u1" }))._unsafeUnwrap();
    await pool.query("UPDATE cortex_analysis_threads SET active_turn_id = 'turn-live', active_turn_user_id = 'u1', active_turn_claimed_at = now()");
    await pool.query(
        `INSERT INTO cortex_sandbox_leases (lease_workflow_id, lease_key, generation, analysis_id, owner_workflow_id, work_kind, work_id, requested, state)
         VALUES ('lease-of-a-profile', 'k1', 1, 'an-running', 'dataprofile:an-running:n1', 'profile', 'dataprofile:an-running:n1',
                 '{"cpu":1,"memoryGb":2}'::jsonb, 'granted')`,
    );
}

async function seedEarlierRelease(pool: Pool): Promise<void> {
    await makeWorkflowTable(pool);
    await seedWorkflows(pool);
    await seedAnalyses(pool);
    await seedIndexRoots(pool);
    await seedFileIndex(pool);
    await seedPauses(pool);
    await seedOtherWork(pool);
}

/** Each row that the migration can change, with the write marks that show a second write. */
async function snapshot(pool: Pool): Promise<unknown> {
    const rowsOf = async (text: string): Promise<unknown[]> => (await pool.query<Record<string, unknown>>(text)).rows;
    return {
        analyses: await rowsOf("SELECT xmin::text AS written_by, * FROM cortex_analysis_state ORDER BY analysis_id"),
        indexRoots: await rowsOf("SELECT xmin::text AS written_by, * FROM cortex_index_root_profiles ORDER BY index_root_id"),
        fileIndex: await rowsOf("SELECT xmin::text AS written_by, id, type, entry FROM cortex_file_index ORDER BY id"),
        pauses: await rowsOf("SELECT xmin::text AS written_by, workflow_id FROM cortex_paused_work ORDER BY workflow_id"),
        workflows: await rowsOf("SELECT xmin::text AS written_by, * FROM dbos.workflow_status ORDER BY workflow_uuid"),
        typeCheck: await rowsOf(
            "SELECT pg_get_constraintdef(oid) AS definition, convalidated FROM pg_constraint WHERE conname = 'cortex_file_index_type_check'",
        ),
    };
}

describe("the migration that clears the stored data profiles (scenario: a profile of the earlier shape)", () => {
    let database: OwnDatabase;

    beforeEach(async () => {
        database = await newDatabase();
    });

    afterEach(async () => {
        await database.drop();
    });

    it("removes each result of an analysis, and the next trigger claims each analysis whose profile completed or ran", async () => {
        const { pool } = database;
        await migrateToTheEarlierRelease(pool);
        await seedEarlierRelease(pool);
        expect((await tryStartDataProfile(pool, "an-completed"))._unsafeUnwrap()).toBe(false);

        await initCortexState(pool);

        expect(await analysisRows(pool)).toEqual(ANALYSES_AFTER);
        expect((await loadDataProfileStatus(pool, "an-empty"))._unsafeUnwrap()).toBeNull();
        const claims: Record<string, boolean> = {};
        for (const id of ["an-completed", "an-running", "an-queued", "an-failed", "an-empty", "an-noseed"]) {
            claims[id] = (await tryStartDataProfile(pool, id))._unsafeUnwrap();
        }
        expect(claims).toEqual({
            "an-completed": true,
            "an-running": true,
            "an-queued": true,
            "an-failed": false,
            "an-empty": false,
            "an-noseed": false,
        });
    });

    it("gives each completed or running index root a profile to claim, and keeps the generation that a later replace needs", async () => {
        const { pool } = database;
        await migrateToTheEarlierRelease(pool);
        await seedEarlierRelease(pool);
        const before = await indexRootRows(pool);
        const generationOf = Object.fromEntries(before.map((row) => [row.id, row.generation]));
        expect(Number(generationOf["r-completed"])).toBeGreaterThan(0);
        // The old result has no items, thus a completed row asks for no profile before the migration.
        expect(await needsProfile(pool, ["r-completed", "r-running"])).toEqual([false, false]);

        await initCortexState(pool);

        const pending = { status: "pending", ...NO_ATTEMPT_OF_AN_INDEX_ROOT };
        const after: unknown = await indexRootRows(pool);
        expect(after).toEqual([
            { id: "r-completed", ...pending, generation: generationOf["r-completed"] },
            {
                id: "r-failed",
                ...pending,
                status: "failed",
                error: "boom",
                started: true,
                ended: true,
                workflow: "indexrootprofile:r-failed:n0",
                ended_by: "indexrootprofile:r-failed:n0",
                generation: generationOf["r-failed"],
            },
            { id: "r-pending", ...pending, generation: generationOf["r-pending"] },
            { id: "r-running", ...pending, generation: generationOf["r-running"] },
        ]);
        expect(await needsProfile(pool, ["r-completed", "r-running"])).toEqual([true, true]);
        expect((await claimIndexRootProfile(pool, "r-completed", "indexrootprofile:r-completed:n9"))._unsafeUnwrap()).toBe(true);
        expect((await claimIndexRootProfile(pool, "r-running", "indexrootprofile:r-running:n9"))._unsafeUnwrap()).toBe(true);
        const replaced = await replaceFileIndexProfile(pool, INDEX_ROOT_OWNER, [[profileRow("input-group", "group/reads")]]);
        expect(replaced._unsafeUnwrap()).toEqual({ written: 1, refused: 0, deleted: 0 });
    });

    it("deletes the rows that a profile wrote into the file index, and takes the row of a group of outputs", async () => {
        const { pool } = database;
        await migrateToTheEarlierRelease(pool);
        await seedEarlierRelease(pool);
        expect((await upsertFileIndexRows(pool, ANALYSIS_OWNER, [PLOTS]))._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "cortex_file_index_type_check",
        });

        await initCortexState(pool);

        expect(await fileIndexEntries(pool)).toEqual([
            "output runs/r1/de/output/de.csv",
            "summary runs/r1/de/output/summary.md",
            "synthesis runs/r1/synthesis.json",
        ]);
        expect((await upsertFileIndexRows(pool, ANALYSIS_OWNER, [PLOTS]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
        expect(await fileIndexEntries(pool)).toContain("output-group runs/r1/de/group/plots");
    });

    it("cancels each profile workflow of its schema that did not end, deletes the pauses of the profiles, and touches no other work", async () => {
        const { pool } = database;
        await migrateToTheEarlierRelease(pool);
        await seedEarlierRelease(pool);

        await initCortexState(pool);

        expect(await workflowStatuses(pool)).toEqual({
            "dataprofile:an-running:n1": "CANCELLED",
            "dataprofile:an-queued:n2": "CANCELLED",
            "indexrootprofile:r-running:n3": "CANCELLED",
            "indexrootprofile:r-completed:next": "CANCELLED",
            "dataprofile:an-completed:done": "SUCCESS",
            "dataprofile:an-running-2:n4": "PENDING",
            "indexrootprofile:r-elsewhere:n5": "PENDING",
            "turn-live": "PENDING",
            "lease-of-a-profile": "PENDING",
            billing: "PENDING",
        });
        expect((await pool.query("SELECT workflow_id FROM cortex_paused_work")).rows).toEqual([{ workflow_id: "run-1" }]);
    });

    it("changes nothing when it runs again on a database that has its result", async () => {
        const { pool } = database;
        await migrateToTheEarlierRelease(pool);
        await seedEarlierRelease(pool);
        await initCortexState(pool);
        const first = await snapshot(pool);

        const forgotten = await pool.query("DELETE FROM cortex_migration WHERE name = $1", [MIGRATION]);
        expect(forgotten.rowCount).toBe(1);
        await initCortexState(pool);

        expect(await snapshot(pool)).toEqual(first);
    });

    it("runs on an empty schema, and a schema with no profile cancels no workflow", async () => {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await seedWorkflows(pool);
        const before = await workflowStatuses(pool);

        await initCortexState(pool);

        expect(await workflowStatuses(pool)).toEqual(before);
        (await upsertAnalysis(pool, "an-completed", null, 1))._unsafeUnwrap();
        expect((await upsertFileIndexRows(pool, ANALYSIS_OWNER, [PLOTS]))._unsafeUnwrap()).toEqual({ written: 1, refused: 0 });
    });
});
