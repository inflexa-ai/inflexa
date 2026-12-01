/**
 * The kinds of the items of a run agent. The run workflow puts the events of the steps into the inbox of the run agent:
 * a submitted summary, a reported blocker, a failed step, and the end of the steps. Only a decision wakes the run agent,
 * thus a submitted summary waits for its next turn. The run agent reports to the subscribed threads with `agent.report`.
 */

import { CALL_ITEM_PRIORITY } from "../background/kinds.js";
import { agentHeader } from "./agent-kinds.js";
import type { ItemPayload } from "./items.js";
import type { KindEntry } from "./kinds.js";

const textOf = (value: ItemPayload[string] | undefined): string => (typeof value === "string" ? value : JSON.stringify(value ?? null));

const listOf = (value: ItemPayload[string] | undefined): string[] =>
    Array.isArray(value) ? value.flatMap((entry) => (typeof entry === "string" ? [entry] : [])) : [];

export type RunAgentItemKind = "step.submitted" | "step.reported" | "step.failed" | "run.steps.ended" | "agent.report";

/**
 * The payload of the items that a run agent puts into a subscribed thread. Each one carries the run id, thus a host
 * can show it on the launch of that run. The ask, the progress, and the report share the header fields of an agent.
 */
export type RunAgentChatItemPayload = {
    /** The handle of the run agent, for example `run-3f9a1c2e`. */
    readonly from: string;
    /** The thread of the run agent. */
    readonly instance: string;
    readonly generation: number;
    readonly runId: string;
};

/**
 * `agent.ask` of a run agent: the open question to the person. It wakes no chat, because the person answers it. An ask
 * with a fallback carries the answer that applies (`fallback`: its text, or the words "accept the blocker") and the
 * deadline (`fallbackAt`, ISO 8601).
 */
export type RunAgentAskPayload = RunAgentChatItemPayload & {
    readonly askId: string;
    readonly question: string;
    /** The choices of the answer. Empty when the person writes the answer. */
    readonly options: { id: string; label: string }[];
    readonly fallback?: string;
    /** The option that the fallback picks. */
    readonly fallbackOption?: string;
    readonly fallbackAt?: string;
};

/** `agent.progress` of a run agent: a note that wakes nobody. A later note of the same run agent replaces it. */
export type RunAgentProgressPayload = RunAgentChatItemPayload & { readonly seq: string; readonly text: string };

/** `agent.report` of a run agent at the end of its run: the synthesis and its path, or the reason of the report. It wakes. */
export type RunAgentReportPayload = RunAgentChatItemPayload & { readonly text: string; readonly synthesisPath: string | null };

function entry(fields: Omit<KindEntry, "audience" | "priority">): KindEntry {
    return { audience: "notification", priority: CALL_ITEM_PRIORITY, ...fields };
}

/** The text of the end of the steps: what ended, and how the run agent ends the run. */
function renderStepsEnded(payload: ItemPayload): string {
    const completed = listOf(payload.completed);
    const failed = listOf(payload.failed);
    const lines = [
        `[run ${textOf(payload.runId)}] No step of the run runs now, and no step can start.`,
        `Completed: ${completed.length === 0 ? "none" : completed.join(", ")}.`,
        `Failed, blocked, or not run: ${failed.length === 0 ? "none" : failed.join(", ")}.`,
    ];
    if (payload.synthesis !== true) {
        lines.push("This run has no synthesis. End the run with report: give the result of the step and the path of its summary.");
    } else if (payload.summaries !== true) {
        lines.push("No step submitted a summary, thus submit cannot run. End the run with report, and give the reason.");
    } else {
        lines.push("Write the synthesis now and submit it. Call report only when the step summaries are empty or incoherent.");
    }
    if (typeof payload.methods === "string" && payload.methods.length > 0) lines.push("", payload.methods);
    return lines.join("\n");
}

export const RUN_AGENT_KINDS: Readonly<Record<RunAgentItemKind, KindEntry>> = {
    "step.submitted": entry({
        idOf: (payload) => `step.submitted:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        coalesceKeyOf: (payload) => `run:${textOf(payload.runId)}:submitted`,
        wakes: () => false,
        render: (item) =>
            `[run ${textOf(item.payload.runId)}] A step submitted its summary. The latest is ${textOf(item.payload.stepId)}, ` +
            `with its summary at ${textOf(item.payload.summaryPath)}. Read a summary with read_file when you need it.`,
        display: (item) => ({ title: `${textOf(item.payload.stepId)} submitted`, detail: textOf(item.payload.summaryPath) }),
    }),
    "step.reported": entry({
        idOf: (payload) => `step.reported:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)}] The step ${textOf(item.payload.stepId)} reported a blocker: ${textOf(item.payload.reason)} ` +
            "The report is final: the step has no result, and its dependents do not run. The other steps continue.",
        display: (item) => ({ title: `${textOf(item.payload.stepId)} reported`, detail: textOf(item.payload.reason) }),
    }),
    "step.failed": entry({
        idOf: (payload) => `step.failed:${textOf(payload.runId)}:${textOf(payload.stepId)}`,
        wakes: () => true,
        render: (item) =>
            `[run ${textOf(item.payload.runId)}] The step ${textOf(item.payload.stepId)} failed: ${textOf(item.payload.error)} ` +
            "Its dependents do not run. The other steps continue.",
        display: (item) => ({ title: `${textOf(item.payload.stepId)} failed`, detail: textOf(item.payload.error) }),
    }),
    "run.steps.ended": entry({
        idOf: (payload) => `run.steps.ended:${textOf(payload.runId)}`,
        wakes: () => true,
        render: (item) => renderStepsEnded(item.payload),
        display: (item) => ({ title: "Steps ended", detail: `${listOf(item.payload.completed).length} completed` }),
    }),
    "agent.report": entry({
        idOf: (payload) => `agent.report:${textOf(payload.instance)}:${textOf(payload.generation)}`,
        wakes: () => true,
        render: (item) => `${agentHeader(item)}\n${textOf(item.payload.text)}`,
        display: (item) => ({ title: `${textOf(item.payload.from)} reports`, detail: textOf(item.payload.text) }),
    }),
};
