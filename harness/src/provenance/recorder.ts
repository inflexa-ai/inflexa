/**
 * Keeps each fact of the provenance in `cortex_prov_events`, and sends the kept facts to the log of the host. The row of a
 * fact is its only state: a restart reads the rows and goes on. A quiet analysis also gets a snapshot of its log, which is a copy:
 * a lost one costs nothing.
 */

import { setTimeout as timerSleep } from "node:timers/promises";

import { divideDelta, type ProvDigest, type ProvSigner, type ProvStatement, signStatement } from "@inflexa-ai/prov-kernel";
import { err, errAsync, ok, okAsync, Result, ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import { allWithConcurrency } from "../lib/async-utils.js";
import { type Connectable, type DbError, tryMutation, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { parseJsonAs } from "../lib/parse-json.js";
import { errorNameOf } from "../lib/thrown.js";
import { isUuid } from "../lib/uuid.js";
import type { Querier } from "../state/db.js";
import {
    insertProvEvents,
    markProvEventsAppended,
    numberProvEvents,
    type ProvEventRow,
    queryAnalysesWithWaitingProvEvents,
    readWaitingProvEvents,
    turnProvEventIntoGap,
    type WaitingProvEvent,
} from "../state/prov-events.js";
import { entryOf, type ProvActors, type ProvFact } from "./event-map.js";
import { foldLog, PROV_DIALECT, type ProvLogPage } from "./snapshot.js";

/** No answer, or an answer that a later try can pass. The facts wait. */
export type ProvLogRetry = { readonly type: "retry"; readonly cause: unknown };

export type ProvLogError =
    | ProvLogRetry
    /**
     * A defect of the one entry at the index `entry` of the request. The entry becomes a gap for ever. Thus a key that the log
     * does not know, a wrong origin, and each other defect of the host is a `retry`.
     */
    | { readonly type: "refused"; readonly entry: number; readonly reason: "bad-entry" | "too-large" | "replay-differs" };

/**
 * The provenance log of a host. It answers for a purged analysis too: a fact that waits at the purge keeps its content until the
 * log has the fact or refuses it.
 */
export type ProvLogStore = {
    /** The origin of the log that holds an analysis. */
    readonly originOf: (analysisId: string) => ResultAsync<string, ProvLogRetry>;
    /**
     * Append at most 64 signed entries of one analysis, with 4 MiB of JSON text at most, in this order: each one, or none. An
     * entry that the log has already is no error.
     */
    readonly append: (analysisId: string, envelopes: readonly string[]) => ResultAsync<void, ProvLogError>;
    /**
     * One page of the leaves of an analysis after the leaf `afterSeq`, in their order and of each kind. -1 gives the first page. The
     * host bounds a page, for example with 4 MiB of envelopes, and gives one leaf at least when one exists. For an analysis that
     * it erased, the host gives a `retry`.
     */
    readonly read: (analysisId: string, afterSeq: number) => ResultAsync<ProvLogPage, ProvLogRetry>;
    /**
     * Keep the document of a snapshot under the SHA-256 of its UTF-8 bytes, before the log gets the entry that names it. The same
     * document again is no error. The host must refuse a document with another digest. It must also refuse the document of an
     * analysis that it erased, else the content comes back.
     */
    readonly writeDocument: (analysisId: string, sha256: string, document: string) => ResultAsync<void, ProvLogRetry>;
};

export type ProvenanceLogOpts = {
    readonly store: ProvLogStore;
    readonly signer: ProvSigner;
    readonly actors: ProvActors;
    /** The digest that names the records, for a host whose analyses have a document already. Absent: the one of the kernel. */
    readonly digest?: ProvDigest;
};

export type ProvRecorder = {
    /**
     * Keep the facts of a unit of work, in this order. The unit must wait for it before it counts as done. An `err` says that
     * the harness stopped first, thus the unit is not done.
     */
    readonly record: (facts: readonly ProvFact[]) => ResultAsync<void, DbError>;
    /**
     * Keep the facts in the transaction of their act. An `err` says that they are not kept, thus the act must roll back. Give
     * the facts that another writer can also have in the order of their ids, else two transactions can wait for each other.
     */
    readonly recordIn: (client: TransactionQuerier, facts: readonly ProvFact[]) => ResultAsync<void, DbError>;
    readonly start: () => void;
    /** Send the rest for a short time, then end. What is left waits for the next start. */
    readonly stop: () => Promise<void>;
};

export type ProvRecorderTimes = {
    /** How often the loop looks for the facts of this process. */
    readonly tickMs: number;
    /** How often the loop looks for each fact that waits. */
    readonly passMs: number;
    readonly answerMs: number;
    readonly stopMs: number;
    /** The first wait for a database that is away, and the longest one. */
    readonly retryMs: readonly [first: number, longest: number];
    /** How long no row of an analysis ends before the recorder makes a snapshot. */
    readonly quietMs: number;
};

export const DEFAULT_PROV_RECORDER_TIMES: ProvRecorderTimes = {
    tickMs: 1_000,
    passMs: 60_000,
    answerMs: 30_000,
    stopMs: 5_000,
    retryMs: [250, 5_000],
    quietMs: 5 * 60_000,
};

const MIB = 1024 * 1024;
type PageLimit = { readonly rows: number; readonly bytes: number };
const INSERT_PAGE: PageLimit = { rows: 500, bytes: 8 * MIB };
const READ_PAGE: PageLimit = { rows: 64, bytes: 4 * MIB };
/** The limits of the log, less the text around the entries. */
const REQUEST: PageLimit = { rows: 64, bytes: 4 * MIB - 1024 };
const ANALYSES_AT_ONCE = 4;
/** For all analyses together, because a signer can be a service. */
const SIGNATURES_AT_ONCE = 8;

/** The first items that obey the limit, and one item at least. */
function firstPage<T>(items: readonly T[], sizeOf: (item: T) => number, limit: PageLimit): T[] {
    let bytes = 0;
    const end = items.findIndex((item, index) => {
        bytes += sizeOf(item);
        return index === limit.rows || (index > 0 && bytes > limit.bytes);
    });
    return items.slice(0, end === -1 ? items.length : end);
}

/** The value of `work`, or `undefined` after `ms` or at the abort of `end`. The work then goes on, and nobody reads its value. */
async function within<T>(ms: number, work: PromiseLike<T>, end: AbortSignal): Promise<T | undefined> {
    const limit = new AbortController();
    const wait = timerSleep(ms, undefined, { signal: AbortSignal.any([limit.signal, end]) }).catch(() => undefined);
    try {
        return await Promise.race([work, wait]);
    } finally {
        limit.abort();
    }
}

/** The code of an error of the server. An error of the network has a `code` too, but no `severity`. */
const ServerErrorSchema = z.object({ code: z.string(), severity: z.string() }).transform(({ code }) => code);
/**
 * Serialization, deadlock, a lock that did not come in time, a server that is a read-only copy for now, and a transaction that was
 * idle or open for too long.
 */
const RETRY_CODES: ReadonlySet<string> = new Set(["40001", "40P01", "55P03", "25006", "25P03", "25P04"]);
/**
 * Connection, login, a database that does not exist, resources, operator intervention, a fault of the system under the server. A
 * pooler can give the error of its own login or session, and then answer the next statement with another session.
 */
const RETRY_CLASSES: ReadonlySet<string> = new Set(["08", "28", "3D", "53", "57", "58"]);

/** Whether the same statement can pass later. An error with no answer of the server is a lost connection, except for a value that the driver cannot send. */
function isTransient({ cause }: DbError): boolean {
    const code = ServerErrorSchema.safeParse(cause).data;
    if (code !== undefined) return RETRY_CODES.has(code) || RETRY_CLASSES.has(code.slice(0, 2));
    return !["TypeError", "RangeError"].includes(errorNameOf(cause) ?? "");
}

/**
 * The refusal of the rows, or an `err` when a later try can pass. A server that ends a session gives an error that looks like a
 * refusal, and only its severity says so, in the language of the server. Thus the session must answer the statement `after`.
 */
function refusalOf(session: TransactionQuerier, error: DbError, after: string): ResultAsync<DbError, DbError> {
    if (isTransient(error)) return errAsync(error);
    return tryMutation("provRecorder.afterRefusal", () => session.query(after))
        .map(() => error)
        .mapErr(() => error);
}

/** Try to insert rows. `ok` holds the reason why the table refused them, and `err` says that the rows are not kept and no later try can run. */
type Insert = (rows: readonly ProvEventRow[]) => ResultAsync<DbError | undefined, DbError>;

const DeltaSchema = z.looseObject({});

type Part = { readonly row: WaitingProvEvent; readonly envelope: string };

/** The rows that are signed together. One failed signature fails the page, thus the signer gets no other request for it. */
type Page = { readonly origin: string; failure: { readonly error: unknown } | null };

export function createProvRecorder(deps: {
    /** The caller gives this pool to `listenToSessions` first, else a session that the server ends during an insert stops the process. */
    readonly pool: Querier & Connectable;
    readonly logger: Logger;
    readonly log: ProvenanceLogOpts;
    readonly times?: ProvRecorderTimes;
}): ProvRecorder {
    const { pool, times = DEFAULT_PROV_RECORDER_TIMES } = deps;
    const { store, signer, actors, digest } = deps.log;
    const logger = deps.logger.named("prov-recorder");
    const stopping = new AbortController();
    /** Aborted at the limit of the stop, because the pool closes after it. */
    const ended = new AbortController();
    const signatures = new PQueue({ concurrency: SIGNATURES_AT_ONCE });
    let running = Promise.resolve();
    /** The analyses that got a fact in this process, and the ones whose last try failed. A lost set costs one pass. */
    const fresh = new Set<string>();
    const resting = new Set<string>();
    /** When the last row of an analysis ended in this process, for each analysis with no snapshot since then. */
    const sentAt = new Map<string, number>();
    let isMakingSnapshot = false;

    function rowsOf(facts: readonly ProvFact[]): ProvEventRow[] {
        return facts.flatMap((fact): ProvEventRow[] => {
            const entry = entryOf(fact, actors, digest);
            const { analysisId, eventId, scope } = entry;
            if (!isUuid(analysisId) || analysisId !== analysisId.toLowerCase()) {
                logger.error("a fact is lost, because no log takes the id of its analysis", { analysisId, eventId });
                return [];
            }
            if (entry.kind === "entry") return [{ analysisId, eventId, scope, delta: JSON.stringify(entry.delta), gap: null }];
            // An interrupted call has no content that is lost here.
            if (entry.reason !== "interrupted") {
                const why = entry.reason === "refused" ? logger.errorFields(entry.cause) : {};
                logger.error("a fact has no correct content, thus it is a gap", { analysisId, eventId, reason: entry.reason, ...why });
            }
            return [{ analysisId, eventId, scope, delta: null, gap: entry.reason }];
        });
    }

    /** The first content of an `eventId` stays, thus a second one shows only here. A restart that reports its facts again is no error. */
    function insertInto(q: Querier, rows: readonly ProvEventRow[]): ResultAsync<undefined, DbError> {
        return insertProvEvents(q, rows).map((added) => {
            if (added < rows.length) logger.debug("the table has some of the facts already", { facts: rows.length, added, firstEventId: rows[0]?.eventId });
            return undefined;
        });
    }

    function insertIn(client: TransactionQuerier): Insert {
        const run = (text: string): ResultAsync<undefined, DbError> => tryMutation("provRecorder.savepoint", () => client.query(text)).map(() => undefined);
        return (rows) =>
            run("SAVEPOINT prov_events").andThen(() =>
                insertInto(client, rows)
                    .andThen(() => run("RELEASE SAVEPOINT prov_events"))
                    // After an `err` the transaction stays aborted, thus the act cannot commit without a fact that a later try can keep.
                    .orElse((error) => refusalOf(client, error, "ROLLBACK TO SAVEPOINT prov_events; RELEASE SAVEPOINT prov_events")),
            );
    }

    /** One try on a session of its own. An error of the login says nothing about the rows, thus it is an `err`. */
    async function insertOnce(rows: readonly ProvEventRow[]): Promise<Result<DbError | undefined, DbError>> {
        const session = await tryMutation("provRecorder.connect", () => pool.connect());
        if (session.isErr()) return err(session.error);
        let destroy = true;
        try {
            const inserted = await insertInto(session.value, rows).orElse((error) => refusalOf(session.value, error, "SELECT 1"));
            destroy = inserted.isErr();
            return inserted;
        } finally {
            session.value.release(destroy);
        }
    }

    const insertOrWait: Insert = (rows) =>
        new ResultAsync(
            (async () => {
                for (let wait = times.retryMs[0]; ; wait = Math.min(wait * 2, times.retryMs[1])) {
                    const inserted = await insertOnce(rows);
                    if (inserted.isOk()) return inserted;
                    if (stopping.signal.aborted) return err(inserted.error);
                    logger.warn("the database does not keep the facts yet, thus the work waits", {
                        facts: rows.length,
                        ...logger.errorFields(inserted.error.cause),
                    });
                    await timerSleep(wait, undefined, { signal: stopping.signal }).catch(() => undefined);
                }
            })(),
        );

    /** Keep the rows, and let a refused row cost only itself: a list goes row by row, and a row alone goes again as a gap. */
    async function keep(insert: Insert, rows: readonly ProvEventRow[]): Promise<Result<void, DbError>> {
        for (let left = rows; left.length > 0;) {
            const page = firstPage(left, ({ delta }) => Buffer.byteLength(delta ?? ""), INSERT_PAGE);
            left = left.slice(page.length);
            const inserted = await insert(page);
            if (inserted.isErr()) return err(inserted.error);
            if (inserted.value === undefined) continue;
            for (const row of page) {
                const kept = await keepAlone(insert, row, inserted.value);
                if (kept.isErr()) return kept;
            }
        }
        return ok(undefined);
    }

    async function keepAlone(insert: Insert, row: ProvEventRow, refusal: DbError): Promise<Result<void, DbError>> {
        const { analysisId, eventId } = row;
        const tries = row.gap === null ? [row, { ...row, delta: null, gap: "refused" }] : [row];
        let last = refusal;
        for (const tried of tries) {
            const inserted = await insert([tried]);
            if (inserted.isErr()) return err(inserted.error);
            if (inserted.value === undefined) {
                if (tried !== row)
                    logger.error("the database refused the content of a fact, thus it is a gap", { analysisId, eventId, ...logger.errorFields(last.cause) });
                return ok(undefined);
            }
            last = inserted.value;
        }
        logger.error("a fact is lost, because the database refused its row", { analysisId, eventId, ...logger.errorFields(last.cause) });
        return ok(undefined);
    }

    function keepFacts(insert: Insert, facts: readonly ProvFact[]): ResultAsync<void, DbError> {
        const rows = rowsOf(facts);
        return new ResultAsync(keep(insert, rows)).map(() => {
            for (const { analysisId } of rows) fresh.add(analysisId);
        });
    }

    /** The answer of the host. No answer in time is a `retry`, and after the end nobody asks the host. */
    async function answerOf<T, E>(ask: () => PromiseLike<Result<T, E>>): Promise<Result<T, E | ProvLogRetry>> {
        const answer = ended.signal.aborted ? undefined : await within(times.answerMs, ask(), ended.signal);
        const cause = new Error(ended.signal.aborted ? "the recorder ended" : `no answer in ${String(times.answerMs)} ms`);
        return answer ?? err({ type: "retry", cause });
    }

    function gapOf(origin: string, { analysisId, eventId, scope, ord }: WaitingProvEvent, reason: string): ProvStatement {
        return { kind: "gap", predicate: { origin, analysisId, eventId, reason, eventIds: [eventId], scope, orders: [ord] } };
    }

    /** Give a row a gap in the place of its content, which stays in the table until a purge. The result is `undefined` when another process sent the row. */
    function asGap(row: WaitingProvEvent, reason: string, why: string): ResultAsync<WaitingProvEvent | undefined, unknown> {
        const { analysisId, eventId } = row;
        return turnProvEventIntoGap(pool, analysisId, eventId, reason).map((gap) => {
            if (gap === undefined) return undefined;
            logger.error(why, { analysisId, eventId, reason });
            return { ...row, gap };
        });
    }

    async function signed(page: Page, row: WaitingProvEvent, statement: ProvStatement): Promise<Result<Part, unknown>> {
        // `divideDelta` refuses each content that a statement refuses. Thus an error here is a defect of the signer or of the
        // origin, and a gap for it would destroy each fact of the analysis.
        const envelope = await signatures.add(async () => {
            if (page.failure !== null) return err(page.failure.error);
            // A signer of a host can throw.
            const answer = await answerOf(() => signStatement(signer, statement)).catch((error: unknown) => err(error));
            if (answer.isErr()) page.failure = { error: answer.error };
            return answer;
        });
        return envelope.map((text) => ({ row, envelope: text }));
    }

    /** The signed entries of a row: one for each part of its content, or one gap. */
    async function partsOf(page: Page, row: WaitingProvEvent): Promise<Result<Part[], unknown>> {
        const { origin } = page;
        const { analysisId, eventId, scope, ord, delta, gap } = row;
        if (gap !== null || delta === null) return (await signed(page, row, gapOf(origin, row, gap ?? "refused"))).map((part) => [part]);
        const divided = divideDelta(parseJsonAs(delta, DeltaSchema));
        if (divided.isErr()) {
            const reason = divided.error.type === "too-large" ? "too-large" : "refused";
            const turned = await asGap(row, reason, "no entry can hold the content of a fact, thus it is a gap");
            if (turned.isErr()) return err(turned.error);
            return turned.value === undefined ? ok([]) : partsOf(page, turned.value);
        }
        const statements = divided.value.map((part): ProvStatement => ({
            kind: "entry",
            predicate: { origin, analysisId, eventId, scope, order: ord, ...part },
        }));
        return Result.combine(await Promise.all(statements.map((statement) => signed(page, row, statement))));
    }

    async function sendRows(analysisId: string, origin: string, rows: readonly WaitingProvEvent[]): Promise<Result<void, unknown>> {
        const page: Page = { origin, failure: null };
        const signedRows = Result.combine(await Promise.all(rows.map((row) => partsOf(page, row))));
        if (signedRows.isErr()) return err(signedRows.error);
        let parts = signedRows.value.flat();
        while (parts.length > 0) {
            const request = firstPage(parts, ({ envelope }) => Buffer.byteLength(JSON.stringify(envelope)) + 1, REQUEST);
            const answer = await answerOf(() =>
                store.append(
                    analysisId,
                    request.map(({ envelope }) => envelope),
                ),
            );
            const ended: string[] = [];
            if (answer.isOk()) {
                parts = parts.slice(request.length);
                const next = parts[0]?.row.eventId;
                ended.push(...new Set(request.map(({ row }) => row.eventId).filter((eventId) => eventId !== next)));
            } else {
                if (answer.error.type === "retry") return err(answer.error.cause);
                const { entry, reason } = answer.error;
                const refused = request[entry]?.row;
                if (refused === undefined) return err(new Error(`the log refused the entry ${String(entry)} of a request with ${String(request.length)}`));
                const instead: Part[] = [];
                if (refused.gap === null) {
                    const gap = await asGap(refused, reason, "the log refused a fact, thus it is a gap").andThen((row) =>
                        row === undefined ? okAsync([]) : new ResultAsync(partsOf(page, row)),
                    );
                    if (gap.isErr()) return err(gap.error);
                    instead.push(...gap.value);
                } else if (reason === "replay-differs") {
                    // The log has a gap of this fact with another content.
                    ended.push(refused.eventId);
                } else {
                    logger.error("the log refused a gap, thus the row waits", { analysisId, eventId: refused.eventId, reason });
                }
                const at = parts.findIndex(({ row }) => row.eventId === refused.eventId);
                parts = [...parts.slice(0, at), ...instead, ...parts.slice(at).filter(({ row }) => row.eventId !== refused.eventId)];
            }
            if (ended.length === 0) continue;
            // Only here, because each row ends one time. A request, a part, or a refused gap comes again at each pass.
            sentAt.set(analysisId, performance.now());
            const marked = await markProvEventsAppended(pool, analysisId, ended);
            if (marked.isErr()) return err(marked.error);
        }
        return ok(undefined);
    }

    async function send(analysisId: string): Promise<Result<void, unknown>> {
        if (ended.signal.aborted) return err(new Error("the recorder ended"));
        const numbered = await numberProvEvents(pool, analysisId);
        if (numbered.isErr()) return err(numbered.error);
        let origin: string | undefined;
        for (let after = "0"; ;) {
            const page = await readWaitingProvEvents(pool, analysisId, after, READ_PAGE);
            if (page.isErr()) return err(page.error);
            const last = page.value.at(-1);
            if (last === undefined) return ok(undefined);
            if (origin === undefined) {
                const answer = await answerOf(() => store.originOf(analysisId));
                if (answer.isErr()) return err(answer.error.cause);
                origin = answer.value;
            }
            const sent = await sendRows(analysisId, origin, page.value);
            if (sent.isErr()) return sent;
            after = last.seq;
        }
    }

    async function sendEach(analysisIds: readonly string[]): Promise<void> {
        const failures: { analysisId: string; error: unknown }[] = [];
        await allWithConcurrency(
            analysisIds.map((analysisId) => async () => {
                // A function of the host can throw.
                const sent = await send(analysisId).catch((error: unknown) => err(error));
                if (sent.isOk()) return;
                resting.add(analysisId);
                failures.push({ analysisId, error: sent.error });
            }),
            ANALYSES_AT_ONCE,
        );
        const [first] = failures;
        if (first === undefined) return;
        logger.warn("the facts of some analyses wait for the log", {
            analyses: failures.length,
            analysisId: first.analysisId,
            ...logger.errorFields(first.error),
        });
    }

    /** Store the document of the log with the host, and then append the entry that names it. */
    async function makeSnapshot(analysisId: string): Promise<Result<void, unknown>> {
        const origin = await answerOf(() => store.originOf(analysisId));
        if (origin.isErr()) return err(origin.error.cause);
        const folded = await foldLog({ analysisId, origin: origin.value }, async (afterSeq) => {
            if (stopping.signal.aborted) return err(new Error("the recorder stops"));
            return (await answerOf(() => store.read(analysisId, afterSeq))).mapErr(({ cause }) => cause);
        });
        if (folded.isErr()) return err(folded.error);
        if (folded.value === undefined || stopping.signal.aborted) return ok(undefined);
        const { document, ...named } = folded.value;
        const { sha256, throughSeq } = named;
        const written = await answerOf(() => store.writeDocument(analysisId, sha256, document));
        if (written.isErr()) return err(written.error.cause);
        const statement: ProvStatement = {
            kind: "snapshot",
            predicate: { origin: origin.value, analysisId, eventId: `snapshot:${String(throughSeq)}`, ...named, dialect: PROV_DIALECT, transform: "none" },
        };
        const envelope = await signatures.add(() => answerOf(() => signStatement(signer, statement)));
        if (envelope.isErr()) return err(envelope.error);
        const appended = await answerOf(() => store.append(analysisId, [envelope.value]));
        if (appended.isOk()) return ok(undefined);
        const { error } = appended;
        if (error.type === "retry") return err(error.cause);
        if (error.reason !== "replay-differs") return err(new Error(`the log refused the snapshot: ${error.reason}`));
        // A harness with another version of the dialect gives this. With the same version, one of the two documents is wrong.
        logger.info("the log has another snapshot of the same entries", { analysisId, throughSeq, sha256 });
        return ok(undefined);
    }

    /** Start the snapshot of one quiet analysis, if none is in work. The loop does not wait for it, because a large log takes many requests. */
    function startSnapshot(): void {
        if (isMakingSnapshot || stopping.signal.aborted) return;
        const quiet = [...sentAt].find(([, at]) => performance.now() - at >= times.quietMs);
        if (quiet === undefined) return;
        const [analysisId] = quiet;
        sentAt.delete(analysisId);
        isMakingSnapshot = true;
        void makeSnapshot(analysisId)
            // A function of the host can throw.
            .catch((error: unknown) => err(error))
            .then((made) => {
                isMakingSnapshot = false;
                if (made.isErr() && !stopping.signal.aborted) logger.warn("an analysis has no new snapshot", { analysisId, ...logger.errorFields(made.error) });
            });
    }

    /** Send each fact that waits, also one of an earlier process. */
    async function pass(): Promise<void> {
        if (ended.signal.aborted) return;
        const waiting = await queryAnalysesWithWaitingProvEvents(pool);
        if (waiting.isErr()) {
            logger.warn("the search for the facts that wait failed", logger.errorFields(waiting.error.cause));
            return;
        }
        resting.clear();
        await sendEach(waiting.value);
    }

    async function loop(): Promise<void> {
        for (let nextPass = 0; !stopping.signal.aborted;) {
            const now = performance.now();
            if (now >= nextPass) {
                nextPass = now + times.passMs;
                await pass();
            } else {
                const ready = [...fresh].filter((analysisId) => !resting.has(analysisId));
                for (const analysisId of ready) fresh.delete(analysisId);
                await sendEach(ready);
            }
            startSnapshot();
            await timerSleep(times.tickMs, undefined, { signal: stopping.signal, ref: false }).catch(() => undefined);
        }
    }

    return {
        record: (facts) => keepFacts(insertOrWait, facts),
        recordIn: (client, facts) => keepFacts(insertIn(client), facts),
        start: () => {
            running = loop();
        },
        stop: async () => {
            stopping.abort();
            await within(times.stopMs, running.then(pass), ended.signal);
            ended.abort();
        },
    };
}
