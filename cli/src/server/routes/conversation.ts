import { join } from "node:path";

import { Hono, type Context } from "hono";
import { ok, Result, ResultAsync } from "neverthrow";
import { z } from "zod";
import {
    createThreadHistory,
    createThreadStore,
    deleteSessionArtifactsUnder,
    decodeThreadCursor,
    encodeThreadCursor,
    reportSessionDir,
    storedMessagesToChat,
    type AskGateway,
    type ChatTurns,
    type DbError,
    type LoadPageOptions,
    type PendingAsk,
    type Pool,
    type ReportPageState,
    type Thread,
    type ThreadCursor,
    type ThreadStore,
    type TurnPage,
    type WorkSurface,
} from "@inflexa-ai/harness";

import {
    DEFAULT_TRANSCRIPT_TURNS,
    MAX_TRANSCRIPT_TURNS,
    type AbortTurnResponse,
    type AgentList,
    type AnswerAskResponse,
    type AskList,
    type BackgroundList,
    type CredentialVerdictView,
    type DeletedThread,
    type InterruptTurnResponse,
    type MessageList,
    type PurgedThread,
    type ReportPageFate,
    type RetractResponse,
    type SendMessageResponse,
    type ThreadList,
    type ThreadAttention,
    type ReportPageSummary,
    type ThreadSummary,
    type ThreadType,
    type WithdrawResponse,
    type TurnFailure,
    type TurnList,
    type TurnSummary,
} from "../../api/conversation.ts";
import type { Querier } from "@inflexa-ai/harness/state/db.js";

import { findAnalysesByRef } from "../../db/primary_query.ts";
import { causeDetailLines, describeCause } from "../../lib/cause.ts";
import { rmResultAsync, type FsError } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { isAsciiDigits } from "../../lib/text.ts";
import { noteAnalysisActivity } from "../../modules/analysis/activity.ts";
import { locateExistingOutputDir } from "../../modules/analysis/output.ts";
import type { ModelAuthConfig } from "../../lib/config.ts";
import { resolveModelConnection } from "../../modules/harness/config.ts";
import {
    buildChatSession,
    healTailOrphan,
    retractTailTurn,
    runChatTurn,
    turnSpend,
    type RunChatTurnArgs,
    type TurnOutcome,
} from "../../modules/harness/turn.ts";
import { readCredentialVerdict, type CredentialStateError, type CredentialVerdict } from "../../modules/infra/credential_state.ts";
import { MODEL_API_KEY_VAR, providerKindForSlug } from "../../modules/infra/setup.ts";
import { startPendingFlushChild } from "../../modules/libs/store.ts";
import { lockProjectOfAnalysis } from "../../modules/project/project.ts";
import type { ServerBoot } from "../boot.ts";
import { listLiveTurns, type LiveTurn } from "../durable_work.ts";
import {
    apiError,
    DEFAULT_SSE_OPTS,
    internalError,
    listEnvelope,
    parseCount,
    parsePage,
    readBody,
    requireRuntime,
    sseResponse,
    type ServerEnv,
    type SseOpts,
} from "../http.ts";
import {
    abortTurn,
    endTurn,
    findTurn,
    holdOpening,
    listThreadTurns,
    newTurnsRefused,
    runningTurnsByThread,
    startTurn,
    whenTurnEnds,
    type TurnEnding,
} from "../turns.ts";

/**
 * Where the page files of an analysis live, or why the server cannot name them. An analysis whose workspace
 * tree was never written holds no page folder (`absent`). A tree that the server cannot locate can hold one.
 */
export type WorkspaceRootLookup = { readonly kind: "root"; readonly root: string } | { readonly kind: "absent" } | { readonly kind: "unlocatable" };

/**
 * The part of the runtime handle that the conversation routes read. `P` is the type of the pool: the routes only give
 * it to the reads of {@link ConversationRouteOpts}, thus a test gives a small value for `P`.
 */
export type ConversationRuntime<P = Pool> = {
    readonly pool: P;
    readonly chatTurns: ChatTurns;
    readonly askGateway: AskGateway;
    readonly work: Pick<WorkSurface, "attention">;
};

/** What the conversation routes are built from. Tests replace each one, because no cli test reaches Postgres or a model. */
export type ConversationRouteOpts<P = Pool> = {
    /** The thread store over the pool. Real: `createThreadStore`. */
    readonly threads: (pool: P) => ThreadStore;
    /** One page of the turns of a thread, newest page first, for the transcript. Real: `createThreadHistory(pool).loadPage`. */
    readonly loadPage: (pool: P, threadId: string, options: LoadPageOptions) => ResultAsync<TurnPage, DbError>;
    /** Remove the tail turn. With `ifOrphan`, only a tail turn with no assistant row. Real: `retractTailTurn`, `healTailOrphan`. */
    readonly retract: (pool: P, threadId: string, ifOrphan: boolean) => ResultAsync<RetractResponse, DbError>;
    /** The analysis of a thread, archived or live, or `null` when no row has the id. Real: one primary-key read. */
    readonly threadAnalysisId: (pool: P, threadId: string) => ResultAsync<string | null, DbError>;
    /**
     * The turn that holds the thread of the analysis, or `null` when no turn holds it. The open of a turn claims its
     * thread, and the end of the turn releases it. Thus the holder is a turn of the thread that runs or waits in a
     * pause, also a turn that a recovery runs and the registry does not hold. Real: one primary-key read.
     */
    readonly activeTurnId: (pool: P, analysisId: string, threadId: string) => ResultAsync<string | null, DbError>;
    /** The turn of each thread of the list whose durable workflow is live. Real: `listLiveTurns`. */
    readonly liveTurns: (pool: P, threadIds: readonly string[]) => ResultAsync<LiveTurn[], unknown>;
    /** One chat turn. Real: `runChatTurn` of `modules/harness/turn.ts`. */
    readonly runTurn: (args: RunChatTurnArgs) => Promise<TurnOutcome>;
    /** The model connection, for the remedy of a failed turn. Real: `resolveModelConnection`. */
    readonly connection: () => RemedyConnection;
    /** The credential state of the proxy after a failed `cliproxy` turn. Real: `readCredentialVerdict`. */
    readonly readCredentialVerdict: () => Promise<Result<CredentialVerdict, CredentialStateError>>;
    /** The sweep of the queued package adds at the end of each turn. Real: `startPendingFlushChild`. */
    readonly flushPendingAdds: () => void;
    /** The workspace root of an analysis. Real: `locateExistingOutputDir` over the analysis row. */
    readonly workspaceRoot: (analysisId: string) => Promise<WorkspaceRootLookup>;
    /** Remove one report page folder by force. Ok when the folder is gone. Real: `rmResultAsync`. */
    readonly removeDir: (dir: string) => ResultAsync<void, FsError>;
    /** Delete the ledger rows of the session files under the removed folders, analysis-relative. Real: the harness function of the same name. */
    readonly deleteSessionArtifactsUnder: (pool: P, analysisId: string, dirs: readonly string[]) => ResultAsync<void, DbError>;
    readonly sse: SseOpts;
};

