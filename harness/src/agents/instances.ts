/**
 * The agent instances of a thread, as their parent and their own turns use them.
 *
 * A parent starts an instance with a first message, and it sends later messages to the handle of the instance. Each
 * message goes into the inbox of the instance. When the instance asks, the message is the answer of the ask. When the
 * turn of the instance runs, the turn takes the message at its next step, or at its end, where it continues with it.
 * Else the message starts the next turn of the instance, which the call of the parent runs as its child workflow. The
 * end of that turn is the report of the instance: the end of the call of the parent.
 *
 * A turn of an instance claims the thread of the instance, takes its new messages, reads its history, and at its end
 * stores its messages with a turn record and releases the thread. Thus the next turn continues with the context of
 * the earlier turns. The topology is a strict tree: the instance sends only `agent.ask` and `agent.progress` to its
 * parent, and the parent sends only to its own instances. Each send is logged, and a refused send is a dead letter.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { ModelMessage } from "ai";
import { ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { ThreadWatches } from "../app/thread-stream.js";
import { BackgroundedCallSignal, runOutside } from "../background/promote.js";
import { CLAIM_START_GRACE_SECONDS, claimThreadForUser, releaseThreadWith } from "../inbox/claim.js";
import { putItemWith, takeItem, takeItems, type InboxItem, type ItemPayload } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { chatHandleOf } from "../inbox/agent-kinds.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { syntheticUserMessage, withTurnStart } from "../memory/ai-sdk-message-storage.js";
import { createThreadHistory } from "../memory/thread-history.js";
import {
    instancesOf,
    readInstance,
    recordDeadLetter,
    resolveChatTarget,
    startInstance,
    type AgentInstance,
    type ChatTarget,
    type RunAgentView,
    type StartableKind,
} from "../state/agent-instances.js";
import { recordRunDecisionCounted, type Latitude } from "../state/run-decisions.js";
import { lastPersonMessageOf, type RunPersonMessage } from "../state/run-person-messages.js";
import type { Querier } from "../state/db.js";
import { analysisScopeOf, type AgentSession } from "../auth/types.js";
import type { CallLock } from "../loop/call-lock.js";
import { subAgentWorkflowId } from "../loop/chat-stream.js";
import type { LoopInbox } from "../loop/run-loop.js";
import { defineTool, type Tool, type ToolContext, type ToolError } from "../tools/define-tool.js";
import { terminalTextSchema } from "../tools/terminal-text.js";

/** The sender of a message of a parent: the agent of the parent thread. */
export const PARENT_HANDLE = "conversation agent";

/** The interval of the fallback read of an ask that waits. */
const ASK_FALLBACK_MS = 1_000;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

/** The longest wait of an ask of a planner or an analogy agent, when the host sets none. Then the ask gives no answer, and the agent continues. */
export const DEFAULT_ASK_CAP_MS = 24 * 3600 * 1000;

/** The clock of a turn that an ask stops while it waits, for example the wall-clock guard of the planner. */
export type TurnClock = { pause(): void; resume(): void };

export type AgentInstancesDeps = {
    readonly pool: Querier & Connectable;
    readonly kinds: KindRegistry;
    readonly watches: ThreadWatches;
    /** Starts a wake turn on a free parent thread. */
    readonly wake: (threadId: string) => Promise<void>;
    /** Decides if the turn that holds an instance still runs. Absent: the status of its workflow in DBOS. */
    readonly stillRuns?: (turnId: string) => Promise<boolean>;
    /** The longest wait of an ask. Absent: {@link DEFAULT_ASK_CAP_MS}. */
    readonly askCapMs?: number;
    readonly logger?: Logger;
};

/**
 * How a message of a parent to an instance ended: it starts the next turn, it answers the ask of the turn, or it waits
 * in the inbox for the turn that runs.
 */
export type SendOutcome =
    | { readonly kind: "message"; readonly instance: AgentInstance; readonly itemId: string }
    | { readonly kind: "answered"; readonly instance: AgentInstance; readonly askId: string }
    | { readonly kind: "queued"; readonly instance: AgentInstance; readonly itemId: string }
    /** The turn of the instance ended, and the send starts no turn: a message of a run agent to a step that ended. */
    | { readonly kind: "refused"; readonly instance: AgentInstance };

/** The end of a round of a turn: the generation after the turn, or the messages that arrived before the end. */
export type TurnEnd = { readonly generation: number } | { readonly late: readonly ModelMessage[]; readonly startSeq: number };

/** One turn of an instance after its claim: the stored view of the instance and the new messages of the turn. */
export type InstanceTurn = {
    readonly history: readonly ModelMessage[];
    readonly opening: readonly ModelMessage[];
};

