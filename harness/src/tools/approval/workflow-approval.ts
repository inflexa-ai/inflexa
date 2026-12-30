/**
 * The approval of a workflow. A chat turn and a sandbox step raise an ask in a step, and they wait for the answer
 * with a durable wait of their body, thus a recovery waits again for the same ask. The ask row records the workflow
 * that waits, and the answer of a host goes to that workflow.
 */

import { DBOS } from "@dbos-inc/dbos-sdk";
import { z } from "zod";

import type { AskPart } from "../../contracts/chat-parts.js";
import type { ApprovalDecision, LoopOptions } from "../../loop/run-loop.js";
import { stepUuid } from "../workspace/edit-file.js";
import type { AskReply, AskRequest } from "./contract.js";
import { askPartOf, type AskGateway, type AskRaiseOutcome, type AskScope } from "./gateway.js";
import type { AnswerOutcome } from "./queries.js";

/** A chat turn waits half an hour for the answer of an ask, and then the ask expires. */
export const DEFAULT_ASK_WAIT_SECONDS = 30 * 60;

/**
 * One wait of an ask that waits until an answer comes, in seconds. The wait loops on it. A stop that the workflow does
 * not see as a signal, for example the cancel of a run from a different process, leaves the `recv` behind, and that
 * `recv` waits no longer than this.
 */
export const UNTIL_ANSWERED_WAIT_SECONDS = 60 * 60;

const AskReplySchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("once") }),
    z.object({ kind: z.literal("always") }),
    z.object({ kind: z.literal("reject"), feedback: z.string().optional() }),
]);

/** The topic of the message that carries the answer of one ask to its workflow. */
function askTopic(askId: string): string {
    return `ask:${askId}`;
}

export type WorkflowApprovalOpts = {
    readonly gateway: AskGateway;
    /** The workflow that waits. The id of each ask comes from it and the id of the call, thus a replay raises the same ask. */
    readonly workflowId: string;
    /** Read at each ask: a resume can give the work the credential of another organization or its first one. */
    readonly scopeNow: () => Omit<AskScope, "workflowId">;
    /** The prefix of the names of the steps, for example `chat-turn`. */
    readonly stepPrefix: string;
    readonly emitPart: (part: AskPart) => Promise<void>;
    /** A stop of the work: the wait ends, the ask is `aborted`, and the approver throws the reason. */
    readonly signal?: AbortSignal;
    /**
     * How long the ask waits before it expires, or `until-answered`. A sandbox step waits until an answer comes: its
     * machine goes away after the idle period of its lease, thus the wait costs no compute, and the person can be away.
     */
    readonly waitSeconds: number | "until-answered";
    /** One wait of `until-answered`, in seconds. A test gives a short one. */
    readonly untilAnsweredWaitSeconds?: number;
};

