import type { ChatMessage, TokenUsageRollup } from "@inflexa-ai/harness/contracts/index.js";
import type { AskReply as HarnessAskReply } from "@inflexa-ai/harness/tools/approval/contract.js";
import type { PendingAsk as HarnessPendingAsk } from "@inflexa-ai/harness/tools/approval/queries.js";
import type { ItemDelivery, ThreadEvent, TurnOutcome as HarnessTurnOutcome } from "@inflexa-ai/harness/app/thread-stream.js";
import type { BackgroundItem as HarnessBackgroundItem } from "@inflexa-ai/harness/background/descriptor.js";
import type { Attention as HarnessAttention } from "@inflexa-ai/harness/app/attention.js";
import type { InstanceView } from "@inflexa-ai/harness/app/chat-turn-workflow.js";
import type { ThreadType as HarnessThreadType } from "@inflexa-ai/harness/memory/thread-store.js";

import type { ListEnvelope } from "./common.ts";

// The wire types of the conversation routes (draft 2.3): threads, turns, and asks. Each harness type here is
// a type-only import of the file that defines it, because the root barrel of the harness loads its runtime.

/** The kind of session that a thread holds. `planner` and `analogy` are the agent instances of a conversation. */
export type ThreadType = HarnessThreadType;

/** A thread on the wire: the Cortex `ThreadPayload`, plus `archivedAt`. An absent optional value omits its key. */
export type ThreadSummary = {
    id: string;
    /** The harness seeds it from the first user message, thus a new thread can have none. */
    title?: string;
    /** The analysis id. The name is the Cortex name. */
    resourceId: string;
    threadType: ThreadType;
    /** The conversation that a report thread was spawned from. */
    parentThreadId?: string;
    /** The `messages.seq` of the parent at the spawn. It is present exactly when `parentThreadId` is. */
    parentSeq?: number;
    createdAt: string;
    /** The last activity of the thread. An archive and a restore do not change it. */
    updatedAt: string;
    /** When the thread left view. Only a list with `includeArchived=true` gives an archived thread. */
    archivedAt?: string;
    /** The id of the newest turn of this thread that runs now, or `null` when none runs. */
    runningTurnId: string | null;
    /** The count of the open asks of this thread. */
    pendingAsks: number;
    /** Why the thread waits for a person, or `null` when it waits for nobody. */
    attention: ThreadAttention | null;
};

/** A thread of `GET {A}/threads`: the thread, and the state of its page, or `null` for a thread that is not a report. */
export type ListedThreadSummary = ThreadSummary & { reportPage: ReportPageSummary | null };

/**
 * The state of the page of a report: `none` (no draft), `draft` (a draft and no recorded version), or `recorded`. A
 * recorded version wins over a draft. `rendered` is true when a preview rendered a page, also when the draft changed
 * after that. It is the marker of the render, not a check of the disk, thus a request for the page can still give 404.
 * `recordedAt` is ISO 8601.
 */
export type ReportPageSummary = { state: "none" } | { state: "draft"; rendered: boolean } | { state: "recorded"; versionId: string; recordedAt: string };

/**
 * Why a thread waits for a person: `results` of background work that the next message reads, an `approval` of an ask
 * or a pause, or an `ask` of an agent. `what` names the item, the ask, or the cause. `since` is ISO 8601.
 */
export type ThreadAttention = HarnessAttention;

/**
 * An agent instance of a thread: its handle, its kind, the id of its own thread, its state, and its generation, the
 * count of its reports. The state is `idle`, `working`, or `asking` (its turn waits for the answer of the parent).
 */
export type AgentInstance = InstanceView;

/** The body of `GET {T}/agents`: the agent instances of the thread, in the order of the kind and the key. One page holds the list. */
export type AgentList = ListEnvelope<"agents", AgentInstance>;

/** The body of `GET {A}/threads`: the most recently active first. */
export type ThreadList = ListEnvelope<"threads", ListedThreadSummary>;

/** The body of `PATCH {T}`. The server trims the title, and refuses a blank one. */
export type UpdateThreadRequest = {
    title: string;
};

/** The body of `DELETE {T}`. The archive keeps each row and each message. */
export type DeletedThread = {
    deleted: true;
};

