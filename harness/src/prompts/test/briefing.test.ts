// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a heading whose body is blank before the next heading or the end, whose shape is a pattern
const EMPTY_HEADING = /##[^\n]*\n\s*(\n|$)/;

import { describe, expect, it } from "bun:test";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";

import { DATA_PROFILE_ORIENTATION_MAX_CHARS, MAX_PROJECTED_INDEX_ROOTS } from "../../app/data-profile-orientation.js";
import type { ProfiledIndexRoot } from "../../app/session-profiles.js";
import { fileItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { AnalysisStepSchema } from "../../schemas/workflow-state.js";
import type { AnalysisStep, ClaimView } from "../../schemas/workflow-state.js";
import { contractAnswer } from "../../tools/knowledge/__fixtures__/fake-client.js";
import {
    ANALYSIS_MEMORY_HEADING,
    CLAIM_TITLE_MAX_CHARS,
    MAX_LISTED_UPSTREAM_DEPS,
    MAX_TEMPLATE_SLOTS,
    MAX_UPSTREAM_ARTIFACTS,
    MAX_UPSTREAM_DEPS,
    REQUEST_CHARS,
    STEP_MEMORY_LIMITS,
    STEP_NON_TASK_FIELDS,
    STEP_TASK_FIELDS,
    TEMPLATE_NOTES_MAX_CHARS,
    TEMPLATE_SLOT_DESCRIPTION_MAX_CHARS,
    UPSTREAM_SUMMARY_MAX_CHARS,
    composeStepBriefing,
    emptyStepMemory,
    renderMemory,
    renderOrientation,
    renderRequest,
    renderTask,
    renderTemplateContract,
    renderFilesNotStored,
    renderUpstream,
    type StepMemory,
    type TemplateBrief,
    type UpstreamHandoff,
} from "../briefing.js";

/** A step whose every task field carries a unique, greppable sentinel. */
function fullyPopulatedStep(): AnalysisStep {
    return {
        id: "T1S1",
        name: "SENTINEL_NAME",
        track: "T1",
        step_type: "analysis",
        question: "SENTINEL_QUESTION",
        description: "SENTINEL_DESCRIPTION",
        context: "SENTINEL_CONTEXT",
        constraints: ["SENTINEL_CONSTRAINT_A", "SENTINEL_CONSTRAINT_B"],
        acceptance_criteria: ["SENTINEL_ACCEPTANCE"],
        caveats: ["SENTINEL_CAVEAT"],
        kind: "template",
        template: "tpl-sentinel@1.0.0",
        grounding: {
            status: "grounded",
            snapshot: "sha256:SENTINEL_SNAPSHOT",
            claims: ["SENTINEL_CLAIM"],
            template: "tpl-sentinel@1.0.0",
            settings: [{ step: "differential_expression", name: "lfc_shrink", value: "apeglm", source: "doi:10.1093/bioinformatics/bty895" }],
            reason: "SENTINEL_REASON",
        },
        depends_on: [],
        status: "pending",
        agent: "analyst",
        maxSteps: 10,
    };
}

function handoff(overrides: Partial<UpstreamHandoff> = {}): UpstreamHandoff {
    return {
        stepId: "T1S1",
        agentId: "analyst",
        summary: { markdown: "UPSTREAM_GIST", path: "/an-1/runs/run-1/T1S1/summary.md" },
        workDir: "/an-1/runs/run-1/T1S1/work",
        artifacts: ["/an-1/runs/run-1/T1S1/work/de.csv"],
        notStored: [],
        ...overrides,
    };
}

const MEMORY: StepMemory = {
    goal: "SENTINEL_GOAL",
    constraints: [
        { text: "SENTINEL_USER_RULE", origin: "user" },
        { text: "SENTINEL_AGENT_RULE", origin: "agent" },
    ],
};

const WORKSPACE = {
    analysisId: "an-1",
    workingDir: "/an-1/runs/run-1/T1S2",
} as const;

/**
 * The brief of the fake contract as the parent composes it: every parameter of
 * the contract (the pinned `alpha` included, thus the renderer's own filter is
 * what the tests prove), the inputs, one bound setting, and one unbound line.
 */
function brief(overrides: Partial<TemplateBrief> = {}): TemplateBrief {
    const contract = contractAnswer();
    return {
        ref: "tpl-deseq2-two-group@1.0.0",
        version_served: contract.version,
        slots: contract.parameters,
        inputs: contract.inputs ?? [],
        bound: [{ name: "lfc_shrink", value: "apeglm", source: "doi:10.1093/bioinformatics/bty895" }],
        done_by_script: [],
        unbound_settings: ['`inference` = "none" (enrichment): no slot of the template carries it'],
        ...overrides,
    };
}

/** The view of one claim as the plan keeps it. */
function claimView(id: string, overrides: Partial<ClaimView> = {}): ClaimView {
    return { id, snapshot: "sha256:SENTINEL_SNAPSHOT", statement: "SENTINEL_STATEMENT", strength: "consensus", evidence: [], ...overrides };
}

/** The names of the adaptable slots of the fake contract. */
const ADAPTABLE_SLOTS = contractAnswer()
    .parameters.filter((slot) => slot.adaptable)
    .map((slot) => slot.name);

// ── renderTask ───────────────────────────────────────────────────────

describe("renderTask", () => {
    it("includes the content of every task-bearing field", () => {
        const prompt = renderTask(fullyPopulatedStep());
        // Behavioural, not formatting-coupled: we assert the field VALUES survive
        // the render, not the exact headings or layout around them.
        for (const sentinel of [
            "SENTINEL_NAME",
            "SENTINEL_QUESTION",
            "SENTINEL_DESCRIPTION",
            "SENTINEL_CONTEXT",
            "SENTINEL_CONSTRAINT_A",
            "SENTINEL_CONSTRAINT_B",
            "SENTINEL_ACCEPTANCE",
            "SENTINEL_CAVEAT",
        ]) {
            expect(prompt).toContain(sentinel);
        }
    });

    it("renders a sparse step (question only) without empty sections", () => {
        const prompt = renderTask({
            ...fullyPopulatedStep(),
            description: undefined,
            context: undefined,
            constraints: undefined,
            caveats: undefined,
            // acceptance_criteria is required by the schema; keep one.
            acceptance_criteria: ["SENTINEL_ACCEPTANCE"],
        });
        expect(prompt).toContain("SENTINEL_QUESTION");
        // No heading should be emitted with an empty body.
        expect(EMPTY_HEADING.test(prompt)).toBe(false);
    });

    it("does not silently drop multi-element array fields", () => {
        const prompt = renderTask({
            ...fullyPopulatedStep(),
            constraints: ["C1", "C2", "C3", "C4"],
            acceptance_criteria: ["AC1", "AC2"],
        });
        for (const v of ["C1", "C2", "C3", "C4", "AC1", "AC2"]) {
            expect(prompt).toContain(v);
        }
    });
});

// ── renderTemplateContract ───────────────────────────────────────────

describe("renderRequest", () => {
    it("renders the request in the words of the user", () => {
        const request = "Write `answer.json` with `verdict` one of `answer`, `insufficient`.";
        const rendered = renderRequest(request);
        expect(rendered).toStartWith("## The request of the analysis");
        expect(rendered).toContain(request);
        expect(rendered).toContain("It goes into your working directory");
    });

    it("renders nothing for an absent or blank request", () => {
        expect(renderRequest(undefined)).toBe("");
        expect(renderRequest("   ")).toBe("");
    });

    it("keeps the head of a request above the bound", () => {
        const rendered = renderRequest(`HEAD ${"x".repeat(REQUEST_CHARS * 2)}`);
        expect(rendered).toContain("HEAD");
        expect(rendered.length).toBeLessThan(REQUEST_CHARS + 500);
    });

    it("sits after the task in the seed", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            memory: emptyStepMemory(),
            request: "the words of the user",
        });
        expect(seed.indexOf("## The request of the analysis")).toBeGreaterThan(seed.indexOf("## Task"));
    });
});