export type AgentInstances = {
    /** Start a new instance of a kind in a thread. The same start id gives the same instance. */
    start(request: {
        readonly analysisId: string;
        readonly projectId: string;
        readonly parentThreadId: string;
        readonly kind: StartableKind;
        readonly startId: string;
    }): Promise<AgentInstance>;
    /** What a handle names for a chat: one of its instances, a run agent of the analysis, or a step, which a chat cannot address. */
    resolve(request: { readonly analysisId: string; readonly parentThreadId: string; readonly handle: string }): Promise<ChatTarget>;
    /**
     * Send one message to an instance. A message to a run agent whose run runs goes into its inbox with the wake flag,
     * and it answers its ask when it asks.
     */
    send(request: {
        readonly instance: AgentInstance;
        readonly text: string;
        /** The id of the call of the parent that sends. A second send of the same call makes no second item. */
        readonly callId: string;
        /** The turn that a message starts: the child workflow of the call. A message claims the instance for it. */
        readonly turnId: string;
        /** The handle of the sender. Absent: the conversation agent of the parent thread. */
        readonly from?: string;
        /** The thread of the chat that sends. A run agent replies to it under its chat handle. */
        readonly fromThread?: string;
        /** The message of the person behind a message to a run agent. The item carries it as its mark. */
        readonly person?: RunPersonMessage;
        /** The message only reaches a turn that runs, and it starts no turn: a message of a run agent to a step. */
        readonly onlyRunning?: boolean;
    }): Promise<SendOutcome>;
    /** The instances of a thread with their state. */
    instancesOf(parentThreadId: string): Promise<AgentInstance[]>;
    /** Record a send to a handle that the thread cannot address: no instance has it, or it names a step of a run. */
    refuseUnknown(request: {
        readonly parentThreadId: string;
        readonly handle: string;
        readonly text: string;
        readonly reason?: "unknown_handle" | "not_a_child";
    }): Promise<void>;
    /**
     * Claim the thread of an instance for a turn, and take its new messages. A second call of the same turn gives the
     * same messages. `opening` marks the first message as the start of the turn, and `items` holds the messages with no mark.
     */
    beginTurn(
        instanceThreadId: string,
        turnId: string,
    ): Promise<{ readonly opening: readonly ModelMessage[]; readonly items: readonly ModelMessage[]; readonly throughSeq: number }>;
    /** The stored view of an instance up to a row, thus a replay reads the same view. */
    historyOf(instanceThreadId: string, throughSeq: number): Promise<ModelMessage[]>;
    /**
     * Store the messages of a round of a turn. When no message waits in the inbox, store the close of the turn, count a
     * report, and release the thread. Gives the generation after the turn. Else the turn keeps the thread, and the end
     * gives the messages that wait, thus the turn continues with them. `final` releases the thread also when messages
     * wait: the next turn takes them.
     */
    endTurn(
        instanceThreadId: string,
        turnId: string,
        end: {
            readonly round: number;
            readonly opening: readonly ModelMessage[];
            readonly messages: readonly ModelMessage[];
            readonly status: "done" | "failed";
            readonly reported: boolean;
            /** The reference of the report, for example the id of the plan. */
            readonly reportRef?: string;
            /** The `seq` that keys the turn record, from the end of an earlier round. */
            readonly startSeq?: number;
            readonly final?: boolean;
        },
    ): Promise<TurnEnd>;
    /** The inbox of a round of a turn: the messages that arrive while the turn runs, taken at each step boundary. */
    inboxOf(instanceThreadId: string, turnId: string, round: number): LoopInbox;
    /** Release the thread of an instance whose turn ended with no write. */
    releaseTurn(instanceThreadId: string, turnId: string): Promise<void>;
    /**
     * The tools of an instance that send to its parent: `ask` and `progress`. A run agent has no parent thread, thus
     * it gets none here. The ask of a step waits with no cap, and it records the decision of the run.
     */
    toolsFor(
        instance: AgentInstance,
        turn: { readonly turnId: string; readonly generation: number; readonly clock?: TurnClock; readonly step?: StepAskContext },
    ): Tool[];
};

/** What the ask of a step records: the run of the step, and its latitude. */
export type StepAskContext = { readonly runId: string; readonly stepId: string; readonly latitude: Latitude };

const textOf = (item: InboxItem): string => (typeof item.payload.text === "string" ? item.payload.text : JSON.stringify(item.payload.text ?? null));

