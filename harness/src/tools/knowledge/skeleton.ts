/**
 * The plan skeleton: the procedure of the service folded into the steps of a
 * plan, with the agent, the packages, the dependencies, the caveats, the
 * alternatives, the disputed sides, the forbidden methods, the environment,
 * and the grounding of each step filled from the answer. It is
 * the one representation the planner receives: the procedure itself never
 * reaches the model, thus nothing the procedure holds may be lost here. A
 * small model edits a skeleton where it fails to compose a plan from a
 * procedure; a frontier model pays nothing for it. The skeleton carries only
 * the fields the answer can fill. The question, the acceptance criteria, the
 * resources, and the step budget come from the data profile, and the planner
 * adds them.
 *
 * The fold is fixed: one cohort assembly step when the procedure holds one
 * (the sample exclusions and the sum of technical replicates, before any
 * other step reads the counts), one QC step, one differential expression
 * step that holds the filter, the normalization, the design, the test, the
 * shrinkage, and the multiple testing (the templates cover the same span),
 * one enrichment step on its own track, and one report step. A group with
 * no step in the procedure is absent from the skeleton.
 *
 * A step whose own template reads the output of another template gets its
 * own group, because a fold keeps the template of the central step alone and
 * it would drop the others. Thus the four steps of the dose-response chain
 * (the benchmark dose of each gene, the benchmark dose of each gene set, the
 * point of departure, and the exposure margin) are four groups of one track,
 * in that order, and each of the other four new steps is a group of its own.
 *
 * The central step of a group names the method of the skeleton step, and it
 * gives the alternatives, the template, and the environment: an alternative
 * of a folded step (a normalization in the differential expression group)
 * is not a permitted replacement of the step method, and it stays out. The
 * settings, the caveats, and the forbidden methods come from every step of
 * the group, each setting with the step it belongs to. A parameter is a
 * setting of the grounding, never a constraint of the step: the value is the
 * vetted default, and the agent can state another value with its reason.
 */

import { textOf } from "../../lib/unknown-text.js";
import type { GroundingSetting } from "../../schemas/workflow-state.js";
import type { RecommendWithEnvironment, StepEnvironment } from "./environment.js";

export type SkeletonAlternative = {
    readonly method: string;
    readonly label: string;
    readonly when: string;
    readonly rules: readonly string[];
};

export type SkeletonStepMethod = {
    readonly step_type: string;
    readonly method_id: string;
    readonly label: string;
};

export type SkeletonStep = {
    readonly id: string;
    /** `template` when the step renders and runs the template, else absent. */
    readonly kind?: "template";
    /** The template ref of the central procedure step, when one exists. */
    readonly template?: string;
    /** Human-readable summary of what the template does, when the service provides `template_label`. */
    readonly template_label?: string;
    /** The catalog method of the central procedure step, when one exists. */
    readonly method?: { readonly id: string; readonly label: string };
    /**
     * Per-step catalog methods for the procedure steps folded into this skeleton step, keyed by Athena `step_type`
     * (for example `filter_low_counts`, `normalize`, `model_design`, `differential_expression`, `shrink_lfc`,
     * `multiple_testing`, `pathway_activity`). Copy `step_type` and `method_id` into `knowledge_check`.
     */
    readonly step_methods?: readonly SkeletonStepMethod[];
    readonly name: string;
    readonly track: string;
    readonly step_type: string;
    readonly agent: string;
    readonly packages: readonly string[];
    readonly depends_on: readonly string[];
    readonly caveats: readonly string[];
    /** The other permitted methods of the step, from the central procedure step. */
    readonly alternatives: readonly SkeletonAlternative[];
    /** A disputed rule of the group with its sides. The planner chooses one side and states the choice. */
    readonly disputed?: { readonly rule: string; readonly sides: readonly string[] };
    /** The method ids the rules forbid in the steps of the group. */
    readonly forbids: readonly string[];
    /** The environment of the central step, when the host bound the stores: the state of the package and the collection in the reference store. */
    readonly environment?: StepEnvironment;
    readonly grounding: {
        readonly status: "grounded" | "ungrounded" | "flagged";
        readonly snapshot: string;
        readonly claims: readonly string[];
        readonly template?: string;
        /** One entry per parameter of the procedure steps of the group, with the step it belongs to. */
        readonly settings: readonly GroundingSetting[];
        readonly reason: string;
    };
};

