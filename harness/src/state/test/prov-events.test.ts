/** The kept provenance facts (`cortex_prov_events`): the states of a row, the numbers, and the pages for the log. */

import { randomUUID } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, describe, expect, it, setDefaultTimeout } from "bun:test";
import type { ResultAsync } from "neverthrow";
import { Pool, type PoolClient } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { NO_WORKFLOWS } from "../../__tests__/setup/workflow-purger.js";
import type { DbError } from "../../lib/db-result.js";
import { upsertAnalysis } from "../analyses.js";
import type { Querier } from "../db.js";
import {
    insertProvEvents,
    markProvEventsAppended,
    numberProvEvents,
    type ProvEventRow,
    purgeProvEvents,
    queryAnalysesWithWaitingProvEvents,
    readWaitingProvEvents,
    turnProvEventIntoGap,
    type WaitingProvEvent,
} from "../prov-events.js";
import { createAnalysisPurge } from "../purge-analysis.js";

// Each test makes a schema with all migrations, which is slow on a machine with other work.
setDefaultTimeout(60_000);

let pool: Pool;
let drop: () => Promise<void>;
let open: PoolClient[];
let pools: Pool[];

beforeEach(async () => {
    open = [];
    pools = [];
    ({ pool, drop } = await withSchema("prov_events"));
});

afterEach(async () => {
    // The end of the connection ends its transaction, thus a test that failed in the middle leaves no lock.
    for (const client of open) client.release(true);
    await Promise.all(pools.map((other) => other.end()));
    await drop();
});

async function connection(from = pool): Promise<PoolClient> {
    const client = await from.connect();
    open.push(client);
    return client;
}

async function transaction(from = pool): Promise<PoolClient> {
    const client = await connection(from);
    await client.query("BEGIN");
    return client;
}

/** A pool whose connections have other defaults than the ones of the test. */
function poolWith(...settings: string[]): Pool {
    const other = new Pool({ ...pool.options, password: pool.options.password, options: [pool.options.options ?? "", ...settings].join(" -c ") });
    pools.push(other);
    return other;
}

const REPEATABLE_READ = "default_transaction_isolation=repeatable\\ read";

/** The error of a call whose lock does not come. The limit is 100 ms in the place of the one that the code sets, thus the test does not wait for 10 s. */
async function refusalOf(client: PoolClient, call: (impatient: Querier) => ResultAsync<unknown, DbError>): Promise<unknown> {
    const impatient: Querier = {
        query: (text, values) => client.query(typeof text === "string" ? text.replace("lock_timeout = '10s'", "lock_timeout = '100ms'") : text, values),
    };
    const waited = sleep(5_000, { op: "it waits with no limit" }, { ref: false });
    const end = call(impatient).match(
        () => ({ op: "it passed" }),
        (error) => error,
    );
    return Promise.race([end, waited]);
}

const ANALYSIS = "0b5f0a54-2a0c-4f0e-9a53-6d1c1f6a7b01";
const OTHER = "0b5f0a54-2a0c-4f0e-9a53-6d1c1f6a7b02";
const NO_LIMIT = { rows: 1_000, bytes: 1_000_000 };

function fact(eventId: string, over: Partial<ProvEventRow> = {}): ProvEventRow {
    return { analysisId: ANALYSIS, eventId, scope: "s", delta: `{"id":"${eventId}"}`, gap: null, ...over };
}

async function insert(rows: readonly ProvEventRow[], q: Querier = pool): Promise<number> {
    return (await insertProvEvents(q, rows))._unsafeUnwrap();
}

async function number(analysisId = ANALYSIS, q: Querier = pool): Promise<void> {
    (await numberProvEvents(q, analysisId))._unsafeUnwrap();
}

async function mark(...eventIds: string[]): Promise<void> {
    (await markProvEventsAppended(pool, ANALYSIS, eventIds))._unsafeUnwrap();
}

async function toGap(eventId: string, reason: string, analysisId = ANALYSIS, q: Querier = pool): Promise<string | undefined> {
    return (await turnProvEventIntoGap(q, analysisId, eventId, reason))._unsafeUnwrap();
}

async function purge(from = pool): Promise<void> {
    (await createAnalysisPurge({ pool: from, workflows: NO_WORKFLOWS }).purgeAnalysis(ANALYSIS))._unsafeUnwrap();
}

async function read(limit = NO_LIMIT, after = "0"): Promise<WaitingProvEvent[]> {
    return (await readWaitingProvEvents(pool, ANALYSIS, after, limit))._unsafeUnwrap();
}

