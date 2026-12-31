/**
 * The run of one chat turn: `runOpenTurn` runs the root loop over a prepared turn, stores the opening and each
 * round, and closes the turn with its outcome. A transport gives the surface and the store of the turn. The turn
 * workflow (`chat-turn-workflow.ts`) gives the transport of a workflow, and a host reaches the turn through it.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { LanguageModelMiddleware, ModelMessage, UIMessageStreamWriter } from "ai";

import { scopeRefusal } from "../auth/scope.js";
import { analysisScopeOf, type RequestSession, type Scope } from "../auth/types.js";
import type { TurnReference } from "../contracts/turn-references.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import type { TokenUsageRollup } from "../contracts/usage.js";
import type { TurnFiles } from "../execution/turn-files.js";
import { type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { okAsync, type ResultAsync } from "neverthrow";
import { presentFirst } from "../lib/present.js";
import { errorNameOf } from "../lib/thrown.js";
import type { Querier } from "../state/db.js";
import { unwrapOrThrow } from "../lib/result.js";
import { rulesForContextWindow, type CompactionPolicy, type ObserverModel } from "../loop/compaction.js";
import { observationDate } from "../loop/observation.js";
import { finalText, runLoop, type AgentFinish, type AgentRound, type LoopInbox, type LoopOptions } from "../loop/run-loop.js";
import { addChatUsage, hasReportedUsage, type AgentRunUsage } from "../loop/metrics.js";
import { isTurnCredentialMissing } from "../loop/turn-credentials.js";
import type { AgentDefinition, EmitFn, LoopMessage } from "../loop/types.js";
import { compactionMarkerOf, syntheticUserMessage, withTurnStart } from "../memory/ai-sdk-message-storage.js";
import type { ConversationDisplayRecorder } from "../memory/conversation-display-recorder.js";
import { deriveThreadTitle } from "../memory/derive-thread-title.js";
import { conversationRecordTurn, createThreadHistory, type ConversationTurn, type TurnClose, type TurnItems } from "../memory/thread-history.js";
import { createThreadStore, type ThreadType } from "../memory/thread-store.js";
import { isWorkflowCancellation } from "../runtime/dbos.js";
import { extractMemoryFromObservations } from "../memory/observer-extract.js";
import type { MemoryPort } from "../memory/port.js";
import { createPostgresMemory } from "../memory/postgres-memory.js";
import { findQuotedUserTurns } from "../memory/postgres-store.js";
import { findProviderError, modelFailureOf, type ProviderError } from "../providers/errors.js";
import { CONVERSATION_PROMPT_CACHE } from "../providers/prompt-cache.js";
import type { ChatProvider, PromptCachePolicy } from "../providers/types.js";
import type { ThreadAgentResolver } from "../runtime/assemble.js";
import { createToolOutputStore } from "../state/tool-outputs.js";
import { instancesOf, runAgentsOfThread } from "../state/agent-instances.js";
import { renderRoster } from "../agents/instances.js";
import type { AskGateway } from "../tools/approval/gateway.js";
import { assembleMessages, contextRecordsFor, type AssembledMessages, type AssembleMessagesArgs } from "./message-assembly.js";
import { contextRecordGuard } from "./open-view.js";
import { sanitizeTurnReferences } from "./turn-references.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { bindSessionEmit, type ProvenanceSeam } from "../provenance/seam.js";
import { readPinnedFindings, type ListPinnedFindings, type PinnedFindingsDeps } from "../workspace/pinned-findings.js";
import { readProjectMap } from "../workspace/project-map.js";
import type { ResolveProjectView, ViewSession } from "../workspace/project-view.js";
import type { ReadAccess } from "../workspace/read-access.js";

export type PrepareChatTurnDeps = {
    /** Operational logging seam; omitted falls back to no-op. */
    readonly logger?: Logger;
    readonly pool: Querier & Connectable;
    /**
     * The provenance seam. The turn reads its session emit member, and no other
     * member. The turn holds the one site that writes the conversation thread of
     * an analysis, thus it is the one site that can tell the embedder the true
     * moment of that creation.
     *
     * The member is optional and fire-and-forget, the same as it is at each site
     * of a report session.
     */
    readonly provenance?: ProvenanceSeam;
    /** The read view of a session, which gives the project map of each turn. */
    readonly resolveProjectView: ResolveProjectView;
    /** The pinned findings of the project, which each turn of a conversation shows. Absent: the host has no pins. */
    readonly listPinnedFindings?: ListPinnedFindings;
    /** Optional memory port. Omitted falls back to the Postgres realization over `pool`. */
    readonly memory?: MemoryPort;
};

