import {
    createKeypairSigner,
    divideDelta,
    openStatement,
    type ProvDigest,
    type ProvSigner,
    signStatement,
    trustedKey,
    type TrustedKey,
} from "@inflexa-ai/prov-kernel";
import { createMemoryLog, type MemoryLog } from "@inflexa-ai/prov-kernel/memory_log";
import { afterEach, beforeAll, beforeEach, describe, expect, setDefaultTimeout, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { Pool } from "pg";
import { z } from "zod";

import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, type CapturingLogger } from "../../__tests__/setup/logger.js";
import { newDatabase } from "../../__tests__/setup/own-database.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { WorkflowPurger } from "../../execution/workflow-purger.js";
import { withTransaction } from "../../lib/db-result.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import type { Querier } from "../../state/db.js";
import { initCortexState } from "../../state/init.js";
import { createAnalysisPurge } from "../../state/purge-analysis.js";
import { entryOf, type ProvActors, type ProvFact } from "../event-map.js";
import { fileOf } from "../file-name.js";
import { createProvRecorder, type ProvLogError, type ProvLogStore, type ProvRecorder, type ProvRecorderTimes } from "../recorder.js";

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
const times: ProvRecorderTimes = { tickMs: 5, passMs: 60_000, answerMs: 200, stopMs: 5_000, retryMs: [1, 4] };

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
const idOf = (fact: ProvFact): string => entryOf(fact, actors).eventId;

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
        ...over,
    };
}

