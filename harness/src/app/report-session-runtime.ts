/**
 * The report session-state runtime -- the durable realization of the session-state
 * gateway, and the idempotent operation that anchors one report session.
 *
 * The runtime binds three parts: the session-state store, the thread store, and
 * the pin. The tool layer speaks the gateway, and the gateway speaks a plain
 * discriminated value. Thus the neverthrow of the store stays inside this module,
 * and it never crosses the tool boundary.
 *
 * `ensureSessionState` makes sure that the row of a thread exists. The first run
 * resolves the analysis of the thread, pins the snapshot, and writes the row. A
 * later run reads the row and pins nothing. The store insert-if-absent keeps two
 * concurrent first runs to one row. A pin failure writes no row and returns as
 * typed data, thus a later run pins again.
 *
 * The gateway `load` runs the same operation, thus a tool call never arrives
 * before the state exists. A fresh row holds the snapshot and no document yet.
 * Thus `load` gives the empty draft with the stored snapshot, because the pin
 * writes the snapshot first and the document lands later.
 *
 * A store fault, an absent thread, and a pin failure each ride the failed arm
 * with a short detail. The diagnostic goes to the injected `Logger`, never to the
 * detail alone.
 *
 * The gateway load separates a permanent condition from a transient one. An absent
 * thread and a wrong thread type are permanent, and a store or pin fault is
 * transient. The persist is a compare-and-swap against the prior document that the
 * load read, thus two concurrent turns cannot both land.
 *
 * The load serves the stored pin with the derivations of the session merged onto it.
 * Thus a derived table binds, resolves, and validates the same way as a pinned one.
 * The stored pin never changes, thus the anchor stays honest and the merge is
 * recomputable from the row.
 */

import type { Result } from "neverthrow";
import type { Pool } from "pg";

import type { AgentSession } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { describeDbError, type DbError } from "../lib/db-result.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import type { Logger } from "../lib/logger.js";
import { createThreadStore } from "../memory/thread-store.js";
import type { DraftDocument } from "../report-model/draft.js";
import { pinReportSnapshot, type PinSnapshotError } from "../report-model/pin-snapshot.js";
import type { ArtifactSnapshot, ReportSnapshot } from "../report-model/reference-resolver.js";
import {
    type AuthoringCall,
    createReportSessionStateStore,
    type DerivationRecord,
    type ReportSessionState as StoredSessionState,
    type ReportSessionStateStore,
    type SessionStateReadError,
} from "../state/report-session-state.js";
import type { ReportSessionStateGateway, SessionStateLoad, SessionStatePersist, SessionStateToken } from "../tools/report-authoring/authoring-tools.js";
import type { ReadAccess } from "../workspace/read-access.js";

/** The empty draft of a fresh session. The pin writes the snapshot first, thus the document is empty here. */
const EMPTY_DRAFT: DraftDocument = { title: "", sections: [] };

/** The detail of a failed pin, for each kind of the failure. */
const PIN_FAILURE_DETAIL: Record<PinSnapshotError["kind"], string> = {
    "ledger-read-failed": "the artifact ledger read failed",
    "run-listing-failed": "the run listing read failed",
    "plan-read-failed": "the plan read or the template read of a run failed",
    "synthesis-read-failed": "the read of the synthesis of a run failed",
};

/**
 * How a failed anchor ends. `absent-thread`, `wrong-thread-type`, and
 * `other-analysis` (the session is of another analysis than the thread) are permanent conditions, and `unavailable` is a transient store or pin fault. The gateway load
 * carries the distinction, thus the tool tells a permanent refusal from a transient one.
 */
export type EnsureFailureKind = "absent-thread" | "wrong-thread-type" | "other-analysis" | "unavailable";

/**
 * The outcome of the anchor operation. `ready` carries the durable row, whose
 * document is `null` until the first document lands. `failed` names the cause as a
 * short detail and a kind, and the runtime logs the diagnostic beside it.
 */