export type PrepareChatTurnParams = {
    readonly analysisId: string;
    readonly threadId: string;
    readonly userInput: string;
    /** Optional typed references attached to this turn apart from `userInput`. */
    readonly references?: readonly TurnReference[];
};

/** Why an open refuses the scope of its session, or `undefined` for a scope that it takes. */
export function openScopeRefusal(scope: Scope, analysisId: string): string | undefined {
    if (scope.kind !== "analysis") return "a chat turn runs only in an analysis scope";
    if (scope.analysisId !== analysisId) return "the scope of the session names another analysis than the open";
    return scopeRefusal(scope);
}

export type PrepareChatTurnResult =
    | ({
          readonly kind: "ok";
          readonly threadType: ThreadType;
          /** The model that the thread runs on. `null`: the model of the host. */
          readonly model: string | null;
          /** The time of the last stored row of the thread, in epoch milliseconds. `null`: the thread has no row. */
          readonly lastActivityAt: number | null;
          /** Sanitized typed references attached to this turn, when non-empty. */
          readonly references?: readonly TurnReference[];
      } & AssembledMessages)
    | { readonly kind: "not_found" }
    | { readonly kind: "not_thread_owner" }
    | { readonly kind: "invalid_references"; readonly reason: string };

/**
 * A prepared turn: the type of its thread, the view of the thread, and the opening. `opening` holds the messages that
 * open a wake turn, the first one with the turn-start marker. Absent: the user message opens the turn.
 */
export type PreparedChatTurn = Extract<PrepareChatTurnResult, { kind: "ok" }> & { readonly opening?: readonly LoopMessage[] };

/**
 * Prepare one chat turn: resolve thread ownership, seed the title, and assemble the message array. Input sanitization
 * stays inside {@link assembleMessages} (applied once to the new user input only).
 */
export async function prepareChatTurn(deps: PrepareChatTurnDeps, params: PrepareChatTurnParams, session: ChatTurnSession): Promise<PrepareChatTurnResult> {
    const checkedRefs = sanitizeTurnReferences(params.references);
    if (checkedRefs.isErr()) return { kind: "invalid_references", reason: checkedRefs.error };
    const references = checkedRefs.value;
    const opened = await openThread(deps, params, session);
    if (opened.kind !== "ok") return opened;
    const { pool } = deps;
    const { analysisId, threadId, userInput } = params;
    const memory = deps.memory ?? createPostgresMemory({ pool, logger: deps.logger });
    const orgId = session.identity.org.trim() || undefined;
    const assembled = await assembleMessages({
        threadId,
        threadType: opened.threadType,
        analysisId,
        userId: session.identity.user,
        orgId,
        userInput,
        references,
        ...(await readTurnContext(deps, session, { threadId, threadType: opened.threadType })),
        history: createThreadHistory(pool),
        memory,
        logger: deps.logger,
    });

    return {
        kind: "ok",
        threadType: opened.threadType,
        model: opened.model,
        lastActivityAt: await readLastActivityAt(pool, threadId),
        references,
        ...assembled,
    };
}

/** The time of the last stored row of a thread, in epoch milliseconds. `null`: the thread has no row. */
export async function readLastActivityAt(pool: Querier & Connectable, threadId: string): Promise<number | null> {
    return unwrapOrThrow(await createThreadHistory(pool).latestTurnAt(threadId))?.getTime() ?? null;
}

/**
 * Open the thread of a turn: make it when it is absent, and seed its title. A thread that a different analysis
 * owns is `not_found`, and so is an archived thread: a turn never writes into hidden state and never restores it.
 * A failed make of the thread throws, because without its row the open cannot tell an absent thread from one that
 * it must refuse. The person of `session` owns a thread that the open makes.
 */
export async function openThread(
    deps: PrepareChatTurnDeps,
    params: PrepareChatTurnParams,
    session: ChatTurnSession,
): Promise<
    | { readonly kind: "ok"; readonly threadType: ThreadType; readonly model: string | null }
    | { readonly kind: "not_found" }
    | { readonly kind: "not_thread_owner" }