async function readIds(limit = NO_LIMIT, after = "0"): Promise<string[]> {
    return (await read(limit, after)).map((row) => row.eventId);
}

type Stored = { event_id: string; scope: string; ord: number | null; delta: string | null; gap: string | null; sent: boolean };

/** Each row of the table, in the order of `seq`. */
async function stored(): Promise<Stored[]> {
    const { rows } = await pool.query<Stored>("SELECT event_id, scope, ord, delta, gap, appended_at IS NOT NULL AS sent FROM cortex_prov_events ORDER BY seq");
    return rows;
}

async function numbers(): Promise<Record<string, number | null>> {
    return Object.fromEntries((await stored()).map((row) => [row.event_id, row.ord]));
}

/** Resolve when `count` backends wait for a lock that `holder` has, directly or through each other. */
async function blockedBehind(holder: PoolClient, count: number): Promise<void> {
    const [backend] = (await holder.query<{ pid: number }>("SELECT pg_backend_pid() AS pid")).rows;
    const deadline = Date.now() + 4_000;
    while (Date.now() < deadline) {
        const { rows } = await pool.query(
            `WITH RECURSIVE waiting AS (
                 SELECT pid FROM pg_stat_activity WHERE $1 = ANY(pg_blocking_pids(pid))
                 UNION SELECT a.pid FROM pg_stat_activity a JOIN waiting w ON w.pid = ANY(pg_blocking_pids(a.pid))
             ) SELECT FROM waiting`,
            [backend?.pid],
        );
        if (rows.length === count) return;
        await sleep(10);
    }
    throw new Error(`${String(count)} backends do not wait for the holder`);
}

/**
 * Insert `f0`, `f1`, and so on, each with 1 kB. The statistics of the table are older, and they know another analysis only.
 * When the log has that one, they say that no row waits, and the planner prefers the index of the rows that wait.
 */
async function insertAfterAnalyze(count: number, other: "waits" | "sent"): Promise<void> {
    const factsOf = (analysisId: string): ProvEventRow[] =>
        Array.from({ length: count }, (_, index) => fact(`f${String(index)}`, { analysisId, delta: `"${randomUUID().repeat(28)}"` }));
    await insert(factsOf(OTHER));
    await number(OTHER);
    if (other === "sent") {
        const ids = factsOf(OTHER).map((row) => row.eventId);
        (await markProvEventsAppended(pool, OTHER, ids))._unsafeUnwrap();
    }
    await pool.query("ANALYZE cortex_prov_events");
    await insert(factsOf(ANALYSIS));
}

/** The rows of the table that a new connection read in its open transaction. An older one also counts some earlier reads. */
async function rowsRead(client: PoolClient): Promise<number> {
    const { rows } = await client.query<{ read: number }>(
        "SELECT (seq_tup_read + idx_tup_fetch)::int AS read FROM pg_stat_xact_user_tables WHERE relid = 'cortex_prov_events'::regclass",
    );
    return rows[0]?.read ?? 0;
}

describe("the states of a row", () => {
    const columns = "analysis_id, event_id, scope, ord, delta, gap, appended_at";
    it.each([
        ["a row with no content and no reason that is not sent", "NULL, NULL, NULL, NULL", "cortex_prov_events_state_check"],
        ["a sent row with no number", "NULL, NULL, 'refused', now()", "cortex_prov_events_state_check"],
        ["a sent row that is no gap and has a content", "0, '{}', NULL, now()", "cortex_prov_events_state_check"],
        ["a number below 0", "-1, '{}', NULL, NULL", "cortex_prov_events_ord_check"],
        ["a reason that the log refuses", "0, NULL, 'Too large', NULL", "cortex_prov_events_gap_check"],
        ["a number that the scope has already", "7, '{}', NULL, NULL", "cortex_prov_events_ord_key"],
    ])("the table refuses %s", async (_name, values, constraint) => {
        await pool.query(`INSERT INTO cortex_prov_events (${columns}) VALUES ($1, 'first', 's', 7, '{}', NULL, NULL)`, [ANALYSIS]);

        const refusal: unknown = await pool
            .query(`INSERT INTO cortex_prov_events (${columns}) VALUES ($1, 'second', 's', ${values})`, [ANALYSIS])
            .catch((cause: unknown) => cause);

        expect(refusal).toHaveProperty("constraint", constraint);
    });
});