describe("renderTemplateContract", () => {
    it("renders every adaptable slot by name and never the pinned one", () => {
        const rendered = renderTemplateContract(brief());
        expect(ADAPTABLE_SLOTS.length).toBeGreaterThan(0);
        for (const name of ADAPTABLE_SLOTS) expect(rendered).toContain(`- \`${name}\` (`);
        expect(rendered).not.toContain("- `alpha` (");
    });

    it("renders the settings that the script does in a block of their own, and no block when there is none", () => {
        const line = '`adjustment` = "BH" (multiple_testing; rule:R-0003)';
        const rendered = renderTemplateContract(brief({ done_by_script: [line] }));
        expect(rendered).toContain(
            `Done by the script (the plan states them, and the script does them with no slot or with a pinned slot; send no value for them):\n- ${line}`,
        );
        // The block comes before the unbound settings: the agent reads what needs no act first.
        expect(rendered.indexOf("Done by the script")).toBeLessThan(rendered.indexOf("Unbound settings"));
        expect(renderTemplateContract(brief())).not.toContain("Done by the script");
    });

    it("renders the permitted values, the pattern, the sourced default, and the required state", () => {
        const rendered = renderTemplateContract(brief({ bound: [], unbound_settings: [] }));
        // The enum of lfc_shrink, as JSON values.
        expect(rendered).toContain('Permitted: "apeglm", "ashr", "none".');
        // The pattern of the design slot.
        expect(rendered).toContain("Pattern: `condition\\s*$`.");
        // A default with its source.
        expect(rendered).toContain("`min_count` (integer; default 10 [doi:10.12688/f1000research.7035.1]; min 0)");
        // A required slot without a default, and an optional one.
        expect(rendered).toContain("`counts_path` (string; local; required)");
        expect(rendered).toContain("`min_samples` (integer; optional; min 1)");
    });

    it("renders the inputs with the slot path that gives each", () => {
        const rendered = renderTemplateContract(brief());
        expect(rendered).toContain("counts: `{{counts_path}}` — Gene by sample integer counts, CSV.");
        expect(rendered).toContain("metadata: `{{metadata_path}}`");
    });

    it("renders each bound setting with its value and source", () => {
        const rendered = renderTemplateContract(brief());
        expect(rendered).toContain("Bound by the plan");
        expect(rendered).toContain('`lfc_shrink` = "apeglm" (doi:10.1093/bioinformatics/bty895)');
    });

    it("names the unbound settings", () => {
        const rendered = renderTemplateContract(brief());
        expect(rendered).toContain("Unbound settings");
        expect(rendered).toContain('`inference` = "none" (enrichment): no slot of the template carries it');
    });

    it("collapses the bound and unbound lists when they are empty", () => {
        const rendered = renderTemplateContract(brief({ bound: [], unbound_settings: [] }));
        expect(rendered).not.toContain("Bound by the plan");
        expect(rendered).not.toContain("Unbound settings");
        expect(rendered).not.toContain("\n\n\n");
    });

    it("renders nothing when no contract was retrieved", () => {
        expect(renderTemplateContract(undefined)).toBe("");
    });

    it("renders the notes of the template whole, with the column the script renames", () => {
        const notes =
            "The input follows the import state. A count matrix whose first column is the gene identifier. " +
            "The condition column is renamed to `condition` inside the script, thus the design formula names `condition`.";
        const rendered = renderTemplateContract(brief({ notes }));
        expect(rendered).toContain(`Notes of the template (the input requirements of the script):\n${notes}`);
    });

    it("renders no notes block when the template gives none, and clamps a runaway note", () => {
        expect(renderTemplateContract(brief())).not.toContain("Notes of the template");
        const rendered = renderTemplateContract(brief({ notes: "n".repeat(TEMPLATE_NOTES_MAX_CHARS * 2) }));
        expect(rendered).toContain("n…");
        expect(rendered).not.toContain("n".repeat(TEMPLATE_NOTES_MAX_CHARS));
    });

    it("states a served version that differs from the plan as a caveat", () => {
        const rendered = renderTemplateContract(brief({ version_served: "1.1.0", bound: [] }));
        expect(rendered).toContain("the plan names version 1.0.0, and the service serves version 1.1.0");
        expect(rendered).toContain("not bound");
    });

    it("renders no version caveat when the reference names no version", () => {
        const rendered = renderTemplateContract(brief({ ref: "tpl-deseq2-two-group" }));
        expect(rendered).not.toContain("Caveat");
    });

    it("bounds the slot count and clamps each description", () => {
        const wide = Array.from({ length: MAX_TEMPLATE_SLOTS + 16 }, (_, i) => ({
            name: `slot_${i}`,
            type: "string",
            description: `D${i}_${"x".repeat(2_000)}`,
            adaptable: true,
        }));
        const rendered = renderTemplateContract(brief({ slots: wide, inputs: [], bound: [], unbound_settings: [] }));
        for (let i = 0; i < MAX_TEMPLATE_SLOTS; i++) expect(rendered).toContain(`\`slot_${i}\``);
        expect(rendered).not.toContain(`\`slot_${MAX_TEMPLATE_SLOTS}\``);
        expect(rendered).toContain("+16 more");
        let longestRun = 0;
        let run = 0;
        for (const char of rendered) {
            if (char === "x") {
                run++;
                longestRun = Math.max(longestRun, run);
            } else {
                run = 0;
            }
        }
        expect(longestRun).toBeLessThan(TEMPLATE_SLOT_DESCRIPTION_MAX_CHARS);
        expect(rendered.length).toBeLessThan(MAX_TEMPLATE_SLOTS * (TEMPLATE_SLOT_DESCRIPTION_MAX_CHARS + 80) + 600);
    });
});