> {
    const { pool } = deps;
    const { analysisId, threadId, userInput } = params;
    const userId = session.identity.user;
    const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
    // An unbound member gives a call that does nothing, thus the emit below needs
    // no test of its own.
    const observe = bindSessionEmit(deps.provenance, logger);

    // `getThread` hides an archived row, thus a live row is the only one that this
    // read can prove owned. An absent result covers a missing thread and an
    // archived one, and the idempotent create below tells them apart.
    const store = createThreadStore(pool);
    const existing = unwrapOrThrow(await store.getThread(threadId));
    if (existing && existing.analysisId !== analysisId) {
        return { kind: "not_found" };
    }

    if (!existing) {
        // `createThread` is idempotent (ON CONFLICT reads the row back with no
        // filter), so the returned row is authoritative: the inserted row, or the
        // row that already existed, archived or owned by a different analysis. A
        // conflict writes nothing, thus the refusal comes before each write of the
        // turn.
        const { thread, created } = unwrapOrThrow(
            await store.createThread({
                threadId,
                analysisId,
                title: deriveThreadTitle(userInput),
                userId,
            }),
        );
        if (thread.analysisId !== analysisId || thread.deletedAt !== null) {
            return { kind: "not_found" };
        }
        // A concurrent create of another person wins the thread, and this open writes into it nothing.
        if (thread.userId !== userId) return { kind: "not_thread_owner" };
        // A concurrent open of the same thread gets the row of the other one, and only the open that wrote it emits.
        if (created) observe({ type: "create-session", analysisId, threadId, sessionKind: "conversation" }, session);
        return { kind: "ok", threadType: thread.threadType, model: thread.model };
    }

    // Only the person of a thread writes into it.
    if (existing.userId !== userId) return { kind: "not_thread_owner" };

    // Seed the thread title from the first user message. Best-effort.
    if (!existing.title || existing.title.length === 0) {
        try {
            unwrapOrThrow(await store.setAutoTitle(threadId, deriveThreadTitle(userInput)));
        } catch (err) {
            logger.warn("title-seed failed (non-fatal)", logger.errorFields(err));
        }
    }
    return { kind: "ok", threadType: existing.threadType, model: existing.model };
}

/**
 * The project map, the pinned findings, and the roster of a turn. A failed read gives the fallback of its kind. Only a
 * conversation gets the pins: it writes the brief of each other agent, and the evidence of a report is frozen.
 */
export async function readTurnContext(
    deps: Pick<PrepareChatTurnDeps, "pool" | "resolveProjectView" | "listPinnedFindings" | "memory" | "logger">,
    session: ViewSession,
    { threadId, threadType }: { readonly threadId: string; readonly threadType: ThreadType },
): Promise<Pick<AssembleMessagesArgs, "projectMapContext" | "pinnedFindingsContext" | "rosterContext">> {
    const { pool, resolveProjectView, listPinnedFindings } = deps;
    const logger = deps.logger ?? createNoopLogger();
    const { analysisId } = analysisScopeOf(session.scope);
    // A failed read of the roster keeps the last stored roster record, because a record of a kind comes only with a new text.
    const roster = await instancesOf(pool, threadId).andThen((instances) =>
        runAgentsOfThread(pool, { analysisId, threadId }).map((runAgents) => renderRoster(instances, runAgents)),
    );
    const projectMapContext = await readProjectMap(resolveProjectView, session, logger);
    const viewer = { userId: session.identity.user, orgId: session.identity.org };
    const readFindings: PinnedFindingsDeps["readFindings"] = (refs) =>
        (deps.memory ?? createPostgresMemory({ pool, logger })).readView({ view: "findings", refs, viewer });
    const pinnedFindingsContext =
        threadType === "conversation" ? await readPinnedFindings({ listPinnedFindings, resolveProjectView, readFindings, logger }, session) : undefined;
    return { projectMapContext, pinnedFindingsContext, rosterContext: roster.unwrapOr(undefined) };
}

/** The runtime values of a turn. `assembleCoreRuntime` gives them to the turn workflow. */
export type RunChatTurnDeps = PrepareChatTurnDeps & {
    /** The agent of a turn comes from the thread type, which only the preparation knows. */
    readonly agents: ThreadAgentResolver;
    /** The model of the conversation. A host that switches the model swaps the provider between two turns. */
    readonly provider: ChatProvider;
    /** Each model call of the turn reaches it, the calls of a sub-agent included. */
    readonly usageRecorder: UsageRecorder;
    /** The ledger of the asks of a turn. Absent, the loop denies each call that asks for an approval. */
    readonly askGateway?: AskGateway;
    /** The small model that writes the observation log of a thread. A thread model never moves it. */
    readonly observer: ObserverModel;
    /** Decides whether the person of the turn can read what a view or a list of pins shows, before each request that holds it. */
    readonly readAccess: Pick<ReadAccess, "allows">;
    /** Keeps the files that the calls of the turn read. Absent on a host with no provenance log. */
    readonly turnFiles?: TurnFiles;
};

/**
 * The session of a turn without its provenance. The harness sets the provenance from the agent that
 * it resolves, because only the preparation knows the thread type.
 */
export type ChatTurnSession = Omit<RequestSession, "provenance">;

