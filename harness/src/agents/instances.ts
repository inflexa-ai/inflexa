/**
 * The agent instances of a thread, as their parent and their own turns use them.
 *
 * A parent sends one message to an instance. When the instance asks, the message is the answer of the ask, and the
 * call of the parent only acknowledges it. When the turn of the instance runs and does not ask, the send is refused.
 * Else the message starts the next turn of the instance, which the call of the parent runs as its child workflow.
 *
 * A turn of an instance claims the thread of the instance, takes its new messages, reads its history, and at its end
 * stores its messages with a turn record and releases the thread. Thus the next turn continues with the context of
 * the earlier turns. The topology is a strict tree: the instance sends only `agent.ask` and `agent.progress` to its
 * parent, and the parent sends only to its own instances. Each send is logged, and a refused send is a dead letter.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import type { ModelMessage } from "ai";
import { ok, okAsync, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ThreadWatches } from "../app/thread-stream.js";
import { runOutside } from "../background/promote.js";
import { claimThreadForUser, releaseThreadWith } from "../inbox/claim.js";
import { putItemWith, takeItems, type InboxItem } from "../inbox/items.js";
import type { KindRegistry } from "../inbox/kinds.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { unwrapOrThrow } from "../lib/result.js";
import { syntheticUserMessage, withTurnStart } from "../memory/ai-sdk-message-storage.js";
import { createThreadHistory } from "../memory/thread-history.js";
import { ensureInstance, instancesOf, readInstance, recordDeadLetter, type AgentInstance, type InstanceKind } from "../state/agent-instances.js";
import type { Querier } from "../state/db.js";
import { defineTool, type Tool, type ToolError } from "../tools/define-tool.js";
import { terminalTextSchema } from "../tools/terminal-text.js";

/** The sender of a message of a parent: the agent of the parent thread. */
export const PARENT_HANDLE = "conversation agent";

/** The interval of the fallback read of an ask that waits. */
const ASK_FALLBACK_MS = 1_000;

const ACTIVE_STATUSES: ReadonlySet<string> = new Set(["PENDING", "ENQUEUED"]);

export type AgentInstancesDeps = {
    readonly pool: Querier & Connectable;
    readonly kinds: KindRegistry;
    readonly watches: ThreadWatches;
    /** Starts a wake turn on a free parent thread. */
    readonly wake: (threadId: string) => Promise<void>;
    /** Decides if the turn that holds an instance still runs. Absent: the status of its workflow in DBOS. */
    readonly stillRuns?: (turnId: string) => Promise<boolean>;
    readonly logger?: Logger;
};

/** How a message of a parent to an instance ended. */
export type SendOutcome =
    | { readonly kind: "message"; readonly instance: AgentInstance; readonly itemId: string }
    | { readonly kind: "answered"; readonly instance: AgentInstance; readonly askId: string }
    | { readonly kind: "refused"; readonly reason: "busy" | "already_answered"; readonly instance: AgentInstance };

/** One turn of an instance after its claim: the stored view of the instance and the new messages of the turn. */
export type InstanceTurn = {
    readonly history: readonly ModelMessage[];
    readonly opening: readonly ModelMessage[];
};

