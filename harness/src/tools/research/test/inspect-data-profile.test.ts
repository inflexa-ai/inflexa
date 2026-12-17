import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { unclassifiedResidueGroup, resolvedProfilePartition, subjectDimension, subjectSlotObservation } from "../../../contracts/__fixtures__/data-profile.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { completeDataProfile, failDataProfile, tryRerunDataProfile, tryStartDataProfile, type DataProfileResult } from "../../../state/index.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createInspectDataProfileTool, MAX_LISTED_INDEX_ROOTS, MAX_OVERVIEW_INDEX_ROOTS, type InspectDataProfileOutput } from "../inspect-data-profile.js";
import { presentAt } from "../../../lib/present.js";
import { completeProfileOfSource, sourceProfileResult, startSourceProfile, viewOfSources } from "../../../app/__fixtures__/session-profiles.js";
import type { Scope } from "../../../auth/types.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../../workspace/project-view.js";
import { createReadAccess } from "../../../workspace/read-access.js";

// `makeToolContext` builds a session scoped to this analysis.
const ANALYSIS = "analysis-001";

let pool: Pool;
let drop: () => Promise<void>;
let tool: ReturnType<typeof createInspectDataProfileTool>;
/** The view that the port gives each session. A test of the source profiles sets it, and resets it after. */
let view: ProjectView = EMPTY_PROJECT_VIEW;

/** Insert the analysis-state row the profile ledger hangs off. */
async function seedAnalysis(seed: string[] = ["file-aaa", "file-bbb"], status: string | null = "pending"): Promise<void> {
    const now = new Date().toISOString();
    await pool.query({
        text: `INSERT INTO cortex_analysis_state
           (analysis_id, status, context, data_profile_status, seed_input_count, created_at, updated_at)
           VALUES ($1, 'active', NULL, $2, $3, $4, $5)`,
        values: [ANALYSIS, status, seed.length, now, now],
    });
}

