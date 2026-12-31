import {
    createFoldV1,
    createKeypairSigner,
    divideDelta,
    keepAllTexts,
    openStatement,
    type PhiFilter,
    type ProvSigner,
    type ProvStatement,
    signStatement,
    trustedKey,
    type TrustedKey,
} from "@inflexa-ai/prov-kernel";
import { createMemoryLog, type MemoryLog } from "@inflexa-ai/prov-kernel/memory_log";
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, spyOn, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { DatabaseError, Pool, type PoolClient } from "pg";
import { z } from "zod";

import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, type CapturingLogger } from "../../__tests__/setup/logger.js";
import { newDatabase } from "../../__tests__/setup/own-database.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { factsWithTexts, keepNoText } from "../../__tests__/setup/prov-facts.js";
import { NO_WORKFLOWS } from "../../__tests__/setup/workflow-purger.js";
import { type Connectable, withTransaction } from "../../lib/db-result.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { listenToSessions } from "../../lib/storage.js";
import type { Querier } from "../../state/db.js";
import { initCortexState } from "../../state/init.js";
import { createAnalysisPurge } from "../../state/purge-analysis.js";
import { entryOf, type ProvActors, type ProvFact } from "../event-map.js";
import { fileOf } from "../file-name.js";
import {
    createProvRecorder,
    DEFAULT_PROV_RECORDER_TIMES,
    type ProvenanceLogOpts,
    type ProvLogError,
    type ProvLogRetry,
    type ProvLogStore,
    type ProvRecorder,
    type ProvRecorderTimes,
} from "../recorder.js";
import type { ProvLogPage } from "../snapshot.js";

// Each test makes a schema with all migrations, which is slow on a machine with other work.
setDefaultTimeout(60_000);

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const B = "bbbbbbbb-0000-4000-8000-000000000002";
const R = "11111111-0000-4000-8000-000000000001";
const origin = "prov.example.org/test";
const atMs = Date.UTC(2026, 11, 28, 10, 20, 30);
const program = { kind: "system", label: "host", version: "1.0.0" } as const;
const actors: ProvActors = {
    program: () => program,
    person: (id) => ({ kind: "user", id }),
    starterOf: (id) => ({ kind: "user", id }),
    providerOf: () => undefined,
};
const { lockMs } = DEFAULT_PROV_RECORDER_TIMES;
const times: ProvRecorderTimes = { tickMs: 5, passMs: 60_000, answerMs: 200, stopMs: 5_000, retryMs: [1, 4], lockMs, quietMs: 60_000 };

const started = (over: { analysisId?: string; runId?: string; atMs?: number; planSummary?: string } = {}): ProvFact => ({
    type: "run_started",
    analysisId: A,
    runId: R,
    userId: "u-42",
    indexRootIds: [],
    atMs,
    ...over,
});
const reads = (stepId: string, text = "complete", analysisId = A): ProvFact => ({ type: "step_reads", analysisId, runId: R, stepId, reads: text });
const ended: ProvFact = { type: "run_completed", analysisId: A, runId: R, endedBy: "body", status: "completed", atMs };
const idOf = (fact: ProvFact): string => entryOf(fact, actors, keepAllTexts).eventId;

let signer: ProvSigner;
let key: TrustedKey;
beforeAll(async () => {
    const pair = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
    signer = createKeypairSigner(pair);
    const jwk = (await signer.exportPublicKeyJwk())._unsafeUnwrap();
    if (jwk === null) throw new Error("the signer has no public key");
    key = (await trustedKey(jwk))._unsafeUnwrap();
});

let pool: Pool;
let drop: () => Promise<void>;
let log: MemoryLog;
let logger: CapturingLogger;
const open: ProvRecorder[] = [];
beforeEach(async () => {
    ({ pool, drop } = await withSchema("prov_recorder"));
    log = createMemoryLog({ origin, authorKeys: [key] });
    logger = createCapturingLogger();
});
afterEach(async () => {
    await Promise.all(open.splice(0).map((recorder) => recorder.stop()));
    await drop();
});

const retry = (cause: unknown): ProvLogError => ({ type: "retry", cause });
const REFUSALS = { bad_entry: "bad-entry", entry_too_large: "too-large", event_conflict: "replay-differs" } as const;

const NO_SNAPSHOTS = { read: () => okAsync({ leaves: [], headSeq: -1 }), writeDocument: () => okAsync(undefined) } satisfies Partial<ProvLogStore>;

const pageOf = (memory: MemoryLog, analysisId: string, afterSeq: number, size = 64): ProvLogPage => ({
    leaves: memory
        .read(analysisId, afterSeq)
        .slice(0, size)
        .map(({ leafIndex, leaf, envelope, nonce }) => ({ leafIndex, leaf, envelope, nonce: Buffer.from(nonce).toString("hex") })),
    headSeq: memory.read(analysisId).length - 1,
});

/** The adapter of a host over the in-memory log. */
function storeOf(memory: MemoryLog, over: Partial<ProvLogStore> = {}): ProvLogStore {
    return {
        originOf: () => okAsync(memory.origin),
        append: (analysisId, envelopes) =>
            memory
                .append(analysisId, [...envelopes])
                .map(() => undefined)
                .mapErr((error) => {
                    const { type } = error;
                    return type === "bad_entry" || type === "entry_too_large" || type === "event_conflict"
                        ? ({ type: "refused", entry: error.entry, reason: REFUSALS[type] } as const)
                        : retry(error);
                }),
        read: (analysisId, afterSeq) => okAsync(pageOf(memory, analysisId, afterSeq)),
        writeDocument: () => okAsync(undefined),
        ...over,
    };
}

type Database = Querier & Connectable;

/** The session of `client`, with other statements. */
const sessionWith = (client: PoolClient, statements: Querier): Awaited<ReturnType<Connectable["connect"]>> => ({
    ...statements,
    release: (destroy) => client.release(destroy),
});

/** The database of the test. `before` gets each statement first, and it can refuse the statement. */
function databaseWith(before: (statement: string) => void): Database {
    const over = (q: Querier): Querier => ({
        query: async (statement, values) => {
            before(typeof statement === "string" ? statement : statement.text);
            return q.query(statement, values);
        },
    });
    return {
        ...over(pool),
        connect: async () => {
            const client = await pool.connect();
            return sessionWith(client, over(client));
        },
    };
}

type Over = { store?: ProvLogStore; signer?: ProvSigner; phiFilter?: PhiFilter; database?: Database; times?: Partial<ProvRecorderTimes> };
function recorderOf(over: Over = {}): ProvRecorder {
    const recorder = createProvRecorder({
        pool: over.database ?? pool,
        logger,
        log: { store: over.store ?? storeOf(log), signer: over.signer ?? signer, actors, phiFilter: over.phiFilter ?? keepAllTexts },
        times: { ...times, ...over.times },
    });
    open.push(recorder);
    return recorder;
}

/** Start a recorder and stop it, thus it sends each fact that waits. */
async function sendAll(over: Over = {}): Promise<void> {
    const recorder = recorderOf(over);
    recorder.start();
    await recorder.stop();
}

/** What the log holds for an analysis, in the order of its leaves. */
async function leavesOf(analysisId = A): Promise<string[]> {
    const opened = await Promise.all(log.read(analysisId).map(({ envelope }) => openStatement(new TextEncoder().encode(envelope), [key])));
    return opened.map((result) => {
        const { kind, predicate } = result._unsafeUnwrap();
        if (kind === "entry") return `${String(predicate.order)} ${predicate.eventId}${predicate.part === undefined ? "" : ` ${predicate.part}`}`;
        if (kind === "gap") return `${JSON.stringify(predicate.orders)} ${predicate.eventId} gap ${predicate.reason}`;
        if (kind === "snapshot") return `snapshot ${String(predicate.throughSeq)}`;
        throw new Error(`the log has a ${kind}`);
    });
}

const payloadOf = (envelope: string): string => Buffer.from(parseJsonAs(envelope, z.object({ payload: z.string() })).payload, "base64").toString();

const errorsOf = (): unknown[] => logger.records.filter(({ level }) => level === "error").map(({ fields }) => fields.eventId ?? fields.eventIds);
const waitingRows = async (): Promise<number> => {
    const { rows } = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_prov_events WHERE appended_at IS NULL");
    return rows[0]?.n ?? -1;
};

