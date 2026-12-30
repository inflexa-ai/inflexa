import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

import { countingQuerier } from "../../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import { SIGNAL_CHANNEL } from "../../../inbox/signals.js";
import { signalTargetOfThread } from "../../../inbox/thread-events.js";
import type { AskRequest } from "../contract.js";
import { askPartOf, createAskGateway, type AskGateway, type AskScope } from "../gateway.js";
import { abortPendingAsksOfRun, insertGrantedAsk, insertPendingAsk, selectAsk, type AskRow } from "../queries.js";
import { uuidv7 } from "../uuidv7.js";

const AskStateRowSchema = z.object({ status: z.string(), reply: z.json() });

const CountRowSchema = z.object({ n: z.number() });

// A fresh schema per test isolates the whole-ledger reads (`pending`,
// `sweepExpired`) so their assertions can be exact.
let pool: Pool;
let gateway: AskGateway;
let drop: () => Promise<void>;

beforeEach(async () => {
    const ctx = await withSchema("ask_gateway");
    pool = ctx.pool;
    drop = ctx.drop;
    gateway = createAskGateway({ pool });
});

afterEach(async () => {
    await drop();
});

const REQUEST: AskRequest = { title: "Run a command", command: "rm -rf /tmp/scratch", detail: "irreversible" };

// Two people in one analysis — the case an analysis-keyed grant used to conflate.
const USER_A = "user-A";
const USER_B = "user-B";

function scope(analysisId = "analysis-A", userId = USER_A, orgId = "org-1"): AskScope {
    return { analysisId, orgId, userId };
}

/** Raise an ask under a new id. */
async function raise(
    request: AskRequest,
    analysisId = "analysis-A",
    userId = USER_A,
    orgId = "org-1",
): Promise<{ readonly id: string; readonly raised: "granted" | "pending" | "mismatch" | "rejected" | "aborted" | "expired" }> {
    const id = uuidv7();
    const outcome = await gateway.raise(id, request, scope(analysisId, userId, orgId));
    return { id, raised: outcome.kind === "resolved" ? "granted" : outcome.kind };
}

/** A pool that answers every other member as the pool does, and answers `query` with `replacement`. */
function poolWithQuery(base: Pool, replacement: (...args: unknown[]) => Promise<unknown>): Pool {
    return new Proxy(base, { get: (target, property): unknown => (property === "query" ? replacement : Reflect.get(target, property)) });
}

/** A pool that counts the statements that reach `query`. */
function countingPoolOf(base: Pool): { pool: Pool; calls: () => number } {
    const counted = countingQuerier(base);
    // The ledger sends its statements through the `query` of the pool, and the counting querier forwards each one.
    const replacement = (...args: unknown[]): Promise<unknown> => {
        const result: unknown = Reflect.apply(counted.querier.query.bind(counted.querier), undefined, args);
        return Promise.resolve(result);
    };
    return { pool: poolWithQuery(base, replacement), calls: counted.calls };
}

function rowOf(id: string, analysisId: string, userId: string, createdAt: string): AskRow {
    return {
        id,
        analysisId,
        userId,
        orgId: "org-1",
        threadId: null,
        runId: null,
        stepId: null,
        title: "t",
        command: `c-${id}`,
        detail: null,
        grantKey: null,
        grantScope: null,
        workflowId: null,
        createdAt,
    };
}

async function selectRow(id: string): Promise<{ status: string; reply: unknown } | undefined> {
    const res = await pool.query({ text: `SELECT status, reply FROM cortex_asks WHERE id = $1`, values: [id] });
    const row: unknown = res.rows[0];
    return row === undefined ? undefined : AskStateRowSchema.parse(row);
}

async function countAsks(where = ""): Promise<number> {
    const res = await pool.query(`SELECT count(*)::int AS n FROM cortex_asks ${where}`);
    return CountRowSchema.parse(res.rows[0]).n;
}

