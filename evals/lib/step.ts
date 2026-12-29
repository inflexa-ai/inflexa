/** The briefing of a step, made from the facts of a case by the function that the scheduler calls. */

import { composeStepBriefing, type TemplateBrief, type UpstreamHandoff } from "@inflexa-ai/harness/prompts/briefing.js";
import type { AnalysisStep } from "@inflexa-ai/harness/schemas/workflow-state.js";

import { evalProjectMap, sourceProfiles, type StudyProfile } from "./project.js";
import { ANALYSIS_ID, workingDirOf } from "./sandbox.js";

export type StepSpec = {
    readonly stepId: string;
    readonly agent: string;
    readonly name: string;
    readonly question: string;
    /** What the step produces, as the planner writes it. */
    readonly description?: string;
    readonly constraints?: readonly string[];
    readonly acceptance: readonly string[];
    readonly profile: StudyProfile | null;
    readonly upstream?: readonly UpstreamHandoff[];
    /** The constraints of the analysis memory, as the user stated them. */
    readonly memoryConstraints?: readonly string[];
    /** A template step runs the template of its grounding. Absent: an open step. */
    readonly kind?: "template";
    /** The knowledge grounding of the plan step, and the template contract that the scheduler fetched for it. */
    readonly grounding?: NonNullable<AnalysisStep["grounding"]>;
    readonly template?: TemplateBrief;
    /** Why the briefing holds no template contract for a grounding that names a template. */
    readonly templateNotRetrieved?: string;
    /** The request that the plan answers. */
    readonly request?: string;
    /** The goal of the analysis memory. Absent: the transcriptional response of the bulk fixtures. */
    readonly goal?: string;
};

/** The briefing of a step, as the scheduler composes it at dispatch. */
export function stepBriefingOf(spec: StepSpec): string {
    return composeStepBriefing({
        step: {
            id: spec.stepId,
            name: spec.name,
            track: spec.stepId.slice(0, 2),
            step_type: "analysis",
            question: spec.question,
            ...(spec.description === undefined ? {} : { description: spec.description }),
            constraints: spec.constraints === undefined ? undefined : [...spec.constraints],
            acceptance_criteria: [...spec.acceptance],
            depends_on: (spec.upstream ?? []).map((handoff) => handoff.stepId),
            status: "pending",
            agent: spec.agent,
            maxSteps: 200,
            kind: spec.kind,
            ...(spec.grounding === undefined ? {} : { grounding: spec.grounding }),
        },
        ...(spec.template === undefined ? {} : { template: spec.template }),
        ...(spec.templateNotRetrieved === undefined ? {} : { templateNotRetrieved: spec.templateNotRetrieved }),
        ...(spec.request === undefined ? {} : { request: spec.request }),
        workspace: { analysisId: ANALYSIS_ID, workingDir: workingDirOf({ agentId: spec.agent, stepId: spec.stepId }) },
        profiles: spec.profile === null ? [] : sourceProfiles(spec.profile),
        projectMap: evalProjectMap(),
        upstream: spec.upstream ?? [],
        memory: {
            goal: spec.goal ?? "Find the transcriptional response to the treatment.",
            constraints: (spec.memoryConstraints ?? []).map((text, i) => ({ id: `c${String(i).padStart(7, "0")}`, text, origin: "user" as const })),
        },
    });
}