/** What opens a turn: the thread, the user input, and the person. */
export type OpenChatTurnParams = PrepareChatTurnParams;

export type ChatTurnOutcome =
    | { readonly status: "done"; readonly finish: AgentFinish }
    | { readonly status: "aborted"; readonly finish?: AgentFinish }
    | { readonly status: "failed"; readonly reason: string; readonly code: string; readonly cause: unknown };

/** A turn that ended before its run. It wrote no row and no turn record. */
export type ChatTurnRefusal =
    | { readonly kind: "prepare_failed"; readonly cause: unknown }
    | { readonly kind: "not_found" }
    /** The person of the open is not the person of the thread. Only the person of a thread writes into it. */
    | { readonly kind: "not_thread_owner" }
    | { readonly kind: "agent_unresolved"; readonly threadType: ThreadType }
    /** The message id of the open names a message of a different thread, or a message with a different text. */
    | { readonly kind: "message_id_in_use" }
    /** The scope of the session is not an analysis scope of the analysis of the open, or it holds an id that the harness refuses. */
    | { readonly kind: "scope_refused"; readonly reason: string }
    /** Attached `references` failed schema, bounds, or identity-field validation before any row was written. */
    | { readonly kind: "invalid_references"; readonly reason: string };

export type ChatTurnRan = {
    readonly kind: "ran";
    readonly outcome: ChatTurnOutcome;
    /** True when the opening of the turn landed. */
    readonly opened: boolean;
    /** The error of the last write, when rows of the turn or its close did not land. */
    readonly storeError?: DbError;
    readonly durationMs: number;
    readonly turnUsage?: TokenUsageRollup;
    /** The final text of a run that returned. */
    readonly fallbackText?: string;
};

/** How a turn reaches its surface and its store. A turn workflow streams to its durable stream and runs each write as a step. */
export type TurnTransport = {
    readonly signal: AbortSignal;
    /** The emit sink of the loop. */
    readonly emit: EmitFn;
    /**
     * Receives each text delta of the root reply in the order of the stream. A turn workflow gives it to its recorder
     * only, because its model calls write the text to `chatStream` themselves.
     */
    readonly onText?: (text: string) => void | Promise<void>;
    /** The durable stream that the model calls write their text to. */
    readonly chatStream?: string;
    /** Receives the chunks of each tool step, on a replay too. */
    readonly toolWriter?: UIMessageStreamWriter;
    readonly recorder: ConversationDisplayRecorder;
    /** Runs one write of the turn. A turn workflow runs it as a step. */
    readonly durably: <T>(name: string, write: () => Promise<T>) => Promise<T>;
    /** The key of the group of the turn at an index, thus a write that runs again stores nothing. */
    readonly groupKey?: (index: number) => string;
    /** Called when the display starts a new assistant message, after a marker. `first` is true when the turn showed none before it. */
    readonly announce?: (messageId: string, first: boolean) => Promise<void>;
    /** Model middleware inside the step of each model call. */
    readonly modelMiddleware?: readonly LanguageModelMiddleware[];
    /** Model middleware inside the step of each request of a pass of the observation log. A pass takes no message of the inbox. */
    readonly passMiddleware?: readonly LanguageModelMiddleware[];
    /** The decision of the user on a call whose tool asks for approval. Absent: the loop denies such a call. */
    readonly approve?: LoopOptions["approve"];
    /** The pause of the turn. A turn workflow gives it. Absent: each failure of a request fails the turn. */
    readonly pause?: LoopOptions["pause"];
    /** The background calls of the turn. Absent: each call of the turn runs to its end inside the turn. */
    readonly background?: LoopOptions["background"];
    /** The inbox of each run of the loop of the turn. Absent: the turn takes no message after its opening. */
    readonly inboxFor?: (run: number) => LoopInbox;
    /**
     * The release of the thread in the transaction of the close. `if-empty` keeps the thread when items wait, and
     * `always` releases it. Absent: the host releases the thread after the turn.
     */
    readonly release?: (client: TransactionQuerier, mode: "if-empty" | "always") => ResultAsync<"released" | "items_waiting", DbError>;
    /** The inbox items of the turn, which each write marks as stored. Absent: the turn takes no item. */
    readonly items?: TurnItems;
    /** The id of the turn workflow, which the record of the turn keeps. Absent: a turn with no workflow. */
    readonly turnId?: string;
};

/** The values of a turn that its run reads. */
export type TurnRunParams = {
    readonly session: ChatTurnSession;
    readonly author?: string;
    readonly startedAtMs: number;
    readonly promptCache?: PromptCachePolicy;
};

/**
 * Run a prepared turn: store its opening, run the root loop with a round sink that stores each round, and close the
 * turn with its outcome.
 */
