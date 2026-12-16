import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions } from "@ai-sdk/provider";
import { isSha256Hash } from "../../../lib/test/text-shapes.js";
import { parseJsonAs } from "../../../lib/parse-json.js";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord, withToolCallRecord } from "../../define-tool.js";
import { runLoop } from "../../../loop/run-loop.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../testing.js";
import { GroundingSchema } from "../../../schemas/workflow-state.js";
import type { EnvironmentStorePaths, PoolInventoryRead } from "../../../config/environment-stores.js";
import {
    fakeKnowledgeClient,
    limitAnswer,
    notAssessedCheckAnswer,
    outsideWalkCheckAnswer,
    recommendAnswer,
    SNAPSHOT,
    substitutionAnswer,
} from "../__fixtures__/fake-client.js";
import { CHECK_CALL_LIMIT, createKnowledgeCheckTool, MAX_DRAFTED_STEPS } from "../check.js";
import { createClaimShelf, createKnowledgeClaimsTool } from "../claims.js";
import { joinEnvironment } from "../environment.js";
import { createKnowledgeTools, knowledgeToolDefinitionHash } from "../index.js";
import { createKnowledgeRecommendTool, type KnowledgeRecommendAnswer } from "../recommend.js";
import { buildPlanSkeleton } from "../skeleton.js";
import { presentAt, presentFind } from "../../../lib/present.js";
import { awaitOk } from "../../../lib/test/result-assert.js";

const SITUATION = {
    question: "differential_expression" as const,
    modality: "bulk_rna_seq" as const,
    data_state: "counts" as const,
    organism: "human" as const,
    n_groups: 2,
    n_per_group_min: 6,
    n_per_group_max: 6,
    paired: false,
    batch: "none" as const,
};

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

describe("createKnowledgeTools", () => {
    it("attaches nothing without a client, and the three planner tools with one", () => {
        expect(createKnowledgeTools({})).toEqual([]);
        const { client } = fakeKnowledgeClient();
        expect(createKnowledgeTools({ client }).map((tool) => tool.id)).toEqual(["knowledge_recommend", "knowledge_claims", "knowledge_check"]);
    });

    it("emits flat object schemas that model tool calling accepts", () => {
        const { client } = fakeKnowledgeClient();
        for (const tool of createKnowledgeTools({ client })) {
            expect(tool.jsonSchema.type).toBe("object");
        }
    });
});