export type AgentInstances = {
    /** The instance of a kind of a thread. The first call makes its thread. */
    ensure(request: { readonly analysisId: string; readonly parentThreadId: string; readonly kind: InstanceKind }): Promise<AgentInstance>;
    /** Send one message of a parent to its instance. */
    send(request: {
        readonly analysisId: string;
        readonly parentThreadId: string;
        readonly kind: InstanceKind;
        readonly text: string;
        /** The id of the call of the parent that sends. A second send of the same call makes no second item. */
        readonly callId: string;
    }): Promise<SendOutcome>;
    /** The instances of a thread with their state. */
    instancesOf(parentThreadId: string): Promise<AgentInstance[]>;
    /** Claim the thread of an instance for a turn, and take its new messages. A second call of the same turn gives the same messages. */
    beginTurn(instanceThreadId: string, turnId: string): Promise<{ readonly opening: readonly ModelMessage[]; readonly throughSeq: number }>;
    /** The stored view of an instance up to a row, thus a replay reads the same view. */
    historyOf(instanceThreadId: string, throughSeq: number): Promise<ModelMessage[]>;
    /**
     * Store the messages of a turn with its turn record, count a report, and release the thread. Gives the generation
     * after the turn. A second call of the same turn stores nothing more.
     */
    endTurn(
        instanceThreadId: string,
        turnId: string,
        end: {
            readonly opening: readonly ModelMessage[];
            readonly messages: readonly ModelMessage[];
            readonly status: "done" | "failed";
            readonly reported: boolean;
        },
    ): Promise<number>;
    /** Release the thread of an instance whose turn ended with no write. */
    releaseTurn(instanceThreadId: string, turnId: string): Promise<void>;
    /** The tools of an instance that send to its parent: `ask` and `progress`. */
    toolsFor(instance: AgentInstance, turn: { readonly turnId: string; readonly generation: number; readonly answerTool: string }): Tool[];
};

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

    const deadLetter = async (instance: AgentInstance, kind: string, reason: string, payload: unknown): Promise<void> => {
        const recorded = await recordDeadLetter(deps.pool, { threadId: instance.parentThreadId, handle: instance.handle, kind, reason, payload });
        if (recorded.isErr()) logger.warn("a refused send was not recorded", { handle: instance.handle, op: recorded.error.op });
    };

    const lockInstance = (client: TransactionQuerier, threadId: string): ResultAsync<void, DbError> =>
        tryQuery("instances.lock", () => client.query("SELECT 1 FROM cortex_analysis_threads WHERE thread_id = $1 FOR UPDATE", [threadId])).map(
            () => undefined,
        );

    return {
        async ensure(request) {
            return unwrapOrThrow(await ensureInstance(deps.pool, request));
        },

        async send(request) {
            const instance = unwrapOrThrow(await ensureInstance(deps.pool, request));
            // A claim of a turn that no longer runs, for example of a canceled child, holds no instance.
            const busy = instance.activeTurnId !== undefined && instance.pendingAsk === undefined && (await stillRuns(instance.activeTurnId));
            const base = { from: PARENT_HANDLE, to: instance.handle, instance: instance.threadId, generation: instance.generation, text: request.text };
            const outcome = unwrapOrThrow(
                await withTransaction(deps.pool, "instances.send", (client) =>
                    lockInstance(client, instance.threadId).andThen((): ResultAsync<SendOutcome, DbError> => {
                        if (instance.pendingAsk !== undefined) {
                            const { askId } = instance.pendingAsk;
                            const answer = deps.kinds.itemOf("agent.answer", {
                                threadId: instance.threadId,
                                source: `thread:${instance.parentThreadId}`,
                                payload: { ...base, askId },
                            });
                            return putItemWith(client, answer).map((put): SendOutcome =>
                                put === "duplicate" ? { kind: "refused", reason: "already_answered", instance } : { kind: "answered", instance, askId },
                            );
                        }
                        if (busy) return okAsync<SendOutcome, DbError>({ kind: "refused", reason: "busy", instance });
                        const message = deps.kinds.itemOf("agent.message", {
                            threadId: instance.threadId,
                            source: `thread:${instance.parentThreadId}`,
                            payload: { ...base, callId: request.callId },
                        });
                        return putItemWith(client, message).map((): SendOutcome => ({ kind: "message", instance, itemId: message.id }));
                    }),
                ),
            );
            logger.info("a parent sent to its instance", {
                handle: instance.handle,
                threadId: instance.threadId,
                generation: instance.generation,
                decision: outcome.kind === "refused" ? outcome.reason : outcome.kind,
            });
            if (outcome.kind === "refused") await deadLetter(instance, outcome.reason === "busy" ? "agent.message" : "agent.answer", outcome.reason, base);
            return outcome;
        },

        async instancesOf(parentThreadId) {
            return unwrapOrThrow(await instancesOf(deps.pool, parentThreadId));
        },

        async beginTurn(instanceThreadId, turnId) {
            const claim = unwrapOrThrow(await claimThreadForUser(deps.pool, { threadId: instanceThreadId, turnId, userId: null, stillRuns }));
            if (claim.kind !== "claimed") throw new Error(`The turn ${turnId} could not claim the instance thread ${instanceThreadId}: ${claim.kind}.`);
            const throughSeq = unwrapOrThrow(await history.latestSeq(instanceThreadId)) ?? -1;
            const items = unwrapOrThrow(await takeItems(deps.pool, instanceThreadId, { turnId, step: "opening" }));
            const messages = items.map((item) => syntheticUserMessage(deps.kinds.entryOf(item.kind)?.render(item) ?? textOf(item)));
            const [first, ...rest] = messages;
            return { opening: first === undefined ? [] : [withTurnStart(first, "notification"), ...rest], throughSeq };
        },

        async historyOf(instanceThreadId, throughSeq) {
            return throughSeq < 0 ? [] : unwrapOrThrow(await history.loadRecent(instanceThreadId, { throughSeq }));
        },

        async endTurn(instanceThreadId, turnId, end) {
            const [first, ...rest] = end.opening;
            if (first !== undefined) {
                unwrapOrThrow(
                    await history.writeTurn(instanceThreadId, {
                        opening: { modelMessages: [first], displayMessages: [] },
                        rounds: [{ modelMessages: [...rest, ...end.messages], displayMessages: [] }],
                        close: { status: end.status },
                        items: { turnId },
                        turnId,
                        release: (client) => releaseThreadWith(client, instanceThreadId, turnId, "always"),
                    }),
                );
            } else {
                await this.releaseTurn(instanceThreadId, turnId);
            }
            const counted = end.reported
                ? await tryMutation("instances.countReport", () =>
                      deps.pool.query<{ instance_generation: number }>(
                          `UPDATE cortex_analysis_threads SET instance_generation = instance_generation + 1, pending_ask_id = NULL, pending_ask_question = NULL
                            WHERE thread_id = $1 RETURNING instance_generation`,
                          [instanceThreadId],
                      ),
                  ).map((result) => result.rows[0]?.instance_generation)
                : okAsync<number | undefined, DbError>(undefined);
            const generation = unwrapOrThrow(await counted) ?? unwrapOrThrow(await readInstance(deps.pool, instanceThreadId))?.generation;
            return generation ?? 0;
        },

        async releaseTurn(instanceThreadId, turnId) {
            const released = await withTransaction(deps.pool, "instances.release", (client) => releaseThreadWith(client, instanceThreadId, turnId, "always"));
            if (released.isErr()) logger.warn("the thread of an instance was not released", { threadId: instanceThreadId, op: released.error.op });
        },

        toolsFor(instance, turn) {
            const common = { from: instance.handle, instance: instance.threadId, generation: turn.generation };
            const askTool = defineTool({
                id: "ask",
                inline: true,
                description:
                    "Ask the agent that gave you this task one question, when a fact that you need is missing and you cannot infer it. " +
                    "The call waits until the answer arrives, and it gives the answer. Then continue the task with it.",
                inputSchema: z.object({ question: terminalTextSchema("One short question that names each missing fact, and why the task needs it.") }),
                view: "none",
                describeCall: "none",
                execute: async (input, ctx): Promise<Result<{ answer: string }, ToolError>> => {
                    const askId = `${instance.threadId}:${ctx.invocationId}`;
                    const item = deps.kinds.itemOf("agent.ask", {
                        threadId: instance.parentThreadId,
                        source: `instance:${instance.threadId}`,
                        payload: { ...common, askId, question: input.question, answerTool: turn.answerTool },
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
                    logger.info("an instance asked its parent", { handle: instance.handle, threadId: instance.parentThreadId, generation: turn.generation });
                    if (put !== "duplicate" && item.wake) await runOutside(() => deps.wake(instance.parentThreadId));
                    const answer = await waitForAnswer(askId, ctx.signal);
                    unwrapOrThrow(
                        await tryMutation("instances.ask.answered", () =>
                            deps.pool.query(
                                "UPDATE cortex_analysis_threads SET pending_ask_id = NULL, pending_ask_question = NULL WHERE thread_id = $1 AND pending_ask_id = $2",
                                [instance.threadId, askId],
                            ),
                        ),
                    );
                    return ok({ answer });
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
                        threadId: instance.parentThreadId,
                        source: `instance:${instance.threadId}`,
                        payload: { ...common, seq: ctx.invocationId, text: input.text },
                    });
                    unwrapOrThrow(await withTransaction(deps.pool, "instances.progress", (client) => putItemWith(client, item)));
                    return ok({ sent: true });
                },
            });

            /** Take the answer of the ask from the inbox of the instance. Only an answer reaches an instance that asks. */
            async function waitForAnswer(askId: string, signal: AbortSignal): Promise<string> {
                const watch = await deps.watches.watch(instance.threadId);
                try {
                    for (;;) {
                        const items = unwrapOrThrow(await takeItems(deps.pool, instance.threadId, { turnId: turn.turnId, step: `ask:${askId}` }));
                        const answer = items.find((item) => item.kind === "agent.answer" && item.payload.askId === askId);
                        if (answer !== undefined) return textOf(answer);
                        if (signal.aborted) throw signal.reason;
                        await watch.next(ASK_FALLBACK_MS, signal);
                    }
                } finally {
                    watch.close();
                }
            }

            return [askTool, progressTool];
        },
    };
}

