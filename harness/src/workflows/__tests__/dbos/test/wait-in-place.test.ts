/**
 * The wait for a service of the host in a place that records no pause, on a real DBOS engine: a step reads the service, or
 * a body builds its agent, and the list of the work, the resume, the hold, and the stop see the wait. The tests run side
 * by side, because most of their time is a wait, and each one has its own workflow.
 */

import { afterAll, beforeAll, describe, expect, it, setDefaultTimeout } from "bun:test";
import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { PoolClient, QueryConfig, QueryResultRow } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../../../__tests__/setup/dbos.js";
import { createWork } from "../../../../app/work.js";
import { makeLocalAuth } from "../../../../auth/local-auth-context.js";
import { runOutside } from "../../../../background/promote.js";
import { HostOutage } from "../../../../catalog/sign-in.js";
import { createLocalRunAuthorizer } from "../../../../auth/local-run-authorizer.js";
import type { Connectable } from "../../../../lib/db-result.js";
import { unwrapOrThrow } from "../../../../lib/result.js";
import type { Querier } from "../../../../state/db.js";
import { clearPausesOfWork, queryPausesOfWork, recordInPlaceWait, recordPause, type PauseRecord } from "../../../../state/paused-work.js";
import { buildPausing, pauseTopic, readWhenHostAnswers, workPause, type WorkPause } from "../../../pause.js";

setDefaultTimeout(30_000);

if (DBOS.isInitialized()) await DBOS.shutdown();

const ANALYSIS_ID = "a-in-place";
const session = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis" as const, analysisId: ANALYSIS_ID, projectId: "p1" },
    auth: makeLocalAuth(),
};

/** A statement of the wait, as a test selects it. */
type Statement = "read" | "write" | "clear";

type HostCase = {
    down: boolean;
    /** The error of a read that is no failure of the host. */
    broken?: Error;
    reads: number;
    readonly showWaitAfterMs: number;
    /** One for each read that the step runs side by side, each with its own pause, as a run starts its steps. */
    readonly starts: readonly ReturnType<typeof Promise.withResolvers<undefined>>[];
    /** Runs before a statement of the wait. A test fails or delays the statement here. `lose`: it runs, and its answer is lost. */
    before: (statement: Statement) => Promise<"lose" | undefined> | "lose" | undefined;
    readonly stop: AbortController;
    /** The executions of the body. */
    executions: number;
    /** Ends the first execution of a body that a second one replays. */
    readonly replayed: ReturnType<typeof Promise.withResolvers<undefined>>;
};

const cases = new Map<string, HostCase>();
let rig: DbosTestRig;

function statementOf(query: string | QueryConfig): Statement | undefined {
    const text = typeof query === "string" ? query : query.text;
    if (text.includes("INSERT INTO cortex_paused_work")) return "write";
    if (text.includes("DELETE FROM cortex_paused_work")) return "clear";
    return text.includes("'in-place:'") ? "read" : undefined;
}

function hostOf(workId: string): { host: HostCase; pauseOf: () => WorkPause; read: () => Promise<string> } {
    const host = cases.get(workId);
    if (host === undefined) throw new Error(`no case for ${workId}`);
    const pool: Querier & Connectable = {
        connect: () => rig.pool.connect(),
        query: async <R extends QueryResultRow>(query: string | QueryConfig, values?: unknown[]) => {
            const statement = statementOf(query);
            const fate = statement === undefined ? undefined : await host.before(statement);
            const answer = await rig.pool.query<R>(query, values);
            if (fate === "lose") throw new Error("the connection ended before the answer");
            return answer;
        },
    };
    return {
        host,
        pauseOf: () =>
            workPause({
                pool,
                workId,
                workKind: "turn",
                waiter: { kind: "turn" },
                analysisId: ANALYSIS_ID,
                userId: "u-1",
                emit: () => Promise.resolve(),
                showWaitAfterMs: host.showWaitAfterMs,
            }),
        read: () => {
            host.reads += 1;
            if (host.broken !== undefined) return Promise.reject(host.broken);
            return host.down ? Promise.reject(new HostOutage("the service restarts")) : Promise.resolve(`answer ${host.reads}`);
        },
    };
}

