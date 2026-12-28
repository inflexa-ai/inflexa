/**
 * The step briefing — the seed message a sandbox-step agent receives as its
 * sole initial user message.
 *
 * The briefing is composed at DISPATCH time (the parent scheduler, at the
 * moment it starts a step), not at plan-submission time. That is the whole
 * point of this module: when a step is dispatched its dependencies have
 * already run, so the seed can name what they produced and where it lives. A
 * prompt frozen when the user approved the plan cannot — it is written before
 * the first step has run — and the agent is left to rediscover its upstream by
 * searching the filesystem.
 *
 * Every section is a pure `(typed data) => string` that returns `""` when its
 * data is absent; `composeStepBriefing` joins the non-empty ones. No builder,
 * no registry, no pipeline: a new section is a function plus a line in the
 * compose array. The bounds live in the section functions rather than in their
 * callers, so no caller can blow the seed's size by handing over an unbounded
 * summary or dependency list.
 *
 * `STEP_TASK_FIELDS` / `STEP_NON_TASK_FIELDS` partition every AnalysisStep
 * field so the field-coverage guard test fails when a new field is added to the
 * schema without a deliberate decision about whether the agent needs to see it.
 */

import { buildIndexRootProfilesOrientation, isWholeOrientation } from "../app/data-profile-orientation.js";
import type { ProfiledIndexRoot } from "../app/session-profiles.js";
import type { ResourceSpec } from "../config/resource-limits.js";
import { MAX_FILES_NOT_STORED } from "../execution/artifact-registry.js";
import { renderDeparture } from "../execution/step-methods.js";
import { isTemplateStep, stepTemplateOf, type AnalysisStep, type ClaimView } from "../schemas/workflow-state.js";
import type { FileNotStored } from "../state/step-executions.js";
import type { TemplateParameter } from "../tools/knowledge/client.js";
import type { TemplateBindingValue } from "../tools/knowledge/run-template.js";

// ── Bounds ────────────────────────────────────────────────────────────

/** Completed dependencies rendered as upstream blocks; the tail is listed by its paths. */
export const MAX_UPSTREAM_DEPS = 5;

/** Completed dependencies past the blocks, listed one line each by their paths; the tail is counted. */
export const MAX_LISTED_UPSTREAM_DEPS = 20;

/** Characters of each dependency's summary carried in the seed — the gist, not the document. */
export const UPSTREAM_SUMMARY_MAX_CHARS = 500;

/** Artifact paths listed per dependency; the rest are reachable from its output directory. */
export const MAX_UPSTREAM_ARTIFACTS = 8;

/** Adaptable slots rendered in the Template contract section; the tail is counted, not rendered. */
export const MAX_TEMPLATE_SLOTS = 24;

/** Characters of one slot description carried in the seed — the constraint, not the manual. */
export const TEMPLATE_SLOT_DESCRIPTION_MAX_CHARS = 160;

/**
 * Characters of the notes of a template carried in the seed. The notes are the input requirements of the
 * script (the import state, the shape of the table, a column the script renames), and a render that
 * ignores one fails. Thus the bound is wide, and it only keeps a runaway note from the seed.
 */
export const TEMPLATE_NOTES_MAX_CHARS = 8000;

/** Characters of one claim title carried in the Grounding section — the rule, not its evidence. */
export const CLAIM_TITLE_MAX_CHARS = 160;

// ── Field partition (the coverage guard's two halves) ─────────────────

/** Fields whose content is agent-facing and MUST appear in the rendered task. */
export const STEP_TASK_FIELDS = [
    "name",
    "question",
    "description",
    "context",
    "constraints",
    "acceptance_criteria",
    "caveats",
    // The step agent reads the template id and the claim identifiers from the
    // step, not from prose: they render beside the task fields.
    "template",
    "grounding",
] as const satisfies readonly (keyof AnalysisStep)[];