type ProcedureStep = RecommendWithEnvironment["procedure"][number];

const GROUPS: readonly {
    readonly id: string;
    readonly track: string;
    readonly step_type: string;
    readonly agent: string;
    readonly steps: readonly string[];
    readonly name: string;
}[] = [
    // Raw array signal normalization runs before cohort assembly and QC, producing the log-normalized matrix read downstream.
    {
        id: "T0S2",
        track: "T1",
        step_type: "data_preparation",
        agent: "analyst",
        steps: ["signal_normalization"],
        name: "Signal normalization",
    },
    { id: "T0S1", track: "T1", step_type: "data_preparation", agent: "analyst", steps: ["cohort_assembly"], name: "Cohort assembly" },
    { id: "T1S1", track: "T1", step_type: "qc", agent: "analyst", steps: ["qc_sample_structure"], name: "Sample structure QC" },
    // The service joins the diagnostics when the scale of a sample is in
    // doubt. The step has its own script, and the fit reads the scale that
    // the step states, thus it is a group of its own before the test.
    {
        id: "T1S7",
        track: "T1",
        step_type: "qc",
        agent: "analyst",
        steps: ["normalization_diagnostics"],
        name: "Normalization diagnostics",
    },
    {
        id: "T1S2",
        track: "T1",
        step_type: "analysis",
        agent: "analyst",
        steps: ["filter_low_counts", "normalize", "model_design", "differential_expression", "shrink_lfc", "multiple_testing"],
        name: "Differential expression",
    },
    // The sensitivity fits run the model of the test again under a second
    // design or a second scale, with a script of their own. They read the
    // results table of the test, thus they are a group after it.
    {
        id: "T1S9",
        track: "T1",
        step_type: "analysis",
        agent: "analyst",
        steps: ["sensitivity_fits"],
        name: "Sensitivity fits",
    },
    // The calibration fits the model of the test again on permuted labels,
    // which is a long run with a script of its own. Thus it is a group
    // after the test and not a step of the test group.
    {
        id: "T1S8",
        track: "T1",
        step_type: "analysis",
        agent: "analyst",
        steps: ["permutation_calibration"],
        name: "Permutation calibration",
    },
    // The dose-response chain: each step reads the table that the step before
    // it writes, thus the four are one track in the order of the chain. The
    // track is its own, because the chain is a branch off the test and not a
    // part of the core walk, and it ends in a regulatory quantity.
    { id: "T4S1", track: "T4", step_type: "analysis", agent: "analyst", steps: ["dose_response_fit"], name: "Benchmark dose of each gene" },
    {
        id: "T4S2",
        track: "T4",
        step_type: "analysis",
        agent: "analyst",
        steps: ["benchmark_dose_sets"],
        name: "Benchmark dose of each gene set",
    },
    { id: "T4S3", track: "T4", step_type: "analysis", agent: "analyst", steps: ["point_of_departure"], name: "Point of departure" },
    { id: "T4S4", track: "T4", step_type: "analysis", agent: "analyst", steps: ["exposure_margin"], name: "Exposure margin" },
    { id: "T2S1", track: "T2", step_type: "enrichment", agent: "analyst", steps: ["enrichment"], name: "Gene set enrichment" },
    {
        id: "T2S2",
        track: "T2",
        step_type: "activity",
        agent: "analyst",
        steps: ["tf_activity", "pathway_activity"],
        name: "Regulator and pathway activity",
    },
    // The connectivity reads the contrast of the study against a reference
    // resource, which is the shape and the agent of this track. The resource
    // is a compendium of contrasts and not a gene set collection, thus the
    // step is a group of its own beside the enrichment and the activity.
    {
        id: "T2S3",
        track: "T2",
        step_type: "analysis",
        agent: "analyst",
        steps: ["compendium_connectivity"],
        name: "Compendium connectivity",
    },
    { id: "T1S4", track: "T1", step_type: "analysis", agent: "analyst", steps: ["variance_partition"], name: "Variance partition" },
    { id: "T3S1", track: "T3", step_type: "analysis", agent: "analyst", steps: ["signature_scoring"], name: "Signature scoring" },
    { id: "T3S2", track: "T3", step_type: "analysis", agent: "analyst", steps: ["deconvolution"], name: "Cell type deconvolution" },
    { id: "T3S3", track: "T3", step_type: "analysis", agent: "analyst", steps: ["coexpression"], name: "Co-expression modules" },
    { id: "T3S4", track: "T3", step_type: "analysis", agent: "analyst", steps: ["clustering"], name: "Sample clustering" },
    { id: "T3S5", track: "T3", step_type: "analysis", agent: "analyst", steps: ["survival"], name: "Outcome association" },
    // Three computations over the value matrix and the sample table, each
    // independent of the others and of the chain, thus each is a group of
    // this track: a class per gene over the time points, a score per sample
    // against a reference module set, and a call per sample.
    {
        id: "T3S6",
        track: "T3",
        step_type: "analysis",
        agent: "analyst",
        steps: ["trajectory_classification"],
        name: "Trajectory classification",
    },
    {
        id: "T3S7",
        track: "T3",
        step_type: "analysis",
        agent: "analyst",
        steps: ["reference_module_score"],
        name: "Reference module score",
    },
    { id: "T3S8", track: "T3", step_type: "analysis", agent: "analyst", steps: ["classifier_call"], name: "Classifier call" },
    { id: "T1S5", track: "T1", step_type: "analysis", agent: "analyst", steps: ["transcript_level"], name: "Transcript-level analysis" },
    { id: "T1S6", track: "T1", step_type: "analysis", agent: "analyst", steps: ["annotation"], name: "Identifier annotation" },
    { id: "T1S3", track: "T1", step_type: "report", agent: "analyst", steps: ["report"], name: "Report" },
];