describe("a kept fact", () => {
    test("The process stops before the log has the fact: the next process sends it", async () => {
        const away = recorderOf({ store: storeOf(log, { append: () => errAsync(retry("away")) }) });
        away.start();
        (await away.record([started()]))._unsafeUnwrap();
        await away.stop();
        expect(await leavesOf()).toEqual([]);

        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
        expect(await waitingRows()).toBe(0);
    });

    test("The act rolls back: the log never gets the fact, and its number goes to the next one", async () => {
        const recorder = recorderOf();
        const rolledBack = await withTransaction(pool, "test", (client) =>
            recorder.recordIn(client, [started()]).andThen(() => errAsync("the act failed" as const)),
        );
        expect(rolledBack._unsafeUnwrapErr()).toBe("the act failed");
        (await withTransaction(pool, "test", (client) => recorder.recordIn(client, [ended])))._unsafeUnwrap();

        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(ended)}`]);
    });

    test("A restart reports the same facts: the first content stays", async () => {
        const recorder = recorderOf();
        (await recorder.record([started({ planSummary: "first" })]))._unsafeUnwrap();
        await sendAll();
        (await recorder.record([started({ planSummary: "second", atMs: atMs + 1 })]))._unsafeUnwrap();
        await sendAll();

        const debug = logger.records.filter(({ level }) => level === "debug").map(({ fields }) => fields);
        expect(debug).toEqual([{ facts: 1, added: 0, firstEventId: idOf(started()) }]);
        expect(await leavesOf()).toHaveLength(1);
        const [stored] = log.read(A);
        const { predicate } = (await openStatement(new TextEncoder().encode(stored?.envelope), [key]))._unsafeUnwrap();
        expect(JSON.stringify(predicate)).toContain("first");
        expect(JSON.stringify(predicate)).not.toContain("second");
    });

    test("a running recorder sends a new fact with no stop and with no wait for the next pass", async () => {
        const recorder = recorderOf({ times: { passMs: Infinity } });
        recorder.start();
        (await recorder.record([started()]))._unsafeUnwrap();
        while (log.size() === 0) await Bun.sleep(2);
        (await recorder.record([reads("s1")]))._unsafeUnwrap();
        while (log.size() === 1) await Bun.sleep(2);
        // A look at the table can come before the commit of an act. Thus the act comes again.
        while (log.size() === 2) (await withTransaction(pool, "test", (client) => recorder.recordIn(client, [ended])))._unsafeUnwrap();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `1 ${idOf(reads("s1"))}`, `2 ${idOf(ended)}`]);
    });

    test("a running recorder that looks at the table before the commit of a fact still sends it with no wait for the next pass", async () => {
        const slowCommit: Database = {
            query: (statement, values) => pool.query(statement, values),
            connect: async () => {
                const client = await pool.connect();
                return sessionWith(client, {
                    query: async (statement, values) => {
                        // Ten rounds of the loop.
                        if (statement === "COMMIT") await Bun.sleep(10 * times.tickMs);
                        return client.query(statement, values);
                    },
                });
            },
        };
        const recorder = recorderOf({ database: slowCommit, times: { passMs: Infinity } });
        recorder.start();
        (await recorder.record([started()]))._unsafeUnwrap();
        (await recorder.recordOnce([ended], reads("s1")))._unsafeUnwrap();
        while (log.size() < 3) await Bun.sleep(2);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `1 ${idOf(ended)}`, `2 ${idOf(reads("s1"))}`]);
    }, 5_000);
});

describe("the filter of the texts", () => {
    const keptRows = async (): Promise<unknown[]> => (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_prov_events ORDER BY seq")).rows;

    test("A host that keeps no text: no column of a row has one, and the log gets the version of the filter", async () => {
        const facts = factsWithTexts(A, "Maria");
        (await recorderOf({ phiFilter: keepNoText }).record(facts))._unsafeUnwrap();
        const rows = await keptRows();
        expect(rows).toHaveLength(facts.length);
        expect(JSON.stringify(rows)).not.toContain("Maria");
        expect(errorsOf()).toEqual([]);

        await sendAll();
        const envelopes = log.read(A).map(({ envelope }) => payloadOf(envelope));
        expect(envelopes.filter((payload) => payload.includes("Maria") || !payload.includes(keepNoText.version))).toEqual([]);
    });

    test("A new filter: the first content of a fact stays, and its second report is no error", async () => {
        const fact = started({ planSummary: "The genes of Maria" });
        (await recorderOf().record([fact]))._unsafeUnwrap();
        const first = await keptRows();
        (await recorderOf({ phiFilter: keepNoText }).record([fact]))._unsafeUnwrap();

        expect(await keptRows()).toEqual(first);
        expect(JSON.stringify(first)).toContain("Maria");
        expect(errorsOf()).toEqual([]);
    });

    test.each([undefined, "", "my host 2", "a".repeat(101)])("A build with no version: the recorder does not start with the version '%s'", (version) => {
        // @ts-expect-error -- a build that does not set its version gives `undefined`.
        expect(() => recorderOf({ phiFilter: { ...keepNoText, version } })).toThrow("the version of a filter does not have its form");
    });

    test("a host with a log and no filter does not compile", () => {
        // @ts-expect-error -- the host must say which texts its log keeps.
        const opts: ProvenanceLogOpts = { store: storeOf(log), signer, actors };
        expect(() => createProvRecorder({ pool, logger, log: opts })).toThrow(TypeError);
    });
});

describe("a long list of facts", () => {
    test("goes to the store in pages, and its order stays (scenarios: A step with many files, A fact above the size of a page)", async () => {
        const small = Array.from({ length: 1_201 }, (_, index) => reads(`s${String(index)}`));
        const facts = [...small.slice(0, 800), started({ planSummary: "x".repeat(9 * 1024 * 1024) }), ...small.slice(800)];
        (await recorderOf().record(facts))._unsafeUnwrap();

        const { rows } = await pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events ORDER BY seq");
        expect(rows.map(({ event_id }) => event_id)).toEqual(facts.map(idOf));
        // Each page has a savepoint of its own.
        const pages = await pool.query<{ n: number }>("SELECT count(*)::int AS n FROM cortex_prov_events GROUP BY xmin::text ORDER BY min(seq)");
        expect(pages.rows.map(({ n }) => n)).toEqual([500, 300, 1, 401]);
    });

    const listOf = (text: string): ProvFact[] => Array.from({ length: 1_201 }, (_, index) => reads(`s${String(index)}`, text));

    test("The harness stops between two pages: none of them is kept, and the next process keeps its own list (scenario: The harness stops between two pages)", async () => {
        const recorder = recorderOf({ database: failing(new Error("away"), Infinity, 1), times: { retryMs: [60_000, 60_000] } });
        const recorded = recorder.record(listOf("first"));
        while (logger.records.length === 0) await Bun.sleep(1);
        await recorder.stop();
        expect((await recorded).isErr()).toBe(true);
        expect(await waitingRows()).toBe(0);

        (await recorderOf().record(listOf("second")))._unsafeUnwrap();
        const { rows } = await pool.query<{ texts: string[] }>(
            `SELECT array_agg(DISTINCT substring(delta::text FROM 'first|second')) AS texts FROM cortex_prov_events`,
        );
        expect(rows).toEqual([{ texts: ["second"] }]);
        expect(await waitingRows()).toBe(1_201);
    });

    test("The database goes away between two pages and comes back: each fact is there one time, in its order", async () => {
        (await recorderOf({ database: failing(new Error("away"), 1, 1) }).record(listOf("x")))._unsafeUnwrap();
        const { rows } = await pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events ORDER BY seq");
        expect(rows.map(({ event_id }) => event_id)).toEqual(listOf("x").map(idOf));
    });

    test("the transaction has a limit for the silence of the harness and one for a wait for a name, and the session keeps none", async () => {
        const limitsOf = async (q: Querier): Promise<unknown[]> =>
            (await q.query("SELECT current_setting('idle_in_transaction_session_timeout') AS silence, current_setting('lock_timeout') AS wait")).rows;
        const limits: unknown[] = [];
        const watched: Database = {
            query: (statement, values) => pool.query(statement, values),
            connect: async () => {
                const client = await pool.connect();
                return sessionWith(client, {
                    query: async (statement, values) => {
                        const answer = await client.query(statement, values);
                        if (JSON.stringify(statement).includes("INSERT INTO cortex_prov_events")) limits.push(...(await limitsOf(client)));
                        return answer;
                    },
                });
            },
        };
        (await recorderOf({ database: watched }).record([ended]))._unsafeUnwrap();
        expect(limits).toEqual([{ silence: "30s", wait: "10s" }]);
        expect(await limitsOf(pool)).toEqual([{ silence: "0", wait: "0" }]);
    });
});

describe("the facts of a unit that can run again", () => {
    const keptIds = async (): Promise<string[]> => {
        const { rows } = await pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events ORDER BY seq");
        return rows.map(({ event_id }) => event_id);
    };

    test("the first execution keeps its list, and a later one with other facts keeps none (scenario: A crash after the registration)", async () => {
        (await recorderOf().recordOnce([started()], reads("s1")))._unsafeUnwrap();
        (await recorderOf().recordOnce([started({ runId: B }), ended], reads("s1", "cut")))._unsafeUnwrap();

        expect(await keptIds()).toEqual([started(), reads("s1")].map(idOf));
    });

    test("a fact that another unit kept before is no second execution", async () => {
        (await recorderOf().record([started()]))._unsafeUnwrap();
        (await recorderOf().recordOnce([started(), ended], reads("s1")))._unsafeUnwrap();

        expect(await keptIds()).toEqual([started(), ended, reads("s1")].map(idOf));
    });

    test.each([
        ["commits", [reads("s1", "cut")]],
        ["rolls back", [started(), reads("s1")]],
    ] as const)("the last fact is in an open transaction that %s (scenario: The end of the run and the facts of a step at one time)", async (end, facts) => {
        const cut = await pool.connect();
        await cut.query("BEGIN");
        (await recorderOf().recordIn(cut, [reads("s1", "cut")]))._unsafeUnwrap();
        const recorded = recorderOf().recordOnce([started()], reads("s1"));
        for (let waiting = 0; waiting === 0; await Bun.sleep(1))
            waiting = (await pool.query("SELECT FROM pg_stat_activity WHERE datname = current_database() AND wait_event = 'transactionid'")).rows.length;
        await cut.query(end === "commits" ? "COMMIT" : "ROLLBACK");
        cut.release();

        (await recorded)._unsafeUnwrap();
        expect(await keptIds()).toEqual(facts.map(idOf));
    });

    test.each([
        ["commits", [reads("s1", "cut")]],
        ["rolls back", [started(), reads("s1")]],
    ] as const)(
        "the last fact is in a transaction that stays open longer than the limit and then %s: a warning for each try, and one list (scenario: The end of the run and the facts of a step at one time)",
        async (end, facts) => {
            const waits = (): string[] => logger.records.filter(({ level }) => level === "warn").map(({ fields }) => JSON.stringify(fields));
            const holder = await pool.connect();
            await holder.query("BEGIN");
            (await recorderOf().recordIn(holder, [reads("s1", "cut")]))._unsafeUnwrap();
            const recorded = recorderOf({ times: { lockMs: 20 } }).recordOnce([started()], reads("s1"));
            // With no limit no warning comes, thus the deadline lets the test fail with its own message.
            for (const deadline = performance.now() + 5_000; waits().length < 2 && performance.now() < deadline;) await Bun.sleep(1);
            const seen = waits().slice(0, 2);
            await holder.query(end === "commits" ? "COMMIT" : "ROLLBACK");
            holder.release();

            (await recorded)._unsafeUnwrap();
            expect(seen).toHaveLength(2);
            for (const warning of seen) expect(warning).toContain("lock timeout");
            expect(await keptIds()).toEqual(facts.map(idOf));
            expect(errorsOf()).toEqual([]);
        },
    );

    test("the database goes away before the last fact and comes back: the list is there one time", async () => {
        (await recorderOf({ database: failing(new Error("away"), 1, 1) }).recordOnce([started()], reads("s1")))._unsafeUnwrap();

        expect(await keptIds()).toEqual([started(), reads("s1")].map(idOf));
    });

    test("two lists in other orders wait for each other: the server ends one, and the log has one of the lists (scenario: Two executions of one step at one time)", async () => {
        const pageOfSteps = (name: string): ProvFact[] => Array.from({ length: 500 }, (_, index) => reads(`${name}${String(index)}`));
        const [first, second] = [pageOfSteps("a"), pageOfSteps("b")];
        const lists = [
            [...first, ...second.slice(0, 1)],
            [...second, ...first.slice(0, 1)],
        ];
        const bothWrote = Promise.withResolvers<undefined>();
        let firstPages = 0;
        const executions = lists.map((list) => {
            let inserts = 0;
            const paused: Database = {
                query: (statement, values) => pool.query(statement, values),
                connect: async () => {
                    const client = await pool.connect();
                    return sessionWith(client, {
                        query: async (statement, values) => {
                            const answer = await client.query(statement, values);
                            if (JSON.stringify(statement).includes("INSERT INTO cortex_prov_events") && ++inserts === 1) {
                                if (++firstPages === lists.length) bothWrote.resolve(undefined);
                                await bothWrote.promise;
                            }
                            return answer;
                        },
                    });
                },
            };
            return recorderOf({ database: paused }).recordOnce(list, ended);
        });
        for (const execution of await Promise.all(executions)) execution._unsafeUnwrap();

        expect(lists.map((list) => [...list, ended].map(idOf))).toContainEqual(await keptIds());
        const warnings = logger.records.filter(({ level }) => level === "warn").map(({ fields }) => JSON.stringify(fields));
        expect(warnings).toHaveLength(1);
        expect(warnings[0]).toContain("deadlock detected");
    });

    test("the table refuses the content of the last fact: the list stays, and the last fact is a gap", async () => {
        await pool.query("ALTER TABLE cortex_prov_events ADD CONSTRAINT refuse CHECK (delta NOT LIKE '%poison%') NOT VALID");
        (await recorderOf().recordOnce([started()], reads("s1", "poison")))._unsafeUnwrap();
        await sendAll();

        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `[1] ${idOf(reads("s1"))} gap refused`]);
    });

    test("the table refuses each form of the last fact: no fact stands without it, and one error names it", async () => {
        await pool.query("ALTER TABLE cortex_prov_events ADD CONSTRAINT refuse CHECK (event_id NOT LIKE '%/reads') NOT VALID");
        (await recorderOf().recordOnce([started()], reads("s1")))._unsafeUnwrap();

        expect(await keptIds()).toEqual([]);
        expect(errorsOf()).toEqual([idOf(reads("s1"))]);
    });
});

describe("a defect of a fact", () => {
    test("One fact of a list has no correct content: a gap with its number", async () => {
        const facts = [started(), reads("s1", "\ud800"), reads("s2")] as const;
        (await recorderOf().record(facts))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(facts[0])}`, `[1] ${idOf(facts[1])} gap refused`, `2 ${idOf(facts[2])}`]);
    });

    test("a fact whose run has an id that is no UUID: a gap, and one error for the content that is lost", async () => {
        const badId = started({ runId: "r-1" });
        const cut: ProvFact = { type: "call_interrupted", analysisId: A, threadId: "t-1", turnId: "turn-1", runId: null, callId: "c-1" };
        (await recorderOf().record([badId, cut]))._unsafeUnwrap();
        expect(errorsOf()).toEqual([idOf(badId)]);
        await sendAll();
        expect(await leavesOf()).toEqual([`[0] ${idOf(badId)} gap bad-id`, `[0] ${idOf(cut)} gap interrupted`]);
    });

    test("the database refuses the content of one fact of a list: a gap, and the others stay", async () => {
        await pool.query("ALTER TABLE cortex_prov_events ADD CONSTRAINT refuse CHECK (delta NOT LIKE '%poison%') NOT VALID");
        const facts = [started(), reads("s1", "poison"), reads("s2")] as const;
        (await recorderOf().record(facts))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(facts[0])}`, `[1] ${idOf(facts[1])} gap refused`, `2 ${idOf(facts[2])}`]);
    });

    test("The store refuses each row: the act commits, with one error for each fact", async () => {
        await pool.query("ALTER TABLE cortex_prov_events ADD CONSTRAINT refuse CHECK (false) NOT VALID");
        await pool.query("CREATE TABLE act (done boolean)");
        const recorder = recorderOf();
        const act = await withTransaction(pool, "test", (client) =>
            recorder.recordIn(client, [started(), ended]).andThen(() => ResultAsync.fromSafePromise<unknown>(client.query("INSERT INTO act VALUES (true)"))),
        );
        expect(act.isOk()).toBe(true);
        expect((await pool.query("SELECT * FROM act")).rows).toEqual([{ done: true }]);
        expect(errorsOf()).toEqual([idOf(started()), idOf(ended)]);

        (await recorder.record([started()]))._unsafeUnwrap();
        expect(errorsOf()).toEqual([idOf(started()), idOf(ended), idOf(started())]);
    });

    // Postgres takes the last two as a UUID.
    test.each(["a-1", A.toUpperCase(), A.replaceAll("-", "")])("An analysis with an id that no log takes: %s", async (analysisId) => {
        (await recorderOf().record([started({ analysisId }), ended]))._unsafeUnwrap();
        expect(errorsOf()).toEqual([idOf(started())]);
        expect(await waitingRows()).toBe(1);
    });
});

/** A database whose first inserts fail, after the first `passed` ones. The session still answers. */
function failing(error: Error, count: number, passed = 0): Database {
    let inserts = 0;
    return databaseWith((statement) => {
        if (!statement.includes("INSERT INTO cortex_prov_events")) return;
        inserts += 1;
        if (inserts > passed && inserts <= passed + count) throw error;
    });
}
const sqlError = (code: string): Error => Object.assign(new Error(code), { code, severity: "ERROR" });

/**
 * A server with no English messages: the driver gives the severity in the language of the server. With `endCode`, the end of a session has this code
 * in place of its own.
 */
function translated(database: Pool, endCode?: string): Database {
    const translate = (error: unknown): never => {
        if (error instanceof DatabaseError) {
            const ends = error.severity === "FATAL";
            error.severity = ends ? "ВАЖНО" : "ОШИБКА";
            if (ends) error.code = endCode ?? error.code;
        }
        throw error;
    };
    const over = (q: Querier): Querier => ({
        query: async (statement, values) => {
            try {
                return await q.query(statement, values);
            } catch (error) {
                return translate(error);
            }
        },
    });
    return {
        ...over(database),
        connect: async () => {
            const client = await database.connect().catch(translate);
            return sessionWith(client, over(client));
        },
    };
}

async function storedRows(database: Pool): Promise<{ event_id: string; gap: string | null }[]> {
    const { rows } = await database.query<{ event_id: string; gap: string | null }>("SELECT event_id, gap FROM cortex_prov_events");
    return rows;
}

describe("a wait", () => {
    test.each([
        ["no connection", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
        ["a broken pipe, whose code looks like a SQLSTATE", Object.assign(new Error("pipe"), { code: "EPIPE" })],
        ["no error code", new Error("Connection terminated unexpectedly")],
        ["a lost connection", sqlError("08006")],
        ["too many connections", sqlError("53300")],
        ["a stop of the server", sqlError("57P01")],
        ["a fault of the disk", sqlError("58030")],
        ["a deadlock", sqlError("40P01")],
        ["a serialization failure", sqlError("40001")],
        ["a lock that did not come in time", sqlError("55P03")],
        ["a server that is read-only during a failover", sqlError("25006")],
        // A pooler can keep the session of its client when its own one to the server fails.
        ["a login of a pooler that the server refuses", sqlError("28P01")],
        ["a database that a pooler does not find", sqlError("3D000")],
        ["a session of a pooler that was idle for too long", sqlError("25P03")],
        ["a session of a pooler whose transaction was too long", sqlError("25P04")],
    ])("The database is away for a moment: %s", async (_name, error) => {
        (await recorderOf({ database: failing(error, 3) }).record([started()]))._unsafeUnwrap();
        expect(errorsOf()).toEqual([]);
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });

    test.each([
        ["a constraint", sqlError("23514")],
        ["a statement with no permission", sqlError("42501")],
        ["a value that the driver cannot send", new RangeError("Invalid string length")],
        ["a wrong type", new TypeError("wrong type")],
    ])("The server refuses a row, or the driver a value: no wait, and a gap: %s", async (_name, error) => {
        (await recorderOf({ database: failing(error, 2) }).record([started()]))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([`[0] ${idOf(started())} gap refused`]);
    });

    /** The identifiers for a statement: a database, its role `app`, the group `writer` that gives the role its rights, and another name for the group. */
    type Names = { readonly db: string; readonly app: string; readonly writer: string; readonly away: string };
    /** Run `work` with the sessions of a role on a database of its own. */
    async function withRole(options: (group: string) => string, work: (app: Pool, names: Names, admin: Pool) => Promise<void>): Promise<void> {
        const db = await newDatabase();
        const { host, port, database } = poolConnectionEnv(db.pool);
        const role = `prov_app_${crypto.randomUUID()}`;
        const group = `${role}_writer`;
        const names: Names = { db: `"${database}"`, app: `"${role}"`, writer: `"${group}"`, away: `"${group}_away"` };
        const app = new Pool({ host, port: Number(port), database, user: role, password: "secret", options: options(group) });
        try {
            await initCortexState(db.pool);
            await db.pool.query(`CREATE ROLE ${names.writer}; GRANT SELECT, INSERT ON cortex_prov_events TO ${names.writer};
                CREATE ROLE ${names.app} LOGIN PASSWORD 'secret' IN ROLE ${names.writer}`);
            await work(app, names, db.pool);
        } finally {
            await app.end();
            await db.drop();
            await pool.query(`DROP ROLE IF EXISTS ${names.app}, ${names.writer}, ${names.away}`);
        }
    }

    type Change = (names: Names) => string;
    test.each<[string, string, Change, Change]>([
        ["a role with no login", "28000", ({ app }) => `ALTER ROLE ${app} NOLOGIN`, ({ app }) => `ALTER ROLE ${app} LOGIN`],
        [
            "a role with no right to connect",
            "42501",
            ({ db }) => `REVOKE CONNECT ON DATABASE ${db} FROM PUBLIC`,
            ({ db }) => `GRANT CONNECT ON DATABASE ${db} TO PUBLIC`,
        ],
        [
            "a database that takes no connections",
            "55000",
            ({ db }) => `ALTER DATABASE ${db} ALLOW_CONNECTIONS false`,
            ({ db }) => `ALTER DATABASE ${db} ALLOW_CONNECTIONS true`,
        ],
        [
            "a setting with a role that is away",
            "22023",
            ({ writer, away }) => `ALTER ROLE ${writer} RENAME TO ${away}`,
            ({ writer, away }) => `ALTER ROLE ${away} RENAME TO ${writer}`,
        ],
    ])("The server refuses the login for a moment: %s", async (_name, code, refuse, permit) => {
        await withRole(
            (group) => `-c role=${group}`,
            async (app, names, admin) => {
                await pool.query(refuse(names));
                await expect(app.query("SELECT 1")).rejects.toMatchObject({ code });
                const recorded = recorderOf({ database: translated(app) }).record([started()]);
                while (logger.records.length === 0) await Bun.sleep(1);
                await pool.query(permit(names));
                (await recorded)._unsafeUnwrap();
                expect(errorsOf()).toEqual([]);
                expect(await storedRows(admin)).toEqual([{ event_id: idOf(started()), gap: null }]);
            },
        );
    });

    /** Run `work` while another transaction holds the fact, thus an insert of it waits, and the server ends its session at the limit of a transaction. */
    async function withHeldFact(limit: string, work: (app: Pool, letGo: () => Promise<unknown>, admin: Pool) => Promise<void>): Promise<void> {
        await withRole(
            () => `-c transaction_timeout=${limit}`,
            async (app, _names, admin) => {
                listenToSessions(app);
                const holder = await admin.connect();
                try {
                    await holder.query("BEGIN");
                    (await recorderOf().recordIn(holder, [started()]))._unsafeUnwrap();
                    await work(app, () => holder.query("ROLLBACK"), admin);
                } finally {
                    holder.release(true);
                }
            },
        );
    }

    test.each([
        ["its own code", undefined],
        ["a code that no list has", "XX000"],
    ])("The server ends the session of an insert: %s", async (_name, endCode) => {
        await withHeldFact("100ms", async (app, letGo, admin) => {
            const recorded = recorderOf({ database: translated(app, endCode) }).record([started()]);
            while (logger.records.length === 0) await Bun.sleep(1);
            await letGo();
            (await recorded)._unsafeUnwrap();
            // The diagnostics have the error of the server, and not the one of the driver about the end.
            expect(logger.records[0]?.fields.err).not.toContain("Connection terminated");
            expect(errorsOf()).toEqual([]);
            expect(await storedRows(admin)).toEqual([{ event_id: idOf(started()), gap: null }]);
        });
    });

    test("The server ends the session of an act during its insert: the act fails with the error of the server", async () => {
        // The limit starts at `BEGIN`, thus a slow machine needs the time to get to the insert.
        await withHeldFact("1s", async (app, letGo, admin) => {
            const act = await withTransaction(translated(app, "XX000"), "test", (client) => recorderOf().recordIn(client, [started()]));
            expect(act._unsafeUnwrapErr()).toMatchObject({ cause: { code: "XX000" } });
            await letGo();
            expect(await storedRows(admin)).toEqual([]);
            expect(errorsOf()).toEqual([]);
        });
    });

    test("the session of a kept fact and of a refused row goes back to the pool, and the one of a wait does not", async () => {
        const closed: boolean[] = [];
        // The pool emits `remove` only after the end of the connection, thus a test that counts it depends on the time.
        pool.on("release", (destroy) => closed.push(Boolean(destroy)));
        (await recorderOf().record([started()]))._unsafeUnwrap();
        expect(closed).toEqual([false]);
        (await recorderOf({ database: failing(new Error("Query read timeout"), 1) }).record([ended]))._unsafeUnwrap();
        expect(closed.splice(0)).toEqual([false, true, false]);
        (await recorderOf({ database: failing(sqlError("23514"), 1) }).record([reads("s1")]))._unsafeUnwrap();
        expect(closed).toEqual([false]);
        expect(await waitingRows()).toBe(3);
    });

    test("A stop of the harness ends the wait", async () => {
        const recorder = recorderOf({ database: failing(new Error("away"), Infinity), times: { retryMs: [60_000, 60_000] } });
        const recorded = recorder.record([started()]);
        while (logger.records.length === 0) await Bun.sleep(1);
        await recorder.stop();
        expect((await recorded)._unsafeUnwrapErr()).toMatchObject({ op: "provEvents.insert" });
        expect(await waitingRows()).toBe(0);
    });

    test("A stop ends the wait, and the last try keeps the fact", async () => {
        const recorder = recorderOf({ database: failing(new Error("away"), 1), times: { retryMs: [60_000, 60_000] } });
        const recorded = recorder.record([started()]);
        while (logger.records.length === 0) await Bun.sleep(1);
        await recorder.stop();
        (await recorded)._unsafeUnwrap();
        // The last pass of the stop can send the fact already.
        expect(await storedRows(pool)).toEqual([{ event_id: idOf(started()), gap: null }]);
    });

    test("A lock does not come in time in the transaction of an act: the act cannot commit, and the fact is not a gap", async () => {
        await pool.query("CREATE TABLE act (done boolean)");
        const recorder = recorderOf({ times: { lockMs: 50 } });
        const holder = await pool.connect();
        const act = await pool.connect();
        try {
            await holder.query("BEGIN");
            (await recorder.recordIn(holder, [started()]))._unsafeUnwrap();
            expect((await holder.query("SHOW idle_in_transaction_session_timeout")).rows).toEqual([{ idle_in_transaction_session_timeout: "30s" }]);
            await act.query("BEGIN; INSERT INTO act VALUES (true)");
            expect((await recorder.recordIn(act, [started()]))._unsafeUnwrapErr()).toMatchObject({ cause: { code: "55P03" } });
            await act.query("COMMIT");
            await holder.query("ROLLBACK");
        } finally {
            holder.release();
            act.release();
        }
        expect((await pool.query("SELECT * FROM act")).rows).toEqual([]);
        expect(await waitingRows()).toBe(0);
        expect(errorsOf()).toEqual([]);
    });

    test("Two acts keep the same facts in two orders: one act fails, and no fact is lost", async () => {
        const recorder = recorderOf();
        // Each act has its first fact before one of them asks for its second one.
        const both = Promise.withResolvers<undefined>();
        let kept = 0;
        const act = (order: readonly ProvFact[]): Promise<unknown> =>
            withTransaction(pool, "test", (client) =>
                recorder
                    .recordIn(client, order.slice(0, 1))
                    .andThen(() => {
                        if (++kept === 2) both.resolve(undefined);
                        return ResultAsync.fromSafePromise(both.promise);
                    })
                    .andThen(() => recorder.recordIn(client, order.slice(1))),
            ).match(
                () => "committed",
                ({ cause }) => cause,
            );
        const acts = await Promise.all([act([started(), ended]), act([ended, started()])]);
        expect(acts).toContain("committed");
        expect(acts).toContainEqual(expect.objectContaining({ code: "40P01" }));
        expect(await waitingRows()).toBe(2);
        expect(errorsOf()).toEqual([]);
    });

    test("A transaction loses its connection: the act fails", async () => {
        const own = new Pool(pool.options);
        listenToSessions(own);
        const recorder = recorderOf();
        const act = await withTransaction(own, "test", (client) =>
            ResultAsync.fromSafePromise(client.query("SELECT pg_terminate_backend(pg_backend_pid())").catch(() => undefined)).andThen(() =>
                recorder.recordIn(client, [started()]),
            ),
        );
        await own.end();
        expect(act.isErr()).toBe(true);
        expect(await waitingRows()).toBe(0);
    });
});

describe("the numbers", () => {
    test("Two processes number one scope: 1,000 facts have the numbers 0 to 999", async () => {
        const facts = Array.from({ length: 1000 }, (_, index) => reads(`s${String(index)}`));
        await Promise.all(Array.from({ length: 10 }, (_, page) => recorderOf().record(facts.slice(page * 100, (page + 1) * 100))));
        await Promise.all([sendAll({ times: { answerMs: 10_000, stopMs: 60_000 } }), sendAll({ times: { answerMs: 10_000, stopMs: 60_000 } })]);
        const numbers = (await leavesOf()).map((leaf) => Number(leaf.split(" ")[0]));
        expect(numbers.sort((a, b) => a - b)).toEqual(facts.map((_, index) => index));
        expect(await waitingRows()).toBe(0);
    }, 60_000);

    async function purge(): Promise<void> {
        (await createAnalysisPurge({ pool, workflows: NO_WORKFLOWS }).purgeAnalysis(A))._unsafeUnwrap();
    }

    test("A purge between two facts: the numbers go on, and an earlier fact adds nothing to the log", async () => {
        const sent = [started(), reads("s1"), reads("s2")] as const;
        (await recorderOf().record(sent))._unsafeUnwrap();
        await sendAll();
        (await recorderOf().record([ended]))._unsafeUnwrap();

        await purge();
        (await recorderOf().record([sent[0]]))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([...sent, ended].map((fact, index) => `${String(index)} ${idOf(fact)}`));
    });

    test("A refusal after the purge: the log gets a gap, and the row has no content", async () => {
        const contents = async (): Promise<unknown[]> =>
            (await pool.query<Record<string, unknown>>("SELECT gap, delta IS NOT NULL AS content FROM cortex_prov_events ORDER BY seq")).rows;
        (await recorderOf().record([started(), ended]))._unsafeUnwrap();
        await purge();
        expect(await contents()).toEqual([
            { gap: null, content: true },
            { gap: null, content: true },
        ]);

        let refusals = 0;
        const refusing = storeOf(log, {
            append: (analysisId, envelopes) =>
                refusals++ === 0 ? errAsync({ type: "refused", entry: 0, reason: "too-large" }) : storeOf(log).append(analysisId, envelopes),
        });
        await sendAll({ store: refusing });
        expect(await leavesOf()).toEqual([`[0] ${idOf(started())} gap too-large`, `1 ${idOf(ended)}`]);
        expect(await contents()).toEqual([
            { gap: "too-large", content: false },
            { gap: null, content: false },
        ]);
    });
});

describe("the log", () => {
    test("The answer of the log gets lost: the log has each entry one time", async () => {
        let lost = 0;
        const store = storeOf(log, {
            append: (analysisId, envelopes) =>
                storeOf(log)
                    .append(analysisId, envelopes)
                    .andThen(() => (lost++ === 0 ? errAsync(retry("lost")) : okAsync(undefined))),
        });
        (await recorderOf().record([started(), ended]))._unsafeUnwrap();
        await sendAll({ store });
        expect(lost).toBe(2);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `1 ${idOf(ended)}`]);
        expect(await waitingRows()).toBe(0);
    });

    test.each([
        ["gives no answer", () => new ResultAsync<void, ProvLogError>(new Promise(() => {}))],
        [
            "throws",
            (): never => {
                throw new Error("a defect of the host");
            },
        ],
    ])("The log of one analysis is away: it %s", async (_name, append) => {
        const store = storeOf(log, { append: (analysisId, envelopes) => (analysisId === B ? storeOf(log).append(analysisId, envelopes) : append()) });
        const recorder = recorderOf({ store, times: { passMs: Infinity } });
        // More analyses than the recorder sends at one time, and all of them before B.
        const others = [1, 2, 3, 4].map((index) => started({ analysisId: A.replace("0001", `001${String(index)}`) }));
        (await recorder.record([started(), ...others, started({ analysisId: B })]))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        (await recorder.record([reads("s1", "complete", B)]))._unsafeUnwrap();
        while (log.size() === 1) await Bun.sleep(2);
        await recorder.stop();
        expect(await leavesOf(A)).toEqual([]);
        expect(await leavesOf(B)).toEqual([`0 ${idOf(started())}`, `1 ${idOf(reads("s1"))}`]);
        expect(await waitingRows()).toBe(5);
    });

    const never = <T, E>(): ResultAsync<T, E> => new ResultAsync(new Promise(() => {}));
    let asked = 0;
    test.each<[string, () => Over]>([
        ["the origin", () => ({ store: storeOf(log, { originOf: () => (asked++ === 0 ? never() : okAsync(origin)) }) })],
        ["the signature", () => ({ signer: { ...signer, sign: (digest) => (asked++ === 0 ? never() : signer.sign(digest)) } })],
        ["the key", () => ({ signer: { ...signer, exportPublicKeyJwk: () => (asked++ === 0 ? never() : signer.exportPublicKeyJwk()) } })],
    ])("the host gives no answer one time for %s: the next pass sends the fact", async (_name, over) => {
        asked = 0;
        const recorder = recorderOf({ ...over(), times: { answerMs: 50, passMs: 20 } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });

    test("a pass that the database refuses does not delay the facts of this process", async () => {
        let refused = 0;
        const database = databaseWith((statement) => {
            if (statement.includes("SELECT DISTINCT analysis_id") && refused++ === 0) throw new Error("away");
        });
        const recorder = recorderOf({ database, times: { passMs: Infinity } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        expect(refused).toBe(1);
    });

    test.each<[string, () => ReturnType<ProvSigner["sign"]>]>([
        ["hangs", never],
        [
            "throws",
            () => {
                throw new Error("a defect of the host");
            },
        ],
        ["rejects", () => new ResultAsync(Promise.reject(new Error("a defect of the host")))],
    ])("The signer of the host %s: it gets no other request for the page, and the facts wait", async (_name, answer) => {
        let requests = 0;
        const sign: ProvSigner["sign"] = () => {
            requests++;
            return answer();
        };
        const steps = Array.from({ length: 64 }, (_, index) => `s${String(index)}`);
        const recorder = recorderOf({ signer: { ...signer, sign }, times: { answerMs: 50, passMs: Infinity } });
        (await recorder.record([A, B].flatMap((analysisId) => steps.map((step) => reads(step, "complete", analysisId)))))._unsafeUnwrap();
        recorder.start();
        while (logger.records.length === 0) await Bun.sleep(2);
        expect(requests).toBe(16);
        expect(await waitingRows()).toBe(128);
        expect((await storedRows(pool)).filter(({ gap }) => gap !== null)).toEqual([]);
    });

    test("the signer gets 8 requests at one time, for all analyses together", async () => {
        let now = 0;
        let most = 0;
        const counting: ProvSigner = {
            ...signer,
            sign: (digest) => {
                most = Math.max(most, ++now);
                return ResultAsync.fromSafePromise(Bun.sleep(5)).andThen(() => {
                    now--;
                    return signer.sign(digest);
                });
            },
        };
        const steps = Array.from({ length: 16 }, (_, index) => `s${String(index)}`);
        (await recorderOf().record([A, B].flatMap((analysisId) => steps.map((step) => reads(step, "complete", analysisId)))))._unsafeUnwrap();
        await sendAll({ signer: counting });
        expect(log.size()).toBe(32);
        expect(most).toBe(8);
    });

    test("an analysis whose log is away gets no request before the next pass, also when it gets new facts", async () => {
        let requests = 0;
        const store = storeOf(log, {
            append: (analysisId, envelopes) => {
                if (analysisId === B) return storeOf(log).append(analysisId, envelopes);
                requests++;
                return errAsync(retry("away"));
            },
        });
        const recorder = recorderOf({ store, times: { passMs: Infinity } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        for (const step of ["s1", "s2", "s3"]) {
            const size = log.size();
            (await recorder.record([reads(step), reads(step, "complete", B)]))._unsafeUnwrap();
            while (log.size() === size) await Bun.sleep(2);
        }
        expect(requests).toBe(1);
    });

    test("the next pass sends the facts of a log that was away", async () => {
        let requests = 0;
        const store = storeOf(log, {
            append: (analysisId, envelopes) => (requests++ === 0 ? errAsync(retry("away")) : storeOf(log).append(analysisId, envelopes)),
        });
        const recorder = recorderOf({ store, times: { passMs: 20 } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });

    test("A log that never answers, at a stop: the stop has a limit, and the facts wait", async () => {
        const store = storeOf(log, { append: () => new ResultAsync(new Promise(() => {})) });
        const recorder = recorderOf({ store, times: { answerMs: 60_000, stopMs: 50 } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        const before = performance.now();
        await recorder.stop();
        expect(performance.now() - before).toBeLessThan(2_000);
        expect(await waitingRows()).toBe(1);
    });

    test.each<[string, number, (ask: () => ResultAsync<undefined, never>) => Over]>([
        ["the log", 2, (ask) => ({ store: storeOf(log, { append: ask }) })],
        ["the signer", 8, (ask) => ({ signer: { ...signer, sign: (digest) => ask().andThen(() => signer.sign(digest)) } })],
    ])("after the limit of a stop, %s gets no request", async (_name, atOneTime, over) => {
        let requests = 0;
        const answer = Promise.withResolvers<undefined>();
        const ask = (): ResultAsync<undefined, never> => {
            requests++;
            return ResultAsync.fromSafePromise(answer.promise);
        };
        const asking = over(ask);
        const store = asking.store ?? storeOf(log);
        let origins = 0;
        const originOf: ProvLogStore["originOf"] = (analysisId) => {
            origins++;
            return store.originOf(analysisId);
        };
        const recorder = recorderOf({ ...asking, store: { ...store, originOf }, times: { answerMs: 60_000, stopMs: 50 } });
        // For each analysis more facts than one request to the log holds. The signatures of the second one wait behind the first one.
        const steps = Array.from({ length: 65 }, (_, index) => `s${String(index)}`);
        (await recorder.record([A, B].flatMap((analysisId) => steps.map((step) => reads(step, "complete", analysisId)))))._unsafeUnwrap();
        recorder.start();
        while (origins < 2 || requests < atOneTime) await Bun.sleep(2);
        await recorder.stop();
        answer.resolve(undefined);
        await Bun.sleep(200);
        expect(requests).toBe(atOneTime);
        expect(await waitingRows()).toBe(130);
    });

    test("after the limit of a stop, no other analysis and no other pass starts", async () => {
        let requests = 0;
        const store = storeOf(log, {
            append: () => {
                requests++;
                return never();
            },
        });
        const late: string[] = [];
        const database = databaseWith((statement) => {
            if (requests === 4) late.push(statement);
        });
        const recorder = recorderOf({ store, database, times: { answerMs: 60_000, stopMs: 50 } });
        // One analysis more than the recorder sends at one time.
        const facts = [1, 2, 3, 4, 5].map((index) => started({ analysisId: A.replace("0001", `001${String(index)}`) }));
        (await recorder.record(facts))._unsafeUnwrap();
        recorder.start();
        while (requests < 4) await Bun.sleep(2);
        await recorder.stop();
        await Bun.sleep(200);
        expect(late).toEqual([]);
        expect(await waitingRows()).toBe(5);
    });

    test("The log has another content for a fact: a gap, and the content stays in the store", async () => {
        const facts = [started(), reads("s1"), ended] as const;
        const other = entryOf(reads("s1", "another"), actors, keepAllTexts);
        if (other.kind !== "entry") throw new Error("the fact is a gap");
        const { eventId, scope, delta } = other;
        const envelope = (
            await signStatement(signer, { kind: "entry", predicate: { origin, analysisId: A, eventId, scope, order: 1, delta } })
        )._unsafeUnwrap();
        (await log.append(A, [envelope]))._unsafeUnwrap();

        (await recorderOf().record(facts))._unsafeUnwrap();
        await sendAll();
        expect((await leavesOf()).slice(1)).toEqual([`0 ${idOf(facts[0])}`, `[1] ${eventId} gap replay-differs`, `2 ${idOf(ended)}`]);
        const { rows } = await pool.query("SELECT event_id FROM cortex_prov_events WHERE delta IS NOT NULL");
        expect(rows).toEqual([{ event_id: eventId }]);
        expect(await waitingRows()).toBe(0);
    });

    test("a fact that another process sent before the refusal makes no gap", async () => {
        const refusal: ProvLogError = { type: "refused", entry: 0, reason: "replay-differs" };
        const store = storeOf(log, {
            append: (analysisId, envelopes) =>
                storeOf(log)
                    .append(analysisId, envelopes)
                    .andThen(() => ResultAsync.fromSafePromise(pool.query("UPDATE cortex_prov_events SET appended_at = now(), delta = NULL WHERE ord = 0")))
                    .andThen(() => errAsync(refusal)),
        });
        (await recorderOf().record([started()]))._unsafeUnwrap();
        await sendAll({ store });
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
        expect(errorsOf()).toEqual([]);
        expect(await waitingRows()).toBe(0);
    });

    test("a gap that the log has with another content ends the work on the fact", async () => {
        const cut: ProvFact = { type: "call_interrupted", analysisId: A, threadId: "t-1", turnId: "turn-1", runId: null, callId: "c-1" };
        const { eventId, scope } = entryOf(cut, actors, keepAllTexts);
        const gap = { origin, analysisId: A, eventId, reason: "interrupted", eventIds: [eventId], scope, orders: [7] };
        (await log.append(A, [(await signStatement(signer, { kind: "gap", predicate: gap }))._unsafeUnwrap()]))._unsafeUnwrap();
        (await recorderOf().record([cut]))._unsafeUnwrap();
        await sendAll();
        expect(log.size()).toBe(1);
        expect(await waitingRows()).toBe(0);
    });

    test("a gap that the log refuses waits, and the facts after it reach the log", async () => {
        const facts = [reads("s1", "\ud800"), ended] as const;
        const store = storeOf(log, {
            append: (analysisId, envelopes) => {
                const entry = envelopes.findIndex((envelope) => payloadOf(envelope).includes("prov/gap/v1"));
                return entry === -1 ? storeOf(log).append(analysisId, envelopes) : errAsync({ type: "refused", entry, reason: "bad-entry" });
            },
        });
        const recorder = recorderOf({ store, times: { passMs: Infinity } });
        (await recorder.record(facts))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        (await recorder.record([reads("s2")]))._unsafeUnwrap();
        while (log.size() === 1) await Bun.sleep(2);
        await recorder.stop();
        expect(await leavesOf()).toEqual([`1 ${idOf(ended)}`, `2 ${idOf(reads("s2"))}`]);
        expect(await waitingRows()).toBe(1);
    });

    test.each<[string, Over]>([
        [
            "a signer that fails",
            { signer: { sign: () => errAsync({ type: "crypto_failed", op: "sign", cause: "away" }), exportPublicKeyJwk: () => signer.exportPublicKeyJwk() } },
        ],
        ["a signer with no key", { signer: { sign: (digest) => signer.sign(digest), exportPublicKeyJwk: () => okAsync(null) } }],
        ["an origin that no log has", { store: { ...NO_SNAPSHOTS, originOf: () => okAsync("not an origin"), append: () => okAsync(undefined) } }],
        [
            "a refusal of an entry that is not in the request",
            { store: { ...NO_SNAPSHOTS, originOf: () => okAsync(origin), append: () => errAsync({ type: "refused", entry: 9, reason: "bad-entry" }) } },
        ],
    ])("a defect of the host makes no gap: %s", async (_name, over) => {
        (await recorderOf().record([started()]))._unsafeUnwrap();
        await sendAll(over);
        expect(logger.records.map(({ level }) => level)).toContain("warn");
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });
});

// Long names, thus the parts do not fit in one request.
const longOutput = (index: number) =>
    fileOf(
        { analysisId: A, path: `runs/${R}/s1/output/${"x".repeat(200)}/${String(index)}.csv` },
        { kind: "read", item: null, size: null, received: { version: "v" }, reader: "r" },
    );
const large: ProvFact = {
    type: "command_executed",
    analysisId: A,
    runId: R,
    stepId: "s1",
    callId: "c1",
    model: "m",
    command: "sh",
    exitCode: 0,
    outputs: Array.from({ length: 6_000 }, (_, index) => longOutput(index)),
    inputs: [],
};

describe("a large fact", () => {
    const entry = entryOf(large, actors, keepAllTexts);
    if (entry.kind !== "entry") throw new Error("the fact is a gap");
    const divided = divideDelta(entry.delta)._unsafeUnwrap();
    const count = divided.length;

    test("each part is an entry with the number of the fact", async () => {
        expect(count).toBeGreaterThan(2);
        (await recorderOf().record([started(), large, ended]))._unsafeUnwrap();
        await sendAll({ times: { answerMs: 10_000 } });
        const parts = divided.map(({ part }) => `1 ${entry.eventId} ${String(part)}`);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, ...parts, `2 ${idOf(ended)}`]);
    });

    test("the log goes away between two requests of one fact: the fact waits, and then each part is there one time", async () => {
        let requests = 0;
        const store = storeOf(log, {
            append: (analysisId, envelopes) => (requests++ === 0 ? storeOf(log).append(analysisId, envelopes) : errAsync(retry("away"))),
        });
        (await recorderOf().record([large]))._unsafeUnwrap();
        await sendAll({ store, times: { answerMs: 10_000 } });
        expect(log.size()).toBeGreaterThan(0);
        expect(log.size()).toBeLessThan(count);
        expect(await waitingRows()).toBe(1);

        await sendAll({ times: { answerMs: 10_000 } });
        expect(await leavesOf()).toEqual(divided.map(({ part }) => `0 ${entry.eventId} ${String(part)}`));
        expect(await waitingRows()).toBe(0);
    });

    test("The log refuses the last part of a large fact: a gap, and the next fact reaches the log", async () => {
        const last = `${String(count)}/${String(count)}`;
        const store = storeOf(log, {
            append: (analysisId, envelopes) => {
                const refused = envelopes.findIndex((envelope) => payloadOf(envelope).includes(`"part":"${last}"`));
                return refused === -1 ? storeOf(log).append(analysisId, envelopes) : errAsync({ type: "refused", entry: refused, reason: "bad-entry" });
            },
        });
        (await recorderOf().record([large, ended]))._unsafeUnwrap();
        await sendAll({ store, times: { answerMs: 10_000 } });
        const leaves = await leavesOf();
        expect(leaves.slice(-2)).toEqual([`[0] ${entry.eventId} gap bad-entry`, `1 ${idOf(ended)}`]);
        expect(leaves).not.toContain(`0 ${entry.eventId} ${last}`);
        expect(await waitingRows()).toBe(0);
    });

    test("one record that no entry can hold is a gap", async () => {
        const tooLarge = started({ planSummary: "x".repeat(9 * 1024 * 1024) });
        (await recorderOf().record([tooLarge, ended]))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([`[0] ${idOf(tooLarge)} gap too-large`, `1 ${idOf(ended)}`]);
    });
});

describe("a snapshot", () => {
    const MINUTE = 60_000;
    let later = 0;
    let clock: ReturnType<typeof spyOn<Performance, "now">>;
    beforeEach(() => {
        later = 0;
        const real = performance.now.bind(performance);
        clock = spyOn(performance, "now").mockImplementation(() => real() + later);
    });
    afterEach(() => {
        clock.mockRestore();
    });

    const { quietMs } = DEFAULT_PROV_RECORDER_TIMES;
    const snapshotTimes = { quietMs, passMs: Infinity };
    /** More than one round of the loop. */
    const someRounds = (): Promise<void> => Bun.sleep(100);

    /** The documents of a host, by their digests, and the order of the calls. */
    function hostOf(over: Partial<ProvLogStore> = {}): { store: ProvLogStore; documents: Map<string, string>; calls: string[] } {
        const documents = new Map<string, string>();
        const calls: string[] = [];
        const plain = storeOf(log, over);
        const store = storeOf(log, {
            ...over,
            append: (analysisId, envelopes) => {
                if (envelopes.some((envelope) => payloadOf(envelope).includes("prov/snapshot/v1"))) calls.push("append");
                return plain.append(analysisId, envelopes);
            },
            writeDocument:
                over.writeDocument ??
                ((_analysisId, sha256, document) => {
                    calls.push("document");
                    documents.set(sha256, document);
                    return okAsync(undefined);
                }),
        });
        return { store, documents, calls };
    }

    const isMark = (statement: string): boolean => statement.includes("SET appended_at");
    /** The marks whose answer no recorder has yet. The quiet time starts with that answer. */
    let openMarks = 0;

    function runningOf(over: Over = {}): ProvRecorder {
        const database = over.database ?? pool;
        const watched: Database = {
            query: async (statement, values) => {
                if (!isMark(typeof statement === "string" ? statement : statement.text)) return database.query(statement, values);
                openMarks++;
                try {
                    return await database.query(statement, values);
                } finally {
                    openMarks--;
                }
            },
            connect: () => database.connect(),
        };
        const recorder = recorderOf({ ...over, database: watched, times: { ...snapshotTimes, ...over.times } });
        recorder.start();
        return recorder;
    }

    /** Keep the facts, and wait until the log has them and the recorder knows it. */
    async function send(recorder: ProvRecorder, ...facts: ProvFact[]): Promise<void> {
        (await recorder.record(facts))._unsafeUnwrap();
        await until(async () => (await waitingRows()) === 0 && openMarks === 0);
        await Bun.sleep(0);
    }

    async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
        while (!(await condition())) await Bun.sleep(2);
    }
    const hasSnapshots =
        (count: number, analysisId = A) =>
        async (): Promise<boolean> =>
            (await leavesOf(analysisId)).filter((leaf) => leaf.startsWith("snapshot")).length === count;

    type Snapshot = Extract<ProvStatement, { kind: "snapshot" }>["predicate"];
    async function newestSnapshot(): Promise<Snapshot> {
        const opened = await Promise.all(log.read(A).map(({ envelope }) => openStatement(new TextEncoder().encode(envelope), [key])));
        const found = opened.map((result) => result._unsafeUnwrap()).flatMap((statement) => (statement.kind === "snapshot" ? [statement.predicate] : []));
        const newest = found.at(-1);
        if (newest === undefined) throw new Error("the log has no snapshot");
        return newest;
    }

    /** The document of the entries of the log through a leaf, from the kernel. */
    async function documentThrough(throughSeq: number): Promise<string> {
        const fold = createFoldV1();
        for (const { envelope } of log.read(A).slice(0, throughSeq + 1)) {
            const opened = (await openStatement(new TextEncoder().encode(envelope), [key]))._unsafeUnwrap();
            if (opened.kind === "entry") fold.add(opened.predicate);
        }
        return fold.result()._unsafeUnwrap().document;
    }

    test("5 minutes after the last fact, the host has the document of all entries, and then the log names it (scenario: A run ends)", async () => {
        const { store, documents, calls } = hostOf();
        const recorder = runningOf({ store });
        await send(recorder, started(), reads("s1"), ended);
        expect(calls).toEqual([]);
        later += quietMs;
        await until(hasSnapshots(1));

        expect(calls).toEqual(["document", "append"]);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `1 ${idOf(reads("s1"))}`, `2 ${idOf(ended)}`, "snapshot 2"]);
        const document = await documentThrough(2);
        const { sha256, ...rest } = await newestSnapshot();
        expect(documents).toEqual(new Map([[sha256, document]]));
        expect(sha256).toBe(new Bun.CryptoHasher("sha256").update(document).digest("hex"));
        expect(rest).toEqual({
            origin,
            analysisId: A,
            eventId: "snapshot:2",
            throughSeq: 2,
            throughLeafHash: log.read(A)[2]?.leafHash ?? "",
            fold: "inflexa.ai/prov/fold/v1",
            dialect: "0.15.0",
            transform: "none",
        });

        later += quietMs;
        await someRounds();
        expect(calls).toEqual(["document", "append"]);
        expect(logger.records.filter(({ level }) => level === "warn")).toEqual([]);
    });

    test("a new fact starts the quiet time again (scenario: A fact comes in the quiet time)", async () => {
        const { store, calls } = hostOf();
        const recorder = runningOf({ store });
        await send(recorder, started());
        later += 4 * MINUTE;
        await send(recorder, ended);
        later += 4 * MINUTE;
        await someRounds();
        expect(calls).toEqual([]);
        later += MINUTE;
        await until(hasSnapshots(1));
        expect((await leavesOf()).at(-1)).toBe("snapshot 1");
    });

    test("a fact that comes while the snapshot is made gets the next one", async () => {
        let isHeld = true;
        let count = 0;
        const { store } = hostOf({
            read: (analysisId, afterSeq) => {
                const page = pageOf(log, analysisId, afterSeq);
                count++;
                return ResultAsync.fromSafePromise(until(() => !isHeld).then(() => page));
            },
        });
        const recorder = runningOf({ store, times: { answerMs: 60_000 } });
        await send(recorder, started());
        later += quietMs;
        await until(() => count > 0);
        await send(recorder, ended);
        isHeld = false;
        await until(hasSnapshots(1));
        later += quietMs;
        await until(hasSnapshots(2));
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, `1 ${idOf(ended)}`, "snapshot 0", "snapshot 1"]);
    });

    test("a fact after a damaged snapshot gives a snapshot of all entries (scenario: A damaged snapshot)", async () => {
        const { store, documents } = hostOf();
        const recorder = runningOf({ store });
        await send(recorder, started(), reads("s1"));
        const damaged = { sha256: "0".repeat(64), throughSeq: 1, throughLeafHash: log.read(A)[1]?.leafHash ?? "" };
        const named = { ...damaged, fold: "inflexa.ai/prov/fold/v1", dialect: "0.15.0", transform: "none" } as const;
        const statement = { kind: "snapshot", predicate: { origin, analysisId: A, eventId: "snapshot:1", ...named } } as const;
        (await log.append(A, [(await signStatement(signer, statement))._unsafeUnwrap()]))._unsafeUnwrap();
        await send(recorder, ended);
        later += quietMs;
        await until(hasSnapshots(2));
        const { throughSeq, sha256 } = await newestSnapshot();
        expect(throughSeq).toBe(3);
        expect(documents.get(sha256)).toBe(await documentThrough(3));
    });

    test("a gap that the log always refuses does not hold back the snapshot (scenario: The log refuses a gap)", async () => {
        let refusals = 0;
        const { store } = hostOf({
            append: (analysisId, envelopes) => {
                const refused = envelopes.findIndex((envelope) => payloadOf(envelope).includes(idOf(ended)));
                if (refused === -1) return storeOf(log).append(analysisId, envelopes);
                refusals++;
                return errAsync({ type: "refused", entry: refused, reason: "bad-entry" });
            },
        });
        const recorder = runningOf({ store, times: { passMs: MINUTE } });
        await send(recorder, started());
        (await recorder.record([ended]))._unsafeUnwrap();
        // The first refusal is the one of the fact, and each pass sends its gap again.
        await until(() => refusals === 2);
        for (let pass = 1; pass <= quietMs / MINUTE; pass++) {
            later += MINUTE;
            await until(() => refusals === 2 + pass);
        }
        await until(hasSnapshots(1));
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, "snapshot 0"]);
    });

    test("the facts that the log took get a snapshot while the rest waits (scenario: The log takes a part of the facts)", async () => {
        let requests = 0;
        const { store } = hostOf({
            append: (analysisId, envelopes) =>
                envelopes.length === 1 || ++requests === 1 ? storeOf(log).append(analysisId, envelopes) : errAsync({ type: "retry", cause: new Error("away") }),
        });
        const recorder = runningOf({ store });
        (await recorder.record(Array.from({ length: 70 }, (_, index) => reads(`s${String(index)}`))))._unsafeUnwrap();
        await until(() => requests === 2);
        later += quietMs;
        await until(hasSnapshots(1));
        expect((await newestSnapshot()).throughSeq).toBe(63);
        expect(await waitingRows()).toBe(6);
    });

    test("a large fact that the log takes only in part does not hold back the snapshot (scenario: The log takes a part of a large fact)", async () => {
        let taken = 0;
        let unanswered = 0;
        const { store } = hostOf({
            append: (analysisId, envelopes) => {
                // The first request of a pass is full, and the next one holds the last part.
                if (envelopes.length > 1 || payloadOf(envelopes[0] ?? "").includes("prov/snapshot/v1")) {
                    taken++;
                    return storeOf(log).append(analysisId, envelopes);
                }
                unanswered++;
                return errAsync({ type: "retry", cause: new Error("away") });
            },
        });
        const recorder = runningOf({ store, times: { passMs: MINUTE, answerMs: 10_000 } });
        (await recorder.record([started(), large]))._unsafeUnwrap();
        await until(() => unanswered === 1);
        for (let pass = 1; pass <= quietMs / MINUTE; pass++) {
            later += MINUTE;
            await until(() => unanswered === 1 + pass);
        }
        await until(hasSnapshots(1));
        expect(taken).toBeGreaterThan(quietMs / MINUTE);
        expect(await waitingRows()).toBe(1);
        const { throughSeq, sha256 } = await newestSnapshot();
        expect(throughSeq).toBeGreaterThan(0);
        expect(sha256).toBe(new Bun.CryptoHasher("sha256").update(await documentThrough(throughSeq)).digest("hex"));
    });

    test("a mark that fails at each pass does not hold back the snapshot (rule N4)", async () => {
        let isAway = false;
        let refusedMarks = 0;
        const database = databaseWith((statement) => {
            if (!isAway || !isMark(statement)) return;
            refusedMarks++;
            throw new Error("away");
        });
        const recorder = runningOf({ store: hostOf().store, database, times: { passMs: MINUTE } });
        await send(recorder, started());
        isAway = true;
        (await recorder.record([ended]))._unsafeUnwrap();
        await until(() => refusedMarks === 1);
        for (let pass = 1; pass <= quietMs / MINUTE; pass++) {
            later += MINUTE;
            await until(() => refusedMarks === 1 + pass);
        }
        await until(hasSnapshots(1));
        expect((await newestSnapshot()).throughSeq).toBe(1);
    });

    test("a gap that the log has with another content does not start the quiet time again (rule N4)", async () => {
        const interrupted: ProvFact = { type: "call_interrupted", analysisId: A, threadId: "t1", turnId: "w1", runId: null, callId: "c1" };
        let refusals = 0;
        const { store, calls } = hostOf({
            append: (analysisId, envelopes) => {
                const refused = envelopes.findIndex((envelope) => payloadOf(envelope).includes(idOf(interrupted)));
                if (refused === -1) return storeOf(log).append(analysisId, envelopes);
                refusals++;
                return errAsync({ type: "refused", entry: refused, reason: "replay-differs" });
            },
        });
        const recorder = runningOf({ store });
        await send(recorder, started());
        later += quietMs - MINUTE;
        await send(recorder, interrupted);
        expect(refusals).toBe(1);
        expect(calls).toEqual([]);
        later += MINUTE;
        await until(hasSnapshots(1));
        expect(calls).toEqual(["document", "append"]);
    });

    test("two recorders after one last entry make one snapshot, which holds the entries of the two (scenario: Two processes make a snapshot of the same entries)", async () => {
        const { store } = hostOf();
        const [one, other] = [runningOf({ store }), runningOf({ store })];
        // The first round of a recorder sends the facts of each process. After it, a recorder sends its own ones only.
        await someRounds();
        await send(one, started());
        await send(other, ended);
        const written: string[] = [];
        const { writeDocument } = store;
        Object.assign(store, {
            writeDocument: (...args: Parameters<ProvLogStore["writeDocument"]>) => {
                written.push(args[1]);
                return writeDocument(...args);
            },
        });
        later += quietMs;
        await until(() => written.length === 2);
        await someRounds();
        expect(new Set(written).size).toBe(1);
        expect((await leavesOf()).slice(2)).toEqual(["snapshot 1"]);
        expect(logger.records.filter(({ level }) => level === "warn")).toEqual([]);
    });

    test("a snapshot of the same entries with another dialect stays (scenario: Two versions of the dialect)", async () => {
        const { store, calls } = hostOf();
        const recorder = runningOf({ store });
        await send(recorder, started());
        const throughLeafHash = log.read(A)[0]?.leafHash ?? "";
        const predicate = { origin, analysisId: A, eventId: "snapshot:0", sha256: "0".repeat(64), throughSeq: 0, throughLeafHash } as const;
        const older = { kind: "snapshot", predicate: { ...predicate, fold: "inflexa.ai/prov/fold/v1", dialect: "0.13.0", transform: "none" } } as const;
        (await log.append(A, [(await signStatement(signer, older))._unsafeUnwrap()]))._unsafeUnwrap();
        later += quietMs;
        const information = (): unknown[] => logger.records.filter(({ level }) => level === "info").map(({ msg, fields }) => ({ msg, ...fields }));
        await until(() => information().length > 0);
        const sha256 = new Bun.CryptoHasher("sha256").update(await documentThrough(0)).digest("hex");
        expect(information()).toEqual([{ msg: "[prov-recorder] the log has another snapshot of the same entries", analysisId: A, throughSeq: 0, sha256 }]);
        expect(calls).toEqual(["document", "append"]);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`, "snapshot 0"]);
        expect(logger.records.filter(({ level }) => level === "warn")).toEqual([]);
    });

    test("a read that hangs stops no fact, and no other snapshot starts (scenario: The host does not answer the read)", async () => {
        const read: string[] = [];
        const { store } = hostOf({
            read: (analysisId) => {
                read.push(analysisId);
                return new ResultAsync(new Promise(() => undefined));
            },
        });
        const recorder = runningOf({ store, times: { answerMs: 60_000, stopMs: 100 } });
        await send(recorder, started(), started({ analysisId: B }));
        later += quietMs;
        await until(() => read.length > 0);
        await send(recorder, started({ analysisId: B, runId: "22222222-0000-4000-8000-000000000002" }));
        expect(await leavesOf(B)).toHaveLength(2);
        later += quietMs;
        await someRounds();
        expect(read).toHaveLength(1);
    });

    test("a stop during the read: no other page, no document, and no snapshot (scenario: The harness stops during a snapshot)", async () => {
        const read: number[] = [];
        let stopped: Promise<void> | undefined;
        const { store, calls } = hostOf({
            read: (analysisId, afterSeq) => {
                read.push(afterSeq);
                stopped ??= recorder.stop();
                return okAsync(pageOf(log, analysisId, afterSeq, 1));
            },
        });
        const recorder = runningOf({ store });
        await send(recorder, started(), ended);
        later += quietMs;
        await until(() => stopped !== undefined);
        await stopped;
        await someRounds();
        expect(read).toEqual([-1]);
        expect(calls).toEqual([]);
        expect(logger.records.filter(({ level }) => level === "warn")).toEqual([]);
    });

    test("a stop starts no new snapshot, also for an analysis that is quiet at that moment", async () => {
        let isHeld = false;
        let isSending = false;
        const asked: string[] = [];
        const { store } = hostOf({
            originOf: (analysisId) => {
                asked.push(analysisId);
                return okAsync(origin);
            },
            append: (analysisId, envelopes) => {
                isSending = true;
                return ResultAsync.fromSafePromise(until(() => !isHeld)).andThen(() => storeOf(log).append(analysisId, envelopes));
            },
        });
        const recorder = runningOf({ store, times: { answerMs: 60_000 } });
        await send(recorder, started());
        isHeld = true;
        isSending = false;
        (await recorder.record([started({ analysisId: B })]))._unsafeUnwrap();
        await until(() => isSending);
        later += quietMs;
        const stopped = recorder.stop();
        isHeld = false;
        await stopped;
        expect(asked).toEqual([A, B]);
    });

    test("a stop during the read of the last page signs no snapshot", async () => {
        let stopped: Promise<void> | undefined;
        const { store, calls } = hostOf({
            read: (analysisId, afterSeq) => {
                stopped ??= recorder.stop();
                return okAsync(pageOf(log, analysisId, afterSeq));
            },
        });
        const recorder = runningOf({ store });
        await send(recorder, started());
        later += quietMs;
        await until(() => stopped !== undefined);
        await stopped;
        await someRounds();
        expect(calls).toEqual([]);
    });

    test("a stop during the write of the document: no signature and no record (scenario: The harness stops during a snapshot)", async () => {
        const held = Promise.withResolvers<undefined>();
        let isWriting = false;
        let signatures = 0;
        const { store, calls } = hostOf({
            writeDocument: () => {
                isWriting = true;
                return ResultAsync.fromSafePromise(held.promise);
            },
        });
        const own = {
            exportPublicKeyJwk: () => signer.exportPublicKeyJwk(),
            sign: (digest: string) => {
                signatures++;
                return signer.sign(digest);
            },
        };
        const recorder = runningOf({ store, signer: own, times: { answerMs: 60_000 } });
        await send(recorder, started());
        later += quietMs;
        await until(() => isWriting);
        await recorder.stop();
        held.resolve(undefined);
        await someRounds();
        expect(signatures).toBe(1);
        expect(calls).toEqual([]);
    });

    const away = (): never => {
        throw new Error("away");
    };
    const noAnswer = (): ResultAsync<never, ProvLogRetry> => errAsync({ type: "retry", cause: new Error("away") });
    const hangs = (): ResultAsync<never, never> => new ResultAsync(new Promise(() => undefined));
    test.each<[string, { store?: Partial<ProvLogStore>; signer?: Partial<ProvSigner> }]>([
        ["no origin", { store: { originOf: noAnswer } }],
        ["a read that fails", { store: { read: noAnswer } }],
        ["a read that throws", { store: { read: away } }],
        ["a read that hangs", { store: { read: hangs } }],
        ["an origin that hangs", { store: { originOf: hangs } }],
        ["a log with a hole", { store: { read: () => okAsync({ leaves: [], headSeq: 0 }) } }],
        ["a document that the host does not take", { store: { writeDocument: noAnswer } }],
        ["a write of the document that throws", { store: { writeDocument: away } }],
        ["a write of the document that hangs", { store: { writeDocument: hangs } }],
        ["a signer that throws", { signer: { sign: away } }],
        ["a signer that hangs", { signer: { sign: hangs } }],
        ["a log that refuses the record", { store: { append: () => errAsync({ type: "refused", entry: 0, reason: "bad-entry" }) } }],
        ["a log that gives no answer to the record", { store: { append: noAnswer } }],
        ["a log that hangs at the record", { store: { append: hangs } }],
        ["a log that says that it has no leaf", { store: { read: () => okAsync({ leaves: [], headSeq: -1 }) } }],
    ])("%s: one warning, no snapshot, and the next fact gives one (requirement: A quiet analysis gets a snapshot)", async (_name, defect) => {
        const { store } = hostOf();
        const healthy = { store: { ...store }, signer };
        const own = { sign: (digest: string) => signer.sign(digest), exportPublicKeyJwk: () => signer.exportPublicKeyJwk() };
        const recorder = runningOf({ store, signer: own });
        const warnings = (): string[] => logger.records.filter(({ level }) => level === "warn").map(({ msg }) => msg);
        await send(recorder, started());
        Object.assign(store, defect.store);
        Object.assign(own, defect.signer);
        later += quietMs;
        await until(() => warnings().length > 0);
        later += quietMs;
        await someRounds();
        expect(warnings()).toEqual(["[prov-recorder] an analysis has no new snapshot"]);
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);

        Object.assign(store, healthy.store);
        Object.assign(own, { sign: (digest: string) => healthy.signer.sign(digest) });
        await send(recorder, ended);
        later += quietMs;
        await until(hasSnapshots(1));
        expect((await leavesOf()).at(-1)).toBe("snapshot 1");
    });
});