/**
 * Fields deliberately excluded from the task section: identity/DAG structure
 * threaded separately through the workflow input, execution knobs, and result
 * fields populated after the step runs. `depends_on` is not rendered here
 * because the dependencies appear as {@link renderUpstream} blocks — with their
 * results — rather than as bare ids.
 */
export const STEP_NON_TASK_FIELDS = [
    "id",
    "track",
    "step_type",
    "depends_on",
    "status",
    "agent",
    "maxSteps",
    "summary",
    "artifactIds",
    "error",
    // Withheld on purpose: every step reaches an agent through a launch, and
    // the pre-launch link pass consumes the packages of every step it carries —
    // an ad hoc step as much as a planned one. Thus the set is settled before
    // the agent reads its task, and a step agent must not re-litigate it. What
    // the agent does need to know about them — a dropped entry, or a step that
    // declares none — rides in `caveats`.
    "packages",
    // The kind reaches the agent as its tools, its system prompt, and the Template contract section of a template
    // step, not as a field of the task.
    "kind",
] as const satisfies readonly (keyof AnalysisStep)[];

// ── Formatting primitives ─────────────────────────────────────────────

function section(heading: string, body: string): string {
    return `## ${heading}\n${body}`;
}

function bullets(items: readonly string[]): string {
    return items.map((i) => `- ${i}`).join("\n");
}

/** Clamp to `max` chars, marking any elision with an ellipsis. */
function clamp(text: string, max: number): string {
    if (text.length <= max) return text;
    if (max <= 1) return "";
    return text.slice(0, max - 1).trimEnd() + "…";
}

// ── (1) Task ──────────────────────────────────────────────────────────

/**
 * The step's own instructions. Only `question` is guaranteed present; the
 * remaining task fields are appended as dedicated sections when populated, so a
 * sparse step renders cleanly. The planner writes the bulk of a step's
 * instructions into these structured fields, so every one of them must be
 * folded in here — otherwise the agent runs against the bare question and
 * improvises the rest.
 */
export function renderTask(step: AnalysisStep, contract: Pick<StepBriefing, "template" | "templateNotRetrieved" | "claims"> = {}): string {
    const parts: string[] = [`# ${step.name}`, section("Task", step.question)];

    if (step.description?.trim()) {
        parts.push(section("What this step produces", step.description.trim()));
    }
    if (step.context?.trim()) {
        parts.push(section("Context", step.context.trim()));
    }
    if (step.constraints && step.constraints.length > 0) {
        parts.push(section("Constraints (each one is a requirement of this step)", bullets(step.constraints)));
    }
    if (step.acceptance_criteria.length > 0) {
        parts.push(section("Acceptance criteria (the result must satisfy all of these)", bullets(step.acceptance_criteria)));
    }
    if (step.caveats && step.caveats.length > 0) {
        parts.push(section("Caveats", bullets(step.caveats)));
    }
    if (step.grounding) {
        parts.push(section("Grounding", renderGrounding(step.grounding, isTemplateStep(step), stepTemplateOf(step), contract)));
    } else if (isTemplateStep(step)) {
        const ref = stepTemplateOf(step);
        if (ref !== undefined) {
            const lines = [`- Template: \`${ref}\``];
            if (!contract.template) {
                lines.push(`- Template contract: not retrieved (${contract.templateNotRetrieved ?? "no contract was fetched for this step"})`);
            }
            parts.push(section("Template", lines.join("\n")));
        }
    }

    return parts.join("\n\n");
}

/**
 * The grounding as data lines. The template of a template step renders first
 * after the status, because `run_template` renders it. An open step renders no
 * template: its agent writes its own scripts. The digest is for the record.
 *
 * Each claim renders with its strength and its title when the plan kept its
 * view, thus the agent can name the rule that set a choice. A claim with no
 * view renders as its id. A plan with no view at all keeps the one line of ids.
 *
 * A template step promises a Template contract section.
 * When the seed carries none, one line says so with the reason, thus the
 * agent knows the contract was not fetched rather than guessing at slots.
 *
 * The settings of the procedure ride here as vetted values, not as
 * constraints: the agent uses each one unless the data gives a reason for
 * another value, and then it states the reason. They render only when the
 * seed carries no template contract, because the bound and the unbound
 * lists of the contract hold every setting already.
 */
