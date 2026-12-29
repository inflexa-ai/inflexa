import { describe, expect, it } from "bun:test";

import type { PlanRecord } from "../../state/index.js";
import { planCardOf, planPartOf } from "../card-builders.js";

function planDocument(title?: string) {
    return {
        title,
        analytical_narrative: "why",
        created_at: "2026-10-01T00:00:00.000Z",
        steps: [
            {
                id: "T1S1",
                name: "Normalize",
                track: "1",
                step_type: "analysis",
                question: "Which genes change?",
                acceptance_criteria: ["A counts table exists"],
                depends_on: [],
                status: "pending",
                maxSteps: 10,
                agent: "rna-seq",
            },
        ],
    };
}

function recordOf(overrides: Partial<PlanRecord> = {}): PlanRecord {
    return {
        planId: "pln-0000000b",
        plan: planDocument("Differential expression"),
        parentPlanId: null,
        supersededBy: null,
        createdAt: "2026-10-02T00:00:00.000Z",
        ...overrides,
    };
}

describe("planCardOf", () => {
    it("sets parentPlanId on the card of a revision", () => {
        expect(planCardOf(recordOf({ parentPlanId: "pln-0000000a" }))?.parentPlanId).toBe("pln-0000000a");
    });

    it("omits the parentPlanId key on the card of a first plan", () => {
        expect(planCardOf(recordOf())).not.toHaveProperty("parentPlanId");
    });

    it("lets a title override the plan title", () => {
        expect(planCardOf(recordOf())?.title).toBe("Differential expression");
    });

    it("gives null for a document that does not parse", () => {
        expect(planCardOf(recordOf({ plan: { steps: "no" } }))).toBeNull();
    });

    it("carries the claim views of the stored plan with the keys of the part, and no claims key for a plan with none", () => {
        const plan = {
            ...planDocument("Differential expression"),
            claims: [
                {
                    id: "R-0028@d560",
                    snapshot: "sha256:71ac",
                    rule: "R-0028",
                    title: "Use the QL F-test",
                    statement: "s",
                    strength: "consensus",
                    severity: "info",
                    evidence: [{ doi: "10.1093/bioinformatics/btw014", title: "edgeR QL", year: 2016, direction: "supports" }],
                    license: "CC-BY-4.0",
                },
            ],
        };

        const card = planCardOf(recordOf({ plan }));

        expect(card?.claims).toEqual([
            {
                id: "R-0028@d560",
                snapshot: "sha256:71ac",
                title: "Use the QL F-test",
                statement: "s",
                strength: "consensus",
                evidence: [{ doi: "10.1093/bioinformatics/btw014", title: "edgeR QL", year: 2016 }],
            },
        ]);
        expect(planPartOf(recordOf({ plan }))?.claims).toEqual(card?.claims);
        expect(planCardOf(recordOf())).not.toHaveProperty("claims");
    });
});

describe("planPartOf", () => {
    it("gives the data-plan part of a stored revision", () => {
        const part = planPartOf(recordOf({ parentPlanId: "pln-0000000a" }));

        expect(part?.type).toBe("data-plan");
        expect(part?.planId).toBe("pln-0000000b");
        expect(part?.parentPlanId).toBe("pln-0000000a");
        expect(part?.title).toBe("Differential expression");
        expect(part?.steps?.map((step) => step.id)).toEqual(["T1S1"]);
    });

    it("keeps the settings and the departures of a grounded step", () => {
        const grounding = {
            status: "grounded",
            snapshot: "sha256:71ac",
            claims: ["R-0001@e7d0"],
            settings: [{ step: "qc_sample_structure", name: "n_top_genes_pca", value: 500 }],
            departures: [{ rule: "R-0001@e7d0", setting: "n_top_genes_pca", value: 364, reason: "the panel holds 364 targets" }],
            reason: "PCA per R-0001@e7d0",
        };
        const document = planDocument();
        const plan = { ...document, steps: document.steps.map((step) => ({ ...step, grounding })) };

        expect(planPartOf(recordOf({ plan }))?.steps?.[0]?.grounding).toEqual(grounding);
    });

    it("names the kind of each step: a template step, and an open step also when its grounding names a template", () => {
        const grounding = { status: "grounded", snapshot: "sha256:71ac", claims: ["R-0001@e7d0"], template: "tpl-qc-eda@1.4.0", reason: "QC per R-0001@e7d0" };
        const document = planDocument();
        const [first] = document.steps;
        if (first === undefined) throw new Error("the plan document has no step");
        const plan = {
            ...document,
            steps: [
                { ...first, id: "T1S1", kind: "template", grounding },
                { ...first, id: "T1S2", grounding },
                { ...first, id: "T1S3" },
            ],
        };

        expect(planPartOf(recordOf({ plan }))?.steps?.map((step) => [step.id, step.kind])).toEqual([
            ["T1S1", "template"],
            ["T1S2", "open"],
            ["T1S3", "open"],
        ]);
    });

    it("gives null for a document that does not parse", () => {
        expect(planPartOf(recordOf({ plan: { steps: "no" } }))).toBeNull();
    });

    it("gives null when the part schema refuses the part", () => {
        expect(planPartOf(recordOf({ planId: "not-a-plan-id" }))).toBeNull();
    });
});