// ── renderOrientation ────────────────────────────────────────────────

/** The completed analysis profile of `an-1`, as the reader of the session gives it. */
function profilesOf(result: DataProfileResult): ProfiledIndexRoot[] {
    return [
        {
            indexRootId: "src1",
            name: "Study",
            status: "completed",
            error: null,
            startedAt: null,
            completedAt: null,
            hasResult: true,
            withheld: null,
            withheldItems: new Map(),
            result,
            fileCount: result.partition.keptFiles,
        },
    ];
}

describe("renderOrientation", () => {
    const counts = fileItem("raw/counts.csv", { description: "raw counts", kind: "count-matrix" });
    const profile = profileResult([counts], { overview: overview({ summary: "bulk RNA-seq of tumour vs normal" }) });

    it("carries the dataset identity when a profile exists", () => {
        const rendered = renderOrientation(profilesOf(profile));
        expect(rendered).toContain("bulk RNA-seq of tumour vs normal");
        expect(rendered).toContain("Homo sapiens");
        expect(rendered).toContain("/project/src1/raw/counts.csv");
    });

    it("omits the section cleanly when no index root has a profile yet", () => {
        expect(renderOrientation([])).toBe("");
    });

    it("sends the reader to the full profile only when that profile holds more", () => {
        const more = "This is a bounded projection.";
        const long = profileResult([fileItem("raw/counts.csv", { description: "z".repeat(1_100), kind: "count-matrix" })]);
        const roots = Array.from({ length: MAX_PROJECTED_INDEX_ROOTS + 1 }, () => profilesOf(profile)).flat();
        expect(renderOrientation(profilesOf(profile))).toContain("This section gives each item of the profile");
        expect(renderOrientation(profilesOf(profile))).not.toContain(more);
        expect(renderOrientation(profilesOf(long))).toContain(more);
        expect(renderOrientation(roots.map((root, i) => ({ ...root, indexRootId: `src${i}` })))).toContain(more);
        expect(renderOrientation(profilesOf(profile).map((root) => ({ ...root, status: "running" })))).toContain(more);
    });

    it("bounds a pathological profile to the orientation budget", () => {
        const huge = profileResult(
            Array.from({ length: 200 }, (_, i) =>
                fileItem(`raw/f${i}.csv`, { description: "z".repeat(1_000), kind: "measurements", watchOut: "y".repeat(500) }),
            ),
            { overview: overview({ summary: "x".repeat(10_000) }) },
        );
        // The projection is hard-clamped; the section adds only its heading and
        // the fixed pointer at the pull-the-full-profile tool.
        expect(renderOrientation(profilesOf(huge)).length).toBeLessThanOrEqual(DATA_PROFILE_ORIENTATION_MAX_CHARS + 200);
    });
});