/** Drive the ledger to `completed` with a stored result, the way the workflow does. */
async function completeWith(result: DataProfileResult): Promise<void> {
    (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
    (await completeDataProfile(pool, ANALYSIS, result))._unsafeUnwrap();
}

/** The serialized wire view of one tool answer: the record the model reads. */
function wireOf(value: unknown): Record<string, unknown> {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the round trip of a value in hand simulates the storage write and read; a schema proves nothing there.
    const wire = parseUnknownRecord(JSON.parse(JSON.stringify(value)));
    if (!wire) throw new Error("expected a serializable wire object");
    return wire;
}

async function run(input: { scope?: "overview" | "groups" | "files"; page?: number; pageSize?: number } = {}): Promise<InspectDataProfileOutput> {
    const { ctx } = makeToolContext();
    return (await tool.execute(input, ctx))._unsafeUnwrap();
}

function makeResult(overrides: Partial<DataProfileResult> = {}): DataProfileResult {
    return {
        summary: "Bulk RNA-seq of rectal biopsies, 24 samples.",
        files: [
            {
                path: "data/inputs/f1/counts.csv",
                description: "Raw count matrix",
                dataType: "count-matrix",
                format: "CSV",
                rows: 20531,
                cols: 24,
                tags: ["counts"],
                warnings: ["3 low-depth samples"],
                metrics: { sparsity: 0.41 },
            },
            { path: "data/inputs/f2/metadata.csv", description: "Sample metadata", dataType: "clinical-metadata", format: "CSV", rows: 24, cols: 6 },
        ],
        profiledAt: "2026-06-09T10:00:00.000Z",
        domain: "transcriptomics",
        subtype: "bulk-rna-seq",
        organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
        tissue: "rectal mucosal biopsy",
        cellType: "bulk tissue",
        condition: "Ulcerative Colitis vs healthy controls",
        accessions: ["GSE123456"],
        experimentalDesign: "12 UC vs 12 control, paired by batch.",
        qualityAssessment: { concerns: ["batch confounded with group"] },
        ...overrides,
    };
}

/** Files that page: N records, each distinguishable by path. */
function filesResult(count: number): DataProfileResult {
    return makeResult({
        files: Array.from({ length: count }, (_, i) => ({
            path: `data/inputs/f${i}/counts.csv`,
            description: `Matrix ${i}`,
            dataType: "count-matrix",
            format: "CSV",
            rows: 100 + i,
            cols: 4,
        })),
    });
}

beforeAll(async () => {
    ({ pool, drop } = await withSchema("inspect_data_profile"));
    tool = createInspectDataProfileTool(
        pool,
        createReadAccess({ resolveWorkspaceRoot: () => Promise.reject(new Error("no tree is read")), resolveProjectView: () => Promise.resolve(view) }),
    );
});

afterAll(async () => {
    await drop();
});

/** Each test owns the single analysis row; wipe it between them. */
async function resetLedger(): Promise<void> {
    await pool.query("DELETE FROM cortex_analysis_state");
}

describe("the tool contract", () => {
    it("declares a bounded, paged input surface", () => {
        const schema = parseUnknownRecord(tool.jsonSchema.properties) ?? {};
        expect(tool.id).toBe("inspect_data_profile");
        expect(Object.keys(schema).sort()).toEqual(["indexRootId", "page", "pageSize", "scope"]);
        // The description must say where the profile lives, because nothing else will.
        expect(tool.description).toContain("authoritative record");
        expect(tool.description).toContain("No data-profile file");
        // The result of each state carries its own guidance, thus the description only points at `state`.
        expect(tool.description).toContain("`state`");
    });
});

describe("lifecycle variants — every one is data, not an error", () => {
    it("absent: no analysis row at all", async () => {
        await resetLedger();
        const out = await run();
        expect(out.state).toBe("absent");
    });

    it("absent: profiling completed with no result — the analysis has no input files", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await completeDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("absent");
        expect(out).toHaveProperty("message");
    });

    it("pending: profiling is running and nothing has been stored yet", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("pending");
        expect(out).toMatchObject({ status: "running" });
    });

    it("failed: reports a past attempt with its time, not a verdict on the current inputs", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "sandbox crashed"))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("failed");
        expect(out).toMatchObject({ error: "sandbox crashed" });
        if (!("failedAt" in out) || !("message" in out)) throw new Error("the failed output carries its reason fields");
        expect(typeof out.failedAt).toBe("string");
        expect(out.message).toContain("earlier attempt");
        expect(out.message).toContain("cannot establish");
    });

    it("failed: a row recording no completion time answers failedAt: null, not a fabricated one", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "sandbox crashed"))._unsafeUnwrap();
        await pool.query({
            text: "UPDATE cortex_analysis_state SET data_profile_completed_at = NULL WHERE analysis_id = $1",
            values: [ANALYSIS],
        });

        const wire = wireOf(await run());
        expect(wire.state).toBe("failed");
        expect(wire).toHaveProperty("failedAt");
        expect(wire.failedAt).toBeNull();
    });

    it("failed: exposes no staleness verdict, because the row cannot support one", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "Provider call failed for analysis:001 (HTTP 400): Bad Request"))._unsafeUnwrap();

        // The tool reads one ledger row; the analysis's current input set is the
        // embedder's knowledge. A field claiming that comparison would be constant.
        const wire = wireOf(await run());
        expect(Object.keys(wire).sort()).toEqual(["error", "failedAt", "message", "state"]);
        expect(tool.description).not.toContain("inputSetSinceFailure");
    });

    it("absent: carries no staleness verdict either — no producer keeps a comparand", async () => {
        await resetLedger();
        await seedAnalysis();
        (await tryStartDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await completeDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        expect(out.state).toBe("absent");
        expect(Object.keys(out).sort()).toEqual(["message", "state"]);
    });

    it("ready: a completed profile covering exactly the seeded inputs", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());

        const out = await run();
        expect(out.state).toBe("ready");
        expect(out).not.toHaveProperty("staleReason");
    });

    it("ready: a changed input set is not re-derived as stale — the embedder owns re-profiling", async () => {
        await resetLedger();
        // The seed names a third file the stored profile never covered. The tool reports
        // only what the row states, and a row still reading `completed` states that
        // nothing has superseded this profile.
        await seedAnalysis(["file-aaa", "file-bbb", "file-ccc"]);
        await completeWith(makeResult());

        const out = await run();
        expect(out.state).toBe("ready");
        expect(out).not.toHaveProperty("staleReason");
        expect(out).toMatchObject({ domain: "transcriptomics", describedFileCount: 2 });
    });

    it("stale: a re-profile is in flight over the prior result", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());
        // `tryRerun` preserves data_profile_result on purpose — the prior profile stays servable.
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        const out = await run();
        if (out.state !== "stale") throw new Error("expected a stale result");
        expect(out.staleReason).toContain("re-profile is in progress");
        expect(out).toMatchObject({ summary: "Bulk RNA-seq of rectal biopsies, 24 samples." });
    });

    it("stale: the last attempt failed, but the prior profile survives and is served", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa", "file-bbb"]);
        await completeWith(makeResult());
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();
        (await failDataProfile(pool, ANALYSIS, "timeout"))._unsafeUnwrap();

        const out = await run();
        if (out.state !== "stale") throw new Error("expected a stale result");
        expect(out.staleReason).toContain("timeout");
        expect(out).toMatchObject({ describedFileCount: 2 });
        // A surviving result is served as `stale`, never as `failed` — which is why
        // the `failed` variant never has an input set to compare against.
        expect(out).not.toHaveProperty("failedAt");
    });
});