/** The members of {@link ConversationRouteOpts} that read no pool. */
type TurnOpts = Pick<ConversationRouteOpts, "runTurn" | "connection" | "readCredentialVerdict" | "flushPendingAdds" | "workspaceRoot" | "removeDir" | "sse">;

/** The production {@link ConversationRouteOpts}. */
export const DEFAULT_CONVERSATION_ROUTE_OPTS: ConversationRouteOpts = {
    threads: createThreadStore,
    loadPage: (pool, threadId, options) => createThreadHistory(pool).loadPage(threadId, options),
    retract: (pool, threadId, ifOrphan) => (ifOrphan ? healTailOrphan(pool, threadId) : retractTailTurn(pool, threadId)),
    threadAnalysisId,
    activeTurnId,
    liveTurns: listLiveTurns,
    runTurn: (args) => runChatTurn(args),
    connection: resolveModelConnection,
    readCredentialVerdict,
    flushPendingAdds: () => void startPendingFlushChild(),
    workspaceRoot,
    removeDir: (dir) => rmResultAsync(dir, "remove a report page folder"),
    deleteSessionArtifactsUnder,
    sse: DEFAULT_SSE_OPTS,
};

/** The thread types of an agent instance. A person sends no message to such a thread. */
const AGENT_THREAD_TYPES: ReadonlySet<ThreadType> = new Set<ThreadType>(["planner", "analogy"]);

/** The cursor before the first event of a thread. */
const THREAD_START: ThreadCursor = { turnId: null, frameOffset: -1, frameIndex: -1, shownChars: 0, itemSeq: 0, callSeq: 0, partSeq: 0 };

/** The body of `POST {T}/chat`. Both values must be non-empty. */
const chatBody = z.object({ messageId: z.string().min(1), message: z.string().min(1) });

/**
 * The longest wait of `GET {T}/turns/:turnId?wait=end`. The registry records the end a moment after the harness ends
 * the turn, thus a client that saw the end waits a short time. A longer wait stays below the idle timeout of `Bun.serve`.
 */
const TURN_END_WAIT_MS = 5_000;

/** The body of `PATCH {T}`. */
const updateThreadBody = z.object({ title: z.string() });

/**
 * The query of `GET {T}/messages` that needs a form check. `before` is decimal digits whose number is a safe
 * integer, which is what the store compares a turn start against. The empty string has no digits, thus the
 * digit test refuses it.
 */
const transcriptQuery = z.object({
    before: z
        .string()
        .refine(isAsciiDigits, "must be a decimal integer")
        .refine((value) => Number.isSafeInteger(Number(value)), "must be a safe integer")
        .optional(),
});

/** The body of `POST {T}/purge`. */
const purgeThreadBody = z.object({ files: z.enum(["keep", "remove"]) });

/** The body of `POST {T}/retract`. */
const retractBody = z.object({ ifOrphan: z.boolean().optional() });

/** The body of `POST {A}/asks/:askId/answer`: an `AskReply`. The feedback limit is the Cortex limit. */
const askReplyBody = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("once") }),
    z.object({ kind: z.literal("always") }),
    z.object({ kind: z.literal("reject"), feedback: z.string().max(2000).optional() }),
]);

/**
 * The routes of draft 2.3 under `/api/v1/analyses`: the threads, the chat turn and the turn registry, and
 * the asks. The thread, chat, and ask routes read Postgres through the runtime, thus they wait for the boot.
 * The summary of one turn reads the registry of this process only. The running turn of a thread, the list of the
 * turns, and the stream and the abort of a turn also read the claim of the thread in Postgres, thus they reach a
 * turn that a recovery runs after a restart.
 */
