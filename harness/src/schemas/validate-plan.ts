/**
 * Plan validation — pure structural checks on an AnalysisPlan.
 *
 * Depends only on the plan schema types, the topological sorter, and the
 * agent id list. No framework dependencies. The `generatePlan` tool imports
 * this directly.
 *
 * Checks:
 * 1. Topological sort succeeds (no cycles, no missing deps)
 * 2. Output prefix uniqueness
 * 3. All agent assignments exist in the agent catalog
 */

import { errorMessageOf } from "../lib/thrown.js";
import { textOf } from "../lib/unknown-text.js";
import { CycleError, DependencyError, topoSortIntoWaves } from "../execution/topo-sort.js";
import { parseQuery, type ParseQueryError } from "../sandbox/package-identity.js";
import { isLabelValue } from "../sandbox/labels.js";
import { isSafeId, SYNTHESIS_STEP_ID } from "../workspace/paths.js";
import { slugify } from "../lib/slug.js";
import { isTemplateStep, stepTemplateOf, type AnalysisPlan, type AnalysisStep } from "./workflow-state.js";

/**
 * Reserved step-id names. {@link SYNTHESIS_STEP_ID} is the run-phase ledger row `executeAnalysis`
 * writes for run-level synthesis — a plan step with that id would collide with
 * the row's `(run_id, step_id)` primary key (see the harness-workspace-tools spec).
 */
const RESERVED_STEP_IDS: ReadonlySet<string> = new Set([SYNTHESIS_STEP_ID]);

export type ValidationResult = {
    valid: boolean;
    errors: string[];
};

/**
 * One issue for one package entry that does not parse. Each message names the
 * step and the entry, because a planner corrects the entry it wrote.
 *
 * The wording carries the reason of each refusal. A location publishes an
 * installer detail as an interface. An unknown `<word>:` prefix rides into the
 * pool as part of the name. A specifier that is not `==` turns a range such as
 * `numpy>=1.26` into a package name, and the pool then refuses a package that
 * it holds.
 */
function describeParseError(stepId: string, entry: string, error: ParseQueryError): string {
    switch (error.type) {
        case "empty":
            return `Step "${stepId}" names an empty package entry — name each package as a requirement (a bare name, or name==version)`;
        case "location":
            return (
                `Step "${stepId}" names a package location "${entry}" — name each package as a requirement ` +
                `(a bare name, or name==version), never a path, a URL, or a store directory`
            );
        case "unknown_prefix":
            return (
                `Step "${stepId}" names the ecosystem of "${entry}" with a prefix the link pass cannot read — ` +
                `the permitted prefixes are "python:" and "r:", and a bare name searches both tracks`
            );
        case "unsupported_specifier":
            return (
                `Step "${stepId}" pins "${entry}" with a specifier the link pass cannot honor — ` + `use a bare name, or name==version with one exact version`
            );
    }
}

/** Derive a filesystem-safe output prefix from a step ID. */
export function deriveOutputPrefix(stepId: string): string {
    return slugify(stepId);
}

/**
 * Validate an analysis plan for structural correctness.
 *
 * Returns `valid: true` if the plan passes all checks, or `valid: false`
 * with a list of human-readable error strings.
 */