export function createAgentInstances(deps: AgentInstancesDeps): AgentInstances {
    const logger = (deps.logger ?? createNoopLogger()).named("harness.instances");
    const history = createThreadHistory(deps.pool, deps.logger);

    const stillRuns =
        deps.stillRuns ??
        (async (turnId: string): Promise<boolean> => {
            const status = await runOutside(() => DBOS.getWorkflowStatus(turnId));
            return status !== null && ACTIVE_STATUSES.has(status.status);
        });

    /** Take the new messages of an instance under a key, as the messages of a request. The same key gives the same messages. */
    const takeMessages = async (instanceThreadId: string, turnId: string, step: string): Promise<ModelMessage[]> => {
        const items = unwrapOrThrow(await takeItems(deps.pool, instanceThreadId, { turnId, step }));
        return items.map((item) => syntheticUserMessage(deps.kinds.entryOf(item.kind)?.render(item) ?? textOf(item)));
    };

    const askCapMs = deps.askCapMs ?? DEFAULT_ASK_CAP_MS;

    /** Decide a send on the row of the instance under its lock. An ask or a claim of a turn that no longer runs counts for nothing. */
    const decide = (
        client: TransactionQuerier,
        target: AgentInstance,
        request: {
            readonly text: string;
            readonly callId: string;
            readonly turnId: string;
            readonly from?: string;
            readonly fromThread?: string;
            readonly person?: RunPersonMessage;
            readonly onlyRunning?: boolean;
        },
    ): ResultAsync<SendOutcome, DbError> =>
        readInstance(client, target.threadId, { lock: true }).andThen((locked) => {
            const instance = locked ?? target;
            if (instance.kind === "run")
                return runLive(client, instance).andThen((live) =>
                    live ? decideForRun(client, instance, request) : decideForInstance(client, instance, request),
                );
            return decideForInstance(client, instance, request);
        });

    /** True when the run of a run agent runs and the run agent sent no outcome. Then a message wakes its thread. */
    const runLive = (client: TransactionQuerier, instance: AgentInstance): ResultAsync<boolean, DbError> =>
        tryQuery("instances.runLive", async () => {
            if (instance.runOutcome !== undefined || instance.runId === undefined) return false;
            const { rows } = await client.query<{ status: string }>("SELECT status FROM cortex_runs WHERE run_id = $1", [instance.runId]);
            return rows[0]?.status === "running";
        });

    /** A message to a run agent whose run runs: a message in its inbox that wakes it. */
    const decideForRun = (
        client: TransactionQuerier,
        instance: AgentInstance,
        request: { readonly text: string; readonly callId: string; readonly from?: string; readonly fromThread?: string; readonly person?: RunPersonMessage },
    ): ResultAsync<SendOutcome, DbError> => {
        const payload: ItemPayload = {
            from: request.from ?? (request.fromThread === undefined ? PARENT_HANDLE : chatHandleOf(request.fromThread)),
            to: instance.handle,
            instance: instance.threadId,
            generation: instance.generation,
            text: request.text,
            callId: request.callId,
        };
        // The run agent replies to the thread of the chat that wrote, under the handle of the chat.
        if (request.fromThread !== undefined) payload.replyTo = request.fromThread;
        if (request.person !== undefined) payload.person = request.person;
        const made = deps.kinds.itemOf("agent.message", {
            threadId: instance.threadId,
            source: `thread:${request.fromThread ?? request.from ?? "chat"}`,
            payload,
        });
        const message = { ...made, wake: true };
        const queue = (): ResultAsync<SendOutcome, DbError> =>
            putItemWith(client, message).map((): SendOutcome => ({ kind: "queued", instance, itemId: message.id }));
        // The person answers the ask of a run agent, never a chat, thus a message waits for the next step of the run agent.
        return queue();
    };

    const decideForInstance = (
        client: TransactionQuerier,
        locked: AgentInstance,
        request: {
            readonly text: string;
            readonly callId: string;
            readonly turnId: string;
            readonly from?: string;
            readonly person?: RunPersonMessage;
            readonly onlyRunning?: boolean;
        },
    ): ResultAsync<SendOutcome, DbError> =>
        okAsync<AgentInstance, DbError>(locked).andThen((instance) => {
            const runs = async (turnId: string): Promise<boolean> => {
                // A message claims the instance before its child workflow exists, thus a recent claim runs.
                const { rows } = await client.query<{ recent: boolean }>(
                    "SELECT active_turn_claimed_at > clock_timestamp() - make_interval(secs => $2) AS recent FROM cortex_analysis_threads WHERE thread_id = $1",
                    [instance.threadId, CLAIM_START_GRACE_SECONDS],
                );
                return rows[0]?.recent === true || (await stillRuns(turnId));
            };
            return ResultAsync.fromSafePromise(instance.activeTurnId === undefined ? Promise.resolve(false) : runs(instance.activeTurnId)).andThen(
                (runs): ResultAsync<SendOutcome, DbError> => {
                    const base = {
                        from: request.from ?? PARENT_HANDLE,
                        to: instance.handle,
                        instance: instance.threadId,
                        generation: instance.generation,
                        text: request.text,
                    };
                    const payload: ItemPayload = { ...base, callId: request.callId };
                    if (request.person !== undefined) payload.person = request.person;
                    const message = deps.kinds.itemOf("agent.message", {
                        threadId: instance.threadId,
                        source: `thread:${instance.parentThreadId ?? instance.analysisId}`,
                        payload,
                    });
                    // A message to a turn that runs waits in the inbox, and the turn takes it at its next step.
                    const queue = (): ResultAsync<SendOutcome, DbError> =>
                        putItemWith(client, message).map((): SendOutcome => ({ kind: "queued", instance, itemId: message.id }));
                    if (runs && instance.pendingAsk !== undefined) {
                        const { askId } = instance.pendingAsk;
                        const answer = deps.kinds.itemOf("agent.answer", {
                            threadId: instance.threadId,
                            source: `thread:${instance.parentThreadId ?? instance.analysisId}`,
                            payload: { ...base, askId },
                        });
                        // An ask takes one answer. A later message of the same ask waits for the next step of the turn.
                        return putItemWith(client, answer).andThen((put) =>
                            put === "duplicate" ? queue() : okAsync<SendOutcome, DbError>({ kind: "answered", instance, askId }),
                        );
                    }
                    if (runs) return queue();
                    if (request.onlyRunning === true) return okAsync<SendOutcome, DbError>({ kind: "refused", instance });
                    // The message claims the instance for the turn that it starts, thus a second message of the same reply finds it busy.
                    return putItemWith(client, message)
                        .andThen(() =>
                            tryMutation("instances.send.claim", () =>
                                client.query(
                                    `UPDATE cortex_analysis_threads SET active_turn_id = $2, active_turn_user_id = NULL, active_turn_claimed_at = clock_timestamp()
                                      WHERE thread_id = $1`,
                                    [instance.threadId, request.turnId],
                                ),
                            ),
                        )
                        .map((): SendOutcome => ({ kind: "message", instance, itemId: message.id }));
                },
            );
        });

    /** Clear the ask of an instance whose turn ended: nobody can answer it any more. */
    const clearAsk = (client: Querier, threadId: string): ResultAsync<unknown, DbError> =>
        tryMutation("instances.clearAsk", () =>
            client.query("UPDATE cortex_analysis_threads SET pending_ask_id = NULL, pending_ask_question = NULL WHERE thread_id = $1", [threadId]),
        );

    return {
        async start(request) {
            const instance = unwrapOrThrow(await startInstance(deps.pool, request));
            logger.info("a parent started an instance", { handle: instance.handle, threadId: instance.threadId, parentThreadId: request.parentThreadId });
            return instance;
        },

        async resolve(request) {
            return unwrapOrThrow(await resolveChatTarget(deps.pool, request));
        },

        async send(request) {
            const outcome = unwrapOrThrow(await withTransaction(deps.pool, "instances.send", (client) => decide(client, request.instance, request)));
            const { instance } = outcome;
            // A message to a run agent whose run runs wakes its thread, and a wake turn takes it.
            if (instance.kind === "run" && outcome.kind === "queued") await runOutside(() => deps.wake(instance.threadId)).catch(() => undefined);
            logger.info("a parent sent to its instance", {
                handle: instance.handle,
                threadId: instance.threadId,
                generation: instance.generation,
                decision: outcome.kind,
            });
            return outcome;
        },

        async refuseUnknown(request) {
            const recorded = await recordDeadLetter(deps.pool, {
                threadId: request.parentThreadId,
                handle: request.handle,
                kind: "agent.message",
                reason: request.reason ?? "unknown_handle",
                payload: { from: PARENT_HANDLE, to: request.handle, text: request.text },
            });
            if (recorded.isErr()) logger.warn("a refused send was not recorded", { handle: request.handle, op: recorded.error.op });
            logger.info("a parent sent to a handle that no instance has", { handle: request.handle, parentThreadId: request.parentThreadId });
        },

        async instancesOf(parentThreadId) {
            return unwrapOrThrow(await instancesOf(deps.pool, parentThreadId));
        },

        async beginTurn(instanceThreadId, turnId) {
            const claim = unwrapOrThrow(await claimThreadForUser(deps.pool, { threadId: instanceThreadId, turnId, userId: null, stillRuns }));
            if (claim.kind !== "claimed") throw new Error(`The turn ${turnId} could not claim the instance thread ${instanceThreadId}: ${claim.kind}.`);
            const throughSeq = unwrapOrThrow(await history.latestSeq(instanceThreadId)) ?? -1;
            const items = await takeMessages(instanceThreadId, turnId, "opening");
            const [first, ...rest] = items;
            return { opening: first === undefined ? [] : [withTurnStart(first, "notification"), ...rest], items, throughSeq };
        },

        async historyOf(instanceThreadId, throughSeq) {
            return throughSeq < 0 ? [] : unwrapOrThrow(await history.loadRecent(instanceThreadId, { throughSeq }));
        },

        async endTurn(instanceThreadId, turnId, end) {
            const close = { status: end.status } as const;
            const items = { turnId };
            const mode = end.final === true ? "always" : "if-empty";
            const release = (client: TransactionQuerier): ResultAsync<"released" | "items_waiting", DbError> =>
                releaseThreadWith(client, instanceThreadId, turnId, mode);
            const [first, ...rest] = end.opening;
            const rounds = [{ modelMessages: [...rest, ...end.messages], displayMessages: [] }];
            const written =
                first !== undefined
                    ? unwrapOrThrow(
                          await history.writeTurn(instanceThreadId, {
                              opening: { modelMessages: [first], displayMessages: [] },
                              rounds,
                              close,
                              items,
                              turnId,
                              release,
                          }),
                      )
                    : end.startSeq !== undefined
                      ? unwrapOrThrow(await history.writeTurn(instanceThreadId, { startSeq: end.startSeq, rounds, close, items, turnId, release }))
                      : undefined;
            if (written === undefined) {
                // A turn that stored nothing, for example a first turn that ended before its run, keeps no record.
                await this.releaseTurn(instanceThreadId, turnId);
            } else if (written.kind === "written" && written.released === false) {
                // A message arrived before the end: the turn keeps the thread, and it continues with the message.
                return { late: await takeMessages(instanceThreadId, turnId, `late:${end.round}`), startSeq: written.startSeq };
            }
            // A report counts one time for its turn, thus an end that runs again counts nothing more. Each end clears the ask.
            const counted = unwrapOrThrow(
                await tryMutation("instances.countReport", () =>
                    deps.pool.query<{ instance_generation: number }>(
                        `UPDATE cortex_analysis_threads
                            SET pending_ask_id = NULL, pending_ask_question = NULL,
                                instance_generation = instance_generation + CASE WHEN $2 AND instance_last_report_turn IS DISTINCT FROM $3 THEN 1 ELSE 0 END,
                                instance_last_report_ref = CASE WHEN $2 AND $4::text IS NOT NULL THEN $4 ELSE instance_last_report_ref END,
                                instance_last_report_turn = CASE WHEN $2 THEN $3 ELSE instance_last_report_turn END
                          WHERE thread_id = $1 RETURNING instance_generation`,
                        [instanceThreadId, end.reported, turnId, end.reportRef ?? null],
                    ),
                ),
            );
            return { generation: counted.rows[0]?.instance_generation ?? 0 };
        },

        inboxOf(instanceThreadId, turnId, round) {
            return {
                take: async ({ step }) => {
                    const key = `round:${round}:${step}`;
                    return DBOS.isInWorkflow() && !DBOS.isInStep()
                        ? await DBOS.runStep(() => takeMessages(instanceThreadId, turnId, key), { name: "instance.take" })
                        : await takeMessages(instanceThreadId, turnId, key);
                },
            };
        },

        async releaseTurn(instanceThreadId, turnId) {
            const released = await withTransaction(deps.pool, "instances.release", (client) =>
                releaseThreadWith(client, instanceThreadId, turnId, "always").andThen(() => clearAsk(client, instanceThreadId)),
            );
            if (released.isErr()) logger.warn("the thread of an instance was not released", { threadId: instanceThreadId, op: released.error.op });
        },

        toolsFor(instance, turn) {
            const parentThreadId = instance.parentThreadId;
            if (parentThreadId === null) return [];
            const common = { from: instance.handle, instance: instance.threadId, generation: turn.generation };
            const step = turn.step;
            const askTool = defineTool({
                id: "ask",
                inline: true,
                description:
                    step === undefined
                        ? "Ask the agent that gave you this task one question, when a fact that you need is missing and you cannot infer it. " +
                          "The call waits until the answer arrives, and it gives the answer. Then continue the task with it."
                        : "Ask the run agent one question that is truly ambiguous: an answer can save the work, and neither your briefing nor the data answers it. " +
                          "The plan was approved, thus a question is rare: answer yourself from the briefing first. When no answer can save the work, call report. " +
                          "The call waits until the run agent answers, and it gives the answer. Then continue the task with it.",
                inputSchema: z.object({ question: terminalTextSchema("One short question that names each missing fact, and why the task needs it.") }),
                view: "none",
                describeCall: "none",
                execute: async (input, ctx): Promise<Result<{ answer: string | null; note?: string }, ToolError>> => {
                    const askId = `${instance.threadId}:${ctx.invocationId}`;
                    const item = deps.kinds.itemOf("agent.ask", {
                        threadId: parentThreadId,
                        source: `instance:${instance.threadId}`,
                        payload:
                            step === undefined
                                ? { ...common, askId, question: input.question }
                                : { ...common, askId, question: input.question, stepId: step.stepId },
                    });
                    const put = unwrapOrThrow(
                        await withTransaction(deps.pool, "instances.ask", (client) =>
                            putItemWith(client, item).andThen((outcome) =>
                                tryMutation("instances.ask.pending", () =>
                                    client.query("UPDATE cortex_analysis_threads SET pending_ask_id = $2, pending_ask_question = $3 WHERE thread_id = $1", [
                                        instance.threadId,
                                        askId,
                                        input.question,
                                    ]),
                                ).map(() => outcome),
                            ),
                        ),
                    );
                    if (step !== undefined)
                        unwrapOrThrow(
                            await recordRunDecisionCounted(deps.pool, {
                                runId: step.runId,
                                callKey: askId,
                                kind: "step_ask",
                                stepId: step.stepId,
                                actor: "step",
                                latitude: step.latitude,
                                detail: { question: input.question },
                            }),
                        );
                    logger.info("an instance asked its parent", { handle: instance.handle, threadId: parentThreadId, generation: turn.generation });
                    if (put !== "duplicate" && item.wake) await runOutside(() => deps.wake(parentThreadId));
                    // The time of the wait is not time of the work, thus the clock of the turn stops during it.
                    turn.clock?.pause();
                    let answer: Awaited<ReturnType<typeof waitForAnswerItem>>;
                    try {
                        answer = await waitForAnswerItem({
                            pool: deps.pool,
                            watches: deps.watches,
                            threadId: instance.threadId,
                            turnId: turn.turnId,
                            askId,
                            signal: ctx.signal,
                            // The run agent answers the ask of a step, or it escalates it, thus the step waits with no cap.
                            deadlineMs: step === undefined ? askCapMs : null,
                            stillRuns: async () => {
                                if (await stillRuns(turn.turnId)) return true;
                                throw new Error(`The turn ${turn.turnId} of the ${instance.handle} no longer runs.`);
                            },
                        });
                    } finally {
                        turn.clock?.resume();
                    }
                    unwrapOrThrow(
                        await tryMutation("instances.ask.answered", () =>
                            deps.pool.query(
                                "UPDATE cortex_analysis_threads SET pending_ask_id = NULL, pending_ask_question = NULL WHERE thread_id = $1 AND pending_ask_id = $2",
                                [instance.threadId, askId],
                            ),
                        ),
                    );
                    if (answer === null) {
                        return ok({ answer: null, note: "No answer arrived in time. Continue with what you have: finish the task, or report what blocks it." });
                    }
                    return ok({ answer: answer.text });
                },
            });
            const progressTool = defineTool({
                id: "progress",
                inline: true,
                description:
                    "Tell the agent that gave you this task how the task goes, in one or two sentences. It wakes nobody, and a later note replaces it.",
                inputSchema: z.object({ text: z.string().min(1).describe("What you did and what comes next.") }),
                view: "none",
                describeCall: "none",
                execute: async (input, ctx) => {
                    const item = deps.kinds.itemOf("agent.progress", {
                        threadId: parentThreadId,
                        source: `instance:${instance.threadId}`,
                        payload: { ...common, seq: ctx.invocationId, text: input.text },
                    });
                    unwrapOrThrow(await withTransaction(deps.pool, "instances.progress", (client) => putItemWith(client, item)));
                    return ok({ sent: true });
                },
            });
            return [askTool, progressTool];
        },
    };
}