export async function runOpenTurn(
    deps: RunChatTurnDeps,
    turn: OpenChatTurnParams,
    prepared: PreparedChatTurn,
    agent: AgentDefinition,
    params: TurnRunParams,
    transport: TurnTransport,
): Promise<ChatTurnRan> {
    const logger = (deps.logger ?? createNoopLogger()).named("harness.chat");
    const session: RequestSession = { ...params.session, provenance: { agentId: agent.id, callPath: [agent.id] } };
    const history = createThreadHistory(deps.pool, deps.logger);
    const { recorder } = transport;
    const opening = prepared.opening ?? [withTurnStart(prepared.userMessage, "user")];
    const userMessage = opening[0] ?? withTurnStart(prepared.userMessage, "user");
    let groupIndex = 0;
    /** The group with its key in the turn, when the transport keys its writes. */
    const keyed = (group: ConversationTurn): ConversationTurn => {
        const index = groupIndex;
        groupIndex += 1;
        return transport.groupKey === undefined ? group : { ...group, key: transport.groupKey(index) };
    };
    // The groups that did not land yet, in the order of the turn. A failed write keeps them for the next write.
    let pending: ConversationTurn[] = [];
    let startSeq: number | undefined;
    let storeError: DbError | undefined;
    const opened = (): boolean => startSeq !== undefined || pending.length > 0;

    // A store fault never stops the turn: the error rides the result. A close with a release gives `items_waiting` when
    // the inbox holds items, and the write then stores no close.
    const flush = async (close?: TurnClose, release?: "if-empty" | "always"): Promise<"written" | "items_waiting"> => {
        // A turn that ends before its user message was sent has no rows to close.
        if (!opened() || (pending.length === 0 && close === undefined)) return "written";
        const note = close?.note === undefined ? undefined : keyed(close.note);
        const closing = close === undefined ? {} : { close: note === undefined ? close : { ...close, note } };
        const releasing =
            release === undefined || transport.release === undefined
                ? {}
                : { release: (client: TransactionQuerier) => transport.release?.(client, release) ?? okAsync<"released", DbError>("released") };
        const write =
            startSeq === undefined
                ? {
                      opening: presentFirst(pending, "the pending turn"),
                      rounds: pending.slice(1),
                      items: transport.items,
                      turnId: transport.turnId,
                      ...closing,
                      ...releasing,
                  }
                : { startSeq, rounds: pending, items: transport.items, turnId: transport.turnId, ...closing, ...releasing };
        return (await transport.durably("chat-turn.write", async () => await history.writeTurn(turn.threadId, write))).match(
            (written) => {
                pending = [];
                storeError = undefined;
                // The message of the turn went back to the inbox: the turn stores nothing more, and the next turn takes it.
                if (written.kind === "turn_gone") return "written";
                startSeq = written.startSeq;
                if (written.released !== false) return "written";
                // The note of a close that did not land still tells the model that its request has no reply. It goes
                // with the next round, before the items that keep the turn open.
                if (note !== undefined) pending.push(note);
                return "items_waiting";
            },
            (error) => {
                storeError = error;
                logger.warn("chat turn write failed", { threadId: turn.threadId, op: error.op, ...logger.errorFields(error.cause) });
                return "written";
            },
        );
    };

    const storeRound = async (round: AgentRound): Promise<void> => {
        if (!opened() && round.messages[0] !== userMessage) {
            // A turn-start pass comes before the user message, thus its marker lands before the turn opens. A later
            // write cannot keep that order, thus a failed write is not tried again, and the next turn compacts again.
            const group = keyed({ modelMessages: round.messages, displayMessages: recorder.takeRound(round.messages) });
            const appended = await transport.durably("chat-turn.compaction-write", async () => await history.appendTurn(turn.threadId, group));
            if (appended.isErr()) {
                logger.warn("chat turn compaction write failed", {
                    threadId: turn.threadId,
                    op: appended.error.op,
                    ...logger.errorFields(appended.error.cause),
                });
            }
            if (DBOS.isInWorkflow() && !(await DBOS.patch(TURN_START_ANNOUNCE_PATCH))) return;
            await transport.announce?.(recorder.assistantMessageId(), true);
            const marker = round.messages.map(compactionMarkerOf).find((found) => found !== undefined);
            if (appended.isErr() && marker !== undefined) {
                // The loop said `done` before this write, and no stored divider can take the place of the live one.
                const { id, trigger, tokensBefore, durationMs } = marker;
                await transport.emit({
                    type: "data-compaction",
                    source: session.provenance,
                    data: { id, status: "failed", trigger, tokensBefore, durationMs },
                });
            }
            return;
        }
        const author = params.author === undefined ? {} : { author: params.author };
        const assistantBefore = recorder.assistantMessageId();
        pending.push(
            keyed(
                opened()
                    ? { modelMessages: round.messages, displayMessages: recorder.takeRound(round.messages) }
                    : { modelMessages: round.messages, displayMessages: recorder.takeOpening(), ...author },
            ),
        );
        await flush();
        if (recorder.assistantMessageId() !== assistantBefore) await transport.announce?.(recorder.assistantMessageId(), false);
    };

    const provider = providerOfThread(deps.provider, prepared.model, turn.threadId, logger);
    const store = createThreadStore(deps.pool);
    // The pin lands when the run moves, thus a turn that fails or stops later keeps it.
    const pinModel = async (modelId: string): Promise<void> => {
        await transport.durably("chat-turn.model", async () => {
            const written = await store.setModel(turn.threadId, modelId);
            if (written.isErr()) {
                logger.warn("chat turn model pin failed", {
                    threadId: turn.threadId,
                    model: modelId,
                    op: written.error.op,
                    ...logger.errorFields(written.error.cause),
                });
            }
            return written.isOk();
        });
    };
    const recordGuard = contextRecordGuard({ readAccess: deps.readAccess, session });
    // A turn workflow from before the observation log recorded no pass, thus it runs with no policy.
    const observes = !DBOS.isInWorkflow() || (await DBOS.patch(OBSERVATION_LOG_PATCH));
    const extractsMemory = observes && (!DBOS.isInWorkflow() || (await DBOS.patch(MEMORY_OBSERVER_EXTRACT_PATCH)));
    const compaction = observes
        ? compactionPolicy(deps, provider, session, turn, prepared, agent, {
              cold: isColdStart(prepared.lastActivityAt, params.startedAtMs, params.promptCache ?? CONVERSATION_PROMPT_CACHE),
              date: observationDate(params.startedAtMs),
              middleware: [recordGuard, ...(transport.passMiddleware ?? [])],
              extractsMemory,
          })
        : undefined;
    let outcome: ChatTurnOutcome;
    let fallbackText: string | undefined;
    // The usage of each run of the loop of the turn. A turn runs its loop again when items wait at its close.
    const runsUsage: AgentRunUsage = {};
    let closed = false;
    const doneClose = (finish: AgentFinish): TurnClose => ({
        status: "done",
        note: finish.reason === "content-filter" ? declineNote(recorder) : undefined,
        turnUsage: hasReportedUsage(runsUsage) ? { ...runsUsage } : undefined,
        turnDurationMs: Date.now() - params.startedAtMs,
    });
    try {
        let conversation: readonly LoopMessage[] = prepared.history;
        let turnInput: readonly LoopMessage[] | undefined = [...opening, ...prepared.contextRecords];
        for (let runIndex = 0; ; runIndex++) {
            const run = await runLoop(agent, conversation, session, {
                provider,
                signal: transport.signal,
                emit: transport.emit,
                onText: transport.onText,
                chatStream: transport.chatStream,
                toolWriter: transport.toolWriter,
                // The transport adds the messages that came during the request, thus the guard comes after it.
                modelMiddleware: [...(transport.modelMiddleware ?? []), recordGuard],
                usageRecorder: deps.usageRecorder,
                toolOutputStore: createToolOutputStore(deps.pool),
                turnFiles: deps.turnFiles,
                promptCache: params.promptCache ?? CONVERSATION_PROMPT_CACHE,
                turnInput,
                compaction,
                logger: deps.logger,
                approve: transport.approve,
                pause: transport.pause,
                onRound: storeRound,
                onModelChange: pinModel,
                inbox: transport.inboxFor?.(runIndex),
                background: transport.background,
            });
            addChatUsage(runsUsage, run.finish.turnUsage);
            // The loop continued the reply one time already, thus a second stop at the limit ends the turn as failed.
            if (run.finish.reason === "length") throw new OutputLimitReached();
            const finish: AgentFinish = { ...run.finish, turnUsage: hasReportedUsage(runsUsage) ? { ...runsUsage } : undefined };
            outcome = finish.reason === "aborted" ? { status: "aborted", finish } : { status: "done", finish };
            // The history ends on the reply of the last turn, thus only the messages of this turn can give the text.
            fallbackText = finalText(run.messages.slice(prepared.history.length));
            if (outcome.status !== "done" || transport.release === undefined) break;
            // The close and the release are one transaction. An item that came after the last take keeps the turn
            // open, and the next run of the loop takes it.
            const close = doneClose(finish);
            if ((await flush(close, "if-empty")) === "written") {
                closed = true;
                break;
            }
            // The stored thread holds the note before the next round, thus the next run sends it too.
            conversation = [...run.messages, ...(close.note?.modelMessages ?? [])];
            turnInput = undefined;
        }
    } catch (cause) {
        // A canceled workflow writes nothing more: its recovery, or the stop of its host, closes the turn.
        if (isWorkflowCancellation(cause)) throw cause;
        // A provider failure that races an abort stays a failure, thus both facts must hold.
        const aborted = transport.signal.aborted && errorNameOf(cause) === "AbortError";
        outcome = aborted ? { status: "aborted" } : { status: "failed", reason: failureReasonOf(cause), code: failureCodeOf(cause), cause };
        // A host gets the scrubbed text and the code of the failure. This record is the one place where the whole
        // cause survives.
        if (outcome.status === "failed") logger.error("chat turn failed", { threadId: turn.threadId, code: outcome.code, ...logger.errorFields(cause) });
    }

    const durationMs = Date.now() - params.startedAtMs;
    const turnUsage = outcome.status === "failed" ? undefined : outcome.finish?.turnUsage;
    if (!closed) {
        // A stop or a failure releases the thread also when items wait. The host then claims the thread for them.
        await flush(
            {
                status: outcome.status,
                reason: outcome.status === "failed" ? outcome.reason : undefined,
                note: closingNoteOf(outcome, recorder),
                turnUsage,
                turnDurationMs: durationMs,
            },
            "always",
        );
    }

    const storeErrorField = storeError === undefined ? undefined : { storeError };
    return {
        kind: "ran",
        outcome,
        opened: startSeq !== undefined,
        durationMs,
        turnUsage: turnUsage === undefined ? undefined : { ...turnUsage },
        fallbackText,
        ...storeErrorField,
    };
}

