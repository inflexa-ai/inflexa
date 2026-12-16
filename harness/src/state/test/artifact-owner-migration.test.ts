import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { Kysely, PostgresDialect } from "kysely";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { sleep } from "../../lib/async-utils.js";
import {
    deleteSessionArtifacts,
    deleteSessionArtifactsUnder,
    queryAnalysisArtifacts,
    queryArtifactPage,
    updateArtifactId,
    updateFileIds,
    upsertArtifacts,
    upsertSessionArtifact,
} from "../artifacts.js";
import {
    giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion,
    VERSIONS_LOCK_TIMEOUT_MS,
} from "../migrations/20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version.js";
import { initCortexState } from "../init.js";

const MIGRATION_NAME = "20261210120000_give_each_artifact_an_owner_and_record_the_time_of_a_version";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("artifact-owner-migration"));
    // The state of a database before the migration: no owner of an artifact, and no time of a record.
    await pool.query("ALTER TABLE cortex_artifacts DROP COLUMN owner_kind, DROP COLUMN owner_id");
    await pool.query("ALTER TABLE cortex_report_versions DROP COLUMN recorded_at");
});

afterEach(async () => {
    await drop();
});

async function migrate(): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await giveEachArtifactAnOwnerAndRecordTheTimeOfAVersion.up(db);
    } finally {
        await db.destroy();
    }
}

/** Run the migration as a host start runs it: through `initCortexState`, in the migrator transaction, with its lock timeout. */
async function migrateInATransaction(): Promise<void> {
    // The migrator refuses a history in which a recorded migration sorts after an unrecorded one, thus each later record goes too.
    await pool.query("DELETE FROM cortex_migration WHERE name >= $1", [MIGRATION_NAME]);
    await initCortexState(pool);
}

/** Wait until a statement waits for a lock of the table in the schema of the test. */
async function waitForALockWait(table: string): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
        const { rows } = await pool.query("SELECT 1 FROM pg_locks WHERE relation = $1::regclass AND NOT granted", [table]);
        if (rows.length > 0) return;
        await sleep(10);
    }
    throw new Error(`no statement waits for a lock of ${table}`);
}

/** The upsert of a row by a replica of harness 0.56.1, with its statement as it is: it writes no owner column. */
async function upsertAsAnOldReplica(path: string, runId: string | null, role: string, fileId: string | null = null): Promise<void> {
    await pool.query(
        `INSERT INTO cortex_artifacts
          (analysis_id, path, hash, size, role, source_step, source_run, file_type, file_id, template, created_at)
          VALUES ('a1', $1, 'sha256:old', 3, $2, $3, $4, NULL, $5, NULL, '2026-10-01T00:00:00.000Z')
          ON CONFLICT (analysis_id, path) DO UPDATE SET
            hash = EXCLUDED.hash,
            size = EXCLUDED.size,
            role = EXCLUDED.role,
            source_step = EXCLUDED.source_step,
            source_run = EXCLUDED.source_run,
            file_type = COALESCE(EXCLUDED.file_type, cortex_artifacts.file_type),
            file_id = COALESCE(EXCLUDED.file_id, cortex_artifacts.file_id),
            template = EXCLUDED.template`,
        [path, role, runId === null ? null : "s1", runId, fileId],
    );
}

async function owners(): Promise<{ path: string; owner_kind: string; owner_id: string | null; source_run: string | null }[]> {
    const { rows } = await pool.query<{ path: string; owner_kind: string; owner_id: string | null; source_run: string | null }>(
        "SELECT path, owner_kind, owner_id, source_run FROM cortex_artifacts ORDER BY path",
    );
    return rows;
}