describe("renderFilesNotStored", () => {
    const missing = (i: number) => ({ path: `runs/run-1/T1S1/work/${i}.csv`, error: "The storage does not hold it." });

    it("gives nothing when each file is stored", () => {
        expect(renderFilesNotStored([handoff()])).toBe("");
    });

    it("names the files of a dependency that has no block of its own", () => {
        const handoffs = Array.from({ length: MAX_UPSTREAM_DEPS + MAX_LISTED_UPSTREAM_DEPS + 1 }, (_, i) => handoff({ stepId: `S${i}` }));
        const last = handoff({ stepId: "LAST", notStored: [missing(0)] });
        expect(renderFilesNotStored([...handoffs, last])).toContain("- `runs/run-1/T1S1/work/0.csv` (LAST): The storage does not hold it.");
    });

    it("names at most 100 files of all dependencies, and counts the others", () => {
        const files = Array.from({ length: 51 }, (_, i) => missing(i));
        const full = renderFilesNotStored([handoff({ stepId: "A", notStored: files.slice(1) }), handoff({ stepId: "B", notStored: files.slice(1) })]);
        const past = renderFilesNotStored([handoff({ stepId: "A", notStored: files }), handoff({ stepId: "B", notStored: files.slice(1) })]);
        for (const rendered of [full, past]) {
            expect(rendered.split("\n").filter((line) => line.startsWith("- "))).toHaveLength(100);
            expect(rendered).toContain("You decide what to do: go on without them, make a file again, or report that you cannot do your task.");
        }
        expect(full).not.toContain("more)");
        expect(past).toContain("(+1 more)");
    });
});

// ── renderUpstream ───────────────────────────────────────────────────