describe("insertProvEvents", () => {
    it("keeps the first row of a repeated event id, also inside one list", async () => {
        expect(await insert([fact("a", { delta: "1" }), fact("b"), fact("a", { delta: "2" })])).toBe(2);
        expect(await insert([fact("a", { delta: "3", scope: "t" }), fact("c")])).toBe(1);

        expect((await stored()).map((row) => [row.event_id, row.scope, row.delta])).toEqual([
            ["a", "s", "1"],
            ["b", "s", '{"id":"b"}'],
            ["c", "s", '{"id":"c"}'],
        ]);
    });

    it("keeps one event id for each analysis", async () => {
        expect(await insert([fact("a"), fact("a", { analysisId: OTHER })])).toBe(2);
    });

    it("keeps the order of the list", async () => {
        const ids = Array.from({ length: 500 }, (_, index) => `${String((index * 7919) % 500)}-${randomUUID()}`);
        await insert(ids.map((id) => fact(id)));

        expect((await stored()).map((row) => row.event_id)).toEqual(ids);
    });

    it.each([
        ["U+0000 as a JSON escape", JSON.stringify({ text: "a\u0000b" })],
        ["half of a surrogate pair as a JSON escape", JSON.stringify({ text: "a\ud83d" })],
        ["the characters of an array text", JSON.stringify({ text: '{"a",b\\}\n\'é😀' })],
        ["a number that a double cannot hold", '{"n":1.00000000000000000001}'],
        ["the word null", "null"],
    ])("keeps each byte of a content with %s", async (_name, delta) => {
        await insert([fact("a", { delta }), fact("b", { delta: null, gap: "refused" })]);
        await number();

        expect((await read()).map((row) => row.delta)).toEqual([delta, null]);
    });

    it("refuses the list for one id that is not a UUID", async () => {
        const refusal = (await insertProvEvents(pool, [fact("a"), fact("b", { analysisId: "a-1" })]))._unsafeUnwrapErr();

        expect(refusal).toMatchObject({ type: "mutation_failed", op: "provEvents.insert", cause: { code: "22P02" } });
        expect(await stored()).toEqual([]);
    });

    it("takes an empty list", async () => {
        expect(await insert([])).toBe(0);
    });
});

