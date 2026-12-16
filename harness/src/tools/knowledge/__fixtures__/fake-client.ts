/**
 * Test-only `KnowledgeClient` with canned answers. Not a `*.test.ts` file, so
 * the test runner ignores it; imported by the knowledge tool unit tests.
 *
 * Each recommend answer keeps the invariant of the service: the `claims`
 * array holds one view per rule the procedure references (the step rules,
 * the flags, and the rules of the alternatives), in that order.
 */

import type {
    CheckResponse,
    DraftedStep,
    FarmPackage,
    KnowledgeClient,
    KnowledgeSituation,
    RecommendResponse,
    RenderResponse,
    KnowledgePreferences,
    RenderCallOptions,
    TemplateContract,
} from "../client.js";

export const SNAPSHOT = { date: "2026-09-04", digest: "sha256:71ac0000000000000000000000000000000000000000000000000000000000ab" };

const DE_METHOD = { id: "M-0001", label: "Count-model Wald test with effect shrinkage" };
const QC_STEP = {
    step: "qc_sample_structure",
    method: { id: "M-0006", label: "Sample structure check" },
    template: "tpl-qc-eda@1.0.0",
    rules: ["R-0033@1a2b"],
};

function claim(id: string, statement: string): RecommendResponse["claims"][number] {
    const rule = id.split("@")[0] ?? id;
    return {
        id,
        rule,
        title: `The title of ${rule}`,
        statement,
        strength: "consensus",
        severity: "info",
        evidence: [{ doi: "10.1261/rna.053959.115", title: "How many biological replicates", year: 2016, direction: "supports" }],
        license: "CC-BY-4.0",
    };
}

/** A two-group answer: QC, a multiple-testing step with a parameter conflict, the DESeq2 test, and a flagged enrichment. */
export function recommendAnswer(): RecommendResponse {
    return {
        match: "applicable",
        snapshot: SNAPSHOT,
        procedure: [
            QC_STEP,
            {
                step: "differential_expression",
                method: DE_METHOD,
                package: { name: "DESeq2", track: "bioconductor" },
                template: "tpl-deseq2-two-group@1.0.0",
                rules: ["R-0001@e7d0"],
                parameters: [{ name: "alpha", value: 0.05, default_source: "doi:10.1186/s13059-014-0550-8", rule: "R-0001@e7d0" }],
                alternatives: [{ method: "M-0003", label: "Alternative count-model F-test", when: "robustness", rules: ["R-0001@e7d0"] }],
            },
            {
                step: "multiple_testing",
                method: { id: "M-0012", label: "Step-up adjustment of the p-values" },
                rules: ["R-0010@2b3c", "R-0166@4d5e"],
                conflicts: [
                    {
                        parameter: "independent_filtering",
                        entries: [
                            { rule: "R-0010@2b3c", value: true },
                            { rule: "R-0166@4d5e", value: false },
                        ],
                    },
                ],
            },
            {
                step: "enrichment",
                method: { id: "M-0010", label: "Preranked set test on the test statistic" },
                package: { name: "fgsea", track: "bioconductor" },
                template: "tpl-fgsea-preranked@1.0.0",
                rules: ["R-0107@0a1b"],
                parameters: [{ name: "gene_set_collection", value: "msigdb_hallmark_human" }],
                flags: [{ rule: "R-0103@c0de", severity: "warn", message: "Few DE genes: ORA has no power." }],
            },
        ],
        uncovered: ["report"],
        flags: [],
        claims: [
            claim("R-0033@1a2b", "Inspect the sample structure before the model."),
            claim("R-0001@e7d0", "With 2 to 11 replicates use DESeq2 Wald or edgeR QL."),
            claim("R-0010@2b3c", "Adjust the p-values with Benjamini-Hochberg at alpha 0.05."),
            claim("R-0166@4d5e", "Under the DESeq2 test, the independent filtering of the results follows the test."),
            claim("R-0107@0a1b", "Rank every tested gene by the Wald statistic for a preranked GSEA."),
            claim("R-0103@c0de", "An over-representation analysis on few DE genes has no power."),
        ],
    };
}