describe("scope: overview", () => {
    it("returns the orientation fields and the file count, not the file records", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(makeResult());

        const out = await run();
        expect(out).toMatchObject({
            state: "ready",
            scope: "overview",
            profiledAt: "2026-06-09T10:00:00.000Z",
            summary: "Bulk RNA-seq of rectal biopsies, 24 samples.",
            domain: "transcriptomics",
            subtype: "bulk-rna-seq",
            organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" },
            tissue: "rectal mucosal biopsy",
            cellType: "bulk tissue",
            condition: "Ulcerative Colitis vs healthy controls",
            accessions: ["GSE123456"],
            experimentalDesign: "12 UC vs 12 control, paired by batch.",
            // A legacy row's `qualityAssessment.concerns` reads through as caveats, so a
            // consumer sees one field whichever era wrote the row.
            caveats: ["batch confounded with group"],
            describedFileCount: 2,
        });
        // The overview is an orientation, not a dump: per-file records live behind scope:"files".
        expect(out).not.toHaveProperty("files");
    });

    it("is the default scope", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(makeResult());

        expect(await run()).toMatchObject({ scope: "overview" });
        expect(await run({ scope: "overview" })).toMatchObject({ scope: "overview" });
    });

    it("serves a legacy collapsed profile without inventing the fields it lacks", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa"]);
        await completeWith({
            summary: "Three count matrices.",
            files: [{ path: "data/inputs/f1/counts.csv", description: "Raw counts" }],
            profiledAt: "2026-01-02T03:04:05.000Z",
        });

        const out = await run();
        expect(out).toMatchObject({ state: "ready", summary: "Three count matrices.", describedFileCount: 1, datasetFileCount: null, groupCount: null });
        // The widened fields come back undefined and drop out at JSON serialization —
        // the model is told nothing rather than told a default.
        const wire = wireOf(out);
        expect(wire.domain).toBeUndefined();
        expect(wire.organism).toBeUndefined();
        expect(wire.qualityAssessment).toBeUndefined();
        expect(wire).not.toHaveProperty("domain");
    });
});

