/**
 * The rows of a profile are a projection, so these assert what the projection PRODUCES: which
 * tiers exist, what each row's entry addresses, and what its embedded text is composed from.
 * Nothing here asserts that a function was called.
 */

import { describe, expect, it } from "bun:test";

import type { DataProfileResult } from "../../contracts/data-profile.js";
import { buildManifest } from "../../input-scan/scan.js";
import type { ScannedFile } from "../../input-scan/types.js";
import { buildProfileIndexRows } from "../data-profile-index.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { fileIndexText } from "../../workspace/file-index-writes.js";

const SUBJECTS = 400;
const ALIGNED = 398;
const SHEETS = 3;

const pad = (n: number) => String(n).padStart(4, "0");

function file(path: string, format: string): ScannedFile {
    const base = path.slice(path.lastIndexOf("/") + 1);
    const dot = base.indexOf(".");
    return { path, size: 2048, extensions: dot <= 0 ? [] : base.slice(dot + 1).split("."), format };
}

/** A synthetic tree: many files, few sets, one wide identifier. */
function scanFixture() {
    const files: ScannedFile[] = [
        ...Array.from({ length: SUBJECTS }, (_, i) => file(`data/inputs/vcf/SUBJ_${pad(i + 1)}.vcf.gz`, "vcf")),
        ...Array.from({ length: SUBJECTS }, (_, i) => file(`data/inputs/tbi/SUBJ_${pad(i + 1)}.vcf.gz.tbi`, "tabix-index")),
        ...Array.from({ length: ALIGNED }, (_, i) => file(`data/inputs/bam/SUBJ_${pad(i + 1)}.bam`, "bam")),
        ...Array.from({ length: SHEETS }, (_, i) => file(`data/inputs/meta/sheet_${i + 1}.csv`, "csv")),
    ];
    return buildManifest("data/inputs", files, false);
}

const TOTAL_FILES = SUBJECTS * 2 + ALIGNED + SHEETS;

/** A snapshot of the groups era: resolved groups, evidenced dimensions, two annotated members. */
const RESOLVED: DataProfileResult = {
    summary: "A synthetic cohort.",
    profiledAt: "2026-08-01T00:00:00.000Z",
    groups: [
        {
            id: "per-subject-calls",
            name: "per-subject variant calls",
            memberRepresents: "one subject's small-variant calls",
            description: "Small-variant calls, one member per subject.",
            role: "data",
            category: "variant-calls",
            count: SUBJECTS,
            fileCount: SUBJECTS * 2,
            totalBytes: 4096,
            displayPattern: "data/inputs/vcf/<id>.vcf.gz",
            formats: [{ format: "vcf", count: SUBJECTS }],
            slots: [{ id: "set-1.slot-1", location: "name", index: 1, tokenClass: "digits-fixed", distinctValues: SUBJECTS, sampleValues: ["0001", "0002"] }],
            memberAnnotations: [{ path: "data/inputs/vcf/SUBJ_0001.vcf.gz", note: "The only member carrying a contig header." }],
        },
        {
            id: "sample-sheets",
            name: "sample sheets",
            memberRepresents: "one cohort's annotation table",
            description: "Specimen annotations.",
            role: "metadata",
            category: "sample-annotation",
            count: SHEETS,
            fileCount: SHEETS,
            totalBytes: 512,
            displayPattern: "data/inputs/meta/sheet_<digits>.csv",
            formats: [{ format: "csv", count: SHEETS }],
            memberAnnotations: [{ path: "data/inputs/meta/sheet_1.csv", note: "Carries the subject-to-arm mapping." }],
        },
        {
            id: "unclassified",
            name: "unclassified",
            memberRepresents: "one file no operation claimed",
            description: "Swept residue.",
            role: "data",
            category: "other",
            categoryLabel: "unclassified",
            count: 1,
            fileCount: 1,
            totalBytes: 10,
            displayPattern: "data/inputs",
            formats: [{ format: "txt", count: 1 }],
            unclassified: true,
        },
    ],
    dimensions: [
        {
            label: "subject",
            category: "subject",
            scope: "biological",
            description: "The individual each member was taken from.",
            observations: [
                {
                    kind: "slot",
                    groupIds: ["per-subject-calls"],
                    slotId: "set-1.slot-1",
                    tokenClass: "digits-fixed",
                    cardinality: SUBJECTS,
                    sampleValues: ["0001", "0002"],
                },
                { kind: "column", path: "data/inputs/meta/sheet_1.csv", column: "subject_id", exampleValues: ["0001"], distinctValues: 402 },
            ],
            reconciliations: [{ note: "The sheet names two subjects no file exists for.", delta: 2 }],
        },
        {
            label: "arm",
            category: "cohort-arm",
            scope: "biological",
            observations: [{ kind: "column", path: "data/inputs/meta/sheet_1.csv", column: "arm", exampleValues: ["treated", "control"], distinctValues: 2 }],
        },
    ],
};

