/**
 * Unit tests for the synthesis of a run.
 *
 * Covers two layers:
 *   1. The checks of a submitted synthesis — `checkSynthesis` gives back the semantic issues, and the method sources of
 *      the run decide each method reference. The PMID record of the lookups (`pmidsIn`).
 *   2. Disk + persistence helpers — `loadStepSummaries` reads from the on-disk layout, `persistSynthesis`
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
    loadStepSummaries,
    methodSourcesBlock,
    persistSynthesis,
    pmidsIn,
    readRunSynthesis,
    type FinishedWorkReader,
} from "../run-synthesis.js";
import { flattenDataPart } from "../../contracts/chat-frame.js";
import { RunSynthesisPartSchema } from "../../contracts/schemas/chat-parts.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import type { RunSynthesis, SynthesisDraft } from "../../schemas/run-synthesis.js";
import { presentAt } from "../../lib/present.js";
import type { RunStepMethods } from "../run-methods.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { errAsync, okAsync } from "neverthrow";
import { memoryHost, memoryWorkspace, readAccessOver } from "../../workspace/__fixtures__/read-access.js";
import type { HostFiles } from "../../workspace/host-files.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";

const RUN_ID = "run-001";

const readerOver = (root: string): FinishedWorkReader => ({ readAccess: readAccessOver(root), session: makeSession() });

/**
 * A valid synthesis payload that satisfies both the Zod schema and the
 * semantic checks (stepId in known set, theme references match findings,
 * keyReferences cited by findings, PMIDs numeric). The model never types the
 * run id, thus the payload has none.
 */
