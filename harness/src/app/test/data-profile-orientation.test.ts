/** The orientation that a planner and a step read (data-profile-init spec, "The orientation gives each item with its path and its note"). */

import { describe, expect, it } from "bun:test";

import { facts, fileItem, groupItem, overview, partitionOf, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileItem, DataProfileResult } from "../../contracts/data-profile.js";
import { sourceProfileResult } from "../__fixtures__/session-profiles.js";
import {
    buildIndexRootProfilesOrientation,
    DATA_PROFILE_ORIENTATION_MAX_CHARS,
    MAX_PROJECTED_INDEX_ROOTS,
    type OrientedIndexRoot,
} from "../data-profile-orientation.js";

const COUNTS = fileItem(
    "raw/counts.tsv",
    { description: "Raw counts of each gene for 12 mice.", kind: "count-matrix" },
    { formats: [{ format: "tsv", count: 1 }], header: { path: "raw/counts.tsv", fields: { columns: "gene_id, M01, M02" } } },
);
const SHEET = fileItem("raw/sheet.csv", {
    description: "The genotype and the treatment of each mouse.",
    kind: "sample-sheet",
    watchOut: "M09 has no counts.",
});
const CALLS = groupItem(
    "somatic calls",
    "raw/calls/<id>.vcf",
    { description: "The somatic calls of one patient.", kind: "variant-calls" },
    {
        slots: [{ location: "name", index: 0, tokenClass: "digits-fixed", distinct: 40, sample: ["001", "002", "003"] }],
        companions: {
            expected: [".tbi"],
            completeMembers: 39,
            incompleteMembers: 1,
            incompleteSample: [{ path: "raw/calls/007.vcf", missing: [".tbi"] }],
        },
    },
);
const VARIES = overview({
    varies: [
        {
            name: "treatment",
            seenIn: [{ kind: "column", path: "raw/sheet.csv", column: "treatment", values: { distinct: 2, sample: ["LPS", "vehicle"], wholeFile: true } }],
        },
        { name: "cell type", seenIn: [{ kind: "column", path: "raw/atlas.h5ad", column: "cell_type", values: null }] },
    ],
});

/** The orientation of a view with one index root. */
function orientationOf(result: DataProfileResult, maxChars?: number): string {
    const text = buildIndexRootProfilesOrientation([profiledSource("src1", 1, { result })], maxChars);
    if (text === undefined) throw new Error("a completed profile gives an orientation");
    return text;
}

function many(count: number, description: string): DataProfileItem[] {
    return Array.from({ length: count }, (_, i) => fileItem(`raw/file_${i}.csv`, { description: `${description} ${i}`, kind: "measurements" }));
}

describe("The orientation gives each item with its path and its note", () => {
    const text = orientationOf(profileResult([CALLS, COUNTS, SHEET], { overview: VARIES }));
    const lines = text.split("\n");

    it("each item has a path that a step can open, and a group has its pattern", () => {
        expect(lines).toContain("- /project/src1/raw/counts.tsv (tsv, count-matrix) — Raw counts of each gene for 12 mice.");
        expect(lines).toContain("- somatic calls: /project/src1/raw/calls/<id>.vcf (40 files, vcf, variant-calls) — The somatic calls of one patient.");
    });

    it("the columns, the varying names, a missing index, and a warning ride with their item", () => {
        const after = (start: string): string[] => lines.slice(lines.findIndex((line) => line.startsWith(start)) + 1);
        expect(after("- /project/src1/raw/counts.tsv")[0]).toBe("  columns: gene_id, M01, M02");
        expect(after("- somatic calls").slice(0, 2)).toEqual([
            "  varies in the names: 40 values (001, 002, 003, …)",
            "  no .tbi for 1 of 40, for example /project/src1/raw/calls/007.vcf",
        ]);
        expect(after("- /project/src1/raw/sheet.csv")[0]).toBe("  watch out: M09 has no counts.");
    });

    it("gives what varies with the values of the host, and only the place when the host has none", () => {
        expect(lines).toContain("- treatment: 2 values (LPS, vehicle) in column treatment of /project/src1/raw/sheet.csv");
        expect(lines).toContain("- cell type: column cell_type of /project/src1/raw/atlas.h5ad");
    });

    it("says that a count covers only the first rows of a large table", () => {
        const values = { distinct: 7, sample: ["d0"], wholeFile: false };
        const varies = [{ name: "day", seenIn: [{ kind: "column" as const, path: "raw/sheet.csv", column: "day", values }] }];
        const partial = orientationOf(profileResult([SHEET], { overview: overview({ varies }) }));
        expect(partial).toContain("- day: 7 values (d0, …) in the first rows of column day of /project/src1/raw/sheet.csv");
    });

    it("says a doubt about the organism, and an organism that nothing names", () => {
        const doubt = { scientificName: "Mus musculus", taxonId: "10090", source: "document", confidence: "low", notes: "The sheet says human." } as const;
        const withOrganism = (organism: typeof doubt | null): string => orientationOf(profileResult([SHEET], { overview: overview({ organism }) }));
        expect(withOrganism(doubt)).toContain("Organism: Mus musculus (taxon 10090) [low confidence: The sheet says human.]");
        expect(withOrganism(null)).toContain("Organism: nothing in the data names it");
    });

    it("shows an item with no note with its facts, and says that it has no description yet", () => {
        const factsOnly = profileResult([{ ...SHEET, note: null }], { overview: null });
        expect(orientationOf(factsOnly).split("\n")).toEqual([
            'Index root /project/src1 "Source named src1"',
            "Files: 1 · 0 unclassified · 0 quarantined",
            "No agent described these files yet.",
            "Items (1):",
            "- /project/src1/raw/sheet.csv (csv) — no description yet",
        ]);
    });
});