/** A snapshot of the kinds era, indexed the way that era indexed it. */
const LEGACY: DataProfileResult = {
    summary: "A synthetic cohort, profiled under the previous model.",
    profiledAt: "2026-02-01T00:00:00.000Z",
    kinds: [
        {
            name: "per-subject variant calls",
            memberRepresents: "one subject's somatic variant calls",
            description: "Small-variant calls, one file per subject.",
            count: SUBJECTS,
            pathPattern: "data/inputs/vcf/*.vcf.gz",
            format: "vcf",
        },
        {
            name: "sample sheets",
            memberRepresents: "one cohort's annotation table",
            description: "Specimen annotations.",
            count: SHEETS,
            pathPattern: "data/inputs/meta/*.csv",
            format: "csv",
        },
    ],
    axes: [{ label: "subject", cardinality: SUBJECTS, exampleValues: ["0001", "0002"] }],
};

describe("a snapshot of the groups era", () => {
    it("writes three tiers: one per group, one per dimension, one per annotated member", () => {
        const rows = buildProfileIndexRows({ result: RESOLVED, scan: scanFixture(), root: "" });

        expect(rows.filter((r) => r.type === "input-group")).toHaveLength(3);
        expect(rows.filter((r) => r.type === "input-dimension")).toHaveLength(2);
        expect(rows.filter((r) => r.type === "input")).toHaveLength(2);
        expect(rows).toHaveLength(7);
    });

    it("writes no row for a member the agent did not annotate", () => {
        const rows = buildProfileIndexRows({ result: RESOLVED, scan: scanFixture(), root: "" });
        expect(rows.some((r) => r.entry.includes("SUBJ_0002"))).toBe(false);
        expect(rows.some((r) => r.entry.includes("sheet_2.csv"))).toBe(false);
        // The whole point of the tier bound: rows scale with judgement, not with files.
        expect(rows.length).toBeLessThan(TOTAL_FILES);
    });

    it("embeds the text of a group from its meaning, category, and description, and carries the template and counts as details", () => {
        const row = presentFind(buildProfileIndexRows({ result: RESOLVED, root: "" }), (r) => r.details?.group === "per-subject-calls");

        expect(row.entry).toBe("group/per-subject-calls");
        expect(fileIndexText(row)).toBe(row.description ?? "");
        expect(row.description).toContain("one member is one subject's small-variant calls");
        expect(row.description).toContain("Small-variant calls, one member per subject.");
        expect(row.description).toContain("variant-calls");
        expect(row.details).toMatchObject({
            name: "per-subject variant calls",
            role: "data",
            category: "variant-calls",
            pathPattern: "data/inputs/vcf/<id>.vcf.gz",
            count: SUBJECTS,
            fileCount: SUBJECTS * 2,
            slots: [{ id: "set-1.slot-1", location: "name", tokenClass: "digits-fixed", distinctValues: SUBJECTS }],
        });
    });

    it("names the swept residue as a group like any other, so the sweep is searchable", () => {
        const row = presentFind(buildProfileIndexRows({ result: RESOLVED, root: "" }), (r) => r.details?.group === "unclassified");
        expect(row).toMatchObject({ type: "input-group", details: { unclassified: true, categoryLabel: "unclassified" } });
    });

    it("embeds the text of a dimension from its label, category, and observation summaries", () => {
        const row = presentFind(buildProfileIndexRows({ result: RESOLVED, root: "" }), (r) => r.details?.dimension === "subject");

        expect(row.entry).toBe("dimension/subject");
        expect(fileIndexText(row)).toContain("subject — subject, a biological dimension");
        expect(fileIndexText(row)).toContain("slot set-1.slot-1 (digits-fixed, 400 values, e.g. 0001, 0002)");
        expect(fileIndexText(row)).toContain("column subject_id of data/inputs/meta/sheet_1.csv, 402 values");
        // Disagreeing observations both stand — no canonical cardinality anywhere.
        expect(row.details?.cardinalities).toEqual([SUBJECTS, 402]);
        expect(row.details?.groups).toEqual(["per-subject-calls"]);
    });

    it("addresses an annotated member by its path in the analysis and composes its group's meaning into the text", () => {
        const row = presentFind(buildProfileIndexRows({ result: RESOLVED, root: "" }), (r) => r.entry === "data/inputs/vcf/SUBJ_0001.vcf.gz");

        expect(row).toMatchObject({ type: "input", format: "vcf" });
        expect(row.details).toBeUndefined();
        expect(fileIndexText(row)).toBe(
            "data/inputs/vcf/SUBJ_0001.vcf.gz | vcf | The only member carrying a contig header. In per-subject variant calls, where one member is one subject's small-variant calls.",
        );
    });

    it("addresses the member of a source by its path below the root of the source, and drops a member outside it", () => {
        const sourceRoot = "/project/src1";
        const result: DataProfileResult = {
            ...RESOLVED,
            groups: (RESOLVED.groups ?? []).map((group) => ({
                ...group,
                memberAnnotations: (group.memberAnnotations ?? []).map((annotation) => ({
                    ...annotation,
                    path: annotation.path.startsWith("data/inputs/vcf/") ? `${sourceRoot}/${annotation.path.slice("data/inputs/".length)}` : annotation.path,
                })),
            })),
        };

        const members = buildProfileIndexRows({ result, root: sourceRoot }).filter((r) => r.type === "input");

        expect(members.map((r) => r.entry)).toEqual(["vcf/SUBJ_0001.vcf.gz"]);
    });

    it("templates every row deterministically — the same record gives the same rows", () => {
        const args = { result: RESOLVED, scan: scanFixture(), root: "" };
        expect(buildProfileIndexRows(args)).toEqual(buildProfileIndexRows(args));
    });

    it("costs round trips that scale with judgement, not with files", () => {
        const rows = buildProfileIndexRows({ result: RESOLVED, scan: scanFixture(), root: "" });
        expect(Math.ceil(rows.length / 256)).toBe(1);
    });
});