describe("numberProvEvents", () => {
    it("starts each scope of each analysis at 0, in the order of the arrival", async () => {
        await insert([fact("b"), fact("x", { scope: "t" }), fact("a"), fact("other", { analysisId: OTHER })]);
        await number();
        expect(await numbers()).toEqual({ b: 0, a: 1, x: 0, other: null });
        await insert([fact("0"), fact("w", { scope: "t" })]);
        await number();
        await number();
        expect(await numbers()).toEqual({ b: 0, a: 1, "0": 2, x: 0, w: 1, other: null });
        await number(OTHER);

        expect(await numbers()).toEqual({ b: 0, a: 1, "0": 2, x: 0, w: 1, other: 0 });
    });

    it("obeys the order of the arrival when the table has the rows in another order", async () => {
        await pool.query(
            `INSERT INTO cortex_prov_events (analysis_id, event_id, seq, scope, delta) OVERRIDING SYSTEM VALUE
             VALUES ($1, 'b', 3, 's', '{}'), ($1, 'c', 1, 's', '{}'), ($1, 'a', 2, 's', '{}')`,
            [ANALYSIS],
        );
        await number();

        expect(await numbers()).toEqual({ c: 0, a: 1, b: 2 });
    });

    it("gives a gap and a sent row their place too", async () => {
        await insert([fact("a"), fact("b", { delta: null, gap: "interrupted" })]);
        await number();
        await mark("a", "b");
        await insert([fact("c")]);
        await number();

        expect(await numbers()).toEqual({ a: 0, b: 1, c: 2 });
    });

    it("leaves no hole for an act that rolls back", async () => {
        await insert([fact("a")]);
        const act = await transaction();
        await insert([fact("lost-1"), fact("lost-2")], act);
        await number();
        await act.query("ROLLBACK");
        await insert([fact("b")]);
        await number();

        expect(await numbers()).toEqual({ a: 0, b: 1 });
    });

    it("gives the next number to an act that began before the numbering and commits after it", async () => {
        const act = await transaction();
        await insert([fact("late")], act);
        await insert([fact("a"), fact("b")]);
        await number();
        expect(await numbers()).toEqual({ a: 0, b: 1 });
        await act.query("COMMIT");
        await number();

        expect((await stored()).map((row) => [row.event_id, row.ord])).toEqual([
            ["late", 2],
            ["a", 0],
            ["b", 1],
        ]);
    });

    it.each(["read committed", "repeatable read"])(
        "two callers at the same time on 1,000 facts of two scopes make no hole and no double, by default %s",
        async (level) => {
            const callers = poolWith(`default_transaction_isolation=${level.replace(" ", "\\ ")}`);
            const facts = Array.from({ length: 1_000 }, (_, index) => fact(`f${String(index)}`, { scope: index % 3 === 0 ? "s" : "t" }));
            const act = await transaction();
            await insert([fact("late")], act);
            await insert([...facts, fact("other", { analysisId: OTHER })]);

            // The first caller waits for a row with the lock of the numbers, and the second one waits for that lock.
            const gate = await transaction();
            await gate.query("SELECT FROM cortex_prov_events WHERE event_id = 'f500' FOR UPDATE");
            const first = number(ANALYSIS, callers);
            await blockedBehind(gate, 1);
            const second = number(ANALYSIS, callers);
            await blockedBehind(gate, 2);
            // Another analysis waits for none of them.
            await number(OTHER, callers);
            expect(await numbers()).toMatchObject({ f0: null, other: 0 });
            await act.query("COMMIT");
            await gate.query("COMMIT");

            // The second caller sees the numbers of the first one, and the fact that committed while it waited.
            await Promise.all([first, second]);
            const all = (await stored()).filter((row) => row.event_id !== "other");
            const ordsOf = (scope: string): (number | null)[] => all.filter((row) => row.scope === scope && row.event_id !== "late").map((row) => row.ord);
            expect(ordsOf("s")).toEqual(Array.from({ length: 334 }, (_, index) => index));
            expect(ordsOf("t")).toEqual(Array.from({ length: 666 }, (_, index) => index));
            expect(all[0]).toMatchObject({ event_id: "late", ord: 334 });
        },
    );

    it("leaves the settings of the connection as they were", async () => {
        await insert([fact("a")]);
        const caller = await connection();
        await number(ANALYSIS, caller);

        expect(await numbers()).toEqual({ a: 0 });
        expect((await caller.query("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
        expect((await caller.query("SHOW transaction_isolation")).rows).toEqual([{ transaction_isolation: "read committed" }]);
    });

    it("waits for no writer when each fact has its number", async () => {
        await insert([fact("a")]);
        await number();
        const writer = await transaction();
        await writer.query("LOCK TABLE cortex_prov_events IN SHARE ROW EXCLUSIVE MODE");
        const waited = sleep(5_000, "it waits for the writer", { ref: false });

        expect(await Promise.race([number(), waited])).toBeUndefined();
    });

    it("reads each fact a fixed number of times, also for an analysis that the statistics do not know", async () => {
        await insertAfterAnalyze(500, "waits");
        // The transaction of the test stays open, thus its counters are there after the call.
        const client = await transaction(poolWith());
        await number(ANALYSIS, client);

        const read = await rowsRead(client);
        expect(read).toBeGreaterThanOrEqual(500);
        expect(read).toBeLessThan(1_200);
    });

    it("holds no row after the message with the numbers when the host is lost there", async () => {
        await insert([fact("a")]);
        const host = await connection();
        const lost = Promise.withResolvers<true>();
        let isLost = false;
        const query: Querier["query"] = async (text, values) => {
            // The server keeps the connection of a lost host, and it gets no other message.
            if (isLost) return new Promise<never>(() => undefined);
            const answer = await host.query(text, values);
            if ((typeof text === "string" ? text : text.text).includes("UPDATE cortex_prov_events")) {
                isLost = true;
                lost.resolve(true);
            }
            return answer;
        };
        void number(ANALYSIS, { query });
        await lost.promise;
        const writer = await connection();
        await writer.query("SET lock_timeout = '1s'");

        expect(await insert([fact("a"), fact("b")], writer)).toBe(1);
        expect(await numbers()).toEqual({ a: 0, b: null });
    });

    it("gives up the wait for a caller that does not go on, gives no number, and leaves the connection clean", async () => {
        await insert([fact("a")]);
        const gate = await transaction();
        await gate.query("SELECT FROM cortex_prov_events FOR UPDATE");
        const first = number();
        await blockedBehind(gate, 1);
        const second = await connection();
        const end = await refusalOf(second, (impatient) => numberProvEvents(impatient, ANALYSIS));
        const atTheEnd = await numbers();
        await gate.query("COMMIT");
        await first;

        expect(end).toMatchObject({ op: "provEvents.number", cause: { code: "55P03" } });
        expect(atTheEnd).toEqual({ a: null });
        expect(await numbers()).toEqual({ a: 0 });
        expect((await second.query("SHOW lock_timeout")).rows).toEqual([{ lock_timeout: "0" }]);
    });
});

describe("readWaitingProvEvents", () => {
    it("gives the numbered facts that the log does not have, after a place, in the order of the arrival", async () => {
        await insert([fact("c"), fact("sent"), fact("a", { scope: "t" }), fact("b", { delta: null, gap: "bad-id" }), fact("other", { analysisId: OTHER })]);
        await number();
        await number(OTHER);
        await mark("sent");
        await insert([fact("no-number")]);

        const page = await read();
        expect(page).toEqual([
            { analysisId: ANALYSIS, eventId: "c", seq: "1", scope: "s", ord: 0, delta: '{"id":"c"}', gap: null },
            { analysisId: ANALYSIS, eventId: "a", seq: "3", scope: "t", ord: 0, delta: '{"id":"a"}', gap: null },
            { analysisId: ANALYSIS, eventId: "b", seq: "4", scope: "s", ord: 2, delta: null, gap: "bad-id" },
        ]);
        expect(await readIds(NO_LIMIT, "3")).toEqual(["b"]);
        expect(await readIds(NO_LIMIT, "4")).toEqual([]);
    });

    it("stops at the limit of the rows", async () => {
        await insert(["a", "b", "c"].map((id) => fact(id)));
        await number();

        expect(await readIds({ ...NO_LIMIT, rows: 2 })).toEqual(["a", "b"]);
        expect(await readIds({ ...NO_LIMIT, rows: 3 })).toEqual(["a", "b", "c"]);
        expect(await readIds({ ...NO_LIMIT, rows: 2 }, "2")).toEqual(["c"]);
    });

    it("gives the first facts of the arrival when the table has the rows in another order", async () => {
        await pool.query(
            `INSERT INTO cortex_prov_events (analysis_id, event_id, seq, scope, ord, delta) OVERRIDING SYSTEM VALUE
             VALUES ($1, 'c', 3, 's', 2, '{}'), ($1, 'a', 1, 's', 0, '{}'), ($1, 'b', 2, 's', 1, '{}')`,
            [ANALYSIS],
        );
        // With no index, the server finds the rows in the order of the table.
        const scanner = await transaction();
        await scanner.query("SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off");
        const page = (await readWaitingProvEvents(scanner, ANALYSIS, "0", { ...NO_LIMIT, rows: 2 }))._unsafeUnwrap();

        expect(page.map((row) => row.eventId)).toEqual(["a", "b"]);
    });

    it("stops before the sum of the UTF-8 bytes goes above the limit", async () => {
        // "é" has 2 bytes, thus each content has 102 bytes and 52 characters.
        await insert(["a", "b", "c"].map((id) => fact(id, { delta: `"${"é".repeat(50)}"` })));
        await number();

        expect(await readIds({ rows: 10, bytes: 305 })).toEqual(["a", "b"]);
        expect(await readIds({ rows: 10, bytes: 306 })).toEqual(["a", "b", "c"]);
    });

    it("gives one row that is larger than the limit, alone, also after small ones", async () => {
        const large = JSON.stringify("x".repeat(3_000_000));
        await insert([fact("a"), fact("large", { delta: large }), fact("b")]);
        await number();
        const limit = { rows: 10, bytes: 1_000 };

        expect(await readIds(limit)).toEqual(["a"]);
        const [only, ...rest] = await read(limit, "1");
        expect(only).toMatchObject({ eventId: "large", delta: large });
        expect(rest).toEqual([]);
        expect(await readIds(limit, "2")).toEqual(["b"]);
    });

    it("gives the gaps that come one after the other in one page", async () => {
        await insert(["a", "b", "c"].map((id) => fact(id, { delta: null, gap: "refused" })));
        await number();

        expect(await readIds()).toEqual(["a", "b", "c"]);
    });

    it("counts no byte of a content that a gap keeps", async () => {
        await insert([fact("a", { delta: JSON.stringify("x".repeat(5_000)) }), fact("b")]);
        await number();
        await toGap("a", "too-large");

        expect(await readIds({ rows: 10, bytes: 100 })).toEqual(["a", "b"]);
    });
});

describe("turnProvEventIntoGap", () => {
    it("keeps the content and the first reason, also after the log has the gap", async () => {
        await insert([fact("a"), fact("b")]);
        await number();

        expect(await toGap("a", "replay-differs")).toBe("replay-differs");
        expect(await toGap("a", "refused")).toBe("replay-differs");
        expect(await read()).toMatchObject([
            { eventId: "a", ord: 0, delta: null, gap: "replay-differs" },
            { eventId: "b", ord: 1, delta: '{"id":"b"}', gap: null },
        ]);
        await mark("a");
        expect(await toGap("a", "refused")).toBe("replay-differs");

        expect((await stored())[0]).toEqual({ event_id: "a", scope: "s", ord: 0, delta: '{"id":"a"}', gap: "replay-differs", sent: true });
    });

    it("does not change a fact whose content the log has", async () => {
        await insert([fact("a")]);
        await number();
        await mark("a");

        expect(await toGap("a", "replay-differs")).toBeUndefined();
        expect(await stored()).toEqual([{ event_id: "a", scope: "s", ord: 0, delta: null, gap: null, sent: true }]);
    });

    it("refuses a reason that the log refuses, and the fact still waits", async () => {
        await insert([fact("a")]);
        await number();

        const refusal = (await turnProvEventIntoGap(pool, ANALYSIS, "a", "HTTP 409"))._unsafeUnwrapErr();

        expect(refusal).toMatchObject({ type: "constraint_violation", constraint: "cortex_prov_events_gap_check" });
        expect(await readIds()).toEqual(["a"]);
    });
});

describe("markProvEventsAppended", () => {
    it("removes the content of an entry, and leaves the other facts and the other analyses", async () => {
        await insert([fact("a"), fact("b"), fact("a", { analysisId: OTHER })]);
        await number();
        await mark("a", "absent");

        expect(await stored()).toEqual([
            { event_id: "a", scope: "s", ord: 0, delta: null, gap: null, sent: true },
            { event_id: "b", scope: "s", ord: 1, delta: '{"id":"b"}', gap: null, sent: false },
            { event_id: "a", scope: "s", ord: null, delta: '{"id":"a"}', gap: null, sent: false },
        ]);
    });

    it("does not change a row that is sent already", async () => {
        const times = async (): Promise<unknown[]> =>
            (await pool.query<Record<string, unknown>>("SELECT event_id, appended_at::text FROM cortex_prov_events ORDER BY seq LIMIT 1")).rows;
        await insert([fact("a"), fact("b")]);
        await number();
        await mark("a");
        const before = await times();
        await mark("a", "b");

        expect(await times()).toEqual(before);
        expect((await stored()).map((row) => row.sent)).toEqual([true, true]);
    });

    it("reads only the rows of its list, also for an analysis that the statistics do not know", async () => {
        await insertAfterAnalyze(500, "sent");
        await number();
        const client = await transaction(poolWith());
        (await markProvEventsAppended(client, ANALYSIS, ["f7", "f8"]))._unsafeUnwrap();

        const read = await rowsRead(client);
        expect(read).toBeGreaterThanOrEqual(2);
        expect(read).toBeLessThan(500);
    });

    it("two processes that find the same facts in two orders do not wait for each other", async () => {
        await insert(["b", "gate", "a"].map((id) => fact(id)));
        await number();
        const gate = await transaction();
        await gate.query("SELECT FROM cortex_prov_events WHERE event_id = 'gate' FOR UPDATE");
        // With no index, the first process finds the facts in the order of the table: b, gate, a. The other one finds a, then b.
        const scanner = await transaction();
        await scanner.query("SET LOCAL enable_indexscan = off; SET LOCAL enable_bitmapscan = off");
        const markAndCommit = async (): Promise<void> => {
            (await markProvEventsAppended(scanner, ANALYSIS, ["a", "b", "gate"]))._unsafeUnwrap();
            await scanner.query("COMMIT");
        };
        const first = markAndCommit();
        await blockedBehind(gate, 1);
        const second = mark("a", "b");
        await blockedBehind(gate, 2);
        await gate.query("COMMIT");
        await Promise.all([first, second]);

        expect((await stored()).map((row) => row.sent)).toEqual([true, true, true]);
    });

    it("refuses a fact with no number, and marks no fact of the list", async () => {
        await insert([fact("a")]);
        await number();
        await insert([fact("b")]);

        const refusal = (await markProvEventsAppended(pool, ANALYSIS, ["a", "b"]))._unsafeUnwrapErr();

        expect(refusal).toMatchObject({ type: "constraint_violation", constraint: "cortex_prov_events_state_check" });
        expect((await stored()).map((row) => row.sent)).toEqual([false, false]);
    });
});

describe("a purge of the analysis", () => {
    it("empties the content of a gap that the log has and of one that waits, and changes nothing else", async () => {
        await insert([fact("sent-gap"), fact("gap"), fact("sent"), fact("waits"), fact("gap", { analysisId: OTHER })]);
        await number();
        await number(OTHER);
        await toGap("sent-gap", "too-large");
        await toGap("gap", "too-large");
        await toGap("gap", "too-large", OTHER);
        await mark("sent-gap", "sent");
        await purge();

        expect(await stored()).toEqual([
            { event_id: "sent-gap", scope: "s", ord: 0, delta: null, gap: "too-large", sent: true },
            { event_id: "gap", scope: "s", ord: 1, delta: null, gap: "too-large", sent: false },
            { event_id: "sent", scope: "s", ord: 2, delta: null, gap: null, sent: true },
            { event_id: "waits", scope: "s", ord: 3, delta: '{"id":"waits"}', gap: null, sent: false },
            { event_id: "gap", scope: "s", ord: 0, delta: '{"id":"gap"}', gap: "too-large", sent: false },
        ]);
    });

    it("leaves no content of a fact that gets its refusal later, also of one that came after the purge", async () => {
        await insert([fact("waited")]);
        await purge();
        await insert([fact("came-later"), fact("a", { analysisId: OTHER })]);
        await number();
        expect((await read()).map((row) => row.delta)).toEqual(['{"id":"waited"}', '{"id":"came-later"}']);

        expect(await toGap("waited", "refused")).toBe("refused");
        expect(await toGap("came-later", "replay-differs")).toBe("replay-differs");
        expect(await toGap("a", "refused", OTHER)).toBe("refused");

        expect(await stored()).toEqual([
            { event_id: "waited", scope: "s", ord: 0, delta: null, gap: "refused", sent: false },
            { event_id: "came-later", scope: "s", ord: 1, delta: null, gap: "replay-differs", sent: false },
            { event_id: "a", scope: "s", ord: null, delta: '{"id":"a"}', gap: "refused", sent: false },
        ]);
    });

    it("passes a second time, and does not write the emptied rows again", async () => {
        const versions = async (): Promise<unknown[]> => (await pool.query<Record<string, unknown>>("SELECT delta, xmin::text FROM cortex_prov_events")).rows;
        await insert([fact("a")]);
        await number();
        await toGap("a", "refused");
        await purge();
        const first = await versions();
        await purge();

        expect(first).toMatchObject([{ delta: null }]);
        expect(await versions()).toEqual(first);
    });

    it("limits each lock wait and the time with no message, until the end of its transaction", async () => {
        const client = await connection();
        const limits = async (): Promise<unknown> =>
            (await client.query("SELECT current_setting('lock_timeout') AS lock, current_setting('idle_in_transaction_session_timeout') AS idle")).rows[0];
        const before = await limits();
        await client.query("BEGIN");
        (await purgeProvEvents(client, ANALYSIS))._unsafeUnwrap();
        const during = await limits();
        await client.query("COMMIT");

        expect(during).toEqual({ lock: "10s", idle: "30s" });
        expect(await limits()).toEqual(before);
    });

    it.each([
        ["a refusal", (q: Querier) => turnProvEventIntoGap(q, ANALYSIS, "waits", "refused")],
        ["a mark of a gap", (q: Querier) => markProvEventsAppended(q, ANALYSIS, ["gap"])],
    ])("that does not go on: %s gives up its wait, and the rows stay as they were", async (_name, act) => {
        await insert([fact("gap"), fact("waits")]);
        await number();
        await toGap("gap", "too-large");
        const before = await stored();
        const lost = await transaction();
        (await purgeProvEvents(lost, ANALYSIS))._unsafeUnwrap();
        const end = await refusalOf(await connection(), act);
        await lost.query("ROLLBACK");

        expect(end).toMatchObject({ type: "mutation_failed", cause: { code: "55P03" } });
        expect(await stored()).toEqual(before);
    });

    describe("and a refusal at the same time leave no content, also on a host with a stricter default level", () => {
        const emptied = { event_id: "a", scope: "s", ord: 0, delta: null, gap: "refused", sent: false };
        let host: Pool;
        beforeEach(async () => {
            host = poolWith(REPEATABLE_READ);
            await insert([fact("a"), fact("gate")]);
            await number();
            await toGap("gate", "too-large");
        });

        it("when the refusal has the lock first", async () => {
            const refusal = await transaction(host);
            await toGap("a", "refused", ANALYSIS, refusal);
            const purged = purge(host);
            await blockedBehind(refusal, 1);
            await refusal.query("COMMIT");
            await purged;

            expect((await stored())[0]).toEqual(emptied);
        });

        it("when the purge has the lock first", async () => {
            const gate = await transaction();
            await gate.query("SELECT FROM cortex_prov_events WHERE event_id = 'gate' FOR UPDATE");
            const purged = purge(host);
            await blockedBehind(gate, 1);
            const refused = toGap("a", "refused", ANALYSIS, host);
            await blockedBehind(gate, 2);
            await gate.query("COMMIT");
            await Promise.all([purged, refused]);

            expect((await stored())[0]).toEqual(emptied);
        });

        it("when the purge still deletes, and the refusal does not wait for it", async () => {
            (await upsertAnalysis(pool, ANALYSIS))._unsafeUnwrap();
            const gate = await transaction();
            // The one mode that stops only the last delete of the purge.
            await gate.query("SELECT FROM cortex_analysis_state FOR KEY SHARE");
            const purged = purge(host);
            await blockedBehind(gate, 1);
            await toGap("a", "refused", ANALYSIS, host);
            await gate.query("COMMIT");
            await purged;

            expect((await stored())[0]).toEqual(emptied);
        });
    });

    it.each(["purge", "mark"])(
        "and a mark of the same gaps do not wait for each other, also on a host with a stricter default level, when the %s is first",
        async (name) => {
            const ids = ["b", "gate", "a"];
            await insert(ids.map((id) => fact(id)));
            await number();
            for (const id of ids) await toGap(id, "refused");
            const gate = await transaction();
            await gate.query("SELECT FROM cortex_prov_events WHERE event_id = 'gate' FOR UPDATE");
            const markAll = async (host: Pool): Promise<void> => (await markProvEventsAppended(host, ANALYSIS, ids))._unsafeUnwrap();
            const [first, second] = name === "purge" ? [purge, markAll] : [markAll, purge];
            // With no index, the first one finds the gaps in the order of the table: b, gate, a. The second one finds a, then b.
            const one = first(poolWith(REPEATABLE_READ, "enable_indexscan=off", "enable_bitmapscan=off"));
            await blockedBehind(gate, 1);
            const other = second(poolWith(REPEATABLE_READ));
            await blockedBehind(gate, 2);
            await gate.query("COMMIT");
            await Promise.all([one, other]);

            expect((await stored()).map((row) => [row.event_id, row.delta, row.sent])).toEqual([
                ["b", null, true],
                ["gate", null, true],
                ["a", null, true],
            ]);
        },
    );

    it("reads each fact a fixed number of times, also for an analysis that the statistics do not know", async () => {
        await insertAfterAnalyze(500, "sent");
        await number();
        await pool.query("UPDATE cortex_prov_events SET gap = 'refused' WHERE analysis_id = $1", [ANALYSIS]);
        const client = await transaction(poolWith());
        (await purgeProvEvents(client, ANALYSIS))._unsafeUnwrap();

        const read = await rowsRead(client);
        expect(read).toBeGreaterThanOrEqual(500);
        expect(read).toBeLessThan(1_200);
    });
});

describe("the statistics of the server", () => {
    it("hold no content of a gap", async () => {
        const ids = Array.from({ length: 20 }, (_, index) => `f${String(index)}`);
        await insert(ids.map((id) => fact(id, { delta: `"content of ${id}"` })));
        await number();
        for (const id of ids.slice(0, 5)) await toGap(id, "too-large");
        await mark(...ids);
        await pool.query("ANALYZE cortex_prov_events");

        const { rows } = await pool.query<{ name: string; content: boolean }>(
            "SELECT attname AS name, s::text LIKE '%content of%' AS content FROM pg_stats s WHERE schemaname = current_schema() AND tablename = 'cortex_prov_events'",
        );
        expect(rows).toContainEqual({ name: "event_id", content: false });
        expect(rows.filter((row) => row.content)).toEqual([]);
    });
});

describe("queryAnalysesWithWaitingProvEvents", () => {
    it("gives each analysis with a fact that the log does not have, one time", async () => {
        const third = "0b5f0a54-2a0c-4f0e-9a53-6d1c1f6a7b03";
        await insert([fact("a"), fact("a", { analysisId: OTHER }), fact("a", { analysisId: third }), fact("b", { analysisId: third })]);
        await number();
        await mark("a");
        await number(third);

        expect((await queryAnalysesWithWaitingProvEvents(pool))._unsafeUnwrap().sort()).toEqual([OTHER, third]);
    });
});