/**
 * The dependencies of each group. The QC depends on the cohort assembly when
 * one is present, a group depends on the QC, on the differential expression
 * when its input is a results table, and the report depends on every group
 * that is present. A step of the dose-response chain depends on the step
 * whose table it reads: the fit reads the genes that passed the test, the
 * gene sets read the gene table of the fit, the point of departure reads the
 * set table and the gene table, and the margin reads the point of departure.
 */
const DEPENDS: Readonly<Record<string, readonly string[]>> = {
    T0S2: [],
    T0S1: ["T0S2"],
    T1S1: ["T0S1", "T0S2"],
    T1S7: ["T1S1"],
    T1S2: ["T1S7", "T1S1"],
    T1S9: ["T1S2"],
    T1S8: ["T1S2"],
    T4S1: ["T1S2"],
    T4S2: ["T4S1"],
    T4S3: ["T4S2", "T4S1"],
    T4S4: ["T4S3"],
    T2S1: ["T1S2"],
    T2S2: ["T1S2", "T1S1"],
    T2S3: ["T1S2"],
    T1S4: ["T1S1"],
    T3S1: ["T1S1"],
    T3S2: ["T1S1"],
    T3S3: ["T1S1"],
    T3S4: ["T1S1"],
    T3S5: ["T3S1", "T1S1"],
    T3S6: ["T1S1"],
    T3S7: ["T1S1"],
    T3S8: ["T1S1"],
    T1S5: ["T1S1"],
    T1S6: ["T1S1"],
    T1S3: [
        "T1S7",
        "T1S2",
        "T1S9",
        "T1S8",
        "T4S1",
        "T4S2",
        "T4S3",
        "T4S4",
        "T2S1",
        "T2S2",
        "T2S3",
        "T1S4",
        "T3S1",
        "T3S2",
        "T3S3",
        "T3S4",
        "T3S5",
        "T3S6",
        "T3S7",
        "T3S8",
        "T1S5",
        "T1S6",
    ],
};

/** A parameter value as a setting: a scalar stays, a list becomes a list of strings, anything else its text. */
function settingValue(value: unknown): GroundingSetting["value"] {
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return value;
    if (Array.isArray(value)) return value.map(String);
    return textOf(value);
}