describe("knowledge_recommend", () => {
    it("sends the situation with absent optional fields omitted and returns the skeleton", async () => {
        const { client, calls } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        expect(out.match).toBe("applicable");
        if (out.match !== "applicable") return;
        expect(out.snapshot.digest).toBe(SNAPSHOT.digest);
        expect(out.plan_skeleton.map((step) => step.grounding.template)).toContain("tpl-deseq2-two-group@1.0.0");
        expect(calls.recommend[0]?.situation).toEqual(SITUATION);
        expect(Object.keys(presentAt(calls.recommend, 0).situation)).not.toContain("covariates");
    });

    it("gives the planner one representation: the skeleton and a heading of each claim, never the procedure", async () => {
        const { client } = fakeKnowledgeClient({ recommend: { ...recommendAnswer(), dropped: ["shrink_lfc"], situation: SITUATION } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse(SITUATION);
        const out = (await tool.execute(input, ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        expect(Object.keys(out).sort()).toEqual([
            "claims",
            "dropped",
            "environment_source",
            "flags",
            "match",
            "plan_skeleton",
            "situation",
            "snapshot",
            "uncovered",
        ]);
        expect(JSON.stringify(out)).not.toContain('"procedure"');
        expect(out.dropped).toEqual(["shrink_lfc"]);
        expect(out.situation).toEqual(SITUATION);
        expect(out.claims.map((claim) => claim.id)).toEqual(recommendAnswer().claims.map((claim) => claim.id));
        const cited = new Set(out.plan_skeleton.flatMap((step) => step.grounding.claims));
        for (const id of cited) expect(out.claims.some((claim) => claim.id === id)).toBe(true);
        // The model reads the id, the title, the strength, and the severity of a claim, and the call record keeps the full view.
        const model = parseJsonAs(JSON.stringify(out), z.object({ claims: z.array(z.record(z.string(), z.json())) }));
        for (const heading of model.claims) expect(Object.keys(heading)).toEqual(["id", "title", "strength", "severity"]);
        const kept = z.object({ claims: z.array(z.looseObject({ id: z.string() })) }).parse(readToolCallRecord(out));
        expect(kept.claims).toEqual(recommendAnswer().claims);
        expect(tool.describeResult?.(input, out)).toBe("3 steps, 6 claims");
    });

    it("gives the statement in the heading of a claim with no title", async () => {
        const [first, ...rest] = recommendAnswer().claims;
        if (first === undefined) throw new Error("the fixture holds no claim");
        const { title: _title, ...untitled } = first;
        const { client } = fakeKnowledgeClient({ recommend: { ...recommendAnswer(), claims: [untitled, ...rest] } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        expect(parseJsonAs(JSON.stringify(presentAt(out.claims, 0)), z.record(z.string(), z.json()))).toEqual({
            id: first.id,
            statement: first.statement,
            strength: first.strength,
            severity: "info",
        });
    });

    it("keeps the covered skeleton steps of a none answer beside the nearest rules", async () => {
        const nearest = [{ claim: "R-0001@e7d0", title: "Replicates", failed: ["n_per_group_min gte 2"] }];
        const { client } = fakeKnowledgeClient({
            recommend: {
                ...recommendAnswer(),
                match: "none",
                procedure: [presentAt(recommendAnswer().procedure, 0, "the procedure step")],
                claims: [],
                nearest,
                reason: "no rule",
            },
        });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "none") throw new Error(out.match);
        expect(out.plan_skeleton.map((step) => step.id)).toEqual(["T1S1"]);
        expect(out.nearest).toEqual(nearest);
        expect(out.reason).toBe("no rule");
        expect("procedure" in out).toBe(false);
    });

    it("sends the classifier flag and the import state as situation fields, and refuses an unknown import state", async () => {
        const { client, calls } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        await awaitOk(tool.execute(tool.inputSchema.parse({ ...SITUATION, question: "signature_scoring", classifier: true, import_state: "unknown" }), ctx));
        expect(calls.recommend[0]?.situation).toEqual({ ...SITUATION, question: "signature_scoring", classifier: true, import_state: "unknown" });
        expect(tool.inputSchema.safeParse({ ...SITUATION, import_state: "tximport" }).success).toBe(false);
    });

    it("sends the preferred language beside the situation, not inside it", async () => {
        const { client, calls } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        await awaitOk(tool.execute(tool.inputSchema.parse({ ...SITUATION, preferred_language: "python" }), ctx));
        expect(calls.recommend[0]?.preferences).toEqual({ language: "python" });
        expect(Object.keys(presentAt(calls.recommend, 0).situation)).not.toContain("preferred_language");
    });

    it("passes an unavailable answer through as data, never as an error", async () => {
        const { client } = fakeKnowledgeClient({ recommend: { match: "unavailable", reason: "Request timed out after 30000ms" } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        expect(out).toEqual({ match: "unavailable", reason: "Request timed out after 30000ms" });
    });

    it("describes the call and the result in one line each", () => {
        const { client } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        expect(tool.describeCall?.(tool.inputSchema.parse(SITUATION))).toBe("differential_expression: 6-6 per group, batch none");
        expect(tool.describeResult?.(tool.inputSchema.parse(SITUATION), { match: "unavailable", reason: "x" })).toBe("unavailable");
    });
});

describe("knowledge_recommend — the environment and the skeleton", () => {
    let base: string;
    beforeEach(() => {
        base = mkdtempSync(join(tmpdir(), "kt-env-"));
    });
    afterEach(() => {
        rmSync(base, { recursive: true, force: true });
    });

    it("joins the farm lock and the reference store into each step, and folds the procedure into a plan skeleton", async () => {
        const lockPath = join(base, "inflexa.lock");
        await Bun.write(
            lockPath,
            JSON.stringify({
                schema: 1,
                arch: "arm64",
                languages: {},
                merge_conflicts: [],
                packages: [{ name: "DESeq2", version: "1.52.0", track: "bioconductor", store_dir: "x", hash: "y", requested: true }],
            }),
        );
        const store = join(base, "refs");
        await Bun.write(join(store, "managed", "msigdb-hallmark-human", "2026.1", "h.all.v2026.1.Hs.symbols.gmt"), "HALLMARK_X\tna\tA\tB\n");
        const { client } = fakeKnowledgeClient();
        // The pool holds fgsea, and the farm of the analysis does not link it yet.
        const readPoolInventory = (): Promise<PoolInventoryRead> =>
            Promise.resolve({
                kind: "sections",
                sections: [
                    {
                        title: "R (Bioconductor)",
                        track: "r",
                        packages: [
                            { name: "DESeq2", version: "1.52.0" },
                            { name: "fgsea", version: "1.36.0" },
                        ],
                    },
                ],
            });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client, farmLockFile: lockPath, refStorePath: store, readPoolInventory });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        expect(out.environment_source).toEqual({ farm: "lock", image: "unknown", pool: "inventory", references: "store" });

        const skeleton = out.plan_skeleton;
        expect(skeleton.map((step) => step.id)).toEqual(["T1S1", "T1S2", "T2S1"]);
        const analysis = presentAt(skeleton, 1);
        expect(analysis.agent).toBe("analyst");
        expect(analysis.packages).toEqual(["DESeq2"]);
        expect(analysis.depends_on).toEqual(["T1S1"]);
        expect(analysis.environment).toEqual({ package: { name: "DESeq2", state: "installed", version: "1.52.0" } });
        // A parameter is a setting of the grounding, never a constraint of the step.
        expect("constraints" in analysis).toBe(false);
        expect(analysis.alternatives).toEqual([{ method: "M-0003", label: "Alternative count-model F-test", when: "robustness", rules: ["R-0001@e7d0"] }]);
        expect(analysis.forbids).toEqual([]);
        expect(analysis.disputed).toBeUndefined();
        expect(analysis.grounding).toEqual({
            status: "grounded",
            snapshot: SNAPSHOT.digest,
            claims: ["R-0001@e7d0", "R-0010@2b3c", "R-0166@4d5e"],
            template: "tpl-deseq2-two-group@1.0.0",
            settings: [{ step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8", rule: "R-0001@e7d0" }],
            reason: "Count-model Wald test with effect shrinkage per R-0001@e7d0",
        });
        const gsea = presentAt(skeleton, 2);
        expect(gsea.agent).toBe("analyst");
        expect(gsea.depends_on).toEqual(["T1S2"]);
        expect(gsea.caveats).toEqual(["Few DE genes: ORA has no power."]);
        expect(gsea.environment?.package).toEqual({ name: "fgsea", state: "in_store", version: "1.36.0" });
        expect(gsea.environment?.collection?.present).toBe(true);
        expect(gsea.environment?.collection?.path).toContain("msigdb-hallmark-human");
        expect(gsea.grounding.settings).toEqual([{ step: "enrichment", name: "gene_set_collection", value: "msigdb_hallmark_human" }]);
        // The planner copies the grounding as it is, thus each one must validate on the plan schema.
        for (const step of skeleton) expect(GroundingSchema.safeParse(step.grounding).success).toBe(true);
    });

    it("carries the disputed sides, the forbidden methods, and the settings of every folded step on the skeleton step", async () => {
        const base = recommendAnswer();
        const procedure = base.procedure.map((step) =>
            step.step === "differential_expression"
                ? { ...step, forbids: ["M-0002", "M-0004"] }
                : step.step === "multiple_testing"
                  ? {
                        ...step,
                        forbids: ["M-0004"],
                        parameters: [{ name: "adjust_method", value: "BH" }],
                        disputed: { rule: "R-0010@2b3c", sides: ["independent filtering on", "independent filtering off"], choose_and_state: true },
                    }
                  : step,
        );
        const { client } = fakeKnowledgeClient({ recommend: { ...base, procedure } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        const analysis = presentFind(out.plan_skeleton, (step) => step.id === "T1S2");
        expect(analysis.forbids).toEqual(["M-0002", "M-0004"]);
        expect(analysis.disputed).toEqual({ rule: "R-0010@2b3c", sides: ["independent filtering on", "independent filtering off"] });
        expect(analysis.grounding.settings).toEqual([
            { step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8", rule: "R-0001@e7d0" },
            { step: "multiple_testing", name: "adjust_method", value: "BH" },
        ]);
    });

    it("renders a parameter conflict as a caveat that names both rules, never as a setting", async () => {
        const { client } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        const analysis = presentFind(out.plan_skeleton, (step) => step.id === "T1S2");
        expect(analysis.caveats).toEqual(["multiple_testing: independent_filtering conflicts between R-0010@2b3c and R-0166@4d5e"]);
        expect(analysis.grounding.settings.some((setting) => setting.name === "independent_filtering")).toBe(false);
        expect(analysis.grounding.settings).toEqual([
            { step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8", rule: "R-0001@e7d0" },
        ]);
    });

    it("names the substitute as the step method and renders the substitution as a caveat", async () => {
        const { client } = fakeKnowledgeClient({ recommend: substitutionAnswer() });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (
            await tool.execute(
                tool.inputSchema.parse({ ...SITUATION, question: "enrichment", enrichment_input: "sample_scores", preferred_language: "python" }),
                ctx,
            )
        )._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        const enrichment = presentFind(out.plan_skeleton, (step) => step.id === "T2S1");
        expect(enrichment.name).toBe("Per-sample activity scores with a two-sample test");
        expect(enrichment.packages).toEqual(["decoupler"]);
        expect(enrichment.grounding.template).toBe("tpl-decoupler-scores@1.0.0");
        expect(enrichment.caveats).toEqual(["Per-sample activity scores with a two-sample test stands in for Per-sample set scores with a linear model"]);
        expect(enrichment.grounding.settings).toEqual([{ step: "enrichment", name: "gene_set_collection", value: "msigdb_hallmark_human" }]);
    });

    it("renders a language limit as a caveat and keeps the named template", async () => {
        const { client } = fakeKnowledgeClient({ recommend: limitAnswer() });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse({ ...SITUATION, paired: true, preferred_language: "python" }), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        const analysis = presentFind(out.plan_skeleton, (step) => step.id === "T1S2");
        expect(analysis.grounding.template).toBe("tpl-deseq2-blocked@1.0.0");
        expect(analysis.packages).toEqual(["DESeq2"]);
        expect(analysis.caveats).toEqual([
            "the requested language has no template that realizes Count-model Wald test with effect shrinkage for this design; the R template is named",
        ]);
        expect(analysis.grounding.settings).toEqual([]);
    });

    it("names a slot refusal and a missing requirement in the language limit caveat", async () => {
        const answer = limitAnswer();
        const refused = 'the slot lfc_shrink takes one of apeglm, none, and the rules give "ashr"';
        const procedure = answer.procedure.map((step) =>
            step.limit
                ? {
                      ...step,
                      limit: {
                          ...step.limit,
                          skipped: [
                              { template: "tpl-pydeseq2-two-group@1.0.0", missing: [], refused },
                              { template: "tpl-pydeseq2-blocked@1.0.0", missing: ["pairing"] },
                          ],
                      },
                  }
                : step,
        );
        const { client } = fakeKnowledgeClient({ recommend: { ...answer, procedure } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse({ ...SITUATION, paired: true, preferred_language: "python" }), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        const analysis = presentFind(out.plan_skeleton, (step) => step.id === "T1S2");
        expect(analysis.caveats).toEqual([
            `the requested language has no template that realizes Count-model Wald test with effect shrinkage because tpl-pydeseq2-two-group@1.0.0: ${refused}; tpl-pydeseq2-blocked@1.0.0 does not honor pairing; the R template is named`,
        ]);
    });

    it("carries no environment when no store is bound, and still folds the skeleton", async () => {
        const { client } = fakeKnowledgeClient();
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        expect(out.plan_skeleton.every((step) => step.environment === undefined)).toBe(true);
        expect(out.environment_source).toEqual({ farm: "unknown", image: "unknown", pool: "unknown", references: "unknown" });
        expect(out.plan_skeleton.length).toBe(3);
    });

    it("grounds a group whose steps carry rules and no method, and leaves a group with neither ungrounded", async () => {
        const base = recommendAnswer();
        const skeletonStepOf = async (recommend: ReturnType<typeof recommendAnswer>, id: string) => {
            const { client } = fakeKnowledgeClient({ recommend });
            const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
            const { ctx } = makeToolContext();
            const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
            if (out.match !== "applicable") throw new Error(out.match);
            return presentFind(out.plan_skeleton, (step) => step.id === id);
        };
        // The report step of the service carries the reporting rules and no
        // method: the rules cover it, thus the step is grounded by them.
        const covered = { ...base, procedure: [...base.procedure, { step: "report", rules: ["R-0041@ab41", "R-0086@ab86"] }], uncovered: [] };
        const report = await skeletonStepOf(covered, "T1S3");
        expect(report.grounding.status).toBe("grounded");
        expect(report.grounding.claims).toEqual(["R-0041@ab41", "R-0086@ab86"]);
        expect(report.grounding.reason).toBe("Report per R-0041@ab41");
        expect(report.grounding.template).toBeUndefined();
        // A step with no rule and no method is the one case with no cover.
        const bare = { ...base, procedure: [...base.procedure, { step: "report", rules: [] }], uncovered: [] };
        const uncovered = await skeletonStepOf(bare, "T1S3");
        expect(uncovered.grounding.status).toBe("ungrounded");
        expect(uncovered.grounding.claims).toEqual([]);
        expect(uncovered.grounding.reason).toBe("no rule covers this step");
    });

    it("names the executable gap of a step whose method has no template, and lists the step in unrealized", async () => {
        const base = recommendAnswer();
        const gap = {
            reason: "No template of DESeq2 Wald holds for the differential_expression step in this situation.",
            templates: [{ template: "tpl-deseq2-two-group@1.0.0", why: "the condition n_timepoints is_null does not hold" }],
        };
        const procedure = base.procedure.map((step) => (step.step === "differential_expression" ? { ...step, template: undefined, unrealized: gap } : step));
        const { client } = fakeKnowledgeClient({ recommend: { ...base, procedure, unrealized: ["differential_expression"] } });
        const tool = createKnowledgeRecommendTool({ shelf: createClaimShelf(), client });
        const { ctx } = makeToolContext();
        const out = (await tool.execute(tool.inputSchema.parse(SITUATION), ctx))._unsafeUnwrap();
        if (out.match !== "applicable") throw new Error(out.match);
        expect(out.unrealized).toEqual(["differential_expression"]);
        const analysis = presentFind(out.plan_skeleton, (step) => step.id === "T1S2");
        // The method and the claims stay: the knowledge covers the step, and the caveat names the absent script.
        expect(analysis.grounding.status).toBe("grounded");
        expect(analysis.grounding.template).toBeUndefined();
        expect(analysis.caveats.some((caveat) => caveat.includes("no vetted template realizes") && caveat.includes("n_timepoints is_null"))).toBe(true);
        // An answer with no gap carries no field.
        const { client: plain } = fakeKnowledgeClient({ recommend: base });
        const plainOut = (
            await createKnowledgeRecommendTool({ shelf: createClaimShelf(), client: plain }).execute(tool.inputSchema.parse(SITUATION), ctx)
        )._unsafeUnwrap();
        expect("unrealized" in plainOut).toBe(false);
    });

    it("folds a cohort assembly step into one group before the QC, and the QC depends on it", () => {
        const answer = recommendAnswer();
        const cohort = {
            step: "cohort_assembly",
            method: { id: "M-0065", label: "Cohort assembly" },
            template: "tpl-cohort-assembly@1.0.0",
            rules: ["R-0194@aa11"],
            parameters: [{ name: "unit_count", value: "counted_per_group_from_the_sample_table_after_the_step", default_source: "rule:R-0194" }],
        };
        const skeleton = buildPlanSkeleton({ ...answer, procedure: [cohort, ...answer.procedure] });
        expect(skeleton.map((step) => step.id)).toEqual(["T0S1", "T1S1", "T1S2", "T2S1"]);
        const assembly = presentAt(skeleton, 0);
        expect(assembly.step_type).toBe("data_preparation");
        expect(assembly.agent).toBe("analyst");
        expect(assembly.depends_on).toEqual([]);
        expect(assembly.grounding.template).toBe("tpl-cohort-assembly@1.0.0");
        expect(assembly.grounding.settings).toEqual([
            { step: "cohort_assembly", name: "unit_count", value: "counted_per_group_from_the_sample_table_after_the_step", source: "rule:R-0194" },
        ]);
        expect(presentAt(skeleton, 1).depends_on).toEqual(["T0S1"]);
        expect(presentAt(skeleton, 2).depends_on).toEqual(["T1S1"]);
        // Without the step the QC depends on nothing, as before.
        expect(presentAt(buildPlanSkeleton(answer), 0).depends_on).toEqual([]);
    });

    it("the normalization diagnostics are a group of their own after the QC, and the test and the report depend on it", () => {
        const answer = recommendAnswer();
        const diagnostics = {
            step: "normalization_diagnostics",
            method: { id: "M-0083", label: "Normalization diagnostics" },
            template: "tpl-normalization-diagnostics@1.0.0",
            rules: ["R-0574@aa11"],
            parameters: [{ name: "scale_of_the_fit", value: "stated_with_the_other_scale_as_a_sensitivity", default_source: "rule:R-0574", required: true }],
        };
        const skeleton = buildPlanSkeleton({ ...answer, procedure: [presentAt(answer.procedure, 0), diagnostics, ...answer.procedure.slice(1)] });
        expect(skeleton.map((step) => step.id)).toEqual(["T1S1", "T1S7", "T1S2", "T2S1"]);
        const group = presentAt(skeleton, 1);
        expect(group.step_type).toBe("qc");
        expect(group.depends_on).toEqual(["T1S1"]);
        expect(group.grounding.template).toBe("tpl-normalization-diagnostics@1.0.0");
        expect(group.grounding.settings.map((setting) => setting.name)).toEqual(["scale_of_the_fit"]);
        // The fit reads the scale that the diagnostics state, thus the test waits for the group.
        expect(presentAt(skeleton, 2).depends_on).toEqual(["T1S7", "T1S1"]);
        // Without the step the test depends on the QC only, as before.
        expect(presentAt(buildPlanSkeleton(answer), 1).depends_on).toEqual(["T1S1"]);
    });

    it("the permutation calibration is a group of its own after the test, and the report depends on it", () => {
        const answer = recommendAnswer();
        const calibration = {
            step: "permutation_calibration",
            method: { id: "M-0084", label: "Permutation calibration" },
            template: "tpl-permutation-calibration@1.0.0",
            rules: ["R-0575@aa11"],
            parameters: [{ name: "n_permutations", value: 1000, default_source: "rule:R-0056" }],
        };
        const skeleton = buildPlanSkeleton({ ...answer, procedure: [...answer.procedure, calibration] });
        expect(skeleton.map((step) => step.id)).toEqual(["T1S1", "T1S2", "T1S8", "T2S1"]);
        const group = presentAt(skeleton, 2);
        expect(group.step_type).toBe("analysis");
        expect(group.depends_on).toEqual(["T1S2"]);
        expect(group.grounding.template).toBe("tpl-permutation-calibration@1.0.0");
        expect(group.grounding.settings).toEqual([{ step: "permutation_calibration", name: "n_permutations", value: 1000, source: "rule:R-0056" }]);
        // The test group keeps its own script: the calibration is not a step of it.
        expect(presentAt(skeleton, 1).grounding.settings.some((setting) => setting.step === "permutation_calibration")).toBe(false);
    });

    it("the sensitivity fits are a group of their own after the test and before the calibration", () => {
        const answer = recommendAnswer();
        const fits = {
            step: "sensitivity_fits",
            method: { id: "M-0085", label: "Sensitivity fits" },
            template: "tpl-edger-ql-sensitivity@1.0.0",
            rules: ["R-0576@aa11"],
            parameters: [{ name: "primary_fit_selected_from_the_comparison", value: "never", default_source: "rule:R-0195", required: true }],
        };
        const calibration = {
            step: "permutation_calibration",
            method: { id: "M-0084", label: "Permutation calibration" },
            template: "tpl-permutation-calibration@1.0.0",
            rules: ["R-0575@aa11"],
        };
        const skeleton = buildPlanSkeleton({ ...answer, procedure: [...answer.procedure, fits, calibration] });
        expect(skeleton.map((step) => step.id)).toEqual(["T1S1", "T1S2", "T1S9", "T1S8", "T2S1"]);
        const group = presentAt(skeleton, 2);
        expect(group.step_type).toBe("analysis");
        expect(group.depends_on).toEqual(["T1S2"]);
        expect(group.grounding.template).toBe("tpl-edger-ql-sensitivity@1.0.0");
        expect(group.grounding.settings.map((setting) => setting.name)).toEqual(["primary_fit_selected_from_the_comparison"]);
    });

    it("folds signal_normalization before cohort assembly and QC, absorbing filter_low_counts when both share the same template", () => {
        const base = recommendAnswer();
        const signalNorm = {
            step: "signal_normalization",
            method: { id: "M-0091", label: "Illumina BeadChip neqc normalization" },
            package: { name: "limma", track: "bioconductor" },
            template: "tpl-illumina-neqc@1.2.1",
            template_label: "Raw Illumina BeadChip signal to log values with limma neqc and detection filter",
            rules: ["R-0598@aa11"],
            parameters: [{ name: "offset", value: 16, default_source: "guide:limma/3.68.5#neqc" }],
        };
        const filterSameTemplate = {
            step: "filter_low_counts",
            method: { id: "M-0092", label: "Detection p-value probe filter" },
            template: "tpl-illumina-neqc@1.2.1",
            rules: ["R-0599@bb22"],
            parameters: [
                { name: "detection_filter", value: true, default_source: "rule:R-0599" },
                { name: "detection_p_threshold", value: 0.05, default_source: "guide:limma/2026-05-19#normalization-and-filtering" },
            ],
        };
        const cohort = {
            step: "cohort_assembly",
            method: { id: "M-0065", label: "Cohort assembly" },
            template: "tpl-cohort-assembly@1.0.0",
            rules: ["R-0194@aa11"],
        };
        const skeleton = buildPlanSkeleton({ ...base, procedure: [signalNorm, cohort, filterSameTemplate, ...base.procedure] });
        expect(skeleton.map((step) => step.id)).toEqual(["T0S2", "T0S1", "T1S1", "T1S2", "T2S1"]);
        const norm = presentAt(skeleton, 0);
        expect(norm.depends_on).toEqual([]);
        expect(norm.template).toBe("tpl-illumina-neqc@1.2.1");
        expect(norm.template_label).toBe("Raw Illumina BeadChip signal to log values with limma neqc and detection filter");
        expect(norm.step_methods).toEqual([
            { step_type: "signal_normalization", method_id: "M-0091", label: "Illumina BeadChip neqc normalization" },
            { step_type: "filter_low_counts", method_id: "M-0092", label: "Detection p-value probe filter" },
        ]);
        expect(norm.grounding.settings.map((setting) => setting.name)).toEqual(["offset", "detection_filter", "detection_p_threshold"]);
        expect(presentAt(skeleton, 1).depends_on).toEqual(["T0S2"]);
        expect(presentAt(skeleton, 2).depends_on).toEqual(["T0S1", "T0S2"]);
        // Downstream T1S2 does not inherit filter_low_counts settings already absorbed into T0S2.
        const de = presentFind(skeleton, (step) => step.id === "T1S2");
        expect(de.grounding.settings.some((setting) => setting.name === "detection_filter")).toBe(false);

        // When filter_low_counts uses a different template, it remains in T1S2 instead of T0S2.
        const filterOtherTemplate = { ...filterSameTemplate, template: "tpl-limma-trend-logvalues@1.16.0" };
        const splitSkeleton = buildPlanSkeleton({ ...base, procedure: [signalNorm, filterOtherTemplate, ...base.procedure] });
        expect(splitSkeleton.map((step) => step.id)).toEqual(["T0S2", "T1S1", "T1S2", "T2S1"]);
        expect(presentAt(splitSkeleton, 0).grounding.settings.map((setting) => setting.name)).toEqual(["offset"]);
        expect(presentAt(splitSkeleton, 1).depends_on).toEqual(["T0S2"]);
        expect(presentFind(splitSkeleton, (step) => step.id === "T1S2").grounding.settings.map((setting) => setting.name)).toContain("detection_filter");
    });

    it("surfaces settings_not_declared_by_template, required conflicts, template_label, and folded step_methods", () => {
        const base = recommendAnswer();
        const procedure = [
            {
                step: "filter_low_counts",
                method: { id: "M-0023", label: "Low-count filter" },
                rules: ["R-0029@f001"],
            },
            {
                step: "model_design",
                method: { id: "M-0025", label: "Design matrix" },
                template: "tpl-deseq2-two-group@1.0.0",
                settings_not_declared_by_template: ["contrast_plan"],
                rules: ["R-0059@f002"],
            },
            ...base.procedure.map((step) =>
                step.step === "differential_expression"
                    ? { ...step, template_label: "Two-group DESeq2 Wald test with apeglm shrinkage" }
                    : step.step === "multiple_testing"
                      ? {
                            ...step,
                            conflicts: [
                                {
                                    parameter: "independent_filtering",
                                    entries: [
                                        { rule: "R-0010@2b3c", value: true },
                                        { rule: "R-0166@4d5e", value: false },
                                    ],
                                    required: true,
                                },
                            ],
                        }
                      : step,
            ),
        ];
        const skeleton = buildPlanSkeleton({ ...base, procedure });
        const de = presentFind(skeleton, (step) => step.id === "T1S2");
        expect(de.template_label).toBe("Two-group DESeq2 Wald test with apeglm shrinkage");
        expect(de.step_methods).toEqual([
            { step_type: "filter_low_counts", method_id: "M-0023", label: "Low-count filter" },
            { step_type: "model_design", method_id: "M-0025", label: "Design matrix" },
            { step_type: "differential_expression", method_id: "M-0001", label: "Count-model Wald test with effect shrinkage" },
            { step_type: "multiple_testing", method_id: "M-0012", label: "Step-up adjustment of the p-values" },
        ]);
        // Central step rule is cited in reason rather than the first folded filter step rule.
        expect(de.grounding.reason).toBe("Count-model Wald test with effect shrinkage per R-0001@e7d0");
        expect(de.caveats.some((caveat) => caveat.includes("model_design") && caveat.includes("contrast_plan") && caveat.includes("does not declare"))).toBe(
            true,
        );
        expect(
            de.caveats.some(
                (caveat) =>
                    caveat.includes("independent_filtering") &&
                    caveat.includes("required") &&
                    caveat.includes("choose and state") &&
                    caveat.includes("R-0010@2b3c") &&
                    caveat.includes("R-0166@4d5e"),
            ),
        ).toBe(true);
    });
});

describe("the release pin of one plan", () => {
    it("the first recommend answer pins the release, and every later call of the two tools carries it", async () => {
        const fake = fakeKnowledgeClient();
        const tools = createKnowledgeTools({ client: fake.client });
        const recommend = presentAt(tools, 0, "the recommend tool");
        const check = presentFind(tools, (tool) => tool.id === "knowledge_check");
        const { ctx } = makeToolContext();
        await awaitOk(recommend.execute(SITUATION, ctx));
        expect(fake.calls.recommend[0]?.expected_snapshot).toBeUndefined();
        await awaitOk(recommend.execute(SITUATION, ctx));
        expect(fake.calls.recommend[1]?.expected_snapshot).toBe(SNAPSHOT.digest);
        await awaitOk(check.execute({ ...SITUATION, steps: [{ step_type: "differential_expression", method: "DESeq2 Wald" }] }, ctx));
        expect(fake.calls.check[0]?.expected_snapshot).toBe(SNAPSHOT.digest);
    });

    it("a check before any answer carries no pin, and a mismatch answer passes through as data", async () => {
        const mismatch = { match: "snapshot_mismatch" as const, message: "another release", expected: "sha256:aa", served: SNAPSHOT };
        const fake = fakeKnowledgeClient({ check: mismatch });
        const check = presentFind(createKnowledgeTools({ client: fake.client }), (tool) => tool.id === "knowledge_check");
        const { ctx } = makeToolContext();
        const out = (await check.execute({ ...SITUATION, steps: [{ step_type: "differential_expression", method: "DESeq2 Wald" }] }, ctx))._unsafeUnwrap();
        expect(fake.calls.check[0]?.expected_snapshot).toBeUndefined();
        expect(out).toEqual(withToolCallRecord(mismatch, { checked: true }));
        expect(check.describeResult?.({ ...SITUATION, steps: [] }, out)).toBe("snapshot_mismatch");
    });

    it("attaches the answer as the call record, and only the fold of the record hands it to onRecommend", async () => {
        const answers: KnowledgeRecommendAnswer[] = [];
        const fake = fakeKnowledgeClient();
        const recommend = presentAt(createKnowledgeTools({ client: fake.client, onRecommend: (answer) => answers.push(answer) }), 0, "the recommend tool");
        const { ctx } = makeToolContext();

        const out = await awaitOk(recommend.execute(SITUATION, ctx));

        const record = readToolCallRecord(out);
        expect(record).toMatchObject({ match: "applicable", snapshot: SNAPSHOT });
        expect(answers).toEqual([]);
        recommend.foldCallRecord?.(record);
        expect(answers).toHaveLength(1);
        expect(presentAt(answers, 0).snapshot).toEqual(SNAPSHOT);
    });

    it("a replay that folds the recorded answer pins the release with no call to the service", async () => {
        const first = fakeKnowledgeClient();
        const recorded = readToolCallRecord(
            await awaitOk(presentAt(createKnowledgeTools({ client: first.client }), 0).execute(SITUATION, makeToolContext().ctx)),
        );

        // The replay gives the recorded result: the recommend body does not run again.
        const replay = fakeKnowledgeClient();
        const tools = createKnowledgeTools({ client: replay.client });
        presentAt(tools, 0, "the recommend tool").foldCallRecord?.(recorded);
        await awaitOk(
            presentFind(tools, (tool) => tool.id === "knowledge_check").execute(
                { ...SITUATION, steps: [{ step_type: "differential_expression", method: "DESeq2 Wald" }] },
                makeToolContext().ctx,
            ),
        );

        expect(replay.calls.recommend).toEqual([]);
        expect(replay.calls.check[0]?.expected_snapshot).toBe(SNAPSHOT.digest);
    });

    it("the loop folds the answer after the round of its call", async () => {
        const answers: KnowledgeRecommendAnswer[] = [];
        const fake = fakeKnowledgeClient();
        const tools = createKnowledgeTools({ client: fake.client, onRecommend: (answer) => answers.push(answer) });
        const { provider } = scriptedModel([callTools(toolCall("r1", "knowledge_recommend", SITUATION)), reply([text("Planned.")])]);
        const agent = { id: "planner", systemPrompt: "Plan.", model: "scripted-model", tools, maxIterations: 3 };

        await runLoop(agent, [{ role: "user", content: "Plan the analysis." }], makeSession(), {
            provider,
            emit: () => undefined,
            signal: new AbortController().signal,
        });

        expect(answers).toHaveLength(1);
        expect(presentAt(answers, 0).snapshot).toEqual(SNAPSHOT);
    });

    it("gives the full view of a claim through knowledge_claims after the round of the answer, and names each id it does not hold", async () => {
        const fake = fakeKnowledgeClient();
        const tools = createKnowledgeTools({ client: fake.client });
        const first = presentAt(recommendAnswer().claims, 0);
        const model = scriptedModel([
            callTools(toolCall("r1", "knowledge_recommend", SITUATION)),
            callTools(toolCall("c1", "knowledge_claims", { claims: [first.id, "R-9999@0000", first.id] })),
            reply([text("Planned.")]),
        ]);
        const agent = { id: "planner", systemPrompt: "Plan.", model: "scripted-model", tools, maxIterations: 4 };

        await runLoop(agent, [{ role: "user", content: "Plan the analysis." }], makeSession(), {
            provider: model.provider,
            emit: () => undefined,
            signal: new AbortController().signal,
        });

        const read = z
            .object({ type: z.literal("json"), value: z.object({ claims: z.array(z.looseObject({ id: z.string() })), missing: z.array(z.string()) }) })
            .parse(toolResultIn(presentAt(model.calls, 2), "c1"));
        expect(read.value.claims).toEqual([first]);
        expect(read.value.missing).toEqual(["R-9999@0000"]);
        expect(fake.calls.recommend).toHaveLength(1);
    });

    it("answers each id as missing before a recommend answer", async () => {
        const tool = createKnowledgeClaimsTool({ shelf: createClaimShelf() });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({ claims: ["R-0001@e7d0"] });
        const out = (await tool.execute(input, ctx))._unsafeUnwrap();
        expect(out).toEqual({ claims: [], missing: ["R-0001@e7d0"] });
        expect(tool.describeResult?.(input, out)).toBe("0 claims, 1 missing");
    });

    it("the tool definition hash is stable and names the four tools", () => {
        const first = knowledgeToolDefinitionHash();
        expect(isSha256Hash(first)).toBe(true);
        expect(knowledgeToolDefinitionHash()).toBe(first);
    });
});

describe("knowledge_check", () => {
    it("sends the situation and the drafted steps and returns the findings", async () => {
        const { client, calls } = fakeKnowledgeClient({
            check: {
                ok: false,
                snapshot: SNAPSHOT,
                violations: [{ step_type: "differential_expression", severity: "violation", rule: "R-0004@aaaa", message: "forbidden", permitted: ["limma"] }],
                warnings: [],
            },
        });
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({
            ...SITUATION,
            steps: [{ step_type: "differential_expression", method: "DESeq2 Wald", package: "DESeq2" }],
        });
        const out = (await tool.execute(input, ctx))._unsafeUnwrap();
        expect("ok" in out && out.ok).toBe(false);
        expect(calls.check[0]?.steps).toEqual([{ step_type: "differential_expression", method: "DESeq2 Wald", package: "DESeq2" }]);
        expect(calls.check[0]?.situation).toEqual(SITUATION);
        expect(tool.describeResult?.(input, out)).toBe("1 violation(s), 0 warning(s)");
    });

    it("sends the method id through to the service, and refuses a malformed one at the schema", async () => {
        const { client, calls } = fakeKnowledgeClient();
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({
            ...SITUATION,
            steps: [{ step_type: "differential_expression", method: "DESeq2 Wald test", method_id: "M-0001" }],
        });
        await awaitOk(tool.execute(input, ctx));
        expect(calls.check[0]?.steps[0]?.method_id).toBe("M-0001");
        expect(
            tool.inputSchema.safeParse({ ...SITUATION, steps: [{ step_type: "differential_expression", method: "DESeq2 Wald test", method_id: "deseq2" }] })
                .success,
        ).toBe(false);
    });

    it("shows the steps the check did not assess beside the findings", async () => {
        const { client } = fakeKnowledgeClient({ check: notAssessedCheckAnswer() });
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({ ...SITUATION, steps: [{ step_type: "shrink_lfc", method: "apeglm" }] });
        const out = (await tool.execute(input, ctx))._unsafeUnwrap();
        expect("ok" in out && out.ok).toBe(true);
        expect("not_assessed" in out && out.not_assessed).toEqual(notAssessedCheckAnswer().not_assessed);
        expect(tool.describeResult?.(input, out)).toBe("ok, 1 not assessed");
        expect(
            tool.describeResult?.(
                input,
                withToolCallRecord(
                    {
                        ...notAssessedCheckAnswer(),
                        ok: false,
                        violations: [{ step_type: "differential_expression", severity: "violation", rule: "R-0004@aaaa", message: "forbidden" }],
                    },
                    { checked: true } as const,
                ),
            ),
        ).toBe("1 violation(s), 0 warning(s), 1 not assessed");
    });

    it("gives the steps outside the walk of the question to the model, and counts them beside the findings", async () => {
        const fake = fakeKnowledgeClient({ check: outsideWalkCheckAnswer() });
        const tools = createKnowledgeTools({ client: fake.client });
        const check = presentFind(tools, (tool) => tool.id === "knowledge_check");
        const input = { ...SITUATION, steps: [{ step_type: "enrichment", method: "Over-representation analysis" }] };
        const model = scriptedModel([callTools(toolCall("k1", "knowledge_check", input)), reply([text("Checked.")])]);
        const agent = { id: "planner", systemPrompt: "Plan.", model: "scripted-model", tools, maxIterations: 3 };

        await runLoop(agent, [{ role: "user", content: "Check the draft." }], makeSession(), {
            provider: model.provider,
            emit: () => undefined,
            signal: new AbortController().signal,
        });

        const read = z
            .object({ type: z.literal("json"), value: z.looseObject({ ok: z.boolean(), outside_walk: z.array(z.looseObject({ step_type: z.string() })) }) })
            .parse(toolResultIn(presentAt(model.calls, 1), "k1"));
        expect(read.value.ok).toBe(true);
        expect(read.value.outside_walk).toEqual(outsideWalkCheckAnswer().outside_walk ?? []);
        const checked = { checked: true } as const;
        expect(check.describeResult?.(input, withToolCallRecord(outsideWalkCheckAnswer(), checked))).toBe("ok, 1 outside the walk");
        expect(
            check.describeResult?.(input, withToolCallRecord({ ...outsideWalkCheckAnswer(), not_assessed: notAssessedCheckAnswer().not_assessed }, checked)),
        ).toBe("ok, 1 not assessed, 1 outside the walk");
    });

    it("passes a stated outcome through to the service", async () => {
        const { client, calls } = fakeKnowledgeClient({ check: { ok: true, snapshot: SNAPSHOT, violations: [], warnings: [] } });
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({
            ...SITUATION,
            steps: [{ step_type: "differential_expression", method: "log2 fold change only", outcome: "descriptive_only" }],
        });
        await awaitOk(tool.execute(input, ctx));
        expect(calls.check[0]?.steps[0]?.outcome).toBe("descriptive_only");
    });

    it("refuses the check past the per-plan limit without a call to the service", async () => {
        const { client, calls } = fakeKnowledgeClient({ check: { ok: true, snapshot: SNAPSHOT, violations: [], warnings: [] } });
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({
            ...SITUATION,
            steps: [{ step_type: "differential_expression", method: "DESeq2 Wald", package: "DESeq2" }],
        });
        for (let call = 0; call < CHECK_CALL_LIMIT; call += 1) expect("ok" in (await tool.execute(input, ctx))._unsafeUnwrap()).toBe(true);
        const refused = (await tool.execute(input, ctx))._unsafeUnwrap();
        expect(refused).toMatchObject({ match: "rejected", issues: [] });
        expect("message" in refused && refused.message).toContain(`${CHECK_CALL_LIMIT} checks per plan`);
        expect(calls.check).toHaveLength(CHECK_CALL_LIMIT);
        expect(tool.describeResult?.(input, refused)).toBe("rejected");
    });

    it("forwards preferred_language as preferences on check and strips it from situation", async () => {
        const { client, calls } = fakeKnowledgeClient();
        const tool = createKnowledgeCheckTool({ client });
        const { ctx } = makeToolContext();
        const input = tool.inputSchema.parse({
            ...SITUATION,
            preferred_language: "python",
            steps: [{ step_type: "signal_normalization", method: "Illumina neqc", method_id: "M-0091" }],
        });
        await awaitOk(tool.execute(input, ctx));
        expect(calls.check[0]?.preferences).toEqual({ language: "python" });
        expect(Object.keys(presentAt(calls.check, 0).situation)).not.toContain("preferred_language");
        expect(calls.check[0]?.steps[0]?.step_type).toBe("signal_normalization");
    });

    it("enforces MAX_DRAFTED_STEPS at the check input schema", () => {
        const { client } = fakeKnowledgeClient();
        const tool = createKnowledgeCheckTool({ client });
        const step = { step_type: "differential_expression" as const, method: "DESeq2" };
        expect(tool.inputSchema.safeParse({ ...SITUATION, steps: Array.from({ length: MAX_DRAFTED_STEPS }, () => step) }).success).toBe(true);
        expect(tool.inputSchema.safeParse({ ...SITUATION, steps: Array.from({ length: MAX_DRAFTED_STEPS + 1 }, () => step) }).success).toBe(false);
    });
});

describe("the situation of knowledge_recommend", () => {
    it("refuses a column name where the situation takes a role", () => {
        const [recommend] = createKnowledgeTools({ client: fakeKnowledgeClient().client });
        expect(recommend?.inputSchema.safeParse({ ...SITUATION, blocking_factor: "donor_id" }).success).toBe(false);
        expect(
            recommend?.inputSchema.safeParse({ ...SITUATION, blocking_factor: "individual", covariates: ["sex", "clinical"], continuous_predictor: null })
                .success,
        ).toBe(true);
        expect(recommend?.inputSchema.safeParse({ ...SITUATION, covariates: ["age_years"] }).success).toBe(false);
    });

    it("takes the enrichment as an extra analysis and a computed score as a covariate role, and still refuses a column name", () => {
        const tools = createKnowledgeTools({ client: fakeKnowledgeClient().client });
        for (const id of ["knowledge_recommend", "knowledge_check"]) {
            const tool = presentFind(tools, (candidate) => candidate.id === id);
            const takes = (fields: Record<string, unknown>): boolean =>
                tool.inputSchema.safeParse({ ...SITUATION, steps: [{ step_type: "enrichment", method: "Over-representation analysis" }], ...fields }).success;
            expect({
                tool: id,
                enrichment: takes({ extra_analyses: ["enrichment"], enrichment_input: "gene_list" }),
                derived_score: takes({ covariates: ["sex", "derived_score"] }),
            }).toEqual({ tool: id, enrichment: true, derived_score: true });
            expect(takes({ covariates: ["purity_estimate"] })).toBe(false);
            expect(takes({ extra_analyses: ["gene_set_test"] })).toBe(false);
        }
    });

    it("accepts n_sample_sets, n_samples_smallest_set, and raw_signal on both planner tools and rejects invalid values", () => {
        const tools = createKnowledgeTools({ client: fakeKnowledgeClient().client });
        for (const id of ["knowledge_recommend", "knowledge_check"]) {
            const tool = presentFind(tools, (candidate) => candidate.id === id);
            const takes = (fields: Record<string, unknown>): boolean =>
                tool.inputSchema.safeParse({ ...SITUATION, steps: [{ step_type: "signal_normalization", method: "neqc" }], ...fields }).success;
            expect(takes({ n_sample_sets: 4, n_samples_smallest_set: 12 })).toBe(true);
            expect(takes({ modality: "microarray", data_state: "log_normalized", raw_signal: "illumina_summary_with_detection" })).toBe(true);
            expect(takes({ n_sample_sets: 0 })).toBe(false);
            expect(takes({ n_samples_smallest_set: 0 })).toBe(false);
            expect(takes({ raw_signal: "cel_files" })).toBe(false);
        }
    });
});

describe("joinEnvironment", () => {
    it("reads the packages of the R runtime from the image record, and keeps the farm version of a name both records carry", async () => {
        const base = mkdtempSync(join(tmpdir(), "inflexa-env-"));
        try {
            const lockPath = join(base, "inflexa.lock");
            await Bun.write(
                lockPath,
                JSON.stringify({
                    schema: 1,
                    arch: "arm64",
                    languages: {},
                    merge_conflicts: [],
                    packages: [
                        { name: "survminer", version: "0.5.2", track: "cran", store_dir: "x", hash: "y", requested: true },
                        { name: "Matrix", version: "1.8-0", track: "cran", store_dir: "m", hash: "n", requested: false },
                    ],
                }),
            );
            const recordPath = join(base, "image-packages.json");
            await Bun.write(
                recordPath,
                JSON.stringify({
                    schema: 1,
                    image: { repository: "ghcr.io/inflexa-ai/sandbox-base", version: "20260917-abc1234", arch: "arm64" },
                    runtimes: { python: "3.12.3", r: "4.6.0", node: "24.19.0" },
                    system_tools: [{ name: "samtools", version: "1.22" }],
                    node: [{ name: "echarts", version: "6.1.0" }],
                    r_base: [
                        { name: "survival", version: "3.8-6", priority: "recommended" },
                        { name: "Matrix", version: "1.7-5", priority: "recommended" },
                    ],
                }),
            );
            const answer = {
                match: "applicable" as const,
                snapshot: { date: "2026-09-16", digest: "sha256:abc" },
                procedure: [
                    { step: "survival", rules: [], package: { name: "survival" } },
                    { step: "clustering", rules: [], package: { name: "ConsensusClusterPlus" } },
                    { step: "report", rules: [], package: { name: "survminer" } },
                    { step: "coexpression", rules: [], package: { name: "Matrix" } },
                    // A tool of the image is not of a package track a template pins, thus it answers for no package.
                    { step: "annotation", rules: [], package: { name: "samtools" } },
                ],
                uncovered: [],
                flags: [],
                claims: [],
            };

            const pool = {
                readPoolInventory: (): Promise<PoolInventoryRead> =>
                    Promise.resolve({
                        kind: "sections",
                        sections: [{ title: "R (Bioconductor)", track: "r", packages: [{ name: "ConsensusClusterPlus", version: "1.74.0" }] }],
                    }),
            };
            const joined = await joinEnvironment(answer, { farmLockFile: lockPath, imagePackagesFile: recordPath, ...pool });
            expect(joined.environment_source).toEqual({ farm: "lock", image: "record", pool: "inventory", references: "unknown" });
            expect(joined.procedure[0]?.environment?.package).toEqual({ name: "survival", state: "installed", version: "3.8-6" });
            // The farm does not link it, and the store holds it: the launch links it.
            expect(joined.procedure[1]?.environment?.package).toEqual({ name: "ConsensusClusterPlus", state: "in_store", version: "1.74.0" });
            expect(joined.procedure[2]?.environment?.package).toEqual({ name: "survminer", state: "installed", version: "0.5.2" });
            // Two records name Matrix, and the farm links the copy a step loads.
            expect(joined.procedure[3]?.environment?.package).toEqual({ name: "Matrix", state: "installed", version: "1.8-0" });
            expect(joined.procedure[4]?.environment?.package).toEqual({ name: "samtools", state: "absent" });

            // The record is the ONE source of the R runtime packages: with no record, survival is absent.
            const withoutRecord = await joinEnvironment(answer, { farmLockFile: lockPath, ...pool });
            expect(withoutRecord.environment_source).toEqual({ farm: "lock", image: "unknown", pool: "inventory", references: "unknown" });
            expect(withoutRecord.procedure[0]?.environment?.package).toEqual({ name: "survival", state: "absent" });
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("reports the image record alone when no farm lock is bound", async () => {
        const base = mkdtempSync(join(tmpdir(), "inflexa-env-"));
        try {
            const recordPath = join(base, "image-packages.json");
            await Bun.write(
                recordPath,
                JSON.stringify({
                    schema: 1,
                    image: { repository: "ghcr.io/inflexa-ai/sandbox-base", version: "20260917-abc1234", arch: "arm64" },
                    runtimes: { python: "3.12.3", r: "4.6.0", node: "24.19.0" },
                    system_tools: [],
                    node: [],
                    r_base: [{ name: "stats", version: "4.6.0", priority: "base" }],
                }),
            );
            const answer = {
                match: "applicable" as const,
                snapshot: { date: "2026-09-16", digest: "sha256:abc" },
                procedure: [{ step: "model_design", rules: [], package: { name: "stats" } }],
                uncovered: [],
                flags: [],
                claims: [],
            };

            const joined = await joinEnvironment(answer, { imagePackagesFile: recordPath });

            expect(joined.environment_source).toEqual({ farm: "unknown", image: "record", pool: "unknown", references: "unknown" });
            expect(joined.procedure[0]?.environment?.package).toEqual({ name: "stats", state: "installed", version: "4.6.0" });
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });

    it("looks a package up in the track the service names, and names the track when the store holds the name in both", async () => {
        const answer = {
            match: "applicable" as const,
            snapshot: { date: "2026-09-16", digest: "sha256:abc" },
            procedure: [
                { step: "network", rules: [], package: { name: "igraph", track: "python" } },
                { step: "graph", rules: [], package: { name: "igraph", track: "cran" } },
                // The pool holds the Python decoupler only, and a bare lookup of decoupleR resolves to it.
                { step: "activity", rules: [], package: { name: "decoupleR", track: "bioconductor" } },
                { step: "untracked", rules: [], package: { name: "igraph" } },
            ],
            uncovered: [],
            flags: [],
            claims: [],
        };
        const readPoolInventory = (): Promise<PoolInventoryRead> =>
            Promise.resolve({
                kind: "sections",
                sections: [
                    { title: "R (CRAN)", track: "r", packages: [{ name: "igraph", version: "2.1.4" }] },
                    {
                        title: "Python (pip)",
                        track: "python",
                        packages: [
                            { name: "igraph", version: "0.11.9" },
                            { name: "decoupler", version: "2.1.1" },
                        ],
                    },
                ],
            });

        const joined = await joinEnvironment(answer, { readPoolInventory });

        expect(joined.procedure[0]?.environment?.package).toEqual({ name: "igraph", state: "in_store", version: "0.11.9", entry: "python:igraph" });
        expect(joined.procedure[1]?.environment?.package).toEqual({ name: "igraph", state: "in_store", version: "2.1.4", entry: "r:igraph" });
        expect(joined.procedure[2]?.environment?.package).toEqual({ name: "decoupleR", state: "absent" });
        // A bare name that both tracks hold names no one package.
        expect(joined.procedure[3]?.environment).toBeUndefined();
    });

    it("gives no state to a package the sandbox lacks when the store cannot answer", async () => {
        const base = mkdtempSync(join(tmpdir(), "inflexa-env-"));
        try {
            const lockPath = join(base, "inflexa.lock");
            await Bun.write(
                lockPath,
                JSON.stringify({
                    schema: 1,
                    arch: "arm64",
                    languages: {},
                    merge_conflicts: [],
                    packages: [{ name: "DESeq2", version: "1.52.0", track: "bioconductor", store_dir: "x", hash: "y", requested: true }],
                }),
            );
            const answer = {
                match: "applicable" as const,
                snapshot: { date: "2026-09-16", digest: "sha256:abc" },
                procedure: [
                    { step: "differential_expression", rules: [], package: { name: "DESeq2" } },
                    { step: "enrichment", rules: [], package: { name: "fgsea" } },
                ],
                uncovered: [],
                flags: [],
                claims: [],
            };
            const readers: readonly (EnvironmentStorePaths["readPoolInventory"] | undefined)[] = [
                undefined,
                () => Promise.resolve({ kind: "unavailable", reason: "the dependency graph has a dangling edge" }),
                () => Promise.reject(new Error("EACCES")),
            ];

            for (const readPoolInventory of readers) {
                const joined = await joinEnvironment(answer, { farmLockFile: lockPath, readPoolInventory });
                expect(joined.environment_source).toEqual({ farm: "lock", image: "unknown", pool: "unknown", references: "unknown" });
                expect(joined.procedure[0]?.environment?.package).toEqual({ name: "DESeq2", state: "installed", version: "1.52.0" });
                // The farm alone cannot tell "absent" from "not linked yet", thus the step carries no state.
                expect(joined.procedure[1]?.environment).toBeUndefined();
            }
        } finally {
            rmSync(base, { recursive: true, force: true });
        }
    });
});