/** The id of the terminal tool of an instance agent that has no terminal tool of its own. */
export const REPORT_TOOL_ID = "report";

/**
 * The terminal tool of an instance agent that has no terminal tool of its own. Its result is the report of the turn.
 * An agent with a terminal tool, for example the planner with `submit_plan`, reports with that tool and gets no `report`.
 */
export function createReportTool(): Tool<{ text: string }, { report: string }> {
    return defineTool({
        id: REPORT_TOOL_ID,
        description: "Report the result of the task to the agent that gave it to you. Call it one time, at the end of the task. Then stop.",
        inputSchema: z.object({ text: terminalTextSchema("The result of the task, complete enough to act on without the conversation.") }),
        view: "none",
        describeCall: "none",
        execute: (input) => Promise.resolve(ok({ report: input.text })),
    });
}

/** The text of the last `report` call of a run, or `undefined` when the agent did not report. */
export function reportOf(
    steps: readonly { readonly calls: readonly { readonly toolName: string; readonly output?: { readonly outcome: string; readonly value?: unknown } }[] }[],
): string | undefined {
    let report: string | undefined;
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.toolName !== REPORT_TOOL_ID || call.output?.outcome !== "ok") continue;
            const parsed = z.object({ report: z.string() }).safeParse(call.output.value);
            if (parsed.success) report = parsed.data.report;
        }
    }
    return report;
}