export function conversationRoutes<P>(boot: ServerBoot<ConversationRuntime<P>>, opts: ConversationRouteOpts<P>): Hono<ServerEnv<ConversationRuntime<P>>> {
    const routes = new Hono<ServerEnv<ConversationRuntime<P>>>();
    const runtime = requireRuntime(boot);

    routes.get("/:analysisId/threads", runtime, async (c) => {
        const analysisId = c.req.param("analysisId");
        const type = c.req.query("type");
        if (type !== undefined && type !== "conversation" && type !== "report") {
            return apiError(c, "validation_error", "`type` must be `conversation` or `report`.", { fieldErrors: { type: ["must be conversation or report"] } });
        }
        const parentThreadId = c.req.query("parentThreadId");
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        // The two reads start together.
        const askRead = readPendingAsks(c.get("runtime").askGateway);
        const threadRead = opts.threads(c.get("runtime").pool).listThreads({
            analysisId,
            page: page.page,
            perPage: page.perPage,
            includeArchived: c.req.query("includeArchived") === "true",
            type,
            parentThreadId,
        });
        const attentionRead = readThreadAttention(c.get("runtime").work, [analysisId]);
        const listed = threadRead.andThen((result) =>
            opts
                .liveTurns(
                    c.get("runtime").pool,
                    result.threads.map((thread) => thread.threadId),
                )
                .map((live) => ({ result, live })),
        );
        return Result.combine(await Promise.all([askRead, listed, attentionRead])).match(
            ([pending, { result, live }, attention]) => {
                const activity = threadActivityOf(pending, runningTurnsOf(live), attention);
                return c.json<ThreadList>(
                    listEnvelope(
                        "threads",
                        result.threads.map((thread) => ({
                            ...toThreadSummary(thread, activity(thread.threadId)),
                            reportPage: toReportPageSummary(thread.reportPage),
                        })),
                        result.total,
                        page,
                    ),
                );
            },
            (e) => internalError(c, e, "list the threads"),
        );
    });

    routes.get("/:analysisId/threads/:threadId", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        // The two reads start together.
        const askRead = readPendingAsks(c.get("runtime").askGateway);
        const threadRead = liveThreadOf(opts.threads(c.get("runtime").pool), analysisId, threadId);
        const turnRead = opts.liveTurns(c.get("runtime").pool, [threadId]);
        const attentionRead = readThreadAttention(c.get("runtime").work, [analysisId]);
        return Result.combine(await Promise.all([askRead, threadRead, turnRead, attentionRead])).match(
            ([pending, thread, live, attention]) =>
                thread === null
                    ? threadNotFound(c)
                    : c.json(toThreadSummary(thread, threadActivityOf(pending, runningTurnsOf(live), attention)(thread.threadId))),
            (e) => internalError(c, e, "read a thread"),
        );
    });

    routes.patch("/:analysisId/threads/:threadId", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const body = await readBody(c, updateThreadBody);
        if (body.isErr()) return body.error;
        const title = body.value.title.trim();
        if (title === "") return apiError(c, "validation_error", "The title must not be blank.", { fieldErrors: { title: ["must not be blank"] } });
        const store = opts.threads(c.get("runtime").pool);
        // The ask, turn, and attention reads come first: a failed read gives 500 before the write, and the title stays.
        const asks = await readPendingAsks(c.get("runtime").askGateway);
        if (asks.isErr()) return internalError(c, asks.error, "rename a thread");
        const live = await opts.liveTurns(c.get("runtime").pool, [threadId]);
        if (live.isErr()) return internalError(c, live.error, "rename a thread");
        const attention = await readThreadAttention(c.get("runtime").work, [analysisId]);
        if (attention.isErr()) return internalError(c, attention.error, "rename a thread");
        const renamed = await liveThreadOf(store, analysisId, threadId).andThen((thread) =>
            thread === null ? ResultAsync.fromSafePromise<Thread | null, DbError>(Promise.resolve(null)) : store.updateTitle(threadId, title),
        );
        return renamed.match(
            (thread) =>
                thread === null
                    ? threadNotFound(c)
                    : c.json(toThreadSummary(thread, threadActivityOf(asks.value, runningTurnsOf(live.value), attention.value)(thread.threadId))),
            (e) => internalError(c, e, "rename a thread"),
        );
    });

    routes.delete("/:analysisId/threads/:threadId", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const store = opts.threads(c.get("runtime").pool);
        const archived = await liveThreadOf(store, analysisId, threadId).andThen((thread) =>
            thread === null ? ResultAsync.fromSafePromise<boolean, DbError>(Promise.resolve(false)) : store.archiveThread(threadId).map(() => true),
        );
        return archived.match(
            (done) => (done ? c.json<DeletedThread>({ deleted: true }) : threadNotFound(c)),
            (e) => internalError(c, e, "archive a thread"),
        );
    });

    routes.post("/:analysisId/threads/:threadId/restore", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const pool = c.get("runtime").pool;
        const store = opts.threads(pool);
        // The ask, turn, and attention reads come first: a failed read gives 500 before the write, and the thread stays archived.
        const asks = await readPendingAsks(c.get("runtime").askGateway);
        if (asks.isErr()) return internalError(c, asks.error, "restore a thread");
        const live = await opts.liveTurns(pool, [threadId]);
        if (live.isErr()) return internalError(c, live.error, "restore a thread");
        const attention = await readThreadAttention(c.get("runtime").work, [analysisId]);
        if (attention.isErr()) return internalError(c, attention.error, "restore a thread");
        // The live read cannot see an archived row, thus the scope comes from a read that can.
        const restored = await opts
            .threadAnalysisId(pool, threadId)
            .andThen((owner) =>
                owner !== analysisId
                    ? ResultAsync.fromSafePromise<Thread | null, DbError>(Promise.resolve(null))
                    : store.unarchiveThread(threadId).andThen(() => store.getThread(threadId)),
            );
        return restored.match(
            (thread) =>
                thread === null
                    ? threadNotFound(c)
                    : c.json(toThreadSummary(thread, threadActivityOf(asks.value, runningTurnsOf(live.value), attention.value)(thread.threadId))),
            (e) => internalError(c, e, "restore a thread"),
        );
    });

    routes.post("/:analysisId/threads/:threadId/purge", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const body = await readBody(c, purgeThreadBody);
        if (body.isErr()) return body.error;
        const store = opts.threads(c.get("runtime").pool);
        const purged = await liveThreadOf(store, analysisId, threadId).andThen((thread) =>
            thread === null ? ResultAsync.fromSafePromise<readonly string[] | null, DbError>(Promise.resolve(null)) : store.purgeThread(threadId),
        );
        if (purged.isErr()) return internalError(c, purged.error, "purge a thread");
        if (purged.value === null) return threadNotFound(c);
        const erased = [...purged.value];
        const pages = await reclaimReportPages(analysisId, erased, body.value.files, opts, (dirs) =>
            opts.deleteSessionArtifactsUnder(c.get("runtime").pool, analysisId, dirs),
        );
        return c.json<PurgedThread>({ purged: erased, pages });
    });

    routes.get("/:analysisId/threads/:threadId/messages", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const pool = c.get("runtime").pool;
        // The cursor is checked before any read, thus a bad cursor costs the store nothing.
        const query = transcriptQuery.safeParse({ before: c.req.query("before") });
        if (!query.success) return apiError(c, "validation_error", "`before` must be the cursor of an earlier page.", z.flattenError(query.error));
        const limit = parseCount(c.req.query("limit"), DEFAULT_TRANSCRIPT_TURNS, MAX_TRANSCRIPT_TURNS);
        const options: LoadPageOptions = query.data.before === undefined ? { limit } : { before: Number(query.data.before), limit };
        // The cursor of the newest page is read before the page: an event after it can repeat what the page holds, and a
        // client keys each message by its id, thus no event is lost and a repeat changes nothing.
        let cursor: string | null = null;
        if (query.data.before === undefined) {
            const read = await ResultAsync.fromPromise(c.get("runtime").chatTurns.threadCursor(threadId), (cause) => cause);
            if (read.isErr()) return internalError(c, read.error, "read the cursor of the thread");
            cursor = encodeThreadCursor(read.value);
        }
        const page = await liveThreadOf(opts.threads(pool), analysisId, threadId).andThen((thread) =>
            thread === null ? ResultAsync.fromSafePromise<TurnPage | null, DbError>(Promise.resolve(null)) : opts.loadPage(pool, threadId, options),
        );
        return page.match(
            (loaded) => {
                if (loaded === null) return threadNotFound(c);
                // Not `listEnvelope`: it derives `hasMore` from a total over the thread, which this read never counts.
                return c.json<MessageList>({
                    messages: storedMessagesToChat(loaded.turns.flat()),
                    total: loaded.turns.length,
                    page: 0,
                    perPage: limit,
                    hasMore: loaded.before !== null,
                    before: loaded.before === null ? null : String(loaded.before),
                    cursor,
                });
            },
            (e) => internalError(c, e, "read the transcript"),
        );
    });

    routes.post("/:analysisId/threads/:threadId/retract", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const body = await readBody(c, retractBody);
        if (body.isErr()) return body.error;
        const pool = c.get("runtime").pool;
        const retracted = await liveThreadOf(opts.threads(pool), analysisId, threadId).andThen((thread) =>
            thread === null
                ? ResultAsync.fromSafePromise<RetractResponse | null, DbError>(Promise.resolve(null))
                : opts.retract(pool, threadId, body.value.ifOrphan === true),
        );
        return retracted.match(
            (outcome) => (outcome === null ? threadNotFound(c) : c.json<RetractResponse>(outcome)),
            (e) => internalError(c, e, "retract the tail turn"),
        );
    });

    routes.get("/:analysisId/threads/:threadId/turns", async (c) => {
        const { analysisId, threadId } = c.req.param();
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const held = listThreadTurns(analysisId, threadId);
        // The read of the claim needs the pool of the runtime. Before the boot, the registry is the whole list.
        const harness = boot.runtime();
        const live = harness === null ? ok<LiveTurn[], unknown>([]) : await opts.liveTurns(harness.pool, [threadId]);
        if (live.isErr()) return internalError(c, live.error, "list the turns");
        const recovered = live.value
            .filter((turn) => turn.analysisId === analysisId && !held.some((summary) => summary.turnId === turn.turnId))
            .map((turn): TurnSummary => ({ ...turn, status: "running" }));
        const turns = [...recovered, ...held];
        const start = page.page * page.perPage;
        return c.json<TurnList>(listEnvelope("turns", turns.slice(start, start + page.perPage), turns.length, page));
    });

    routes.get("/:analysisId/threads/:threadId/turns/:turnId", async (c) => {
        const { analysisId, threadId, turnId } = c.req.param();
        if (c.req.query("wait") === "end") await whenTurnEnds(turnId, TURN_END_WAIT_MS);
        const turn = findTurn(turnId);
        if (turn === null || turn.analysisId !== analysisId || turn.threadId !== threadId) return turnNotFound(c);
        return c.json(turn);
    });

    routes.get("/:analysisId/threads/:threadId/stream", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const from = c.req.query("from");
        if (from !== undefined && from !== "start") {
            return apiError(c, "validation_error", "`from` must be `start`.", { fieldErrors: { from: ["must be start"] } });
        }
        const lastId = c.req.header("Last-Event-ID");
        const resumed = lastId === undefined || lastId === "" ? undefined : decodeThreadCursor(lastId);
        if (lastId !== undefined && lastId !== "" && resumed === undefined) {
            return apiError(c, "validation_error", "`Last-Event-ID` is not a cursor of this stream.");
        }
        // A cursor before each event: the read gives each item, each call, and each turn of the thread from its first.
        // The stored display of an agent instance holds no message, thus its stream is the one source of its conversation.
        const after = resumed ?? (from === "start" ? THREAD_START : undefined);
        const pool = c.get("runtime").pool;
        // A thread with no row is a new conversation, whose first message makes the row.
        const known = await threadOfAnalysis(pool, analysisId, threadId, opts);
        if (known.isErr()) return internalError(c, known.error, "read the thread");
        if (known.value === "gone") return threadNotFound(c);
        const chatTurns = c.get("runtime").chatTurns;
        return sseResponse(async (writer) => {
            const read = after === undefined ? { signal: writer.signal } : { after, signal: writer.signal };
            for await (const event of chatTurns.readThread(threadId, read)) {
                if (writer.signal.aborted) return;
                const { cursor, ...body } = event;
                const id = encodeThreadCursor(cursor);
                writer.send({ ...body, cursor: id }, id);
            }
        }, opts.sse);
    });

    routes.get("/:analysisId/threads/:threadId/agents", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const runtimeHandle = c.get("runtime");
        const known = await threadOfAnalysis(runtimeHandle.pool, analysisId, threadId, opts);
        if (known.isErr()) return internalError(c, known.error, "read the thread");
        if (known.value === "gone") return threadNotFound(c);
        // A thread with no row has no instance yet.
        if (known.value === "absent") return c.json<AgentList>(listEnvelope("agents", [], 0, { page: 0, perPage: 0 }));
        const agents = await ResultAsync.fromPromise(runtimeHandle.chatTurns.instancesOf(threadId), (cause) => cause);
        return agents.match(
            // A thread has at most one instance of each kind and key, thus one page holds the whole list.
            (list) => c.json<AgentList>(listEnvelope("agents", list, list.length, { page: 0, perPage: list.length })),
            (cause) => internalError(c, cause, "list the agent instances"),
        );
    });

    routes.delete("/:analysisId/threads/:threadId/inbox/:messageId", runtime, async (c) => {
        const { analysisId, threadId, messageId } = c.req.param();
        const runtimeHandle = c.get("runtime");
        const known = await threadOfAnalysis(runtimeHandle.pool, analysisId, threadId, opts);
        if (known.isErr()) return internalError(c, known.error, "read the thread");
        if (known.value === "gone") return threadNotFound(c);
        const withdrawn = await ResultAsync.fromPromise(runtimeHandle.chatTurns.withdraw(threadId, messageId), (cause) => cause);
        return withdrawn.match(
            (outcome) => c.json<WithdrawResponse>({ kind: outcome.kind }),
            (cause) => internalError(c, cause, "withdraw a message"),
        );
    });

    routes.get("/:analysisId/threads/:threadId/background", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const runtimeHandle = c.get("runtime");
        const known = await threadOfAnalysis(runtimeHandle.pool, analysisId, threadId, opts);
        if (known.isErr()) return internalError(c, known.error, "read the thread");
        if (known.value === "gone") return threadNotFound(c);
        const items = await ResultAsync.fromPromise(runtimeHandle.chatTurns.backgroundOf(threadId), (cause) => cause);
        return items.match(
            // The harness caps the list at 50 items, thus one page holds the whole list.
            (list) => c.json<BackgroundList>(listEnvelope("items", list, list.length, { page: 0, perPage: list.length })),
            (cause) => internalError(c, cause, "list the background calls"),
        );
    });

    routes.post("/:analysisId/threads/:threadId/turns/:turnId/abort", async (c) => {
        const { analysisId, threadId, turnId } = c.req.param();
        const turn = findTurn(turnId);
        if (turn !== null) {
            if (turn.analysisId !== analysisId || turn.threadId !== threadId) return turnNotFound(c);
            const outcome = abortTurn(turnId);
            // The registry dropped the turn between the read and the abort, thus the turn ended.
            return c.json<AbortTurnResponse>({ turnId, outcome: outcome ?? "already_ended" });
        }
        // A turn that the registry does not hold, for example a paused turn that a recovery runs after a restart. Only
        // the harness can stop it, thus this branch needs the runtime, and a server with none knows no such turn.
        const harness = boot.runtime();
        if (harness === null) return turnNotFound(c);
        const holder = await opts.activeTurnId(harness.pool, analysisId, threadId);
        if (holder.isErr()) return internalError(c, holder.error, "read the turn of a thread");
        if (holder.value !== turnId) return turnNotFound(c);
        const stopped = await ResultAsync.fromPromise(harness.chatTurns.stop(turnId), (cause) => cause);
        if (stopped.isErr()) return internalError(c, stopped.error, "stop a chat turn");
        return c.json<AbortTurnResponse>({ turnId, outcome: "aborting" });
    });

    routes.post("/:analysisId/threads/:threadId/turns/:turnId/interrupt", runtime, async (c) => {
        const { analysisId, threadId, turnId } = c.req.param();
        const harness = c.get("runtime");
        const holder = await opts.activeTurnId(harness.pool, analysisId, threadId);
        if (holder.isErr()) return internalError(c, holder.error, "read the turn of a thread");
        // The turn can end between the offer of the client and the key: that is an outcome, not a fault.
        if (holder.value !== turnId) return c.json<InterruptTurnResponse>({ turnId, outcome: "not_found" });
        const interrupted = await ResultAsync.fromPromise(harness.chatTurns.interrupt(turnId), (cause) => cause);
        return interrupted.match(
            // A different process runs the turn: the signal went out, and the stream of the thread shows the result.
            (outcome) => c.json<InterruptTurnResponse>({ turnId, outcome: outcome.kind }, outcome.kind === "sent" ? 202 : 200),
            (cause) => internalError(c, cause, "interrupt a chat turn"),
        );
    });

    routes.post("/:analysisId/threads/:threadId/chat", runtime, async (c) => {
        const { analysisId, threadId } = c.req.param();
        const body = await readBody(c, chatBody);
        if (body.isErr()) return body.error;
        // Only the chat agent of the parent sends to an agent instance, through its tools.
        const thread = await opts.threads(c.get("runtime").pool).getThread(threadId);
        if (thread.isErr()) return internalError(c, thread.error, "read the thread");
        if (thread.value !== null && thread.value.analysisId === analysisId && AGENT_THREAD_TYPES.has(thread.value.threadType)) {
            return apiError(c, "agent_thread", "The thread belongs to an agent instance. Only the chat agent of its conversation sends to it.");
        }
        return openChatTurn(c, analysisId, threadId, body.value, opts);
    });

    routes.get("/:analysisId/asks", runtime, async (c) => {
        const analysisId = c.req.param("analysisId");
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const pending = await readPendingAsks(c.get("runtime").askGateway);
        return pending.match(
            (asks) => {
                // The gateway gives each pending ask of the ledger. The set is small, because each pending ask
                // holds a chat turn or a sandbox step open, thus the filter runs here, as in Cortex.
                const ofAnalysis = asks.filter((ask) => ask.analysisId === analysisId);
                const start = page.page * page.perPage;
                return c.json<AskList>(listEnvelope("asks", ofAnalysis.slice(start, start + page.perPage), ofAnalysis.length, page));
            },
            (cause) => internalError(c, cause, "list the pending asks"),
        );
    });

    routes.post("/:analysisId/asks/:askId/answer", runtime, async (c) => {
        const { analysisId, askId } = c.req.param();
        const body = await readBody(c, askReplyBody);
        if (body.isErr()) return body.error;
        const { askGateway: gateway, chatTurns } = c.get("runtime");
        const answered = await ResultAsync.fromPromise(gateway.pending(), (cause) => cause).andThen((pending) => {
            // An ask of a different analysis is absent for this one. A terminal ask is not in the pending set,
            // thus the gateway answers it with its own outcome.
            const scoped = pending.find((ask) => ask.id === askId);
            if (scoped !== undefined && scoped.analysisId !== analysisId)
                return ResultAsync.fromSafePromise<"not_found", unknown>(Promise.resolve("not_found"));
            // The turn that waits for the ask gets the answer through the harness, in the process that runs it.
            return ResultAsync.fromPromise(chatTurns.answer(askId, body.value), (cause) => cause);
        });
        return answered.match(
            (outcome) => {
                switch (outcome) {
                    case "applied":
                        noteAnalysisActivity(analysisId, Date.now());
                        return c.json<AnswerAskResponse>({ applied: true });
                    case "not_found":
                        return apiError(c, "not_found", "Ask not found.");
                    case "already_terminal":
                        return apiError(c, "conflict", "The ask is already answered.");
                    default: {
                        const exhaustive: never = outcome;
                        throw new Error(`unhandled answer outcome: ${JSON.stringify(exhaustive)}`);
                    }
                }
            },
            (cause) => internalError(c, cause, "answer an ask"),
        );
    });

    return routes;
}