/** A Python preference on per-sample pathway scores: the template is a declared substitute of the method of record. */
export function substitutionAnswer(): RecommendResponse {
    return {
        match: "applicable",
        snapshot: SNAPSHOT,
        procedure: [
            { ...QC_STEP, template: "tpl-qc-python@1.0.0" },
            {
                step: "enrichment",
                method: { id: "M-0059", label: "Per-sample activity scores with a two-sample test" },
                package: { name: "decoupler", track: "python" },
                template: "tpl-decoupler-scores@1.0.0",
                rules: ["R-0102@9c0d"],
                parameters: [{ name: "gene_set_collection", value: "msigdb_hallmark_human" }],
                substitution: { for: "M-0034", label: "Per-sample set scores with a linear model", template: "tpl-decoupler-scores@1.0.0" },
            },
        ],
        uncovered: ["report"],
        flags: [],
        claims: [
            claim("R-0033@1a2b", "Inspect the sample structure before the model."),
            claim("R-0102@9c0d", "Score each sample per set, then test the scores with the design of the gene-level model."),
        ],
    };
}

/** A Python preference on a paired design: no Python template honors the pairing, thus the step keeps the R template and reports the limit. */
export function limitAnswer(): RecommendResponse {
    return {
        match: "applicable",
        snapshot: SNAPSHOT,
        procedure: [
            { ...QC_STEP, template: "tpl-qc-python@1.0.0" },
            {
                step: "differential_expression",
                method: DE_METHOD,
                package: { name: "DESeq2", track: "bioconductor" },
                template: "tpl-deseq2-blocked@1.0.0",
                rules: ["R-0011@3d4e"],
                limit: {
                    requested_language: "python",
                    reason: "no Python template of M-0001 honors pairing",
                    skipped: [{ template: "tpl-pydeseq2-two-group@1.0.0", missing: ["pairing"] }],
                },
            },
        ],
        uncovered: ["report"],
        flags: [],
        claims: [
            claim("R-0033@1a2b", "Inspect the sample structure before the model."),
            claim("R-0011@3d4e", "A paired design puts the subject in the design as a block."),
        ],
    };
}

/** A clean check whose drafted shrinkage step no rule covers. */
export function notAssessedCheckAnswer(): CheckResponse {
    return {
        ok: true,
        snapshot: SNAPSHOT,
        violations: [],
        warnings: [],
        not_assessed: [
            {
                step_type: "shrink_lfc",
                reason: "no_rule",
                message: "No rule of the snapshot covers shrink_lfc in this situation. The check did not assess it.",
            },
        ],
    };
}

/** A clean check of a drafted enrichment step that the walk of the question does not hold: the entry names the request that adds the step. */
export function outsideWalkCheckAnswer(): CheckResponse {
    return {
        ok: true,
        snapshot: SNAPSHOT,
        violations: [],
        warnings: [],
        not_assessed: [],
        outside_walk: [
            {
                step_type: "enrichment",
                extra_analysis: "enrichment",
                message:
                    "The walk of the question differential_expression holds no enrichment step, thus the recommend answer of this situation holds no claim of it. " +
                    'A recommend request of the same situation with extra_analyses: ["enrichment"] adds the step to the walk, and its answer holds the claims and the script that the rules give for the step.',
            },
        ],
    };
}

/** The marked render of the two-group template: the count path is a local slot, thus the service leaves its marker. */
export function renderAnswer(): RenderResponse {
    return {
        ok: true,
        snapshot: SNAPSHOT,
        template: { id: "tpl-deseq2-two-group", version: "1.0.0", label: "Two-group count model", method: DE_METHOD, language: "R" },
        script: 'COUNTS <- {{counts_path}}  # [adaptable: counts_path]\nmessage("hello")\n',
        slots: [{ name: "counts_path", source: "local", adaptable: true, lines: [1] }],
        local_slots: ["counts_path"],
        environment: { match: "exact" },
        syntax: { status: "ok" },
        outputs: [{ name: "results", path: "output/de_results.csv" }],
    };
}

/** A render of a declared substitute: the template object names the substitute as its method and the method of record beside it. */
export function substituteRenderAnswer(): RenderResponse {
    const method = { id: "M-0059", label: "Per-sample activity scores with a two-sample test" };
    const substitute_for = { id: "M-0034", label: "Per-sample set scores with a linear model" };
    return {
        ...renderAnswer(),
        template: { id: "tpl-decoupler-scores", version: "1.0.0", label: "decoupler pathway scores", method, substitute_for, language: "python" },
        script: 'SCORES = {{counts_path}}  # [adaptable: counts_path]\nprint("hello")\n',
    };
}