function renderGrounding(
    grounding: NonNullable<AnalysisStep["grounding"]>,
    templateStep: boolean,
    templateRef: string | undefined,
    contract: Pick<StepBriefing, "template" | "templateNotRetrieved" | "claims">,
): string {
    const lines = [`- Status: ${grounding.status}`];
    if (templateStep && templateRef) {
        lines.push(`- Template: \`${templateRef}\``);
        if (!contract.template) lines.push(`- Template contract: not retrieved (${contract.templateNotRetrieved ?? "no contract was fetched for this step"})`);
    }
    lines.push(`- Snapshot: ${grounding.snapshot}`);
    lines.push(...renderClaims(grounding.claims, contract.claims ?? []));
    lines.push(`- Reason: ${grounding.reason}`);
    const departures = grounding.departures ?? [];
    if (departures.length > 0) {
        // A departure binds before the contract, thus the bound and the unbound lists show its value too. A step with
        // no template has only these lines, and a departure with no setting is in no other list.
        lines.push("- Departures (the plan departs from these rules; apply the value of the plan, not the value of the rule):");
        for (const departure of departures) lines.push(`  - ${renderDeparture(departure)}`);
    }
    const settings = grounding.settings ?? [];
    if (settings.length > 0 && !contract.template) {
        lines.push("- Settings (the vetted values of the procedure; another value is permitted when your summary states the reason):");
        for (const setting of settings) {
            const value = Array.isArray(setting.value) ? setting.value.join(", ") : String(setting.value);
            lines.push(`  - ${setting.step}: ${setting.name} = ${value}${setting.source ? ` (${setting.source})` : ""}`);
        }
    }
    return lines.join("\n");
}

/** The Claims lines of the Grounding section: one line of ids, or one bullet for each claim when a view exists. */
function renderClaims(ids: readonly string[], views: readonly ClaimView[]): string[] {
    if (ids.length === 0) return ["- Claims: none"];
    const viewById = new Map(views.map((view) => [view.id, view]));
    if (!ids.some((id) => viewById.has(id))) return [`- Claims: ${ids.join(", ")}`];
    return [
        "- Claims (the rules of the knowledge service that this step obeys):",
        ...ids.map((id) => {
            const view = viewById.get(id);
            if (!view) return `  - ${id}`;
            const text = clamp((view.title ?? view.statement).trim(), CLAIM_TITLE_MAX_CHARS);
            return `  - ${id} (${view.strength}): ${text}`;
        }),
    ];
}

// ── (1b) Analysis memory ──────────────────────────────────────────────

/** The heading of the analysis-memory section. */
export const ANALYSIS_MEMORY_HEADING = "Analysis memory (read only)";

/** Bounds on the read-only analysis memory snapshot rendered in a sandbox step seed. */
export const STEP_MEMORY_LIMITS = {
    goalChars: 500,
    entryChars: 300,
    constraints: 20,
} as const;

/**
 * The part of the analysis memory a step agent sees: the goal and the
 * constraints. Hypotheses and findings stay out — they are the interpretive
 * state of the conversation, not a rule for a step.
 */
export type StepMemory = {
    readonly goal: string;
    readonly constraints: readonly { readonly text: string; readonly origin: "user" | "agent" }[];
};

/** A memory with no goal and no constraints — the section renders nothing. */
export function emptyStepMemory(): StepMemory {
    return { goal: "", constraints: [] };
}