const readsHost = DBOS.registerWorkflow(
    async (workId: string): Promise<string[]> => {
        const { host, pauseOf, read } = hostOf(workId);
        return await DBOS.runStep(
            () =>
                Promise.all(
                    host.starts.map(async (start) => {
                        await start.promise;
                        return await readWhenHostAnswers(pauseOf(), read);
                    }),
                ),
            { name: "read-host" },
        );
    },
    { name: "wait-in-place-reads-host" },
);

const buildsAgent = DBOS.registerWorkflow(
    async (workId: string): Promise<string[]> => {
        const { host, pauseOf, read } = hostOf(workId);
        host.executions += 1;
        const first = host.executions === 1;
        await host.starts[0]?.promise;
        const agent = await buildPausing({ pause: pauseOf(), signal: host.stop.signal, build: async () => ({ agent: await read() }) });
        if (first) await host.replayed.promise;
        return [agent];
    },
    { name: "wait-in-place-builds-agent" },
);

beforeAll(async () => {
    rig = await setupDbosForTests("wait_in_place");
    if (!DBOS.isInitialized()) await DBOS.launch();
    // The tests start side by side. A burst of new connections can leave one that never opens, and `pg` waits for it with no
    // limit. Thus the pool opens its connections one after the other here.
    const clients: PoolClient[] = [];
    while (clients.length < rig.pool.options.max) clients.push(await rig.pool.connect());
    for (const client of clients) client.release();
});

afterAll(async () => {
    await rig.drop();
});

/** The row that an earlier process of the workflow left. */
async function leftRow(record: Parameters<typeof recordInPlaceWait>[1]): Promise<void> {
    unwrapOrThrow(await recordInPlaceWait(rig.pool, record, undefined));
}

/** Start the workflow. It waits for `begin`, thus a test can first leave the row of an earlier process. */
async function start(options: { down?: boolean; showWaitAfterMs?: number; width?: number; body?: typeof readsHost } = {}) {
    const { down = true, showWaitAfterMs = 0, width = 1, body = readsHost } = options;
    const workId = `in-place-${randomUUID()}`;
    const host: HostCase = {
        down,
        reads: 0,
        showWaitAfterMs,
        starts: Array.from({ length: width }, () => Promise.withResolvers<undefined>()),
        before: () => undefined,
        stop: new AbortController(),
        executions: 0,
        replayed: Promise.withResolvers<undefined>(),
    };
    cases.set(workId, host);
    const handle = await DBOS.startWorkflow(body, { workflowID: workId })(workId);
    const begin = (): void => {
        for (const read of host.starts) read.resolve(undefined);
    };
    const row = async (): Promise<PauseRecord | undefined> => unwrapOrThrow(await queryPausesOfWork(rig.pool, { analysisId: ANALYSIS_ID }, workId))[0];
    const work = createWork({
        pool: rig.pool,
        runAuthorizer: createLocalRunAuthorizer(),
        stopTurn: () => Promise.reject(new Error("no turn stops here")),
        runCanceler: { cancel: () => Promise.reject(new Error("no run stops here")) },
    });
    const until = async (state: PauseRecord["state"]): Promise<PauseRecord> => {
        for (;;) {
            const found = await row();
            if (found?.state === state) return found;
            await sleep(50);
        }
    };
    const recordOf = (state: PauseRecord["state"], topic: `in-place:${string}`): PauseRecord & { topic: typeof topic } => ({
        workflowId: workId,
        workId,
        workKind: "turn",
        waiter: { kind: "turn" },
        analysisId: ANALYSIS_ID,
        userId: "u-1",
        state,
        cause: { kind: "host", reason: "service_unavailable" },
        attempt: 0,
        topic,
        pausedAt: new Date(Date.now() - 600_000).toISOString(),
    });
    return { workId, host, handle, begin, row, work, until, recordOf };
}

/** Longer than one interval of the reads of the wait. */
const TWO_LOOKS_MS = 5_000;