export type EnsureSessionStateResult = { outcome: "ready"; state: StoredSessionState } | { outcome: "failed"; kind: EnsureFailureKind; detail: string };

export type ReportSessionRuntimeDeps = {
    readonly pool: Pool;
    /** Gives the pin the synthesis of each run, which holds the citation evidence of the analysis. */
    readonly readAccess: ReadAccess;
    readonly logger?: Logger;
};

/**
 * The report session-state runtime. The gateway serves the authoring tools, and
 * `ensureSessionState` anchors the session. The spawn of a report session runs
 * `ensureSessionState` at the moment of the spawn, the serving path of a report
 * turn runs it at the turn start, and the gateway `load` runs it too. Thus a tool
 * call cannot arrive before the state exists.
 */
export type ReportSessionRuntime = {
    readonly gateway: ReportSessionStateGateway;
    /**
     * The derivation ledger of the session state. The derivation tool appends one record for each
     * derivation, and the gateway load serves each record as a member of the snapshot.
     */
    readonly derivations: Pick<ReportSessionStateStore, "appendDerivation">;
    /** The stored state for the reads of a host. */
    readonly state: Pick<ReportSessionStateStore, "readDraft" | "readState">;
    /** `session` is a session of the analysis of the thread. The pin reads the files of the analysis with it. */
    ensureSessionState(threadId: string, session: AgentSession): Promise<EnsureSessionStateResult>;
};

/**
 * The served membership: the stored pin, with one entry for each derivation of the session.
 *
 * The tools read the served snapshot, thus a derived table binds the same way as a pinned one. The stored
 * pin stays untouched, thus the merge runs again on each load and the row keeps the evidence of the pin
 * alone.
 *
 * A derived entry carries the output hash alone. A file type states a role of the run ledger, and a
 * derivation holds none. The map takes a null prototype, the same as the stored parse, thus a path such as
 * `__proto__` stays an ordinary entry.
 *
 * The derivations land last, thus a record whose output path equals a pinned path would shadow the pin. No
 * such record exists: the derivation tool refuses an output name that the served membership already holds,
 * and the output path of a derivation sits under the session directory, which the pin never reaches.
 */
export function serveMembership(snapshot: ReportSnapshot, derivations: readonly DerivationRecord[]): ReportSnapshot {
    if (derivations.length === 0) {
        return snapshot;
    }
    const artifacts = nullProtoRecord<ArtifactSnapshot>();
    for (const [path, entry] of Object.entries(snapshot.artifacts)) {
        artifacts[path] = entry;
    }
    for (const record of derivations) {
        artifacts[record.outputPath] = { hash: record.outputHash };
    }
    return { ...snapshot, artifacts };
}

/**
 * Build the report session-state runtime bound to a Postgres pool. The factory
 * closure captures the pool and constructs the session-state store and the thread
 * store from it, the same way the chat-turn preparation does.
 */