/**
 * The goal and the constraints of the analysis, frozen at dispatch. The heading
 * differs from the "Constraints" section of {@link renderTask}: those are the
 * requirements of this plan step, these are the rules of the whole analysis.
 *
 * Bounded to `STEP_MEMORY_LIMITS`: keeps the newest constraints and clamps each
 * text. No id is rendered, because the step agent cannot address an entry — it
 * has no memory tool.
 */
export function renderMemory(memory: StepMemory): string {
    const goal = clamp(memory.goal.trim(), STEP_MEMORY_LIMITS.goalChars);
    const all = memory.constraints.filter((c) => c.text.trim().length > 0);
    const shown = all.slice(Math.max(0, all.length - STEP_MEMORY_LIMITS.constraints));
    if (goal.length === 0 && shown.length === 0) return "";

    const parts = [
        "These entries come from the memory of the analysis, read when this step was dispatched. " +
            "A constraint from the user is binding. A constraint from the agent is context.",
    ];
    if (goal.length > 0) parts.push(`Goal: ${goal}`);
    if (shown.length > 0) {
        const lines = shown.map((c) => `(${c.origin}) ${clamp(c.text.trim(), STEP_MEMORY_LIMITS.entryChars)}`);
        const omitted = all.length - shown.length;
        if (omitted > 0) lines.push(`(+${omitted} older ${omitted === 1 ? "constraint" : "constraints"} not shown)`);
        parts.push(`Constraints:\n${bullets(lines)}`);
    }
    return section(ANALYSIS_MEMORY_HEADING, parts.join("\n\n"));
}

/** The most characters of the request that a seed carries. A request above it keeps its head. */
export const REQUEST_CHARS = 8000;

/**
 * The request of the analysis, as the planner received it. A step agent never sees the conversation, thus
 * this is its one source for what the user asked in the words of the user: a file name, a field, an allowed
 * value, or the shape of an entry of a deliverable that the plan only names.
 */
export function renderRequest(request: string | undefined): string {
    const text = clamp((request ?? "").trim(), REQUEST_CHARS);
    if (text.length === 0) return "";
    return section(
        "The request of the analysis",
        "This step is one part of the plan that answers this request. Do the task of this step. " +
            "When this step writes a deliverable that the request describes, the deliverable keeps the file name, the fields, and the values of the request. " +
            "It goes into your working directory, with the other results of the step, whatever directory the request names.\n\n" +
            text,
    );
}

// ── (1c) Template contract ────────────────────────────────────────────

/** A file the script of the template reads. `path` names the slot that gives it, for example `{{counts_path}}`. */
export type TemplateBriefInput = {
    readonly name: string;
    readonly path: string;
    readonly description?: string;
};

/** One plan setting bound to an adaptable slot of the template. */
export type TemplateBoundSetting = {
    readonly name: string;
    readonly value: TemplateBindingValue;
    /** The source of the value (a doi or a document), or `plan` when the procedure names none. */
    readonly source: string;
};

/**
 * The contract of the template a step renders, projected for the seed. The
 * parent fetches it at dispatch and binds the plan settings to it; the
 * section is what lets an agent that has never seen the template make one
 * valid render call.
 */
export type TemplateBrief = {
    /** The template reference of the plan step, with its version when the plan names one. */
    readonly ref: string;
    /** The version the service serves. Differs from the version of `ref` when the snapshot moved on. */
    readonly version_served: string;
    /** The adaptable slots of the contract, in the order the template declares them. A pinned slot is never rendered. */
    readonly slots: readonly TemplateParameter[];
    readonly inputs: readonly TemplateBriefInput[];
    /** The plan settings bound to a slot, in plan order. Empty when the served version differs from the plan. */
    readonly bound: readonly TemplateBoundSetting[];
    /**
     * The plan settings that the script of the template does, one line each: a setting with no slot, and a
     * setting that the template pins at the plan value. The agent does not do them again, and sends no value
     * for them. Empty when the served contract gives none.
     */
    readonly done_by_script: readonly string[];
    /** The plan settings no bound slot carries, one line each with the reason. */
    readonly unbound_settings: readonly string[];
    /** The input requirements of the template in prose. Absent when the template gives none. */
    readonly notes?: string;
};

