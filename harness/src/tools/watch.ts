/**
 * watch — the chat agent follows a run that it did not start, or one step of a run. A watch of a run subscribes the
 * thread of the chat to the run with the mode `wake`, as a launch does, thus the report, the failure, and the messages
 * of the run agent wake the chat. A watch of a step puts the start or the end of the step into the inbox of the chat,
 * which no subscription of a run gives.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { runAgentHandleOf } from "../agents/run-agent.js";
import { analysisScopeOf, scopeResource } from "../auth/types.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { runsOfName, stepEventPassed, stepStatusOf, subscribeThread, watchStep, type StepWatchEvent } from "../state/run-subscriptions.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";

const inputSchema = z.object({
    run: z.string().min(1).describe("The run id, or the handle of its run agent, for example run-3f9a1c2e."),
    step: z.string().min(1).optional().describe("The id of one step of the run, for example T1S2. Absent: the whole run."),
    event: z.enum(["started", "ended"]).optional().describe("The event of the step: its start or its end. Absent: ended."),
});

export type WatchOutput = {
    readonly runId: string;
    readonly agent: string;
    readonly step?: string;
    readonly event?: StepWatchEvent;
    readonly status: string;
    readonly watching: boolean;
    readonly note?: string;
};

export function createWatchTool(pool: Querier): Tool<z.infer<typeof inputSchema>, WatchOutput> {
    return defineTool({
        id: "watch",
        inline: true,
        description:
            "Get a notification when work of a run ends. With no step: the report, the failure, and the messages of the run agent of a run that you did not start, " +
            "for example a run of a different chat. A run that you launched notifies you already. With a step: the start or the end of that step, of any run. " +
            "A notification starts your next turn, thus you do not wait for it.",
        inputSchema,
        view: { input: (input) => input, result: (_input, result) => result },
        describeCall: (input) => (input.step === undefined ? input.run : `${input.run} ${input.step}`),
        execute: async (input, ctx): Promise<Result<WatchOutput, ToolError>> => {
            const { analysisId, threadId } = analysisScopeOf(ctx.session.scope);
            if (threadId === undefined)
                throw new Error(`watch runs only in a thread, and the analysis ${scopeResource(ctx.session.scope).resourceId} gave none.`);
            const runs = unwrapOrThrow(await runsOfName(pool, { analysisId, name: input.run.trim() }));
            const [run, other] = runs;
            if (run === undefined)
                return err({ error: `No run of this analysis has the id or the handle ${input.run}. inspect_run lists the runs.`, retryable: false });
            if (other !== undefined)
                return err({ error: `The handle ${input.run} names more than one run: ${run.runId} and ${other.runId}. Give the run id.`, retryable: false });
            const agent = runAgentHandleOf(run.runId);
            if (input.step !== undefined) {
                const step = input.step.trim();
                const status = unwrapOrThrow(await stepStatusOf(pool, { runId: run.runId, stepId: step }));
                if (status === undefined) return err({ error: `The run ${agent} has no step ${step}. inspect_run lists its steps.`, retryable: false });
                const event = input.event ?? "ended";
                const passed = stepEventPassed(event, status);
                if (passed !== undefined)
                    return ok({
                        runId: run.runId,
                        agent,
                        step,
                        event,
                        status,
                        watching: false,
                        note: event === "ended" ? `${passed} inspect_run gives its outputs.` : passed,
                    });
                unwrapOrThrow(await watchStep(pool, { runId: run.runId, stepId: step, threadId, event }));
                return ok({ runId: run.runId, agent, step, event, status, watching: true });
            }
            if (run.status !== "running")
                return ok({ runId: run.runId, agent, status: run.status, watching: false, note: "The run ended already. inspect_run gives its outputs." });
            unwrapOrThrow(await subscribeThread(pool, { runId: run.runId, threadId, mode: "wake" }));
            return ok({ runId: run.runId, agent, status: run.status, watching: true });
        },
    });
}