describe.concurrent("a wait in place", () => {
    it("shows in the list of the work as retrying, and is gone when the host answers", async () => {
        const { workId, host, handle, begin, row, work, until } = await start();
        begin();
        const shown = await until("retrying");
        expect(shown).toMatchObject({ cause: { kind: "host", reason: "service_unavailable" }, attempt: 0, runSession: undefined });
        expect(Date.parse(shown.retryAt ?? "")).toBeGreaterThan(Date.parse(shown.pausedAt));
        const listed = (await work.list(ANALYSIS_ID)).find((item) => item.workId === workId);
        expect(listed?.waiting).toMatchObject([
            { workflowId: workId, state: "retrying", cause: { kind: "host", reason: "service_unavailable" }, retryAt: shown.retryAt },
        ]);

        host.down = false;
        expect(await handle.getResult()).toEqual(["answer 2"]);
        expect(await row()).toBeUndefined();
    });

    it("shows nothing in the quiet time", async () => {
        const { host, handle, begin, row } = await start({ showWaitAfterMs: 60_000 });
        begin();
        await sleep(3_000);
        expect(host.reads).toBe(1);
        expect(await row()).toBeUndefined();
        host.down = false;
        expect(await handle.getResult()).toEqual(["answer 2"]);
    });

    it("shows at the end of the quiet time of its first read, also when a second read starts to wait", async () => {
        const { host, handle, until } = await start({ showWaitAfterMs: 3_000, width: 2 });
        const [first, second] = host.starts;
        first?.resolve(undefined);
        await sleep(1_500);
        expect(host.reads).toBe(1);
        const secondStarts = Date.now();
        second?.resolve(undefined);

        const pausedAt = Date.parse((await until("retrying")).pausedAt);
        expect(pausedAt).toBeLessThan(secondStarts);
        expect(Date.now() - pausedAt).toBeGreaterThanOrEqual(3_000);
        host.down = false;
        await handle.getResult();
    });

    it("clears the row of an earlier process when the host answers at the first read", async () => {
        const { workId, handle, begin, row, recordOf } = await start({ down: false });
        await leftRow(recordOf("retrying", "in-place:earlier"));
        expect((await row())?.workflowId).toBe(workId);
        begin();
        expect(await handle.getResult()).toEqual(["answer 1"]);
        expect(await row()).toBeUndefined();
    });

    it("clears the row of an earlier process when the first read fails for a cause that no wait repairs", async () => {
        const { host, handle, begin, row, recordOf } = await start({ down: false });
        await leftRow(recordOf("retrying", "in-place:earlier"));
        host.broken = new Error("the project has no such file");
        begin();
        await expect(handle.getResult()).rejects.toThrow("the project has no such file");
        expect(await row()).toBeUndefined();
    });

    it("keeps the row of a recorded pause of its workflow", async () => {
        const { host, handle, begin, row, recordOf } = await start();
        unwrapOrThrow(await recordPause(rig.pool, { ...recordOf("paused", "in-place:replaced"), topic: pauseTopic("recorded") }));
        const recorded = await row();
        begin();
        await sleep(3_000);
        expect(await row()).toEqual(recorded);
        host.down = false;
        expect(await handle.getResult()).toEqual(["answer 2"]);
        expect(await row()).toEqual(recorded);
    });

    it("keeps the row of a read that starts to wait while the row of an earlier read goes away", async () => {
        const { host, handle, row, until } = await start({ width: 2 });
        const [first, second] = host.starts;
        first?.resolve(undefined);
        const { topic } = await until("retrying");
        host.before = async (statement) => {
            if (statement !== "clear") return;
            host.before = () => undefined;
            host.down = true;
            second?.resolve(undefined);
            await sleep(3_000);
        };
        host.down = false;
        // The second read shows with its own topic, and the row stays.
        while (((await row())?.topic ?? topic) === topic) await sleep(50);
        await sleep(500);
        expect(await row()).toMatchObject({ state: "retrying" });

        host.down = false;
        await handle.getResult();
        expect(await row()).toBeUndefined();
    });
});