describe("renderUpstream", () => {
    it("renders one block per completed dependency with its id, agent, gist, and paths", () => {
        const rendered = renderUpstream([handoff()]);
        expect(rendered).toContain("T1S1");
        expect(rendered).toContain("analyst");
        expect(rendered).toContain("UPSTREAM_GIST");
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/summary.md");
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/work");
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/work/de.csv");
    });

    it("sends the reader to the summary file only when the file holds more than the block", () => {
        const path = "/an-1/runs/run-1/T1S1/summary.md";
        const of = (chars: number) => renderUpstream([handoff({ summary: { markdown: `${"M".repeat(chars)}\n`, path } })]);
        expect(of(UPSTREAM_SUMMARY_MAX_CHARS)).toContain(`- The text above is the whole summary, from \`${path}\``);
        expect(of(UPSTREAM_SUMMARY_MAX_CHARS)).not.toContain("Full summary");
        expect(of(UPSTREAM_SUMMARY_MAX_CHARS + 1)).toContain(`- Full summary: \`${path}\``);
    });

    it("renders nothing for a step with no completed dependencies", () => {
        expect(renderUpstream([])).toBe("");
    });

    it("clamps each dependency's summary to the excerpt budget and points at the full document", () => {
        const rendered = renderUpstream([handoff({ summary: { markdown: "M".repeat(5_000), path: "/an-1/runs/run-1/T1S1/summary.md" } })]);
        const excerptStart = rendered.indexOf("M");
        let excerptEnd = Math.max(excerptStart, 0);
        while (excerptEnd < rendered.length && rendered.charAt(excerptEnd) === "M") excerptEnd++;
        if (rendered.charAt(excerptEnd) === "…") excerptEnd++;
        const excerptLength = excerptStart < 0 ? 0 : excerptEnd - excerptStart;
        expect(excerptLength).toBeLessThanOrEqual(UPSTREAM_SUMMARY_MAX_CHARS);
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/summary.md");
    });

    function dependency(i: number): UpstreamHandoff {
        return handoff({
            stepId: `T1S${i}`,
            summary: { markdown: `GIST_${i}`, path: `/an-1/runs/run-1/T1S${i}/summary.md` },
            workDir: `/an-1/runs/run-1/T1S${i}/work`,
        });
    }

    it("renders at most MAX_UPSTREAM_DEPS dependencies in full, and lists the next ones by their absolute paths", () => {
        const many = Array.from({ length: MAX_UPSTREAM_DEPS + 3 }, (_, i) => dependency(i));
        const rendered = renderUpstream(many);
        for (let i = 0; i < MAX_UPSTREAM_DEPS; i++) expect(rendered).toContain(`GIST_${i}`);
        for (let i = MAX_UPSTREAM_DEPS; i < MAX_UPSTREAM_DEPS + 3; i++) {
            expect(rendered).not.toContain(`GIST_${i}`);
            expect(rendered).toContain(`/an-1/runs/run-1/T1S${i}/summary.md`);
            expect(rendered).toContain(`/an-1/runs/run-1/T1S${i}/work\``);
        }
        expect(rendered).not.toContain("more completed");
        expect(rendered).not.toContain("inspect_run");
    });

    it("counts the dependencies past the listed ones, and says where their summaries are", () => {
        const total = MAX_UPSTREAM_DEPS + MAX_LISTED_UPSTREAM_DEPS + 2;
        const rendered = renderUpstream(Array.from({ length: total }, (_, i) => dependency(i)));
        expect(rendered).toContain(`/an-1/runs/run-1/T1S${total - 3}/summary.md`);
        expect(rendered).not.toContain(`/an-1/runs/run-1/T1S${total - 2}/summary.md`);
        expect(rendered).toContain("+2 more completed dependencies, not listed");
        expect(rendered).toContain("a sibling of the directory of this step");
        expect(rendered).toContain("`summary.md`");
    });

    it("lists at most MAX_UPSTREAM_ARTIFACTS artifacts per dependency and counts the rest", () => {
        const artifacts = Array.from({ length: MAX_UPSTREAM_ARTIFACTS + 4 }, (_, i) => `/an-1/runs/run-1/T1S1/output/f${i}.csv`);
        const rendered = renderUpstream([handoff({ artifacts })]);
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/output/f0.csv");
        expect(rendered).not.toContain(`/an-1/runs/run-1/T1S1/output/f${MAX_UPSTREAM_ARTIFACTS}.csv`);
        expect(rendered).toContain("+4 more");
    });

    it("says that the summary of a dependency is missing, in full and in the list, and still gives its paths", () => {
        const none = { ...dependency(MAX_UPSTREAM_DEPS), summary: null };
        const rendered = renderUpstream([handoff({ summary: null }), ...Array.from({ length: MAX_UPSTREAM_DEPS - 1 }, (_, i) => dependency(i + 2)), none]);
        expect(rendered).toContain("### T1S1 (analyst)\nThis step completed, but its summary is missing. Read its files for its results.\n- Work directory:");
        expect(rendered).toContain("/an-1/runs/run-1/T1S1/work/de.csv");
        expect(rendered).toContain(`\`${none.stepId}\` (analyst): its summary is missing, work \`${none.workDir}\``);
    });
});

