/**
 * The rows of `cortex_source_profiles`: the checks of the table, the claim and the request flag of a trigger, the
 * terminal write of a workflow, the empty profile, the read of a set of sources, the delete, and the orphan reconcile
 * over `dbos.workflow_status`.
 *
 * A trigger repeats two statements until one of them changes the row (design.md, decision 9). The helper
 * {@link triggerOnce} runs that loop, and a test that interleaves two triggers calls the statements one at a time.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { replaceFileIndexProfile } from "../file-index.js";
import {
    claimSourceProfile,
    completeEmptySourceProfile,
    completeSourceProfile,
    deleteSourceProfiles,
    failSourceProfile,
    readSourceProfiles,
    reclaimSourceProfile,
    reconcileOrphanedSourceProfiles,
    requestSourceProfile,
    type SourceProfile,
} from "../source-profiles.js";

const RESULT: DataProfileResult = { summary: "two count tables", groups: [], caveats: ["one batch"], profiledAt: "2026-12-16T10:00:00.000Z" };

async function read(pool: Pool, sourceId: string): Promise<SourceProfile | undefined> {
    return (await readSourceProfiles(pool, [sourceId]))._unsafeUnwrap()[0];
}

/** The loop of a trigger: set the flag of a `running` row, else claim the row for `workflowId`. */
async function triggerOnce(pool: Pool, sourceId: string, workflowId: string): Promise<"requested" | "claimed"> {
    for (let pass = 0; pass < 4; pass++) {
        if ((await requestSourceProfile(pool, sourceId))._unsafeUnwrap()) return "requested";
        if ((await claimSourceProfile(pool, sourceId, workflowId))._unsafeUnwrap()) return "claimed";
    }
    throw new Error("the trigger changed no row in 4 passes");
}

