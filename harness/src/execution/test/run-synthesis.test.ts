/**
 * Unit tests for the synthesis of a run.
 *
 * Covers two layers:
 *   1. The checks of a submitted synthesis — `checkSynthesis` gives back the semantic issues, and the method sources of
 *      the run decide each method reference. The PMID record of the lookups (`pmidsIn`).
 *   2. Disk + persistence helpers — `loadStepSummariesFromDisk` reads from the on-disk layout, `persistSynthesis`
 *      writes the JSON, and `buildRunSynthesisPart` emits the chat data part shape.
 *
 * The `submit` and the `report` of the run agent, which run these checks, are in `agents/test/run-agent.test.ts`.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import {
    buildRunSynthesisPart,
    checkSynthesis,
    formatSynthesisEmbeddingText,
    loadStepSummariesFromDisk,
    methodSourcesBlock,
    methodSourcesOf,
    persistSynthesis,
    pmidsIn,
    readRunSynthesis,
} from "../run-synthesis.js";
import { flattenDataPart } from "../../contracts/chat-frame.js";
import { RunSynthesisPartSchema } from "../../contracts/schemas/chat-parts.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { RunSynthesis, SynthesisDraft } from "../../schemas/run-synthesis.js";
import { presentAt } from "../../lib/present.js";
import type { RunStepMethods } from "../run-methods.js";

const RUN_ID = "run-001";

/**
 * A valid synthesis payload that satisfies both the Zod schema and the
 * semantic checks (stepId in known set, theme references match findings,
 * keyReferences cited by findings, PMIDs numeric). The model never types the
 * run id, thus the payload has none.
 */
function validSynthesisPayload(): SynthesisDraft {
    return {
        overview: "A test run analyzed gene expression in T-cells.",
        conclusions: "The analysis establishes a novel signature.",
        findings: [
            {
                stepId: "T1S1",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated in stimulated cells.",
                confidence: "high",
                noveltyStatus: "confirmed",
                literatureInterpretation: "Consistent with prior reports.",
                references: [
                    {
                        pmid: "12345678",
                        citation: "Smith 2020",
                        relevance: "directly supports",
                        concordance: "supports",
                    },
                ],
            },
        ],
        themes: [
            {
                name: "Regulatory T-cell program",
                findings: [{ stepId: "T1S1", title: "Upregulation of FOXP3" }],
                narrative: "FOXP3 expression marks the regulatory program.",
            },
        ],
        limitations: ["Single cohort; n=24."],
        keyReferences: [
            {
                pmid: "12345678",
                citation: "Smith 2020",
                description: "Established FOXP3 as the master regulator.",
            },
        ],
    };
}

/** A synthesis with an unknown stepId: schema-valid, refused by the semantic checks. */
function unknownStepPayload(): SynthesisDraft {
    const bad = validSynthesisPayload();
    presentAt(bad.findings, 0).stepId = "T9S9";
    return bad;
}

/** The PMID that the valid payload cites. */
const CITED_PMID = "12345678";

/** The methods of step T1S1: one DOI and one PubMed id from the claim views. */
const SOURCES = [
    { doi: "10.1093/Bioinformatics/btp616", title: "edgeR: a Bioconductor package", year: 2010 },
    { pmid: "27008025", title: "From reads to genes", year: 2016 },
    { url: "https://example.org", title: "A manual" },
];
// The display list of the methods holds the first source only: the check and the item read the full list.
const METHODS: RunStepMethods[] = [
    {
        stepId: "T1S1",
        methods: {
            grounding: "grounded" as const,
            templates: [{ id: "tpl-edger-ql", version: "1.8.0", label: "edgeR QL", method: { id: "M-0003", label: "edgeR quasi-likelihood F-test" } }],
            claims: [{ id: "R-0028@d560", title: "Use the QL F-test" }],
            sources: SOURCES.slice(0, 1),
            sourcesOmitted: 2,
        },
        sources: SOURCES,
    },
];