describe("scope: files — paged, with truncation always visible", () => {
    it("returns the full per-file record, every widened field included", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(makeResult());

        const out = await run({ scope: "files" });
        expect(out).toMatchObject({ scope: "files", page: 1, pageSize: 20, total: 2, hasMore: false });
        // The record stores a root-relative path; the tool serves the rooted form,
        // which resolves to the same file from any agent's working directory.
        expect(out).toMatchObject({
            files: [
                {
                    path: `/${ANALYSIS}/data/inputs/f1/counts.csv`,
                    description: "Raw count matrix",
                    dataType: "count-matrix",
                    format: "CSV",
                    rows: 20531,
                    cols: 24,
                    tags: ["counts"],
                    warnings: ["3 low-depth samples"],
                    metrics: { sparsity: 0.41 },
                },
                {
                    path: `/${ANALYSIS}/data/inputs/f2/metadata.csv`,
                    description: "Sample metadata",
                    dataType: "clinical-metadata",
                    format: "CSV",
                    rows: 24,
                    cols: 6,
                },
            ],
        });
    });

    it("reports total and hasMore truthfully across pages", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(filesResult(25));

        const first = await run({ scope: "files", page: 1, pageSize: 10 });
        expect(first).toMatchObject({ page: 1, pageSize: 10, total: 25, hasMore: true });
        if (!("files" in first)) throw new Error("the files scope carries files");
        expect(first.files).toHaveLength(10);

        const second = await run({ scope: "files", page: 2, pageSize: 10 });
        expect(second).toMatchObject({ page: 2, total: 25, hasMore: true });
        if (!("files" in second)) throw new Error("the files scope carries files");
        expect(second.files[0]?.path).toBe(`/${ANALYSIS}/data/inputs/f10/counts.csv`);

        // The last page holds the remainder and says so — no silent truncation anywhere.
        const third = await run({ scope: "files", page: 3, pageSize: 10 });
        expect(third).toMatchObject({ page: 3, total: 25, hasMore: false });
        if (!("files" in third)) throw new Error("the files scope carries files");
        expect(third.files).toHaveLength(5);
    });

    it("a page past the end is empty and honest, not an error", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(filesResult(3));

        const out = await run({ scope: "files", page: 9, pageSize: 10 });
        expect(out).toMatchObject({ page: 9, total: 3, hasMore: false });
        if (!("files" in out)) throw new Error("the files scope carries files");
        expect(out.files).toHaveLength(0);
    });

    it("a profile that exactly fills one page reports hasMore: false", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(filesResult(10));

        expect(await run({ scope: "files", page: 1, pageSize: 10 })).toMatchObject({ total: 10, hasMore: false });
    });

    it("carries the staleness verdict onto the files scope too", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(filesResult(3));
        // The envelope is scope-independent, so any reason the row states outright will do;
        // an in-flight re-profile over the preserved prior result is the cheapest one.
        (await tryRerunDataProfile(pool, ANALYSIS))._unsafeUnwrap();

        expect(await run({ scope: "files" })).toMatchObject({ state: "stale", scope: "files", total: 3 });
    });
});

describe("scope: groups — a snapshot of the kinds era", () => {
    /** A profile of 3200 files that describes one of them individually. */
    function structuredResult(): DataProfileResult {
        return makeResult({
            files: [{ path: "data/inputs/meta/samplesheet.csv", description: "Clinical annotations for all 800 subjects." }],
            kinds: [
                {
                    name: "per-patient variant calls",
                    memberRepresents: "one patient's somatic variant calls",
                    description: "HaplotypeCaller VCFs.",
                    count: 800,
                    pathPattern: "data/inputs/vcf/*.vcf.gz",
                    format: "vcf",
                    axisLabels: ["patient"],
                },
                {
                    name: "variant indexes",
                    memberRepresents: "the tabix index of one patient's calls",
                    description: "Tabix indexes.",
                    count: 800,
                    pathPattern: "data/inputs/tbi/*.tbi",
                    format: "tabix-index",
                    axisLabels: ["patient"],
                },
            ],
            axes: [{ label: "patient", cardinality: 800, exampleValues: ["PT0001", "PT0002"] }],
            coverage: { matched: 3197, unmatched: 3, total: 3200 },
        });
    }

    it("serves the stored kinds and axes, labelled as authored under the previous model", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(structuredResult());

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({
            state: "ready",
            scope: "groups",
            available: true,
            legacy: true,
            axes: [{ label: "patient", cardinality: 800 }],
            coverage: { matched: 3197, unmatched: 3, total: 3200 },
        });
        if (!("kinds" in out) || out.kinds === undefined || !("message" in out)) throw new Error("the groups snapshot carries kinds and a message");
        expect(out.kinds).toHaveLength(2);
        // The structure exists; an agent must never be told the dataset has none.
        expect(out.message).toContain("previous model");
        // A glob takes the same rooting as a file path, and its wildcard survives it.
        expect(out.kinds.map((k) => k.pathPattern)).toEqual([`/${ANALYSIS}/data/inputs/vcf/*.vcf.gz`, `/${ANALYSIS}/data/inputs/tbi/*.tbi`]);
    });

    it("reports the scope unavailable — not empty — for a snapshot that predates every structure record", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa"]);
        await completeWith({
            summary: "Three count matrices.",
            files: [{ path: "data/inputs/f1/counts.csv", description: "Raw counts" }],
            profiledAt: "2026-01-02T03:04:05.000Z",
        });

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({ scope: "groups", available: false });
        expect(out).not.toHaveProperty("kinds");
        if (!("message" in out)) throw new Error("the unavailable scope carries a message");
        expect(out.message).toContain("before the dataset-structure record existed");
    });

    it("does not let the described-file count masquerade as the dataset size", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(structuredResult());

        const out = await run();
        expect(out).toMatchObject({ describedFileCount: 1, datasetFileCount: 3200, groupCount: 2 });
        if (!("structureNote" in out)) throw new Error("the overview carries the structure note");
        expect(out.structureNote).toContain("scope:'groups'");
    });

    it("states nothing about the dataset size a legacy row cannot support", async () => {
        await resetLedger();
        await seedAnalysis(["file-aaa"]);
        await completeWith({
            summary: "Legacy.",
            files: [{ path: "data/inputs/f1/counts.csv", description: "Raw counts" }],
            profiledAt: "2026-01-02T03:04:05.000Z",
        });

        const out = await run();
        expect(out).toMatchObject({ datasetFileCount: null, groupCount: null });
        if (!("structureNote" in out)) throw new Error("the overview carries the structure note");
        expect(out.structureNote).toContain("predates");
    });
});