/** A value as the render request carries it: JSON, thus `"apeglm"` and `10` cannot be confused. */
function slotValue(value: unknown): string {
    return JSON.stringify(value);
}

/** The version of a template reference (`tpl-x@1.0.0` gives `1.0.0`), or `undefined` when the reference has none. */
function versionOfRef(ref: string): string | undefined {
    const at = ref.indexOf("@");
    return at < 0 ? undefined : ref.slice(at + 1);
}

/**
 * One adaptable slot as a bullet: the name, the type, the default with its
 * source or the required state, the description, and the constraints the
 * render enforces. A slot without a default is required unless the contract
 * says otherwise, which is the rule of the renderer.
 */
function renderSlot(slot: TemplateParameter): string {
    const facts: string[] = [slot.type];
    // A local slot is bound on this machine: the agent sends it as any other slot, and the value never leaves.
    if (slot.local) facts.push("local");
    if (slot.default !== undefined) {
        facts.push(`default ${slotValue(slot.default)}${slot.default_source ? ` [${slot.default_source}]` : ""}`);
    } else {
        facts.push(slot.required === false ? "optional" : "required");
    }
    if (slot.minimum !== undefined) facts.push(`min ${slot.minimum}`);
    if (slot.maximum !== undefined) facts.push(`max ${slot.maximum}`);

    const tail: string[] = [];
    if (slot.enum && slot.enum.length > 0) tail.push(`Permitted: ${slot.enum.map(slotValue).join(", ")}.`);
    if (slot.pattern) tail.push(`Pattern: \`${slot.pattern}\`.`);

    const description = clamp(slot.description.trim(), TEMPLATE_SLOT_DESCRIPTION_MAX_CHARS);
    return `\`${slot.name}\` (${facts.join("; ")})${description ? `: ${description}` : ""}${tail.length > 0 ? ` ${tail.join(" ")}` : ""}`;
}

/**
 * The Template contract section. Only the adaptable slots render, bounded by
 * {@link MAX_TEMPLATE_SLOTS} and the description clamp, so a wide template
 * cannot blow the seed. A served version that differs from the plan renders
 * as a caveat: the render refuses the plan version, and the settings are not
 * bound to a version the plan did not name.
 */