/** The issues of one synthesis against the summary of T1S1, the lookups, and the methods. */
function issuesOf(synthesis: SynthesisDraft, args: { readonly lookedUpPmids?: ReadonlySet<string>; readonly methods?: readonly RunStepMethods[] } = {}) {
    return checkSynthesis(synthesis, {
        knownStepIds: new Set(["T1S1"]),
        lookedUpPmids: args.lookedUpPmids ?? new Set(),
        methodSources: methodSourcesOf(args.methods ?? []),
    });
}

describe("checkSynthesis", () => {
    it("accepts a valid synthesis whose PMIDs a lookup returned", () => {
        expect(issuesOf(validSynthesisPayload(), { lookedUpPmids: new Set([CITED_PMID]) })).toEqual([]);
    });

    it("refuses an unknown stepId", () => {
        const issues = issuesOf(unknownStepPayload(), { lookedUpPmids: new Set([CITED_PMID]) });

        expect(issues.some((i) => i.code === "semantic" && i.message.includes("T9S9"))).toBe(true);
    });

    it("reports every semantic issue, in the order of the checks", () => {
        const bad = unknownStepPayload();
        presentAt(presentAt(bad.findings, 0).references, 0).pmid = "PMC1";
        presentAt(bad.keyReferences, 0).pmid = "PMC2";

        const issues = issuesOf(bad);

        expect(issues.every((i) => i.code === "semantic")).toBe(true);
        expect(issues.map((i) => i.path)).toEqual([
            "synthesis.findings[0].stepId",
            "synthesis.themes[0].findings[0]",
            "synthesis.keyReferences[0].pmid",
            "synthesis.findings[0].references[0].pmid",
            "synthesis.keyReferences[0].pmid",
        ]);
    });

    it("refuses a numeric PMID that no lookup of the run returned", () => {
        expect(issuesOf(validSynthesisPayload(), { lookedUpPmids: new Set(["99999999"]) }).map((i) => [i.path, i.message])).toEqual([
            ["synthesis.findings[0].references[0].pmid", `pmid "${CITED_PMID}" is in no lookup result of this run`],
            ["synthesis.keyReferences[0].pmid", `pmid "${CITED_PMID}" is in no lookup result of this run`],
        ]);
    });

    function withMethodReferences(...methodReferences: SynthesisDraft["methodReferences"] & object): SynthesisDraft {
        return { ...validSynthesisPayload(), methodReferences };
    }

    it("accepts a method reference to a method source of its step with no lookup, in any case of the DOI, also past the display list", () => {
        const synthesis = withMethodReferences(
            { stepId: "T1S1", source: "doi:10.1093/BIOINFORMATICS/BTP616", citation: "Robinson 2010", method: "edgeR quasi-likelihood F-test" },
            { stepId: "T1S1", source: "pmid:27008025", citation: "Chen 2016", method: "the filter of low counts" },
        );

        expect(issuesOf(synthesis, { lookedUpPmids: new Set([CITED_PMID]), methods: METHODS })).toEqual([]);
    });

    it("refuses a method reference to a source that the step does not list, and to a step with no method source", () => {
        const synthesis = withMethodReferences(
            { stepId: "T1S1", source: `pmid:${CITED_PMID}`, citation: "Smith 2020", method: "edgeR" },
            { stepId: "T1S1", source: "url:https://example.org", citation: "A manual", method: "edgeR" },
            { stepId: "T1S9", source: "pmid:27008025", citation: "Chen 2016", method: "edgeR" },
        );

        // A PMID that a lookup returned is not a method source: the check reads the methods, not the lookups.
        expect(issuesOf(synthesis, { lookedUpPmids: new Set([CITED_PMID]), methods: METHODS }).map((i) => i.path)).toEqual([
            "synthesis.methodReferences[0].source",
            "synthesis.methodReferences[1].source",
            "synthesis.methodReferences[2].stepId",
        ]);
    });

    it("lists the bounded method sources of each step, with each citation key and the count of the tail", () => {
        const block = methodSourcesBlock(METHODS);

        expect(block).toContain("## Method Sources");
        expect(block).toContain("### T1S1\n- Template `tpl-edger-ql@1.8.0`: method M-0003, edgeR quasi-likelihood F-test");
        expect(block).toContain("- `doi:10.1093/bioinformatics/btp616`: edgeR: a Bioconductor package (2010)");
        expect(block).toContain("- (+2 more sources in the claims of the step)");
        expect(block).not.toContain("pmid:27008025");
        expect(methodSourcesBlock([])).toBe("");
    });
});