describe("a snapshot of the kinds era", () => {
    it("keeps the kind and entity tiers it was written with", () => {
        const rows = buildProfileIndexRows({ result: LEGACY, scan: scanFixture(), root: "" });

        expect(rows.filter((r) => r.type === "input-kind")).toHaveLength(2);
        expect(rows.filter((r) => r.type === "input")).toHaveLength(SUBJECTS);
        expect(rows.filter((r) => r.type === "input-group")).toHaveLength(0);
        expect(rows.filter((r) => r.type === "input-dimension")).toHaveLength(0);
    });

    it("labels its entity rows with the axis the profile named", () => {
        const rows = buildProfileIndexRows({ result: LEGACY, scan: scanFixture(), root: "" });
        const entity = presentFind(rows, (r) => r.type === "input");
        expect(entity.details?.axis).toBe("subject");
        expect(fileIndexText(entity)).toContain("one subject's somatic variant calls");
    });

    it("falls back to the notable files when a legacy profile carried no structure at all", () => {
        const rows = buildProfileIndexRows({
            result: {
                summary: "Three matrices.",
                profiledAt: "2026-01-01T00:00:00.000Z",
                files: [{ path: "data/inputs/meta/sheet_1.csv", description: "Specimen annotations.", dataType: "sample-annotation" }],
            },
            root: "",
        });
        expect(rows).toHaveLength(1);
        expect(presentAt(rows, 0)).toMatchObject({ type: "input", entry: "data/inputs/meta/sheet_1.csv", description: "Specimen annotations." });
        expect(fileIndexText(presentAt(rows, 0))).toBe("data/inputs/meta/sheet_1.csv | sample-annotation | Specimen annotations.");
    });

    it("gives details to each pattern row and to no file row", () => {
        const resolved = buildProfileIndexRows({ result: RESOLVED, root: "" });
        for (const row of resolved) expect(row.details === undefined).toBe(row.type === "input");

        const legacy = buildProfileIndexRows({ result: LEGACY, scan: scanFixture(), root: "" });
        for (const entity of legacy.filter((r) => r.type === "input")) {
            expect(entity.details?.entity).toBeDefined();
            expect(entity.entry.startsWith("entity/")).toBe(true);
        }
    });
});
