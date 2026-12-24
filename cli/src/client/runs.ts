import type { Result, ResultAsync } from "neverthrow";
import type { ChatPart } from "@inflexa-ai/harness/contracts/index.js";

import type {
    AnswerRunAskBody,
    AnswerRunAskResponse,
    ApprovePlanBody,
    CancelRunResult,
    ChatContext,
    FarmHealResult,
    PlanApprovalResult,
    PlanView,
    RetryRunBody,
    RetryRunResult,
    RunDecisionList,
    RunDetail,
    RunList,
    RunMethodsView,
    RunSynthesisView,
} from "../api/runs.ts";
import { DEFAULT_CLIENT_OPTS, request, streamRequest, type ClientError, type ClientOpts } from "./api.ts";

/** The query of `GET {A}/runs`. Each field is optional: the server pages with its defaults. */
export type RunListQuery = {
    page?: number;
    perPage?: number;
    /** Only the runs that are not terminal. */
    active?: boolean;
    /** Only the runs that the turns of this thread launched. */
    threadId?: string;
};

function analysisPath(analysisId: string): string {
    return `/api/v1/analyses/${encodeURIComponent(analysisId)}`;
}

/** `GET {A}/runs`: one page of the runs of the analysis, newest first, each with its plan title and its usage. */
export function fetchRuns(analysisId: string, query: RunListQuery = {}, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<RunList, ClientError> {
    const params = new URLSearchParams();
    if (query.page !== undefined) params.set("page", String(query.page));
    if (query.perPage !== undefined) params.set("perPage", String(query.perPage));
    if (query.active === true) params.set("active", "true");
    if (query.threadId !== undefined) params.set("threadId", query.threadId);
    const search = params.size === 0 ? "" : `?${params.toString()}`;
    return request<RunList>("GET", `${analysisPath(analysisId)}/runs${search}`, {}, opts);
}

/** `GET {A}/run/:runId`: one run with its steps and the usage of each step. 404 `not_found` for a run of a different analysis. */
export function fetchRun(analysisId: string, runId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<RunDetail, ClientError> {
    return request<RunDetail>("GET", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}`, {}, opts);
}

/** Read the recorded synthesis outcome and any findings of the run. */
export function fetchRunSynthesis(
    analysisId: string,
    runId: string,
    signal: AbortSignal,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RunSynthesisView, ClientError> {
    return request<RunSynthesisView>("GET", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/synthesis`, { signal }, opts);
}

/**
 * `GET {A}/run/:runId/stream`: the parts of the run and of its children, from the start, until the run is
 * terminal. A run with a run row ends with a terminal part, except in the cases that the harness `run-event-stream`
 * capability lists. A canceled run ends with a `data-run-failed` part with `reason: "canceled"`. Aborting `signal`
 * closes the stream.
 */
export function streamRun(
    analysisId: string,
    runId: string,
    signal: AbortSignal,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AsyncGenerator<Result<ChatPart, ClientError>>, ClientError> {
    return streamRequest<ChatPart>("GET", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/stream`, { signal }, opts);
}

/** `GET {A}/run/:runId/decisions`: the decisions of the run agent and of its steps, in their order. 404 `not_found` for a run of a different analysis. */
export function fetchRunDecisions(analysisId: string, runId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<RunDecisionList, ClientError> {
    return request<RunDecisionList>("GET", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/decisions`, {}, opts);
}

/** `GET {A}/run/:runId/methods`: the methods of the steps of a run (optionally narrowed to `stepIds`). */
export function fetchRunMethods(
    analysisId: string,
    runId: string,
    stepIds?: readonly string[],
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RunMethodsView, ClientError> {
    const params = new URLSearchParams();
    for (const id of stepIds ?? []) params.append("stepId", id);
    const search = params.size === 0 ? "" : `?${params.toString()}`;
    return request<RunMethodsView>("GET", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/methods${search}`, {}, opts);
}

/** `GET {A}/plans/:planId`: one plan with its lineage and run ids. */
export function fetchPlan(analysisId: string, planId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<PlanView, ClientError> {
    return request<PlanView>("GET", `${analysisPath(analysisId)}/plans/${encodeURIComponent(planId)}`, {}, opts);
}

/** `POST {A}/plans/:planId/approve`: approve a stored plan and start its run. */
export function approvePlan(
    analysisId: string,
    planId: string,
    body: ApprovePlanBody,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<PlanApprovalResult, ClientError> {
    return request<PlanApprovalResult>("POST", `${analysisPath(analysisId)}/plans/${encodeURIComponent(planId)}/approve`, { body }, opts);
}

/**
 * `POST {A}/run/:runId/asks/:askId/answer`: the answer of the person to the open ask of the run agent. 409 `conflict`
 * for an ask that is already answered, 400 for an option that the ask lacks.
 */
export function answerRunAsk(
    analysisId: string,
    runId: string,
    askId: string,
    body: AnswerRunAskBody,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AnswerRunAskResponse, ClientError> {
    return request<AnswerRunAskResponse>(
        "POST",
        `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/asks/${encodeURIComponent(askId)}/answer`,
        { body },
        opts,
    );
}

/** `POST {A}/run/:runId/cancel`: cancel the run and its children. 404 `not_found` for a run of a different analysis. */
export function cancelRun(analysisId: string, runId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<CancelRunResult, ClientError> {
    return request<CancelRunResult>("POST", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/cancel`, {}, opts);
}

/**
 * `POST {A}/run/:runId/retry`: start the plan of a failed, partial, canceled, or paused run again. The same `attemptId` again
 * gives the same new run. 409 `conflict` for a run that has another status or no plan, and for a plan with an active run.
 */
export function retryRun(
    analysisId: string,
    runId: string,
    body: RetryRunBody,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RetryRunResult, ClientError> {
    return request<RetryRunResult>("POST", `${analysisPath(analysisId)}/run/${encodeURIComponent(runId)}/retry`, { body }, opts);
}

/** `GET {A}/chat-context`: the agent of the conversation, at the open of a chat. */
export function fetchChatContext(analysisId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ChatContext, ClientError> {
    return request<ChatContext>("GET", `${analysisPath(analysisId)}/chat-context`, {}, opts);
}

/** `POST {A}/farm/heal`: compose the missing package farm of the analysis from the catalog. */
export function healFarm(analysisId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<FarmHealResult, ClientError> {
    return request<FarmHealResult>("POST", `${analysisPath(analysisId)}/farm/heal`, {}, opts);
}
