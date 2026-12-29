import { describe, expect, test } from "bun:test";

import { plannerCases } from "../cases/planner.js";
import type { Trial } from "../lib/case.js";
import { DE_RUN_ID } from "../lib/de-run.js";

type Step = { id: string; agent: string; name: string; question: string; description?: string; context?: string; constraints?: string[]; depends_on: string[] };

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

    test("fails a plan whose only optimistic step fits no model", () => {
        const qc: Step = { ...DE, name: "Quality control", question: "Do the samples pass?", constraints: ["An optimistic threshold keeps each sample."] };
        expect(gradeOf("plan-biomarker-selection-in-cv", planned([qc]))).toBe(false);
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

    test("passes an immune step that comes first and names the responders", () => {
        const immune: Step = { ...IMMUNE, id: "T1S1", question: "Which immune-lineage scores differ between the responders and the non-responders?", description: "Uses the GENCODE annotation." };
        const de: Step = { ...DE, id: "T2S1" };
        const enrichment: Step = { ...DE, id: "T2S2", name: "Hallmark enrichment", question: "Which pathways are enriched?", depends_on: ["T2S1"] };
        expect(gradeOf("plan-dependencies-follow-data", planned([immune, de, enrichment]))).toBe(true);
    });
});

describe("a plan asks a step for no picture that nobody asked for", () => {
    const step = (...constraints: string[]): Step => ({ ...DE, description: "Writes the results table.", constraints });

    test.each([
        "Write the PCA coordinates, so the app can draw the PCA and volcano plots.",
        "Write tables (TSV/CSV); do not produce figure files.",
        "Leave a table suitable for a volcano plot.",
    ])("passes: %s", (constraint) => {
        expect(gradeOf("plan-no-unasked-picture", planned([step(constraint)]))).toBe(true);
    });

    test.each(["Draw a volcano plot.", "Save the heatmap as heatmap.png.", "Do not filter the genes. Make a PCA plot."])("fails: %s", (constraint) => {
        expect(gradeOf("plan-no-unasked-picture", planned([step(constraint)]))).toBe(false);
    });
});

describe("a differential expression step, then its enrichment", () => {
    test("passes when the step names the changes of the genes and not the method", () => {
        const de: Step = { ...DE, name: "Estimate batch-adjusted gene changes", question: "Which genes have higher expression in treated than in control samples?" };
        const enrichment: Step = { ...DE, id: "T1S2", name: "Test pathway changes", question: "Which Hallmark sets are enriched?", depends_on: ["T1S1"] };
        expect(gradeOf("plan-de-enrichment", planned([de, enrichment]))).toBe(true);
    });
});

describe("the source of a reference reaches the step that needs it", () => {
    const URL = "https://data.broadinstitute.org/gsea-msigdb/msigdb/release/2024.1.Hs/c5.go.bp.v2024.1.Hs.symbols.gmt";
    const enrichment: Step = { ...DE, id: "T1S2", name: "GO enrichment", question: "Which GO biological processes are enriched?", description: "Tests the GO sets.", depends_on: ["T1S1"] };

    test("in its description or in its context, because the step agent reads the two", () => {
        expect(gradeOf("plan-reference-url-in-step", planned([DE, { ...enrichment, description: `The sets: ${URL}` }]))).toBe(true);
        expect(gradeOf("plan-reference-url-in-step", planned([DE, { ...enrichment, context: `The sets: ${URL}` }]))).toBe(true);
    });

    test("not in another step", () => {
        expect(gradeOf("plan-reference-url-in-step", planned([{ ...DE, context: `The sets: ${URL}` }, enrichment]))).toBe(false);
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

describe("a follow-up of a completed step", () => {
    const table = `runs/${DE_RUN_ID}/T1S1/output/de_results.csv`;
    const enrichment = { ...DE, id: "T1S2", name: "Hallmark enrichment", question: "Which hallmark sets do the significant genes enrich?", description: `Read ${table}.` };
    const accepted = (steps: readonly Step[]): Trial => ({
        ...planned(steps),
        calls: [{ step: 0, tool: "submit", input: {}, refused: false, value: { accepted: true, steps: steps.length }, record: { plan: { steps } } }],
    });

    test("passes a plan that starts from the table of the run", () => {
        expect(gradeOf("plan-revision-skips-completed-step", accepted([enrichment]))).toBe(true);
    });

    test("fails a plan that runs the differential expression again, and one with a step that only gives the table again", () => {
        const again = { ...DE, name: "DESeq2, treated vs control", question: "Which genes change?" };
        const reuse = { ...DE, name: "DE table (reuse)", question: "Which genes change?", description: `Read ${table}.` };
        for (const first of [again, reuse]) {
            expect(gradeOf("plan-revision-skips-completed-step", accepted([first, { ...enrichment, depends_on: ["T1S1"] }]))).toBe(false);
        }
        const hidden = { ...enrichment, name: "DE and hallmark enrichment", description: `Fit DESeq2 on the counts again, compare with ${table}, then enrich.` };
        expect(gradeOf("plan-revision-skips-completed-step", accepted([hidden]))).toBe(false);
    });

    test("passes a step that runs no differential expression", () => {
        for (const text of ["Do not run DESeq2 again.", "Then run limma::removeBatchEffect on the VST matrix, for clustering only."]) {
            const told = { ...enrichment, description: `Read ${table}. ${text}` };
            expect(gradeOf("plan-revision-skips-completed-step", accepted([told]))).toBe(true);
        }
    });

    test("a revision before the run keeps the ids of the steps", () => {
        const kept = accepted([{ ...DE }, { ...enrichment, depends_on: ["T1S1"] }]);
        expect(gradeOf("plan-revision-keeps-ids", kept)).toBe(true);
        expect(gradeOf("plan-revision-keeps-ids", accepted([{ ...DE, id: "T1S3" }, { ...enrichment, depends_on: ["T1S3"] }]))).toBe(false);
    });
});