/**
 * Take the answer of an ask from the inbox of the thread that asks. Only the answer item of the ask is taken, thus the
 * other items of the thread wait for the next step of the turn. Gives `null` at the deadline, and waits with no deadline
 * for `null`. An answer that carries an error, for example of a run agent that failed, throws. `stillRuns` throws when
 * the turn of the thread no longer runs.
 */
export async function waitForAnswerItem(args: {
    readonly pool: Connectable;
    readonly watches: ThreadWatches;
    readonly threadId: string;
    readonly turnId: string;
    readonly askId: string;
    readonly signal: AbortSignal;
    readonly deadlineMs: number | null;
    readonly stillRuns?: () => Promise<boolean>;
}): Promise<{ readonly text: string; readonly payload: ItemPayload } | null> {
    const watch = await args.watches.watch(args.threadId);
    const deadline = args.deadlineMs === null ? undefined : Date.now() + args.deadlineMs;
    const itemId = `agent.answer:${args.askId}`;
    try {
        for (;;) {
            const answer = unwrapOrThrow(await takeItem(args.pool, args.threadId, itemId, { turnId: args.turnId, step: `ask:${args.askId}` }));
            if (answer !== null) {
                if (typeof answer.payload.error === "string") throw new Error(answer.payload.error);
                return { text: textOf(answer), payload: answer.payload };
            }
            if (args.signal.aborted) throw args.signal.reason;
            await args.stillRuns?.();
            const remaining = deadline === undefined ? ASK_FALLBACK_MS : deadline - Date.now();
            if (remaining <= 0) return null;
            await watch.next(Math.min(ASK_FALLBACK_MS, remaining), args.signal);
        }
    } finally {
        watch.close();
    }
}