export function renderTemplateContract(brief: TemplateBrief | undefined): string {
    if (!brief) return "";

    const refVersion = versionOfRef(brief.ref);
    const lead = [
        `\`${brief.ref}\` (the service serves version ${brief.version_served}). Send only the slots listed here to \`run_template\`; a slot not listed is pinned or unknown, and the render refuses it.`,
    ];
    if (refVersion !== undefined && refVersion !== brief.version_served) {
        lead.push(
            `Caveat: the plan names version ${refVersion}, and the service serves version ${brief.version_served}. The plan settings are not bound to this render. Send each plan value yourself.`,
        );
    }
    const blocks: string[] = [lead.join("\n")];

    if (brief.notes) blocks.push(`Notes of the template (the input requirements of the script):\n${clamp(brief.notes, TEMPLATE_NOTES_MAX_CHARS)}`);

    const adaptable = brief.slots.filter((slot) => slot.adaptable);
    if (adaptable.length > 0) {
        const shown = adaptable.slice(0, MAX_TEMPLATE_SLOTS);
        const lines = [bullets(shown.map(renderSlot))];
        const omitted = adaptable.length - shown.length;
        if (omitted > 0)
            lines.push(`(+${omitted} more adaptable ${omitted === 1 ? "slot" : "slots"} not listed. The render answer names a required one that is absent.)`);
        blocks.push(`Slots:\n${lines.join("\n")}`);
    }

    if (brief.inputs.length > 0) {
        blocks.push(
            `Inputs the script reads:\n${bullets(brief.inputs.map((input) => `${input.name}: \`${input.path}\`${input.description ? ` — ${input.description}` : ""}`))}`,
        );
    }

    if (brief.bound.length > 0) {
        blocks.push(`Bound by the plan:\n${bullets(brief.bound.map((setting) => `\`${setting.name}\` = ${slotValue(setting.value)} (${setting.source})`))}`);
    }

    if (brief.done_by_script.length > 0) {
        blocks.push(
            `Done by the script (the plan states them, and the script does them with no slot or with a pinned slot; send no value for them):\n${bullets(brief.done_by_script)}`,
        );
    }

    if (brief.unbound_settings.length > 0) {
        blocks.push(`Unbound settings (the plan states them, and no bound slot carries them):\n${bullets(brief.unbound_settings)}`);
    }

    return section("Template contract", blocks.join("\n\n"));
}

// ── (2) Workspace ─────────────────────────────────────────────────────

/**
 * What anchors every path the agent writes or reads: the id the tree is mounted
 * at, and the step's writable directory.
 *
 * The frame carries the id rather than the analysis root, because the root is
 * `/{analysisId}` and two fields for one value can disagree. The id is also what
 * every other path in the briefing is rooted with, thus one field serves the
 * workspace section and the orientation alike.
 */
export type WorkspaceFrame = {
    /** The analysis id. The sandbox mounts the read-only analysis tree at `/{analysisId}`. */
    readonly analysisId: string;
    /** In-sandbox working directory — this step's writable artifact directory, and its cwd. */
    readonly workingDir: string;
};

/** The in-sandbox analysis root of a frame — the read-only mount of the whole tree. */
export function analysisRootOf(frame: WorkspaceFrame): string {
    return `/${frame.analysisId}`;
}

export function renderWorkspace(frame: WorkspaceFrame): string {
    if (!frame.analysisId.trim() || !frame.workingDir.trim()) return "";
    const analysisRoot = analysisRootOf(frame);
    return section(
        "Workspace",
        bullets([
            `Working directory (writable, your cwd): \`${frame.workingDir}\``,
            `Analysis root (read-only): \`${analysisRoot}\` — prior runs at \`${analysisRoot}/runs/\`.`,
        ]),
    );
}

/** The workspace of the profile of a source: its writable scratch, and the files of the source. */
export function renderIndexRootWorkspace(frame: { readonly indexRootId: string; readonly workingDir: string }): string {
    return section(
        "Workspace",
        bullets([`Working directory (writable, your cwd): \`${frame.workingDir}\``, `Index root files (read-only): \`/project/${frame.indexRootId}/\`.`]),
    );
}

/**
 * The state of the lease at the start of a step, or of a profile that holds no sandbox. Each starts with no machine,
 * thus the first look at the data runs on the host. A step sizes its own machine; a profile names its fixed size.
 */
export function renderSandbox(holder: { readonly of: "step" | "profile"; readonly size?: ResourceSpec } = { of: "step" }): string {
    const size = holder.size === undefined ? "the size that the data needs" : `${String(holder.size.cpu)} CPU and ${String(holder.size.memoryGb)} GB`;
    return section(
        "Sandbox",
        `No sandbox is held for this ${holder.of} yet. \`acquire_sandbox\` grants one at ${size}, and \`execute_command\` runs only on it. ` +
            "A first look at the data needs no sandbox: `read_file`, and `read_table` in `run_script`, read it on the host.",
    );
}

/** The request cap of the loop of the agent. The loop ends the task at the cap, thus the agent paces its work to it. */
export function renderTurnBudget(maxRequests: number): string {
    return section("Turn budget", `This task has ${maxRequests} model requests. At the cap, the loop ends the task. Persist your results before that point.`);
}