describe("pmidsIn", () => {
    it("reads pmid and pmids keys at any depth", () => {
        const found = pmidsIn({ results: [{ pmid: "111" }, { pmid: 222 }], phenotypes: [{ pmids: ["333", "not-a-pmid"] }], notFound: ["444"] });
        expect([...found].sort()).toEqual(["111", "222", "333"]);
    });

    it("skips the request that a lookup gives back, thus an invented PMID that was only checked does not count", () => {
        const resolution = {
            input: { citation: "PMID 99999999" },
            normalized: { identifiers: { pmid: "99999999" } },
            sourceOutcomes: [{ records: [{ identifiers: { pmid: "12345678" } }] }],
        };
        expect([...pmidsIn(resolution)]).toEqual(["12345678"]);
    });
});

describe("loadStepSummariesFromDisk", () => {
    let tempDir = "";
    beforeAll(async () => {
        tempDir = await mkdtemp(join(tmpdir(), "cortex-synthesis-"));
        const stepDir = join(tempDir, "analysis-001", "runs", RUN_ID, "T1S1", "output");
        await mkdir(stepDir, { recursive: true });
        await writeFile(join(stepDir, "summary.md"), "## step one\n\nresults.");
        // Empty summary that should be filtered out:
        const emptyStepDir = join(tempDir, "analysis-001", "runs", RUN_ID, "T1S2", "output");
        await mkdir(emptyStepDir, { recursive: true });
        await writeFile(join(emptyStepDir, "summary.md"), "   \n");
    });
    afterAll(async () => {
        await rm(tempDir, { recursive: true, force: true });
    });

    it("reads non-empty summaries and skips missing/empty ones", async () => {
        const out = await loadStepSummariesFromDisk({
            workspaceRoot: join(tempDir, "analysis-001"),
            runId: RUN_ID,
            completedSteps: ["T1S1", "T1S2", "T1S3-missing"],
        });
        expect(out).toHaveLength(1);
        expect(presentAt(out, 0).stepId).toBe("T1S1");
        expect(presentAt(out, 0).markdown).toContain("step one");
    });
});

describe("persistSynthesis", () => {
    it("writes synthesis.json under the run directory", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "cortex-synthesis-"));
        try {
            const synthesis = {
                runId: RUN_ID,
                overview: "ov",
                conclusions: "cl",
                findings: [],
                themes: [],
                limitations: [],
                keyReferences: [],
            };
            const path = await persistSynthesis({
                workspaceRoot: join(tempDir, "analysis-001"),
                runId: RUN_ID,
                synthesis,
            });
            expect(path.endsWith("synthesis.json")).toBe(true);
            const written = parseUnknownRecord(parseJsonAs(await readFile(path, "utf8"), z.json()));
            expect(written?.runId).toBe(RUN_ID);
        } finally {
            await rm(tempDir, { recursive: true, force: true });
        }
    });
});

