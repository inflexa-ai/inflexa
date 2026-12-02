/**
 * watch — the chat agent follows a run that it did not start. The call subscribes the thread of the chat to the run
 * with the mode `wake`, as a launch does, thus the report, the failure, and the messages of the run agent wake the
 * chat. A run that the chat launched notifies it already.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { runAgentHandleOf } from "../agents/run-agent.js";
import { scopeResource } from "../auth/types.js";
import { unwrapOrThrow } from "../lib/result.js";
import type { Querier } from "../state/db.js";
import { runsOfName, subscribeThread } from "../state/run-subscriptions.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";

const inputSchema = z.object({
    run: z.string().min(1).describe("The run id, or the handle of its run agent, for example run-3f9a1c2e."),
});

export type WatchOutput = {
    readonly runId: string;
    readonly agent: string;
    readonly status: string;
    readonly watching: boolean;
    readonly note?: string;
};

export function createWatchTool(pool: Querier): Tool<z.infer<typeof inputSchema>, WatchOutput> {
    return defineTool({
        id: "watch",
        inline: true,
        description:
            "Follow a run of this analysis that you did not start, for example a run of a different chat or of the plans page. " +
            "Then the report, the failure, and the messages of its run agent come to you as notifications, as for a run that you launch. " +
            "A run that you launched notifies you already.",
        inputSchema,
        view: { input: (input) => input, result: (_input, result) => result },
        describeCall: (input) => input.run,
        execute: async (input, ctx): Promise<Result<WatchOutput, ToolError>> => {
            const { analysisId, threadId } = ctx.session.scope;
            if (threadId === undefined)
                throw new Error(`watch runs only in a thread, and the analysis ${scopeResource(ctx.session.scope).resourceId} gave none.`);
            const runs = unwrapOrThrow(await runsOfName(pool, { analysisId, name: input.run.trim() }));
            const [run, other] = runs;
            if (run === undefined)
                return err({ error: `No run of this analysis has the id or the handle ${input.run}. inspect_run lists the runs.`, retryable: false });
            if (other !== undefined)
                return err({ error: `The handle ${input.run} names more than one run: ${run.runId} and ${other.runId}. Give the run id.`, retryable: false });
            const agent = runAgentHandleOf(run.runId);
            if (run.status !== "running")
                return ok({ runId: run.runId, agent, status: run.status, watching: false, note: "The run ended already. inspect_run gives its outputs." });
            unwrapOrThrow(await subscribeThread(pool, { runId: run.runId, threadId, mode: "wake" }));
            return ok({ runId: run.runId, agent, status: run.status, watching: true });
        },
    });
}
