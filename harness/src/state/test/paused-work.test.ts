/**
 * The rows of `cortex_paused_work`, their migration, and the migration that ends the suspended rows of a database
 * from before the pause.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import { errAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import type { RunSession } from "../../auth/types.js";
import type { PauseWaiter } from "../../contracts/chat-parts.js";
import { Kysely, PostgresDialect } from "kysely";
import type { Migration } from "kysely/migration";

import { withSchemaBesideEngine } from "../../__tests__/setup/postgres.js";
import { HOLD_MESSAGE, RESUME_MESSAGE } from "../../workflows/pause.js";
import { withTransaction, type DbError, type TransactionQuerier } from "../../lib/db-result.js";
import { initCortexState } from "../init.js";
import { insertRun, lockRun, queryRun, updateRunStatus } from "../runs.js";
import { endTheSuspendedRuns } from "../migrations/20261028120100_end_the_suspended_runs.js";
import { recordThePausedWork } from "../migrations/20261028120000_record_the_paused_work.js";
import { recordTheWaiterOfAPause } from "../migrations/20261102120000_record_the_waiter_of_a_pause.js";
import {
    clearInPlaceWait,
    clearPause,
    clearPauses,
    clearPausesOfWork,
    endPausedRun,
    isRunPaused,
    queryPauses,
    queryPausesOfWork,
    readInPlaceWait,
    readRunCredentialState,
    recordInPlaceWait,
    recordPause,
    type AnalysisPauseRecord,
    type InPlaceRow,
    type InPlaceTopic,
    type PauseRecord,
    type RunCredentialState,
} from "../paused-work.js";
import { forgetMigrationsForReplay } from "./migration-replay.js";

setDefaultTimeout(60_000);

let pool: Pool;
let drop: () => Promise<void>;
let rig: DbosTestRig;
/** The workflow rows of one test, which go after it, because `dbos.workflow_status` is shared. */
const workflows: string[] = [];

// The rig launches DBOS, which makes the `dbos` schema that the pause of a run reads.
beforeAll(async () => {
    rig = await setupDbosForTests("paused_work");
});

afterAll(async () => {
    await rig.drop();
});

beforeEach(async () => {
    ({ pool, drop } = await withSchemaBesideEngine("paused-work"));
});

afterEach(async () => {
    // The delete of a workflow row also deletes its messages.
    await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [workflows.splice(0)]);
    await drop();
});

/**
 * Run one migration over the schema of the test. The whole chain ends the work of an earlier release, and it deletes
 * each paused row, thus a test of what one migration keeps runs that migration alone.
 */
async function runAlone(migration: Migration): Promise<void> {
    const db = new Kysely<unknown>({
        dialect: new PostgresDialect({ pool: { connect: () => pool.connect(), end: () => Promise.resolve(), options: pool.options } }),
    });
    try {
        await migration.up(db);
    } finally {
        await db.destroy();
    }
}

function pause(overrides: Partial<AnalysisPauseRecord> & Pick<PauseRecord, "workflowId">): AnalysisPauseRecord {
    return {
        workId: "run-1",
        workKind: "run",
        analysisId: "a1",
        userId: null,
        state: "paused",
        cause: { kind: "host", reason: "payment_required" },
        attempt: 0,
        topic: `pause:${overrides.workflowId}`,
        pausedAt: "2026-10-28T10:00:00.000Z",
        ...overrides,
    };
}

async function record(...records: PauseRecord[]): Promise<void> {
    for (const each of records) (await recordPause(pool, each))._unsafeUnwrap();
}

async function workflowsOf(workId: string, analysisId = "a1"): Promise<string[]> {
    return (await queryPausesOfWork(pool, { analysisId }, workId))._unsafeUnwrap().map((row) => row.workflowId);
}

