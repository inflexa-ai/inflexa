/**
 * The reads of the messages of persons to a run, over the real inbox, and the plan of each read beside many run threads.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { putItem, takeItems, type ItemPayload } from "../../inbox/items.js";
import { insertRunAgent, runAgentThreadIdOf } from "../agent-instances.js";
import type { Querier } from "../db.js";
import { lastPersonMessageOf, personMessagesOf, RUN_PERSON_MESSAGES_LIMIT, type RunPersonMessage } from "../run-person-messages.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("run-person-messages"));
});

afterAll(async () => {
    await drop();
});

async function put(threadId: string, id: string, kind: string, payload: ItemPayload = {}): Promise<void> {
    (await putItem(pool, { id, threadId, kind, source: "test", wake: true, priority: 0, payload }))._unsafeUnwrap();
}

async function take(threadId: string, turnId: string): Promise<void> {
    (await takeItems(pool, threadId, { turnId, step: "0" }))._unsafeUnwrap();
}

async function send(runId: string, itemId: string, person?: RunPersonMessage): Promise<void> {
    const payload: ItemPayload = { text: "Use FDR 0.1." };
    if (person !== undefined) payload.person = person;
    await put(runAgentThreadIdOf(runId), itemId, "agent.message", payload);
}

function mark(messageId: string, at: string): RunPersonMessage {
    return { messageId, userId: "u1", at };
}

async function lastOf(threadId: string, turnId: string) {
    return (await lastPersonMessageOf(pool, { threadId, turnId }))._unsafeUnwrap();
}

async function marksOf(runId: string): Promise<RunPersonMessage[]> {
    return (await personMessagesOf(pool, runId))._unsafeUnwrap();
}

describe("the last message of a person that a turn took", () => {
    it("is the one that arrived last", async () => {
        await put("chat-last", "last-z", "user.message");
        await put("chat-last", "last-a", "user.message");
        await put("chat-last", "last-note", "run.steps.ended");
        await take("chat-last", "turn-last");
        const { rows } = await pool.query<{ created_at: Date }>("SELECT created_at FROM cortex_inbox_items WHERE item_id = 'last-a'");

        const [stored] = rows;
        if (stored === undefined) throw new Error("The put of last-a made no row.");

        expect(await lastOf("chat-last", "turn-last")).toEqual({ messageId: "last-a", at: stored.created_at.toISOString() });
    });

    it("is absent for a turn that took only a notification", async () => {
        await put("chat-none", "none-first", "user.message");
        await take("chat-none", "turn-first");
        await put("chat-none", "none-note", "run.steps.ended");
        await take("chat-none", "turn-wake");
        await put("chat-none", "none-untaken", "user.message");

        expect(await lastOf("chat-none", "turn-wake")).toBeUndefined();
    });

    it("is absent in a thread where the turn took nothing", async () => {
        await put("chat-a", "other-thread", "user.message");
        await take("chat-a", "turn-a");

        expect(await lastOf("chat-b", "turn-a")).toBeUndefined();
    });
});

describe("the messages of persons to a run", () => {
    it("gives one entry for two sends of one message", async () => {
        const person = mark("m1", "2026-01-01T10:00:00.000Z");
        await send("run-twice", "twice-1", person);
        await send("run-twice", "twice-2", person);

        expect(await marksOf("run-twice")).toEqual([person]);
    });

    it("orders by the time, then by the id of the message", async () => {
        const whole = mark("m-whole", "2026-01-01T10:00:00Z");
        const tieB = mark("m-b", "2026-01-01T10:00:00.5Z");
        const tieA = mark("m-a", "2026-01-01T10:00:00.500Z");
        const late = mark("m-0", "2026-01-01T11:00:00.000Z");
        for (const person of [late, tieB, tieA, whole]) await send("run-order", `order-${person.messageId}`, person);

        expect(await marksOf("run-order")).toEqual([whole, tieA, tieB, late]);
    });

    it("gives nothing for an item with no mark", async () => {
        await send("run-unmarked", "unmarked-1");

        expect(await marksOf("run-unmarked")).toEqual([]);
    });

    it("gives nothing for a run with no run agent", async () => {
        expect(await marksOf("run-absent")).toEqual([]);
    });

    it("gives only the newest messages of a run with more than the limit", async () => {
        const count = RUN_PERSON_MESSAGES_LIMIT + 2;
        // The newest message gets the lowest seq. Messages 2 and 3 have one time, and the limit falls between them.
        await pool.query(
            `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, payload)
             SELECT 'limit-' || n || '-' || send, $1, 'agent.message', 'test', true, 0,
                    jsonb_build_object('person', jsonb_build_object('messageId', 'm' || lpad(n::text, 4, '0'), 'userId', 'u1',
                        'at', to_char(timestamp '2026-01-01 00:00:00' + make_interval(secs => n / 2), 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')))
               FROM generate_series($2::int, 1, -1) AS n, generate_series(1, 2) AS send`,
            [runAgentThreadIdOf("run-limit"), count],
        );
        const newest = Array.from({ length: RUN_PERSON_MESSAGES_LIMIT }, (_, index) => {
            const n = count - RUN_PERSON_MESSAGES_LIMIT + 1 + index;
            return mark(`m${String(n).padStart(4, "0")}`, new Date(Date.UTC(2026, 0, 1, 0, 0, Math.floor(n / 2))).toISOString());
        });

        expect(await marksOf("run-limit")).toEqual(newest);
    });

    it("gives no message of another run of the same analysis", async () => {
        for (const runId of ["run-one", "run-two"]) (await insertRunAgent(pool, { runId, analysisId: "a1", userId: "u1" }))._unsafeUnwrap();
        const one = mark("m-one", "2026-01-01T10:00:00.000Z");
        const two = mark("m-two", "2026-01-01T10:00:00.000Z");
        await send("run-one", "one-1", one);
        await send("run-two", "two-1", two);

        expect(await marksOf("run-one")).toEqual([one]);
        expect(await marksOf("run-two")).toEqual([two]);
    });
});

type PlanNode = { "Node Type": string; "Index Name"?: string; Plans?: PlanNode[] };

function nodesOf(node: PlanNode): PlanNode[] {
    return [node, ...(node.Plans ?? []).flatMap(nodesOf)];
}

describe("the plans of the reads beside 200 run threads", () => {
    let planPool: Pool;
    let dropPlanPool: () => Promise<void>;
    const statements: { text: string; values: unknown[] }[] = [];

    async function expectIndexes(): Promise<void> {
        const indexes: string[][] = [];
        for (const statement of statements) {
            const { rows } = await planPool.query<{ "QUERY PLAN": [{ Plan: PlanNode }] }>(`EXPLAIN (FORMAT JSON) ${statement.text}`, statement.values);
            const plan = rows[0]?.["QUERY PLAN"][0].Plan;
            const nodes = plan === undefined ? [] : nodesOf(plan);
            expect(nodes.map((node) => node["Node Type"])).not.toContain("Seq Scan");
            indexes.push(nodes.flatMap((node) => node["Index Name"] ?? []));
        }
        expect(indexes).toEqual([["idx_cortex_inbox_items_taken"], ["idx_cortex_inbox_items_events"]]);
    }

    beforeAll(async () => {
        ({ pool: planPool, drop: dropPlanPool } = await withSchema("run-person-messages-plans"));
        // An autovacuum can give the table statistics before the test of the plans with none.
        await planPool.query("ALTER TABLE cortex_inbox_items SET (autovacuum_enabled = false)");
        // One statement, because `putItem` takes one transaction for each of these items.
        await planPool.query(
            `INSERT INTO cortex_inbox_items (item_id, thread_id, kind, source, wake, priority, payload, state, taken_by_turn, taken_at_step)
             SELECT t.thread_id || '-' || n, t.thread_id, CASE WHEN n % 10 = 1 THEN 'user.message' ELSE 'agent.message' END, 'test', true, 0,
                    jsonb_build_object('text', repeat('x', 200)) || CASE WHEN n % 10 = 0 THEN jsonb_build_object('person',
                        jsonb_build_object('messageId', 'm' || (n / 20), 'userId', 'u1', 'at', '2026-01-01T10:00:00.000Z')) ELSE '{}' END,
                    'taken', t.thread_id || '-turn-' || (n / 10), '0'
               FROM (SELECT g, CASE WHEN g = 1 THEN $1 ELSE 'run-thread-' || g END AS thread_id FROM generate_series(1, 200) AS g) AS t,
                    LATERAL generate_series(1, CASE WHEN t.g = 1 THEN 5000 ELSE 500 END) AS n`,
            [runAgentThreadIdOf("run-big")],
        );
        const querier: Querier = {
            query: (...args) => {
                const [config, values] = args;
                statements.push({ text: typeof config === "string" ? config : config.text, values: [...(values ?? [])] });
                return planPool.query(...args);
            },
        };
        const threadId = runAgentThreadIdOf("run-big");
        (await lastPersonMessageOf(querier, { threadId, turnId: `${threadId}-turn-7` }))._unsafeUnwrap();
        (await personMessagesOf(querier, "run-big"))._unsafeUnwrap();
    });

    afterAll(async () => {
        await dropPlanPool();
    });

    it("use an index with no statistics", async () => {
        await expectIndexes();
    });

    it("use an index with statistics", async () => {
        await planPool.query("ANALYZE cortex_inbox_items");
        await expectIndexes();
    });
});