/** The body of `POST {T}/purge`: keep or remove the report page folders of each erased thread. */
export type PurgeThreadRequest = {
    files: "keep" | "remove";
};

/**
 * What became of the report page folders of the erased threads. A folder that stayed is not a failed purge,
 * because the rows are gone. `unlocatable`: the workspace of the analysis did not resolve. `stayed` names each
 * folder that is still on disk, and its list is empty when an id gave no safe folder name.
 */
export type ReportPageFate = { kind: "kept" } | { kind: "removed" } | { kind: "unlocatable" } | { kind: "stayed"; dirs: string[] };

/** The body of `POST {T}/purge`. */
export type PurgedThread = {
    /** The id of each erased thread: the named one and each descendant. */
    purged: string[];
    pages: ReportPageFate;
};

/** The turns in a page of `GET {T}/messages` when the request sends no `limit`, or a `limit` that is not a positive integer. */
export const DEFAULT_TRANSCRIPT_TURNS = 20;

/** The largest `limit` of `GET {T}/messages`. A larger request gets this many turns. */
export const MAX_TRANSCRIPT_TURNS = 100;

/** The query of `GET {T}/messages`. Each key is optional: no `before` asks for the newest page. */
export type MessagePageQuery = {
    /** The `before` of an earlier page of the same thread. A client sends it back as it got it. */
    before?: string;
    /** The most turns in the page. */
    limit?: number;
};

/**
 * The body of `GET {T}/messages`: one page of the transcript, whole turns, newest page first. `page` is 0 and
 * `perPage` is the limit that the server applied. `hasMore` is true when `before` is not `null`.
 */
export type MessageList = Omit<ListEnvelope<"messages", ChatMessage>, "total"> & {
    /** The count of the turns in this page. It is not the count of the turns of the thread, which the server does not read. */
    total: number;
    /** The cursor of the next older page, as an opaque string. `null` when this page holds the start of the session. */
    before: string | null;
    /**
     * The cursor of the stream of the thread, read before the newest page, for `Last-Event-ID`: the stream then gives
     * what came after the page. `null` on an older page.
     */
    cursor: string | null;
};

/** The body of `POST {T}/chat`. The client mints `messageId`, thus a send again of the same message changes nothing. */
export type SendMessageRequest = {
    messageId: string;
    message: string;
};

/**
 * What became of a message. `started`: the message opened the turn `turnId`. `queued`: the message is in the inbox of
 * the thread, and the turn `turnId` that runs takes it at its next step boundary.
 */
export type MessageDisposition = "started" | "queued";

/** The 202 body of `POST {T}/chat`. The frames of the turn come on the stream of the thread, not on this response. */
export type SendMessageResponse = {
    messageId: string;
    turnId: string;
    disposition: MessageDisposition;
};

/** The state of a turn. Each status except `running` is final. */
export type TurnStatus = "running" | "done" | "filtered" | "aborted" | "failed";

/** The credential state of the model proxy, read after a failed turn in `cliproxy` mode. */
export type CredentialVerdictView = { kind: "login_dead" } | { kind: "rate_limited"; retryAt: string } | { kind: "unknown" };

/** Why a turn did not answer. */
export type TurnFailure = {
    /** One line for a person, with the remedy when the server knows one. */
    message: string;
    /** A stable code, for example `content_filter`. */
    reason?: string;
    /** The detail lines of the cause, for a details view. */
    detailLines: string[];
    /** The provider refused the credential. `envVar` names the key variable of a `direct` connection. */
    auth?: { provider: string; envVar?: string };
    credential?: CredentialVerdictView;
};

/** One turn, as the turn registry of the server holds it. */
export type TurnSummary = {
    turnId: string;
    threadId: string;
    analysisId: string;
    status: TurnStatus;
    startedAt: string;
    endedAt?: string;
    durationMs?: number;
    /** True when the opening of the turn landed on the thread, thus a retract has a turn to remove. */
    opened?: boolean;
    turnUsage?: TokenUsageRollup;
    /** The final assistant text of a turn that ended, for a client that saw no text stream. */
    fallbackText?: string;
    /** True when some rows of the turn or its close did not land. */
    storeFailed?: boolean;
    /** Set for a `failed` and for a `filtered` turn. */
    failure?: TurnFailure;
};