/** The roster of a thread, as the context record of a turn gives it. `undefined` for a thread with no instance. */
export function renderRoster(instances: readonly AgentInstance[]): string | undefined {
    if (instances.length === 0) return undefined;
    const lines = instances.map((instance) => `- ${instance.handle}: ${instance.state}, ${instance.generation} report(s)`);
    return ["[Agent Roster]", "The agents of this conversation. Each one keeps its context between your messages.", ...lines].join("\n");
}

/** One turn of an instance, as the body of its sub-agent runs it. */
export type InstanceTurnRun = {
    readonly instance: AgentInstance;
    /** The stored view of the instance before the turn. Empty for its first turn. */
    readonly history: readonly ModelMessage[];
    /** The new messages of the turn: the seed on the first turn, else the messages that the parent sent. */
    readonly openingWith: (seed: string) => readonly ModelMessage[];
    /** The `ask` and `progress` tools of the turn. */
    readonly tools: readonly Tool[];
    /** Store the turn and release the thread. Gives the generation after the turn. */
    end(end: { readonly opening: readonly ModelMessage[]; readonly messages: readonly ModelMessage[]; readonly reported: boolean }): Promise<number>;
};

/**
 * Begin a turn of an instance inside the body of its sub-agent: the claim and the take run once, and the history is
 * read up to the last row before the turn, thus a replay reads the same view.
 */
export async function beginInstanceTurn(args: {
    readonly instances: AgentInstances;
    readonly instanceThreadId: string;
    readonly turnId: string;
    readonly answerTool: string;
    readonly durably: <T>(name: string, run: () => Promise<T>) => Promise<T>;
    readonly readInstance: (threadId: string) => Promise<AgentInstance | null>;
}): Promise<InstanceTurnRun> {
    const { instances, instanceThreadId, turnId, durably } = args;
    const begun = await durably("instance.begin", async () => {
        const instance = await args.readInstance(instanceThreadId);
        if (instance === null) throw new Error(`The thread ${instanceThreadId} is no agent instance.`);
        return { instance, ...(await instances.beginTurn(instanceThreadId, turnId)) };
    });
    const history = await instances.historyOf(instanceThreadId, begun.throughSeq);
    return {
        instance: begun.instance,
        history,
        openingWith: (seed) => (history.length === 0 ? [withTurnStart({ role: "user", content: seed }, "notification")] : begun.opening),
        tools: instances.toolsFor(begun.instance, { turnId, generation: begun.instance.generation + 1, answerTool: args.answerTool }),
        end: (end) => durably("instance.end", () => instances.endTurn(instanceThreadId, turnId, { ...end, status: end.reported ? "done" : "failed" })),
    };
}

/** The result of a call of a parent whose message answered the question of its instance. The call starts no background call. */
export type AnswerSent = { readonly event: "answer_sent"; readonly message: string };

/** The result of a call of a parent whose message did not start a turn: an acknowledged answer, or a refusal. */
export type SendReply = { readonly kind: "answer_sent"; readonly message: string } | { readonly kind: "refused"; readonly error: string };

/** The reply of a call whose send started no turn. `undefined` for a message that starts a turn. */
export async function replyOfSend(pool: Querier, sent: SendOutcome): Promise<SendReply | undefined> {
    switch (sent.kind) {
        case "message":
            return undefined;
        case "answered":
            return {
                kind: "answer_sent",
                message: `The ${sent.instance.handle} got the answer and continues. Its report comes as the result of its running call.`,
            };
        case "refused": {
            if (sent.reason === "already_answered") return { kind: "refused", error: `The question of the ${sent.instance.handle} was already answered.` };
            const turnId = sent.instance.activeTurnId;
            const { rows } =
                turnId === undefined
                    ? { rows: [] }
                    : await pool.query<{ short_id: string }>(
                          "SELECT short_id FROM cortex_background_calls WHERE child_workflow_id = $1 AND state = 'running'",
                          [turnId],
                      );
            const running = rows[0] === undefined ? "" : ` in the call ${rows[0].short_id}`;
            return {
                kind: "refused",
                error: `The ${sent.instance.handle} works on an earlier message${running}. Its report comes as a notification. Wait for it.`,
            };
        }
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