describe.concurrent("the control of a wait in place", () => {
    it("tries again at once in each read of the workflow when a person resumes the work", async () => {
        const { workId, host, handle, begin, work, until } = await start({ width: 2 });
        begin();
        const { retryAt } = await until("retrying");
        host.down = false;
        expect(await work.resume(session, workId)).toEqual({ kind: "resumed", workflows: 1 });
        await handle.getResult();
        // A read that the resume does not reach ends at `retryAt`, thus the margin tells the two apart.
        expect(Date.parse(retryAt ?? "") - Date.now()).toBeGreaterThan(1_000);
        expect(host.reads).toBe(4);
    });

    it.each([1, 2])("makes no attempt while a person holds the work, and goes on after the resume (reads side by side: %d)", async (width) => {
        const { workId, host, handle, begin, row, work, until } = await start({ width });
        begin();
        await until("retrying");
        expect(await work.hold(session, workId)).toEqual({ kind: "held", workflows: 1 });
        expect((await until("paused")).retryAt).toBeUndefined();
        const { reads } = host;
        host.down = false;
        await sleep(6_000);
        expect(host.reads).toBe(reads);

        await work.resume(session, workId);
        await handle.getResult();
        expect(host.reads).toBe(reads + width);
        expect(await row()).toBeUndefined();
    });

    it("stays held when the late write of a second read lands after the hold", async () => {
        const { workId, host, handle, begin, row, work, until } = await start({ width: 2 });
        host.before = async (statement) => {
            if (statement !== "write") return;
            host.before = () => undefined;
            await sleep(5_000);
        };
        begin();
        await until("retrying");
        await work.hold(session, workId);
        await until("paused");
        await sleep(6_000);
        expect(await row()).toMatchObject({ state: "paused" });

        host.down = false;
        await work.resume(session, workId);
        await handle.getResult();
    });

    it("makes no attempt after a resume before the row shows it", async () => {
        const { workId, host, handle, begin, work, until } = await start();
        begin();
        await until("retrying");
        await work.hold(session, workId);
        await until("paused");
        const { reads } = host;
        let failures = 0;
        const written = Promise.withResolvers<number>();
        host.before = (statement) => {
            if (statement !== "write") return;
            failures += 1;
            if (failures <= 2) throw new Error("the database restarts");
            written.resolve(host.reads);
        };
        await work.resume(session, workId);
        expect(await written.promise).toBe(reads);

        host.down = false;
        await handle.getResult();
    });

    it("stays held after a restart, also when the host answers, and reads the host only after the resume", async () => {
        const { workId, host, handle, begin, row, work, recordOf } = await start({ down: false });
        await leftRow(recordOf("paused", `in-place:${randomUUID()}`));
        begin();
        await sleep(TWO_LOOKS_MS);
        expect(await row()).toMatchObject({ state: "paused" });
        expect(host.reads).toBe(0);

        await work.resume(session, workId);
        expect(await handle.getResult()).toEqual(["answer 1"]);
        expect(await row()).toBeUndefined();
    });

    it("stays held after a restart when the first read of its row fails", async () => {
        const { workId, host, handle, begin, row, work, recordOf } = await start({ down: false });
        await leftRow(recordOf("paused", `in-place:${randomUUID()}`));
        host.before = (statement) => {
            if (statement !== "read") return;
            host.before = () => undefined;
            throw new Error("the database restarts");
        };
        begin();
        await sleep(TWO_LOOKS_MS);
        expect(host.reads).toBe(0);
        expect(await row()).toMatchObject({ state: "paused" });

        await work.resume(session, workId);
        expect(await handle.getResult()).toEqual(["answer 1"]);
    });

    it("takes a hold that a person sent while no process ran", async () => {
        const { workId, host, handle, begin, work, until, recordOf } = await start({ down: false });
        await leftRow(recordOf("retrying", `in-place:${randomUUID()}`));
        expect(await work.hold(session, workId)).toEqual({ kind: "held", workflows: 1 });
        begin();
        await until("paused");
        expect(host.reads).toBe(0);

        await work.resume(session, workId);
        expect(await handle.getResult()).toEqual(["answer 1"]);
    });

    it("makes no attempt when a stop lands before the write of a resume", async () => {
        const { workId, host, handle, begin, work, until } = await start();
        begin();
        await until("retrying");
        host.down = false;
        host.before = async (statement) => {
            if (statement === "write") await runOutside(() => DBOS.cancelWorkflow(workId));
        };
        await work.resume(session, workId);
        await expect(handle.getResult()).rejects.toThrow("cancelled");
        await sleep(3_000);
        expect(host.reads).toBe(1);
    });

    it("makes no attempt when a stop clears the row of a hold", async () => {
        const { workId, host, handle, begin, row, recordOf } = await start({ down: false });
        await leftRow(recordOf("paused", `in-place:${randomUUID()}`));
        begin();
        await sleep(500);
        host.before = async (statement) => {
            if (statement !== "read") return;
            await runOutside(() => DBOS.cancelWorkflow(workId));
            unwrapOrThrow(await clearPausesOfWork(rig.pool, workId));
        };
        await expect(handle.getResult()).rejects.toThrow("cancelled");
        await sleep(3_000);
        expect(host.reads).toBe(0);
        expect(await row()).toBeUndefined();
    });

    it("does not write over a hold that another process wrote after the look", async () => {
        const { workId, host, handle, begin, row, work, recordOf } = await start();
        await leftRow(recordOf("retrying", `in-place:${randomUUID()}`));
        const landed = Promise.withResolvers<undefined>();
        host.before = async (statement) => {
            if (statement !== "write") return;
            host.before = () => undefined;
            await rig.pool.query("UPDATE cortex_paused_work SET state = 'paused', retry_at = NULL WHERE workflow_id = $1", [workId]);
            // The write lands after the time of the next attempt, thus only its answer can stop that attempt.
            await sleep(6_000);
            landed.resolve(undefined);
        };
        begin();
        await landed.promise;
        await sleep(3_000);
        expect(await row()).toMatchObject({ state: "paused" });
        expect(host.reads).toBe(1);

        host.down = false;
        await work.resume(session, workId);
        expect(await handle.getResult()).toEqual(["answer 2"]);
    });

    it("ends at a stop, and writes no row after it", async () => {
        const { workId, host, handle, begin, row, until } = await start();
        begin();
        await until("retrying");
        await DBOS.cancelWorkflow(workId);
        unwrapOrThrow(await clearPausesOfWork(rig.pool, workId));
        await expect(handle.getResult()).rejects.toThrow();
        const { reads } = host;
        await sleep(6_000);
        expect(host.reads).toBe(reads);
        expect(await row()).toBeUndefined();
    });
});