/**
 * Open one chat turn for a message, and answer 202 with the disposition. The turn runs apart from the request, and
 * the end of the turn always reaches the registry. A client reads the frames from the stream of the thread.
 *
 * The answer goes out when the turn is open, or when the harness put the message into the inbox of a turn that
 * runs. A refusal comes before that moment, thus it is a JSON error: 404 for a thread of a different analysis, and
 * 500 for `prepare_failed` and `agent_unresolved`.
 */
async function openChatTurn<R extends Pick<ConversationRuntime, "chatTurns">>(
    c: Context<ServerEnv<R>>,
    analysisId: string,
    threadId: string,
    body: z.infer<typeof chatBody>,
    opts: TurnOpts,
): Promise<Response> {
    // No `await` between this test and the hold, thus a stop that starts after the test waits for this turn.
    if (newTurnsRefused())
        return apiError(c, "draining", "The Inflexa server is stopping and starts no new chat turn. Send the message again after it starts again.");
    const releaseOpening = holdOpening();
    // The lock of the project holds until the turn opened or ended (project-view): a move of the analysis cannot pass
    // between the read of its project and the start of the work.
    const held = await lockProjectOfAnalysis(analysisId);
    if (held.isErr() || held.value === null) {
        releaseOpening();
        return held.isErr() ? internalError(c, held.error, "lock the project of the analysis") : apiError(c, "not_found", "Analysis not found.");
    }
    const { release: releaseProject, projectId } = held.value;
    const runtime = c.get("runtime");
    const controller = new AbortController();
    let markOpened: (turnId: string) => void = () => undefined;
    const opened = new Promise<string>((resolve) => {
        markOpened = resolve;
    });

    const settled = opts
        .runTurn({
            chatTurns: runtime.chatTurns,
            session: buildChatSession(analysisId, projectId, threadId),
            signal: controller.signal,
            analysisId,
            threadId,
            messageId: body.messageId,
            userInput: body.message,
            onOpened: (turnId) => {
                startTurn({ turnId, threadId, analysisId }, new Date(), controller);
                releaseOpening();
                markOpened(turnId);
            },
        })
        // The engine gives each failure as an outcome. A throw past it gives no sign that the opening landed.
        .catch((cause: unknown): TurnOutcome => ({ kind: "failed", opened: false, reason: describeCause(cause) }));

    const early = await Promise.race([opened, settled]);
    releaseProject();
    if (typeof early !== "string") {
        releaseOpening();
        if (early.kind !== "queued") return refusalOf(c, early);
        noteAnalysisActivity(analysisId, Date.now());
        return c.json<SendMessageResponse>({ messageId: body.messageId, turnId: early.turnId, disposition: "queued" }, 202);
    }
    const turnId = early;
    // A refused turn ran nothing, thus it is no activity.
    noteAnalysisActivity(analysisId, Date.now());
    void settled.then((outcome) => closeTurn(turnId, analysisId, outcome, opts));
    return c.json<SendMessageResponse>({ messageId: body.messageId, turnId, disposition: "started" }, 202);
}

