import { createInMemoryTemplateCatalog, testCatalogSession, createInMemoryCatalog, testCatalogServices } from "../../../catalog/memory.js";
import { buildCustomTemplateVersion } from "../../../catalog/template-files.js";
import { ownerOf } from "../../../catalog/owner.js";
import { catalogOf } from "../../../catalog/equip.js";
import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { createNoopLogger } from "../../../lib/console-logger.js";
import { makeFakeChatProvider, makeFakeWorkspaceFs } from "../../../agents/sandbox/__fixtures__/deps.js";
import { completeProfileOfSource, sourceProfileResult, viewOfSources } from "../../../app/__fixtures__/session-profiles.js";
import { refusingReadAccess } from "../../../workspace/__fixtures__/read-access.js";
import type { ProjectView } from "../../../workspace/project-view.js";
import type { ReadAccess } from "../../../workspace/read-access.js";
import { inProcessSubAgent, type SubAgentRegistrar } from "../../../loop/sub-agent.js";
import { PLAN_ID_RE, PlanClaimViewSchema } from "../../../contracts/schemas/chat-parts.js";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { errAsync, okAsync } from "neverthrow";
import { z } from "zod";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { Pool } from "pg";

import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCapturingLogger, type CapturedLog, type CapturingLogger } from "../../../__tests__/setup/logger.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import type { CatalogServices } from "../../../catalog/equip.js";
import { TOOL_RESULT_CAP, type ToolOutputStore } from "../../../loop/tool-output.js";
import type { LoopStep } from "../../../loop/run-loop.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { ChatProvider } from "../../../providers/types.js";
import { GeneratePlanOutputSchema, PlanOutlineSchema, PlannerPlanSchema, type GeneratePlanOutput } from "../../../schemas/plan-schemas.js";
import {
    ClaimViewSchema,
    GroundingDepartureSchema,
    GroundingSettingSchema,
    type GroundingDeparture,
    type GroundingSetting,
} from "../../../schemas/workflow-state.js";
import { planPartOf } from "../../../memory/card-builders.js";
import { loadPlan, loadPlanRecord, type DataProfileResult } from "../../../state/index.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptedModel, type ScriptStep } from "../../../testing.js";
import type { Tool, ToolContext } from "../../define-tool.js";
import { fakeKnowledgeClient, SNAPSHOT } from "../../knowledge/__fixtures__/fake-client.js";
import {
    buildPlannerSearchTools,
    composePlannerSeed,
    createPlannerRole,
    plannerAgentOf,
    plannerSetupOf,
    plannerTerminalTools,
    selectedOutcomeOf,
    type GeneratePlanDeps,
} from "../generate-plan.js";
import { presentAt, presentFind, presentFirst } from "../../../lib/present.js";
import { awaitOk } from "../../../lib/test/result-assert.js";
import { createCallLock } from "../../../loop/call-lock.js";
import { createAgentTools, type AgentRole } from "../../agents.js";

/** The catalog services of the planner. An empty catalog gives the built-in agents, with no credential. */
const TEST_SERVICES: CatalogServices = testCatalogServices(createInMemoryCatalog());

const TERMINAL_TOOLS = ["submit", "report"];

/** A ToolContext whose session scopes the tool to `analysisId` — where it reads the profile from. */
function toolContext(analysisId = "analysis-001", options: { readonly emitted?: unknown[]; readonly invocationId?: string } = {}): ToolContext {
    return {
        invocationId: options.invocationId ?? "tool-call-test",
        session: makeSession({
            scope: { kind: "analysis", analysisId, projectId: "p1" },
            agentId: "conversation-agent",
            callPath: ["conversation-agent"],
        }),
        signal: new AbortController().signal,
        callLock: createCallLock(),
        emit: (event) => {
            options.emitted?.push(event);
        },
    };
}

/**
 * Everything the caller supplies. There is no dataset field here — the dataset's
 * facts are the tool's to read, not the caller's to re-type.
 */
const INPUT = {
    role: "planner" as const,
    brief: "Plan the differential expression of the two conditions.",
    request: "Which genes are differentially expressed?",
};

/** The `start_agent` tool of one role, with no instances: the agent runs in the call. */
function startToolOf(role: AgentRole): Tool {
    const [tool] = createAgentTools({ roles: [role], order: createCallLock() });
    if (tool === undefined) throw new Error("start_agent was not made");
    return tool;
}

/** A situation that the knowledge tools accept. */
const SITUATION = {
    question: "differential_expression",
    modality: "bulk_rna_seq",
    data_state: "counts",
    organism: "human",
    n_groups: 2,
    n_per_group_min: 6,
    n_per_group_max: 6,
    paired: false,
    batch: "none",
};

/** A check of a drafted DE step, with the situation of the recommend answer. */
const CHECKED_DRAFT = { ...SITUATION, steps: [{ step_type: "differential_expression", method: "DESeq2 Wald test" }] };

/**
 * The planner outcome, parsed with the schema the tool itself declares. The
 * tool's `execute` returns its output as `unknown`, so the parse is the check
 * the read rests on; it fails the test when the outcome shape drifts.
 */
function planResultOf(value: unknown): GeneratePlanOutput {
    return GeneratePlanOutputSchema.parse(value);
}

/** The plan id the accepted run reported; absence fails the test by name. */
function planIdOf(result: GeneratePlanOutput): string {
    if (result.planId === undefined) throw new Error("the plan id is absent");
    return result.planId;
}

/**
 * The stored plan, parsed out of the state layer's `unknown` payload. The
 * grounding fields are the ones the restore tests read; the parse fails the
 * test when the stored shape drifts.
 */
function storedPlan(stored: unknown): {
    steps: Array<{
        id?: string;
        kind?: string;
        grounding?: {
            snapshot?: string;
            status?: string;
            template?: string;
            claims?: string[];
            settings?: GroundingSetting[];
            departures?: GroundingDeparture[];
        };
    }>;
} {
    return z
        .object({
            steps: z.array(
                z.object({
                    id: z.string().optional(),
                    kind: z.string().optional(),
                    grounding: z
                        .object({
                            snapshot: z.string().optional(),
                            status: z.string().optional(),
                            template: z.string().optional(),
                            claims: z.array(z.string()).optional(),
                            settings: z.array(GroundingSettingSchema).optional(),
                            departures: z.array(GroundingDepartureSchema).optional(),
                        })
                        .optional(),
                }),
            ),
        })
        .parse(stored);
}

/** The seed the planner was actually handed — the bytes the model saw, not what the caller passed. */
function plannerSeed(model: ScriptedModel): string {
    const user = presentFirst(model.calls, "the first model request").prompt.find((message) => message.role === "user");
    if (user?.role !== "user") throw new Error("the first request holds no user message");
    return user.content.map((part) => (part.type === "text" ? part.text : "")).join("");
}

/** The `## Data Context` block on its own — everything up to the next `## ` heading. */
function dataContextBlock(seed: string): string {
    const start = seed.indexOf("## Data Context");
    if (start === -1) return "";
    const rest = seed.slice(start + "## Data Context".length);
    const end = rest.indexOf("\n## ");
    return end === -1 ? rest : rest.slice(0, end);
}

/** The first request of the planner, as one searchable string. */
function transcript(model: ScriptedModel): string {
    return JSON.stringify(model.calls[0]?.prompt ?? []);
}

const toolNamesOf = (call: LanguageModelV4CallOptions): string[] => (call.tools ?? []).map((tool) => tool.name);

/** The output of the result of one tool call, as the request sent it to the model. */
function toolResultIn(call: LanguageModelV4CallOptions, toolCallId: string): unknown {
    for (const message of call.prompt) {
        if (message.role !== "tool") continue;
        for (const part of message.content) {
            if (part.type === "tool-result" && part.toolCallId === toolCallId) return part.output;
        }
    }
    return undefined;
}

const ErrorTextSchema = z.object({ type: z.literal("error-text"), value: z.string() });

/** The text of the error result of one tool call; a call that ran with no error fails the parse. */
function errorTextIn(call: LanguageModelV4CallOptions, toolCallId: string): string {
    return ErrorTextSchema.parse(toolResultIn(call, toolCallId)).value;
}

const IterationEventSchema = z.object({
    type: z.literal("iteration"),
    source: z.object({ agentId: z.string(), callPath: z.array(z.string()) }),
});

const reported = reply([text("Reported.")]);

const submitted = reply([text("Submitted.")]);

/** Script: bail out terminally on the first turn — the seed is all this measures. */
function blockImmediately(reason = "measurement complete"): ScriptedModel {
    return scriptedModel([callTools(toolCall("t1", "report", { reason })), reported]);
}

/** A schema-valid planner plan — one step, on a built-in executor. */
function validCandidate(stepOverrides: Record<string, unknown> = {}) {
    return {
        title: "Bulk RNA-seq differential expression",
        analytical_narrative: "One DE step answers the question directly.",
        created_at: "2025-01-01T00:00:00Z",
        steps: [
            {
                id: "T1S1",
                name: "Differential expression",
                track: "T1",
                step_type: "analysis",
                question: "Which genes are differentially expressed between the two conditions?",
                acceptance_criteria: ["A ranked DE table is produced."],
                depends_on: [],
                agent: "analyst",
                packages: ["pydeseq2"],
                ...stepOverrides,
            },
        ],
    };
}

/** The brief of the runner that each submitted plan carries. */
const RUNNER_BRIEF = { goal: "Compare the treated samples with the controls.", matters: [], limits: [], latitude: "fixed" } as const;
const submitPlan = (id: string, plan: unknown) => toolCall(id, "submit", { plan, runner_brief: RUNNER_BRIEF });

// ── Profile fixtures ─────────────────────────────────────────────────

