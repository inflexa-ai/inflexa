/**
 * `report` — the honest exit of an agent when it cannot fulfil the loop that it drives (see the
 * harness-sandbox-agents spec). A step has no `done` tool: its deliverable is its persisted files, so a clean
 * end of the turn after it writes them is the implicit success. A call of `report` is the alternative to an
 * inline result that the harness would launder into a green run.
 *
 * This module is the canonical home of the tool. Each loop that offers it — the step agent, the planner
 * (`tools/research/generate-plan.ts`), the run agent (`agents/run-agent.ts`), the analogical reasoner
 * (`tools/research/generate-analogy-report.ts`) and the data profiler (`tasks/data-profile.ts`) — shares one id, one input schema and one result through
 * `createReportBlockerToolFor`. Only what a blocker *means* differs for each loop, so each call site gives its
 * own `blockedWhen` prose. The result of the call carries the reason, and the body selects the blocker from the
 * recorded calls of the run (`blockerOf`). Thus a replay selects the same blocker.
 */

import { ok } from "neverthrow";
import { z } from "zod";

import type { LoopStep } from "../../loop/run-loop.js";
import { terminalTextSchema } from "../terminal-text.js";
import { defineTool, type Tool } from "../define-tool.js";

/** The id of the blocker of an agent: its report to the agent that started it, with no result. */
export const REPORT_TOOL_ID = "report";

export type BlockerOutcome = {
    readonly kind: "blocker";
    readonly reason: string;
};

/** The one input that each `report` takes, wherever it is offered. */
const ReportBlockerInputSchema = z.object({
    reason: terminalTextSchema(
        "What blocks the work, stated as a fact: the missing or unreadable input, or the capability that is not available, and what you tried.",
    ),
});

/** The result of a call: the blocker that the call recorded. */
const BlockerResultSchema = z.object({ kind: z.literal("blocker"), reason: z.string(), message: z.string() });

type BlockerResult = z.infer<typeof BlockerResultSchema>;

export type ReportBlockerDeps = {
    /**
     * What a blocker means in THIS loop: which loop the call ends and the
     * conditions that warrant it. Composed into the shared terminal contract,
     * so a description can never promise a loop this instance does not end.
     */
    readonly blockedWhen: string;
    /** The id of the tool. Absent: `report`. */
    readonly id?: typeof REPORT_TOOL_ID;
};

/**
 * Build the `report` tool for one loop. The id, the input schema and
 * the terminal contract ("pass a reason, then stop") are fixed here; the call
 * site supplies only the per-loop meaning.
 */
export function createReportBlockerToolFor(deps: ReportBlockerDeps): Tool<z.infer<typeof ReportBlockerInputSchema>, BlockerResult> {
    return defineTool({
        id: deps.id ?? REPORT_TOOL_ID,
        inline: true,
        description: `Terminal. ${deps.blockedWhen} Pass a clear reason. Stop immediately after calling — take no further actions.`,
        inputSchema: ReportBlockerInputSchema,
        view: "none",
        describeCall: "none",
        execute: (input) =>
            Promise.resolve(
                ok({ kind: "blocker" as const, reason: input.reason, message: "Blocker recorded. You are done — stop now and do not take further actions." }),
            ),
    });
}

/** The blocker that a run recorded: the reason of the first `report` call, in call order, whose result is ok. */
export function blockerOf(steps: readonly LoopStep[]): BlockerOutcome | null {
    for (const step of steps) {
        for (const call of step.calls) {
            if (call.toolName !== REPORT_TOOL_ID || call.output?.outcome !== "ok") continue;
            const result = BlockerResultSchema.safeParse(call.output.value);
            if (result.success) return { kind: "blocker", reason: result.data.reason };
        }
    }
    return null;
}

/**
 * The `report` of a step agent. The report is final: the step ends with no deliverables and a blocked reason, and
 * its dependents do not run. `onReport` records the decision of the run, inside the step of the call.
 */
export function createStepReportTool(
    onReport?: (reason: string, invocationId: string) => Promise<void>,
): Tool<z.infer<typeof ReportBlockerInputSchema>, BlockerResult> {
    const tool = createReportBlockerToolFor({
        blockedWhen:
            "Ends this analysis step with no deliverables, and the report is final. Call it when no answer can save the step: " +
            "required inputs are missing or unreadable, the requested analysis is infeasible with the available data and packages, " +
            "or you cannot produce the persisted deliverables (scripts, output files, figures). Do NOT improvise an inline result and " +
            "narrate it: if you cannot persist real output files, report.",
    });
    if (onReport === undefined) return tool;
    const reported: Tool<z.infer<typeof ReportBlockerInputSchema>, BlockerResult> = {
        ...tool,
        execute: async (input, ctx) => {
            await onReport(input.reason, ctx.invocationId);
            return tool.execute(input, ctx);
        },
    };
    return reported;
}