// ── renderMemory ─────────────────────────────────────────────────────

describe("renderMemory", () => {
    it("renders the goal and each constraint with its origin under its own heading", () => {
        const rendered = renderMemory(MEMORY);
        expect(rendered.startsWith(`## ${ANALYSIS_MEMORY_HEADING}\n`)).toBe(true);
        expect(rendered).toContain("Goal: SENTINEL_GOAL");
        expect(rendered).toContain("- (user) SENTINEL_USER_RULE");
        expect(rendered).toContain("- (agent) SENTINEL_AGENT_RULE");
        expect(rendered).toContain("A constraint from the user is binding. A constraint from the agent is context.");
    });

    it("does not print the entry ids, because the step agent cannot address an entry", () => {
        expect(renderMemory(MEMORY)).not.toContain("[c1]");
    });

    it("renders nothing for a memory with no goal and no constraints", () => {
        expect(renderMemory(emptyStepMemory())).toBe("");
        expect(renderMemory({ goal: "   ", constraints: [{ text: " ", origin: "user" }] })).toBe("");
    });

    it("renders a goal alone, and constraints alone", () => {
        const goalOnly = renderMemory({ goal: "ONLY_GOAL", constraints: [] });
        expect(goalOnly).toContain("Goal: ONLY_GOAL");
        expect(goalOnly).not.toContain("Constraints:");

        const constraintsOnly = renderMemory({ goal: "", constraints: MEMORY.constraints });
        expect(constraintsOnly).not.toContain("Goal:");
        expect(constraintsOnly).toContain("SENTINEL_USER_RULE");
    });

    it("bounds an over-cap row to the newest constraints and clamps each text", () => {
        const count = STEP_MEMORY_LIMITS.constraints + 3;
        const constraints = Array.from({ length: count }, (_, i) => ({ text: `RULE_${i}_`, origin: "user" as const }));
        const rendered = renderMemory({ goal: "G".repeat(STEP_MEMORY_LIMITS.goalChars * 2), constraints });

        expect(rendered).not.toContain("RULE_0_");
        expect(rendered).not.toContain("RULE_2_");
        expect(rendered).toContain("RULE_3_");
        expect(rendered).toContain(`RULE_${count - 1}_`);
        expect(rendered).toContain("(+3 older constraints not shown)");
        expect(rendered).not.toContain("G".repeat(STEP_MEMORY_LIMITS.goalChars + 1));

        const long = renderMemory({ goal: "", constraints: [{ text: "L".repeat(STEP_MEMORY_LIMITS.entryChars * 2), origin: "agent" }] });
        expect(long).not.toContain("L".repeat(STEP_MEMORY_LIMITS.entryChars + 1));
        expect(long).toContain("…");
    });
});

// ── composeStepBriefing ──────────────────────────────────────────────