describe("the migration that gives each artifact an owner", () => {
    it("gives the run owner to each row of a run, and the analysis to a legacy input row", async () => {
        await upsertAsAnOldReplica("data/inputs/f1/counts.csv", null, "input");
        await upsertAsAnOldReplica("runs/r1/s1/output/de.csv", "r1", "step_output");
        await upsertAsAnOldReplica("runs/r1/s1/summary.md", "r1", "step_summary");

        await migrate();

        expect(await owners()).toEqual([
            { path: "data/inputs/f1/counts.csv", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "runs/r1/s1/output/de.csv", owner_kind: "run", owner_id: null, source_run: "r1" },
            { path: "runs/r1/s1/summary.md", owner_kind: "run", owner_id: null, source_run: "r1" },
        ]);
        expect((await queryAnalysisArtifacts(pool, "a1"))._unsafeUnwrap().map((ref) => ref.path)).toEqual([
            "data/inputs/f1/counts.csv",
            "runs/r1/s1/output/de.csv",
            "runs/r1/s1/summary.md",
        ]);
    });

    it("reads a row that an old replica inserts after the migration as a run row", async () => {
        await migrate();

        await upsertAsAnOldReplica("runs/r2/s1/output/de.csv", "r2", "step_output");

        const page = (await queryArtifactPage(pool, "a1", { sort: "path", limit: 10, offset: 0 }))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path: "runs/r2/s1/output/de.csv", ownerKind: "run", runId: "r2", threadId: null }]);
    });

    it("keeps a session row that an old replica takes with a run as a run row of the pin, and no session write or delete reaches it", async () => {
        await migrate();
        const path = "report-sessions/t-1/derived/de.csv";
        (
            await upsertSessionArtifact(pool, { analysisId: "a1", path, hash: "sha256:session", size: 1, owner: { kind: "thread", threadId: "t-1" } })
        )._unsafeUnwrap();
        await upsertAsAnOldReplica(path, "r1", "step_output");

        (await upsertSessionArtifact(pool, { analysisId: "a1", path, hash: "sha256:later", size: 9, owner: { kind: "analysis" } }))._unsafeUnwrap();
        (await deleteSessionArtifacts(pool, "a1", [path]))._unsafeUnwrap();
        (await deleteSessionArtifactsUnder(pool, "a1", ["report-sessions/t-1"]))._unsafeUnwrap();

        expect((await queryAnalysisArtifacts(pool, "a1"))._unsafeUnwrap()).toEqual([{ path, hash: "sha256:old", fileType: null }]);
        const { rows } = await pool.query("SELECT size::int AS size, source_run FROM cortex_artifacts WHERE path = $1", [path]);
        expect(rows).toEqual([{ size: 3, source_run: "r1" }]);
        const page = (await queryArtifactPage(pool, "a1", { sort: "path", limit: 10, offset: 0 }))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path, ownerKind: "run", runId: "r1", threadId: null }]);
    });

    it("keeps a legacy input row, which the analysis owns, from each session write and delete", async () => {
        const path = "report-sessions/t-1/counts.csv";
        await upsertAsAnOldReplica(path, null, "input");
        await migrate();

        (
            await upsertSessionArtifact(pool, { analysisId: "a1", path, hash: "sha256:later", size: 9, owner: { kind: "thread", threadId: "t-1" } })
        )._unsafeUnwrap();
        (await deleteSessionArtifacts(pool, "a1", [path]))._unsafeUnwrap();
        (await deleteSessionArtifactsUnder(pool, "a1", ["report-sessions/t-1"]))._unsafeUnwrap();

        expect(await owners()).toEqual([{ path, owner_kind: "analysis", owner_id: null, source_run: null }]);
        expect((await queryAnalysisArtifacts(pool, "a1"))._unsafeUnwrap()).toEqual([{ path, hash: "sha256:old", fileType: null }]);
    });

    it("refuses an owner kind outside run, thread, and analysis", async () => {
        await migrate();

        await expect(
            pool.query(
                `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, owner_kind, created_at)
                 VALUES ('a1', 'notes/x.md', 'sha256:x', 1, 'step_output', 'person', '2026-10-01T00:00:00.000Z')`,
            ),
        ).rejects.toThrow('violates check constraint "cortex_artifacts_owner_kind_check"');
    });

    it("refuses a thread owner with no thread, and a thread id on an owner that is no thread", async () => {
        await migrate();

        for (const [kind, id] of [
            ["thread", null],
            ["analysis", "t-1"],
            ["run", "t-1"],
        ] as const) {
            await expect(
                pool.query(
                    `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, owner_kind, owner_id, created_at)
                     VALUES ('a1', 'notes/x.md', 'sha256:x', 1, 'step_output', $1, $2, '2026-10-01T00:00:00.000Z')`,
                    [kind, id],
                ),
            ).rejects.toThrow('violates check constraint "cortex_artifacts_owner_id_check"');
        }
    });

    it("accepts the input row that an old replica inserts with no run, and reads it as a run row with no run that the pin holds", async () => {
        await migrate();
        const path = "data/inputs/f1/counts.csv";

        await upsertAsAnOldReplica(path, null, "input", "file-1");

        const { rows } = await pool.query("SELECT role, owner_kind, owner_id, source_run, source_step, file_id FROM cortex_artifacts WHERE path = $1", [path]);
        expect(rows).toEqual([{ role: "input", owner_kind: "run", owner_id: null, source_run: null, source_step: null, file_id: "file-1" }]);
        const page = (await queryArtifactPage(pool, "a1", { sort: "path", limit: 10, offset: 0 }))._unsafeUnwrap();
        expect(page.entries).toMatchObject([{ path, role: "input", ownerKind: "run", runId: null, stepId: null, threadId: null }]);
        expect((await queryAnalysisArtifacts(pool, "a1"))._unsafeUnwrap()).toEqual([{ path, hash: "sha256:old", fileType: null }]);
    });

    it("accepts the upsert of an old replica's input row over a run row, a session row, and an input row", async () => {
        await migrate();
        (
            await upsertArtifacts(pool, [
                { resourceId: "a1", path: "runs/r1/s1/output/de.csv", hash: "sha256:run", size: 1, role: "step_output", sourceStep: "s1", sourceRun: "r1" },
                { resourceId: "a1", path: "data/inputs/f1/counts.csv", hash: "sha256:input", size: 1, role: "input", fileId: "file-1" },
            ])
        )._unsafeUnwrap();
        (
            await upsertSessionArtifact(pool, {
                analysisId: "a1",
                path: "report-sessions/t-1/de.csv",
                hash: "sha256:session",
                size: 1,
                owner: { kind: "thread", threadId: "t-1" },
            })
        )._unsafeUnwrap();

        for (const path of ["data/inputs/f1/counts.csv", "report-sessions/t-1/de.csv", "runs/r1/s1/output/de.csv"]) {
            await upsertAsAnOldReplica(path, null, "input");
        }

        expect(await owners()).toEqual([
            { path: "data/inputs/f1/counts.csv", owner_kind: "analysis", owner_id: null, source_run: null },
            { path: "report-sessions/t-1/de.csv", owner_kind: "thread", owner_id: "t-1", source_run: null },
            { path: "runs/r1/s1/output/de.csv", owner_kind: "run", owner_id: null, source_run: null },
        ]);
        expect((await queryAnalysisArtifacts(pool, "a1"))._unsafeUnwrap().map((ref) => ref.path)).toEqual([
            "data/inputs/f1/counts.csv",
            "report-sessions/t-1/de.csv",
            "runs/r1/s1/output/de.csv",
        ]);
    });

    it("sets the artifact id and the file id of each row that an old replica writes, before and after the migration", async () => {
        await upsertAsAnOldReplica("data/inputs/f1/counts.csv", null, "input");
        await upsertAsAnOldReplica("runs/r1/s1/output/de.csv", "r1", "step_output");
        await migrate();
        await upsertAsAnOldReplica("data/inputs/f2/meta.csv", null, "input");
        await upsertAsAnOldReplica("runs/r2/s1/output/de.csv", "r2", "step_output");
        const paths = ["data/inputs/f1/counts.csv", "data/inputs/f2/meta.csv", "runs/r1/s1/output/de.csv", "runs/r2/s1/output/de.csv"];

        for (const path of paths) (await updateArtifactId(pool, "a1", path, `art:${path}`, "output"))._unsafeUnwrap();
        (
            await updateFileIds(
                pool,
                paths.map((path) => ({ artifactId: `art:${path}`, fileId: `file:${path}` })),
            )
        )._unsafeUnwrap();

        const { rows } = await pool.query("SELECT path, artifact_id, file_id, file_type FROM cortex_artifacts ORDER BY path");
        expect(rows).toEqual(paths.map((path) => ({ path, artifact_id: `art:${path}`, file_id: `file:${path}`, file_type: "output" })));
    });

    it("refuses an input row with a run or a step", async () => {
        await migrate();

        for (const [run, step] of [
            ["r1", null],
            [null, "s1"],
            ["r1", "s1"],
        ] as const) {
            await expect(
                pool.query(
                    `INSERT INTO cortex_artifacts (analysis_id, path, hash, size, role, source_run, source_step, owner_kind, created_at)
                     VALUES ('a1', 'data/inputs/f1/counts.csv', 'sha256:x', 1, 'input', $1, $2, 'analysis', '2026-10-01T00:00:00.000Z')`,
                    [run, step],
                ),
            ).rejects.toMatchObject({ code: "23514", constraint: "cortex_artifacts_role_check" });
        }
    });

    it("runs again on a database that has its result, and changes no owner", async () => {
        await migrate();
        (
            await upsertSessionArtifact(pool, { analysisId: "a1", path: "notes/x.md", hash: "sha256:x", size: 1, owner: { kind: "thread", threadId: "t-1" } })
        )._unsafeUnwrap();

        await migrate();

        expect(await owners()).toEqual([{ path: "notes/x.md", owner_kind: "thread", owner_id: "t-1", source_run: null }]);
    });

    it("keeps the report versions readable while it waits for the lock of the artifacts", async () => {
        const reader = await pool.connect();
        const versionsReader = await pool.connect();
        try {
            await reader.query("BEGIN");
            await reader.query("SELECT count(*) FROM cortex_artifacts");
            const migrated = migrateInATransaction();
            await waitForALockWait("cortex_artifacts");

            await versionsReader.query("SET statement_timeout = '500ms'");
            const { rows } = await versionsReader.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_report_versions");
            expect(rows).toEqual([{ n: 0 }]);

            await reader.query("COMMIT");
            await migrated;
        } finally {
            reader.release();
            versionsReader.release();
        }
    });

    it("stops at the lock timeout of the report versions, and changes no artifact", async () => {
        const reader = await pool.connect();
        try {
            await reader.query("BEGIN");
            await reader.query("SELECT count(*) FROM cortex_report_versions");
            const started = performance.now();
            const error = await migrateInATransaction().then(
                () => undefined,
                (thrown: unknown) => thrown,
            );
            const waited = performance.now() - started;
            await reader.query("ROLLBACK");

            expect(error).toMatchObject({ code: "55P03" });
            expect(waited).toBeGreaterThanOrEqual(VERSIONS_LOCK_TIMEOUT_MS);
            expect(waited).toBeLessThan(VERSIONS_LOCK_TIMEOUT_MS + 1_500);
            const { rows } = await pool.query(
                "SELECT column_name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_artifacts' AND column_name = 'owner_kind'",
            );
            expect(rows).toEqual([]);
        } finally {
            reader.release();
        }
    }, 10_000);

    it("waits for the lock of the report versions longer than the deadlock timeout, thus a wait behind an autovacuum cancels the autovacuum", async () => {
        const { rows } = await pool.query<{ above: boolean }>("SELECT ($1::text || 'ms')::interval > current_setting('deadlock_timeout')::interval AS above", [
            VERSIONS_LOCK_TIMEOUT_MS,
        ]);

        expect(rows).toEqual([{ above: true }]);
    });

    it("adds the time of the record of a report version", async () => {
        await migrate();

        const { rows } = await pool.query<{ data_type: string }>(
            "SELECT data_type FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = 'cortex_report_versions' AND column_name = 'recorded_at'",
        );
        expect(rows).toEqual([{ data_type: "timestamp with time zone" }]);
    });
});