describe("buildRunSynthesisPart + formatSynthesisEmbeddingText", () => {
    it("emits a data-run-synthesis chat part with the synthesis fields", () => {
        const synthesis = {
            runId: RUN_ID,
            overview: "ov",
            conclusions: "cl",
            findings: [],
            themes: [],
            limitations: [],
            keyReferences: [],
        };
        const part = buildRunSynthesisPart(RUN_ID, synthesis);
        expect(part.type).toBe("data-run-synthesis");
        const data = parseUnknownRecord(part.data);
        expect(data?.id).toBe(`synthesis-${RUN_ID}`);
        expect(data?.runId).toBe(RUN_ID);
    });

    it("carries the method references of a synthesis in the part, and the part schema admits them", () => {
        const methodReferences = [{ stepId: "T1S2", source: "doi:10.1093/bioinformatics/btp616", citation: "Robinson 2010", method: "edgeR" }];
        const synthesis = { runId: RUN_ID, overview: "ov", conclusions: "cl", findings: [], themes: [], limitations: [], keyReferences: [], methodReferences };

        const part = RunSynthesisPartSchema.parse(flattenDataPart(buildRunSynthesisPart(RUN_ID, synthesis)));

        expect(part.methodReferences).toEqual(methodReferences);
    });

    it("formats the embedding text with the expected sections", () => {
        const text = formatSynthesisEmbeddingText({
            runId: RUN_ID,
            overview: "ov",
            conclusions: "cl",
            findings: [],
            themes: [],
            limitations: ["lim1"],
            keyReferences: [{ pmid: "1", citation: "c1", description: "d1" }],
        });
        expect(text).toContain("# Overview");
        expect(text).toContain("# Conclusions");
        expect(text).toContain("# Limitations");
        expect(text).toContain("# Key References");
        expect(text).toContain("PMID:1");
    });
});

describe("readRunSynthesis", () => {
    let root: string;

    beforeAll(async () => {
        root = await mkdtemp(join(tmpdir(), "cortex-read-synthesis-"));
    });
    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    const synthesis: RunSynthesis = {
        runId: RUN_ID,
        overview: "ov",
        conclusions: "cl",
        findings: [
            {
                stepId: "A",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated.",
                confidence: "high",
                noveltyStatus: "confirmed",
                literatureInterpretation: "Consistent with prior reports.",
                references: [{ pmid: "12345678", citation: "Smith 2020", relevance: "directly supports", concordance: "supports" }],
                translationalRelevance: { stage: "discovery", rationale: "No clinical path yet." },
            },
        ],
        themes: [],
        limitations: ["Single cohort."],
        keyReferences: [{ pmid: "12345678", citation: "Smith 2020", description: "Established FOXP3." }],
    };

    async function writeRecord(runId: string, text: string): Promise<void> {
        const dir = join(root, "runs", runId);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "synthesis.json"), text, "utf8");
    }

    it("gives the part that the synthesis sink writes for the same record, and the part passes RunSynthesisPartSchema", async () => {
        await persistSynthesis({ workspaceRoot: root, runId: RUN_ID, synthesis });

        const part = await readRunSynthesis({ workspaceRoot: root, runId: RUN_ID });

        if (part === null) throw new Error("the synthesis record is on disk, so the read gives the part");
        expect(flattenDataPart(buildRunSynthesisPart(RUN_ID, synthesis))).toEqual(part);
        expect(part).toMatchObject({ type: "data-run-synthesis", id: `synthesis-${RUN_ID}` });
        expect(RunSynthesisPartSchema.safeParse(part).success).toBe(true);
        expect(part.findings[0]?.references).toEqual(presentAt(synthesis.findings, 0).references);
    });

    it("gives null when no record is on disk", async () => {
        expect(await readRunSynthesis({ workspaceRoot: root, runId: "run-absent" })).toBeNull();
    });

    it("gives null for a record whose findings have no references", async () => {
        const finding = { ...presentAt(synthesis.findings, 0, "the first finding"), references: undefined };
        await writeRecord("run-no-refs", JSON.stringify({ ...synthesis, runId: "run-no-refs", findings: [finding] }));

        expect(await readRunSynthesis({ workspaceRoot: root, runId: "run-no-refs" })).toBeNull();
    });

    it("gives null for a record over the cap", async () => {
        await writeRecord("run-huge", JSON.stringify({ ...synthesis, runId: "run-huge", overview: "x".repeat(1024 * 1024 + 64) }));

        expect(await readRunSynthesis({ workspaceRoot: root, runId: "run-huge" })).toBeNull();
    });

    it("gives null for text that is not JSON", async () => {
        await writeRecord("run-garbage", "{ not json");

        expect(await readRunSynthesis({ workspaceRoot: root, runId: "run-garbage" })).toBeNull();
    });

    it("gives null for a run id that can escape the run tree", async () => {
        expect(await readRunSynthesis({ workspaceRoot: root, runId: "../run-001" })).toBeNull();
    });
});