describe("composeStepBriefing", () => {
    const profile = profileResult([], { overview: overview({ summary: "bulk RNA-seq" }) });

    it("carries the completed dependency's id, summary excerpt, and output dir into a downstream step's seed", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [handoff()],
            memory: emptyStepMemory(),
        });
        expect(seed).toContain("T1S1");
        expect(seed).toContain("UPSTREAM_GIST");
        expect(seed).toContain("/an-1/runs/run-1/T1S1/work");
    });

    it("gives an independent step no upstream section at all", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            memory: emptyStepMemory(),
        });
        expect(seed).toContain("SENTINEL_QUESTION");
        expect(seed).not.toContain("Upstream results");
        // Sections collapse out — no blank heading, no double-blank gap.
        expect(seed).not.toContain("\n\n\n");
    });

    it("includes the data orientation when a profile exists and omits it cleanly when it does not", () => {
        const withProfile = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: profilesOf(profile),
            upstream: [],
            memory: emptyStepMemory(),
        });
        const without = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(withProfile).toContain("Summary: bulk RNA-seq");
        expect(without).not.toContain("Data orientation");
        expect(without).not.toContain("\n\n\n");
    });

    it("names the step's writable working directory and the read-only analysis root", () => {
        const seed = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(seed).toContain("/an-1/runs/run-1/T1S2");
        expect(seed).toContain("/an-1");
    });

    it("names no fixed quota, because the grant of the sandbox carries the size", () => {
        const seed = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(seed).not.toContain("Resources (hard limits)");
        expect(seed).not.toContain("\n\n\n");
    });

    it("carries the analysis memory apart from the constraints of the plan step", () => {
        const seed = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: MEMORY });
        expect(seed).toContain(`## ${ANALYSIS_MEMORY_HEADING}`);
        expect(seed).toContain("SENTINEL_USER_RULE");
        // The step's own constraints stay in the task section, under their own heading.
        expect(seed).toContain("## Constraints (each one is a requirement of this step)");
        expect(seed.indexOf("SENTINEL_CONSTRAINT_A")).toBeLessThan(seed.indexOf(ANALYSIS_MEMORY_HEADING));
        expect(seed).not.toContain("Hypotheses");
        expect(seed).not.toContain("Findings");
    });

    it("omits the analysis-memory section cleanly when the memory is empty", () => {
        const seed = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(seed).not.toContain(ANALYSIS_MEMORY_HEADING);
        expect(seed).not.toContain("\n\n\n");
    });

    it("is byte-identical when recomposed from the same data (replay stability)", () => {
        const briefing = {
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: profilesOf(profile),
            upstream: [handoff(), handoff({ stepId: "T1S9", summary: null })],
            memory: MEMORY,
            template: brief(),
        };
        expect(composeStepBriefing(briefing)).toBe(composeStepBriefing(briefing));
    });

    it("carries the template contract of a grounded step: every adaptable slot with its permitted values, and not the pinned alpha", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            template: brief(),
            memory: emptyStepMemory(),
        });
        expect(seed).toContain("## Template contract");
        for (const name of ADAPTABLE_SLOTS) expect(seed).toContain(`- \`${name}\` (`);
        expect(seed).toContain('"apeglm", "ashr", "none"');
        expect(seed).not.toContain("- `alpha` (");
        expect(seed).not.toContain("not retrieved");
        // The section sits between the task and the workspace, and no gap opens.
        expect(seed.indexOf("## Template contract")).toBeGreaterThan(seed.indexOf("## Grounding"));
        expect(seed.indexOf("## Template contract")).toBeLessThan(seed.indexOf("## Workspace"));
        expect(seed).not.toContain("\n\n\n");
    });

    it("says the contract was not retrieved, with the reason, when a template step carries none", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            templateNotRetrieved: "the knowledge service did not answer: timeout",
            memory: emptyStepMemory(),
        });
        expect(seed).toContain("- Template contract: not retrieved (the knowledge service did not answer: timeout)");
        expect(seed).not.toContain("## Template contract");
        expect(seed).not.toContain("\n\n\n");
    });

    it("says nothing about a contract for a step whose grounding names no template", () => {
        const step = fullyPopulatedStep();
        const grounding = step.grounding;
        if (grounding === undefined) throw new Error("the populated step holds no grounding");
        const ungrounded = { ...step, template: undefined, grounding: { ...grounding, template: undefined } };
        const seed = composeStepBriefing({ step: ungrounded, workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(seed).not.toContain("Template contract");
    });

    it("renders the settings as vetted values, not as constraints, when the seed carries no template contract", () => {
        const step = fullyPopulatedStep();
        const seed = composeStepBriefing({
            step: { ...step, constraints: undefined },
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            memory: emptyStepMemory(),
        });
        expect(seed).toContain("- Settings (the vetted values of the procedure; another value is permitted when your summary states the reason):");
        expect(seed).toContain("  - differential_expression: lfc_shrink = apeglm (doi:10.1093/bioinformatics/bty895)");
        expect(seed).not.toContain("Constraints");
    });

    it("renders each claim with its strength and its title when the plan kept its view", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            memory: emptyStepMemory(),
            claims: [claimView("SENTINEL_CLAIM", { title: "Use TMM for a library-composition bias" })],
        });
        expect(seed).toContain(
            "- Claims (the rules of the knowledge service that this step obeys):\n  - SENTINEL_CLAIM (consensus): Use TMM for a library-composition bias",
        );
    });

    it("renders the statement of a claim with no title, clamped, and the id alone of a claim with no view", () => {
        const step = fullyPopulatedStep();
        const grounding = step.grounding;
        if (grounding === undefined) throw new Error("the populated step holds no grounding");
        const seed = composeStepBriefing({
            step: { ...step, grounding: { ...grounding, claims: ["SENTINEL_CLAIM", "R-0002@e7d0"] } },
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            memory: emptyStepMemory(),
            claims: [claimView("SENTINEL_CLAIM", { statement: `S${"s".repeat(CLAIM_TITLE_MAX_CHARS * 2)}` })],
        });
        expect(seed).toContain("  - SENTINEL_CLAIM (consensus): Ss");
        expect(seed).not.toContain("s".repeat(CLAIM_TITLE_MAX_CHARS));
        expect(seed).toContain("\n  - R-0002@e7d0\n");
    });

    it("keeps the one line of claim ids when the plan kept no view", () => {
        const seed = composeStepBriefing({ step: fullyPopulatedStep(), workspace: WORKSPACE, profiles: [], upstream: [], memory: emptyStepMemory() });
        expect(seed).toContain("- Claims: SENTINEL_CLAIM\n");
    });

    it("leaves the settings to the template contract when the seed carries one", () => {
        const seed = composeStepBriefing({
            step: fullyPopulatedStep(),
            workspace: WORKSPACE,
            profiles: [],
            upstream: [],
            template: brief(),
            memory: emptyStepMemory(),
        });
        expect(seed).not.toContain("- Settings (");
        expect(seed).toContain("## Template contract");
    });
});