/** The state of a run agent in the roster: it asks, its run runs, or its run ended with a status. */
function runAgentState(view: RunAgentView): string {
    if (view.instance.pendingAsk !== undefined) return "asking";
    return view.runStatus === "running" ? "working" : `run ${view.runStatus}`;
}

/**
 * The roster of a thread, as the context record of a turn gives it: the instances of the thread, then the run agents
 * that the thread subscribes to and the run agents of the running runs. `undefined` when the roster is empty.
 */
export function renderRoster(instances: readonly AgentInstance[], runAgents: readonly RunAgentView[] = []): string | undefined {
    if (instances.length === 0 && runAgents.length === 0) return undefined;
    const lines = [
        ...instances.map((instance) => `- ${instance.handle}: ${instance.state}, ${instance.generation} report(s)`),
        ...runAgents.map((view) => `- ${view.instance.handle}: run ${view.runId}, ${runAgentState(view)}, ${view.stepsEnded} of ${view.stepsTotal} steps`),
    ];
    return ["[Agent Roster]", "The agents of this conversation. Each one keeps its context between your messages.", ...lines].join("\n");
}

/** One turn of an instance, as the body of its sub-agent runs it. */
export type InstanceTurnRun = {
    readonly instance: AgentInstance;
    /** The stored view of the instance before the turn. Empty for its first turn. */
    readonly history: readonly ModelMessage[];
    /**
     * The new messages of the turn: the seed on the first turn, else the messages that the parent sent. With
     * `keepItems`, the first turn opens with the seed and then the messages, for a turn that an item starts.
     */
    readonly openingWith: (seed: string, options?: { readonly keepItems?: boolean }) => readonly ModelMessage[];
    /** The `ask` and `progress` tools of the turn. */
    readonly tools: readonly Tool[];
    /** The inbox of a round: the messages that arrive while the round runs. */
    inboxFor(round: number): LoopInbox;
    /**
     * Store a round of the turn. With no message in the inbox, the turn ends and releases the thread, and the end gives
     * the generation. Else the end gives the messages that arrived, and the turn continues with a next round. The round
     * at {@link MAX_LATE_ROUNDS} ends the turn, and the next turn takes the messages. An empty opening of a first round
     * stores no turn.
     */
    end(
        end: { readonly opening: readonly ModelMessage[]; readonly messages: readonly ModelMessage[]; readonly reported: boolean; readonly reportRef?: string },
        round: number,
    ): Promise<{ readonly generation: number } | { readonly late: readonly ModelMessage[] }>;
};