/** The body of `GET {T}/turns`: the turns that run, then the ended turns that the server still holds, newest first. */
export type TurnList = ListEnvelope<"turns", TurnSummary>;

/** The body of `POST {T}/turns/:turnId/abort`. */
export type AbortTurnResponse = {
    turnId: string;
    outcome: "aborting" | "already_ended";
};

/**
 * The body of `POST {T}/turns/:turnId/interrupt`. `interrupted`: the model request of the turn stops, and the turn takes
 * the queued messages now. `sent`: a different process runs the turn, and the stream of the thread shows the result.
 * `no_request`: the turn runs no model request now, and it takes them at its next boundary. `not_found`: the turn
 * ended, or a different turn holds the thread.
 */
export type InterruptTurnResponse = {
    turnId: string;
    outcome: "interrupted" | "sent" | "no_request" | "not_found";
};

/** The body of `POST {T}/retract`. With `ifOrphan`, the server removes the tail turn only when it has no assistant row. */
export type RetractRequest = {
    ifOrphan?: boolean;
};

/** The body of `POST {T}/retract`. `not-orphaned`: the tail turn has an answer, thus `ifOrphan` removed nothing. */
export type RetractResponse = { kind: "retracted"; messages: number } | { kind: "empty-thread" } | { kind: "no-user-turn" } | { kind: "not-orphaned" };

/** The body of `POST {A}/asks/:askId/answer`: the harness `AskReply`. A reject feedback has a maximum of 2000 characters. */
export type AskReply = HarnessAskReply;

/** A pending ask: the harness `PendingAsk`. Its `createdAt` is ISO 8601. */
export type PendingAsk = HarnessPendingAsk;

/** The body of `GET {A}/asks`: the pending asks of the analysis, oldest first. */
export type AskList = ListEnvelope<"asks", PendingAsk>;

/** The body of `POST {A}/asks/:askId/answer`. */
export type AnswerAskResponse = {
    applied: true;
};

/** The body of `POST {A}/report-sessions/:threadId/access`: a URL that opens the page of a report session. */
export type ReportSessionAccess = {
    /** `{base}/report-sessions/{analysisId}/{threadId}/index.html?t={token}`. The token is in the URL, thus a client keeps the URL out of a log. */
    url: string;
    /** When the grant behind `url` ends, ISO 8601. */
    expiresAt: string;
};

/** The events of a thread with no cursor: the harness `ThreadEvent`, one variant at a time. */
type ThreadEventBody = ThreadEvent extends infer E ? (E extends unknown ? Omit<E, "cursor"> : never) : never;

/**
 * One event of `GET {T}/stream`: the harness `ThreadEvent`, with its cursor as the opaque text that the SSE `id` of
 * the event also carries. A client sends the text back as `Last-Event-ID`, and the stream continues after the event.
 */
export type ThreadStreamEvent = ThreadEventBody & { cursor: string };

/** A background call of a thread: the harness `BackgroundItem`. The times are ISO 8601. */
export type BackgroundItem = HarnessBackgroundItem;

/**
 * The body of `GET {T}/background`: the running calls of the thread, then the calls that ended in the last 24 hours. The
 * harness caps the list at 50 items, thus one page holds the whole list.
 */
export type BackgroundList = ListEnvelope<"items", BackgroundItem>;

/** The delivery state of a message in an `item` event of the stream of a thread. */
export type ThreadItemState = ItemDelivery;

/** What started a turn, in a `turn-started` event of the stream of a thread. */
export type ThreadTurnOrigin = Extract<ThreadEvent, { type: "turn-started" }>["origin"];

/** How a turn ended, in a `turn-ended` event of the stream of a thread. */
export type ThreadTurnOutcome = HarnessTurnOutcome;

/**
 * The body of `DELETE {T}/inbox/:messageId`. `withdrawn`: the message left the inbox, and no turn reads it. `not_new`:
 * a turn took the message already, or a stop withdrew it. `not_found`: the thread holds no message with this id.
 */
export type WithdrawResponse = { kind: "withdrawn" | "not_new" | "not_found" };