/** The request cap of one turn of a chat agent. The text is the same in each turn, thus the cached prefix holds. */
export function renderTurnCap(maxRequests: number): string {
    return section("Turn budget", `One turn has ${maxRequests} model requests. At the cap, the loop ends the turn.`);
}

// ── (3) Data orientation ──────────────────────────────────────────────

/**
 * What dataset the analysis is holding, projected from the persisted profiles of the
 * index roots of its view. Absent or not-yet-profiled → `""`, and the agent falls
 * back to its always-on `inspect_data_profile` tool.
 */
export function renderOrientation(profiles: readonly ProfiledIndexRoot[]): string {
    const orientation = buildIndexRootProfilesOrientation(profiles);
    if (orientation === undefined || orientation.trim().length === 0) return "";
    return section(
        "Data orientation",
        `${orientation}\n\n${
            isWholeOrientation(orientation)
                ? "This section gives each item of the profile, and `inspect_data_profile` gives the same facts."
                : "This is a bounded projection. `inspect_data_profile` gives the full profile when this section does not answer a question about the data."
        }`,
    );
}

// ── (4) Upstream results ──────────────────────────────────────────────

/**
 * One completed dependency's handoff. The seed carries the gist plus the PATHS
 * to the rest — an agent that needs more than the excerpt reads the summary at
 * `summary.path` rather than having the whole document pushed into its context.
 */
export type UpstreamHandoff = {
    readonly stepId: string;
    readonly agentId: string;
    /**
     * The summary of the dependency, and its in-sandbox absolute path. `null` when the completed step has none. The text is
     * clamped to {@link UPSTREAM_SUMMARY_MAX_CHARS} here, not by the caller.
     */
    readonly summary: { readonly markdown: string; readonly path: string } | null;
    /** In-sandbox absolute path of the dependency's work directory: its scripts and its results. */
    readonly workDir: string;
    /** In-sandbox absolute paths of the artifacts the dependency registered. */
    readonly artifacts: readonly string[];
    /** The files of the dependency that the host does not hold, with the sentence of the host. */
    readonly notStored: readonly FileNotStored[];
};

export function renderUpstream(handoffs: readonly UpstreamHandoff[]): string {
    if (handoffs.length === 0) return "";

    const shown = handoffs.slice(0, MAX_UPSTREAM_DEPS);
    const blocks = shown.map(renderHandoff);

    const listed = handoffs.slice(MAX_UPSTREAM_DEPS, MAX_UPSTREAM_DEPS + MAX_LISTED_UPSTREAM_DEPS);
    if (listed.length > 0) {
        blocks.push(
            `More completed dependencies:\n${bullets(listed.map((h) => `\`${h.stepId}\` (${h.agentId}): ${h.summary === null ? "its summary is missing" : `summary \`${h.summary.path}\``}, work \`${h.workDir}\``))}`,
        );
    }

    // The run is still running while this step runs, and a run-level lookup gives
    // step paths only for a finished run. Thus the tail is found on disk: each
    // step directory of the run is a sibling of the working directory.
    const counted = handoffs.length - shown.length - listed.length;
    if (counted > 0) {
        blocks.push(
            `(+${counted} more completed ${counted === 1 ? "dependency" : "dependencies"}, not listed. The directory of each step of this run is a sibling of the directory of this step, and it holds the summary of that step in \`summary.md\` and its work in \`work/\`.)`,
        );
    }

    return section("Upstream results (these already ran — build on them, do not redo them)", blocks.join("\n\n"));
}