/** The sanitized text of the user message, thus the display never holds a secret that the model does not see. */
export function userTextOf(message: ModelMessage): string {
    if (typeof message.content === "string") return message.content;
    return message.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The patch of the passes of the observation log in the body of a turn workflow. */
const OBSERVATION_LOG_PATCH = "observation-log";

/** The patch of the frames after the write of a turn-start pass in the body of a turn workflow. */
const TURN_START_ANNOUNCE_PATCH = "turn-start-announce";

/** The patch of post-observation silent memory extraction in the body of a turn workflow. */
const MEMORY_OBSERVER_EXTRACT_PATCH = "memory-observer-extract";

const PROMPT_CACHE_TTL_MS = { "5m": 5 * 60_000, "1h": 3_600_000 } as const;

/** A start after the prompt cache of the thread expired. A thread with no row has no cache to expire. */
function isColdStart(lastActivityAt: number | null, startedAtMs: number, cache: PromptCachePolicy): boolean {
    if (lastActivityAt === null) return false;
    return cache === "off" || startedAtMs - lastActivityAt > PROMPT_CACHE_TTL_MS[cache.ttl];
}

/** The reason of a turn whose reply stopped at the output limit of the model, also after the continuation of the loop. */
export const OUTPUT_LIMIT_REASON = "The reply of the model stopped at its output limit two times.";

class OutputLimitReached extends Error {
    constructor() {
        super(OUTPUT_LIMIT_REASON);
        this.name = "OutputLimitReached";
    }
}

/** The provider of the model of a thread. A thread with no model, or a host provider that serves one model only, keeps the host provider. */
function providerOfThread(hostProvider: ChatProvider, model: string | null, threadId: string, logger: Logger): ChatProvider {
    if (model === null) return hostProvider;
    const pinned = hostProvider.withModel?.(model);
    if (pinned !== undefined) return pinned;
    logger.warn("the provider of the host cannot run the model of the thread, thus the turn runs on the model of the host", { threadId, model });
    return hostProvider;
}

function compactionPolicy(
    deps: RunChatTurnDeps,
    provider: ChatProvider,
    session: RequestSession,
    { analysisId, threadId }: { readonly analysisId: string; readonly threadId: string },
    { threadType }: { readonly threadType: ThreadType },
    agent: AgentDefinition,
    turn: Pick<CompactionPolicy, "cold" | "date" | "middleware"> & { readonly extractsMemory: boolean },
): CompactionPolicy | undefined {
    if (agent.compaction === undefined) return undefined;
    const { extractsMemory, ...turnPass } = turn;
    const memory =
        deps.memory ??
        createPostgresMemory({
            pool: deps.pool,
            observer: deps.observer,
            usageRecorder: deps.usageRecorder,
            logger: deps.logger,
        });
    return {
        // The capabilities are read for each turn, because a host can switch the model of the conversation between turns.
        ...rulesForContextWindow(agent.compaction, provider.capabilities.contextWindow),
        ...turnPass,
        observer: deps.observer,
        keepFirstTurn: threadType === "report",
        recordsAfter: async (view) => {
            const orgId = session.identity.org.trim() || undefined;
            return contextRecordsFor(
                {
                    threadId,
                    threadType,
                    analysisId,
                    userId: session.identity.user,
                    orgId,
                    session,
                    userInput: "",
                    memory,
                    ...(await readTurnContext(deps, session, { threadId, threadType })),
                },
                view,
            );
        },
        onObserved:
            threadType === "report" || !extractsMemory
                ? undefined
                : async ({ observations, compactionId }) => {
                      const orgId = session.identity.org.trim() || undefined;
                      await extractMemoryFromObservations(
                          {
                              memory,
                              observer: deps.observer,
                              findQuotedUserTurns: (args) => findQuotedUserTurns(deps.pool, args),
                              usageRecorder: deps.usageRecorder,
                              logger: deps.logger,
                          },
                          {
                              observations,
                              analysisId,
                              chatId: threadId,
                              userId: session.identity.user,
                              orgId,
                              session,
                              compactionId,
                          },
                      );
                  },
    };
}

/**
 * The machine code of a failure, which the end frame of a turn carries for a host. A turn workflow pauses on a
 * suspend error, a refused or missing credential, and an outage, thus their codes come only from a turn with no
 * workflow: the suspend reason of the host, `credential`, or `outage`. Each other provider error gives `provider`,
 * and each other error gives `internal`.
 */
function failureCodeOf(err: unknown): string {
    if (err instanceof OutputLimitReached) return "output_limit";
    if (isTurnCredentialMissing(err)) return "credential";
    const failure = modelFailureOf(err);
    switch (failure.kind) {
        case "billing":
            return failure.reason;
        case "credential":
            return "credential";
        case "outage":
            return "outage";
        case "other":
            return findProviderError(err) === undefined ? "internal" : "provider";
    }
}

function otherReasonOf(error: ProviderError | undefined): string {
    if (error === undefined) return "The turn stopped on an internal error.";
    return error.type === "provider" && error.refusedByHost === true ? "The model request was not permitted." : "The model request failed.";
}

/** The reason of a failed turn. It never holds the error message, because each later turn sends the note to the vendor. */
function failureReasonOf(err: unknown): string {
    if (err instanceof OutputLimitReached) return OUTPUT_LIMIT_REASON;
    if (isTurnCredentialMissing(err)) return "The turn has no credential of its user.";
    const failure = modelFailureOf(err);
    switch (failure.kind) {
        case "billing":
            return failure.reason;
        case "credential":
            return "The model endpoint refused the credential.";
        case "outage":
            return "The model request failed.";
        case "other":
            return otherReasonOf(findProviderError(err));
    }
}

/** The note that closes a turn: a failed, an aborted, or a declined turn has one, and a turn that the model answered has none. */
function closingNoteOf(outcome: ChatTurnOutcome, recorder: ConversationDisplayRecorder): ConversationTurn | undefined {
    switch (outcome.status) {
        case "failed": {
            const note = conversationRecordTurn(failureNote(outcome.reason));
            return { ...note, displayMessages: [...recorder.openRoundPauses(), ...note.displayMessages] };
        }
        case "aborted":
            return interruptionNote(recorder);
        case "done":
            return outcome.finish.reason === "content-filter" ? declineNote(recorder) : undefined;
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled turn outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The note of a turn that the content filter stopped. A declined request often gives no message, and a round
 * with no message gives no row. The note is the row that holds the display of such a round, thus a reload
 * shows the refusal. It also tells the next turn that this request has no reply.
 */
function declineNote(recorder: ConversationDisplayRecorder): ConversationTurn {
    return {
        modelMessages: [syntheticUserMessage("[The model provider declined the request above, thus it has no reply.]")],
        displayMessages: recorder.takeRound([]),
    };
}

/**
 * The note of an aborted turn. Without it, the next turn reads the request of the aborted turn as open, and
 * its reply also answers that request. The transcript shows the interruption from the turn record. The display
 * of the note holds only the pause parts of the open round, thus a reload shows how the wait ended.
 */
function interruptionNote(recorder: ConversationDisplayRecorder): ConversationTurn {
    return {
        modelMessages: [syntheticUserMessage("[The user interrupted the request above. Do not continue it unless the user asks you to.]")],
        displayMessages: recorder.openRoundPauses(),
    };
}

function failureNote(reason: string): string {
    return ["[Turn Failed]", `The turn stopped before it finished. Reason: ${reason}`, "The rounds above this note ran, and their results are stored."].join(
        "\n",
    );
}