// ── AnalysisStep field-coverage guard ────────────────────────────────

describe("AnalysisStep field-coverage guard", () => {
    // The point of this suite: when someone ADDS a field to AnalysisStepSchema,
    // one of these tests fails until they make a deliberate decision about
    // whether the sandbox agent needs to see it. It does not assert layout, so
    // wording/format changes to the renderer never break it.

    const schemaKeys = Object.keys(AnalysisStepSchema.shape);

    it("classifies every schema field as task or non-task", () => {
        const task = new Set<string>(STEP_TASK_FIELDS);
        const nonTask = new Set<string>(STEP_NON_TASK_FIELDS);

        const unclassified = schemaKeys.filter((k) => !task.has(k) && !nonTask.has(k));
        expect(
            unclassified,
            `New AnalysisStep field(s) ${JSON.stringify(unclassified)} are not classified. ` +
                "Add each to STEP_TASK_FIELDS (and render it in renderTask) or to " +
                "STEP_NON_TASK_FIELDS, depending on whether the sandbox agent needs to see it.",
        ).toEqual([]);
    });

    it("keeps the analysis memory out of the plan step, because it comes from the working memory at dispatch", () => {
        expect(schemaKeys).not.toContain("memory");
    });

    it("never classifies a field as both task and non-task", () => {
        const nonTaskSet = new Set<string>(STEP_NON_TASK_FIELDS);
        const overlap = STEP_TASK_FIELDS.filter((f) => nonTaskSet.has(f));
        expect(overlap).toEqual([]);
    });

    it("does not reference fields that no longer exist on the schema", () => {
        const all = [...STEP_TASK_FIELDS, ...STEP_NON_TASK_FIELDS];
        const stale = all.filter((f) => !schemaKeys.includes(f));
        expect(stale, `Field(s) ${JSON.stringify(stale)} are listed in briefing.ts ` + "but no longer exist on AnalysisStepSchema.").toEqual([]);
    });

    it("actually renders every field declared as task-bearing", () => {
        // Build a step with a unique sentinel per task field, driven off the
        // declared field list so a newly-declared task field that the renderer
        // forgets to emit is caught here.
        const base = fullyPopulatedStep();
        const sentinels = new Map<string, string>();
        const step: Record<string, unknown> = { ...base };
        for (const field of STEP_TASK_FIELDS) {
            const sentinel = `COVER_${field.toUpperCase()}`;
            sentinels.set(field, sentinel);
            const current = base[field];
            // An object-valued field (the grounding) keeps its shape, and each of its
            // string members carries the sentinel, thus the renderer must emit the
            // members and not only the presence of the field. A list of objects
            // (the settings) keeps one object whose string members carry it.
            const withSentinel = (value: unknown): unknown => {
                if (Array.isArray(value)) {
                    return parseUnknownRecord(value[0]) !== undefined ? [withSentinel(value[0])] : [sentinel];
                }
                const record = parseUnknownRecord(value);
                if (record !== undefined) {
                    return Object.fromEntries(Object.entries(record).map(([key, member]) => [key, withSentinel(member)]));
                }
                return typeof value === "string" ? sentinel : value;
            };
            step[field] = withSentinel(current);
        }
        const rendered: unknown = Reflect.apply(renderTask, undefined, [step]);
        if (typeof rendered !== "string") throw new Error("renderTask returned a non-string");
        const prompt: string = rendered;
        for (const [field, sentinel] of sentinels) {
            expect(prompt, `task field "${field}" is not rendered`).toContain(sentinel);
        }
    });
});