describe("the bound", () => {
    it("cuts the descriptions before an item goes", () => {
        const items = many(30, "A long description of a file of readings. ".repeat(12));
        const text = orientationOf(profileResult(items));

        expect(text.length).toBeLessThanOrEqual(DATA_PROFILE_ORIENTATION_MAX_CHARS);
        for (const item of items) expect(text).toContain(`/project/src1/${item.id} `);
        expect(text).toEndWith("… trimmed to fit");
    });

    it("states how many items it leaves out when the paths alone do not fit", () => {
        const items = many(60, "x");
        const text = orientationOf(profileResult(items), 900);
        const shown = text.split("\n").filter((line) => line.startsWith("- /project/src1/")).length;

        expect(text.length).toBeLessThanOrEqual(900);
        expect(shown).toBeGreaterThan(0);
        expect(text).toContain(`…and ${60 - shown} more items`);
    });

    it("keeps the accounting in a cut to almost nothing, with an incomplete scan", () => {
        const partition = partitionOf([SHEET], { unclassifiedFiles: 3, scanTruncated: true });
        const text = orientationOf(profileResult([SHEET], { partition }), 120);

        expect(text.length).toBeLessThanOrEqual(120);
        expect(text.split("\n")[1]).toStartWith("Files: 1 · 3 unclassified · 0 quarantined · SCAN INCOMPLETE");
    });

    it("folds the line breaks of a description, thus one item stays one line", () => {
        const item = { ...SHEET, facts: facts("raw/sheet.csv"), note: { description: "First.\n\nSecond.", kind: "document" } as const };
        expect(orientationOf(profileResult([item]))).toContain("— First. Second.");
    });
});

/** A completed source with its result, as the reader gives a source within its bound. */
function profiledSource(indexRootId: string, fileCount: number, overrides: Partial<OrientedIndexRoot> = {}): OrientedIndexRoot {
    return {
        indexRootId,
        name: `Source named ${indexRootId}`,
        status: "completed",
        error: null,
        hasResult: true,
        withheld: null,
        withheldItems: new Map(),
        result: sourceProfileResult(indexRootId, fileCount),
        fileCount,
        ...overrides,
    };
}

describe("the profiles of the sources of a view", () => {
    it("projects each source apart, under its path and its quoted name, in the order of the view, with its paths under the source", () => {
        const text = buildIndexRootProfilesOrientation([profiledSource("src2", 5), profiledSource("src1", 3)]) ?? "";

        expect(text.indexOf('Index root /project/src2 "Source named src2"')).toBe(0);
        expect(text.indexOf('Index root /project/src1 "Source named src1"')).toBeGreaterThan(text.indexOf("The study of src2."));
        expect(text).toContain("The study of src1.");
        expect(text).toContain("- /project/src1/raw/s1.fastq (csv, reads) — The first sample of src1.");
        expect(text).not.toContain("Other profiled index roots");
    });

    it("marks a source whose re-profile runs as provisional", () => {
        const text = buildIndexRootProfilesOrientation([profiledSource("src1", 3, { status: "running" })]) ?? "";

        expect(text).toContain('Index root /project/src1 "Source named src1" — PROVISIONAL: a re-profile is in progress');
    });

    it("gives nothing when no source holds a profile", () => {
        expect(
            buildIndexRootProfilesOrientation([profiledSource("src1", 0, { status: "running", hasResult: false, result: null, fileCount: null })]),
        ).toBeUndefined();
        expect(buildIndexRootProfilesOrientation([])).toBeUndefined();
    });

    it("stays within the one bound for many sources, and names each source past it by its id and its file count", () => {
        const sources = Array.from({ length: 10 }, (_, index) =>
            index < MAX_PROJECTED_INDEX_ROOTS ? profiledSource(`s${index}`, 10 + index) : profiledSource(`s${index}`, 10 + index, { result: null }),
        );

        const text = buildIndexRootProfilesOrientation(sources) ?? "";

        expect(text.length).toBeLessThanOrEqual(DATA_PROFILE_ORIENTATION_MAX_CHARS);
        for (let index = 0; index < 10; index++) {
            if (index < MAX_PROJECTED_INDEX_ROOTS) expect(text).toContain(`Index root /project/s${index} `);
            else expect(text).toContain(`- s${index}: ${10 + index} files`);
        }
        expect(text).not.toContain("Index root /project/s4");
    });

    it("projects the first sources that hold a result, also when the read gave more results than the bound holds", () => {
        const text = buildIndexRootProfilesOrientation(Array.from({ length: 6 }, (_, index) => profiledSource(`s${index}`, 1))) ?? "";

        expect(text).toContain(`Index root /project/s${MAX_PROJECTED_INDEX_ROOTS - 1} `);
        expect(text).toContain(`- s${MAX_PROJECTED_INDEX_ROOTS}: 1 file`);
    });

    it("keeps a view of hundreds of sources within the bound, and counts the names that the bound does not hold", () => {
        const sources = Array.from({ length: 400 }, (_, index) =>
            profiledSource(`source-${index}`, index, index < MAX_PROJECTED_INDEX_ROOTS ? {} : { result: null }),
        );

        const text = buildIndexRootProfilesOrientation(sources) ?? "";

        expect(text.length).toBeLessThanOrEqual(DATA_PROFILE_ORIENTATION_MAX_CHARS);
        const head = text.split("\n").find((line) => line.startsWith("Other profiled index roots, by id and file count ("));
        expect(head).toEndWith(" of 396):");
    });
});
