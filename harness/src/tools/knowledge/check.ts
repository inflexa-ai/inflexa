/**
 * `knowledge_check` — the drafted steps against the rules, once, before
 * `submit`. A violation names the rule and the permitted alternatives.
 * The planner revises once. There is no loop: the host counts the calls of
 * one plan generation, and past `CHECK_CALL_LIMIT` the tool answers with a
 * typed refusal and never reaches the service. A small model that cannot
 * satisfy a finding otherwise rephrases the step until the plan times out.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { defineTool, withToolCallRecord, type Tool, type ToolError, type WithToolCallRecord } from "../define-tool.js";
import type { CheckResponse, KnowledgeClient, KnowledgeRejected, KnowledgeSnapshotMismatch, KnowledgeUnavailable } from "./client.js";
import type { SnapshotPin } from "./pin.js";
import { SituationFieldsSchema, toPreferences, toSituation } from "./situation.js";

export type KnowledgeCheckDeps = {
    readonly client: KnowledgeClient;
    /** The release the plan pinned on its first recommend answer. The check sends it, thus another release refuses the call. */
    readonly pin?: SnapshotPin;
    /** Called for each answer of the tool, a refusal too. The loop folds it after the round, thus a replay calls it again. */
    readonly onCheck?: () => void;
};

export type KnowledgeCheckOutput = WithToolCallRecord<
    CheckResponse | KnowledgeUnavailable | KnowledgeRejected | KnowledgeSnapshotMismatch,
    { readonly checked: true }
>;

/** The checks one plan generation may run. Two is a draft and one revision; the third is slack. */
export const CHECK_CALL_LIMIT = 3;

/** The maximum number of drafted steps accepted in one check request, matching the knowledge service limit. */
export const MAX_DRAFTED_STEPS = 100;

const DraftedStepSchema = z.object({
    step_type: z
        .enum([
            "signal_normalization",
            "cohort_assembly",
            "qc_sample_structure",
            "normalization_diagnostics",
            "filter_low_counts",
            "normalize",
            "model_design",
            "differential_expression",
            "shrink_lfc",
            "multiple_testing",
            "sensitivity_fits",
            "permutation_calibration",
            "dose_response_fit",
            "benchmark_dose_sets",
            "point_of_departure",
            "exposure_margin",
            "trajectory_classification",
            "reference_module_score",
            "classifier_call",
            "compendium_connectivity",
            "enrichment",
            "variance_partition",
            "tf_activity",
            "pathway_activity",
            "signature_scoring",
            "deconvolution",
            "coexpression",
            "clustering",
            "survival",
            "transcript_level",
            "annotation",
            "report",
        ])
        .describe("The kind of work the drafted step does."),
    method: z.string().min(1).describe("The method as the step names it, for example `DESeq2 Wald test` or `edgeR quasi-likelihood`."),
    method_id: z
        .string()
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the recommend-answer method id shape: M- plus four digits.
        .regex(/^M-\d{4}$/)
        .optional()
        .describe(
            "The catalog method id from the `knowledge_recommend` skeleton (`method.id` or the matching entry in `step_methods`, for example `M-0001`), copied whenever the step uses a recommended method. With it the check matches the method exactly and ignores the wording.",
        ),
    package: z.string().optional().describe("The main package of the step, for example `DESeq2`."),
    parameters: z
        .array(z.object({ name: z.string().min(1), value: z.union([z.string(), z.number(), z.boolean()]) }))
        .optional()
        .describe("The key parameters of the step, for example `alpha`, `min_count`, `lfc_shrink`, `rank_metric`."),
    outcome: z
        .string()
        .optional()
        .describe("The outcome the step states when a flag of `knowledge_recommend` removes inference, copied from the flag, for example `descriptive_only`."),
});