describe("the ledger of the source profiles", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("source-profiles"));
    });

    afterEach(async () => {
        await drop();
    });

    describe("the checks of the table", () => {
        it.each([["a/b"], [".."], ["."], ["project"], [""], ["a b"]])("refuses the source id %p", async (sourceId) => {
            const claimed = await claimSourceProfile(pool, sourceId, "wf-1");
            expect(claimed._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_source_profiles_source_id_check" });
        });

        it("takes a source id with each character of a safe id", async () => {
            expect((await claimSourceProfile(pool, "Src_1.v-2", "wf-1"))._unsafeUnwrap()).toBe(true);
        });

        it("refuses a running row with no workflow, a completed row with no completion time, and an unknown state", async () => {
            const insert = (values: string): Promise<unknown> =>
                pool.query(`INSERT INTO cortex_source_profiles (source_id, status, started_at, workflow_id, completed_at) VALUES ${values}`);
            await expect(insert("('s1', 'running', now(), NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_source_profiles_running_check" });
            await expect(insert("('s1', 'running', NULL, 'wf-1', NULL)")).rejects.toMatchObject({ constraint: "cortex_source_profiles_running_check" });
            await expect(insert("('s1', 'completed', now(), NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_source_profiles_completed_check" });
            await expect(insert("('s1', 'queued', now(), NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_source_profiles_status_check" });
        });
    });

    describe("the claim", () => {
        it("inserts a running row that names the workflow, with its start from the database clock", async () => {
            expect((await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap()).toBe(true);

            const row = await read(pool, "s1");
            expect(row).toMatchObject({ sourceId: "s1", status: "running", workflowId: "wf-1", requested: false, completedAt: null, result: null });
            const startedAt = row?.startedAt ?? "";
            expect(new Date(startedAt).toISOString()).toBe(startedAt);
        });

        it("refuses a running row, and the row keeps its workflow", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();

            expect((await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap()).toBe(false);
            expect((await read(pool, "s1"))?.workflowId).toBe("wf-1");
        });

        it("claims a completed row and a failed row again, and keeps the earlier result", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            expect((await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap()).toBe(true);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-2", completedAt: null, result: RESULT });

            (await failSourceProfile(pool, "s1", "wf-2", "boom"))._unsafeUnwrap();
            expect((await claimSourceProfile(pool, "s1", "wf-3"))._unsafeUnwrap()).toBe(true);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-3", error: null, result: RESULT });
        });
    });

    describe("the request flag", () => {
        it("sets the flag of a running row only", async () => {
            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();

            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(true);
            expect((await read(pool, "s1"))?.requested).toBe(true);

            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);
            expect((await read(pool, "s1"))?.requested).toBe(false);
        });
    });

    describe("the terminal write", () => {
        it("completes the row of its own workflow, clears the flag, and gives back the flag that it cleared", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();

            const written = (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            expect(written).toMatchObject({ stamped: true, requested: true });
            const row = await read(pool, "s1");
            expect(row).toMatchObject({ status: "completed", requested: false, result: RESULT, workflowId: "wf-1" });
            expect(written.stamped && written.completedAt).toBe(row?.completedAt ?? "");
            expect(written.stamped && written.startedAt).toBe(row?.startedAt ?? "");
        });

        it("fails the row of its own workflow with the reason, keeps the earlier result, and gives an unset flag", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            (await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap();

            expect((await failSourceProfile(pool, "s1", "wf-2", "boom"))._unsafeUnwrap()).toMatchObject({ stamped: true, requested: false });
            expect(await read(pool, "s1")).toMatchObject({ status: "failed", error: "boom", result: RESULT });
        });

        it("changes nothing for a late workflow that the row does not name", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await failSourceProfile(pool, "s1", "wf-1", "the claim expired"))._unsafeUnwrap();
            (await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();
            const before = await read(pool, "s1");

            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toEqual({ stamped: false });
            expect((await failSourceProfile(pool, "s1", "wf-1", "late"))._unsafeUnwrap()).toEqual({ stamped: false });
            expect(await read(pool, "s1")).toEqual(before);
        });

        it("changes nothing on a row that is no longer running, also for its own workflow", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            expect((await failSourceProfile(pool, "s1", "wf-1", "replayed"))._unsafeUnwrap()).toEqual({ stamped: false });
            expect((await read(pool, "s1"))?.status).toBe("completed");
        });

        it("completes the attempt of a source with no staged file with no result", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            (await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap();

            expect((await completeSourceProfile(pool, "s1", "wf-2", null))._unsafeUnwrap()).toMatchObject({ stamped: true });
            expect(await read(pool, "s1")).toMatchObject({ status: "completed", result: null, workflowId: "wf-2" });
            const { rows } = await pool.query<{ absent: boolean }>("SELECT result IS NULL AS absent FROM cortex_source_profiles WHERE source_id = 's1'");
            expect(rows).toEqual([{ absent: true }]);
        });
    });

    describe("the replay of a terminal write", () => {
        it.each([
            ["a completion", (pool: Pool) => completeSourceProfile(pool, "s1", "wf-1", RESULT), "completed"],
            ["a failure", (pool: Pool) => failSourceProfile(pool, "s1", "wf-1", "boom"), "failed"],
        ] as const)("gives the first outcome of %s again, with the flag that the first write cleared, and changes nothing", async (_label, write, status) => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();
            const first = (await write(pool))._unsafeUnwrap();
            const after = await read(pool, "s1");

            const replayed = (await write(pool))._unsafeUnwrap();

            expect(first).toMatchObject({ stamped: true, requested: true });
            expect(replayed).toEqual(first);
            expect(await read(pool, "s1")).toEqual(after);
            expect(after?.status).toBe(status);
        });

        it("gives an unset flag again when the first write cleared none", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            const first = (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toEqual(first);
            expect(first).toMatchObject({ stamped: true, requested: false });
        });

        it("gives the outcome of the first write to the replay of the failure of the next attempt, and of no other attempt", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            (await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();
            const first = (await failSourceProfile(pool, "s1", "wf-2", "did not start"))._unsafeUnwrap();

            expect(first).toMatchObject({ stamped: true, requested: true });
            expect((await failSourceProfile(pool, "s1", "wf-2", "did not start"))._unsafeUnwrap()).toEqual(first);
            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toEqual({ stamped: false });
        });

        it("gives no outcome to the replay after a trigger claimed the row", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            (await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap();

            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toEqual({ stamped: false });
        });
    });

    describe("the claim of the next attempt", () => {
        it("claims a settled row for the next workflow, and keeps the earlier result", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap()).toBe(true);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-2", result: RESULT, requested: false, completedAt: null });
        });

        it("gives the same claim again to the replay of the step, and starts the one next attempt", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await requestSourceProfile(pool, "s1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap()).toBe(true);
            const claimed = await read(pool, "s1");
            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap()).toBe(true);

            expect(await read(pool, "s1")).toEqual(claimed);
            expect(claimed).toMatchObject({ status: "running", workflowId: "wf-2", requested: false });
        });

        it("gives no claim to the replay after a trigger claimed the row for another workflow, and no claim to an attempt that did not end the row", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();
            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-other"))._unsafeUnwrap()).toBe(false);
            expect((await read(pool, "s1"))?.status).toBe("completed");

            (await claimSourceProfile(pool, "s1", "wf-9"))._unsafeUnwrap();
            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap()).toBe(false);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-9" });
        });

        it("claims no running row, and makes no row for a source that a removal deleted", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();

            expect((await reclaimSourceProfile(pool, "s1", "wf-2", "wf-1"))._unsafeUnwrap()).toBe(false);
            expect((await reclaimSourceProfile(pool, "gone", "wf-3", "wf-0"))._unsafeUnwrap()).toBe(false);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-1" });
            expect(await read(pool, "gone")).toBeUndefined();
        });
    });

    describe("two triggers and a profile", () => {
        it("a trigger that commits right after the terminal write starts a profile", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toMatchObject({ stamped: true, requested: false });

            expect(await triggerOnce(pool, "s1", "wf-2")).toBe("claimed");
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-2" });
        });

        it("a claim that loses to another trigger sets the flag in the next pass", async () => {
            // Trigger A finds no running row, then trigger B claims before the claim of A.
            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);
            expect(await triggerOnce(pool, "s1", "wf-b")).toBe("claimed");
            expect((await claimSourceProfile(pool, "s1", "wf-a"))._unsafeUnwrap()).toBe(false);

            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(true);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-b", requested: true });
        });

        it("a profile that settles between the two statements of a trigger gets a new claim", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            // The claim of the trigger finds the running row, then the profile settles before the flag of the trigger.
            expect((await claimSourceProfile(pool, "s1", "wf-2"))._unsafeUnwrap()).toBe(false);
            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toMatchObject({ stamped: true, requested: false });
            expect((await requestSourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);

            expect(await triggerOnce(pool, "s1", "wf-2")).toBe("claimed");
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-2", requested: false });
        });

        it("a second trigger between the claim and the start of the first gives one profile and one more attempt", async () => {
            expect(await triggerOnce(pool, "s1", "wf-1")).toBe("claimed");
            expect(await triggerOnce(pool, "s1", "wf-2")).toBe("requested");

            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-1", requested: true });
            expect((await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap()).toMatchObject({ stamped: true, requested: true });
        });
    });

    describe("the empty profile", () => {
        it("completes a source with no row, and a settled row, with no workflow and no result", async () => {
            expect((await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(true);
            const row = await read(pool, "s1");
            expect(row).toMatchObject({ status: "completed", workflowId: null, result: null, requested: false });
            expect(row?.startedAt).toBe(row?.completedAt ?? "");

            (await claimSourceProfile(pool, "s2", "wf-1"))._unsafeUnwrap();
            (await failSourceProfile(pool, "s2", "wf-1", "boom"))._unsafeUnwrap();
            expect((await completeEmptySourceProfile(pool, "s2"))._unsafeUnwrap()).toBe(true);
            expect(await read(pool, "s2")).toMatchObject({ status: "completed", error: null, workflowId: null });
        });

        it("deletes the index rows of the source with the same statement, and keeps the rows of another source", async () => {
            for (const sourceId of ["s1", "s2"]) {
                (await claimSourceProfile(pool, sourceId, `wf-${sourceId}`))._unsafeUnwrap();
                const row = { type: "input-group", entry: "group/g", embedding: [1, 0, 0] } as const;
                (await replaceFileIndexProfile(pool, { kind: "source", sourceId }, [[row]]))._unsafeUnwrap();
                (await completeSourceProfile(pool, sourceId, `wf-${sourceId}`, RESULT))._unsafeUnwrap();
            }

            expect((await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(true);

            const { rows } = await pool.query<{ source_id: string }>("SELECT source_id FROM cortex_file_index ORDER BY source_id");
            expect(rows).toEqual([{ source_id: "s2" }]);
        });

        it("keeps the index rows of a running attempt, because it completes nothing", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            const row = { type: "input-group", entry: "group/g", embedding: [1, 0, 0] } as const;
            (await replaceFileIndexProfile(pool, { kind: "source", sourceId: "s1" }, [[row]]))._unsafeUnwrap();

            expect((await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);

            expect((await pool.query("SELECT 1 FROM cortex_file_index WHERE source_id = 's1'")).rowCount).toBe(1);
        });

        it("leaves the rows of a later profile alone, and rejects the page of an earlier replace that ends after the completion", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            let release: () => void = () => undefined;
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            let reached: () => void = () => undefined;
            const atFirstPage = new Promise<void>((resolve) => {
                reached = resolve;
            });
            const entry = (name: string): { type: "input-group"; entry: string; embedding: number[] } => ({
                type: "input-group",
                entry: name,
                embedding: [1, 0, 0],
            });
            async function* earlier(): AsyncGenerator<{ type: "input-group"; entry: string; embedding: number[] }[]> {
                yield [entry("group/a")];
                reached();
                await held;
                yield [entry("group/b")];
            }
            const replace = replaceFileIndexProfile(pool, { kind: "source", sourceId: "s1" }, earlier());
            await atFirstPage;
            // The row of the earlier attempt settles with a failure, then the source has no file and completes empty.
            (await failSourceProfile(pool, "s1", "wf-1", "orphan"))._unsafeUnwrap();
            expect((await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(true);
            release();
            (await replace)._unsafeUnwrap();

            const { rows } = await pool.query<{ entry: string }>("SELECT entry FROM cortex_file_index WHERE source_id = 's1'");
            expect(rows).toEqual([]);
        });

        it("deletes the row of a page that commits while the completion waits for the profile row", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            (await completeSourceProfile(pool, "s1", "wf-1", RESULT))._unsafeUnwrap();

            // A page of a replace: it holds the share lock of the profile row, and its row is not committed.
            const page = await pool.connect();
            try {
                await page.query("BEGIN");
                await page.query("SELECT 1 FROM cortex_source_profiles WHERE source_id = 's1' FOR SHARE");
                await page.query(
                    `INSERT INTO cortex_file_index (source_id, type, entry, embedding, generation)
                     VALUES ('s1', 'input-group', 'group/g', '[1,0,0]', nextval('cortex_file_index_generation'))`,
                );

                const completion = completeEmptySourceProfile(pool, "s1");
                // The wait is on the server (`pg_sleep`), and it ends when a statement of the completion waits for a lock.
                for (let waited = false; !waited;) {
                    const { rows } = await pool.query<{ waited: boolean }>(
                        `SELECT pg_sleep(0.02) IS NOT NULL AND EXISTS (
                             SELECT FROM pg_stat_activity
                             WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query LIKE '%cortex_source_profiles%') AS waited`,
                    );
                    waited = rows[0]?.waited ?? false;
                }
                await page.query("COMMIT");
                expect((await completion)._unsafeUnwrap()).toBe(true);
            } finally {
                page.release();
            }

            expect((await pool.query("SELECT 1 FROM cortex_file_index WHERE source_id = 's1'")).rowCount).toBe(0);
        });

        it("leaves a running row to its attempt", async () => {
            (await claimSourceProfile(pool, "s1", "wf-1"))._unsafeUnwrap();

            expect((await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap()).toBe(false);
            expect(await read(pool, "s1")).toMatchObject({ status: "running", workflowId: "wf-1" });
        });
    });

    describe("the read and the delete", () => {
        it("reads the rows of a set of sources in one statement, and skips a source with no row", async () => {
            (await claimSourceProfile(pool, "s2", "wf-2"))._unsafeUnwrap();
            (await completeEmptySourceProfile(pool, "s1"))._unsafeUnwrap();

            const rows = (await readSourceProfiles(pool, ["s2", "missing", "s1"]))._unsafeUnwrap();
            expect(rows.map((row) => [row.sourceId, row.status])).toEqual([
                ["s1", "completed"],
                ["s2", "running"],
            ]);
            expect((await readSourceProfiles(pool, []))._unsafeUnwrap()).toEqual([]);
        });

        it("deletes the rows of a set of sources, a second delete finds none, and an empty set deletes nothing", async () => {
            for (const sourceId of ["s1", "s2", "s3"]) (await claimSourceProfile(pool, sourceId, `wf-${sourceId}`))._unsafeUnwrap();

            expect((await deleteSourceProfiles(pool, ["s1", "s3", "missing"]))._unsafeUnwrap()).toBe(2);
            expect((await deleteSourceProfiles(pool, ["s1"]))._unsafeUnwrap()).toBe(0);
            expect((await deleteSourceProfiles(pool, []))._unsafeUnwrap()).toBe(0);
            expect((await readSourceProfiles(pool, ["s1", "s2", "s3"]))._unsafeUnwrap().map((row) => row.sourceId)).toEqual(["s2"]);
        });
    });
});

// The reconcile reads the real `dbos.workflow_status`, thus it runs against a launched engine. Each test adds rows
// with its own workflow ids, and it changes no row of another test.
describe("the orphan reconcile of the source profiles", () => {
    let rig: DbosTestRig;

    beforeAll(async () => {
        rig = await setupDbosForTests("source_profile_orphans");
    });

    afterAll(async () => {
        await rig.drop();
    });

    async function workflow(workflowId: string, status: string): Promise<void> {
        await rig.pool.query({
            text: "INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, $2, 'source-profile')",
            values: [workflowId, status],
        });
    }

    async function claimedAgo(sourceId: string, workflowId: string, seconds: number): Promise<void> {
        expect((await claimSourceProfile(rig.pool, sourceId, workflowId))._unsafeUnwrap()).toBe(true);
        await rig.pool.query({
            text: "UPDATE cortex_source_profiles SET started_at = clock_timestamp() - make_interval(secs => $2) WHERE source_id = $1",
            values: [sourceId, seconds],
        });
    }

    it.each([["SUCCESS"], ["ERROR"], ["CANCELLED"], ["MAX_RECOVERY_ATTEMPTS_EXCEEDED"]])("fails a running row whose workflow ended as %s", async (status) => {
        const sourceId = rig.nextWorkflowId("ended-");
        const workflowId = rig.nextWorkflowId("sourceprofile-");
        await claimedAgo(sourceId, workflowId, 1);
        await workflow(workflowId, status);

        expect((await reconcileOrphanedSourceProfiles(rig.pool, sourceId))._unsafeUnwrap()).toEqual([sourceId]);
        const row = await read(rig.pool, sourceId);
        expect(row).toMatchObject({ status: "failed", requested: false });
        expect(row?.completedAt).not.toBeNull();
    });

    it.each([["PENDING"], ["ENQUEUED"], ["DELAYED"]])("leaves a running row whose workflow is %s", async (status) => {
        const sourceId = rig.nextWorkflowId("live-");
        const workflowId = rig.nextWorkflowId("sourceprofile-");
        await claimedAgo(sourceId, workflowId, 600);
        await workflow(workflowId, status);

        expect((await reconcileOrphanedSourceProfiles(rig.pool, sourceId))._unsafeUnwrap()).toEqual([]);
        expect((await read(rig.pool, sourceId))?.status).toBe("running");
    });

    it("gives no outcome to the terminal write of a workflow that the reconcile failed", async () => {
        const sourceId = rig.nextWorkflowId("failed-");
        const workflowId = rig.nextWorkflowId("sourceprofile-");
        await claimedAgo(sourceId, workflowId, 600);
        (await reconcileOrphanedSourceProfiles(rig.pool, sourceId))._unsafeUnwrap();
        expect((await read(rig.pool, sourceId))?.status).toBe("failed");

        expect((await completeSourceProfile(rig.pool, sourceId, workflowId, RESULT))._unsafeUnwrap()).toEqual({ stamped: false });
        expect((await failSourceProfile(rig.pool, sourceId, workflowId, "late"))._unsafeUnwrap()).toEqual({ stamped: false });
    });

    it("fails a claim older than the grace whose workflow does not exist, and leaves a younger one", async () => {
        const old = rig.nextWorkflowId("old-");
        const young = rig.nextWorkflowId("young-");
        await claimedAgo(old, rig.nextWorkflowId("sourceprofile-"), 61);
        await claimedAgo(young, rig.nextWorkflowId("sourceprofile-"), 30);

        expect((await reconcileOrphanedSourceProfiles(rig.pool))._unsafeUnwrap()).toEqual([old]);
        expect((await read(rig.pool, young))?.status).toBe("running");
    });

    it("reads the workflow of a source id with `_` by its key, not a workflow of another source", async () => {
        const suffix = rig.nextWorkflowId("");
        const underscored = `a_c-${suffix}`;
        const other = `abc-${suffix}`;
        await claimedAgo(underscored, `sourceprofile:a_c-${suffix}:n1`, 120);
        await workflow(`sourceprofile:abc-${suffix}:n1`, "PENDING");
        await claimedAgo(other, `sourceprofile:abc-${suffix}:n1`, 120);

        expect((await reconcileOrphanedSourceProfiles(rig.pool, underscored))._unsafeUnwrap()).toEqual([underscored]);
        expect((await reconcileOrphanedSourceProfiles(rig.pool, other))._unsafeUnwrap()).toEqual([]);
    });

    it("lets a late terminal write of the failed workflow change nothing after the next claim", async () => {
        const sourceId = rig.nextWorkflowId("late-");
        const dead = rig.nextWorkflowId("sourceprofile-");
        await claimedAgo(sourceId, dead, 1);
        await workflow(dead, "ERROR");
        (await reconcileOrphanedSourceProfiles(rig.pool, sourceId))._unsafeUnwrap();
        const next = rig.nextWorkflowId("sourceprofile-");
        expect((await claimSourceProfile(rig.pool, sourceId, next))._unsafeUnwrap()).toBe(true);

        expect((await completeSourceProfile(rig.pool, sourceId, dead, RESULT))._unsafeUnwrap()).toEqual({ stamped: false });
        expect(await read(rig.pool, sourceId)).toMatchObject({ status: "running", workflowId: next });
    });
});