describe("createAskGateway — the raise of a turn", () => {
    it("raises a pending ask under its id, and a second raise of the id changes nothing", async () => {
        const { id, raised } = await raise(REQUEST);

        expect(raised).toBe("pending");
        expect(await gateway.raise(id, { ...REQUEST, command: "a different command" }, scope())).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, REQUEST, scope("other-analysis"))).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, REQUEST, scope("analysis-A", USER_B))).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, REQUEST, scope("analysis-A", USER_A, "other-org"))).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, { ...REQUEST, detail: "other detail" }, scope())).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, { ...REQUEST, grantKey: "other-key" }, scope())).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, { ...REQUEST, grantScope: "user" }, scope())).toMatchObject({ kind: "mismatch" });
        expect(await gateway.raise(id, REQUEST, { ...scope(), workflowId: "other-wf" })).toMatchObject({ kind: "mismatch" });
        expect(await countAsks()).toBe(1);
        expect((await gateway.pending()).map((ask) => [ask.id, ask.command])).toEqual([[id, REQUEST.command]]);
    });

    it("records the once, the always, and the reject reply of an answer", async () => {
        for (const reply of [{ kind: "once" }, { kind: "always" }, { kind: "reject", feedback: "not this time" }] as const) {
            const { id } = await raise({ ...REQUEST, command: `command ${reply.kind}` });

            expect(await gateway.answer(id, reply)).toBe("applied");

            expect(await selectRow(id)).toEqual({ status: reply.kind === "reject" ? "rejected" : "resolved", reply });
        }
    });

    it("expires and aborts a pending ask, and an answer after that is already_terminal", async () => {
        const expired = await raise(REQUEST);
        const aborted = await raise({ ...REQUEST, command: "second command" });

        await gateway.expire(expired.id);
        await gateway.abort(aborted.id);

        expect((await selectRow(expired.id))?.status).toBe("expired");
        expect((await selectRow(aborted.id))?.status).toBe("aborted");
        expect(await gateway.answer(expired.id, { kind: "once" })).toBe("already_terminal");
        expect(await gateway.pending()).toHaveLength(0);
    });
});

describe("createAskGateway — answer and pending contract", () => {
    it("applies a pending answer, then reports already_terminal without overriding the row", async () => {
        const { id } = await raise(REQUEST);

        expect(await gateway.answer(id, { kind: "once" })).toBe("applied");
        // A second, differing answer on the same id is a reported no-op — never an override.
        expect(await gateway.answer(id, { kind: "reject", feedback: "too late" })).toBe("already_terminal");

        expect(await selectRow(id)).toEqual({ status: "resolved", reply: { kind: "once" } });
    });

    it("reports not_found for an unknown id and writes nothing", async () => {
        expect(await gateway.answer(uuidv7(), { kind: "once" })).toBe("not_found");
        expect(await countAsks()).toBe(0);
    });

    it("enumerates only unresolved asks", async () => {
        const answered = await raise(REQUEST, "analysis-A");
        expect(await gateway.answer(answered.id, { kind: "once" })).toBe("applied");
        const stillPending = await raise({ ...REQUEST, command: "second command" }, "analysis-B");

        expect((await gateway.pending()).map((a) => a.id)).toEqual([stillPending.id]);
    });

    it("reports the user each unresolved ask was raised for", async () => {
        const forA = await raise(REQUEST, "analysis-A", USER_A);
        const forB = await raise({ ...REQUEST, command: "second command" }, "analysis-B", USER_B);

        // A host reads this to route each ask to the person who can answer it.
        const userById = new Map((await gateway.pending()).map((ask) => [ask.id, ask.userId]));
        expect(userById.get(forA.id)).toBe(USER_A);
        expect(userById.get(forB.id)).toBe(USER_B);
    });
});