/** The settings of the steps of a group: one entry per parameter, with the step it belongs to. */
function stepSettings(steps: readonly ProcedureStep[]): GroundingSetting[] {
    return steps.flatMap((step) =>
        (step.parameters ?? []).map((parameter) => ({
            step: step.step,
            name: parameter.name,
            value: settingValue(parameter.value),
            source: parameter.default_source,
            rule: parameter.rule,
        })),
    );
}

/** The forbidden method ids of a step. The client schema reads the field through the loose object. */
function forbidsOf(step: ProcedureStep): readonly string[] {
    const forbids = step.forbids;
    return Array.isArray(forbids) ? forbids.flatMap((method) => (typeof method === "string" ? [method] : [])) : [];
}

/** `a and b`, or `a, b and c` for a longer list. */
function joinWithAnd(items: readonly string[]): string {
    if (items.length <= 1) return items.join("");
    return `${items.slice(0, -1).join(", ")} and ${String(items[items.length - 1])}`;
}

/**
 * The caveats a step carries beside its warn flags. A parameter conflict, a
 * setting that the template does not declare, a substitution, and a language
 * limit each render as a caveat, never as a setting: a setting is a value,
 * and none of these is a value.
 */
function stepCaveats(step: ProcedureStep): string[] {
    const caveats: string[] = [];
    for (const conflict of step.conflicts ?? []) {
        const base = `${step.step}: ${conflict.parameter} conflicts between ${joinWithAnd(conflict.entries.map((entry) => entry.rule))}`;
        if (conflict.required) {
            const options = conflict.entries.map((entry) => `${JSON.stringify(entry.value)} per ${entry.rule}`).join(" vs ");
            caveats.push(`${base}; required — choose and state ${conflict.parameter} in the step (${options})`);
        } else {
            caveats.push(base);
        }
    }
    if (step.settings_not_declared_by_template && step.settings_not_declared_by_template.length > 0) {
        const names = joinWithAnd(step.settings_not_declared_by_template);
        const pronoun = step.settings_not_declared_by_template.length === 1 ? "it" : "them";
        const templateName = step.template ?? "the template";
        caveats.push(
            `${step.step}: ${templateName} does not declare ${names} (no slot, binding, or construction entry in its manifest); do not rely on the template alone to apply ${pronoun}`,
        );
    }
    if (step.substitution && step.method) {
        caveats.push(`${step.method.label} stands in for ${step.substitution.label}`);
    }
    if (step.limit) {
        // Only two languages exist, thus the named template is in the other one. A slot that refuses a value of the
        // rules is not a fact of the design, thus with a refusal the caveat names the cause of each skipped template.
        const named = step.limit.requested_language === "python" ? "R" : "Python";
        const refused = step.limit.skipped.some((entry) => entry.refused !== undefined);
        const causes = step.limit.skipped.map((entry) =>
            entry.refused !== undefined ? `${entry.template}: ${entry.refused}` : `${entry.template} does not honor ${entry.missing.join(", ")}`,
        );
        const cause = refused ? `because ${causes.join("; ")}` : "for this design";
        caveats.push(`the requested language has no template that realizes ${step.method?.label ?? step.step} ${cause}; the ${named} template is named`);
    }
    if (step.unrealized) {
        // The knowledge covers the step and no vetted script does: the plan says so, and it invents no template.
        const why = step.unrealized.templates.map((entry) => `${entry.template}: ${entry.why}`).join("; ");
        caveats.push(
            `no vetted template realizes ${step.method?.label ?? step.step} for this design (${why || "the method lists no template for the step"}); the step runs without a template of the service`,
        );
    }
    return caveats;
}

/** The present dependencies of a group; a group whose own dependency is absent falls back to the QC, and the pre-QC/QC groups to nothing. */
function dependsOn(id: string, kept: ReadonlySet<string>): string[] {
    const present = (DEPENDS[id] ?? []).filter((dependency) => kept.has(dependency));
    if (present.length > 0) return [...new Set(present)];
    return id !== "T0S2" && id !== "T0S1" && id !== "T1S1" && kept.has("T1S1") ? ["T1S1"] : [];
}