describe("scope: groups — a snapshot resolved into groups", () => {
    /** A resolved profile of 82 kept files, one of whose members carries an annotation. */
    function resolvedResult(): DataProfileResult {
        return makeResult({
            files: undefined,
            qualityAssessment: undefined,
            caveats: ["batch is confounded with arm"],
            groups: [
                {
                    id: "per-subject-calls",
                    name: "per-subject calls",
                    memberRepresents: "one subject's small-variant calls",
                    description: "Small-variant calls, one member per subject.",
                    role: "data",
                    category: "variant-calls",
                    count: 40,
                    fileCount: 80,
                    totalBytes: 4096,
                    displayPattern: "data/inputs/vcf/<id>.vcf.gz",
                    formats: [{ format: "vcf", count: 40 }],
                    slots: [{ id: "set-1.slot-1", location: "name", index: 0, tokenClass: "digits-fixed", distinctValues: 40, sampleValues: ["001", "002"] }],
                    memberAnnotations: [{ path: "data/inputs/vcf/S001.vcf.gz", note: "The only member carrying a contig header." }],
                    completeness: { expectedCompanions: [".tbi"], completeMembers: 39, incompleteMembers: 1, incompleteSample: [] },
                },
                unclassifiedResidueGroup(),
            ],
            dimensions: [
                subjectDimension(
                    [
                        subjectSlotObservation(),
                        { kind: "document", path: "data/inputs/meta/README.md", citation: "42 subjects were enrolled.", statesCardinality: 42 },
                    ],
                    [{ note: "Two enrolled subjects have no files.", delta: 2 }],
                ),
            ],
            probes: [{ probe: "timepoint", outcome: "not-found", searched: ["data/inputs/meta/README.md"], reason: "No column or path segment names a time." }],
            partition: resolvedProfilePartition(),
            recipe: [{ op: "use", templates: ["data/inputs/vcf/<id>.vcf.gz"], groupIds: ["per-subject-calls"] }],
        });
    }

    it("returns the groups with derived counts, display patterns, and slots", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(resolvedResult());

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({ state: "ready", scope: "groups", available: true });
        expect(out).not.toHaveProperty("legacy");
        expect(out).not.toHaveProperty("kinds");

        if (!("groups" in out) || out.groups === undefined) throw new Error("the groups scope carries the groups");
        const groups = out.groups;
        expect(groups.map((g) => g.id)).toEqual(["per-subject-calls", "unclassified"]);
        expect(groups[0]).toMatchObject({ count: 40, fileCount: 80, displayPattern: `/${ANALYSIS}/data/inputs/vcf/<id>.vcf.gz` });
        expect(presentAt(groups, 0).slots).toHaveLength(1);
    });

    it("returns the dimensions with their observations, reconciliations, and probe outcomes", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(resolvedResult());

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({
            dimensions: [
                {
                    label: "subject",
                    scope: "biological",
                    reconciliations: [{ note: "Two enrolled subjects have no files.", delta: 2 }],
                },
            ],
            probes: [{ probe: "timepoint", outcome: "not-found" }],
            recipe: [{ op: "use", groupIds: ["per-subject-calls"] }],
        });
        // Both observations stand: nothing here resolves 40 against 42.
        if (!("dimensions" in out) || out.dimensions === undefined) throw new Error("the overview carries the dimensions");
        const dimensions = out.dimensions;
        expect(presentAt(dimensions, 0).observations).toHaveLength(2);
    });

    it("carries the partition accounting on the overview, alongside the classification", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(resolvedResult());

        const out = await run();
        expect(out).toMatchObject({
            scope: "overview",
            domain: "transcriptomics",
            caveats: ["batch is confounded with arm"],
            partition: { keptFiles: 82, unclassifiedFiles: 2, quarantine: { count: 1, reasons: [{ reason: "os-junk", count: 1 }] } },
            datasetFileCount: 82,
            groupCount: 2,
            describedFileCount: 1,
        });
    });

    it("pages the annotated members, and never lets their count read as the dataset's size", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(resolvedResult());

        const out = await run({ scope: "files" });
        expect(out).toMatchObject({ scope: "files", page: 1, pageSize: 20, total: 1, hasMore: false, datasetFileCount: 82 });
        expect(out).toMatchObject({
            files: [{ path: `/${ANALYSIS}/data/inputs/vcf/S001.vcf.gz`, description: "The only member carrying a contig header.", format: "vcf" }],
        });
    });
});