describe("createAskGateway — standing grants", () => {
    const GRANTED: AskRequest = { title: "Deploy", command: "git push --force", detail: undefined };

    async function grantCount(analysisId: string, grantKey: string, userId = USER_A): Promise<number> {
        const res = await pool.query({
            text: `SELECT count(*)::int AS n FROM cortex_ask_grants WHERE analysis_id = $1 AND grant_key = $2 AND user_id = $3`,
            values: [analysisId, grantKey, userId],
        });
        return CountRowSchema.parse(res.rows[0]).n;
    }

    /** Raise `request`, and answer it `always`. */
    async function grant(request: AskRequest, analysisId = "analysis-A", userId = USER_A): Promise<void> {
        const { id } = await raise(request, analysisId, userId);
        expect(await gateway.answer(id, { kind: "always" })).toBe("applied");
    }

    it("records a grant on always, then grants a matching raise at once and logs the audit row", async () => {
        await grant(GRANTED);

        expect(await grantCount("analysis-A", GRANTED.command)).toBe(1);
        const beforeResolved = await countAsks(`WHERE status = 'resolved'`);
        const { id, raised } = await raise(GRANTED);

        expect(raised).toBe("granted");
        expect(await gateway.pending()).toHaveLength(0);
        // The short-circuit still records a resolved audit row.
        expect(await selectRow(id)).toMatchObject({ status: "resolved" });
        expect(await countAsks(`WHERE status = 'resolved'`)).toBe(beforeResolved + 1);
    });

    it("returns the stored status on replay when a standing grant arrives after a pending row exists", async () => {
        const { id } = await raise(GRANTED);
        await grant({ ...GRANTED, command: "other command", grantKey: GRANTED.command });

        expect(await gateway.raise(id, GRANTED, scope())).toMatchObject({ kind: "pending" });
        expect(await selectRow(id)).toMatchObject({ status: "pending" });
    });

    it("keeps the grant across a simulated restart (fresh gateway, same pool)", async () => {
        await grant(GRANTED);

        const restarted = createAskGateway({ pool });

        expect(await restarted.raise(uuidv7(), GRANTED, scope())).toMatchObject({ kind: "resolved", ask: { reply: { kind: "always" } } });
        expect(await restarted.pending()).toHaveLength(0);
    });

    it("does not apply a grant across analyses", async () => {
        await grant(GRANTED, "analysis-A");

        // The same command in a different analysis pauses as if no grant existed.
        expect((await raise(GRANTED, "analysis-Z")).raised).toBe("pending");
    });

    it("does not apply the grant of one user to another user in the same analysis", async () => {
        await grant(GRANTED, "analysis-A", USER_A);

        expect(await grantCount("analysis-A", GRANTED.command, USER_A)).toBe(1);
        expect(await grantCount("analysis-A", GRANTED.command, USER_B)).toBe(0);
        // The same command in the same analysis, for a different person, pauses. This is the whole point of the user key.
        expect((await raise(GRANTED, "analysis-A", USER_B)).raised).toBe("pending");
    });

    it("applies a grant with the user scope in each analysis of the user, and not to another user", async () => {
        const download: AskRequest = {
            title: "Download",
            command: "https://ftp.example.org/a.fa",
            grantKey: "download-ref:ftp.example.org",
            grantScope: "user",
        };
        await grant(download, "analysis-A", USER_A);

        expect(await grantCount("analysis-A", "download-ref:ftp.example.org")).toBe(0);
        const other = { ...download, command: "https://ftp.example.org/b.fa" };
        expect((await raise(other, "analysis-Z", USER_A)).raised).toBe("granted");
        expect((await raise(other, "analysis-Z", USER_B)).raised).toBe("pending");
    });

    it("keeps a grant with the user scope inside the organization of the ask", async () => {
        const download: AskRequest = { title: "Download", command: "https://ftp.example.org/a.fa", grantKey: "download:ftp.example.org", grantScope: "user" };
        const { id } = await raise(download, "analysis-of-org-1", USER_A, "org-1");
        await gateway.answer(id, { kind: "always" });

        expect((await raise(download, "analysis-Y", USER_A, "org-1")).raised).toBe("granted");
        const inOther = await raise(download, "analysis-Z", USER_A, "org-2");
        expect(inOther.raised).toBe("pending");
        await gateway.answer(inOther.id, { kind: "always" });
        expect((await raise(download, "analysis-Z2", USER_A, "org-2")).raised).toBe("granted");
    });

    it("records no grant with the user scope for an ask that names no organization, and still approves the ask", async () => {
        const download: AskRequest = { title: "Download", command: "https://ftp.example.org/a.fa", grantKey: "download:ftp.example.org", grantScope: "user" };
        const { id } = await raise(download, "analysis-A", USER_A, "");

        expect(await gateway.answer(id, { kind: "always" })).toBe("applied");
        expect((await raise(download, "analysis-B", USER_A, "")).raised).toBe("pending");
        expect((await raise(download, "analysis-B", USER_A, "org-1")).raised).toBe("pending");
    });

    it("records the workflow that waits for the ask", async () => {
        const id = uuidv7();
        await gateway.raise(id, GRANTED, { ...scope(), workflowId: "wf-1" });

        expect(await gateway.workflowOf(id)).toBe("wf-1");
        expect(await gateway.workflowOf(uuidv7())).toBeNull();
    });

    it("gives the run and the step of an ask that a sandbox step raised, and none for an ask of a turn", async () => {
        const step = uuidv7();
        const turn = uuidv7();
        await gateway.raise(step, GRANTED, { ...scope(), workflowId: "wf-step", runId: "run-1", stepId: "T1S1" });
        await gateway.raise(turn, GRANTED, { ...scope(), workflowId: "wf-turn" });

        const pending = await gateway.pendingByAnalyses({ analysisIds: [scope().analysisId], limit: 10 });
        expect(pending.find((ask) => ask.id === step)).toMatchObject({ runId: "run-1", stepId: "T1S1", threadId: null });
        expect(pending.find((ask) => ask.id === turn)).toMatchObject({ runId: null, stepId: null });
    });

    it("gives the active turn of the thread for an ask that a process of an earlier release raised with no workflow", async () => {
        const id = uuidv7();
        await pool.query("INSERT INTO cortex_analysis_threads (thread_id, analysis_id, active_turn_id, user_id) VALUES ('old-thread', 'a1', 'turn-1', 'u-1')");
        await pool.query(
            `INSERT INTO cortex_asks (id, analysis_id, user_id, thread_id, title, command, status, created_at)
             VALUES ($1, 'a1', 'u1', 'old-thread', 'Run', 'go', 'pending', '2026-11-01T00:00:00.000Z')`,
            [id],
        );

        expect(await gateway.workflowOf(id)).toBe("turn-1");
    });

    it("records the grant under the user the ask was raised for", async () => {
        // `answer` takes no identity — the ledger row is what names the person, so a
        // decision recorded by anyone lands on the user of the paused turn.
        await grant(GRANTED, "analysis-A", USER_B);

        expect(await grantCount("analysis-A", GRANTED.command, USER_B)).toBe(1);
        expect(await grantCount("analysis-A", GRANTED.command, USER_A)).toBe(0);
        expect((await raise(GRANTED, "analysis-A", USER_B)).raised).toBe("granted");
    });

    // A grant key lets a tool bless a broader class than the one command it displays.
    const WIDE_KEY = "fs:write";
    const SHOWN: AskRequest = { title: "Write a file", command: "write_file report/a.txt", grantKey: WIDE_KEY };

    it("keys the grant on grantKey, granting a different command that shares it", async () => {
        await grant(SHOWN);

        // The grant lives under the grant key, not the displayed command.
        expect(await grantCount("analysis-A", WIDE_KEY)).toBe(1);
        expect(await grantCount("analysis-A", SHOWN.command)).toBe(0);
        const later: AskRequest = { title: "Write a file", command: "write_file report/b.txt", grantKey: WIDE_KEY };
        expect((await raise(later)).raised).toBe("granted");
        // The same grant key in a different analysis pauses as if no grant existed.
        expect((await raise(later, "analysis-Z")).raised).toBe("pending");
    });

    it("keys the grant on command when no grantKey is supplied, and never broader", async () => {
        await grant(GRANTED);

        expect(await grantCount("analysis-A", GRANTED.command)).toBe(1);
        // A different command in the same analysis is not covered — the grant is exactly the command.
        expect((await raise({ ...GRANTED, command: "git push origin main" })).raised).toBe("pending");
    });
});

