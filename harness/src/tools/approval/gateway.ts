/**
 * The tool-approval gateway: the ask ledger over the Postgres pool of an
 * embedder. A workflow raises an ask under a known id and waits for the
 * answer itself. `answer` is one guarded write, and `pending` and the boot-time
 * `sweepExpired` read and expire the ledger.
 */

import type { Pool } from "pg";

import { unwrapOrThrow } from "../../lib/result.js";
import type { AskPart } from "../../contracts/chat-parts.js";
import type { AskReply, AskRequest } from "./contract.js";
import {
    answerAsk,
    insertGrantedAsk,
    insertPendingAsk,
    markAborted,
    markExpired,
    selectGrant,
    selectAskScope,
    selectAskWorkflow,
    selectPending,
    selectPendingByAnalyses,
    sweepExpired as sweepExpiredRows,
    type AnswerOutcome,
    type AskRow,
    type AskScopeOfRow,
    type AskStatus,
    type PendingAsk,
    type PendingByAnalysesInput,
    type StoredAsk,
} from "./queries.js";

export type { AnswerOutcome, AskScopeOfRow, PendingAsk, PendingByAnalysesInput, StoredAsk } from "./queries.js";

/** Outcome of raising an ask: the stored ask and its status, or `mismatch` when an existing row for the id holds a different request or scope. */
export type AskRaiseOutcome = { readonly kind: AskStatus | "mismatch"; readonly ask: StoredAsk };

/** Construction deps: the harness application pool the ledger lives in. */
export type AskGatewayDeps = {
    readonly pool: Pool;
};

/** Who an ask goes to and where it belongs. */
export type AskScope = {
    readonly analysisId: string;
    /** The organization of the session. Empty for a session with no credential: a grant with the `user` scope then neither applies nor lands. */
    readonly orgId: string;
    /** The opaque identity of the person the ask goes to. The harness never reads it. */
    readonly userId: string;
    readonly threadId?: string;
    /** The run and the step of an ask that a sandbox step raises, thus a surface can show the ask with its run. */
    readonly runId?: string;
    readonly stepId?: string;
    /** The workflow that waits for the answer. The answer of the host goes to it. */
    readonly workflowId?: string;
};

/** The gateway surface: the raise of a turn and the outward embedder-driven API. */
export type AskGateway = {
    /**
     * Raise an ask under a known id, for a workflow that waits for the answer itself. A standing grant of the user,
     * in the analysis or in each analysis in the organization, settles it at once as `resolved`. Else the row waits as `pending`. A second
     * raise of the same id changes nothing and returns the stored row, or `mismatch` if scope or request fields differ.
     */
    raise(id: string, request: AskRequest, scope: AskScope): Promise<AskRaiseOutcome>;
    /** Mark a pending ask `expired`. */
    expire(id: string): Promise<void>;
    /** Mark a pending ask `aborted`. */
    abort(id: string): Promise<void>;
    answer(id: string, reply: AskReply): Promise<AnswerOutcome>;
    pending(): Promise<PendingAsk[]>;
    /**
     * The pending asks of a list of analyses, oldest first, with the id as the tie break. A user id narrows the result
     * to the asks raised for that person, and an ask with no user never matches. At most `limit` asks come back, and
     * the limit clamps to 1 to 200. The read sends one statement, and an empty list sends none.
     */
    pendingByAnalyses(input: PendingByAnalysesInput): Promise<PendingAsk[]>;
    /**
     * The analysis and the person of the ask with this id, in each status, so that a host can compare them with its
     * own scope before it answers. `userId` is `null` for an ask with no user, and the result is `null` for an
     * unknown id.
     */
    scopeOf(askId: string): Promise<AskScopeOfRow | null>;
    /** The workflow that waits for the ask with this id. `null` for an unknown id or an ask with no workflow. */
    workflowOf(askId: string): Promise<string | null>;
    /** Expire pending asks older than `maxAgeMs` (default {@link DEFAULT_SWEEP_MAX_AGE_MS}). */
    sweepExpired(maxAgeMs?: number): Promise<number>;
};