/** `ok`, or the counts of the findings, plus the steps the check did not assess and the steps outside the walk of the question when there are any. */
function describeFindings(result: CheckResponse): string {
    const parts = [result.ok ? "ok" : `${result.violations.length} violation(s), ${result.warnings.length} warning(s)`];
    const notAssessed = result.not_assessed?.length ?? 0;
    const outsideWalk = result.outside_walk?.length ?? 0;
    if (notAssessed > 0) parts.push(`${notAssessed} not assessed`);
    if (outsideWalk > 0) parts.push(`${outsideWalk} outside the walk`);
    return parts.join(", ");
}

const KnowledgeCheckInputSchema = SituationFieldsSchema.extend({
    steps: z
        .array(DraftedStepSchema)
        .min(1)
        .max(MAX_DRAFTED_STEPS)
        .describe(`The drafted method steps, one entry per step type (at most ${MAX_DRAFTED_STEPS}).`),
});

const CHECKED = { checked: true } as const;

export function createKnowledgeCheckTool(deps: KnowledgeCheckDeps): Tool<z.infer<typeof KnowledgeCheckInputSchema>, KnowledgeCheckOutput> {
    let calls = 0;
    return defineTool({
        id: "knowledge_check",
        concurrent: true,
        description:
            "Check the method steps you drafted for an expression analysis against the rules of the Inflexa knowledge service. " +
            "After a `knowledge_recommend` answer, `submit` takes a plan only when a check of the draft ran. " +
            "Send the same situation (including `preferred_language`, when set) you sent to `knowledge_recommend` and the drafted steps: the step type, the method as the step names it, `method_id` copied from the skeleton (`method.id` or `step_methods`) whenever available, its package, its key parameters, and `outcome` copied from any flag that removes inference or stops the step (for example `descriptive_only`). " +
            "The answer lists `violations` (a forbidden method, or an inferential test on a design that a flag limits) and `warnings` (a method outside the set the rules name, a parameter that differs from a sourced default, a required parameter that the step does not state, or a parameter value that a slot of the template script refuses), each with the rule id and the permitted alternatives. " +
            "Revise a violated step once, then submit. A warning is advice: keep the step when the data gives a reason, and state the reason in the step. `ok: true` means no finding on the assessed steps. " +
            "`not_assessed` lists the steps that no rule covers; the check neither passed nor failed them, so submit them as drafted. " +
            "`outside_walk` lists the assessed steps that the `knowledge_recommend` answer of this situation does not hold, thus that answer gave no claim of such a step; the `message` of the entry names the request that adds the step, or says that none does. " +
            "The plan can cite no claim for such a step until a `knowledge_recommend` call with the named request gives its claims and its script. An entry is not a finding, and it does not change `ok`. " +
            "`match: unavailable` means the service did not answer, and `match: snapshot_mismatch` means the service moved to another release than the one your recommend answer came from; in both cases submit the draft as it is. " +
            `The host accepts ${CHECK_CALL_LIMIT} checks per plan; after that the tool refuses and you submit with the findings you have.`,
        inputSchema: KnowledgeCheckInputSchema,
        view: "none",
        describeCall: ({ steps }) => `${steps.length} drafted step(s)`,
        describeResult: (_input, result: KnowledgeCheckOutput) => ("ok" in result ? describeFindings(result) : result.match),
        execute: async (input): Promise<Result<KnowledgeCheckOutput, ToolError>> => {
            calls += 1;
            if (calls > CHECK_CALL_LIMIT) {
                return ok(
                    withToolCallRecord(
                        {
                            match: "rejected" as const,
                            message: `The host accepts ${CHECK_CALL_LIMIT} checks per plan, and this is call ${calls}. Submit the plan with the findings of the last check.`,
                            issues: [],
                        },
                        CHECKED,
                    ),
                );
            }
            const { steps, ...fields } = input;
            const answer = await deps.client.check(toSituation(fields), steps, deps.pin?.get(), toPreferences(fields));
            return ok(withToolCallRecord(answer, CHECKED));
        },
        foldCallRecord: () => deps.onCheck?.(),
    });
}
