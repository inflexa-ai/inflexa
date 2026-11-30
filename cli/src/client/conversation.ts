import { errAsync, okAsync, type Result, type ResultAsync } from "neverthrow";
import type { ChatFrame } from "@inflexa-ai/harness/contracts/index.js";

import type { PageQuery } from "../api/common.ts";
import {
    type AbortTurnResponse,
    type AnswerAskResponse,
    type AskList,
    type AskReply,
    type DeletedThread,
    type MessageList,
    type MessagePageQuery,
    type PurgedThread,
    type PurgeThreadRequest,
    type ReportSessionAccess,
    type RetractRequest,
    type RetractResponse,
    type SendMessageRequest,
    type SendMessageResponse,
    type ThreadList,
    type ThreadSummary,
    type ThreadType,
    type TurnList,
    type TurnSummary,
    type UpdateThreadRequest,
} from "../api/conversation.ts";
import { DEFAULT_CLIENT_OPTS, request, streamRequest, type ClientError, type ClientOpts } from "./api.ts";

function analysisPath(analysisId: string): string {
    return `/api/v1/analyses/${encodeURIComponent(analysisId)}`;
}

function threadPath(analysisId: string, threadId: string): string {
    return `${analysisPath(analysisId)}/threads/${encodeURIComponent(threadId)}`;
}

function pageParams(page: PageQuery): URLSearchParams {
    return new URLSearchParams({ page: String(page.page), perPage: String(page.perPage) });
}

/** The filters of `GET {A}/threads`. Each one that is absent narrows nothing. */
export type ThreadQuery = {
    readonly type?: ThreadType;
    readonly parentThreadId?: string;
    /** Add the archived threads to the live ones. */
    readonly includeArchived?: boolean;
};

