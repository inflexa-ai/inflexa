import { describe, expect, it } from "bun:test";
import { isLowerHexOfLength } from "../../lib/test/text-shapes.js";

import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { PlanRecord } from "../../state/index.js";
import { buildPresentationCardData, planCardOf, planPartOf } from "../card-builders.js";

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
        expect(planCardOf(recordOf(), "Shown")?.title).toBe("Shown");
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

describe("buildPresentationCardData", () => {
    it("normalizes an echart spec: strips the duplicate title, places the legend, injects grid + toolbox", () => {
        const card = buildPresentationCardData({
            kind: "echart",
            title: "DE Genes",
            spec: {
                title: { text: "DE Genes", subtext: "padj < 0.05" },
                xAxis: { type: "category", data: ["a", "b"] },
                yAxis: { type: "value" },
                series: [{ type: "bar" }],
            },
        });
        if (card === null) throw new Error("the card is absent");

        const spec = parseUnknownRecord(card.content.spec);
        if (spec === undefined) throw new Error("expected the card content record");
        expect("title" in spec).toBe(false);
        expect(spec.legend).toEqual({ show: false });
        expect(spec.grid).toEqual({ top: "8%", bottom: "20%", left: "10%", right: "5%" });
        expect(spec.toolbox).toEqual({ right: 0, top: 0, feature: { saveAsImage: { type: "png", name: "de-genes" } } });
    });

    it("keys the id off the raw input, so normalization never moves a card's identity", () => {
        const input = { kind: "echart", title: "T", spec: { title: { text: "dup" }, series: [{ type: "line" }] } };
        const a = buildPresentationCardData(input);
        const b = buildPresentationCardData(structuredClone(input));
        if (b === null) throw new Error("the card is absent");

        expect(a?.id).toBe(b.id);
        const cardId = a?.id;
        expect(cardId !== undefined && cardId.startsWith("pres-") && isLowerHexOfLength(cardId.slice(5), 16)).toBe(true);
    });

    it("carries a non-echart kind through untouched", () => {
        const card = buildPresentationCardData({ kind: "markdown", title: "Findings", body: "## Hello" });
        expect(card?.content).toEqual({ kind: "markdown", body: "## Hello" });
    });

    it("gives two charts with one title and different options two ids", () => {
        const idOf = (type: string) => buildPresentationCardData({ kind: "echart", title: "T", spec: { series: [{ type }] } })?.id;
        expect(idOf("bar")).toBe(idOf("bar"));
        expect(idOf("bar")).not.toBe(idOf("line"));
    });

    it("gives one id for each order of the top-level members", () => {
        const id = buildPresentationCardData({ kind: "markdown", title: "T", body: "b" })?.id;
        expect(buildPresentationCardData({ body: "b", title: "T", kind: "markdown" })?.id).toBe(id);
        expect(buildPresentationCardData({ body: "b", title: "T", kind: "markdown", caption: undefined })?.id).toBe(id);
    });
});

describe("buildPresentationCardData — structure", () => {
    const url = "https://alphafold.ebi.ac.uk/files/AF-P38398-F1-model_v6.cif";

    it("normalizes an admitted AlphaFold URL into the derived source fields", () => {
        const card = buildPresentationCardData({ kind: "structure", title: "BRCA1", url });
        expect(card?.title).toBe("BRCA1");
        expect(card?.content).toEqual({ kind: "structure", format: "mmcif", url, provider: "alphafold", accession: "P38398", version: 6 });
    });

    it("refuses a URL that the grammar does not admit", () => {
        expect(buildPresentationCardData({ kind: "structure", url: "https://example.org/model.pdb" })).toBeNull();
        expect(buildPresentationCardData({ kind: "structure" })).toBeNull();
    });

    it("does not let a stray field of the flat tool input ride along", () => {
        const card = buildPresentationCardData({ kind: "structure", url, body: "## stray", spec: { series: [] } });
        expect(Object.keys(card?.content ?? {}).sort()).toEqual(["accession", "format", "kind", "provider", "url", "version"]);
    });

    it("gives equal cards for equal input", () => {
        const input = { kind: "structure", title: "BRCA1", url };
        const a = buildPresentationCardData(input);
        const b = buildPresentationCardData(structuredClone(input));
        expect(a).toEqual(b);
        const cardId = a?.id;
        expect(cardId !== undefined && cardId.startsWith("pres-") && isLowerHexOfLength(cardId.slice(5), 16)).toBe(true);
    });
});