/** A profile carrying every fact a caller used to have to re-type by hand. */
const RICH_PROFILE: DataProfileResult = {
    summary: "Bulk RNA-seq count matrix with sample metadata.",
    files: [
        {
            path: "data/inputs/f1/counts.csv",
            description: "Raw gene-level count matrix",
            dataType: "count-matrix",
            format: "CSV",
            rows: 20000,
            cols: 12,
        },
        { path: "data/inputs/f2/metadata.csv", description: "Sample metadata", dataType: "clinical-metadata", format: "CSV", rows: 12, cols: 4 },
    ],
    profiledAt: "2026-06-09T10:00:00.000Z",
    domain: "transcriptomics",
    subtype: "bulk-rna-seq",
    organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
    tissue: "skin",
    condition: "atopic dermatitis",
    experimentalDesign: "6 AD_lesional vs 6 Control, unpaired, single batch",
    qualityAssessment: {
        concerns: ["Sample S7 has a library size 4x below the median"],
    },
};

const SEED_FILE_IDS = ["file-aaa", "file-bbb"];

type SeedOptions = {
    /** `data_profile_status`. NULL is the honest "no profile" state. */
    readonly dpStatus?: string | null;
    readonly result?: DataProfileResult | null;
    /** The ids of the CURRENT input set, stored as their count in `seed_input_count`, which a stale profile no longer covers. */
    readonly seed?: string[] | null;
};

async function seedAnalysis(pool: Pool, analysisId: string, opts: SeedOptions = {}): Promise<void> {
    const now = new Date().toISOString();
    await pool.query({
        text: `INSERT INTO cortex_analysis_state
           (analysis_id, status, context, data_profile_status, data_profile_result, seed_input_count, created_at, updated_at)
           VALUES ($1, 'active', NULL, $2, $3::jsonb, $4, $5, $6)`,
        values: [analysisId, opts.dpStatus ?? null, opts.result ? JSON.stringify(opts.result) : null, opts.seed ? opts.seed.length : null, now, now],
    });
}