/**
 * The contract of the two-group template that `renderAnswer` renders. The
 * adaptable slots cover an enum (`lfc_shrink`), a pattern (`design`), a
 * sourced default (`min_count`), a required slot without a default
 * (`counts_path`, where an absent `required` means required), and an optional
 * slot without a default (`min_samples`). `alpha` is the one pinned slot.
 */
export function contractAnswer(): TemplateContract {
    return {
        id: "tpl-deseq2-two-group",
        version: "1.0.0",
        label: "Two-group count model",
        method: DE_METHOD.id,
        language: "R",
        parameters: [
            { name: "counts_path", type: "string", description: "The count table file.", adaptable: true, local: true },
            { name: "metadata_path", type: "string", description: "The sample table file.", adaptable: true, local: true, required: false },
            {
                name: "condition_column",
                type: "string",
                description: "The sample table column with the contrast.",
                adaptable: true,
                local: true,
                required: false,
            },
            {
                name: "design",
                type: "formula",
                description: "The model formula of the test.",
                adaptable: true,
                default: "~ condition",
                default_source: "doi:10.1186/s13059-014-0550-8",
                pattern: "condition\\s*$",
            },
            {
                name: "min_count",
                type: "integer",
                description: "The count floor of the gene filter.",
                adaptable: true,
                default: 10,
                default_source: "doi:10.12688/f1000research.7035.1",
                minimum: 0,
            },
            {
                name: "min_samples",
                type: "integer",
                description: "The sample floor of the gene filter. Absent, the script picks a value.",
                adaptable: true,
                required: false,
                minimum: 1,
            },
            {
                name: "alpha",
                type: "number",
                description: "The significance cutoff of the test.",
                adaptable: false,
                default: 0.05,
                default_source: "vignette:example-package/1.0.0#the-cutoff",
            },
            {
                name: "lfc_shrink",
                type: "string",
                description: "The shrinkage method of the effect size.",
                adaptable: true,
                default: "apeglm",
                default_source: "doi:10.1093/bioinformatics/bty895",
                enum: ["apeglm", "ashr", "none"],
            },
            { name: "covariates", type: "string_list", description: "The covariate terms of the design, as a list.", adaptable: true, required: false },
        ],
        inputs: [
            { name: "counts", path: "{{counts_path}}", description: "Gene by sample integer counts, CSV." },
            { name: "metadata", path: "{{metadata_path}}", description: "The sample table, one row per sample, CSV." },
        ],
        outputs: [{ name: "results", path: "output/de_results.csv", description: "One row per tested gene." }],
    };
}

export type FakeCalls = {
    readonly recommend: { situation: KnowledgeSituation; preferences?: KnowledgePreferences; expected_snapshot?: string }[];
    readonly check: {
        situation: KnowledgeSituation;
        steps: readonly DraftedStep[];
        preferences?: KnowledgePreferences;
        expected_snapshot?: string;
    }[];
    readonly render: { template: string; slots: Readonly<Record<string, unknown>>; farm?: readonly FarmPackage[]; options?: RenderCallOptions }[];
    readonly contract: { template: string }[];
};

export function fakeKnowledgeClient(
    answers: Partial<{
        recommend: Awaited<ReturnType<KnowledgeClient["recommend"]>>;
        check: Awaited<ReturnType<KnowledgeClient["check"]>>;
        render: Awaited<ReturnType<KnowledgeClient["render"]>>;
        contract: Awaited<ReturnType<KnowledgeClient["contract"]>>;
    }> = {},
): { client: KnowledgeClient; calls: FakeCalls } {
    const calls: FakeCalls = { recommend: [], check: [], render: [], contract: [] };
    const checkAnswer: CheckResponse = { ok: true, snapshot: SNAPSHOT, violations: [], warnings: [], not_assessed: [] };
    const client: KnowledgeClient = {
        recommend(situation, _responseFormat, preferences, expectedSnapshot) {
            calls.recommend.push({ situation, preferences, expected_snapshot: expectedSnapshot });
            return Promise.resolve(answers.recommend ?? recommendAnswer());
        },
        check(situation, steps, expectedSnapshot, preferences) {
            calls.check.push({ situation, steps, preferences, expected_snapshot: expectedSnapshot });
            return Promise.resolve(answers.check ?? checkAnswer);
        },
        render(template, slots, farm, options) {
            calls.render.push({ template, slots, farm, options });
            return Promise.resolve(answers.render ?? renderAnswer());
        },
        contract(template) {
            calls.contract.push({ template });
            return Promise.resolve(answers.contract ?? contractAnswer());
        },
    };
    return { client, calls };
}
