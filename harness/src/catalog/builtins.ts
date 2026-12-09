/**
 * The built-in agents. A host can add and remove the attachments of each one, and it cannot change a prompt: a custom
 * agent of the same role, a clone for example, changes it. `BUILTIN_AGENT_INFO` holds what a host shows of each one,
 * and this module adds the prompt.
 */

import { BUILTIN_AGENT_INFO, type BuiltinAgentInfo } from "../contracts/builtins.js";
import { analogicalReasonerPrompt } from "../prompts/analogical-reasoner.js";
import { conversationPrompt } from "../prompts/conversation.js";
import { plannerPrompt } from "../prompts/planner.js";
import { reportSessionPrompt } from "../prompts/report-session.js";
import { analystPrompt } from "../prompts/sandbox/analyst.js";
import { dataProfilerPrompt } from "../prompts/sandbox/data-profiler.js";
import { drugAnalystPrompt } from "../prompts/sandbox/drug-analyst.js";
import { runAgentPrompt } from "../prompts/run-agent.js";
import type { BuiltinAgentId } from "./types.js";

export type BuiltinAgent = BuiltinAgentInfo & {
    /** The prompt body. The harness adds the parts that each agent of the role shares, for example the tools and the skills. */
    readonly prompt: string;
    readonly defaultMaxSteps?: number;
};

const PROMPTS: Readonly<Record<BuiltinAgentId, string>> = {
    inflexa: conversationPrompt,
    planner: plannerPrompt,
    analyst: analystPrompt,
    "drug-analyst": drugAnalystPrompt,
    "data-profiler": dataProfilerPrompt,
    runner: runAgentPrompt,
    analogy: analogicalReasonerPrompt,
    reporter: reportSessionPrompt,
};

export const BUILTIN_AGENTS: readonly BuiltinAgent[] = BUILTIN_AGENT_INFO.map((info) => ({ ...info, prompt: PROMPTS[info.id] }));

export const BUILTIN_AGENT_IDS: ReadonlySet<string> = new Set(BUILTIN_AGENTS.map((agent) => agent.id));

/** The fallback executor of a step whose agent the catalog does not hold. */
export const DEFAULT_EXECUTOR_ID = "analyst";

export function builtinAgent(id: BuiltinAgentId): BuiltinAgent {
    const agent = BUILTIN_AGENTS.find((candidate) => candidate.id === id);
    // BuiltinAgentId is a closed union, and BUILTIN_AGENTS holds one entry for each member.
    if (agent === undefined) throw new Error(`no built-in agent "${id}"`);
    return agent;
}