describe("generatePlan loop-driving tool", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("generate_plan_tool");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    /** Rebuild the tool per test — the model and the optional deps are what vary. */
    function toolFor(provider: ChatProvider, extra: Partial<GeneratePlanDeps> = {}, registrar: SubAgentRegistrar = inProcessSubAgent): Tool {
        return startToolOf(
            createPlannerRole(
                {
                    conversation: { provider, model: "claude-test" },
                    pool,
                    services: TEST_SERVICES,
                    workspace: { workspaceFs: makeFakeWorkspaceFs(), pool, resolveWorkspaceRoot: () => Promise.resolve("/workspace") },
                    ...extra,
                },
                registrar,
            ),
        );
    }

    // ── Outcome shaping ──────────────────────────────────────────────

    it("surfaces report as an error outcome", async () => {
        const model = blockImmediately("Data is incompatible with every available agent.");
        const emitted: unknown[] = [];

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext("analysis-001", { emitted })))._unsafeUnwrap());

        expect(result.event).toBe("error");
        expect(result.error).toBe("Data is incompatible with every available agent.");
        // The blocker does not end the run: the model reads its result, and its reply ends the run.
        expect(model.calls).toHaveLength(2);
        // No forced tool choice: some Claude models reject one with a 400.
        expect(presentAt(model.calls, 0).toolChoice).toEqual({ type: "auto" });

        // The planner ran on a derived child Session, offered every terminal tool. Only the
        // terminal set is asserted: those are what can record an outcome, so a missing one
        // is a planner that can run to completion with nothing to show for it. The rest of
        // the roster is deliberately not pinned here — an exact list turns every tool added
        // to the planner into an unrelated failure in a test about blocker outcomes.
        const iteration = emitted.flatMap((event) => {
            const parsed = IterationEventSchema.safeParse(event);
            return parsed.success ? [parsed.data] : [];
        });
        expect(presentAt(iteration, 0).source).toMatchObject({ agentId: "planner", callPath: ["conversation-agent", "planner"] });
        expect(toolNamesOf(presentAt(model.calls, 0)).slice(-3)).toEqual([...TERMINAL_TOOLS, "run_script"]);
    });

    // The planner has no sandbox, so reference discovery is only attachable because it
    // reads the store host-side. A plan should be able to name what this install holds
    // rather than assuming, which is the whole reason the tool is offered here.
    it("gives the planner reference discovery over the host store, with no sandbox", async () => {
        const root = await mkdtemp(join(tmpdir(), "planner-refs-"));
        await mkdir(join(root, "managed", "collectri-human", "2.0"), { recursive: true });
        await writeFile(join(root, "managed", "collectri-human", "2.0", "CollecTRI_regulons.csv"), "source,target");

        const model = blockImmediately("probe only");
        await awaitOk(toolFor(model.provider, { refStorePath: root }).execute(INPUT, toolContext()));

        const offered = toolNamesOf(presentAt(model.calls, 0));
        for (const id of [...TERMINAL_TOOLS, "list_available_refs"]) expect(offered).toContain(id);
        // The census still rides in the seed. The tool is for the narrow second
        // look, thus the planner never has to call one to learn what is staged.
        expect(transcript(model)).toContain("/mnt/refs/managed/collectri-human/2.0/CollecTRI_regulons.csv");
        // The planner sees the same meaning-bearing labels a sandbox agent does.
        expect(transcript(model)).toContain("regulon");
    });

    it("declares read_plan and read_tool_output after the search tools and before the terminal tools when it has a tool output store", async () => {
        const model = blockImmediately("probe only");
        const toolOutputStore: ToolOutputStore = { put: () => okAsync(undefined), get: () => okAsync(null) };

        await awaitOk(toolFor(model.provider, { toolOutputStore }).execute(INPUT, toolContext()));

        const ids = toolNamesOf(presentAt(model.calls, 0));
        expect(ids.slice(-6)).toEqual(["read_tool_output", "skill_search", "skill_read", ...TERMINAL_TOOLS, "run_script"]);
        // The read surface of the workspace follows the search tools, and its last tool precedes read_tool_output.
        expect(ids.indexOf("list_available_packages")).toBe(ids.indexOf("read_file") - 1);
        expect(ids.indexOf("inspect_data_profile")).toBe(ids.indexOf("read_plan") - 1);
        expect(ids.indexOf("read_plan")).toBe(ids.indexOf("read_tool_output") - 1);
    });

    it("declares the knowledge tools with the search tools, before the terminal tools", async () => {
        const model = blockImmediately("probe only");
        const { client } = fakeKnowledgeClient();

        await awaitOk(toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext()));

        const ids = toolNamesOf(presentAt(model.calls, 0));
        expect(ids.slice(-3)).toEqual([...TERMINAL_TOOLS, "run_script"]);
        expect(ids.indexOf("knowledge_recommend")).toBeGreaterThan(-1);
        expect(ids.indexOf("knowledge_claims")).toBe(ids.indexOf("knowledge_recommend") + 1);
        expect(ids.indexOf("knowledge_check")).toBe(ids.indexOf("knowledge_claims") + 1);
        expect(ids.indexOf("knowledge_check")).toBeLessThan(ids.indexOf("submit"));
    });

    it("names no knowledge tool to the planner when no knowledge client is bound", async () => {
        const model = blockImmediately("probe only");
        await awaitOk(toolFor(model.provider).execute(INPUT, toolContext()));

        // A prompt that names a tool that is not attached makes the planner call it. Thus the tool list and the text hold no such name.
        expect(toolNamesOf(presentAt(model.calls, 0)).filter((name) => name.startsWith("knowledge_"))).toEqual([]);
        expect(transcript(model)).not.toContain("knowledge_");
    });

    it("reports no reference store to the planner when none is configured", async () => {
        const model = blockImmediately("probe only");
        await awaitOk(toolFor(model.provider).execute(INPUT, toolContext()));

        expect(transcript(model)).toContain("No reference store is provisioned");
    });

    it("errors when the planner ends without a terminal tool call", async () => {
        // Prose on the run and on its salvage request, so no terminal outcome is ever recorded.
        const prose = reply([text("Here is a plan, described in prose.")]);
        const model = scriptedModel([prose, prose]);

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext()))._unsafeUnwrap());

        expect(result.event).toBe("error");
        expect(result.error).toContain("without a terminal outcome");
        expect(model.calls).toHaveLength(2);
    });

    it("ends the salvage at its accepted plan, with no more request", async () => {
        const analysisId = "an-salvage-stop";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const model = scriptedModel([reply([text("Here is a plan, described in prose.")]), callTools(submitPlan("t1", validCandidate())), submitted]);

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

        expect(result.event).toBe("plan_complete");
        expect(model.calls).toHaveLength(2);
    });

    it("keeps an accepted plan that is longer than the cap of a tool result", async () => {
        // The record of the call holds the plan, and the accepted plan ends the run with no more request.
        const analysisId = "an-long-plan";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const question = `Which genes differ between the two conditions? ${"The contrast is treated against control. ".repeat(1000)}`;
        const model = scriptedModel([callTools(submitPlan("t1", validCandidate({ question }))), submitted]);

        const tool = toolFor(model.provider);
        const value = (await tool.execute(INPUT, toolContext(analysisId)))._unsafeUnwrap();
        const result = planResultOf(value);

        expect(question.length).toBeGreaterThan(TOOL_RESULT_CAP);
        expect(result.event).toBe("plan_complete");
        // The stored plan holds the whole plan, and the outline of the result holds the question of the step.
        const stored = z
            .object({ steps: z.array(z.object({ question: z.string() })) })
            .parse((await loadPlan(pool, planIdOf(result), { analysisId }))._unsafeUnwrap());
        expect(presentFirst(stored.steps).question).toBe(question);
        expect(presentFirst(PlanOutlineSchema.parse(result.plan).steps).question).toBe(question);
        expect(model.calls).toHaveLength(1);
    });

    it("gives a refused candidate its issues, and the planner submits again", async () => {
        const analysisId = "an-refused-candidate";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const model = scriptedModel([
            callTools(submitPlan("t1", validCandidate({ depends_on: ["T9S9"] }))),
            callTools(submitPlan("t2", validCandidate())),
            submitted,
        ]);

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

        expect(result.event).toBe("plan_complete");
        const refused = z
            .object({
                type: z.literal("json"),
                value: z.object({ accepted: z.literal(false), issues: z.array(z.object({ code: z.string(), message: z.string() })) }),
            })
            .parse(toolResultIn(presentAt(model.calls, 1), "t1"));
        expect(refused.value.issues.length).toBeGreaterThan(0);
        expect(refused.value.issues.every((issue) => issue.code === "semantic")).toBe(true);
        expect(JSON.stringify(refused.value.issues)).toContain("T9S9");
    });

    it("refuses a step whose agent is not an executor of the catalog, at the path of that step", async () => {
        const analysisId = "an-unknown-agent";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const model = scriptedModel([
            callTools(submitPlan("t1", validCandidate({ agent: "bulk-transcriptomics-agent" }))),
            callTools(submitPlan("t2", validCandidate())),
            submitted,
        ]);

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

        expect(result.event).toBe("plan_complete");
        const refused = z
            .object({
                type: z.literal("json"),
                value: z.object({ accepted: z.literal(false), issues: z.array(z.object({ path: z.string(), code: z.string(), message: z.string() })) }),
            })
            .parse(toolResultIn(presentAt(model.calls, 1), "t1"));
        expect(refused.value.issues.map(({ path, code }) => ({ path, code }))).toEqual([{ path: "plan.steps[0].agent", code: "semantic" }]);
        expect(presentAt(refused.value.issues, 0).message).toContain('"bulk-transcriptomics-agent" is not an available agent');
    });

    describe("the packages of a plan against the census (#512)", () => {
        /** A pool that holds `igraph` in both tracks, and the Python `scikit-learn`. */
        const census: GeneratePlanDeps["readPoolInventory"] = () =>
            Promise.resolve({
                kind: "sections",
                sections: [
                    { title: "R packages", track: "r", packages: [{ name: "DESeq2" }, { name: "igraph" }] },
                    { title: "Python packages", track: "python", packages: [{ name: "pydeseq2" }, { name: "igraph" }, { name: "scikit-learn" }] },
                ],
            });

        async function refusedIssues(analysisId: string, packages: readonly string[], fixed: readonly string[]): Promise<string> {
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const model = scriptedModel([
                callTools(submitPlan("t1", validCandidate({ packages }))),
                callTools(submitPlan("t2", validCandidate({ packages: fixed }))),
                submitted,
            ]);
            const result = planResultOf((await toolFor(model.provider, { readPoolInventory: census }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
            expect(result.event).toBe("plan_complete");
            return JSON.stringify(toolResultIn(presentAt(model.calls, 1), "t1"));
        }

        it("refuses a bare name that both tracks hold, and names the two prefixed forms", async () => {
            const refused = await refusedIssues("an-both-tracks", ["pydeseq2", "igraph"], ["pydeseq2", "python:igraph"]);
            expect(refused).toContain('\\"python:igraph\\" or \\"r:igraph\\"');
        });

        it("refuses a name that the pool does not hold", async () => {
            const refused = await refusedIssues("an-not-in-pool", ["sklearn"], ["scikit-learn"]);
            expect(refused).toContain("The pool holds no package");
            expect(refused).toContain("sklearn");
        });

        it("accepts a plan whose packages each resolve to one package", async () => {
            await seedAnalysis(pool, "an-resolved", { dpStatus: null });
            const model = scriptedModel([callTools(submitPlan("t1", validCandidate({ packages: ["pydeseq2", "r:igraph", "DESeq2"] }))), submitted]);
            const result = planResultOf(
                (await toolFor(model.provider, { readPoolInventory: census }).execute(INPUT, toolContext("an-resolved")))._unsafeUnwrap(),
            );
            expect(result.event).toBe("plan_complete");
        });
    });

    it("shows no card of a completed plan: the chat shows it with show_plan", async () => {
        const analysisId = "an-card";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const emitted: unknown[] = [];
        const model = scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]);

        expect(planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId, { emitted })))._unsafeUnwrap())).toMatchObject({
            event: "plan_complete",
        });
        expect(emitted.filter((event) => parseUnknownRecord(event)?.type === "data-plan")).toHaveLength(0);
    });

    it("stores the request of the call with the plan, and the planner does not write it", async () => {
        const analysisId = "an-request";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const model = scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]);

        const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

        const stored = z.object({ request: z.string() }).parse((await loadPlan(pool, planIdOf(result), { analysisId }))._unsafeUnwrap());
        expect(stored.request).toBe(INPUT.request);
        const plannerFields = Object.keys(z.object({ properties: z.record(z.string(), z.json()) }).parse(z.toJSONSchema(PlannerPlanSchema)).properties);
        expect(plannerFields).not.toContain("request");
        expect(plannerFields).not.toContain("claims");
    });

    it("persists one plan when the persist of the same call runs again, and a new call persists a new plan", async () => {
        const analysisId = "an-rerun";
        await seedAnalysis(pool, analysisId, { dpStatus: null });
        const runOnce = async (invocationId: string): Promise<GeneratePlanOutput> => {
            const model = scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]);
            return planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId, { invocationId })))._unsafeUnwrap());
        };
        const planCount = async (): Promise<number> =>
            (await pool.query({ text: "SELECT plan_id FROM cortex_plans WHERE analysis_id = $1", values: [analysisId] })).rowCount ?? 0;

        const first = await runOnce("call-plan-1");
        const rerun = await runOnce("call-plan-1");

        expect(planIdOf(rerun)).toBe(planIdOf(first));
        expect(await planCount()).toBe(1);

        const other = await runOnce("call-plan-2");
        expect(planIdOf(other)).not.toBe(planIdOf(first));
        expect(await planCount()).toBe(2);
    });

    // ── Data context: the profile reaches the planner, the caller never types it ──

    describe("data context", () => {
        it("takes no dataset field from the caller at all", () => {
            const schema = z
                .object({ properties: z.record(z.string(), z.json()), required: z.array(z.string()).optional() })
                .parse(toolFor(scriptedModel([]).provider).jsonSchema);

            expect(Object.keys(schema.properties)).not.toContain("dataContext");
            expect(Object.keys(schema.properties).sort()).toEqual(["brief", "request", "role"]);
            expect(schema.required).toEqual(["role", "brief"]);
        });

        it("seeds the planner with the persisted profile's facts, none of which the caller supplied", async () => {
            const analysisId = "an-profiled";
            await seedAnalysis(pool, analysisId, {
                dpStatus: "completed",
                result: RICH_PROFILE,
                seed: SEED_FILE_IDS,
            });
            const model = blockImmediately();

            await awaitOk(toolFor(model.provider).execute(INPUT, toolContext(analysisId)));

            const seed = plannerSeed(model);
            const context = dataContextBlock(seed);

            // The caller passed a research question and nothing else — every dataset
            // fact below reached the planner from the ledger.
            expect(seed).toContain("## Data Context");
            expect(context).toContain("transcriptomics / bulk-rna-seq");
            expect(context).toContain("Homo sapiens (taxon 9606)");
            expect(context).toContain("6 AD_lesional vs 6 Control, unpaired, single batch");
            expect(context).toContain("Sample S7 has a library size 4x below the median");
            expect(context).toContain("data/inputs/f1/counts.csv");
            expect(context).toContain("20000 x 12");
            expect(context).not.toContain("PROVISIONAL");
            expect(seed).toContain("## Research Question");
        });

        /** Run the planner over one recommend call and the given submit calls, with a knowledge client. */
        async function plannedWithAnswer(analysisId: string, candidates: readonly unknown[], logger?: CapturingLogger): Promise<GeneratePlanOutput> {
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            const script: ScriptStep[] = [
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                ...candidates.map((plan, i) => callTools(submitPlan(`s${i + 1}`, plan))),
                submitted,
            ];
            const model = scriptedModel(script);
            return planResultOf((await toolFor(model.provider, { knowledge: client, logger }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
        }

        it("refuses a plan after a recommend answer until a knowledge_check reviews the draft", async () => {
            await seedAnalysis(pool, "an-unchecked", { dpStatus: null });
            const { client, calls } = fakeKnowledgeClient();
            const plan = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(submitPlan("s1", plan)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s2", plan)),
                submitted,
            ]);

            const result = planResultOf((await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext("an-unchecked")))._unsafeUnwrap());

            expect(result.event).toBe("plan_complete");
            expect(calls.check).toHaveLength(1);
            expect(JSON.stringify(model.calls[2]?.prompt)).toContain("No knowledge_check reviewed this draft");
        });

        it("completes a plan with no grounding when the service does not answer the recommend call", async () => {
            await seedAnalysis(pool, "an-recommend-down", { dpStatus: null });
            const { client, calls } = fakeKnowledgeClient({ recommend: { match: "unavailable", reason: "connect ECONNREFUSED" } });
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(submitPlan("s1", validCandidate())),
                submitted,
            ]);

            const result = planResultOf(
                (await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext("an-recommend-down")))._unsafeUnwrap(),
            );

            // No answer set the gate, thus the plan needs no check and the planner works as with no client.
            expect(result.event).toBe("plan_complete");
            expect(calls.check).toHaveLength(0);
        });

        it("completes a plan when the service answers the recommend call and then does not answer the check", async () => {
            await seedAnalysis(pool, "an-check-down", { dpStatus: null });
            const { client, calls } = fakeKnowledgeClient({ check: { match: "unavailable", reason: "Request timed out after 30000ms" } });
            const plan = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s1", plan)),
                submitted,
            ]);

            const result = planResultOf((await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext("an-check-down")))._unsafeUnwrap());

            // The call is the review that the gate asks for. A service that fails after its first answer must not hold the plan.
            expect(result.event).toBe("plan_complete");
            expect(calls.check).toHaveLength(1);
        });

        async function storedStepsOf(analysisId: string, result: GeneratePlanOutput) {
            expect(result.event).toBe("plan_complete");
            return storedPlan((await loadPlan(pool, planIdOf(result), { analysisId }))._unsafeUnwrap()).steps;
        }

        /** The steps of the accepted plan, as the planner gives them to its caller. */
        function acceptedStepsOf(result: GeneratePlanOutput) {
            expect(result.event).toBe("plan_complete");
            return PlanOutlineSchema.parse(result.plan).steps;
        }

        it("keeps the departures of a step, and gives a departure the claim id of the step for a rule id", async () => {
            const reason = "the plan reports the fold changes with ashr";
            const plan = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "grounded",
                    snapshot: SNAPSHOT.digest,
                    claims: ["R-0001@e7d0"],
                    settings: [{ step: "differential_expression", name: "lfc_shrink", value: "apeglm" }],
                    departures: [{ rule: "R-0001", setting: "lfc_shrink", value: "ashr", reason }],
                    reason: "DESeq2 Wald test per R-0001@e7d0",
                },
            });

            const steps = await storedStepsOf("an-departure-rule", await plannedWithAnswer("an-departure-rule", [plan]));

            expect(steps[0]?.grounding?.departures).toEqual([{ rule: "R-0001@e7d0", setting: "lfc_shrink", value: "ashr", reason }]);
        });

        it("refuses a departure from a rule that the step does not cite, then takes the corrected plan", async () => {
            const grounding = {
                status: "grounded",
                snapshot: SNAPSHOT.digest,
                claims: ["R-0001@e7d0"],
                settings: [{ step: "differential_expression", name: "lfc_shrink", value: "apeglm" }],
                reason: "DESeq2 Wald test per R-0001@e7d0",
            };
            const departure = { setting: "lfc_shrink", value: "ashr", reason: "the plan reports the fold changes with ashr" };
            const refused = validCandidate({ id: "T1S2", grounding: { ...grounding, departures: [{ ...departure, rule: "R-0010@2b3c" }] } });
            const corrected = validCandidate({ id: "T1S2", grounding: { ...grounding, departures: [{ ...departure, rule: "R-0001@e7d0" }] } });

            const analysisId = "an-departure-refused";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s1", refused)),
                callTools(submitPlan("s2", corrected)),
                submitted,
            ]);

            const result = planResultOf((await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            expect(JSON.stringify(toolResultIn(presentAt(model.calls, 3), "s1"))).toContain(
                'Step \\"T1S2\\" departs from R-0010@2b3c, which is not a claim of its grounding',
            );
            const steps = await storedStepsOf(analysisId, result);
            expect(steps[0]?.grounding?.departures?.[0]?.rule).toBe("R-0001@e7d0");
        });

        it("restores the template of a skeleton step that the model dropped", async () => {
            // The model copies the T1S2 skeleton step with its claims and snapshot,
            // and it leaves the template out; the host puts it back.
            const grounded = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });

            const steps = await storedStepsOf("an-restored-template", await plannedWithAnswer("an-restored-template", [grounded]));

            expect(steps[0]?.grounding?.template).toBe("tpl-deseq2-two-group@1.0.0");
        });

        it("makes a skeleton step with a template a template step, and keeps a step that the model made open with no template", async () => {
            const grounding = { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" };

            const stamped = await storedStepsOf("an-kind-stamped", await plannedWithAnswer("an-kind-stamped", [validCandidate({ id: "T1S2", grounding })]));
            const open = await storedStepsOf(
                "an-kind-open",
                await plannedWithAnswer("an-kind-open", [validCandidate({ id: "T1S2", kind: "open", grounding })]),
            );

            expect(stamped[0]?.kind).toBe("template");
            expect(stamped[0]?.grounding?.template).toBe("tpl-deseq2-two-group@1.0.0");
            expect(open[0]?.kind).toBe("open");
            expect(open[0]?.grounding?.template).toBeUndefined();
        });

        it("writes the settings of the skeleton step on a step that gives none, and a departure names one of them", async () => {
            const departure = { rule: "R-0001@e7d0", setting: "alpha", value: 0.1, reason: "the plan reports at a false discovery rate of 10 percent" };
            const grounded = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "grounded",
                    snapshot: SNAPSHOT.digest,
                    claims: ["R-0001@e7d0"],
                    departures: [departure],
                    reason: "DESeq2 Wald test per R-0001@e7d0",
                },
            });

            const result = await plannedWithAnswer("an-filled-settings", [grounded]);
            const steps = await storedStepsOf("an-filled-settings", result);

            expect(steps[0]?.grounding?.settings).toEqual([
                { step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8", rule: "R-0001@e7d0" },
            ]);
            expect(steps[0]?.grounding?.departures).toEqual([departure]);
        });

        it("gives the model the outline of the accepted plan with no settings, stamps the template step, and the stored plan keeps the settings", async () => {
            const departure = { rule: "R-0001@e7d0", setting: "alpha", value: 0.1, reason: "the plan reports at a false discovery rate of 10 percent" };
            const grounding = {
                status: "grounded",
                snapshot: SNAPSHOT.digest,
                claims: ["R-0001@e7d0"],
                departures: [departure],
                reason: "DESeq2 Wald test per R-0001@e7d0",
            };

            const result = await plannedWithAnswer("an-settings-off-view", [validCandidate({ id: "T1S2", grounding })]);

            const step = presentFirst(acceptedStepsOf(result));
            const seen = step.grounding;
            expect(step.kind).toBe("template");
            expect(seen).not.toHaveProperty("settings");
            expect(seen?.departures).toEqual([departure]);
            expect(seen?.claims).toEqual(["R-0001@e7d0"]);
            expect(seen?.template).toBe("tpl-deseq2-two-group@1.0.0");
            expect((await storedStepsOf("an-settings-off-view", result))[0]?.grounding?.settings).toHaveLength(1);
        });

        it("keeps the settings that the model wrote on a skeleton step", async () => {
            const settings = [{ step: "differential_expression", name: "lfc_shrink", value: "apeglm" }];
            const grounded = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], settings, reason: "DESeq2 Wald test per R-0001@e7d0" },
            });

            const steps = await storedStepsOf("an-kept-settings", await plannedWithAnswer("an-kept-settings", [grounded]));

            expect(steps[0]?.grounding?.settings).toEqual(settings);
        });

        it("refuses a step under another id that renders the template of a skeleton step and gives no settings", async () => {
            const grounding = {
                status: "grounded",
                snapshot: SNAPSHOT.digest,
                claims: ["R-0001@e7d0"],
                template: "tpl-deseq2-two-group@1.0.0",
                reason: "DESeq2 Wald test per R-0001@e7d0",
            };
            const renamed = validCandidate({ id: "T9S9", grounding });
            const corrected = validCandidate({ id: "T1S2", grounding });
            await seedAnalysis(pool, "an-renamed-step", { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s1", renamed)),
                callTools(submitPlan("s2", corrected)),
            ]);

            const result = planResultOf((await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext("an-renamed-step")))._unsafeUnwrap());

            expect(JSON.stringify(toolResultIn(presentAt(model.calls, 3), "s1"))).toContain("Give the step the id T1S2, or write its grounding.settings.");
            expect(presentFirst(await storedStepsOf("an-renamed-step", result)).grounding?.settings).toHaveLength(1);
        });

        it("refuses malformed settings on a skeleton step, and does not write over them", async () => {
            const grounding = { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" };
            const malformed = validCandidate({ id: "T1S2", grounding: { ...grounding, settings: { alpha: 0.1 } } });
            const corrected = validCandidate({ id: "T1S2", grounding });
            await seedAnalysis(pool, "an-malformed-settings", { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s1", malformed)),
                callTools(submitPlan("s2", corrected)),
            ]);

            const result = planResultOf(
                (await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext("an-malformed-settings")))._unsafeUnwrap(),
            );

            expect(JSON.stringify(toolResultIn(presentAt(model.calls, 3), "s1"))).toContain("grounding.settings");
            expect(result.event).toBe("plan_complete");
        });

        it("writes no settings on a step that departs from the method of the skeleton step", async () => {
            const departed = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "ungrounded",
                    snapshot: SNAPSHOT.digest,
                    claims: [],
                    reason: "The design has one sample per group, thus no test of the answer fits.",
                },
            });

            const steps = await storedStepsOf("an-no-settings", await plannedWithAnswer("an-no-settings", [departed]));

            expect(steps[0]?.grounding?.settings).toBeUndefined();
        });

        it("keeps the view of each claim that a step cites with the stored plan, and gives its title in plan_complete", async () => {
            // Two steps cite the claim of the test, and one step departs from the answer with no
            // claim. The plan keeps one view of the cited claim, and no view of a claim that no step cites.
            const base = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const first = presentAt(base.steps, 0);
            const plan = {
                ...base,
                steps: [
                    first,
                    { ...first, id: "T2S1", track: "T2", name: "edgeR robustness check" },
                    {
                        ...first,
                        id: "T2S2",
                        track: "T2",
                        name: "Sample sheet audit",
                        grounding: { status: "ungrounded", snapshot: "none", claims: [], reason: "no rule covers the audit of the sample sheet" },
                    },
                ],
            };
            const analysisId = "an-claim-views";

            const result = await plannedWithAnswer(analysisId, [plan]);

            expect(result.claims).toEqual([{ id: "R-0001@e7d0", title: "The title of R-0001", strength: "consensus" }]);
            const stored = z.object({ claims: z.array(ClaimViewSchema) }).parse((await loadPlan(pool, planIdOf(result), { analysisId }))._unsafeUnwrap());
            expect(stored.claims).toEqual([
                {
                    id: "R-0001@e7d0",
                    snapshot: SNAPSHOT.digest,
                    rule: "R-0001",
                    title: "The title of R-0001",
                    statement: "With 2 to 11 replicates use DESeq2 Wald or edgeR QL.",
                    strength: "consensus",
                    severity: "info",
                    evidence: [{ doi: "10.1261/rna.053959.115", title: "How many biological replicates", year: 2016, direction: "supports" }],
                    license: "CC-BY-4.0",
                },
            ]);
        });

        it("keeps the claim views on the card of the stored plan, and gives the model only their titles", async () => {
            const plan = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const analysisId = "an-card-claims";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            const model = scriptedModel([
                callTools(toolCall("t1", "knowledge_recommend", SITUATION)),
                callTools(toolCall("k1", "knowledge_check", CHECKED_DRAFT)),
                callTools(submitPlan("s1", plan)),
                submitted,
            ]);
            const raw = (await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap();

            // The model gets the titles in `claims`, and no `claimViews` key.
            expect(parseUnknownRecord(raw)).not.toHaveProperty("claimViews");
            const result = planResultOf(raw);
            const record = (await loadPlanRecord(pool, planIdOf(result), { analysisId }))._unsafeUnwrap();
            if (record === null) throw new Error("the stored plan is absent");
            // A strict parse refuses each key that the part schema does not name.
            const claims = z.array(PlanClaimViewSchema.strict()).parse(planPartOf(record)?.claims);
            // The card keeps the keys of the part schema: no rule, severity, license, or direction.
            expect(claims).toEqual([
                {
                    id: "R-0001@e7d0",
                    snapshot: SNAPSHOT.digest,
                    title: "The title of R-0001",
                    statement: "With 2 to 11 replicates use DESeq2 Wald or edgeR QL.",
                    strength: "consensus",
                    evidence: [{ doi: "10.1261/rna.053959.115", title: "How many biological replicates", year: 2016 }],
                },
            ]);
        });

        it("keeps no claim view and gives no claims when no step cites a claim", async () => {
            const plan = validCandidate({
                id: "T9S1",
                grounding: { status: "ungrounded", snapshot: SNAPSHOT.digest, claims: [], reason: "the question needs a method that no rule covers" },
            });
            const analysisId = "an-claim-views-none";

            const result = await plannedWithAnswer(analysisId, [plan]);

            expect(result.event).toBe("plan_complete");
            expect(result.claims).toBeUndefined();
            const stored = z
                .object({ claims: z.array(ClaimViewSchema).optional() })
                .parse((await loadPlan(pool, planIdOf(result), { analysisId }))._unsafeUnwrap());
            expect(stored.claims).toBeUndefined();
        });

        it("stamps the snapshot digest of a skeleton step that the model miscopied", async () => {
            // The model copies the T1S2 skeleton step with its claims, and it drops
            // characters of the digest on the way; the host stamps the digest of the
            // answer, and the template restore then finds the step.
            const miscopied = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest.slice(0, 40), claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });

            const steps = await storedStepsOf("an-stamped-digest", await plannedWithAnswer("an-stamped-digest", [miscopied]));

            expect(steps[0]?.grounding?.snapshot).toBe(SNAPSHOT.digest);
            expect(steps[0]?.grounding?.template).toBe("tpl-deseq2-two-group@1.0.0");
        });

        it("stamps the digest of a step outside the skeleton when one of its claims is a claim of the answer, and leaves one with no such claim", async () => {
            // The model adds a robustness step under its own id, cites a claim of the
            // answer, and miscopies the digest; the claim vouches for the step, thus
            // the host stamps the digest. A second added step cites nothing of the
            // answer, and the host leaves its digest as the model wrote it.
            const base = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const first = presentAt(base.steps, 0);
            const typed = `${SNAPSHOT.digest.slice(0, 60)}0000`;
            const plan = {
                ...base,
                steps: [
                    first,
                    {
                        ...first,
                        id: "T2S1",
                        track: "T2",
                        name: "edgeR quasi-likelihood robustness check",
                        grounding: {
                            status: "grounded",
                            snapshot: typed,
                            claims: ["R-0001@e7d0"],
                            reason: "the second method of R-0001@e7d0 for a robustness check",
                        },
                    },
                    {
                        ...first,
                        id: "T2S2",
                        track: "T2",
                        name: "Sample sheet audit",
                        grounding: { status: "ungrounded", snapshot: typed, claims: [], reason: "no rule covers the audit of the sample sheet" },
                    },
                ],
            };

            const steps = await storedStepsOf("an-stamped-outside", await plannedWithAnswer("an-stamped-outside", [plan]));

            const digestOf = (id: string) => steps.find((step) => step.id === id)?.grounding?.snapshot;
            expect(digestOf("T1S2")).toBe(SNAPSHOT.digest);
            expect(digestOf("T2S1")).toBe(SNAPSHOT.digest);
            expect(digestOf("T2S2")).toBe(typed);
        });

        it("stamps the digest of a step that departs from the answer, and restores no template", async () => {
            // The model keeps the T1S2 step of the skeleton, and it plans another
            // method with the reason. The host stamps the digest, because the step
            // consulted the answer, and it restores no template, because the
            // template realizes the method the step left.
            const departed = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "ungrounded",
                    snapshot: SNAPSHOT.digest.slice(0, 40),
                    claims: [],
                    reason: "limma-voom: the design carries a continuous covariate that the vetted template does not model",
                },
            });

            const steps = await storedStepsOf("an-departed-step", await plannedWithAnswer("an-departed-step", [departed]));

            expect(steps[0]?.grounding?.status).toBe("ungrounded");
            expect(steps[0]?.grounding?.snapshot).toBe(SNAPSHOT.digest);
            expect(steps[0]?.grounding?.template).toBeUndefined();
        });

        it("repairs a claim id whose hash the model miscopied", async () => {
            // The answer returned R-0001@e7d0; the model wrote the rule with a wrong
            // hash. One snapshot holds one version of a rule, thus the host repairs it.
            const miscopied = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "grounded",
                    snapshot: SNAPSHOT.digest,
                    claims: ["R-0001@e7d1", "R-0166@4d5e"],
                    reason: "DESeq2 Wald test per R-0001@e7d0",
                },
            });

            const steps = await storedStepsOf("an-repaired-claim", await plannedWithAnswer("an-repaired-claim", [miscopied]));

            expect(steps[0]?.grounding?.claims).toEqual(["R-0001@e7d0", "R-0166@4d5e"]);
        });

        it("rejects a claim the answer did not return, and accepts the corrected plan", async () => {
            const unknown = validCandidate({
                id: "T1S2",
                grounding: {
                    status: "grounded",
                    snapshot: SNAPSHOT.digest,
                    claims: ["R-0001@e7d0", "R-0999@abcd"],
                    reason: "DESeq2 Wald test per R-0001@e7d0",
                },
            });
            const corrected = validCandidate({
                id: "T1S2",
                grounding: { status: "grounded", snapshot: SNAPSHOT.digest, claims: ["R-0001@e7d0"], reason: "DESeq2 Wald test per R-0001@e7d0" },
            });
            const logger = createCapturingLogger();

            const result = await plannedWithAnswer("an-unknown-claim", [unknown, corrected], logger);

            const steps = await storedStepsOf("an-unknown-claim", result);
            const rejections = logger.records.filter((r) => r.level === "warn" && r.msg.includes("submit rejected"));
            expect(rejections).toHaveLength(1);
            expect(presentAt(rejections, 0).fields).toMatchObject({ paths: ["plan.steps.0.grounding.claims.1"] });
            const finished = presentAt(
                logger.records.filter((r) => r.msg.endsWith("plan generation finished")),
                0,
            );
            expect(JSON.stringify(finished.fields.rejections)).toContain("R-0999@abcd");
            expect(steps[0]?.grounding?.claims).toEqual(["R-0001@e7d0"]);
        });

        it("leaves a step with a different snapshot as it is", async () => {
            const ungrounded = validCandidate({
                id: "T1S2",
                grounding: { status: "ungrounded", snapshot: "none", claims: [], reason: "planned from own knowledge" },
            });

            const steps = await storedStepsOf("an-other-snapshot", await plannedWithAnswer("an-other-snapshot", [ungrounded]));

            expect(steps[0]?.grounding?.snapshot).toBe("none");
            expect(steps[0]?.grounding?.template).toBeUndefined();
        });

        it("accepts a plan that the model sent as a JSON-encoded string", async () => {
            const analysisId = "an-string-plan";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            // A small model on a large nested schema encodes the object as a string.
            // The permissive arg schema accepts the string, thus the loop repair never
            // runs, and the planner decodes it before its own validation.
            const model = scriptedModel([callTools(submitPlan("t1", JSON.stringify(validCandidate()))), submitted]);

            const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            expect(result.event).toBe("plan_complete");
            expect(result.planId).toMatch(PLAN_ID_RE);
        });

        it("plans without a profile: no data-context section, and the plan still lands", async () => {
            const analysisId = "an-unprofiled";
            // A real analysis with a NULL profile status — the honest "never profiled"
            // state `loadDataProfileStatus` collapses to null.
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const model = scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]);

            const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            // Planning proceeds to a persisted plan — a missing profile costs grounding,
            // never the plan.
            expect(result.event).toBe("plan_complete");
            expect(result.planId).toMatch(PLAN_ID_RE);

            const seed = plannerSeed(model);
            expect(seed).not.toContain("## Data Context");
            expect(seed).toContain("## Research Question");

            const persisted = await pool.query({
                text: "SELECT plan_id FROM cortex_plans WHERE analysis_id = $1",
                values: [analysisId],
            });
            expect(persisted.rows).toHaveLength(1);
        });

        /** A read-only workspace whose port gives `view` to each session. */
        function workspaceOver(view: ProjectView | undefined): GeneratePlanDeps["workspace"] {
            const viewOf = (): ReturnType<ReadAccess["view"]> =>
                view === undefined ? errAsync({ kind: "port_failed", cause: new Error("the port is down") }) : okAsync(view);
            return {
                workspaceFs: { ...makeFakeWorkspaceFs(), readAccess: { ...refusingReadAccess, view: viewOf } },
                pool,
                resolveWorkspaceRoot: () => Promise.resolve("/workspace"),
            };
        }

        it("plans with the source profile of a new analysis that has no analysis profile", async () => {
            const analysisId = "an-new-in-project";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            await completeProfileOfSource(pool, "plan-src1", sourceProfileResult("plan-src1", 12));
            const model = blockImmediately();

            const view = viewOfSources([{ indexRootId: "plan-src1", name: "Reads" }]);
            await awaitOk(toolFor(model.provider, { workspace: workspaceOver(view) }).execute(INPUT, toolContext(analysisId)));

            const context = dataContextBlock(plannerSeed(model));
            expect(context).toContain('Index root /project/plan-src1 "Reads"');
            expect(context).toContain("subtype-of-plan-src1");
            expect(context).toContain("Census: 12 files in 1 groups");
            expect(context).toContain("/project/plan-src1/raw/s1.fastq");
        });

        it("plans without dataset facts when the view of the session cannot be resolved, and records why", async () => {
            const analysisId = "an-view-down";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            const model = blockImmediately();
            const logger = createCapturingLogger();

            await awaitOk(toolFor(model.provider, { workspace: workspaceOver(undefined), logger }).execute(INPUT, toolContext(analysisId)));

            expect(plannerSeed(model)).not.toContain("## Data Context");
            expect(logger.records.some((record) => record.msg.includes("the view of the session could not be resolved"))).toBe(true);
        });

        it("does not re-derive a changed input set as stale — a completed row is served as ready", async () => {
            const analysisId = "an-stale";
            // The seed names a file the stored profile never covered. Re-profiling is
            // invoked by the embedder that owns the input mutation, so a row still
            // reading `completed` is a row nothing has superseded.
            await seedAnalysis(pool, analysisId, {
                dpStatus: "completed",
                result: RICH_PROFILE,
                seed: ["file-aaa", "file-bbb", "file-ccc"],
            });
            const model = blockImmediately();

            await awaitOk(toolFor(model.provider).execute(INPUT, toolContext(analysisId)));

            const context = dataContextBlock(plannerSeed(model));
            expect(context).not.toContain("PROVISIONAL");
            expect(context).toContain("Homo sapiens (taxon 9606)");
        });

        it("marks a re-profile in flight PROVISIONAL, serving the previous profile", async () => {
            const analysisId = "an-reprofiling";
            // `tryRerunDataProfile` preserves `data_profile_result`, so a running row
            // can still carry the previous profile.
            await seedAnalysis(pool, analysisId, {
                dpStatus: "running",
                result: RICH_PROFILE,
                seed: SEED_FILE_IDS,
            });
            const model = blockImmediately();

            await awaitOk(toolFor(model.provider).execute(INPUT, toolContext(analysisId)));

            const context = dataContextBlock(plannerSeed(model));
            expect(context).toContain("PROVISIONAL");
            expect(context).toContain("re-profile is in progress");
            expect(context).toContain("Homo sapiens (taxon 9606)");
        });

        it("says so in the seed when profiling is still running and has produced nothing yet", async () => {
            const analysisId = "an-pending";
            await seedAnalysis(pool, analysisId, { dpStatus: "running", result: null, seed: ["file-aaa"] });
            const model = blockImmediately();

            await awaitOk(toolFor(model.provider).execute(INPUT, toolContext(analysisId)));

            const context = dataContextBlock(plannerSeed(model));
            expect(context).toContain("still being profiled");
            expect(context).toContain("do not invent dataset specifics");
            expect(context).not.toContain("Homo sapiens");
        });

        it("says so in the seed when profiling failed and no earlier profile exists", async () => {
            const analysisId = "an-failed";
            await seedAnalysis(pool, analysisId, { dpStatus: "failed", result: null, seed: ["file-aaa"] });
            await pool.query({
                text: "UPDATE cortex_analysis_state SET data_profile_error = $1 WHERE analysis_id = $2",
                values: ["profiler ran out of memory", analysisId],
            });
            const model = blockImmediately();

            await awaitOk(toolFor(model.provider).execute(INPUT, toolContext(analysisId)));

            const context = dataContextBlock(plannerSeed(model));
            expect(context).toContain("Data profiling failed");
            expect(context).toContain("profiler ran out of memory");
            expect(context).toContain("do not invent dataset specifics");
        });

        it("keeps user-supplied facts in their own section, apart from the server-derived orientation", async () => {
            const analysisId = "an-notes";
            await seedAnalysis(pool, analysisId, {
                dpStatus: "completed",
                result: RICH_PROFILE,
                seed: SEED_FILE_IDS,
            });
            const model = blockImmediately();
            const note = "Samples 3 and 7 were re-sequenced; treat batch B as the reference.";

            await awaitOk(toolFor(model.provider).execute({ ...INPUT, brief: note }, toolContext(analysisId)));

            const seed = plannerSeed(model);
            expect(seed).toContain("## Brief");
            expect(seed).toContain(note);

            // The two are distinct sections: the note never leaks into the block the
            // server derived from the profile, and the profile's facts never appear
            // under the user's heading.
            expect(dataContextBlock(seed)).not.toContain(note);
            expect(seed.indexOf("## Data Context")).toBeLessThan(seed.indexOf("## Brief"));

            const notes = seed.slice(seed.indexOf("## Brief"));
            expect(notes).not.toContain("Homo sapiens");
        });
    });

    // ── The call guard of the search tools ───────────────────────────

    describe("the call guard", () => {
        const refs = (id: string, query: string) => toolCall(id, "list_available_refs", { query });

        /** The guard refusals that the planner logged. */
        const guardRefusals = (logger: CapturingLogger): CapturedLog[] => logger.records.filter((r) => r.msg.endsWith("planner call refused by the guard"));

        it("refuses the third call with an identical input, runs no listing for it, and the run continues", async () => {
            const analysisId = "an-guard-identical";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const model = scriptedModel([
                callTools(refs("r1", "hallmark"), refs("r2", "hallmark"), refs("r3", "hallmark")),
                callTools(submitPlan("t1", validCandidate())),
                submitted,
            ]);
            const logger = createCapturingLogger();

            const result = planResultOf((await toolFor(model.provider, { logger }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            expect(result.event).toBe("plan_complete");
            const answer = presentAt(model.calls, 1);
            expect(z.object({ type: z.literal("json") }).safeParse(toolResultIn(answer, "r1")).success).toBe(true);
            expect(z.object({ type: z.literal("json") }).safeParse(toolResultIn(answer, "r2")).success).toBe(true);
            expect(errorTextIn(answer, "r3")).toContain("already called list_available_refs with this exact input 2 times");
            expect(guardRefusals(logger)).toHaveLength(1);
            expect(presentAt(guardRefusals(logger), 0).fields).toMatchObject({ tool: "list_available_refs", kind: "identical", calls: 3 });
        });

        it("refuses the call past the budget of one tool", async () => {
            const analysisId = "an-guard-budget";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const packages = Array.from({ length: 13 }, (_, i) => toolCall(`p${i + 1}`, "list_available_packages", { query: `package-${i + 1}` }));
            const model = scriptedModel([callTools(...packages), callTools(submitPlan("t1", validCandidate())), submitted]);

            const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            expect(result.event).toBe("plan_complete");
            const answer = presentAt(model.calls, 1);
            expect(z.object({ type: z.literal("json") }).safeParse(toolResultIn(answer, "p12")).success).toBe(true);
            expect(errorTextIn(answer, "p13")).toContain("made 12 calls of list_available_packages, which is the budget of one run for one tool");
        });

        it("never refuses a terminal tool, also past the total budget of the run", async () => {
            const analysisId = "an-guard-total";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            const { client } = fakeKnowledgeClient();
            // Forty calls with distinct inputs, each tool inside its own budget, reach the total budget.
            const searches = [
                ...Array.from({ length: 12 }, (_, i) => refs(`r${i + 1}`, `collection-${i + 1}`)),
                ...Array.from({ length: 12 }, (_, i) => toolCall(`p${i + 1}`, "list_available_packages", { query: `package-${i + 1}` })),
                ...Array.from({ length: 12 }, (_, i) => toolCall(`k${i + 1}`, "knowledge_recommend", { ...SITUATION, n_per_group_max: 6 + i })),
                ...Array.from({ length: 4 }, (_, i) =>
                    toolCall(`c${i + 1}`, "knowledge_check", { ...SITUATION, steps: [{ step_type: "differential_expression", method: `method-${i + 1}` }] }),
                ),
            ];
            const model = scriptedModel([callTools(...searches), callTools(refs("r13", "collection-13")), callTools(submitPlan("t1", validCandidate()))]);

            const result = planResultOf((await toolFor(model.provider, { knowledge: client }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            // The accepted plan is the proof that the guard let the terminal tool run.
            expect(errorTextIn(presentAt(model.calls, 2), "r13")).toContain("made 40 calls across its search tools");
            expect(result.event).toBe("plan_complete");
        });

        it("refuses the same calls when the same calls run again, as a replay does", async () => {
            const refusedIn = async (analysisId: string): Promise<string[]> => {
                await seedAnalysis(pool, analysisId, { dpStatus: null });
                const ids = ["r1", "r2", "r3", "r4"];
                const model = scriptedModel([
                    callTools(...ids.map((id) => refs(id, "hallmark"))),
                    callTools(refs("r5", "hallmark"), refs("r6", "msigdb"), toolCall("b1", "report", { reason: "No collection fits the question." })),
                    reported,
                ]);
                const result = planResultOf((await toolFor(model.provider).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
                expect(result.event).toBe("error");
                expect(model.calls).toHaveLength(3);
                const last = presentAt(model.calls, 2);
                return [...ids, "r5", "r6"].filter((id) => ErrorTextSchema.safeParse(toolResultIn(last, id)).success);
            };

            const first = await refusedIn("an-guard-replay-1");
            const replay = await refusedIn("an-guard-replay-2");

            expect(first).toEqual(["r3", "r4", "r5"]);
            expect(replay).toEqual(first);
        });

        it("ends the search after six refusals, and the salvage lets only the terminal tools run", async () => {
            const analysisId = "an-guard-looping";
            await seedAnalysis(pool, analysisId, { dpStatus: null });
            // Two calls run, and the six after them are refused.
            const looping = Array.from({ length: 8 }, (_, i) => refs(`r${i + 1}`, "hallmark"));
            const model = scriptedModel([callTools(...looping), callTools(refs("r9", "another collection")), callTools(submitPlan("t1", validCandidate()))]);
            const logger = createCapturingLogger();

            const result = planResultOf((await toolFor(model.provider, { logger }).execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());

            expect(result.event).toBe("plan_complete");
            expect(guardRefusals(logger)).toHaveLength(6);
            // The run stopped at the refusal limit, far before the step cap.
            expect(model.calls).toHaveLength(3);
            const salvage = presentAt(model.calls, 2);
            expect(errorTextIn(salvage, "r9")).toContain(
                "The tool list_available_refs is not available for this request, thus it did not run. The tools that can run now: submit, report.",
            );
            const finished = presentAt(
                logger.records.filter((r) => r.msg.endsWith("plan generation finished")),
                0,
            );
            expect(finished.fields.loop).toMatchObject({ salvaged: true, firstFinishReason: "max_iterations" });
        });
    });

    // ── Diagnostic records ───────────────────────────────────────────
    //
    // This tool returns `ok(...)` for every ending, so the return value distinguishes
    // nothing about how an invocation went. It also writes no ledger row and owns no
    // durable stream. The record is therefore the only evidence that survives the
    // turn, which is what these assertions protect.

    describe("outcome records", () => {
        function loggedToolFor(model: ScriptedModel): { tool: Tool; logger: CapturingLogger } {
            const logger = createCapturingLogger();
            return { tool: toolFor(model.provider, { logger }), logger };
        }

        /** The one per-invocation outcome record, failing loudly if there is not exactly one. */
        function outcomeRecord(logger: CapturingLogger): CapturedLog {
            const records = logger.records.filter((r) => r.msg.endsWith("plan generation finished"));
            expect(records).toHaveLength(1);
            return presentAt(records, 0);
        }

        it("records a submitted plan once, at info, with the elapsed time and analysis", async () => {
            const analysisId = "an-log-ok";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            const { tool, logger } = loggedToolFor(scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]));

            const result = planResultOf((await tool.execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
            expect(result.event).toBe("plan_complete");

            const record = outcomeRecord(logger);
            expect(record.level).toBe("info");
            expect(record.fields).toMatchObject({ outcome: "plan_submitted", analysisId });
            expect(typeof record.fields.elapsedMs).toBe("number");
        });

        it("records a blocker at warn — a real answer that cost the user their plan", async () => {
            const { tool, logger } = loggedToolFor(blockImmediately());

            await awaitOk(tool.execute(INPUT, toolContext()));

            const record = outcomeRecord(logger);
            expect(record.level).toBe("warn");
            expect(record.fields).toMatchObject({ outcome: "blocker" });
        });

        it("distinguishes the failure shapes rather than collapsing them to one error", async () => {
            // Ends on prose without ever recording an outcome — the salvage turn also
            // declines, so the invocation finishes with nothing submitted.
            const prose = reply([text("thinking out loud")]);
            const { tool, logger } = loggedToolFor(scriptedModel([prose, prose]));

            await awaitOk(tool.execute(INPUT, toolContext()));

            const record = outcomeRecord(logger);
            expect(record.level).toBe("error");
            expect(record.fields).toMatchObject({ outcome: "no_outcome" });

            // A different failure carries a different kind, so the two are separable in a
            // log query — the whole reason the tool records a kind and not just "failed".
            const cancelled = createCapturingLogger();
            const aborted = new AbortController();
            aborted.abort();
            await awaitOk(
                toolFor(scriptedModel([]).provider, { logger: cancelled }).execute(INPUT, {
                    ...toolContext(),
                    signal: aborted.signal,
                }),
            );

            const cancelledRecord = presentAt(
                cancelled.records.filter((r) => r.msg.endsWith("plan generation finished")),
                0,
            );
            expect(cancelledRecord.fields.outcome).toBe("cancelled");
            expect(cancelledRecord.fields.outcome).not.toBe(record.fields.outcome);
        });

        it("records a submit that fails re-validation, which is the rejection that costs an iteration", async () => {
            // A dangling `depends_on` passes the strict arg schema and fails the semantic
            // checks, so `execute` runs and rejects — the path a schema-level bounce at the
            // loop's input boundary would never reach.
            const { tool, logger } = loggedToolFor(
                scriptedModel([
                    callTools(submitPlan("t1", validCandidate({ depends_on: ["T9S9"] }))),
                    callTools(toolCall("t2", "report", { reason: "cannot fix" })),
                    reported,
                ]),
            );

            await awaitOk(tool.execute(INPUT, toolContext()));

            // `warn`, not `debug`: a rejection costs an iteration and is otherwise unreported,
            // so it must survive the default level a host actually runs at.
            const rejection = logger.records.filter((r) => r.level === "warn" && r.msg.includes("submit rejected"));
            expect(rejection).toHaveLength(1);
            expect(presentAt(rejection, 0).fields.issueCount).toBeGreaterThan(0);
            expect(presentAt(rejection, 0).fields.paths).toEqual(["plan"]);

            const rejections = z
                .array(
                    z.object({
                        attempt: z.number(),
                        codes: z.object({ schema: z.number(), semantic: z.number() }),
                        paths: z.array(z.string()),
                        messages: z.array(z.string()),
                    }),
                )
                .parse(outcomeRecord(logger).fields.rejections);
            expect(rejections).toHaveLength(1);
            expect(presentAt(rejections, 0)).toMatchObject({ attempt: 1, codes: { schema: 0, semantic: 1 }, paths: ["plan"] });
            expect(presentAt(rejections, 0).messages).toBeArrayOfSize(1);
        });

        it("records no rejection when the first submit is accepted", async () => {
            const accepted = loggedToolFor(scriptedModel([callTools(submitPlan("t1", validCandidate())), submitted]));

            await awaitOk(accepted.tool.execute(INPUT, toolContext("an-log-accept")));

            expect(accepted.logger.records.filter((r) => r.msg.includes("rejected"))).toHaveLength(0);
        });

        it("opens with a seed census, so a run that never returns can be weighed against what it was handed", async () => {
            const analysisId = "an-log-seed";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            const { tool, logger } = loggedToolFor(blockImmediately());

            await awaitOk(tool.execute({ ...INPUT, brief: "Use limma-voom." }, toolContext(analysisId)));

            const started = logger.records.filter((r) => r.msg.endsWith("plan generation started"));
            expect(started).toHaveLength(1);
            expect(presentAt(started, 0).level).toBe("info");
            expect(presentAt(started, 0).fields).toMatchObject({ grounding: "ready", analysisId });

            // Sizes, never content: the seed carries the research question and the dataset's
            // facts, which belong in the model's context and not in a log file.
            const seedChars = z.record(z.string(), z.number()).parse(presentAt(started, 0).fields.seedChars);
            expect(seedChars.total).toBeGreaterThan(0);
            expect(seedChars.dataContext).toBeGreaterThan(0);
            expect(seedChars.brief).toBe("Use limma-voom.".length);
            const census = JSON.stringify(presentAt(started, 0).fields);
            expect(census).not.toContain(INPUT.request);
            expect(census).not.toContain("limma-voom");
        });

        it("carries the loop account on a run that ended with no terminal outcome", async () => {
            // The reported failure: three identical `no_outcome` returns taught nobody
            // anything, because the word covers a budget spent on rejected submits, a planner
            // answering in prose, and a reply cut off mid-tool-call alike.
            const prose = reply([text("Let me think about this out loud.")]);
            const { tool, logger } = loggedToolFor(scriptedModel([prose, prose]));

            await awaitOk(tool.execute(INPUT, toolContext()));

            const record = outcomeRecord(logger);
            expect(record.fields.outcome).toBe("no_outcome");
            expect(record.fields.loop).toMatchObject({ finishReason: "stop", salvaged: true, firstFinishReason: "stop", toolCalls: [] });
            // The planner's last words — the single artifact that explains a run which stopped
            // talking instead of calling a terminal tool, and which nothing else preserves.
            const authored = parseUnknownRecord(record.fields.modelAuthored);
            if (authored === undefined) throw new Error("the outcome carries no model-authored record");
            if (!("plannerFinalProse" in authored)) throw new Error("the model-authored record carries no planner prose");
            expect(authored.plannerFinalProse).toContain("think about this out loud");
        });

        it("nests model prose under one key and omits it where something else explains the outcome", async () => {
            const analysisId = "an-log-prose";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            // A real planner narrates alongside its tool call, and that narration quotes the
            // dataset it was handed. On a submitted plan nothing needs it: the terminal tool
            // already recorded what was decided, so the prose would be model output describing
            // the user's data sitting in a record that has no use for it.
            const { tool, logger } = loggedToolFor(
                scriptedModel([
                    {
                        content: [{ type: "text", text: "These are atopic dermatitis skin biopsies; S7 is a QC outlier." }, submitPlan("t1", validCandidate())],
                        finishReason: "tool-calls",
                    },
                    submitted,
                ]),
            );

            const result = planResultOf((await tool.execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
            expect(result.event).toBe("plan_complete");

            const record = outcomeRecord(logger);
            expect(record.fields).not.toHaveProperty("modelAuthored");
            expect(JSON.stringify(record.fields)).not.toContain("atopic dermatitis");
            // The structural account still lands in full — the omission is scoped to prose.
            expect(record.fields.loop).toMatchObject({ finishReason: "stop", toolCalls: ["submit"] });
        });

        it("shows a budget spent on rejected submits as exactly that, not as a silent no-outcome", async () => {
            const analysisId = "an-log-thrash";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            // Every request submits a plan whose `depends_on` names a step that does not exist:
            // schema-valid, semantically impossible, rejected forever. This is the shape that
            // burns the whole step cap and its salvage with no accepted plan.
            const thrash = Array.from({ length: 303 }, (_, i) => callTools(submitPlan(`t${i}`, validCandidate({ depends_on: ["T9S9"] }))));
            const { tool, logger } = loggedToolFor(scriptedModel(thrash));

            const result = planResultOf((await tool.execute(INPUT, toolContext(analysisId)))._unsafeUnwrap());
            expect(result.event).toBe("error");

            const record = outcomeRecord(logger);
            expect(record.fields.outcome).toBe("no_outcome");
            expect(record.fields.submitAttempts).toBeGreaterThan(1);
            expect(record.fields.rejectedAttempts).toBeGreaterThan(1);
            expect(record.fields.loop).toMatchObject({ finishReason: "max_iterations", cappedOut: true, salvaged: true, firstFinishReason: "max_iterations" });
            expect(z.object({ toolCalls: z.array(z.string()) }).parse(record.fields.loop).toolCalls).toContain("submit");

            // Identical `paths` across attempts is the planner stuck on one fault — the
            // difference between "give it more budget" and "the plan can never be made valid".
            const rejections = z.array(z.object({ attempt: z.number(), paths: z.array(z.string()) })).parse(record.fields.rejections);
            expect(rejections.length).toBeGreaterThan(1);
            expect(presentAt(rejections, 0).attempt).toBe(1);
            expect(presentAt(rejections, 0).paths).toEqual(presentAt(rejections, 1).paths);

            // The kept rejections are capped, the COUNT is not. A record pairing 16 attempts
            // with 6 rejections reads as ten accepted plans — the opposite of what happened —
            // so the truncation is stated and the count stays whole.
            expect(record.fields.rejectedAttempts).toBe(record.fields.submitAttempts);
            expect(rejections.length).toBeLessThan(z.number().parse(record.fields.rejectedAttempts));
            expect(record.fields.rejectionsTruncated).toBe(true);
        });

        it("names the attempt a plan was accepted on — a success that nearly was not one", async () => {
            const analysisId = "an-log-late";
            await seedAnalysis(pool, analysisId, { dpStatus: "completed", result: RICH_PROFILE, seed: SEED_FILE_IDS });
            const { tool, logger } = loggedToolFor(
                scriptedModel([
                    callTools(submitPlan("t1", validCandidate({ depends_on: ["T9S9"] }))),
                    callTools(submitPlan("t2", validCandidate())),
                    submitted,
                ]),
            );

            await awaitOk(tool.execute(INPUT, toolContext(analysisId)));

            const accepted = logger.records.filter((r) => r.msg.endsWith("submit accepted a plan"));
            expect(accepted).toHaveLength(1);
            expect(presentAt(accepted, 0).fields).toMatchObject({ stepCount: 1 });

            const record = outcomeRecord(logger);
            expect(record.fields).toMatchObject({ outcome: "plan_submitted", submitAttempts: 2, rejectedAttempts: 1 });
            expect(
                z
                    .array(z.object({ attempt: z.number() }))
                    .parse(record.fields.rejections)
                    .map((rejection) => rejection.attempt),
            ).toEqual([1]);
        });

        it("reports a blocker with the attempt count, separating giving up from never trying", async () => {
            const { tool, logger } = loggedToolFor(blockImmediately());

            await awaitOk(tool.execute(INPUT, toolContext()));

            const record = outcomeRecord(logger);
            expect(record.level).toBe("warn");
            expect(record.fields).toMatchObject({ outcome: "blocker", submitAttempts: 0, rejectedAttempts: 0 });
            // A loose `reason` would collide with the loop's structural `reason` (its finish
            // reason) in any sink that filters by name.
            expect(record.fields).not.toHaveProperty("reason");
        });
    });
});

describe("buildPlannerSearchTools", () => {
    it("joins the recommend answer against the package store that the planner holds", async () => {
        const pool = new Pool();
        const { client } = fakeKnowledgeClient();
        const deps: GeneratePlanDeps = {
            conversation: { provider: makeFakeChatProvider(), model: "claude-test" },
            pool,
            services: TEST_SERVICES,
            workspace: { workspaceFs: makeFakeWorkspaceFs(), pool, resolveWorkspaceRoot: () => Promise.resolve("/workspace") },
            knowledge: client,
            // No farm lock is bound, and the store holds DESeq2: the launch links it.
            readPoolInventory: () =>
                Promise.resolve({ kind: "sections", sections: [{ title: "R (Bioconductor)", track: "r", packages: [{ name: "DESeq2", version: "1.52.0" }] }] }),
        };
        const setup = await plannerSetupOf(deps.services, catalogOf(deps.services, { kind: "analysis", analysisId: "analysis-1" }, testCatalogSession()));
        const recommend = presentFind(buildPlannerSearchTools(deps, setup.equipment), (tool) => tool.id === "knowledge_recommend");

        // The ok value carries its call record under a symbol key, thus a loose object reads it.
        const packageOf = z.object({ name: z.string(), state: z.string(), version: z.string().optional() });
        const answer = z
            .looseObject({
                environment_source: z.object({ farm: z.string(), image: z.string(), pool: z.string(), references: z.string() }),
                plan_skeleton: z.array(z.looseObject({ environment: z.looseObject({ package: packageOf.optional() }).optional() })),
            })
            .parse(await awaitOk(recommend.execute(SITUATION, toolContext())));

        expect(answer.environment_source).toEqual({ farm: "unknown", image: "unknown", pool: "inventory", references: "unknown" });
        expect(answer.plan_skeleton.map((step) => step.environment)).toContainEqual({ package: { name: "DESeq2", state: "in_store", version: "1.52.0" } });
    });
});

describe("plannerAgentOf", () => {
    it("gives the planner the read-only workspace, and the script reads of a PDF, a table, and a compressed file", async () => {
        const pool = new Pool();
        const deps: GeneratePlanDeps = {
            conversation: { provider: makeFakeChatProvider(), model: "claude-test" },
            pool,
            services: TEST_SERVICES,
            workspace: { workspaceFs: makeFakeWorkspaceFs(), pool, resolveWorkspaceRoot: () => Promise.resolve("/workspace") },
        };
        const setup = await plannerSetupOf(deps.services, catalogOf(deps.services, { kind: "analysis", analysisId: "analysis-1" }, testCatalogSession()));
        const agent = plannerAgentOf(deps, setup, buildPlannerSearchTools(deps, setup.equipment), plannerTerminalTools(createNoopLogger(), setup));

        const tools = agent.tools.map((tool) => tool.id);
        for (const id of ["read_file", "list_files", "file_stat", "grep", "inspect_data_profile"]) expect(tools).toContain(id);
        expect(tools).not.toContain("write_file");
        expect((agent.scriptTools ?? []).map((tool) => tool.id)).toEqual(["read_table", "read_pdf", "list_archive"]);
    });
});

describe("composePlannerSeed", () => {
    it("states the request cap, the time limit, and the limits of the search guard before the question", () => {
        const seed = composePlannerSeed({
            priorPlanBlock: null,
            dataContextBlock: "",
            groundingBlock: "## Available Packages",
            budget: { maxRequests: 300, timeoutMs: 1_800_000, guard: { identicalLimit: 2, perToolLimit: 12, totalLimit: 40 } },
            input: { request: "Which genes change?" },
        });

        expect(seed).toContain("This plan has 300 model requests and 30 minutes.");
        expect(seed).toContain("The search tools take 2 calls with the same input, 12 calls of one tool, and 40 calls in total.");
        expect(seed.indexOf("## Budget")).toBeLessThan(seed.indexOf("## Research Question"));
    });
});

describe("the outcome of an older planner call", () => {
    it("reads a recorded request_clarification as a blocker that gives the question", () => {
        const steps: LoopStep[] = [
            {
                finishReason: "tool-calls",
                calls: [
                    {
                        toolCallId: "t1",
                        toolName: "request_clarification",
                        input: {},
                        output: { outcome: "ok", value: { kind: "clarification", question: "Which organism?" } },
                        refused: false,
                        answered: true,
                    },
                ],
            },
        ];
        expect(selectedOutcomeOf(steps)).toEqual({
            kind: "blocker",
            reason: "The planner needs an answer before it can plan: Which organism?",
        });
    });
});

describe("the templates of the planner", () => {
    it("reads the templates of the analysis, thus a personal template is not in the index of the planner", async () => {
        const built = buildCustomTemplateVersion({
            expectedId: "my-de",
            version: 1,
            templateMarkdown: ["---", "name: my-de", "description: A personal DE", "parameters:", "  - name: counts_path", "---"].join("\n"),
            files: { "main.py": "COUNTS = {{counts_path}}\n" },
        });
        if (!built.ok) throw new Error(JSON.stringify(built.gaps));
        const personal = createInMemoryCatalog({ templates: createInMemoryTemplateCatalog([built.template]) });
        const analysis = createInMemoryCatalog();
        const services: CatalogServices = { ...testCatalogServices(analysis), catalogs: { for: (owner) => (owner.kind === "user" ? personal : analysis) } };

        const session = testCatalogSession("a1", "u1");
        const setup = await plannerSetupOf(services, catalogOf(services, ownerOf("planner", session), session));

        expect(setup.templateSection).toBeUndefined();
        expect(setup.templates).toBeUndefined();
    });
});