describe("a completed profile with no groups at all", () => {
    /** Every scanned file was quarantined: zero groups is the finding, not a missing record. */
    function emptyPartitionResult(): DataProfileResult {
        return makeResult({
            files: undefined,
            qualityAssessment: undefined,
            summary: "The input scan kept no files.",
            groups: [],
            dimensions: [],
            recipe: [],
            partition: {
                scannedFiles: 3,
                keptFiles: 0,
                keptMembers: 0,
                groups: 0,
                unclassifiedMembers: 0,
                unclassifiedFiles: 0,
                quarantine: { count: 3, totalBytes: 300, reasons: [{ reason: "partial-download", count: 3 }], sample: ["data/inputs/counts.csv.part"] },
            },
        });
    }

    it("serves the groups scope as available rather than reporting no structure record", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(emptyPartitionResult());

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({ scope: "groups", available: true, groups: [], dimensions: [] });
        expect(out).not.toHaveProperty("legacy");
        expect(out).not.toHaveProperty("message");
    });

    it("reports zero groups and the full quarantine accounting on the overview", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(emptyPartitionResult());

        const out = await run();
        expect(out).toMatchObject({
            scope: "overview",
            groupCount: 0,
            datasetFileCount: 0,
            describedFileCount: 0,
            partition: { keptFiles: 0, quarantine: { count: 3, reasons: [{ reason: "partial-download", count: 3 }] } },
        });
    });

    it("serves a kinds-era snapshot carrying no kinds as available too", async () => {
        await resetLedger();
        await seedAnalysis();
        await completeWith(makeResult({ files: undefined, kinds: [], axes: [] }));

        const out = await run({ scope: "groups" });
        expect(out).toMatchObject({ scope: "groups", available: true, legacy: true, kinds: [], axes: [] });
    });
});