export function createReportSessionRuntime(deps: ReportSessionRuntimeDeps): ReportSessionRuntime {
    const { pool } = deps;
    const log = (deps.logger ?? createNoopLogger()).named("report-session-runtime");
    const store = createReportSessionStateStore({ pool, logger: deps.logger });
    const threads = createThreadStore(pool);

    /**
     * A store read or write fault, as a failed outcome. `corrupt_session_state`
     * names the part that cannot parse. A `DbError` carries its cause to the log.
     * The identifiers ride as structured fields, never in the message.
     */
    function storeFault(threadId: string, error: DbError | SessionStateReadError): EnsureSessionStateResult {
        if (error.type === "corrupt_session_state") {
            log.error("the stored session state cannot parse", { threadId, part: error.part });
            return { outcome: "failed", kind: "unavailable", detail: `the stored ${error.part} of the session state cannot parse` };
        }
        log.error("the session-state store failed", { threadId, ...log.errorFields(error.cause) });
        return { outcome: "failed", kind: "unavailable", detail: describeDbError(error) };
    }

    /**
     * Pin the snapshot and write the row. A pin failure writes no row, thus a
     * later run pins again. The write is insert-if-absent, thus two concurrent
     * first runs make one row and both read the winner back.
     */
    async function pinAndWrite(threadId: string, analysisId: string, session: AgentSession): Promise<EnsureSessionStateResult> {
        const pinned = await pinReportSnapshot(pool, analysisId, { readAccess: deps.readAccess, session });
        if (pinned.isErr()) {
            log.error("the snapshot pin failed", { threadId, analysisId, kind: pinned.error.kind, ...log.errorFields(pinned.error.cause) });
            const detail = PIN_FAILURE_DETAIL[pinned.error.kind];
            return { outcome: "failed", kind: "unavailable", detail };
        }
        const written = await store.writeSnapshot({ threadId, analysisId, snapshot: pinned.value });
        return written.match(
            (row): EnsureSessionStateResult => ({ outcome: "ready", state: row }),
            (error): EnsureSessionStateResult => storeFault(threadId, error),
        );
    }

    /** The refusal of a session of another analysis. The host reads the files of its analysis, thus a pin would mix the two. */
    function refusalOf(threadId: string, analysisId: string, session: AgentSession): EnsureSessionStateResult | undefined {
        const scoped = session.scope.kind === "analysis" ? session.scope.analysisId : undefined;
        if (scoped === analysisId) return undefined;
        log.error("the session is not of the analysis of the thread", { threadId, analysisId, sessionAnalysisId: scoped });
        return {
            outcome: "failed",
            kind: "other-analysis",
            detail: `the thread ${threadId} belongs to the analysis ${analysisId}, not to that of the session`,
        };
    }

    async function ensureSessionState(threadId: string, session: AgentSession): Promise<EnsureSessionStateResult> {
        const read = await store.readState(threadId);
        if (read.isErr()) {
            return storeFault(threadId, read.error);
        }
        if (read.value !== null) {
            // The row exists, thus the anchor holds and the pin stays single.
            return refusalOf(threadId, read.value.analysisId, session) ?? { outcome: "ready", state: read.value };
        }
        const thread = await threads.getThread(threadId);
        if (thread.isErr()) {
            log.error("the thread read failed", { threadId, ...log.errorFields(thread.error.cause) });
            return { outcome: "failed", kind: "unavailable", detail: describeDbError(thread.error) };
        }
        if (thread.value === null) {
            // The pin needs the analysis of the thread. An absent thread names none, and
            // the absence is a permanent condition.
            log.error("the thread resolves to no analysis", { threadId });
            return { outcome: "failed", kind: "absent-thread", detail: "the thread names no analysis" };
        }
        if (thread.value.threadType !== "report") {
            // The session anchors a report thread only. A conversation thread carries no report session,
            // thus a wrong type writes no row and the detail names the type. The wrong type is permanent.
            log.error("the thread is not a report thread", { threadId, threadType: thread.value.threadType });
            return { outcome: "failed", kind: "wrong-thread-type", detail: `the thread is a ${thread.value.threadType} thread, not a report thread` };
        }
        const { analysisId } = thread.value;
        const refused = refusalOf(threadId, analysisId, session);
        if (refused !== undefined) return refused;
        return pinAndWrite(threadId, analysisId, session);
    }

    /**
     * Map the durable row onto the gateway load. A fresh row holds the snapshot and
     * no document, thus the load gives the empty draft. The found load carries the
     * stored analysis and the prior document as the concurrency token. A row with no
     * snapshot cannot serve a tool, because the pin writes the snapshot first.
     *
     * The served snapshot is the stored pin with the derivations merged onto it, thus a
     * tool reads one membership and it never merges again. The records ride the load
     * beside the merged snapshot, because the chain of a derived path and the unused set
     * both read the record and not the membership.
     */
    function toLoad(state: StoredSessionState): SessionStateLoad {
        if (state.snapshot === null) {
            log.error("the session-state row holds no snapshot", { threadId: state.threadId });
            return { outcome: "failed", detail: "the session state holds no snapshot" };
        }
        return {
            outcome: "found",
            state: { document: state.document ?? EMPTY_DRAFT, snapshot: serveMembership(state.snapshot, state.derivations) },
            analysisId: state.analysisId,
            token: state.document,
            seenCharts: state.seenCharts,
            renderedHash: state.renderedDocumentHash,
            derivations: state.derivations,
        };
    }

    function stampOf<T extends string>(threadId: string, message: string, result: Result<T, DbError>): { outcome: T } | { outcome: "failed"; detail: string } {
        if (result.isOk()) return { outcome: result.value };
        log.error(message, { threadId, ...log.errorFields(result.error.cause) });
        return { outcome: "failed", detail: describeDbError(result.error) };
    }

    const gateway: ReportSessionStateGateway = {
        async load(threadId: string, session: AgentSession, callKey?: string): Promise<SessionStateLoad> {
            const ensured = await ensureSessionState(threadId, session);
            if (ensured.outcome === "failed") {
                switch (ensured.kind) {
                    case "absent-thread":
                        return { outcome: "absent" };
                    case "wrong-thread-type":
                        return { outcome: "wrong-type", detail: ensured.detail };
                    case "other-analysis":
                        return { outcome: "other-analysis", detail: ensured.detail };
                    case "unavailable":
                        return { outcome: "failed", detail: ensured.detail };
                }
            }
            const loaded = toLoad(ensured.state);
            if (callKey === undefined || loaded.outcome !== "found") return loaded;
            const stored = await store.readCallResult(threadId, callKey);
            if (stored.isErr()) return { outcome: "failed", detail: describeDbError(stored.error) };
            return stored.value === null ? loaded : { ...loaded, landed: stored.value.result };
        },
        async persist(threadId: string, document: DraftDocument, expected: SessionStateToken, call?: AuthoringCall): Promise<SessionStatePersist> {
            const result = await store.persistDocument({ threadId, document, expected, call });
            if (result.isErr()) {
                log.error("the session-state persist failed", { threadId, ...log.errorFields(result.error.cause) });
                return { outcome: "failed", detail: describeDbError(result.error) };
            }
            switch (result.value) {
                case "persisted":
                    return { outcome: "persisted" };
                case "conflict":
                    // A concurrent turn landed first. The turn refuses and reads the state again.
                    return { outcome: "conflict" };
                case "taken-over":
                    return { outcome: "taken-over" };
                case "replayed": {
                    // An earlier run of the call landed while this run waited on the row lock.
                    const stored = call === undefined ? null : (await store.readCallResult(threadId, call.key)).unwrapOr(null);
                    if (stored === null) {
                        log.error("the stored result of an authoring call did not read back", { threadId });
                        return { outcome: "failed", detail: "the stored result of an earlier run of this call did not read back" };
                    }
                    return { outcome: "replayed", landed: stored.result };
                }
                case "absent":
                    // The pin writes the row first. A persist that finds no row means the
                    // pin-first invariant broke.
                    log.error("the session-state persist matched no row", { threadId });
                    return { outcome: "failed", detail: "no report session state row exists to persist the document" };
            }
        },
        async claimScript(threadId, key, run) {
            const claimed = await store.claimScript(threadId, key, run);
            if (claimed.isOk()) return { outcome: "claimed", changes: claimed.value };
            log.error("the claim of a script failed", { threadId, ...log.errorFields(claimed.error.cause) });
            return { outcome: "failed", detail: describeDbError(claimed.error) };
        },
        saveRenderedView: async (threadId, rendered, expected, also) =>
            stampOf(threadId, "the save of the rendered view failed", await store.saveRenderedView(threadId, rendered, expected, also)),
        stampSeenChart: async (threadId, blockId, hash) =>
            stampOf(threadId, "the stamp of a seen chart failed", await store.stampSeenChart(threadId, blockId, hash)),
    };

    return { gateway, derivations: store, state: store, ensureSessionState };
}