/** `GET {A}/threads`: one page of the threads of an analysis, the most recently active first. */
export function fetchThreads(
    analysisId: string,
    query: ThreadQuery,
    page: PageQuery,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ThreadList, ClientError> {
    const params = pageParams(page);
    if (query.type !== undefined) params.set("type", query.type);
    if (query.parentThreadId !== undefined) params.set("parentThreadId", query.parentThreadId);
    if (query.includeArchived === true) params.set("includeArchived", "true");
    return request<ThreadList>("GET", `${analysisPath(analysisId)}/threads?${params.toString()}`, {}, opts);
}

/**
 * `GET {T}`: one live thread, or `null` when it is absent, archived, or of a different analysis (404). A
 * thread with no row is a normal state: a new conversation has an id before its first turn writes the row.
 */
export function fetchThread(analysisId: string, threadId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ThreadSummary | null, ClientError> {
    return request<ThreadSummary>("GET", threadPath(analysisId, threadId), {}, opts)
        .map((thread): ThreadSummary | null => thread)
        .orElse((e) => (e.type === "http" && e.status === 404 ? okAsync(null) : errAsync(e)));
}

/** `PATCH {T}`: rename a thread. 404 `not_found` when the thread is gone. */
export function updateThread(
    analysisId: string,
    threadId: string,
    body: UpdateThreadRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ThreadSummary, ClientError> {
    return request<ThreadSummary>("PATCH", threadPath(analysisId, threadId), { body }, opts);
}

/** `DELETE {T}`: archive a thread and its subtree. The rows and the messages stay. */
export function deleteThread(analysisId: string, threadId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<DeletedThread, ClientError> {
    return request<DeletedThread>("DELETE", threadPath(analysisId, threadId), {}, opts);
}

/** `POST {T}/restore`: bring one archived thread back to view. */
export function restoreThread(analysisId: string, threadId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<ThreadSummary, ClientError> {
    return request<ThreadSummary>("POST", `${threadPath(analysisId, threadId)}/restore`, {}, opts);
}

/** `POST {T}/purge`: erase a thread and its subtree, and keep or remove their report page folders. */
export function purgeThread(
    analysisId: string,
    threadId: string,
    body: PurgeThreadRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<PurgedThread, ClientError> {
    return request<PurgedThread>("POST", `${threadPath(analysisId, threadId)}/purge`, { body }, opts);
}

/**
 * `GET {T}/messages`: one page of the transcript, the newest turns first. A query value that the query does
 * not hold is not sent, thus the server applies its default: the newest page. 404 `not_found` for a thread
 * with no row.
 */
export function fetchMessages(
    analysisId: string,
    threadId: string,
    query: MessagePageQuery = {},
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<MessageList, ClientError> {
    const params = new URLSearchParams();
    if (query.before !== undefined) params.set("before", query.before);
    if (query.limit !== undefined) params.set("limit", String(query.limit));
    const queryString = params.size === 0 ? "" : `?${params.toString()}`;
    return request<MessageList>("GET", `${threadPath(analysisId, threadId)}/messages${queryString}`, {}, opts);
}

/** `POST {T}/retract`: remove the tail turn. With `ifOrphan`, only a tail turn with no assistant row. */
export function retractTurn(
    analysisId: string,
    threadId: string,
    body: RetractRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<RetractResponse, ClientError> {
    return request<RetractResponse>("POST", `${threadPath(analysisId, threadId)}/retract`, { body }, opts);
}

/** `GET {T}/turns`: the turns that run on the thread, then the ended turns that the server still holds. */
export function fetchTurns(analysisId: string, threadId: string, page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<TurnList, ClientError> {
    return request<TurnList>("GET", `${threadPath(analysisId, threadId)}/turns?${pageParams(page).toString()}`, {}, opts);
}

/** `GET {T}/turns/:turnId`: the state and the outcome of one turn. 404 `not_found` for a turn that the server forgot. */
export function fetchTurn(analysisId: string, threadId: string, turnId: string, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<TurnSummary, ClientError> {
    return request<TurnSummary>("GET", `${threadPath(analysisId, threadId)}/turns/${encodeURIComponent(turnId)}`, {}, opts);
}

/**
 * `GET {T}/turns/:turnId?wait=end`: the summary of a turn after its end. The server records the end a moment after the
 * stream of the turn ends, thus the answer waits for that record, at most 5 s. A turn that still runs then reads `running`.
 */
export function fetchEndedTurn(
    analysisId: string,
    threadId: string,
    turnId: string,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<TurnSummary, ClientError> {
    return request<TurnSummary>("GET", `${threadPath(analysisId, threadId)}/turns/${encodeURIComponent(turnId)}?wait=end`, {}, opts);
}

/** `POST {T}/turns/:turnId/abort`: stop a turn. Any client can send it. */
export function abortTurn(
    analysisId: string,
    threadId: string,
    turnId: string,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AbortTurnResponse, ClientError> {
    return request<AbortTurnResponse>("POST", `${threadPath(analysisId, threadId)}/turns/${encodeURIComponent(turnId)}/abort`, {}, opts);
}

/**
 * `GET {T}/turns/:turnId/stream`: the frames of a turn again, from its start, live until the turn ends. The stream of
 * a turn that waits in a pause stays open. 404 `not_found` for a turn that is not of the thread, or that the server
 * forgot. A client reads a turn again after a lost connection, or to see a paused turn that a recovery runs. Aborting
 * `signal` closes the stream.
 */
export function readChatTurn(
    analysisId: string,
    threadId: string,
    turnId: string,
    signal?: AbortSignal,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AsyncGenerator<Result<ChatFrame, ClientError>>, ClientError> {
    return streamRequest<ChatFrame>(
        "GET",
        `${threadPath(analysisId, threadId)}/turns/${encodeURIComponent(turnId)}/stream`,
        signal === undefined ? {} : { signal },
        opts,
    );
}

/**
 * `POST {T}/chat`: send a message to a thread. The answer comes when the message opened a turn (`started`) or joined the
 * inbox of the turn that runs (`queued`), and it carries no frame. The first message on an absent thread id makes the
 * thread, and no other route makes one. A resend with the same `messageId` changes nothing. A refusal is an error: 404
 * `not_found` for a thread of a different analysis or for an archived thread, 500 for a turn that could not start.
 */
export function sendMessage(
    analysisId: string,
    threadId: string,
    body: SendMessageRequest,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<SendMessageResponse, ClientError> {
    return request<SendMessageResponse>("POST", `${threadPath(analysisId, threadId)}/chat`, { body }, opts);
}

/** `GET {A}/asks`: the pending asks of an analysis. */
export function fetchAsks(analysisId: string, page: PageQuery, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<AskList, ClientError> {
    return request<AskList>("GET", `${analysisPath(analysisId)}/asks?${pageParams(page).toString()}`, {}, opts);
}

/** `POST {A}/asks/:askId/answer`: answer an ask. 404 `not_found` for an unknown ask, 409 `conflict` for an ask that is already answered. */
export function answerAsk(
    analysisId: string,
    askId: string,
    reply: AskReply,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AnswerAskResponse, ClientError> {
    return request<AnswerAskResponse>("POST", `${analysisPath(analysisId)}/asks/${encodeURIComponent(askId)}/answer`, { body: reply }, opts);
}

/**
 * `POST {A}/report-sessions/:threadId/access`: mint a grant for the page of a report session, and give the URL that
 * opens it. 404 `not_found` when no preview rendered a page for the session, 409 `conflict` when the workspace folder
 * cannot be located.
 */
export function mintReportSessionAccess(
    analysisId: string,
    threadId: string,
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<ReportSessionAccess, ClientError> {
    return request<ReportSessionAccess>("POST", `${analysisPath(analysisId)}/report-sessions/${encodeURIComponent(threadId)}/access`, {}, opts);
}