export function buildPlanSkeleton(answer: RecommendWithEnvironment): SkeletonStep[] {
    const byStep = new Map<string, ProcedureStep>(answer.procedure.map((step) => [step.step, step]));
    const signalNorm = byStep.get("signal_normalization");
    const filterStep = byStep.get("filter_low_counts");
    // When the signal normalization template also executes the filter step (for example `tpl-illumina-neqc`
    // applying the detection filter), fold `filter_low_counts` into `T0S2` so its settings bind to that template.
    const filterInSignalNorm = signalNorm?.template !== undefined && filterStep?.template !== undefined && filterStep.template === signalNorm.template;
    const kept = GROUPS.map((group) => {
        const names =
            group.id === "T0S2" && filterInSignalNorm
                ? [...group.steps, "filter_low_counts"]
                : group.id === "T1S2" && filterInSignalNorm
                  ? group.steps.filter((step) => step !== "filter_low_counts")
                  : group.steps;
        const steps = names.map((step) => byStep.get(step)).filter((step) => step !== undefined);
        return { group, steps };
    }).filter((entry) => entry.steps.length > 0);
    const keptIds = new Set(kept.map((entry) => entry.group.id));
    return kept.map(({ group, steps }) => {
        const central = steps.find((step) => step.step === "differential_expression") ?? steps.find((step) => step.method !== undefined) ?? steps[0];
        const flags = steps.flatMap((step) => step.flags ?? []);
        const hardFlag = flags.find((flag) => flag.severity === "flag");
        const claims = [...new Set(steps.flatMap((step) => step.rules))];
        const packages = [...new Set(steps.map((step) => step.package?.name).flatMap((name) => (name !== undefined ? [name] : [])))];
        const caveats = [...flags.filter((flag) => flag.severity === "warn").map((flag) => flag.message), ...steps.flatMap(stepCaveats)];
        const method = central?.method;
        const stepMethods: SkeletonStepMethod[] = steps.flatMap((step) =>
            step.method === undefined ? [] : [{ step_type: step.step, method_id: step.method.id, label: step.method.label }],
        );
        // A rule covers the group when a step of the group carries one. A method
        // is not necessary: the report step carries the reporting rules and no
        // method, and it is grounded by those rules.
        const covered = method !== undefined || claims.length > 0;
        const status = hardFlag ? "flagged" : covered ? "grounded" : "ungrounded";
        const name = method && group.id !== "T1S1" && group.id !== "T1S3" ? method.label : group.name;
        const alternatives = (central?.alternatives ?? []).map(({ method: id, label, when, rules }) => ({ method: id, label, when, rules }));
        // One dispute per skeleton step: the central step first, else the first folded step that carries one.
        const disputed = central?.disputed ?? steps.find((step) => step.disputed !== undefined)?.disputed;
        const forbids = [...new Set(steps.flatMap(forbidsOf))];
        const centralRule = central?.rules[0];
        return {
            id: group.id,
            kind: central?.template === undefined ? undefined : "template",
            template: central?.template,
            template_label: central?.template_label,
            method: method === undefined ? undefined : { id: method.id, label: method.label },
            step_methods: stepMethods.length > 0 ? stepMethods : undefined,
            name,
            track: group.track,
            step_type: group.step_type,
            agent: group.agent,
            packages,
            depends_on: dependsOn(group.id, keptIds),
            caveats: hardFlag ? [hardFlag.message, ...caveats] : caveats,
            alternatives,
            disputed: disputed === undefined ? undefined : { rule: disputed.rule, sides: disputed.sides },
            forbids,
            environment: central?.environment,
            grounding: {
                status,
                snapshot: answer.snapshot.digest,
                claims,
                template: central?.template,
                settings: stepSettings(steps),
                reason: hardFlag
                    ? `flagged by ${hardFlag.rule}`
                    : method
                      ? `${method.label} per ${centralRule ?? claims[0] ?? "the procedure"}`
                      : covered
                        ? `${group.name} per ${String(claims[0])}`
                        : "no rule covers this step",
            },
        };
    });
}