function validSynthesisPayload(): SynthesisDraft {
    return {
        findings: [
            {
                stepId: "T1S1",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated in stimulated cells.",
                verdict: "supported",
                confidence: "high",
                confirmation: "FDR=0.001 in DE table and concordant with PMID:12345678",
                references: [
                    {
                        pmid: "12345678",
                        citation: "Smith 2020",
                        concordance: "supports",
                    },
                ],
                files: ["runs/run-001/T1S1/output/de.tsv"],
                deliverables: ["runs/run-001/T1S1/output/foxp3_volcano.png"],
            },
        ],
        limitations: ["Single cohort; n=24."],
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

function citedFilesOf(synthesis: SynthesisDraft): ReadonlySet<string> {
    return new Set(synthesis.findings.flatMap((finding) => [...finding.files, ...finding.deliverables]));
}

/** The issues of one synthesis against the summary of T1S1, the lookups, and the files of the run: each cited file, or the given ones. */
function issuesOf(synthesis: SynthesisDraft, args: { readonly lookedUpPmids?: ReadonlySet<string>; readonly knownFiles?: ReadonlySet<string> } = {}) {
    return checkSynthesis(synthesis, {
        knownStepIds: new Set(["T1S1"]),
        lookedUpPmids: args.lookedUpPmids ?? new Set(),
        knownFiles: args.knownFiles ?? citedFilesOf(synthesis),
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

    it("refuses unsafe or unknown file and deliverable paths", () => {
        const bad = validSynthesisPayload();
        presentAt(bad.findings, 0).files = ["../secret.tsv", "/etc/passwd", "a".repeat(600)];
        presentAt(bad.findings, 0).deliverables = ["runs/run-001/T1S1/output/not_indexed.png"];

        const issues = issuesOf(bad, {
            lookedUpPmids: new Set([CITED_PMID]),
            knownFiles: new Set(["runs/run-001/T1S1/output/foxp3_volcano.png"]),
        });

        expect(issues.filter((i) => i.path.includes(".files["))).toHaveLength(3);
        expect(issues.some((i) => i.path === "synthesis.findings[0].deliverables[0]" && i.message.includes("is no file of this run"))).toBe(true);
    });

    it("reports every semantic issue, in the order of the checks", () => {
        const bad = unknownStepPayload();
        presentAt(presentAt(bad.findings, 0).references, 0).pmid = "PMC1";

        const issues = issuesOf(bad);

        expect(issues.every((i) => i.code === "semantic")).toBe(true);
        expect(issues.map((i) => i.path)).toEqual(["synthesis.findings[0].stepId", "synthesis.findings[0].references[0].pmid"]);
    });

    it("refuses a numeric PMID that no lookup of the run returned", () => {
        expect(issuesOf(validSynthesisPayload(), { lookedUpPmids: new Set(["99999999"]) }).map((i) => [i.path, i.message])).toEqual([
            ["synthesis.findings[0].references[0].pmid", `pmid "${CITED_PMID}" is in no lookup result of this run`],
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

describe("loadStepSummaries", () => {
    it("takes a summary that the host refuses as missing, and still gives the other summaries", async () => {
        const { host } = memoryHost({ "runs/r1/a/summary.md": "# A", "runs/r1/b/summary.md": "# B" });
        const list: HostFiles["list"] = (session, query) => (query.path.startsWith("runs/r1/b") ? okAsync({ kind: "refused" }) : host.list(session, query));
        const readAccess = createReadAccess({ files: { ...host, list }, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });

        const loaded = (await loadStepSummaries({ readAccess, session: makeSession(), runId: "r1", stepIds: ["a", "b"] }))._unsafeUnwrap();

        expect(loaded.summaries.map(({ stepId, markdown }) => [stepId, markdown])).toEqual([["a", "# A"]]);
        expect(loaded.missing).toEqual(["b"]);
    });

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

    it("gives the summary of each step that has one, and names each step with none or an empty one", async () => {
        const read = await loadStepSummaries({
            ...readerOver(join(tempDir, "analysis-001")),
            runId: RUN_ID,
            stepIds: ["T1S1", "T1S2", "T1S3-missing"],
        });
        const { summaries, missing } = read._unsafeUnwrap();
        expect(summaries.map(({ stepId, markdown, path }) => [stepId, markdown, path])).toEqual([
            ["T1S1", "## step one\n\nresults.", `runs/${RUN_ID}/T1S1/output/summary.md`],
        ]);
        expect(missing).toEqual(["T1S2", "T1S3-missing"]);
    });

    it("reads a step whose id names an inherited property from the run, not from the prototype", async () => {
        const read = await loadStepSummaries({
            ...readerOver(join(tempDir, "analysis-001")),
            runId: RUN_ID,
            stepIds: ["constructor", "T1S1"],
            reusedStepRunById: {},
        });
        expect(read._unsafeUnwrap().summaries.map((summary) => [summary.stepId, summary.runId])).toEqual([["T1S1", RUN_ID]]);
    });
});

describe("persistSynthesis", () => {
    it("writes synthesis.json under the run directory", async () => {
        const tempDir = await mkdtemp(join(tmpdir(), "cortex-synthesis-"));
        try {
            const synthesis: RunSynthesis = {
                runId: RUN_ID,
                findings: [],
                limitations: [],
            };
            const { path } = await persistSynthesis({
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
        const synthesis: RunSynthesis = {
            runId: RUN_ID,
            findings: [],
            limitations: [],
        };
        const part = buildRunSynthesisPart(RUN_ID, synthesis);
        expect(part.type).toBe("data-run-synthesis");
        const data = parseUnknownRecord(part.data);
        expect(data?.id).toBe(`synthesis-${RUN_ID}`);
        expect(data?.runId).toBe(RUN_ID);
    });

    it("formats the embedding text with the expected sections", () => {
        const text = formatSynthesisEmbeddingText({
            runId: RUN_ID,
            findings: [
                {
                    stepId: "T1S1",
                    title: "FOXP3 up",
                    description: "FOXP3 elevated.",
                    verdict: "supported",
                    confidence: "high",
                    confirmation: "FDR=0.001",
                    references: [{ pmid: "1", citation: "c1", concordance: "supports" }],
                    files: ["runs/r1/de.tsv"],
                    deliverables: ["runs/r1/fig1.png"],
                },
            ],
            limitations: ["lim1"],
        });
        expect(text).toContain("# Findings");
        expect(text).toContain("Confirmation: FDR=0.001");
        expect(text).toContain("Deliverables: runs/r1/fig1.png");
        expect(text).toContain("Files: runs/r1/de.tsv");
        expect(text).toContain("# Limitations");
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
        findings: [
            {
                stepId: "A",
                title: "Upregulation of FOXP3",
                description: "FOXP3 is upregulated.",
                verdict: "supported",
                confidence: "high",
                confirmation: "FDR=0.001 in DE table",
                references: [{ pmid: "12345678", citation: "Smith 2020", concordance: "supports" }],
                files: ["runs/run-001/A/de.tsv"],
                deliverables: ["runs/run-001/A/volcano.png"],
            },
        ],
        limitations: ["Single cohort."],
    };

    async function writeRecord(runId: string, text: string): Promise<void> {
        const dir = join(root, "runs", runId);
        await mkdir(dir, { recursive: true });
        await writeFile(join(dir, "synthesis.json"), text, "utf8");
    }

    it("gives the part that the synthesis sink writes for the same record, and the part passes RunSynthesisPartSchema", async () => {
        await persistSynthesis({ workspaceRoot: root, runId: RUN_ID, synthesis });

        const part = (await readRunSynthesis({ ...readerOver(root), runId: RUN_ID }))._unsafeUnwrap();

        if (part === null) throw new Error("the synthesis record is on disk, so the read gives the part");
        expect(flattenDataPart(buildRunSynthesisPart(RUN_ID, synthesis))).toEqual(part);
        expect(part).toMatchObject({ type: "data-run-synthesis", id: `synthesis-${RUN_ID}` });
        expect(RunSynthesisPartSchema.safeParse(part).success).toBe(true);
        expect(part.findings[0]?.references).toEqual(presentAt(synthesis.findings, 0).references);
    });

    it("gives the part of a record that is only in the storage of the host", async () => {
        const stored = memoryWorkspace({ "runs/run-old/synthesis.json": JSON.stringify({ ...synthesis, runId: "run-old" }) });

        const part = (await readRunSynthesis({ readAccess: stored.fs.readAccess, session: makeSession(), runId: "run-old" }))._unsafeUnwrap();

        expect(part).toMatchObject({ id: "synthesis-run-old", limitations: ["Single cohort."] });
    });

    it("gives the failure of a host that does not answer", async () => {
        const list: HostFiles["list"] = () => errAsync({ type: "fetch_failed", op: "storage.list", cause: new Error("the storage is down") });
        const readAccess = createReadAccess({ files: { ...memoryHost({}).host, list }, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });

        const read = await readRunSynthesis({ readAccess, session: makeSession(), runId: "run-old" });

        expect(read._unsafeUnwrapErr()).toMatchObject({ type: "fetch_failed", op: "storage.list" });
    });

    it("gives null when no record is in any place", async () => {
        expect((await readRunSynthesis({ ...readerOver(root), runId: "run-absent" }))._unsafeUnwrap()).toBeNull();
    });

    it("decodes a legacy synthesis record whose findings lack verdict, confirmation, files, and deliverables", async () => {
        await writeRecord(
            "run-legacy",
            JSON.stringify({
                runId: "run-legacy",
                overview: "Legacy overview field.",
                findings: [
                    {
                        stepId: "A",
                        title: "Legacy finding",
                        description: "FOXP3 is upregulated.",
                        confidence: "high",
                        references: [{ pmid: "12345678", citation: "Smith 2020", concordance: "supports", relevance: "legacy" }],
                    },
                ],
                limitations: ["Single cohort."],
            }),
        );

        const part = (await readRunSynthesis({ ...readerOver(root), runId: "run-legacy" }))._unsafeUnwrap();
        expect(part).not.toBeNull();
        expect(part?.findings[0]).toMatchObject({
            stepId: "A",
            title: "Legacy finding",
            verdict: "supported",
            confirmation: "",
            files: [],
            deliverables: [],
        });
        expect(RunSynthesisPartSchema.safeParse(part).success).toBe(true);
    });

    it("gives null for a record whose finding lacks a required title", async () => {
        await writeRecord("run-no-title", JSON.stringify({ runId: "run-no-title", findings: [{ stepId: "A", description: "x", confidence: "high" }] }));

        expect((await readRunSynthesis({ ...readerOver(root), runId: "run-no-title" }))._unsafeUnwrap()).toBeNull();
    });

    it("gives null for a record over the cap", async () => {
        await writeRecord("run-huge", JSON.stringify({ ...synthesis, runId: "run-huge", limitations: ["x".repeat(1024 * 1024 + 64)] }));

        expect((await readRunSynthesis({ ...readerOver(root), runId: "run-huge" }))._unsafeUnwrap()).toBeNull();
    });

    it("gives null for text that is not JSON", async () => {
        await writeRecord("run-garbage", "{ not json");

        expect((await readRunSynthesis({ ...readerOver(root), runId: "run-garbage" }))._unsafeUnwrap()).toBeNull();
    });

    it("gives null for a run id that can escape the run tree", async () => {
        expect((await readRunSynthesis({ ...readerOver(root), runId: "../run-001" }))._unsafeUnwrap()).toBeNull();
    });
});