function renderHandoff(handoff: UpstreamHandoff): string {
    const lines = [`### ${handoff.stepId} (${handoff.agentId})`];

    if (handoff.summary === null) {
        lines.push("This step completed, but its summary is missing. Read its files for its results.");
    } else {
        const whole = handoff.summary.markdown.trim();
        const shown = clamp(whole, UPSTREAM_SUMMARY_MAX_CHARS);
        lines.push(
            shown,
            shown === whole ? `- The text above is the whole summary, from \`${handoff.summary.path}\`` : `- Full summary: \`${handoff.summary.path}\``,
        );
    }
    lines.push(`- Work directory: \`${handoff.workDir}\``);

    if (handoff.artifacts.length > 0) {
        const shown = handoff.artifacts.slice(0, MAX_UPSTREAM_ARTIFACTS);
        const more = handoff.artifacts.length - shown.length;
        lines.push(`- Artifacts: ${shown.map((a) => `\`${a}\``).join(", ")}${more > 0 ? ` (+${more} more in the work directory)` : ""}`);
    }

    return lines.join("\n");
}

/**
 * The files of all dependencies that the host does not hold. It is one section, because {@link renderUpstream} drops the
 * blocks past its limit, and this section must lose no dependency.
 */
export function renderFilesNotStored(handoffs: readonly UpstreamHandoff[]): string {
    const files = handoffs.flatMap(({ stepId, notStored }) => notStored.map((file) => ({ stepId, ...file })));
    if (files.length === 0) return "";
    const shown = files.slice(0, MAX_FILES_NOT_STORED);
    const more = files.length - shown.length;
    return section(
        "Files that are not stored",
        [
            "The platform did not store these outputs of the steps before you, thus do not expect them at these paths. One entry can stand for more than one file:",
            bullets(shown.map(({ stepId, path, error }) => `\`${path}\` (${stepId}): ${error}`)),
            ...(more > 0 ? [`(+${more} more)`] : []),
            "You decide what to do: go on without them, make a file again, or report that you cannot do your task.",
        ].join("\n"),
    );
}

// ── Composition ───────────────────────────────────────────────────────

/** Everything one step's seed is composed from — all of it known at dispatch time. */
export type StepBriefing = {
    readonly step: AnalysisStep;
    readonly workspace: WorkspaceFrame;
    /** The persisted data profiles that the session of the run reads. */
    readonly profiles: readonly ProfiledIndexRoot[];
    /** The step's completed dependencies, in the plan's declared `depends_on` order. */
    readonly upstream: readonly UpstreamHandoff[];
    /** The goal and the constraints of the analysis, read from the working memory at dispatch. */
    readonly memory: StepMemory;
    /** The request that the plan answers. Absent on an ad hoc plan, whose task is the request. */
    readonly request?: string;
    /** The contract of the template the step renders, with the plan settings bound to it. Absent when none was retrieved. */
    readonly template?: TemplateBrief;
    /**
     * The views of the claims that the grounding of the step cites, as the plan kept them. Absent or
     * empty when the plan kept no view: the Grounding section then renders the claim ids only.
     */
    readonly claims?: readonly ClaimView[];
    /**
     * Why the seed carries no template contract for a step whose grounding
     * names one: no client is bound, the service did not answer, or the
     * service does not hold the template. Read only when `template` is absent.
     */
    readonly templateNotRetrieved?: string;
    /** The project map of the session of the run. Absent when the view could not be resolved at dispatch. */
    readonly projectMap?: string;
};

/**
 * Compose the seed. Absent sections collapse out entirely — an independent step
 * with no profile and an empty memory yields exactly the task, workspace, and sandbox sections, byte-identical
 * to what a step got before any of this existed plus its paths.
 *
 * Pure: the same briefing composes to the same string, which is what makes the
 * caller's durable step replay-stable.
 */
export function composeStepBriefing(briefing: StepBriefing): string {
    return [
        renderTask(briefing.step, briefing),
        renderRequest(briefing.request),
        renderTemplateContract(briefing.template),
        renderMemory(briefing.memory),
        renderWorkspace(briefing.workspace),
        briefing.projectMap,
        renderSandbox(),
        renderOrientation(briefing.profiles),
        renderUpstream(briefing.upstream),
        renderFilesNotStored(briefing.upstream),
    ]
        .filter(Boolean)
        .join("\n\n");
}