/**
 * Pending rows older than this are treated as orphans of a dead process. Far
 * beyond any plausible live turn, so a boot sweep during a rolling deployment
 * cannot expire an ask another pod is still waiting on.
 */
export const DEFAULT_SWEEP_MAX_AGE_MS = 24 * 60 * 60 * 1000;

export function createAskGateway(deps: AskGatewayDeps): AskGateway {
    const { pool } = deps;

    async function raise(id: string, request: AskRequest, scope: AskScope): Promise<AskRaiseOutcome> {
        const now = new Date().toISOString();
        const row: AskRow = {
            id,
            analysisId: scope.analysisId,
            userId: scope.userId,
            orgId: scope.orgId,
            threadId: scope.threadId ?? null,
            runId: scope.runId ?? null,
            stepId: scope.stepId ?? null,
            title: request.title,
            command: request.command,
            detail: request.detail ?? null,
            grantKey: request.grantKey ?? null,
            grantScope: request.grantScope ?? null,
            workflowId: scope.workflowId ?? null,
            createdAt: now,
        };
        const stored = unwrapOrThrow(await selectGrant(pool, scope.analysisId, scope.userId, scope.orgId, request.grantKey ?? request.command))
            ? unwrapOrThrow(await insertGrantedAsk(pool, row, now))
            : unwrapOrThrow(await insertPendingAsk(pool, row));
        const matches =
            stored.analysisId === row.analysisId &&
            stored.userId === row.userId &&
            (stored.orgId ?? "") === row.orgId &&
            stored.workflowId === row.workflowId &&
            stored.command === row.command &&
            stored.detail === row.detail &&
            (stored.grantKey ?? stored.command) === (row.grantKey ?? row.command) &&
            (stored.grantScope ?? "analysis") === (row.grantScope ?? "analysis");
        if (!matches) return { kind: "mismatch", ask: stored };
        return { kind: stored.status, ask: stored };
    }

    async function expire(id: string): Promise<void> {
        unwrapOrThrow(await markExpired(pool, id, new Date().toISOString()));
    }

    async function abort(id: string): Promise<void> {
        unwrapOrThrow(await markAborted(pool, id, new Date().toISOString()));
    }

    async function answer(id: string, reply: AskReply): Promise<AnswerOutcome> {
        return unwrapOrThrow(await answerAsk(pool, id, reply, new Date().toISOString()));
    }

    async function pending(): Promise<PendingAsk[]> {
        return unwrapOrThrow(await selectPending(pool));
    }

    async function pendingByAnalyses(input: PendingByAnalysesInput): Promise<PendingAsk[]> {
        return unwrapOrThrow(await selectPendingByAnalyses(pool, input));
    }

    async function scopeOf(askId: string): Promise<AskScopeOfRow | null> {
        return unwrapOrThrow(await selectAskScope(pool, askId));
    }

    async function workflowOf(askId: string): Promise<string | null> {
        return unwrapOrThrow(await selectAskWorkflow(pool, askId));
    }

    async function sweepExpired(maxAgeMs: number = DEFAULT_SWEEP_MAX_AGE_MS): Promise<number> {
        const now = Date.now();
        return unwrapOrThrow(await sweepExpiredRows(pool, new Date(now).toISOString(), new Date(now - maxAgeMs).toISOString()));
    }

    return { raise, expire, abort, answer, pending, pendingByAnalyses, scopeOf, workflowOf, sweepExpired };
}

/** The `data-ask` part of an ask in one status. Each status of one ask reconciles under the same id. */
export function askPartOf(id: string, request: AskRequest, status: AskStatus, reply?: AskReply["kind"]): AskPart {
    const part: AskPart = {
        type: "data-ask",
        id,
        title: request.title,
        command: request.command,
        status,
    };
    if (request.detail !== undefined) part.detail = request.detail;
    if (reply !== undefined) part.reply = reply;
    return part;
}