describe.concurrent("a build in the body of a workflow", () => {
    /** A body whose build passed, and that a second execution replays during an outage. */
    async function replayDuringOutage() {
        const started = await start({ down: false, body: buildsAgent });
        const { workId, host, begin, until } = started;
        begin();
        while (host.reads === 0) await sleep(50);
        await sleep(500);
        host.down = true;
        await DBOS.resumeWorkflow(workId);
        await until("retrying");
        // The first handle waits for the first execution, which ends only at the end of the test.
        return { ...started, handle: DBOS.retrieveWorkflow<string[]>(workId) };
    }

    it("shows the wait of a replay, and goes on when the host answers", async () => {
        const { host, handle, row } = await replayDuringOutage();
        host.down = false;
        expect(await handle.getResult()).toEqual(["answer 3"]);
        host.replayed.resolve(undefined);
        expect(await row()).toBeUndefined();
    });

    it("ends the wait of a replay at the abort of its signal", async () => {
        const { host, handle, row } = await replayDuringOutage();
        const { reads } = host;
        host.stop.abort(new Error("a person stopped the turn"));
        await expect(handle.getResult()).rejects.toThrow("the service restarts");
        host.replayed.resolve(undefined);
        expect(host.reads).toBe(reads);
        expect(await row()).toBeUndefined();
    });

    it("leaves no row when the write of a resume loses its answer and a stop follows", async () => {
        const { workId, host, handle, row, work } = await replayDuringOutage();
        host.before = (statement) => {
            if (statement !== "write") return;
            host.before = () => undefined;
            host.stop.abort(new Error("a person stopped the turn"));
            return "lose";
        };
        await work.resume(session, workId);
        await expect(handle.getResult()).rejects.toThrow("the service restarts");
        host.replayed.resolve(undefined);
        expect(await row()).toBeUndefined();
    });

    it("builds only after the resume when a person held the work", async () => {
        const { workId, host, handle, begin, work, recordOf } = await start({ down: false, body: buildsAgent });
        await leftRow(recordOf("paused", `in-place:${randomUUID()}`));
        host.replayed.resolve(undefined);
        begin();
        await sleep(TWO_LOOKS_MS);
        expect(host.reads).toBe(0);

        await work.resume(session, workId);
        expect(await handle.getResult()).toEqual(["answer 1"]);
    });

    it("builds nothing when a stop comes while a person holds the work", async () => {
        const { host, handle, begin, row, recordOf } = await start({ down: false, body: buildsAgent });
        await leftRow(recordOf("paused", `in-place:${randomUUID()}`));
        host.replayed.resolve(undefined);
        begin();
        await sleep(TWO_LOOKS_MS);
        host.stop.abort(new Error("a person stopped the turn"));
        await expect(handle.getResult()).rejects.toThrow("a person stopped the turn");
        expect(host.reads).toBe(0);
        expect(await row()).toBeUndefined();
    });
});