describe("askPartOf", () => {
    it("shows the command and never the grant key, and only a terminal part names the reply", () => {
        const request: AskRequest = { title: "Write a file", command: "write_file report/a.txt", grantKey: "fs:write" };

        const pending = askPartOf("ask-1", request, "pending");
        const resolved = askPartOf("ask-1", request, "resolved", "once");

        expect(pending).toEqual({ type: "data-ask", id: "ask-1", title: request.title, command: request.command, status: "pending" });
        expect(resolved).toMatchObject({ id: "ask-1", status: "resolved", reply: "once" });
        expect(JSON.stringify([pending, resolved])).not.toContain("fs:write");
    });
});

// ── The boot sweep ────────────────────────────────────────────────────

describe("createAskGateway — sweep", () => {
    const STALE = new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString();

    function pendingRow(createdAt: string): AskRow {
        return {
            id: uuidv7(),
            analysisId: "analysis-A",
            userId: USER_A,
            orgId: "org-1",
            threadId: null,
            runId: null,
            stepId: null,
            title: "t",
            command: "c",
            detail: null,
            grantKey: null,
            grantScope: null,
            workflowId: null,
            createdAt,
        };
    }

    it("leaves the ask of a sandbox step pending, because it waits until an answer comes", async () => {
        const step = { ...pendingRow(STALE), runId: "run-1", stepId: "T1S1" };
        (await insertPendingAsk(pool, step))._unsafeUnwrap();

        expect(await gateway.sweepExpired()).toBe(0);
        expect((await selectRow(step.id))?.status).toBe("pending");
    });

    it("aborts the pending asks of a canceled run, and no ask of another run", async () => {
        const canceled = { ...pendingRow(STALE), runId: "run-1", stepId: "T1S1" };
        const other = { ...pendingRow(STALE), runId: "run-2", stepId: "T1S1" };
        for (const row of [canceled, other]) (await insertPendingAsk(pool, row))._unsafeUnwrap();

        expect((await abortPendingAsksOfRun(pool, "run-1", new Date().toISOString()))._unsafeUnwrap()).toBe(1);
        expect((await selectRow(canceled.id))?.status).toBe("aborted");
        expect((await selectRow(other.id))?.status).toBe("pending");
    });

    it("expires orphaned pending rows past the max age and returns the count swept", async () => {
        const rows = [pendingRow(STALE), pendingRow(STALE)];
        for (const row of rows) {
            (await insertPendingAsk(pool, row))._unsafeUnwrap();
        }

        expect(await gateway.sweepExpired()).toBe(2);

        for (const row of rows) {
            expect((await selectRow(row.id))?.status).toBe("expired");
        }
        expect(await gateway.pending()).toHaveLength(0);
    });

    it("leaves a fresh pending ask untouched — a boot sweep cannot kill a live ask", async () => {
        const fresh = pendingRow(new Date().toISOString());
        (await insertPendingAsk(pool, fresh))._unsafeUnwrap();

        expect(await gateway.sweepExpired()).toBe(0);
        expect((await selectRow(fresh.id))?.status).toBe("pending");
        expect(await gateway.pending()).toHaveLength(1);
    });

    it("counts only the rows it swept when stale and fresh pend together", async () => {
        const stale = pendingRow(STALE);
        const fresh = pendingRow(new Date().toISOString());
        for (const row of [stale, fresh]) {
            (await insertPendingAsk(pool, row))._unsafeUnwrap();
        }

        expect(await gateway.sweepExpired()).toBe(1);
        expect((await selectRow(stale.id))?.status).toBe("expired");
        expect((await selectRow(fresh.id))?.status).toBe("pending");
    });

    it("honors an explicit maxAgeMs", async () => {
        const row = pendingRow(new Date(Date.now() - 60_000).toISOString());
        (await insertPendingAsk(pool, row))._unsafeUnwrap();

        expect(await gateway.sweepExpired(30_000)).toBe(1);
        expect((await selectRow(row.id))?.status).toBe("expired");
    });
});