type Over = { store?: ProvLogStore; signer?: ProvSigner; digest?: ProvDigest; querier?: Querier; times?: Partial<ProvRecorderTimes> };
function recorderOf(over: Over = {}): ProvRecorder {
    const recorder = createProvRecorder({
        pool: over.querier ?? pool,
        logger,
        log: { store: over.store ?? storeOf(log), signer: over.signer ?? signer, actors, digest: over.digest },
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

    test("the digest of the host names the records", async () => {
        (await recorderOf({ digest: () => "0123456789ab" }).record([started()]))._unsafeUnwrap();
        await sendAll();
        expect(payloadOf(log.read(A)[0]?.envelope ?? "{}")).toContain("0123456789ab");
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
        const cut: ProvFact = { type: "turn_interrupted", analysisId: A, threadId: "t-1", turnId: "turn-1", runId: null };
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

/** A database whose first inserts fail. */
function failing(error: Error, count: number): Querier {
    let left = count;
    return {
        query: (statement, values) => {
            const text = typeof statement === "string" ? statement : statement.text;
            if (text.includes("INSERT INTO cortex_prov_events") && left-- > 0) return Promise.reject(error);
            return pool.query(statement, values);
        },
    };
}
const sqlError = (code: string, severity = "ERROR"): Error => Object.assign(new Error(code), { code, severity });

describe("a wait", () => {
    test.each([
        ["no connection", Object.assign(new Error("refused"), { code: "ECONNREFUSED" })],
        ["a broken pipe, whose code looks like a SQLSTATE", Object.assign(new Error("pipe"), { code: "EPIPE" })],
        ["no error code", new Error("Connection terminated unexpectedly")],
        ["a lost connection", sqlError("08006")],
        ["too many connections", sqlError("53300")],
        ["a stop of the server", sqlError("57P01")],
        ["a fault of the disk", sqlError("58030")],
        ["a session that the server ended", sqlError("42501", "FATAL")],
        ["a refused password, on a server with no English messages", sqlError("28P01", "ВАЖНО")],
        ["a database that is away, on a server with no English messages", sqlError("3D000", "ВАЖНО")],
        ["a deadlock", sqlError("40P01")],
        ["a serialization failure", sqlError("40001")],
        ["a lock that did not come in time", sqlError("55P03")],
        ["a server that is read-only during a failover", sqlError("25006")],
    ])("The database is away for a moment: %s", async (_name, error) => {
        (await recorderOf({ querier: failing(error, 3) }).record([started()]))._unsafeUnwrap();
        expect(errorsOf()).toEqual([]);
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });

    test.each([
        ["a constraint", sqlError("23514")],
        ["a statement with no permission", sqlError("42501")],
        ["a value that the driver cannot send", new RangeError("Invalid string length")],
        ["a wrong type", new TypeError("wrong type")],
    ])("no wait, and a gap: %s", async (_name, error) => {
        (await recorderOf({ querier: failing(error, 2) }).record([started()]))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([`[0] ${idOf(started())} gap refused`]);
    });

    test.each([
        ["a role with no login", "ALTER ROLE app NOLOGIN", "ALTER ROLE app LOGIN"],
        ["a role with no right to connect", "REVOKE CONNECT ON DATABASE db FROM PUBLIC", "GRANT CONNECT ON DATABASE db TO PUBLIC"],
    ])("The server refuses the connection for a moment: %s", async (_name, refuse, permit) => {
        const db = await newDatabase();
        const { host, port, database } = poolConnectionEnv(db.pool);
        const role = `prov_app_${crypto.randomUUID()}`;
        const change = (statement: string) => db.pool.query(statement.replace("ROLE app", `ROLE "${role}"`).replace("DATABASE db", `DATABASE "${database}"`));
        const app = new Pool({ host, port: Number(port), database, user: role, password: "app" });
        try {
            await initCortexState(db.pool);
            await change("CREATE ROLE app LOGIN PASSWORD 'app'");
            await db.pool.query(`GRANT SELECT, INSERT ON cortex_prov_events TO "${role}"`);
            await change(refuse);
            const recorded = recorderOf({ querier: app }).record([started()]);
            while (logger.records.length === 0) await Bun.sleep(1);
            await change(permit);
            (await recorded)._unsafeUnwrap();
            expect(errorsOf()).toEqual([]);
            expect((await db.pool.query("SELECT event_id, gap FROM cortex_prov_events")).rows).toEqual([{ event_id: idOf(started()), gap: null }]);
        } finally {
            await app.end();
            await db.drop();
            await pool.query(`DROP ROLE IF EXISTS "${role}"`);
        }
    });

    test("A stop of the harness ends the wait", async () => {
        const recorder = recorderOf({ querier: failing(new Error("away"), Infinity), times: { retryMs: [60_000, 60_000] } });
        const recorded = recorder.record([started()]);
        while (logger.records.length === 0) await Bun.sleep(1);
        await recorder.stop();
        expect((await recorded)._unsafeUnwrapErr()).toMatchObject({ op: "provEvents.insert" });
        expect(await waitingRows()).toBe(0);
    });

    test("A lock does not come in time in the transaction of an act: the act cannot commit, and the fact is not a gap", async () => {
        await pool.query("CREATE TABLE act (done boolean)");
        const recorder = recorderOf();
        const holder = await pool.connect();
        const act = await pool.connect();
        try {
            await holder.query("BEGIN");
            (await recorder.recordIn(holder, [started()]))._unsafeUnwrap();
            await act.query("BEGIN; SET LOCAL lock_timeout = '50ms'; INSERT INTO act VALUES (true)");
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
        // The driver throws the error of a lost client that has no listener.
        own.on("connect", (client) => client.on("error", () => undefined));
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

    test("A purge between two facts: the numbers go on, and an earlier fact adds nothing to the log", async () => {
        const sent = [started(), reads("s1"), reads("s2")] as const;
        (await recorderOf().record(sent))._unsafeUnwrap();
        await sendAll();
        (await recorderOf().record([ended]))._unsafeUnwrap();

        const noWorkflows: WorkflowPurger = { cancel: () => okAsync(undefined), deleteWorkflows: () => okAsync(0), findByIdPrefix: () => okAsync([]) };
        (await createAnalysisPurge({ pool, workflows: noWorkflows }).purgeAnalysis(A))._unsafeUnwrap();
        (await recorderOf().record([sent[0]]))._unsafeUnwrap();
        await sendAll();
        expect(await leavesOf()).toEqual([...sent, ended].map((fact, index) => `${String(index)} ${idOf(fact)}`));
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
        const querier: Querier = {
            query: (statement, values) => {
                const text = typeof statement === "string" ? statement : statement.text;
                return text.includes("SELECT DISTINCT analysis_id") && refused++ === 0 ? Promise.reject(new Error("away")) : pool.query(statement, values);
            },
        };
        const recorder = recorderOf({ querier, times: { passMs: Infinity } });
        (await recorder.record([started()]))._unsafeUnwrap();
        recorder.start();
        while (log.size() === 0) await Bun.sleep(2);
        expect(refused).toBe(1);
    });

    test("a signer that hangs gets no other request for the page: each analysis of a group costs one limit", async () => {
        let requests = 0;
        const sign = (): ReturnType<ProvSigner["sign"]> => {
            requests++;
            return never();
        };
        const steps = Array.from({ length: 64 }, (_, index) => `s${String(index)}`);
        const recorder = recorderOf({ signer: { ...signer, sign }, times: { answerMs: 50, passMs: Infinity } });
        (await recorder.record([A, B].flatMap((analysisId) => steps.map((step) => reads(step, "complete", analysisId)))))._unsafeUnwrap();
        recorder.start();
        while (logger.records.length === 0) await Bun.sleep(2);
        expect(requests).toBe(16);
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
        const querier: Querier = {
            query: (statement, values) => {
                if (requests === 4) late.push(typeof statement === "string" ? statement : statement.text);
                return pool.query(statement, values);
            },
        };
        const recorder = recorderOf({ store, querier, times: { answerMs: 60_000, stopMs: 50 } });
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
        const other = entryOf(reads("s1", "another"), actors);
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
        const cut: ProvFact = { type: "turn_interrupted", analysisId: A, threadId: "t-1", turnId: "turn-1", runId: null };
        const { eventId, scope } = entryOf(cut, actors);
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
        ["an origin that no log has", { store: { originOf: () => okAsync("not an origin"), append: () => okAsync(undefined) } }],
        [
            "a refusal of an entry that is not in the request",
            { store: { originOf: () => okAsync(origin), append: () => errAsync({ type: "refused", entry: 9, reason: "bad-entry" }) } },
        ],
    ])("a defect of the host makes no gap: %s", async (_name, over) => {
        (await recorderOf().record([started()]))._unsafeUnwrap();
        await sendAll(over);
        expect(logger.records.map(({ level }) => level)).toContain("warn");
        await sendAll();
        expect(await leavesOf()).toEqual([`0 ${idOf(started())}`]);
    });
});

describe("a large fact", () => {
    // Long names, thus the parts do not fit in one request.
    const output = (index: number) =>
        fileOf(
            { analysisId: A, path: `runs/${R}/s1/output/${"x".repeat(200)}/${String(index)}.csv` },
            { kind: "read", item: "none", size: null, received: { version: "v" }, reader: "r" },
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
        outputs: Array.from({ length: 6_000 }, (_, index) => output(index)),
        inputs: [],
    };
    const entry = entryOf(large, actors);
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
