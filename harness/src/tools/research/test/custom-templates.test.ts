import { describe, expect, it } from "bun:test";

import { createInMemoryTemplateCatalog } from "../../../catalog/memory.js";
import { buildCustomTemplateVersion } from "../../../catalog/template-files.js";
import type { PlannerPlan } from "../../../schemas/plan-schemas.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { buildPlanSkeleton } from "../../knowledge/skeleton.js";
import { FIND_TEMPLATE_TOOL_ID, buildTemplateDiscovery, createFindTemplateTool, pinCustomTemplates, validateCustomTemplates } from "../custom-templates.js";

function makeTemplate(id: string, description: string, realizes: string[] = [], packages: string[] = []) {
    const built = buildCustomTemplateVersion({
        expectedId: id,
        version: 2,
        templateMarkdown: [
            "---",
            `name: ${id}`,
            `description: ${description}`,
            `realizes: [${realizes.join(", ")}]`,
            `packages: [${packages.join(", ")}]`,
            "parameters:",
            "  - name: counts_path",
            "---",
        ].join("\n"),
        files: { "script.R": "x <- read.csv({{counts_path}})\n" },
    });
    if (!built.ok) throw new Error(JSON.stringify(built.gaps));
    return built.template;
}

const { ctx: dummyCtx } = makeToolContext();

describe("buildTemplateDiscovery", () => {
    it("returns an inline index and no tool when within the token budget", async () => {
        const catalog = createInMemoryTemplateCatalog([makeTemplate("lab-de", "Lab DESeq2 workflow", ["M-0001"], ["DESeq2"])]);
        const discovery = await buildTemplateDiscovery(catalog, 2_000);
        expect(discovery.promptSection).toContain("custom/lab-de@2");
        expect(discovery.promptSection).toContain("realizes: M-0001");
        expect(discovery.promptSection).toContain("packages: DESeq2");
        expect(discovery.tool).toBeUndefined();
    });

    it("switches to a notice and attaches find_template when exceeding the token budget", async () => {
        const catalog = createInMemoryTemplateCatalog([
            makeTemplate("lab-de", "Lab DESeq2 workflow with long details", ["M-0001"], ["DESeq2"]),
            makeTemplate("lab-qc", "Lab PCA and outlier QC workflow", ["M-0002"], ["ggplot2"]),
        ]);
        const discovery = await buildTemplateDiscovery(catalog, 20);
        expect(discovery.promptSection).toContain("find_template");
        expect(discovery.promptSection).not.toContain("custom/lab-de@2");
        expect(discovery.tool?.id).toBe(FIND_TEMPLATE_TOOL_ID);
    });
});

describe("find_template tool", () => {
    it("filters by exact method_id and text query", async () => {
        const catalog = createInMemoryTemplateCatalog([
            makeTemplate("lab-de", "Lab DESeq2 differential expression", ["M-0001"], ["DESeq2"]),
            makeTemplate("lab-enrich", "Pathway enrichment scoring", ["M-0010"], ["fgsea"]),
        ]);
        const tool = createFindTemplateTool(catalog);

        const byMethod = await tool.execute({ method_id: "M-0001" }, dummyCtx);
        expect(byMethod.isOk()).toBe(true);
        if (byMethod.isOk()) {
            expect(byMethod.value.matches.map((m) => m.ref)).toEqual(["custom/lab-de@2"]);
        }

        const byText = await tool.execute({ query: "fgsea enrichment" }, dummyCtx);
        expect(byText.isOk()).toBe(true);
        if (byText.isOk()) {
            expect(byText.value.matches.map((m) => m.ref)).toEqual(["custom/lab-enrich@2"]);
        }
    });
});

describe("validateCustomTemplates and pinCustomTemplates", () => {
    function planWith(template: string): PlannerPlan {
        return {
            title: "Test plan",
            analytical_narrative: "n",
            created_at: new Date().toISOString(),
            steps: [
                {
                    id: "T1S1",
                    name: "DE",
                    track: "T1",
                    step_type: "analysis",
                    question: "q",
                    acceptance_criteria: ["a"],
                    depends_on: [],
                    agent: "analyst",
                    packages: ["DESeq2"],
                    kind: "template",
                    template,
                },
            ],
        };
    }

    it("rejects unversioned and unknown custom refs, accepts valid ones, and pins them", async () => {
        const catalog = createInMemoryTemplateCatalog([makeTemplate("lab-de", "Lab DE")]);

        const unversioned = await validateCustomTemplates(planWith("custom/lab-de"), catalog);
        expect(unversioned).toHaveLength(1);
        expect(unversioned[0]?.path).toBe("plan.steps.0.template");

        const unknown = await validateCustomTemplates(planWith("custom/missing@1"), catalog);
        expect(unknown).toHaveLength(1);

        const valid = await validateCustomTemplates(planWith("custom/lab-de@2"), catalog);
        expect(valid).toEqual([]);

        await pinCustomTemplates(planWith("custom/lab-de@2"), catalog);
        expect(catalog.pinned.has("lab-de@2")).toBe(true);
    });

    it("rejects a custom template that the person cannot use, with the template and its owner", async () => {
        const catalog = { list: () => Promise.resolve([]), get: () => Promise.resolve({ kind: "not_shared" as const, name: "lab-de", owner: "Ada Lovelace" }) };

        const issues = await validateCustomTemplates(planWith("custom/lab-de@2"), catalog);

        expect(issues).toEqual([
            {
                path: "plan.steps.0.template",
                code: "semantic",
                message: "This plan uses the template 'lab-de'. Ada Lovelace must give you access to it.",
            },
        ]);
    });

    it("accepts a plan of a catalog with no pin, because its published versions never change", async () => {
        const { pin: _pin, ...immutable } = createInMemoryTemplateCatalog([makeTemplate("lab-de", "DE")]);
        expect(await validateCustomTemplates(planWith("custom/lab-de@2"), immutable)).toEqual([]);
        await pinCustomTemplates(planWith("custom/lab-de@2"), immutable);
    });
});

describe("SkeletonStep method identity", () => {
    it("carries method id and label on skeleton steps", () => {
        const skeleton = buildPlanSkeleton({
            match: "applicable",
            snapshot: { date: "2026-01-01", digest: "sha256:abc" },
            procedure: [
                {
                    step: "differential_expression",
                    method: { id: "M-0001", label: "DESeq2" },
                    template: "tpl-deseq2-two-group@1.0.0",
                    rules: ["R-0001@abcd"],
                    parameters: [],
                },
            ],
            claims: [],
            flags: [],
            uncovered: [],
        });
        expect(skeleton[0]?.method).toEqual({ id: "M-0001", label: "DESeq2" });
        expect(skeleton[0]?.template).toBe("tpl-deseq2-two-group@1.0.0");
    });
});