/** The approver of a loop that runs in the body of a workflow. */
export function workflowApproval(opts: WorkflowApprovalOpts): NonNullable<LoopOptions["approve"]> {
    const { gateway, emitPart, signal } = opts;
    const seenCallIds = new Map<string, number>();
    return async (request, call): Promise<ApprovalDecision> => {
        const seen = (seenCallIds.get(call.toolCallId) ?? 0) + 1;
        seenCallIds.set(call.toolCallId, seen);
        const id = stepUuid(seen === 1 ? `${opts.workflowId}:ask:${call.toolCallId}` : `${opts.workflowId}:ask-repeat:${seen}:${call.toolCallId}`);
        const scope: AskScope = { ...opts.scopeNow(), workflowId: opts.workflowId };
        // Earlier releases checkpointed this step as "granted" | "pending"; accept both shapes on replay.
        const raised: AskRaiseOutcome | "pending" | "granted" = await DBOS.runStep(() => gateway.raise(id, request, scope), {
            name: `${opts.stepPrefix}.ask`,
        });
        const outcome: AskRaiseOutcome =
            typeof raised === "string"
                ? {
                      kind: raised === "granted" ? "resolved" : "pending",
                      ask: {
                          status: raised === "granted" ? "resolved" : "pending",
                          reply: raised === "granted" ? { kind: "always" } : null,
                          analysisId: scope.analysisId,
                          userId: scope.userId,
                          orgId: scope.orgId,
                          workflowId: scope.workflowId ?? null,
                          title: request.title,
                          command: request.command,
                          detail: request.detail ?? null,
                          grantKey: request.grantKey ?? request.command,
                          grantScope: request.grantScope ?? "analysis",
                      },
                  }
                : raised;
        const shown: AskRequest = {
            ...request,
            title: outcome.ask.title,
            command: outcome.ask.command,
            detail: outcome.ask.detail ?? undefined,
        };
        switch (outcome.kind) {
            case "mismatch":
                if (outcome.ask.status === "pending" && outcome.ask.workflowId === opts.workflowId) {
                    await DBOS.runStep(() => gateway.abort(id), { name: `${opts.stepPrefix}.ask-mismatch-abort` });
                }
                return { kind: "denied", feedback: "Approval request did not match the stored ask for this call id." };
            case "resolved": {
                const replyKind = outcome.ask.reply?.kind;
                if (replyKind !== "once" && replyKind !== "always") {
                    return { kind: "denied", feedback: "Stored approval had no valid approval reply." };
                }
                await emitPart(askPartOf(id, shown, "resolved", replyKind));
                return { kind: "approved" };
            }
            case "rejected": {
                await emitPart(askPartOf(id, shown, "rejected", "reject"));
                return { kind: "denied", feedback: outcome.ask.reply?.kind === "reject" ? outcome.ask.reply.feedback : undefined };
            }
            case "aborted":
                await emitPart(askPartOf(id, shown, "aborted"));
                throw signal?.reason ?? new DOMException("The work stopped.", "AbortError");
            case "expired":
                await emitPart(askPartOf(id, shown, "expired"));
                return { kind: "denied", feedback: "The approval expired unanswered." };
            case "pending":
                break;
        }
        await emitPart(askPartOf(id, shown, "pending"));

        const stopped =
            signal === undefined
                ? undefined
                : new Promise<"stopped">((resolve) => {
                      if (signal.aborted) resolve("stopped");
                      signal.addEventListener("abort", () => resolve("stopped"), { once: true });
                  });
        const waitOnce = async (seconds: number): Promise<unknown> => {
            const received = DBOS.recv<unknown>(askTopic(id), seconds);
            return stopped === undefined ? await received : await Promise.race([received, stopped]);
        };
        let answered: unknown;
        if (opts.waitSeconds === "until-answered") {
            // `recv` gives null at the end of each wait with no message. Each wait is a checkpoint, thus a replay waits again for the same ask.
            do answered = await waitOnce(opts.untilAnsweredWaitSeconds ?? UNTIL_ANSWERED_WAIT_SECONDS);
            while (answered === null);
        } else {
            answered = await waitOnce(opts.waitSeconds);
        }
        if (answered === "stopped") {
            await DBOS.runStep(() => gateway.abort(id), { name: `${opts.stepPrefix}.ask-abort` });
            await emitPart(askPartOf(id, shown, "aborted"));
            throw signal?.reason ?? new DOMException("The work stopped.", "AbortError");
        }
        const reply = AskReplySchema.safeParse(answered);
        if (!reply.success) {
            await DBOS.runStep(() => gateway.expire(id), { name: `${opts.stepPrefix}.ask-expire` });
            await emitPart(askPartOf(id, shown, "expired"));
            return { kind: "denied", feedback: "The approval expired unanswered." };
        }
        if (reply.data.kind === "reject") {
            await emitPart(askPartOf(id, shown, "rejected", "reject"));
            return { kind: "denied", feedback: reply.data.feedback };
        }
        await emitPart(askPartOf(id, shown, "resolved", reply.data.kind));
        return { kind: "approved" };
    };
}

/** Answer an ask, and send the answer to the workflow that waits for it, in the process that runs that workflow. */
export async function sendAskAnswer(gateway: AskGateway, askId: string, reply: AskReply): Promise<AnswerOutcome> {
    const outcome = await gateway.answer(askId, reply);
    if (outcome !== "applied") return outcome;
    const workflowId = await gateway.workflowOf(askId);
    if (workflowId !== null) await DBOS.send(workflowId, reply, askTopic(askId));
    return outcome;
}