/** The JSON refusal of a turn that ended before it opened. */
function refusalOf(c: Context, outcome: Exclude<TurnOutcome, { kind: "queued" }>): Response {
    switch (outcome.kind) {
        case "prepare_failed":
            return internalError(c, outcome.cause, "prepare the chat turn");
        case "thread_gone":
            return threadNotFound(c);
        case "not_thread_owner":
            return apiError(c, "forbidden", "Only the person who owns the thread writes into it.", { code: "not_thread_owner" });
        case "message_id_in_use":
            return apiError(c, "conflict", "The message id names a different message. Send the message with a new id.");
        case "agent_unresolved":
            return apiError(c, "internal_error", `No agent is registered for "${outcome.threadType}" threads in this build.`);
        case "ok":
        case "filtered":
        case "aborted":
        case "failed":
            // The engine opens each turn that runs, thus an outcome before the open is a failure of the open.
            return internalError(c, outcome.kind === "failed" ? new Error(outcome.reason) : null, "open the chat turn");
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled turn outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * End a turn that ran: record its summary in the registry, and start the sweep of the package adds that the turn
 * queued. A failure of this tail goes to the log only, because no client waits on a reply from it.
 */
async function closeTurn(turnId: string, analysisId: string, outcome: TurnOutcome, opts: TurnOpts): Promise<void> {
    const end = await ResultAsync.fromPromise(endingOf(outcome, opts), (cause) => cause);
    end.match(
        (ending) => endTurn(turnId, ending, new Date()),
        (cause) => {
            getLogger("server").error({ err: cause, turnId }, "could not record the end of a chat turn");
            endTurn(turnId, { status: "failed", failure: { message: "The server failed to record the end of the turn.", detailLines: [] } }, new Date());
        },
    );
    noteAnalysisActivity(analysisId, Date.now());
    // Each approved `store add` of the turn only queued its package. The sweep covers what the 10 s timer did
    // not take yet, thus no approved add outlives its turn unflushed. An empty queue starts nothing.
    opts.flushPendingAdds();
}

/** The summary fields of a turn that ran. */
async function endingOf(outcome: TurnOutcome, opts: TurnOpts): Promise<TurnEnding> {
    switch (outcome.kind) {
        case "ok":
            return {
                status: "done",
                opened: outcome.opened,
                fallbackText: outcome.fallbackText === "" ? undefined : outcome.fallbackText,
                ...turnSpend(outcome),
            };
        case "filtered": {
            // The endpoint's own word is the one detail of a refusal, thus the details view shows it.
            const cause = {
                type: "content_filter",
                rawFinishReason: outcome.rawFinishReason,
                message: "The model declined this request and stopped the turn.",
            };
            return {
                status: "filtered",
                opened: outcome.opened,
                fallbackText: outcome.fallbackText === "" ? undefined : outcome.fallbackText,
                ...turnSpend(outcome),
                failure: { message: cause.message, reason: "content_filter", detailLines: causeDetailLines(cause) },
            };
        }
        case "aborted":
            return { status: "aborted", opened: outcome.opened, ...turnSpend(outcome) };
        case "failed":
            return { status: "failed", opened: outcome.opened, ...turnSpend(outcome), failure: await failureOf(outcome, opts) };
        case "prepare_failed":
        case "thread_gone":
        case "not_thread_owner":
        case "agent_unresolved":
        case "message_id_in_use":
        case "queued":
            // A refusal that arrives after the turn opened is not possible, because the engine gives each
            // refusal before `onOpened`. A fake turn of a test can still give one, thus it ends as a failure.
            return { status: "failed", opened: false, failure: { message: `The turn did not start (${outcome.kind}).`, detailLines: [] } };
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled turn outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The failure of a turn, with the remedy when the server knows one. A refused credential has a remedy of its
 * own. A different failure in `cliproxy` mode asks the proxy for its credential state, because a dead login
 * and a rate limit both reach the harness as a retryable provider error, and only the proxy can tell them
 * apart. The read has its own timeout, thus it delays the end of the turn for a bounded time.
 */
async function failureOf(failed: { readonly reason: string; readonly code?: string }, opts: TurnOpts): Promise<TurnFailure> {
    const connection = opts.connection();
    // The turn workflow gives the scrubbed text of the failure and its code, and keeps the cause in its own log.
    const detailLines = [failed.reason];
    if (failed.code === "credential") return { ...credentialRemedy(connection), detailLines };
    const generic: TurnFailure = { message: `The turn failed: ${failed.reason}`, detailLines };
    if (connection.mode !== "cliproxy") return generic;
    const verdict = await opts.readCredentialVerdict();
    if (verdict.isErr()) {
        getLogger("server").debug({ reason: verdict.error.type }, "credential state unavailable");
        return generic;
    }
    const credential: CredentialVerdictView =
        verdict.value.kind === "rate_limited" ? { kind: "rate_limited", retryAt: verdict.value.retryAt.toISOString() } : { kind: verdict.value.kind };
    switch (verdict.value.kind) {
        case "login_dead":
            return { ...generic, message: deadLoginMessage(connection.provider), credential };
        case "rate_limited":
            return {
                ...generic,
                message: `${connection.provider} is rate-limiting this account — the proxy retries after ${verdict.value.retryAt.toLocaleTimeString()}. Try again then.`,
                credential,
            };
        case "unknown":
            return { ...generic, credential };
        default: {
            const exhaustive: never = verdict.value;
            throw new Error(`unhandled CredentialVerdict: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The facts of the saved connection that the remedy of a refused credential reads: the mode, the provider, and the credential source of a direct connection. */
export type RemedyConnection =
    { readonly mode: "cliproxy"; readonly provider: string } | { readonly mode: "direct"; readonly provider: string; readonly auth?: ModelAuthConfig };

/**
 * The remedy of a credential that the model endpoint refused, or that a turn did not have: the line for a person,
 * and the provider. A failed turn and a paused turn with the cause `credential` give the same remedy.
 */
export function credentialRemedy(connection: RemedyConnection): Pick<TurnFailure, "message" | "auth"> {
    if (connection.mode === "cliproxy") return { message: deadLoginMessage(connection.provider), auth: { provider: connection.provider } };
    const provider = connection.provider;
    const auth = connection.auth;
    switch (auth?.kind) {
        case undefined:
            return {
                // The server reads the key from its own environment at its boot, thus only a new server sees a new key.
                message: `The ${provider} endpoint rejected your API key — check ${MODEL_API_KEY_VAR}, then run \`inflexa server stop\`. The next \`inflexa\` command starts the server with the new key.`,
                auth: { provider, envVar: MODEL_API_KEY_VAR },
            };
        case "env":
            return {
                message: `The ${provider} endpoint rejected the token of ${auth.var} — check the variable, then run \`inflexa server stop\`. The next \`inflexa\` command starts the server with the new value.`,
                auth: { provider, envVar: auth.var },
            };
        case "command":
            // A refused token runs the command again, thus a fixed command applies at the next message.
            return {
                message: `The ${provider} endpoint rejected the token of the credential command — check that the command prints a valid token.`,
                auth: { provider },
            };
        case "stored":
            // A refused key reads the store again, thus a new key applies at the next message, with no restart.
            return { message: `The ${provider} endpoint rejected the stored key — give a new key in the settings of the AI connection.`, auth: { provider } };
        default: {
            const exhaustive: never = auth;
            throw new Error(`unhandled credential source: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The `cliproxy` remedy for a dead login: `inflexa up` signs in again and restarts the proxy, thus the server needs no restart. */
function deadLoginMessage(provider: string): string {
    const kind = providerKindForSlug(provider);
    const relogin = kind ? ` (or \`inflexa setup --provider ${kind}\`)` : "";
    return `Your ${provider} login has expired or been revoked — run \`inflexa up\` in a terminal to sign in again${relogin}.`;
}

/**
 * Where a thread stands for an analysis: `live`, `absent` (no row: a new conversation, whose first message makes the
 * row), or `gone` (archived, or of a different analysis).
 */
function threadOfAnalysis<P>(
    pool: P,
    analysisId: string,
    threadId: string,
    opts: Pick<ConversationRouteOpts<P>, "threads" | "threadAnalysisId">,
): ResultAsync<"live" | "absent" | "gone", DbError> {
    // The owner read sees an archived row, and the live read does not, thus the two tell an archive from an absence.
    return opts.threadAnalysisId(pool, threadId).andThen((owner) => {
        if (owner === null) return ResultAsync.fromSafePromise<"live" | "absent" | "gone", DbError>(Promise.resolve("absent"));
        if (owner !== analysisId) return ResultAsync.fromSafePromise<"live" | "absent" | "gone", DbError>(Promise.resolve("gone"));
        return liveThreadOf(opts.threads(pool), analysisId, threadId).map((thread) => (thread === null ? "gone" : "live"));
    });
}

/** The live thread of the analysis, or `null` when it is absent, archived, or of a different analysis. */
function liveThreadOf(store: ThreadStore, analysisId: string, threadId: string): ResultAsync<Thread | null, DbError> {
    return store.getThread(threadId).map((thread) => (thread !== null && thread.analysisId === analysisId ? thread : null));
}

function threadNotFound(c: Context): Response {
    return apiError(c, "not_found", "Thread not found.");
}

function turnNotFound(c: Context): Response {
    return apiError(c, "not_found", "Turn not found. The server keeps the newest ended turns only.");
}

/** The pending asks of the ledger, in one gateway call. The gateway rejects when the read fails. */
function readPendingAsks(gateway: AskGateway): ResultAsync<PendingAsk[], unknown> {
    return ResultAsync.fromPromise(gateway.pending(), (cause) => cause);
}

/**
 * The running turn of each thread: the turn of the registry, else the turn whose live workflow holds the thread. A
 * turn that a recovery runs after a restart is in the second source only.
 */
export function runningTurnsOf(live: readonly LiveTurn[]): Map<string, string> {
    const turns = new Map(live.map((turn) => [turn.threadId, turn.turnId]));
    for (const [threadId, turnId] of runningTurnsByThread()) turns.set(threadId, turnId);
    return turns;
}

/** The turn, ask, and attention fields that a thread on the wire carries. */
export type ThreadActivity = Pick<ThreadSummary, "runningTurnId" | "pendingAsks" | "attention">;

/** The width of the reads of the attention of a list of analyses. */
const ATTENTION_READ_WIDTH = 4;

/**
 * The attention of each thread of the analyses that waits for a person, by thread id. One read for each analysis, at
 * most {@link ATTENTION_READ_WIDTH} at one time. The work surface rejects when a read fails.
 */
export function readThreadAttention(work: Pick<WorkSurface, "attention">, analysisIds: readonly string[]): ResultAsync<Map<string, ThreadAttention>, unknown> {
    const queue = [...new Set(analysisIds)];
    const found = new Map<string, ThreadAttention>();
    const worker = async (): Promise<void> => {
        for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
            for (const entry of await work.attention(next)) found.set(entry.threadId, entry.attention);
        }
    };
    const workers = Array.from({ length: Math.min(ATTENTION_READ_WIDTH, queue.length) }, () => worker());
    return ResultAsync.fromPromise(
        Promise.all(workers).then(() => found),
        (cause) => cause,
    );
}

/**
 * The reader of the {@link ThreadActivity} of any thread, from the running turns of the registry
 * (`runningTurnsByThread`) and the pending asks of the ledger. It counts `pending` one time, thus a response
 * over many threads costs one ask read and no read for each thread.
 */
export function threadActivityOf(
    pending: readonly PendingAsk[],
    runningTurns: ReadonlyMap<string, string>,
    attention: ReadonlyMap<string, ThreadAttention>,
): (threadId: string) => ThreadActivity {
    const asksByThread = new Map<string, number>();
    for (const ask of pending) {
        if (ask.threadId !== null) asksByThread.set(ask.threadId, (asksByThread.get(ask.threadId) ?? 0) + 1);
    }
    return (threadId) => ({
        runningTurnId: runningTurns.get(threadId) ?? null,
        pendingAsks: asksByThread.get(threadId) ?? 0,
        attention: attention.get(threadId) ?? null,
    });
}

/** A thread on the wire. An absent value omits its key, as the Cortex `ThreadPayload` does. */
export function toThreadSummary(thread: Thread, activity: ThreadActivity): ThreadSummary {
    return {
        id: thread.threadId,
        title: thread.title ?? undefined,
        resourceId: thread.analysisId,
        threadType: thread.threadType,
        parentThreadId: thread.parentThreadId ?? undefined,
        parentSeq: thread.parentSeq ?? undefined,
        createdAt: thread.createdAt.toISOString(),
        updatedAt: thread.updatedAt.toISOString(),
        archivedAt: thread.deletedAt?.toISOString(),
        ...activity,
    };
}

/** The page state of a listed thread on the wire. */
function toReportPageSummary(page: ReportPageState | null): ReportPageSummary | null {
    if (page === null || page.state !== "recorded") return page;
    return { state: "recorded", versionId: page.versionId, recordedAt: page.recordedAt.toISOString() };
}

/** The analysis of a thread by its primary key. The thread store reads a live row only, and a restore names an archived one. */
export function threadAnalysisId(pool: Querier, threadId: string): ResultAsync<string | null, DbError> {
    return ResultAsync.fromPromise(
        pool.query<{ analysis_id: string }>("SELECT analysis_id FROM cortex_analysis_threads WHERE thread_id = $1", [threadId]),
        (cause): DbError => ({ type: "query_failed", op: "conversation.threadAnalysisId", cause }),
    ).map(({ rows }) => rows[0]?.analysis_id ?? null);
}

/** The turn that holds a thread of the analysis, by the primary key of the thread. */
function activeTurnId(pool: Pool, analysisId: string, threadId: string): ResultAsync<string | null, DbError> {
    return ResultAsync.fromPromise(
        pool.query<{ active_turn_id: string | null }>("SELECT active_turn_id FROM cortex_analysis_threads WHERE thread_id = $1 AND analysis_id = $2", [
            threadId,
            analysisId,
        ]),
        (cause): DbError => ({ type: "query_failed", op: "conversation.activeTurnId", cause }),
    ).map(({ rows }) => rows[0]?.active_turn_id ?? null);
}

/** The workspace root of the analysis on disk. A missing analysis row or a failed read cannot name the tree. */
export async function workspaceRoot(analysisId: string): Promise<WorkspaceRootLookup> {
    const analysis = findAnalysesByRef(analysisId)
        .map((found) => found.find((candidate) => candidate.id === analysisId) ?? null)
        .unwrapOr(null);
    if (analysis === null) return { kind: "unlocatable" };
    return locateExistingOutputDir(analysis).match(
        (dir): WorkspaceRootLookup => (dir === null ? { kind: "absent" } : { kind: "root", root: dir }),
        (): WorkspaceRootLookup => ({ kind: "unlocatable" }),
    );
}

/**
 * Remove the report page folder of each erased thread, and report what is still on disk. The removal is
 * forced, thus a thread that owns no page costs one call and reports success. The ledger rows of the files
 * under each folder that went are deleted in one call, thus no row outlives its file. A folder that stays
 * keeps its rows, and a failed delete of the rows goes to the log, because the folders are gone already.
 */
async function reclaimReportPages(
    analysisId: string,
    erased: readonly string[],
    files: "keep" | "remove",
    opts: TurnOpts,
    deleteSessionArtifactsUnder: (dirs: readonly string[]) => ResultAsync<void, DbError>,
): Promise<ReportPageFate> {
    if (files === "keep") return { kind: "kept" };
    const lookup = await opts.workspaceRoot(analysisId);
    if (lookup.kind === "unlocatable") return { kind: "unlocatable" };
    const stayed: string[] = [];
    const gone: string[] = [];
    let unnamed = false;
    for (const threadId of erased) {
        // `reportSessionDir` throws for an id that is not one safe path segment. Each id comes from the purge,
        // which mints its own, thus this guards a future miswire only. Such a page stays, with no name.
        const relative = Result.fromThrowable(
            () => reportSessionDir(threadId),
            () => null,
        )().unwrapOr(null);
        if (relative === null) {
            unnamed = true;
            continue;
        }
        // An analysis with no workspace folder has no file under the folder of a page.
        if (lookup.kind === "absent" || (await opts.removeDir(join(lookup.root, relative))).isOk()) gone.push(relative);
        else stayed.push(join(lookup.root, relative));
    }
    const deleted = await deleteSessionArtifactsUnder(gone);
    if (deleted.isErr()) getLogger("server").warn({ err: deleted.error, analysisId }, "could not delete the ledger rows of the removed report folders");
    if (lookup.kind === "absent" || (stayed.length === 0 && !unnamed)) return { kind: "removed" };
    return { kind: "stayed", dirs: stayed };
}