describe("the profiles of the sources of the view", () => {
    const ANALYSIS_OF_Q: Scope = { kind: "analysis", analysisId: "analysis-002", projectId: "Q" };
    const ANALYSIS_SUMMARY = "Bulk RNA-seq of rectal biopsies, 24 samples.";

    beforeEach(async () => {
        await resetLedger();
        await pool.query("DELETE FROM cortex_index_root_profiles");
        view = EMPTY_PROJECT_VIEW;
    });

    afterEach(() => {
        view = EMPTY_PROJECT_VIEW;
    });

    /** Call the tool in a session of `scope`. */
    async function runAs(scope: Scope, input: { scope?: "overview" | "groups" | "files"; indexRootId?: string } = {}): Promise<InspectDataProfileOutput> {
        const { ctx } = makeToolContext();
        return (await tool.execute(input, { ...ctx, session: makeSession({ scope }) }))._unsafeUnwrap();
    }

    const OWN: Scope = { kind: "analysis", analysisId: ANALYSIS, projectId: "P" };

    it("gives two analyses, also of a second project that attaches the source, the one profile of the source", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const ofP = await runAs(OWN);
        const ofQ = await runAs(ANALYSIS_OF_Q);

        expect(ofP).toMatchObject({
            state: "index_roots",
            scope: "overview",
            indexRoots: [{ indexRoot: { indexRootId: "src1", name: "Counts" }, state: "ready", summary: "The reads of src1.", datasetFileCount: 3 }],
        });
        expect(ofQ).toEqual(ofP);
    });

    it("gives the source rows and not the analysis row when a source of the view holds a profile", async () => {
        await seedAnalysis();
        await completeWith(makeResult());
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const out = await runAs(OWN);

        expect(out).toMatchObject({ state: "index_roots", indexRoots: [{ indexRoot: { indexRootId: "src1" } }] });
        expect(JSON.stringify(out)).not.toContain(ANALYSIS_SUMMARY);
    });

    it("gives one overview entry for each source, in the order of the view, with its source id and its cleaned name", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src2", name: "Clinical\u2028 tables\u0007" },
            { indexRootId: "src1", name: "Counts" },
        ]);

        const out = await runAs(OWN, { scope: "overview" });

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.indexRoots.map((entry) => entry.indexRoot)).toEqual([
            { indexRootId: "src2", name: "Clinical tables" },
            { indexRootId: "src1", name: "Counts" },
        ]);
    });

    it("gives the groups of one index root, with its patterns under the path of the index root", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src1", name: "Counts" },
            { indexRootId: "src2", name: "Clinical" },
        ]);

        const out = await runAs(OWN, { scope: "groups", indexRootId: "src2" });

        expect(out).toMatchObject({
            state: "ready",
            scope: "groups",
            indexRoot: { indexRootId: "src2", name: "Clinical" },
            groups: [{ id: "src2-reads", displayPattern: "/project/src2/raw/<id>.fastq" }],
        });
        expect(JSON.stringify(out)).not.toContain("src1");
    });

    it("pages the annotated members of one index root under the path of the index root", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const out = await runAs(OWN, { scope: "files", indexRootId: "src1" });

        expect(out).toMatchObject({
            scope: "files",
            indexRoot: { indexRootId: "src1" },
            total: 1,
            datasetFileCount: 3,
            files: [{ path: "/project/src1/raw/s1.fastq" }],
        });
    });

    it("gives nothing of an index root of another project, also when the agent names it", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const overview = await runAs(OWN);
        expect(JSON.stringify(overview)).not.toContain("src2");

        for (const scope of ["overview", "groups", "files"] as const) {
            const named = await runAs(OWN, { scope, indexRootId: "src2" });
            expect(Object.keys(named).sort()).toEqual(["message", "state"]);
            expect(named.state).toBe("absent");
            expect(JSON.stringify(named)).toContain("No profile of this index root is readable here");
            expect(JSON.stringify(named)).not.toContain("src2");
        }
    });

    it("gives no content of an index root profile when the view holds no index roots", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        view = { project: { indexRoots: [] }, siblings: [] };

        const unprofiled = await runAs(OWN);
        expect(unprofiled.state).toBe("absent");
        expect(JSON.stringify(unprofiled)).toContain("No data profile exists for this analysis");
        expect(JSON.stringify(unprofiled)).not.toContain("src1");

        const named = await runAs(OWN, { scope: "groups", indexRootId: "src1" });
        expect(named.state).toBe("absent");
        expect(JSON.stringify(named)).not.toContain("src1");

        await seedAnalysis();
        await completeWith(makeResult());
        const analysis = await runAs(OWN);
        expect(analysis).toMatchObject({ state: "ready", scope: "overview", summary: ANALYSIS_SUMMARY });
        expect(analysis).not.toHaveProperty("indexRoot");
    });

    it("gives the analysis profile while the first profile of an index root of the view runs", async () => {
        await seedAnalysis();
        await completeWith(makeResult());
        await startSourceProfile(pool, "src1");
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        const out = await runAs(OWN);

        expect(out).toMatchObject({ state: "ready", scope: "overview", summary: ANALYSIS_SUMMARY });
        expect(out).not.toHaveProperty("indexRoot");
    });

    it("gives the profiler of an index root the row of its own index root only, and no analysis profile", async () => {
        await startSourceProfile(pool, "src1");
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        view = viewOfSources([
            { indexRootId: "src1", name: "src1" },
            { indexRootId: "src2", name: "src2" },
        ]);

        const out = await runAs({ kind: "index_root", indexRootId: "src1" });

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.scope).toBe("overview");
        expect(out.indexRoots).toHaveLength(1);
        expect(out.indexRoots[0]).toMatchObject({ indexRoot: { indexRootId: "src1", name: "src1" }, state: "pending", status: "running" });
        expect(JSON.stringify(out)).not.toContain("src2");
        expect((await runAs({ kind: "index_root", indexRootId: "src1" }, { scope: "groups", indexRootId: "src2" })).state).toBe("absent");
    });

    it("serves the groups of the one profiled index root, and asks for an index root id when two index roots hold a profile", async () => {
        await completeProfileOfSource(pool, "src1", sourceProfileResult("src1", 3));
        await startSourceProfile(pool, "src2");
        view = viewOfSources([
            { indexRootId: "src1", name: "Counts" },
            { indexRootId: "src2", name: "Clinical" },
        ]);

        expect(await runAs(OWN, { scope: "groups" })).toMatchObject({
            scope: "groups",
            indexRoot: { indexRootId: "src1" },
            groups: [{ id: "src1-reads" }],
        });

        // The claim finds the row of src2 running, thus only the terminal write of its attempt settles it.
        await completeProfileOfSource(pool, "src2", sourceProfileResult("src2", 5));
        const ask = await runAs(OWN, { scope: "files" });
        if (ask.state !== "index_roots") throw new Error("two profiled index roots give a list");
        expect(ask.message).toContain("indexRootId");
        expect(ask).toMatchObject({
            state: "index_roots",
            scope: "files",
            indexRoots: [
                { indexRoot: { indexRootId: "src1" }, datasetFileCount: 3 },
                { indexRoot: { indexRootId: "src2" }, datasetFileCount: 5 },
            ],
        });
        expect(JSON.stringify(ask)).not.toContain("raw/s1.fastq");
    });

    it("gives the overview of the first index roots, and the file count of each other index root", async () => {
        const ids = Array.from({ length: MAX_OVERVIEW_INDEX_ROOTS + 2 }, (_, index) => `s${index}`);
        for (const [index, id] of ids.entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, index + 1));
        view = viewOfSources(ids.map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const out = await runAs(OWN);

        if (out.state !== "index_roots") throw new Error("the overview of the index roots is a list");
        expect(out.indexRoots.filter((entry) => "summary" in entry).map((entry) => entry.indexRoot.indexRootId)).toEqual(
            ids.slice(0, MAX_OVERVIEW_INDEX_ROOTS),
        );
        const listed = out.indexRoots.slice(MAX_OVERVIEW_INDEX_ROOTS);
        expect(listed.map((entry) => ({ ...entry, message: undefined }))).toEqual(
            ids.slice(MAX_OVERVIEW_INDEX_ROOTS).map((indexRootId, index) => ({
                indexRoot: { indexRootId, name: indexRootId },
                state: "ready",
                datasetFileCount: MAX_OVERVIEW_INDEX_ROOTS + index + 1,
                message: undefined,
            })),
        );
        for (const entry of listed) expect(JSON.stringify(entry)).toContain("with this indexRootId");
    });

    it("names at most 64 sources in one answer, and counts the others", async () => {
        const ids = Array.from({ length: MAX_LISTED_INDEX_ROOTS + 3 }, (_, index) => `s${index}`);
        for (const [index, id] of ids.entries()) await completeProfileOfSource(pool, id, sourceProfileResult(id, index + 1));
        view = viewOfSources(ids.map((indexRootId) => ({ indexRootId, name: indexRootId })));

        const out = await runAs(OWN);

        if (out.state !== "index_roots") throw new Error("the overview of the sources is a list");
        expect(out.indexRoots).toHaveLength(MAX_LISTED_INDEX_ROOTS);
        expect(out.message).toContain("3 more index roots hold a profile");
    });

    it("gives no group of a source emptied of its files", async () => {
        await completeProfileOfSource(pool, "src1", null);
        view = viewOfSources([{ indexRootId: "src1", name: "Counts" }]);

        expect(await runAs(OWN, { scope: "groups", indexRootId: "src1" })).toMatchObject({ state: "absent", indexRoot: { indexRootId: "src1" } });
    });
});
