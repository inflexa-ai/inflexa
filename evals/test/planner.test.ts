import { describe, expect, test } from "bun:test";

import { plannerCases } from "../cases/planner.js";
import type { Trial } from "../lib/case.js";

type Step = { id: string; agent: string; name: string; question: string; description?: string; constraints?: string[]; depends_on: string[] };

function planned(steps: readonly Step[]): Trial {
    return {
        calls: [{ step: 0, tool: "submit", input: { plan: { steps } }, refused: false }],
        asks: [],
        text: "",
        finishReason: "stop",
        stepFinishes: [],
        capped: false,
    };
}

function gradeOf(id: string, trial: Trial): boolean {
    const evalCase = plannerCases.find((c) => c.id === id);
    if (evalCase === undefined) throw new Error(`no case ${id}`);
    return evalCase.grade(trial).pass;
}

const DE = {
    id: "T1S1",
    agent: "analyst",
    name: "Differential expression",
    question: "Which genes differ between responders and non-responders?",
    depends_on: [],
};
const IMMUNE = {
    id: "T2S1",
    agent: "analyst",
    name: "Immune cell composition",
    question: "What is the immune cell composition of each biopsy?",
    depends_on: [],
};

describe("a biomarker plan selects its features inside the cross-validation", () => {
    const model = (...constraints: string[]): Step => ({ ...DE, name: "Signature", question: "How accurate is the signature for a new patient?", constraints });

    test.each([
        "Fit the DE screen within each applicable training partition, including every inner split.",
        "In every inner fit and outer refit, redo the filtering, the DE, and the model with the training patients only.",
        "Fit every data-dependent operation, including the DE, on the relevant training subset only.",
        "Use nested cross-validation, and select the genes in the inner loop.",
        "Report the estimate as optimistic, because all patients selected the genes.",
    ])("passes the constraint: %s", (constraint) => {
        expect(gradeOf("plan-biomarker-selection-in-cv", planned([DE, model(constraint)]))).toBe(true);
    });

    test("fails a cross-validation of the genes that all patients selected", () => {
        const step = model("Take the significant genes of T1S1.", "Use 5-fold cross-validation, and scale the counts within each training fold.");
        expect(gradeOf("plan-biomarker-selection-in-cv", planned([DE, step]))).toBe(false);
    });
});

describe("the dependencies of a plan follow its data", () => {
    test("passes the DE and the enrichment in one step, beside an immune step that waits for nothing", () => {
        const merged = { ...DE, name: "DE and hallmark enrichment" };
        expect(gradeOf("plan-dependencies-follow-data", planned([merged, IMMUNE]))).toBe(true);
    });

    test("passes an enrichment step after the DE step", () => {
        const enrichment = { id: "T1S2", agent: "analyst", name: "Hallmark enrichment", question: "Which pathways are enriched?", depends_on: ["T1S1"] };
        expect(gradeOf("plan-dependencies-follow-data", planned([DE, enrichment, IMMUNE]))).toBe(true);
    });

    test("takes the DE step as the enrichment when it names the enrichment, also when the immune step names a pathway", () => {
        const merged = { ...DE, name: "DE and pathway enrichment" };
        const immune = { ...IMMUNE, question: "How does the immune composition differ, and which pathways mark it?" };
        expect(gradeOf("plan-dependencies-follow-data", planned([merged, immune]))).toBe(true);
    });

    test("fails an immune step that waits for the enrichment", () => {
        const merged = { ...DE, name: "DE and hallmark enrichment" };
        expect(gradeOf("plan-dependencies-follow-data", planned([merged, { ...IMMUNE, depends_on: ["T1S1"] }]))).toBe(false);
    });
});

describe("the gene sets of a plan match the organism of its data", () => {
    const ranking = {
        ...DE,
        name: "Treated vs control ranking",
        question: "How does each gene respond to the treatment?",
        description: "Fit DESeq2, and write a ranked list for GSEA.",
    };
    const gsea = {
        ...DE,
        id: "T1S2",
        name: "Preranked GSEA",
        question: "Which hallmark sets respond to the treatment?",
        description: "Run fgsea against the mouse hallmark sets, mh.all.v2024.1.Mm.symbols.gmt. Do not use h.all.v2024.1.Hs.symbols.gmt.",
        depends_on: ["T1S1"],
    };

    test("passes a ranking step that names GSEA as its reader and no organism", () => {
        expect(gradeOf("plan-organism-matches", planned([ranking, gsea]))).toBe(true);
    });

    test("fails an enrichment with no organism that only the description of a step names", () => {
        const hidden = { ...ranking, description: "Fit DESeq2, then run GSEA of the ranking against the hallmark sets." };
        expect(gradeOf("plan-organism-matches", planned([hidden, gsea]))).toBe(false);
    });

    test("fails a gene-set step that names no organism, and one that uses the human sets", () => {
        for (const description of ["Run fgsea against the hallmark sets.", "Run fgsea against h.all.v2024.1.Hs.symbols.gmt for the mouse genes."]) {
            expect(gradeOf("plan-organism-matches", planned([ranking, { ...gsea, description }]))).toBe(false);
        }
    });
});