describe("the rows of the paused work", () => {
    it("reads back each value that a row records, for each cause and state", async () => {
        const retrying = pause({
            workflowId: "wf-turn",
            workId: "turn-1",
            workKind: "turn",
            threadId: "thread-1",
            userId: "u1",
            state: "retrying",
            cause: { kind: "outage" },
            attempt: 2,
            retryAt: "2026-10-28T10:05:00.000Z",
        });
        const credential = pause({ workflowId: "wf-credential", workId: "run-3", cause: { kind: "credential" } });
        const host = pause({ workflowId: "wf-step" });
        await record(retrying, credential, host);

        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "turn-1"))._unsafeUnwrap()).toEqual([retrying]);
        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "run-3"))._unsafeUnwrap()).toEqual([credential]);
        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap()).toEqual([host]);
    });

    it("reads back the user of each row, and null for a row with no person", async () => {
        await record(pause({ workflowId: "wf-person", workId: "work-person", userId: "u1" }), pause({ workflowId: "wf-nobody", workId: "work-nobody" }));

        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "work-person"))._unsafeUnwrap().map((row) => row.userId)).toEqual(["u1"]);
        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "work-nobody"))._unsafeUnwrap().map((row) => row.userId)).toEqual([null]);
    });

    it("replaces the user of a row that a new pause of the workflow rewrites", async () => {
        await record(pause({ workflowId: "wf-1", userId: "u1" }));
        await record(pause({ workflowId: "wf-1", userId: "u2" }));

        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap().map((row) => row.userId)).toEqual(["u2"]);
    });

    it("reads back each kind of waiter", async () => {
        const waiters: PauseWaiter[] = [
            { kind: "turn" },
            { kind: "sub-agent", agentId: "planner" },
            { kind: "step", stepId: "s1" },
            { kind: "synthesis" },
            { kind: "run" },
            { kind: "profile" },
        ];
        const records = waiters.map((waiter, index) => pause({ workflowId: `wf-${index}`, workId: `work-${index}`, waiter }));
        await record(...records);

        const rows = (await queryPauses(pool, "a1"))._unsafeUnwrap();

        expect(rows.map((row) => row.waiter)).toEqual(waiters);
    });

    it("replaces the waiter of a workflow that pauses again", async () => {
        await record(pause({ workflowId: "wf-1", waiter: { kind: "run" } }));
        const again = pause({ workflowId: "wf-1", waiter: { kind: "synthesis" } });

        await record(again);

        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap()).toEqual([again]);
    });

    it("reads a row with a NULL waiter as a row with no waiter", async () => {
        await pool.query(
            `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at)
             VALUES ('wf-old', 'run-1', 'run', 'a1', 'paused', '{"kind":"outage"}', 0, 'pause:wf-old', NOW())`,
        );

        const [row] = (await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap();

        expect(row?.workflowId).toBe("wf-old");
        expect(row?.waiter).toBeUndefined();
    });

    it("reads back the run session of the pause of a run, with the opaque auth of the host", async () => {
        const runSession = {
            identity: { user: "u-1", org: "org-1" },
            scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
            provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
            runFrame: { runId: "run-1", stepId: "step-a" },
            auth: { credential: { kind: "mandate", mandateId: "m-1" }, orgId: "o-1" },
        };
        // The host writes its own auth into the session, thus the row goes in as the JSON that a workflow writes.
        await pool.query(
            `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at, run_session)
             VALUES ('wf-run', 'run-1', 'run', 'a1', 'paused', '{"kind":"outage"}', 0, 'pause:wf-run', NOW(), $1)`,
            [JSON.stringify(runSession)],
        );

        const [row] = (await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap();
        const stored: unknown = row?.runSession;
        expect(stored).toEqual(runSession);
    });

    it("replaces the row of a workflow that pauses again", async () => {
        await record(pause({ workflowId: "wf-1", state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:01:00.000Z" }));
        const again = pause({ workflowId: "wf-1", attempt: 1, topic: "pause:second", pausedAt: "2026-10-28T10:02:00.000Z" });

        await record(again);

        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap()).toEqual([again]);
    });

    it("lists the rows of one analysis, the oldest pause first", async () => {
        await record(
            pause({ workflowId: "wf-late", workId: "run-2", pausedAt: "2026-10-28T12:00:00.000Z" }),
            pause({ workflowId: "wf-b", pausedAt: "2026-10-28T11:00:00.000Z" }),
            pause({ workflowId: "wf-a", pausedAt: "2026-10-28T11:00:00.000Z" }),
            pause({ workflowId: "wf-elsewhere", analysisId: "a2", pausedAt: "2026-10-28T09:00:00.000Z" }),
        );

        const rows = (await queryPauses(pool, "a1"))._unsafeUnwrap();

        expect(rows.map((row) => row.workflowId)).toEqual(["wf-a", "wf-b", "wf-late"]);
    });

    it("lists the rows of each analysis, the oldest pause first, when no analysis is named", async () => {
        await record(
            pause({ workflowId: "wf-a2", analysisId: "a2", workId: "run-2", pausedAt: "2026-10-28T09:00:00.000Z" }),
            pause({ workflowId: "wf-a1", pausedAt: "2026-10-28T10:00:00.000Z" }),
        );

        const rows = (await queryPauses(pool))._unsafeUnwrap();

        expect(rows.map((row) => [row.workflowId, row.analysisId])).toEqual([
            ["wf-a2", "a2"],
            ["wf-a1", "a1"],
        ]);
    });

    it("lists nothing when no analysis has a paused work", async () => {
        expect((await queryPauses(pool))._unsafeUnwrap()).toEqual([]);
    });

    it("reads the rows of a work only in its own analysis", async () => {
        await record(pause({ workflowId: "wf-1" }), pause({ workflowId: "wf-other", workId: "run-2" }));

        expect(await workflowsOf("run-1")).toEqual(["wf-1"]);
        expect(await workflowsOf("run-1", "a2")).toEqual([]);
    });

    it("deletes the row of one workflow, and a second delete changes nothing", async () => {
        await record(pause({ workflowId: "wf-1" }), pause({ workflowId: "wf-2" }));

        (await clearPause(pool, "wf-1"))._unsafeUnwrap();
        (await clearPause(pool, "wf-1"))._unsafeUnwrap();

        expect(await workflowsOf("run-1")).toEqual(["wf-2"]);
    });

    it("deletes the rows of a set of workflows in one call", async () => {
        await record(pause({ workflowId: "wf-1" }), pause({ workflowId: "wf-2" }), pause({ workflowId: "wf-3" }));

        (await clearPauses(pool, ["wf-1", "wf-3"]))._unsafeUnwrap();

        expect(await workflowsOf("run-1")).toEqual(["wf-2"]);
    });

    it("deletes each row of one work, and keeps the rows of other work", async () => {
        await record(pause({ workflowId: "wf-1" }), pause({ workflowId: "wf-2" }), pause({ workflowId: "wf-other", workId: "run-2" }));

        (await clearPausesOfWork(pool, "run-1"))._unsafeUnwrap();

        expect(await workflowsOf("run-1")).toEqual([]);
        expect(await workflowsOf("run-2")).toEqual(["wf-other"]);
    });
});

const runSession: RunSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
    runFrame: { runId: "run-1" },
    auth: {},
};

async function workflow(status = "PENDING"): Promise<string> {
    const workflowId = rig.nextWorkflowId("credential-");
    workflows.push(workflowId);
    await pool.query("INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, $2, 'paused-work-test')", [workflowId, status]);
    return workflowId;
}

async function waiting(overrides: Partial<AnalysisPauseRecord> = {}, status?: string): Promise<AnalysisPauseRecord> {
    const row = pause({ runSession, ...overrides, workflowId: await workflow(status) });
    await record(row);
    return row;
}

/** The send of `work.resume`: the key of the send is the topic of the pause. */
const resume = (row: PauseRecord): Promise<void> => DBOS.send(row.workflowId, RESUME_MESSAGE, row.topic, row.topic);

/** The send of `work.hold`. */
const hold = (row: PauseRecord): Promise<void> => DBOS.send(row.workflowId, HOLD_MESSAGE, row.topic, `${row.topic}:hold`);

describe("the state of the run credential that a waiting workflow reads", () => {
    async function read(workflowId: string, workId = "run-1"): Promise<RunCredentialState> {
        return (await readRunCredentialState(pool, { workflowId, workId }))._unsafeUnwrap();
    }

    it("is suspended for a paused row with a run session and a live workflow, also for a sibling of the work that has no row", async () => {
        await waiting();
        const sibling = await workflow();

        expect(await read(sibling)).toEqual({ live: true, suspended: true });
    });

    it("is not live but suspended for a canceled workflow while a sibling of the work still waits", async () => {
        await waiting();
        const canceled = await waiting({}, "CANCELLED");

        expect(await read(canceled.workflowId)).toEqual({ live: false, suspended: true });
    });

    it("is not live for an unknown workflow id", async () => {
        expect(await read("credential-unknown")).toEqual({ live: false, suspended: false });
    });

    it("is not suspended for a work with no row", async () => {
        const own = await workflow();

        expect(await read(own)).toEqual({ live: true, suspended: false });
    });

    it("is not suspended for a wait that retries on a timer", async () => {
        const row = await waiting({ state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:05:00.000Z" });

        expect(await read(row.workflowId)).toEqual({ live: true, suspended: false });
    });

    it("is not suspended for a row with no run session", async () => {
        const row = await waiting({ runSession: undefined });

        expect(await read(row.workflowId)).toEqual({ live: true, suspended: false });
    });

    it("is not live and not suspended for the row of a canceled workflow", async () => {
        const row = await waiting({}, "CANCELLED");

        expect(await read(row.workflowId)).toEqual({ live: false, suspended: false });
    });

    it("is not suspended while the message of a resume waits", async () => {
        const row = await waiting();
        await resume(row);

        expect(await read(row.workflowId)).toEqual({ live: true, suspended: false });
    });

    it("is not suspended after the workflow consumed the message of a resume", async () => {
        const row = await waiting();
        await resume(row);
        // `DBOS.recv` runs only in a workflow, and it marks the row that it consumes.
        const consumed = await pool.query("UPDATE dbos.notifications SET consumed = true WHERE destination_uuid = $1", [row.workflowId]);

        expect(consumed.rowCount).toBe(1);
        expect(await read(row.workflowId)).toEqual({ live: true, suspended: false });
    });

    it("is suspended when only the message of a hold is there", async () => {
        const row = await waiting();
        await hold(row);

        expect(await read(row.workflowId)).toEqual({ live: true, suspended: true });
    });

    it("is suspended when a resume reached one row of the work and not the other", async () => {
        const resumed = await waiting();
        await resume(resumed);
        await waiting();

        expect(await read(resumed.workflowId)).toEqual({ live: true, suspended: true });
    });

    it("does not count the row of a different work", async () => {
        const other = await waiting({ workId: "run-2" });
        const own = await workflow();

        expect(await read(own)).toEqual({ live: true, suspended: false });
        expect(await read(other.workflowId, "run-2")).toEqual({ live: true, suspended: true });
    });
});

describe("the record of a pause of a run", () => {
    async function run(runId = "run-1"): Promise<void> {
        (await insertRun(pool, { runId, analysisId: "a1", workflowName: "executeAnalysis" }))._unsafeUnwrap();
    }

    async function recordsOf(runId = "run-1"): Promise<{ pause_id: string; analysis_id: string; cause: string; paused_at: Date }[]> {
        const { rows } = await pool.query<{ pause_id: string; analysis_id: string; cause: string; paused_at: Date }>(
            "SELECT pause_id, analysis_id, cause, paused_at FROM cortex_run_pauses WHERE run_id = $1 ORDER BY paused_at",
            [runId],
        );
        return rows;
    }

    it("The record stays after the resume", async () => {
        await run();
        const row = await waiting();

        await resume(row);
        (await clearPause(pool, row.workflowId))._unsafeUnwrap();

        expect(await workflowsOf("run-1")).toEqual([]);
        expect(await recordsOf()).toMatchObject([{ pause_id: row.topic, analysis_id: "a1", cause: "host" }]);
    });

    it("The record of a sign-in names no server", async () => {
        await run();
        const url = "https://mcp.example.test/sse";

        await waiting({ cause: { kind: "sign-in", target: { kind: "mcp", url }, owner: "user" } });

        const { rows } = await pool.query("SELECT * FROM cortex_run_pauses");
        expect(rows).toMatchObject([{ run_id: "run-1", cause: "sign-in" }]);
        expect(JSON.stringify(rows)).not.toContain(url);
    });

    it("Two pauses with no run session leave no record", async () => {
        await run();

        await waiting({ runSession: undefined });
        await waiting({ runSession: undefined });

        expect(await workflowsOf("run-1")).toHaveLength(2);
        expect(await recordsOf()).toEqual([]);
    });

    it("A delete of the row of the run removes its records", async () => {
        await run();
        await run("run-2");
        await waiting();
        const kept = await waiting({ workId: "run-2" });

        await pool.query("DELETE FROM cortex_runs WHERE run_id = 'run-1'");

        expect(await recordsOf()).toEqual([]);
        expect((await recordsOf("run-2")).map((each) => each.pause_id)).toEqual([kept.topic]);
    });

    it("Two steps that pause together leave one record, 10 times", async () => {
        for (let turn = 0; turn < 10; turn += 1) {
            const workId = `run-together-${turn}`;
            await run(workId);
            const steps = [pause({ workflowId: await workflow(), workId, runSession }), pause({ workflowId: await workflow(), workId, runSession })];

            const written = await Promise.all(steps.map((step) => recordPause(pool, step)));

            for (const result of written) result._unsafeUnwrap();
            expect((await recordsOf(workId)).map((each) => each.cause)).toEqual(["host"]);
            expect(await workflowsOf(workId)).toEqual(steps.map((step) => step.workflowId).sort());
        }
    });

    it("A pause after a resume leaves a new record", async () => {
        await run();
        const first = await waiting();
        const second = await waiting();
        await resume(first);
        await resume(second);

        await record({ ...first, topic: `${first.topic}:again` });

        expect((await recordsOf()).map((each) => each.pause_id)).toEqual([first.topic, `${first.topic}:again`]);
    });

    it("A step of the pause that runs again", async () => {
        await run();
        const row = await waiting();

        await record(row);

        expect((await recordsOf()).map((each) => each.pause_id)).toEqual([row.topic]);
    });

    it("leaves no record while a sibling holds the credential suspended", async () => {
        await run();
        const first = await waiting();

        await waiting();

        expect((await recordsOf()).map((each) => each.pause_id)).toEqual([first.topic]);
    });

    it("leaves a new record beside the row of a canceled sibling", async () => {
        await run();
        await waiting({}, "CANCELLED");

        const row = await waiting();

        expect(await recordsOf()).toHaveLength(2);
        expect((await recordsOf()).at(-1)?.pause_id).toBe(row.topic);
    });

    it("A hold leaves a record", async () => {
        await run();
        const retrying = await waiting({ state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:05:00.000Z" });
        expect(await recordsOf()).toEqual([]);
        const before = new Date();

        await record({ ...retrying, state: "paused", retryAt: undefined });

        const [held, ...rest] = await recordsOf();
        expect(rest).toEqual([]);
        expect(held?.cause).toBe("outage");
        expect(held?.paused_at.getTime()).toBeGreaterThanOrEqual(before.getTime());
    });

    it("The timer of an outage leaves no record, nor does a turn or a profile", async () => {
        await run();
        await waiting({ state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:05:00.000Z" });
        await waiting({ workKind: "turn", runSession: undefined });
        await record({ ...pause({ workflowId: "wf-profile" }), workKind: "profile" });

        expect(await recordsOf()).toEqual([]);
    });

    it("writes no record for a run with no row in its analysis", async () => {
        await run();

        const row = await waiting({ analysisId: "a2" });

        expect(await recordsOf()).toEqual([]);
        expect(await workflowsOf("run-1", "a2")).toEqual([row.workflowId]);
    });

    it("writes the record of a run whose row ended", async () => {
        await run();
        (await updateRunStatus(pool, "run-1", "canceled"))._unsafeUnwrap();

        const row = await waiting();

        expect((await recordsOf()).map((each) => each.pause_id)).toEqual([row.topic]);
        expect(await workflowsOf("run-1")).toEqual([row.workflowId]);
    });
});

describe("the end of a paused run and the lock of a resume", () => {
    const RUN = { runId: "run-1", analysisId: "a1" };
    const REASON = "Run canceled";
    const clients: PoolClient[] = [];

    beforeEach(async () => {
        (await insertRun(pool, { ...RUN, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    });

    // A destroyed connection takes its open transaction with it, also after a test that failed.
    afterEach(() => {
        for (const client of clients.splice(0)) client.release(true);
    });

    async function transaction(begin = "BEGIN"): Promise<PoolClient> {
        const client = await pool.connect();
        clients.push(client);
        await client.query(begin);
        return client;
    }

    /** Resolve when a different backend waits for a lock that the backend of `holder` holds. */
    async function someoneWaitsOn(holder: PoolClient): Promise<void> {
        const { rows } = await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
        const deadline = Date.now() + 3_000;
        while (Date.now() < deadline) {
            const blocked = await pool.query("SELECT 1 FROM pg_stat_activity WHERE $1::int = ANY(pg_blocking_pids(pid))", [rows[0]?.pid]);
            if ((blocked.rowCount ?? 0) > 0) return;
            await sleep(10);
        }
        throw new Error("no backend waits for the holder of the lock");
    }

    async function rowOfRun(): Promise<{ status?: string; completedAt?: string | null; error?: string | null }> {
        const row = (await queryRun(pool, RUN.runId))._unsafeUnwrap();
        return { status: row?.status, completedAt: row?.completedAt, error: row?.error };
    }

    const RUNNING = { status: "running", completedAt: null, error: null };

    /** The answer of the check without a lock, then the end in a transaction of its own. */
    async function end(run = RUN): Promise<{ paused: boolean; ended: boolean }> {
        const paused = (await isRunPaused(pool, run.runId))._unsafeUnwrap();
        const ended = (await withTransaction(pool, "test.endPausedRun", (client) => endPausedRun(client, run, REASON)))._unsafeUnwrap();
        return { paused, ended };
    }

    it("cancels a paused run with the time and the reason, one time", async () => {
        await waiting();

        expect(await end()).toEqual({ paused: true, ended: true });

        const canceled = await rowOfRun();
        expect(canceled).toMatchObject({ status: "canceled", error: REASON });
        expect(typeof canceled.completedAt).toBe("string");
        expect(await end()).toEqual({ paused: false, ended: false });
    });

    it("cancels a run while a resume reached one paused step and not the other", async () => {
        await resume(await waiting());
        await waiting();

        expect(await end()).toEqual({ paused: true, ended: true });
    });

    it("cancels a run whose step holds only a hold", async () => {
        await hold(await waiting());

        expect(await end()).toEqual({ paused: true, ended: true });
    });

    it("keeps a run with no wait", async () => {
        expect(await end()).toEqual({ paused: false, ended: false });
        expect(await rowOfRun()).toEqual(RUNNING);
    });

    it("keeps a run that waits only in retrying", async () => {
        await waiting({ state: "retrying", cause: { kind: "outage" }, retryAt: "2026-10-28T10:05:00.000Z" });

        expect(await end()).toEqual({ paused: false, ended: false });
        expect(await rowOfRun()).toEqual(RUNNING);
    });

    it("keeps a run whose resume is sent", async () => {
        await resume(await waiting());

        expect(await end()).toEqual({ paused: false, ended: false });
        expect(await rowOfRun()).toEqual(RUNNING);
    });

    it("keeps a run whose paused workflow ended", async () => {
        await waiting({}, "CANCELLED");

        expect(await end()).toEqual({ paused: false, ended: false });
        expect(await rowOfRun()).toEqual(RUNNING);
    });

    it("keeps the terminal row of a run that still has a row of a pause", async () => {
        await waiting();
        (await updateRunStatus(pool, RUN.runId, "failed", "boom"))._unsafeUnwrap();
        const ended = await rowOfRun();

        expect(await end()).toEqual({ paused: false, ended: false });
        expect(await rowOfRun()).toEqual(ended);
    });

    it("keeps a paused run that a different analysis names", async () => {
        await waiting();

        expect(await end({ runId: RUN.runId, analysisId: "a2" })).toEqual({ paused: true, ended: false });
        expect(await rowOfRun()).toEqual(RUNNING);
    });

    it("leaves the run paused when the transaction of the caller rolls back", async () => {
        await waiting();
        let ended: boolean | undefined;

        const outcome = await withTransaction<never, DbError | "launch failed">(pool, "test.rollback", (client) =>
            endPausedRun(client, RUN, REASON).andThen((changed) => {
                ended = changed;
                return errAsync("launch failed" as const);
            }),
        );

        expect(outcome._unsafeUnwrapErr()).toBe("launch failed");
        expect(ended).toBe(true);
        expect(await rowOfRun()).toEqual(RUNNING);
        expect((await isRunPaused(pool, RUN.runId))._unsafeUnwrap()).toBe(true);
    });

    it("gives the status of a run when it locks it, only in its own analysis", async () => {
        const client = await transaction();

        expect((await lockRun(client, RUN))._unsafeUnwrap()).toBe("running");
        expect((await lockRun(client, { runId: RUN.runId, analysisId: "a2" }))._unsafeUnwrap()).toBeNull();
        expect((await lockRun(client, { runId: "run-absent", analysisId: "a1" }))._unsafeUnwrap()).toBeNull();
        (await updateRunStatus(client, RUN.runId, "completed"))._unsafeUnwrap();
        expect((await lockRun(client, RUN))._unsafeUnwrap()).toBe("completed");
    });

    // A transaction of `REPEATABLE READ` would keep the snapshot of the statement that waited, and miss the send.
    for (const level of ["READ COMMITTED", "REPEATABLE READ"]) {
        it(`keeps the run for a resume that holds the lock first, also in a transaction that began as ${level}`, async () => {
            const row = await waiting();
            const resuming = await transaction();
            expect((await lockRun(resuming, RUN))._unsafeUnwrap()).toBe("running");
            const retrying = await transaction(`BEGIN ISOLATION LEVEL ${level}`);

            const ending = endPausedRun(retrying, RUN, REASON);
            await someoneWaitsOn(resuming);
            await resume(row);
            await resuming.query("COMMIT");

            expect((await ending)._unsafeUnwrap()).toBe(false);
            await retrying.query("COMMIT");
            expect(await rowOfRun()).toEqual(RUNNING);
        });
    }

    it("gives a resume no running run after an end that holds the lock first", async () => {
        await waiting();
        const retrying = await transaction();
        expect((await endPausedRun(retrying, RUN, REASON))._unsafeUnwrap()).toBe(true);
        const resuming = await transaction();

        const locking = lockRun(resuming, RUN);
        await someoneWaitsOn(retrying);
        await retrying.query("COMMIT");

        expect((await locking)._unsafeUnwrap()).toBe("canceled");
    });

    it("gives a resume the running run after an end that rolled back", async () => {
        await waiting();
        const retrying = await transaction();
        expect((await endPausedRun(retrying, RUN, REASON))._unsafeUnwrap()).toBe(true);
        const resuming = await transaction();

        const locking = lockRun(resuming, RUN);
        await someoneWaitsOn(retrying);
        await retrying.query("ROLLBACK");

        expect((await locking)._unsafeUnwrap()).toBe("running");
    });

    it("makes a second end wait, and then changes nothing", async () => {
        await waiting();
        const first = await transaction();
        expect((await endPausedRun(first, RUN, REASON))._unsafeUnwrap()).toBe(true);
        const second = await transaction();

        const ending = endPausedRun(second, RUN, REASON);
        await someoneWaitsOn(first);
        await first.query("COMMIT");

        expect((await ending)._unsafeUnwrap()).toBe(false);
    });

    it("makes the record of a pause wait for the lock", async () => {
        const holder = await transaction();
        (await lockRun(holder, RUN))._unsafeUnwrap();

        const recording = recordPause(pool, pause({ workflowId: await workflow(), runSession }));
        await someoneWaitsOn(holder);
        await holder.query("COMMIT");

        (await recording)._unsafeUnwrap();
        expect(await workflowsOf(RUN.runId)).toHaveLength(1);
    });

    it("limits each lock wait of the lock and of the end to 10 s", async () => {
        const holder = await transaction();
        (await lockRun(holder, RUN))._unsafeUnwrap();
        const { rows } = await holder.query<{ lock_timeout: string }>("SHOW lock_timeout");
        expect(rows[0]?.lock_timeout).toBe("10s");

        for (const act of [lockRun, (client: TransactionQuerier, run: typeof RUN) => endPausedRun(client, run, REASON)]) {
            const waiter = await transaction();
            // A wait of 100 ms in the place of the limit that the code sets, thus the test does not wait for 10 s.
            const impatient: TransactionQuerier = {
                query: async (queryTextOrConfig, values) => {
                    const result = await waiter.query(queryTextOrConfig, values);
                    if (queryTextOrConfig === "SET LOCAL lock_timeout = '10s'") await waiter.query("SET LOCAL lock_timeout = '100ms'");
                    return result;
                },
            };

            expect((await act(impatient, RUN))._unsafeUnwrapErr()).toMatchObject({ op: "runs.lockRun", cause: { code: "55P03" } });
        }
    });

    it("limits the time with no statement to 30 s, until the end of its transaction, also for the record of a pause", async () => {
        const client = await transaction();
        const idle = async (): Promise<unknown> => (await client.query("SHOW idle_in_transaction_session_timeout")).rows[0];
        const before = await idle();
        (await lockRun(client, RUN))._unsafeUnwrap();
        const during = await idle();
        await client.query("COMMIT");
        let ofRecord: unknown;
        const lent: TransactionQuerier = {
            query: async (queryTextOrConfig, values) => {
                if (queryTextOrConfig === "COMMIT") ofRecord = await idle();
                return client.query(queryTextOrConfig, values);
            },
        };
        const onClient = { ...lent, connect: () => Promise.resolve({ ...lent, release: () => {} }) };
        (await recordPause(onClient, pause({ workflowId: await workflow(), runSession })))._unsafeUnwrap();

        expect([during, ofRecord]).toEqual([{ idle_in_transaction_session_timeout: "30s" }, { idle_in_transaction_session_timeout: "30s" }]);
        expect(await idle()).toEqual(before);
    });

    it("refuses a transaction of a different level that already read, and changes nothing", async () => {
        await waiting();
        const client = await transaction("BEGIN ISOLATION LEVEL REPEATABLE READ");
        await client.query("SELECT 1 FROM cortex_runs");

        expect((await endPausedRun(client, RUN, REASON))._unsafeUnwrapErr()).toMatchObject({ cause: { code: "25001" } });
        await client.query("ROLLBACK");
        expect(await rowOfRun()).toEqual(RUNNING);
    });
});

describe("the row of a wait in place", () => {
    type InPlaceRecord = AnalysisPauseRecord & { readonly topic: InPlaceTopic };

    function inPlace(workflowId: string, overrides: Partial<InPlaceRecord> = {}): InPlaceRecord {
        const topic = overrides.topic ?? `in-place:${workflowId}`;
        const row = pause({
            state: "retrying",
            cause: { kind: "outage" },
            retryAt: "2026-10-28T10:01:00.000Z",
            threadId: "thread-1",
            ...overrides,
            workflowId,
        });
        return { ...row, topic };
    }

    async function write(row: InPlaceRecord, seen?: Pick<InPlaceRow, "topic" | "state">): Promise<boolean> {
        return (await recordInPlaceWait(pool, row, seen))._unsafeUnwrap();
    }

    async function clear(workflowId: string, ...topics: InPlaceTopic[]): Promise<void> {
        (await clearInPlaceWait(pool, { workflowId, topics }))._unsafeUnwrap();
    }

    async function read(workflowId: string): Promise<InPlaceRow | undefined> {
        return (await readInPlaceWait(pool, workflowId))._unsafeUnwrap();
    }

    async function rows(): Promise<PauseRecord[]> {
        return (await queryPausesOfWork(pool, { analysisId: "a1" }, "run-1"))._unsafeUnwrap();
    }

    /** The count of the `pause` signals of the thread of the rows. */
    async function signals(): Promise<number | undefined> {
        const {
            rows: [counted],
        } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_signals WHERE target = 'thread:thread-1' AND kind = 'pause'");
        return counted?.n;
    }

    /** A wait in place that has its row. */
    async function written(overrides: Partial<InPlaceRecord> = {}): Promise<InPlaceRecord> {
        const row = inPlace(await workflow(), overrides);
        await write(row);
        return row;
    }

    it.each(["PENDING", "ENQUEUED", "DELAYED", "SUSPENDED"])("writes the row of a %s workflow, and signals its thread", async (status) => {
        const row = inPlace(await workflow(status));

        expect(await write(row)).toBe(true);
        expect(await rows()).toEqual([row]);
        expect(await signals()).toBe(1);
    });

    it("writes a row with no thread, and signals nothing", async () => {
        const row = inPlace(await workflow(), { threadId: undefined });

        expect(await write(row)).toBe(true);
        expect(await rows()).toEqual([row]);
        expect(await signals()).toBe(0);
    });

    it.each([
        ["of a thread", "thread-1"],
        ["with no thread", undefined],
    ])("changes the seen row %s", async (_name, threadId) => {
        const first = await written({ threadId });
        const held = inPlace(first.workflowId, { threadId, state: "paused", retryAt: undefined });

        expect(await write(held, first)).toBe(true);
        expect(await rows()).toEqual([held]);
    });

    it("writes the row again when the seen row is gone", async () => {
        const first = await written();
        await clear(first.workflowId, first.topic);

        expect(await write(first, first)).toBe(true);
        expect(await rows()).toEqual([first]);
    });

    it.each([
        ["of a thread", "thread-1"],
        ["with no thread", undefined],
    ])("keeps a row %s that exists when it has seen no row, and signals nothing", async (_name, threadId) => {
        const first = await written({ threadId });
        const before = await signals();

        expect(await write(inPlace(first.workflowId, { threadId, state: "paused", retryAt: undefined }))).toBe(false);
        expect(await rows()).toEqual([first]);
        expect(await signals()).toBe(before);
    });

    it.each([
        ["topic", { topic: "in-place:earlier", state: "retrying" }],
        ["state", { state: "paused" }],
    ] as const)("keeps a row with a %s that is not that of the seen row, and signals nothing", async (_name, differs) => {
        const first = await written();
        const seen = { topic: first.topic, ...differs };

        expect(await write(inPlace(first.workflowId, { topic: "in-place:next" }), seen)).toBe(false);
        expect(await rows()).toEqual([first]);
        expect(await signals()).toBe(1);
    });

    it("keeps the row of a recorded pause, with and with no seen row, and signals nothing", async () => {
        const recorded = pause({ workflowId: await workflow(), threadId: "thread-1" });
        await record(recorded);
        const before = await signals();
        const next = inPlace(recorded.workflowId);

        expect(await write(next)).toBe(false);
        expect(await write(next, { topic: next.topic, state: recorded.state })).toBe(false);
        expect(await rows()).toEqual([recorded]);
        expect(await signals()).toBe(before);
    });

    it.each(["CANCELLED", "SUCCESS", "ERROR", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"])("writes no row for a %s workflow", async (status) => {
        expect(await write(inPlace(await workflow(status)))).toBe(false);
        expect(await rows()).toEqual([]);
        expect(await signals()).toBe(0);
    });

    it("keeps the seen row of a workflow that was canceled", async () => {
        const first = await written();
        await pool.query("UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = $1", [first.workflowId]);

        expect(await write(inPlace(first.workflowId, { state: "paused", retryAt: undefined }), first)).toBe(false);
        expect(await rows()).toEqual([first]);
        expect(await signals()).toBe(1);
    });

    it("writes no row for a workflow with no status row", async () => {
        expect(await write(inPlace("paused_work_in_place-unknown"))).toBe(false);
        expect(await rows()).toEqual([]);
    });

    it("writes no row while a cancel of the workflow commits", async () => {
        const row = inPlace(await workflow());
        const canceler = await pool.connect();
        try {
            await canceler.query("BEGIN");
            await canceler.query("UPDATE dbos.workflow_status SET status = 'CANCELLED' WHERE workflow_uuid = $1", [row.workflowId]);
            const {
                rows: [backend],
            } = await canceler.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            const writing = write(row);
            const ended = writing.then(() => true);
            const blocked = async (): Promise<boolean> =>
                (await pool.query("SELECT FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))", [backend?.pid])).rows.length > 0;
            // Commit only after the write waits for the status row, or ended without a wait.
            while (!(await Promise.race([ended, blocked()]))) await sleep(10);
            await canceler.query("COMMIT");
            expect(await writing).toBe(false);
        } finally {
            canceler.release();
        }

        expect(await rows()).toEqual([]);
    });

    it("clears its own row and signals the thread, and a second clear signals nothing", async () => {
        const row = await written();

        await clear(row.workflowId, row.topic);
        await clear(row.workflowId, row.topic);

        expect(await rows()).toEqual([]);
        expect(await signals()).toBe(2);
    });

    it("clears a row with one of the topics that it names", async () => {
        const row = await written({ topic: "in-place:later" });

        await clear(row.workflowId, "in-place:earlier", "in-place:later");

        expect(await rows()).toEqual([]);
        expect(await signals()).toBe(2);
    });

    it("does not clear a row with none of the topics that it names, and signals nothing", async () => {
        const newer = await written({ topic: "in-place:newer" });

        await clear(newer.workflowId, "in-place:earlier", "in-place:other");

        expect(await rows()).toEqual([newer]);
        expect(await signals()).toBe(1);
    });

    it("does not clear the row of a recorded pause, and signals nothing", async () => {
        const recorded = pause({ workflowId: await workflow(), threadId: "thread-1" });
        await record(recorded);
        const before = await signals();

        await clear(recorded.workflowId, `in-place:${recorded.workflowId}`);

        expect(await rows()).toEqual([recorded]);
        expect(await signals()).toBe(before);
    });

    it("reads its own row in the state retrying, with no message", async () => {
        const row = await written();
        await written();

        expect(await read(row.workflowId)).toEqual({ topic: row.topic, state: "retrying", pausedAt: row.pausedAt, cause: row.cause });
    });

    it("reads its own row in the state paused, with no message", async () => {
        const row = await written({ state: "paused", retryAt: undefined });

        expect(await read(row.workflowId)).toEqual({ topic: row.topic, state: "paused", pausedAt: row.pausedAt, cause: row.cause });
    });

    it("reads its row when another column holds a value that the lists refuse", async () => {
        const row = await written();
        await pool.query("UPDATE cortex_paused_work SET cause = '{}' WHERE workflow_id = $1", [row.workflowId]);

        expect(await read(row.workflowId)).toEqual({
            topic: row.topic,
            state: "retrying",
            pausedAt: row.pausedAt,
            cause: { kind: "host", reason: "service_unavailable" },
        });
    });

    it("reads nothing for the row of a recorded pause with a resume", async () => {
        const recorded = pause({ workflowId: await workflow() });
        await record(recorded);
        await resume(recorded);

        expect(await read(recorded.workflowId)).toBeUndefined();
    });

    it("reads nothing for a workflow with no row, also with a resume", async () => {
        await written();
        const unwritten = inPlace(await workflow());
        await resume(unwritten);

        expect(await read(unwritten.workflowId)).toBeUndefined();
    });

    it("reads a resume", async () => {
        const row = await written();
        await resume(row);

        expect((await read(row.workflowId))?.message).toBe("resume");
    });

    it("reads a hold", async () => {
        const row = await written();
        await hold(row);

        expect((await read(row.workflowId))?.message).toBe("hold");
    });

    it("reads a resume over a hold", async () => {
        const row = await written();
        await hold(row);
        await resume(row);

        expect((await read(row.workflowId))?.message).toBe("resume");
    });

    it("does not read the message of an earlier topic of the workflow", async () => {
        const row = await written({ topic: "in-place:later" });
        const earlier: InPlaceRecord = { ...row, topic: "in-place:earlier" };
        await resume(earlier);
        await hold(earlier);

        expect(await read(row.workflowId)).toEqual({ topic: "in-place:later", state: "retrying", pausedAt: row.pausedAt, cause: row.cause });
    });
});

describe("the paused work of an index root", () => {
    it("stores and reads the pause of the profile of an index root, and no list of the work of an analysis holds it", async () => {
        const indexRootPause: PauseRecord = {
            ...pause({ workflowId: "wf-source", workId: "profile-src" }),
            workKind: "profile",
            analysisId: undefined,
            indexRootId: "src-1",
        };
        await record(indexRootPause, pause({ workflowId: "wf-analysis" }));

        expect((await queryPausesOfWork(pool, { indexRootId: "src-1" }, "profile-src"))._unsafeUnwrap()).toEqual([indexRootPause]);
        expect((await queryPausesOfWork(pool, { analysisId: "a1" }, "profile-src"))._unsafeUnwrap()).toEqual([]);
        expect((await queryPauses(pool))._unsafeUnwrap().map((row) => row.workflowId)).toEqual(["wf-analysis"]);
    });

    it("refuses a row with no owner, a row with two owners, and a reserved index root id", async () => {
        const insert = (owner: string): Promise<unknown> =>
            pool.query(
                `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, index_root_id, state, cause, attempt, topic, paused_at)
                 VALUES ('wf-x', 'w', 'profile', ${owner}, 'paused', '{"kind":"credential"}', 0, 't', now())`,
            );
        await expect(insert("NULL, NULL")).rejects.toMatchObject({ constraint: "cortex_paused_work_owner_check" });
        await expect(insert("'a1', 'src-1'")).rejects.toMatchObject({ constraint: "cortex_paused_work_owner_check" });
        await expect(insert("NULL, 'project'")).rejects.toMatchObject({ constraint: "cortex_paused_work_index_root_id_check" });
        await expect(insert("NULL, '..'")).rejects.toMatchObject({ constraint: "cortex_paused_work_index_root_id_check" });
    });

    it("keeps each row of an earlier release valid: the row of an analysis satisfies each check", async () => {
        await pool.query(
            `INSERT INTO cortex_paused_work (workflow_id, work_id, work_kind, analysis_id, state, cause, attempt, topic, paused_at)
             VALUES ('wf-old', 'run-1', 'run', 'a1', 'paused', '{"kind":"credential"}', 0, 't', now())`,
        );

        await pool.query("ALTER TABLE cortex_paused_work VALIDATE CONSTRAINT cortex_paused_work_owner_check");
        await pool.query("ALTER TABLE cortex_paused_work VALIDATE CONSTRAINT cortex_paused_work_index_root_id_check");
        expect(await workflowsOf("run-1")).toEqual(["wf-old"]);
    });
});

describe("the migration of the paused work", () => {
    it("makes the table and its indexes on a database that has none", async () => {
        await forgetMigrationsForReplay(pool);
        await pool.query("DROP TABLE cortex_paused_work");

        await initCortexState(pool);

        const { rows } = await pool.query<{ indexname: string }>(
            "SELECT indexname FROM pg_indexes WHERE schemaname = current_schema() AND tablename = 'cortex_paused_work' ORDER BY indexname",
        );
        expect(rows.map((row) => row.indexname)).toEqual([
            "cortex_paused_work_pkey",
            "idx_cortex_paused_work_analysis",
            "idx_cortex_paused_work_index_root",
            "idx_cortex_paused_work_thread",
            "idx_cortex_paused_work_work",
        ]);
        await record(pause({ workflowId: "wf-1" }));
        expect(await workflowsOf("run-1")).toEqual(["wf-1"]);
    });

    it("adds the waiter column to a table that has none, and deletes no row", async () => {
        await record(pause({ workflowId: "wf-1" }));
        await pool.query("ALTER TABLE cortex_paused_work DROP COLUMN waiter");

        await runAlone(recordTheWaiterOfAPause);

        const { rows } = await pool.query<{ workflow_id: string; waiter: unknown }>("SELECT workflow_id, waiter FROM cortex_paused_work");
        expect(rows).toEqual([{ workflow_id: "wf-1", waiter: null }]);
    });

    it("keeps the rows of a table that exists", async () => {
        await record(pause({ workflowId: "wf-1" }));

        await runAlone(recordThePausedWork);

        expect(await workflowsOf("run-1")).toEqual(["wf-1"]);
    });

    it("decodes a legacy paused row whose run_session.identity lacks org, defaulting org to empty string", async () => {
        await pool.query(
            `INSERT INTO cortex_paused_work (
                workflow_id, work_id, work_kind, analysis_id, user_id, state, cause, attempt, topic, paused_at, run_session
            ) VALUES (
                'wf-legacy', 'run-legacy', 'run', 'a1', 'u1', 'paused',
                '{"kind":"host","reason":"payment_required"}'::jsonb, 1, 'pause:wf-legacy', '2026-10-28T10:00:00.000Z',
                $1::jsonb
            )`,
            [
                JSON.stringify({
                    identity: { user: "u1" },
                    scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t1" },
                    provenance: { agentId: "runner", callPath: ["runner"] },
                    runFrame: { runId: "run-legacy" },
                    auth: {},
                }),
            ],
        );

        const rows = (await queryPauses(pool, "a1"))._unsafeUnwrap();
        expect(rows).toHaveLength(1);
        expect(rows[0]?.runSession?.identity).toEqual({ user: "u1", org: "" });
    });
});

describe("the migration that ends the suspended runs", () => {
    it("moves each suspended run to failed with its error and its end, and each suspended analysis to active", async () => {
        await pool.query(
            `INSERT INTO cortex_analysis_state (analysis_id, status, created_at, updated_at) VALUES
               ('a-suspended', 'suspended_insufficient_funds', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z'),
               ('a-archived', 'archived', '2026-10-01T00:00:00.000Z', '2026-10-01T00:00:00.000Z')`,
        );
        await pool.query(
            `INSERT INTO cortex_runs (run_id, analysis_id, workflow_name, status, started_at, completed_at, error) VALUES
               ('run-suspended', 'a-suspended', 'executeAnalysis', 'suspended_insufficient_funds', '2026-10-01T00:00:00.000Z', '2026-10-01T01:00:00.000Z', 'payment_required'),
               ('run-running', 'a-suspended', 'executeAnalysis', 'running', '2026-10-02T00:00:00.000Z', NULL, NULL),
               ('run-canceled', 'a-suspended', 'executeAnalysis', 'canceled', '2026-10-03T00:00:00.000Z', '2026-10-03T01:00:00.000Z', 'external_cancel')`,
        );

        await runAlone(endTheSuspendedRuns);

        const runs = await pool.query<{ run_id: string; status: string; completed_at: string | null; error: string | null }>(
            "SELECT run_id, status, completed_at, error FROM cortex_runs ORDER BY run_id",
        );
        expect(runs.rows).toEqual([
            { run_id: "run-canceled", status: "canceled", completed_at: "2026-10-03T01:00:00.000Z", error: "external_cancel" },
            { run_id: "run-running", status: "running", completed_at: null, error: null },
            { run_id: "run-suspended", status: "failed", completed_at: "2026-10-01T01:00:00.000Z", error: "payment_required" },
        ]);
        const analyses = await pool.query<{ analysis_id: string; status: string }>(
            "SELECT analysis_id, status FROM cortex_analysis_state ORDER BY analysis_id",
        );
        expect(analyses.rows).toEqual([
            { analysis_id: "a-archived", status: "archived" },
            { analysis_id: "a-suspended", status: "active" },
        ]);
    });
});
