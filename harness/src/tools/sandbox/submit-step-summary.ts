/**
 * `submit` of a step agent: the summary of the step, in the summary continuation after the task (see the
 * harness-sandbox-agents spec). Each step agent declares the tool from its first request, and the task masks it,
 * because the tool set sits in the prefix that the prompt cache and a signed thinking block bind to. The summary is
 * the input of the last accepted call, which the body reads from the recorded calls.
 */

import { ok } from "neverthrow";
import { z } from "zod";

import type { LoopStep } from "../../loop/run-loop.js";
import { recordedInputOf } from "../../loop/tool-adapter.js";
import { defineTool, type Tool } from "../define-tool.js";

export const SUBMIT_STEP_SUMMARY_TOOL_ID = "submit";

const SubmitStepSummaryInputSchema = z.object({
    summary: z.string().trim().min(1).describe("The summary of the step in markdown: what the step found, with the numbers and the files that hold them."),
});

export function createSubmitStepSummaryTool(): Tool {
    return defineTool({
        id: SUBMIT_STEP_SUMMARY_TOOL_ID,
        inline: true,
        description:
            "Submit the summary of this step, when the harness asks for it after the task. Never call it during the task: the harness refuses it there. " +
            "The last summary that you submit is the summary of the step.",
        inputSchema: SubmitStepSummaryInputSchema,
        view: "none",
        describeCall: "none",
        execute: () => Promise.resolve(ok({ accepted: true })),
    });
}

/** The markdown of the last accepted `submit` of the recorded calls, or `undefined` when no call submitted a summary. */
export function submittedSummaryOf(steps: readonly LoopStep[]): string | undefined {
    let summary: string | undefined;
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.toolName !== SUBMIT_STEP_SUMMARY_TOOL_ID || call.output?.outcome !== "ok") continue;
            const input = recordedInputOf(SubmitStepSummaryInputSchema, call.input);
            if (input !== undefined) summary = input.summary;
        }
    }
    return summary;
}