/** The rounds of one turn that take the messages that arrived at its end. A later message waits for the next turn. */
export const MAX_LATE_ROUNDS = 4;

/**
 * Begin a turn of an instance inside the body of its sub-agent: the claim and the take run once, and the history is
 * read up to the last row before the turn, thus a replay reads the same view.
 */
export async function beginInstanceTurn(args: {
    readonly instances: AgentInstances;
    readonly instanceThreadId: string;
    readonly turnId: string;
    readonly durably: <T>(name: string, run: () => Promise<T>) => Promise<T>;
    readonly readInstance: (threadId: string) => Promise<AgentInstance | null>;
    /** The clock of the turn that an ask stops while it waits. */
    readonly clock?: TurnClock;
}): Promise<InstanceTurnRun> {
    const { instances, instanceThreadId, turnId, durably } = args;
    const begun = await durably("instance.begin", async () => {
        const instance = await args.readInstance(instanceThreadId);
        if (instance === null) throw new Error(`The thread ${instanceThreadId} is no agent instance.`);
        return { instance, ...(await instances.beginTurn(instanceThreadId, turnId)) };
    });
    const history = await instances.historyOf(instanceThreadId, begun.throughSeq);
    // The `seq` of the turn record, from the first round that stored the turn. A replay of the ends gives it again.
    let startSeq: number | undefined;
    return {
        instance: begun.instance,
        history,
        openingWith: (seed, options) => {
            if (history.length > 0) return begun.opening;
            const first = withTurnStart({ role: "user", content: seed }, "notification");
            return options?.keepItems === true ? [first, ...begun.items] : [first];
        },
        tools: instances.toolsFor(begun.instance, { turnId, generation: begun.instance.generation + 1, clock: args.clock }),
        inboxFor: (round) => instances.inboxOf(instanceThreadId, turnId, round),
        end: async (end, round) => {
            const ended = await durably("instance.end", () =>
                instances.endTurn(instanceThreadId, turnId, {
                    ...end,
                    round,
                    startSeq,
                    status: end.reported ? "done" : "failed",
                    final: round >= MAX_LATE_ROUNDS,
                }),
            );
            if ("generation" in ended) return ended;
            startSeq = ended.startSeq;
            return { late: ended.late };
        },
    };
}