export function validatePlan(plan: AnalysisPlan): ValidationResult {
    const errors: string[] = [];

    if (plan.steps.length === 0) {
        return { valid: true, errors: [] };
    }

    // 1. Topological sort — catches cycles and missing dependencies
    try {
        topoSortIntoWaves(plan.steps);
    } catch (err) {
        if (err instanceof CycleError) {
            errors.push(`Dependency cycle detected involving steps: ${err.involvedSteps.join(", ")}`);
        } else if (err instanceof DependencyError) {
            errors.push(`Step "${err.stepId}" depends on "${err.missingDependency}" which does not exist in the plan`);
        } else {
            errors.push(`Topological sort failed: ${errorMessageOf(err) ?? textOf(err)}`);
        }
    }

    // 2. Output prefix uniqueness
    const seen = new Map<string, string[]>();
    for (const step of plan.steps) {
        const prefix = deriveOutputPrefix(step.id);
        const ids = seen.get(prefix);
        if (ids) {
            ids.push(step.id);
        } else {
            seen.set(prefix, [step.id]);
        }
    }

    const duplicates = [...seen.entries()].filter(([, ids]) => ids.length > 1);
    for (const [prefix, ids] of duplicates) {
        errors.push(`Duplicate output prefix "${prefix}" used by steps: ${ids.join(", ")}`);
    }

    // 3. Agent assignment validation
    for (const step of plan.steps) {
        // A structural check only: the planner and the launch check the id against the agent catalog of the moment.
        if (!step.agent) {
            errors.push(`Step "${step.id}" has no agent assigned — every step must specify an agent`);
        }
    }

    // 4. Reserved step-id names (collide with artifact subdirectories or the
    //    run-phase synthesis ledger row)
    for (const step of plan.steps) {
        if (RESERVED_STEP_IDS.has(step.id.toLowerCase())) {
            errors.push(
                `Step "${step.id}" uses a reserved name — step ids must not be one of: ` +
                    `${[...RESERVED_STEP_IDS].join(", ")} ("${SYNTHESIS_STEP_ID}" is the run-level synthesis phase)`,
            );
        }
    }

    // 5. Each package entry is a query of the one grammar. The validation IS
    //    the parse, thus no second reader of the grammar can disagree with the
    //    link pass. An absent array passes, because stored plans from before
    //    the field carry none.
    for (const step of plan.steps) {
        for (const entry of step.packages ?? []) {
            const parsed = parseQuery(entry);
            if (parsed.isErr()) errors.push(describeParseError(step.id, entry, parsed.error));
        }
    }

    // 6. Step-id path safety. The id becomes the `runs/{runId}/{stepId}` directory
    //    segment and a `/{analysisId}/…` container mount path; an unsafe segment
    //    (a slash, or `.`/`..`) could traverse or widen the mount. The sandbox
    //    mount boundary also rejects these (assertSafeId), but catching it here
    //    turns it into an actionable, retryable planner error instead of a
    //    durably-failed step at sandbox creation.
    for (const step of plan.steps) {
        if (!isSafeId(step.id)) {
            errors.push(
                `Step "${step.id}" has an unsafe id — step ids may contain only letters, digits, '.', '_', '-' ` +
                    `and cannot be '.' or '..' (the id becomes a workspace directory and container mount segment)`,
            );
        }
    }

    // 7. Step-id label safety. The id also becomes the value of the sandbox
    //    label `cortex/step-id`, and the harness stamps a label value with no
    //    change (sandbox-labels spec). A safe id can be too long for a label
    //    value, or it can start or end with a separator. Refused here, the
    //    planner makes the plan again; left alone, the K8s API server refuses
    //    the spawn of the step.
    for (const step of plan.steps) {
        if (isSafeId(step.id) && !isLabelValue(step.id)) {
            errors.push(
                `Step "${step.id}" is not a valid label value — a step id has 1 to 63 characters, and it starts and ends ` +
                    `with a letter or a digit (the id becomes the value of the sandbox label cortex/step-id)`,
            );
        }
    }

    // 8. Each departure of a grounding names a rule the step cites, and the setting it changes is a setting
    //    of the step. The binding replaces the value of that setting, thus a departure that names nothing
    //    the step holds would change no value, and the plan would state a departure that did not take effect.
    for (const step of plan.steps) errors.push(...departureErrors(step));

    // 9. A template step names the template that its agent runs. A template on an open step does nothing: its
    //    agent writes its own scripts, and a stored plan from before the kinds reads this way.
    for (const step of plan.steps) {
        if (isTemplateStep(step) && stepTemplateOf(step) === undefined) {
            errors.push(`Step "${step.id}" is a template step and names no template — set template, or make the step open`);
        }
    }

    return { valid: errors.length === 0, errors };
}

/** The errors of the departures of one step: an unknown rule, an unknown setting, a second departure for one setting, or a value with no setting. */
function departureErrors(step: AnalysisStep): string[] {
    const grounding = step.grounding;
    if (!grounding?.departures) return [];
    const errors: string[] = [];
    const settings = new Set((grounding.settings ?? []).map((setting) => setting.name));
    const departed = new Set<string>();
    for (const departure of grounding.departures) {
        if (!grounding.claims.includes(departure.rule)) {
            const cited = grounding.claims.length > 0 ? grounding.claims.join(", ") : "none";
            errors.push(
                `Step "${step.id}" departs from ${departure.rule}, which is not a claim of its grounding — name a claim the step cites (${cited}), or remove the departure`,
            );
        }
        if (departure.setting === undefined) {
            if (departure.value !== undefined) {
                errors.push(
                    `Step "${step.id}" gives a departure from ${departure.rule} a value and no setting — name the setting of grounding.settings that the value replaces`,
                );
            }
            continue;
        }
        if (!settings.has(departure.setting)) {
            const names = settings.size > 0 ? [...settings].join(", ") : "none";
            errors.push(
                `Step "${step.id}" departs from the setting ${departure.setting}, which grounding.settings does not hold — name one of its settings (${names}), or leave out the setting for a part of the rule that no setting carries`,
            );
        }
        if (departed.has(departure.setting))
            errors.push(`Step "${step.id}" has two departures for the setting ${departure.setting} — give one departure for each setting`);
        departed.add(departure.setting);
    }
    return errors;
}