describe("the insert of an ask", () => {
    const CREATED_AT = "2026-10-01T10:00:00.000Z";
    const RESOLVED_AT = "2026-10-01T10:05:00.000Z";
    const ORIGINAL = { title: "Run a command", command: "rm -rf /tmp/scratch", detail: "irreversible" };
    const CHANGED = { title: "Run another command", command: "ls /tmp", detail: null };

    const original: AskRow = { ...rowOf("ask-1", "a1", "u1", CREATED_AT), ...ORIGINAL };
    const changed: AskRow = { ...original, ...CHANGED };
    const storedOf = (row: AskRow, status: "pending" | "resolved", reply: { kind: "always" } | null) => ({
        status,
        reply,
        analysisId: row.analysisId,
        userId: row.userId,
        orgId: row.orgId,
        workflowId: row.workflowId,
        title: row.title,
        command: row.command,
        detail: row.detail,
        grantKey: row.grantKey ?? row.command,
        grantScope: row.grantScope,
    });

    async function askSignals(threadId: string): Promise<number> {
        const res = await pool.query({
            text: "SELECT count(*)::int AS n FROM cortex_signals WHERE target = $1 AND kind = 'ask'",
            values: [signalTargetOfThread(threadId)],
        });
        return CountRowSchema.parse(res.rows[0]).n;
    }

    async function backendPid(client: PoolClient): Promise<number> {
        const res = await client.query("SELECT pg_backend_pid() AS n");
        return CountRowSchema.parse(res.rows[0]).n;
    }

    async function untilBlockedBy(blockedPid: number, blockerPid: number, timeoutMs = 3_000): Promise<void> {
        const deadline = Date.now() + timeoutMs;
        while (Date.now() < deadline) {
            const res = await pool.query({
                text: "SELECT 1 WHERE $2::int = ANY(pg_blocking_pids($1::int))",
                values: [blockedPid, blockerPid],
            });
            if (res.rowCount === 1) return;
            await Bun.sleep(10);
        }
        throw new Error(`backend ${blockedPid} did not wait for backend ${blockerPid} in ${timeoutMs} ms`);
    }

    it("gives a new pending ask in one statement", async () => {
        const { querier, calls } = countingQuerier(pool);

        expect((await insertPendingAsk(querier, original))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
        expect(calls()).toBe(1);
    });

    it("gives a new granted ask in one statement, with a null detail", async () => {
        const { querier, calls } = countingQuerier(pool);

        expect((await insertGrantedAsk(querier, changed, RESOLVED_AT))._unsafeUnwrap()).toEqual(storedOf(changed, "resolved", { kind: "always" }));
        expect(calls()).toBe(1);
    });

    it("gives the original pending ask to a second pending insert of the id, in two statements", async () => {
        (await insertPendingAsk(pool, original))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        expect((await insertPendingAsk(querier, changed))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
        expect(calls()).toBe(2);
        expect(await countAsks()).toBe(1);
    });

    it("gives the original pending ask to a granted insert of the id, in two statements, and does not resolve it", async () => {
        (await insertPendingAsk(pool, original))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        expect((await insertGrantedAsk(querier, changed, RESOLVED_AT))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
        expect(calls()).toBe(2);
        expect(await selectRow(original.id)).toEqual({ status: "pending", reply: null });
    });

    it("gives the original resolved ask to a pending insert of the id, in two statements, and does not open it again", async () => {
        (await insertGrantedAsk(pool, original, RESOLVED_AT))._unsafeUnwrap();
        const { querier, calls } = countingQuerier(pool);

        expect((await insertPendingAsk(querier, changed))._unsafeUnwrap()).toEqual(storedOf(original, "resolved", { kind: "always" }));
        expect(calls()).toBe(2);
        expect(await selectRow(original.id)).toEqual({ status: "resolved", reply: { kind: "always" } });
    });

    it("reads the stored ask of an id, and gives null for an unknown id", async () => {
        (await insertPendingAsk(pool, original))._unsafeUnwrap();

        expect((await selectAsk(pool, original.id))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
        expect((await selectAsk(pool, "no-such-ask"))._unsafeUnwrap()).toBeNull();
    });

    it("gives the original ask to an insert that waited for an uncommitted insert of the id", async () => {
        const winner = await pool.connect();
        try {
            const loser = await pool.connect();
            try {
                await winner.query("BEGIN ISOLATION LEVEL READ COMMITTED");
                (await insertGrantedAsk(winner, original, RESOLVED_AT))._unsafeUnwrap();
                await loser.query("BEGIN ISOLATION LEVEL READ COMMITTED");
                const winnerPid = await backendPid(winner);
                const loserPid = await backendPid(loser);

                const losing = insertPendingAsk(loser, changed);
                await untilBlockedBy(loserPid, winnerPid);
                await winner.query("COMMIT");

                expect((await losing)._unsafeUnwrap()).toEqual(storedOf(original, "resolved", { kind: "always" }));
                await loser.query("COMMIT");
                expect(await countAsks()).toBe(1);
            } finally {
                // A failure can leave a transaction open or a statement blocked, thus the pool must not get the connection back.
                loser.release(true);
            }
        } finally {
            winner.release(true);
        }
    });

    it("notifies the thread of a new pending ask, and sends no second signal for a duplicate", async () => {
        const threadId = `thread-${uuidv7()}`;
        const target = signalTargetOfThread(threadId);
        const listener = await pool.connect();
        try {
            // The channel is common to the whole database, thus only the target of this thread counts.
            const notified = new Promise<void>((resolve) => {
                listener.on("notification", (message) => {
                    if (message.payload === target) resolve();
                });
            });
            await listener.query(`LISTEN ${SIGNAL_CHANNEL}`);

            expect((await insertPendingAsk(pool, { ...original, threadId }))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
            await notified;
            expect(await askSignals(threadId)).toBe(1);

            expect((await insertPendingAsk(pool, { ...changed, threadId }))._unsafeUnwrap()).toEqual(storedOf(original, "pending", null));
            expect(await askSignals(threadId)).toBe(1);
        } finally {
            // The connection still listens, thus the pool must not get it back.
            listener.release(true);
        }
    });
});

// ── The reads over a list of analyses, and the scope of one ask ───────

describe("createAskGateway — pendingByAnalyses", () => {
    async function seed(rows: readonly AskRow[]): Promise<void> {
        for (const row of rows) (await insertPendingAsk(pool, row))._unsafeUnwrap();
    }

    function countingGateway(): { gateway: AskGateway; calls: () => number } {
        const counted = countingPoolOf(pool);
        return { gateway: createAskGateway({ pool: counted.pool }), calls: counted.calls };
    }

    it("gives the pending asks of one person and not a resolved ask or the ask of another person", async () => {
        await seed([
            rowOf("own-pending", "a1", "u1", "2026-10-01T10:00:00.000Z"),
            rowOf("other-person", "a1", "u2", "2026-10-01T10:01:00.000Z"),
            rowOf("own-resolved", "a1", "u1", "2026-10-01T10:02:00.000Z"),
        ]);
        expect(await gateway.answer("own-resolved", { kind: "once" })).toBe("applied");

        const asks = await gateway.pendingByAnalyses({ analysisIds: ["a1"], userId: "u1", limit: 10 });

        expect(asks.map((ask) => ask.id)).toEqual(["own-pending"]);
        expect(asks[0]).toMatchObject({ analysisId: "a1", userId: "u1", command: "c-own-pending", createdAt: "2026-10-01T10:00:00.000Z" });
    });

    it("gives no ask of an analysis outside the list", async () => {
        await seed([rowOf("outside", "a2", "u1", "2026-10-01T10:00:00.000Z")]);

        expect(await gateway.pendingByAnalyses({ analysisIds: ["a1"], userId: "u1", limit: 10 })).toEqual([]);
    });

    it("gives the asks of each listed analysis, oldest first with the id as the tie break, when no user id narrows", async () => {
        await seed([
            rowOf("ask-c", "a2", "u2", "2026-10-01T10:00:00.000Z"),
            rowOf("ask-b", "a1", "u1", "2026-10-01T10:00:00.000Z"),
            rowOf("ask-a", "a1", "u1", "2026-10-01T09:00:00.000Z"),
            rowOf("ask-z", "a3", "u1", "2026-10-01T08:00:00.000Z"),
        ]);

        const asks = await gateway.pendingByAnalyses({ analysisIds: ["a1", "a2"], limit: 10 });

        expect(asks.map((ask) => ask.id)).toEqual(["ask-a", "ask-b", "ask-c"]);
    });

    it("never matches the ask with no user to a user id, and gives it an empty user id otherwise", async () => {
        await seed([rowOf("no-user", "a1", "u1", "2026-10-01T10:00:00.000Z")]);
        await pool.query("UPDATE cortex_asks SET user_id = NULL WHERE id = 'no-user'");

        expect(await gateway.pendingByAnalyses({ analysisIds: ["a1"], userId: "u1", limit: 10 })).toEqual([]);
        expect((await gateway.pendingByAnalyses({ analysisIds: ["a1"], limit: 10 })).map((ask) => [ask.id, ask.userId])).toEqual([["no-user", ""]]);
    });

    it("bounds the result with the limit, and clamps the limit to 1 to 200", async () => {
        await seed([
            rowOf("lim-1", "a1", "u1", "2026-10-01T10:00:00.000Z"),
            rowOf("lim-2", "a1", "u1", "2026-10-01T10:01:00.000Z"),
            rowOf("lim-3", "a1", "u1", "2026-10-01T10:02:00.000Z"),
        ]);

        expect((await gateway.pendingByAnalyses({ analysisIds: ["a1"], limit: 2 })).map((ask) => ask.id)).toEqual(["lim-1", "lim-2"]);
        expect(await gateway.pendingByAnalyses({ analysisIds: ["a1"], limit: 0 })).toHaveLength(1);
        expect(await gateway.pendingByAnalyses({ analysisIds: ["a1"], limit: -5 })).toHaveLength(1);
        expect(await gateway.pendingByAnalyses({ analysisIds: ["a1"], limit: 1000 })).toHaveLength(3);
    });

    it("sends one query for a list of 20 analyses, and none for an empty list", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `many-${index}`);
        await seed(ids.map((id, index) => rowOf(`ask-${id}`, id, "u1", `2026-10-01T10:${String(index).padStart(2, "0")}:00.000Z`)));
        const counted = countingGateway();

        expect(await counted.gateway.pendingByAnalyses({ analysisIds: ids, userId: "u1", limit: 50 })).toHaveLength(20);
        expect(counted.calls()).toBe(1);

        expect(await counted.gateway.pendingByAnalyses({ analysisIds: [], limit: 50 })).toEqual([]);
        expect(counted.calls()).toBe(1);
    });

    it("throws at the gateway when the query fails, the same as pending()", async () => {
        const failing = createAskGateway({ pool: poolWithQuery(pool, () => Promise.reject(new Error("db down"))) });

        await expect(failing.pendingByAnalyses({ analysisIds: ["a1"], limit: 10 })).rejects.toThrow();
        await expect(failing.pending()).rejects.toThrow();
    });
});

describe("createAskGateway — scopeOf", () => {
    it("gives the analysis and the person of a known ask, in each status", async () => {
        const { id } = await raise(REQUEST, "a1", "u1");

        expect(await gateway.scopeOf(id)).toEqual({ analysisId: "a1", userId: "u1" });
        expect(await gateway.answer(id, { kind: "once" })).toBe("applied");
        expect(await gateway.scopeOf(id)).toEqual({ analysisId: "a1", userId: "u1" });
    });

    it("gives a null user for an ask with no user", async () => {
        const { id } = await raise(REQUEST, "a1", "u1");
        await pool.query("UPDATE cortex_asks SET user_id = NULL WHERE id = $1", [id]);

        expect(await gateway.scopeOf(id)).toEqual({ analysisId: "a1", userId: null });
    });

    it("gives null for an unknown id", async () => {
        expect(await gateway.scopeOf("no-such-ask")).toBeNull();
    });

    it("sends one query", async () => {
        const { id } = await raise(REQUEST, "a1", "u1");
        const counted = countingPoolOf(pool);

        await createAskGateway({ pool: counted.pool }).scopeOf(id);

        expect(counted.calls()).toBe(1);
    });
});