/** The result of a call of a parent whose message answered the question of its instance. The call starts no background call. */
export type AnswerSent = { readonly event: "answer_sent"; readonly message: string };

/** The result of a call of a parent whose message started no turn: an answer, a message that waits for the running turn, or a refusal. */
export type SendReply =
    | { readonly kind: "answer_sent"; readonly message: string }
    | { readonly kind: "queued"; readonly message: string }
    | { readonly kind: "refused"; readonly error: string };

/** The reply of a call whose send started no turn. `undefined` for a message that starts a turn. */
export function replyOfSend(sent: SendOutcome): SendReply | undefined {
    switch (sent.kind) {
        case "message":
            return undefined;
        case "answered":
            return { kind: "answer_sent", message: `The ${sent.instance.handle} got the answer and continues. Its report comes as a notification.` };
        case "queued":
            return {
                kind: "queued",
                message:
                    sent.instance.kind === "run"
                        ? `The ${sent.instance.handle} works, and it takes the message at its next step. Its reply comes as a message.`
                        : `The ${sent.instance.handle} works, and it takes the message at its next step. Its report comes as a notification.`,
            };
        case "refused":
            return { kind: "refused", error: `The turn of the ${sent.instance.handle} ended, thus it takes no message.` };
        default: {
            const exhaustive: never = sent;
            throw new Error(`unknown send outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** Run a write of a tool body once: a step in the body of a workflow, a plain call elsewhere. */
export async function durablyInBody<T>(name: string, run: () => Promise<T>): Promise<T> {
    return DBOS.isInWorkflow() && !DBOS.isInStep() ? await DBOS.runStep(run, { name }) : await run();
}

/** The patch of a chat turn body whose calls send to an instance. A turn that started before it runs each sub-agent in the call. */
export const AGENT_INSTANCES_PATCH = "agent-instances";

/** The instance that a call addresses: a new instance of a kind, or the instance with a handle. */
export type InstanceAddress = { readonly start: StartableKind } | { readonly to: string };

/** The placeholder of a background call that runs a turn of an agent. It names the agent, thus the parent can send to a new agent before its report. */
export function agentPlaceholderText(placeholder: string, handle: string): string {
    return `${placeholder} The call runs a turn of the agent ${handle}.`;
}

/** One turn of an instance, as the agent of its kind runs it in the call of the parent. */
export type InstanceRunner<R> = (instance: AgentInstance, ctx: ToolContext) => Promise<R>;

/**
 * A call of a parent to an instance: the start or the send, then the turn of the instance as the child of the call.
 * The place of the call in the order is taken before the first await, and each call waits for the start of the child
 * of the call before it. Thus the calls of one reply take their function ids in their order, and a replay gives each
 * call its own child. A turn that started before the instances, and a call outside a thread, start `direct`, and a
 * send there is refused.
 */
export async function callInstance<R>(args: {
    readonly order: CallLock;
    /** The instances and the pool of their threads. Absent: a start runs `direct`, and a send is refused. */
    readonly target:
        | {
              readonly instances: AgentInstances;
              readonly pool: Querier;
              /** Refusal message when a cross-user message to a run agent fails project-read verification. */
              readonly admitToRun?: (session: AgentSession, runId: string) => Promise<string | undefined>;
          }
        | undefined;
    readonly ctx: ToolContext;
    readonly address: InstanceAddress;
    readonly text: () => string;
    readonly direct: () => Promise<R>;
    readonly instance: InstanceRunner<R>;
}): Promise<{ readonly reply: SendReply } | { readonly result: R }> {
    const { ctx, target, address } = args;
    const ticket = args.order.reserve();
    const started = await ticket.run(async (): Promise<{ readonly reply: SendReply } | { readonly running: Promise<R> }> => {
        const threadId = ctx.session.scope.kind === "analysis" ? ctx.session.scope.threadId : undefined;
        const inBody = DBOS.isInWorkflow() && !DBOS.isInStep();
        const withInstances = target !== undefined && threadId !== undefined && (!inBody || (await DBOS.patch(AGENT_INSTANCES_PATCH)));
        if (!withInstances) {
            if ("start" in address) return { running: args.direct() };
            return { reply: { kind: "refused", error: "This conversation has no agents to send to." } };
        }
        // A thread id comes only with the scope of an analysis, thus the scope is the scope of an analysis here.
        const { analysisId, projectId } = analysisScopeOf(ctx.session.scope);
        const { sent, reply } = await durablyInBody("start" in address ? "agent.start" : "agent.send", async () => {
            // The turn of the instance is the child workflow of the call.
            const turnId = inBody ? subAgentWorkflowId(DBOS.workflowID ?? "", ctx.invocationId) : ctx.invocationId;
            const handle = "to" in address ? address.to : address.start;
            const resolved: ChatTarget =
                "start" in address
                    ? {
                          kind: "instance",
                          instance: await target.instances.start({ analysisId, projectId, parentThreadId: threadId, kind: address.start, startId: turnId }),
                      }
                    : await target.instances.resolve({ analysisId, parentThreadId: threadId, handle: address.to });
            if (resolved.kind === "not_a_child") {
                await target.instances.refuseUnknown({ parentThreadId: threadId, handle, text: args.text(), reason: "not_a_child" });
                return {
                    sent: undefined,
                    reply: {
                        kind: "refused" as const,
                        error: `${handle} is a step of a run. Only the run agent of the run talks to its steps: send to the run agent.`,
                    },
                };
            }
            if (resolved.kind === "none") {
                await target.instances.refuseUnknown({ parentThreadId: threadId, handle, text: args.text() });
                const known = (await target.instances.instancesOf(threadId)).map((candidate) => candidate.handle);
                const names = known.length === 0 ? "This conversation has no agents." : `The agents of this conversation: ${known.join(", ")}.`;
                return { sent: undefined, reply: { kind: "refused" as const, error: `No agent has the handle ${handle}. ${names}` } };
            }
            const { instance } = resolved;
            if (instance.runId !== undefined && target.admitToRun !== undefined) {
                const refusal = await target.admitToRun(ctx.session, instance.runId);
                if (refusal !== undefined) {
                    return { sent: undefined, reply: { kind: "refused" as const, error: refusal } };
                }
            }
            const taken =
                instance.kind === "run" && DBOS.workflowID !== undefined
                    ? unwrapOrThrow(await lastPersonMessageOf(target.pool, { threadId, turnId: DBOS.workflowID }))
                    : undefined;
            const outcome = await target.instances.send({
                instance,
                text: args.text(),
                callId: ctx.invocationId,
                turnId,
                fromThread: threadId,
                person: taken === undefined ? undefined : { ...taken, userId: ctx.session.identity.user },
            });
            return { sent: outcome, reply: replyOfSend(outcome) };
        });
        if (reply !== undefined || sent === undefined) return { reply: reply ?? { kind: "refused", error: "The message reached no agent." } };
        // The turn of an instance is a background call from its start: the promote does not wait for a message of the user.
        const background = ctx.background === undefined ? undefined : { ...ctx.background, whenPromoted: () => Promise.resolve() };
        const { handle } = sent.instance;
        const running = args.instance(sent.instance, { ...ctx, background }).catch((err: unknown) => {
            if (err instanceof BackgroundedCallSignal)
                throw new BackgroundedCallSignal({ ...err.backgrounded, text: agentPlaceholderText(err.backgrounded.text, handle) });
            throw err;
        });
        return { running };
    });
    return "reply" in started ? started : { result: await started.running };
}
