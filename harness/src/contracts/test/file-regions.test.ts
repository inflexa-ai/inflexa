import { describe, expect, it } from "bun:test";
import { z } from "zod";

import { parseJsonAs } from "../../lib/parse-json.js";
import { datasetFileOf, FileRegionsSchema, NewFileRegionSchema, reloadMessageOf, UpdateFileRegionSchema } from "../file-regions.js";
import { ViewSchema } from "../view.js";

const UPDATED_AT = "2026-12-26T10:00:00.123Z";
const refusalOfChange = (change: object): string =>
    UpdateFileRegionSchema.safeParse({ updatedAt: UPDATED_AT, ...change }).error?.issues[0]?.path.join(".") ?? "accepted";

const square = [
    [0, 0],
    [10, 0],
    [10, 5],
    [0, 5],
];
const image = { kind: "image", image: null, layers: null, corners: square };
const volume = {
    kind: "volume",
    plane: "axial",
    corners: [
        [-10.5, 4, 12.25],
        [3, 4, 12.5],
        [3, 9, 13],
    ],
    through: null,
};
const region = (members: object): object => ({ path: "a.tif", versionTag: "v1", name: "Tumor", place: image, ...members });

function refusalOf(value: unknown): string {
    const parsed = NewFileRegionSchema.safeParse(value);
    return parsed.success ? "accepted" : (parsed.error.issues[0]?.path.join(".") ?? "");
}

describe("a new region", () => {
    it("scenario: An oblique scan", () => {
        const place = { ...volume, through: [3, 9, 40.5] };
        expect(NewFileRegionSchema.parse(region({ place }))).toMatchObject({ place });
        expect(refusalOf(region({ place: { ...volume, corners: square } }))).toStartWith("place.corners.0");
        expect(refusalOf(region({ place: { ...volume, layers: null } }))).toBe("place");
    });

    it("scenario: A shape that is closed two times", () => {
        expect(refusalOf(region({ place: { ...image, corners: [...square, [0, 0]] } }))).toBe("place.corners");
        expect(refusalOf(region({ place: { ...volume, corners: [...volume.corners, volume.corners[0]] } }))).toBe("place.corners");
    });

    it("takes 3 to 64 corners with finite numbers", () => {
        const corners = (count: number): number[][] => Array.from({ length: count }, (_, at) => [at, at * at]);
        expect(refusalOf(region({ place: { ...image, corners: corners(2) } }))).toBe("place.corners");
        expect(refusalOf(region({ place: { ...image, corners: corners(3) } }))).toBe("accepted");
        expect(refusalOf(region({ place: { ...image, corners: corners(64) } }))).toBe("accepted");
        expect(refusalOf(region({ place: { ...image, corners: corners(65) } }))).toBe("place.corners");
        expect(refusalOf(region({ place: { ...image, corners: [...corners(3), [Number.POSITIVE_INFINITY, 0]] } }))).toBe("place.corners.3.0");
    });

    it("takes whole layers of an image from 0, the first one not after the last one", () => {
        for (const layers of [null, [0, 0], [2, 7]]) expect(refusalOf(region({ place: { ...image, layers } }))).toBe("accepted");
        expect(refusalOf(region({ place: { ...image, layers: [7, 2] } }))).toBe("place.layers");
        expect(refusalOf(region({ place: { ...image, layers: [-1, 2] } }))).toBe("place.layers.0");
        expect(refusalOf(region({ place: { ...image, layers: [0.5, 2] } }))).toBe("place.layers.0");
    });

    it("scenario: A name with a line break", () => {
        for (const name of ["", "a\nb", "a\u0085b", "a\u2028b", "a\u202eb", "\ufeffa", "\ud800", "x".repeat(101)]) {
            expect(refusalOf(region({ name }))).toBe("name");
            expect(refusalOfChange({ name })).toBe("name");
        }
        // 100 characters are 200 UTF-16 code units here.
        expect(refusalOf(region({ name: "🧬".repeat(100) }))).toBe("accepted");
        expect(refusalOf(region({ versionTag: "" }))).toBe("versionTag");
        expect(refusalOf(region({ versionTag: null }))).toBe("accepted");
        expect(refusalOf(region({ place: { kind: "cells", map: "", corners: square } }))).toBe("place.map");
    });
});

describe("a region of many outlines", () => {
    const outlines = (count: number): number[][][] => Array.from({ length: count }, (_, at) => square.map(([x = 0, y = 0]) => [x + 20 * at, y]));
    const cells = { kind: "cells", map: "X_umap", corners: square };

    it("scenario: The largest nuclei", () => {
        for (const place of [
            { ...image, moreOutlines: outlines(49) },
            { ...cells, moreOutlines: outlines(1) },
        ]) {
            expect(NewFileRegionSchema.parse(region({ place }))).toMatchObject({ place });
        }
    });

    it("scenario: An outline too many", () => {
        expect(refusalOf(region({ place: { ...image, moreOutlines: outlines(99) } }))).toBe("accepted");
        expect(refusalOf(region({ place: { ...image, moreOutlines: outlines(100) } }))).toBe("place.moreOutlines");
        expect(refusalOf(region({ place: { ...image, moreOutlines: [] } }))).toBe("place.moreOutlines");
        expect(refusalOf(region({ place: { ...image, moreOutlines: null } }))).toBe("place.moreOutlines");
    });

    it("scenario: A list that is far too long", () => {
        const long = Array.from({ length: 200_000 }, () => 1);
        const issuesOf = (place: object): number => NewFileRegionSchema.safeParse(region({ place })).error?.issues.length ?? 0;
        for (const place of [
            { ...image, corners: long },
            { ...image, moreOutlines: long },
            { ...image, moreOutlines: [long] },
            { kind: "cell_groups", column: "leiden", values: long },
        ]) {
            const issues = issuesOf(place);
            expect(issues).toBeGreaterThan(0);
            expect(issues).toBeLessThanOrEqual(102);
        }
    });

    it("checks each outline as the first one", () => {
        expect(refusalOf(region({ place: { ...image, moreOutlines: [square, square.slice(0, 2)] } }))).toBe("place.moreOutlines.1");
        expect(refusalOf(region({ place: { ...cells, moreOutlines: [[...square, [0, 0]]] } }))).toBe("place.moreOutlines.0");
        expect(refusalOf(region({ place: { ...volume, moreOutlines: [volume.corners] } }))).toBe("place");
    });
});

describe("a region of groups of cells", () => {
    const groups = (values: readonly string[], members: object = {}): object => ({ kind: "cell_groups", column: "leiden", values, ...members });
    const names = (count: number): string[] => Array.from({ length: count }, (_, at) => String(at));

    it("scenario: Two clusters", () => {
        const place = groups(["3", "7"]);
        expect(NewFileRegionSchema.parse(region({ place }))).toMatchObject({ place });
        expect(refusalOf(region({ place: groups(["3"], { map: "X_umap" }) }))).toBe("place");
    });

    it("scenario: Too many groups", () => {
        expect(refusalOf(region({ place: groups(names(100)) }))).toBe("accepted");
        expect(refusalOf(region({ place: groups(names(101)) }))).toBe("place.values");
        expect(refusalOf(region({ place: groups([]) }))).toBe("place.values");
        expect(refusalOf(region({ place: groups(["x".repeat(65_537)]) }))).toBe("place.values");
        expect(refusalOf(region({ place: groups(["a\u0000"]) }))).toBe("place");
    });
});

describe("a change of a region", () => {
    const refusedAt = refusalOfChange;

    it("scenario: A page that is older than its host", () => {
        const messageOf = (change: object): string | undefined => {
            const { error } = UpdateFileRegionSchema.safeParse(change);
            return error === undefined ? "accepted" : reloadMessageOf(error);
        };
        expect(messageOf({ name: "Edge" })).toBe("Reload the page");
        expect(messageOf({ name: "" })).toBe("Reload the page");
        for (const updatedAt of ["today", "2026-12-26T10:00:00.1231Z", "2026-12-26T10:00:00Z", "2026-12-26T11:00:00.123+01:00", "0000-01-01T00:00:00.000Z"]) {
            expect(messageOf({ name: "Edge", updatedAt })).toBe("Reload the page");
        }
        expect(messageOf({ name: "", updatedAt: UPDATED_AT })).toBeUndefined();
        expect(messageOf({ name: "Edge", updatedAt: UPDATED_AT })).toBe("accepted");
    });

    it("takes a name, a place with the version of the file, or both", () => {
        for (const change of [
            { name: "Edge" },
            { place: image, versionTag: "v2" },
            { place: image, versionTag: null },
            { name: "Edge", place: volume, versionTag: "v2" },
        ]) {
            expect(refusedAt(change)).toBe("accepted");
        }
        expect(refusedAt({})).toBe("");
        expect(refusedAt({ place: { ...image, corners: [...square, [0, 0]] }, versionTag: "v2" })).toBe("place.corners");
    });

    it("scenario: A new place with no version", () => {
        expect(refusedAt({ place: image })).toBe("versionTag");
        expect(refusedAt({ name: "Edge", versionTag: "v2" })).toBe("versionTag");
        expect(refusedAt({ name: "Edge", versionTag: null })).toBe("versionTag");
    });
});

describe("the one file of a dataset", () => {
    it("scenario: A Zarr store", () => {
        expect(datasetFileOf(["X", ".zattrs", ".zgroup"])).toBe(".zgroup");
        expect(datasetFileOf([".zarray", ".zattrs", "zarr.json"])).toBe("zarr.json");
    });

    it("is the slice with the smallest name by code unit", () => {
        expect(datasetFileOf(["b.dcm", "B.dcm", "a.dcm", "DICOMDIR", "0.txt"])).toBe("B.dcm");
        expect(datasetFileOf(["IM2", "IM10", "README"])).toBe("IM10");
        expect(datasetFileOf(["notes.txt"])).toBeUndefined();
    });
});

const lasso = {
    kind: "lasso",
    x: { column: "log2FoldChange", log: false, zero: null },
    y: { column: "padj", log: true, zero: 1e-300 },
    corners: [
        [1.2, 0.001],
        [4.8, 0.001],
        [4.8, 1e-40],
    ],
};
const box = { kind: "box", x: { column: "UMAP1", from: 0, to: 4 }, y: { column: "UMAP2", from: -2, to: 1.5 } };
const part = { kind: "values", column: "gene", values: ["TP53"], group: { column: "batch", value: "B2" } };
const named = (values: readonly string[]): object => ({ kind: "values", column: "gene", values });
const rows = (rule: object, members: object = {}): object => ({ kind: "table", sheet: null, nameColumn: "gene", rule, ...members });

describe("a region on a table", () => {
    it("scenario: The rules of a selection", () => {
        for (const rule of [lasso, box, part, named(["TP53", "MYC"])]) {
            const place = rows(rule, { sheet: "QC" });
            expect(NewFileRegionSchema.parse(region({ place }))).toMatchObject({ place });
        }
        expect(refusalOf(region({ place: rows(box, { nameColumn: null }) }))).toBe("accepted");
    });

    it("scenario: A row number", () => {
        expect(refusalOf(region({ place: rows({ kind: "rows", rows: [{ row: 3, name: "TP53" }] }) }))).toBe("place.rule.kind");
        expect(refusalOf(region({ place: rows({ kind: "column", column: "gene" }) }))).toBe("place.rule.kind");
        expect(refusalOf(region({ place: rows({ kind: "range", column: "percent_mt", from: 12, to: 40 }) }))).toBe("place.rule.kind");
    });

    it("scenario: Too many names", () => {
        const genes = (count: number): string[] => Array.from({ length: count }, (_, at) => `G${at}`);
        expect(refusalOf(region({ place: rows(named(genes(1_000))) }))).toBe("accepted");
        expect(refusalOf(region({ place: rows(named(genes(1_001))) }))).toBe("place.rule.values");
        expect(refusalOf(region({ place: rows(named([])) }))).toBe("place.rule.values");
        expect(refusalOf(region({ place: rows(named(["x".repeat(65_537)])) }))).toBe("place.rule.values");
    });

    it("refuses a text that the database cannot hold", () => {
        expect(refusalOf(region({ place: rows(named(["a\u0000"])) }))).toBe("place");
        expect(refusalOf(region({ place: rows({ ...part, column: "\ud800" }) }))).toBe("place");
        expect(refusalOf(region({ place: rows(box, { nameColumn: "\u0000" }) }))).toBe("place");
        // A header of a table can hold a line break.
        expect(refusalOf(region({ place: rows(box, { nameColumn: "gene\nname" }) }))).toBe("accepted");
    });
});

describe("the regions that an app reads", () => {
    const stored = (place: object): object => ({
        ...{ id: "r1", name: "Up", versionTag: null, place, author: null, byAgent: false },
        ...{ createdAt: "2026-12-28T00:00:00.000Z", updatedAt: "2026-12-28T00:00:00.000Z" },
    });

    it("scenario: A kind that this version does not know", () => {
        const { regions } = FileRegionsSchema.parse({ regions: [stored(image), stored({ kind: "sphere", center: [1, 2, 3], radius: 4 })] });
        expect(regions.map(({ name, place }) => [name, place.kind])).toEqual([
            ["Up", "image"],
            ["Up", "unknown"],
        ]);
        const unknown = regions[1]?.place;
        expect(unknown).toEqual({ kind: "unknown", stored: "sphere" });
        // A host that is older than the region gives it on to an app, thus the second read keeps the raw kind.
        expect(FileRegionsSchema.parse({ regions }).regions).toEqual(regions);
    });

    it("scenario: An app of an earlier version", () => {
        // The places of 0.69.0 that this file can have, with its way to read a place that it does not know.
        const corners = z
            .array(z.tuple([z.number(), z.number()]))
            .min(3)
            .max(64);
        const earlier = z.union([
            z.discriminatedUnion("kind", [
                z.strictObject({
                    kind: z.literal("image"),
                    image: z.string().nullable(),
                    layers: z.tuple([z.int(), z.int()]).nullable(),
                    corners,
                }),
                z.strictObject({ kind: z.literal("cells"), map: z.string(), corners }),
            ]),
            z.looseObject({ kind: z.string() }).transform(({ kind }) => ({ kind: "unknown", stored: kind })),
        ]);
        const one = { kind: "cells", map: "X_umap", corners: square };
        const given = FileRegionsSchema.parse({
            regions: [
                stored(image),
                stored(one),
                stored({ ...image, moreOutlines: [square] }),
                stored({ ...one, moreOutlines: [square] }),
                stored({ kind: "cell_groups", column: "leiden", values: ["3"] }),
            ],
        });
        const read = parseJsonAs(JSON.stringify(given), z.object({ regions: z.array(z.object({ place: earlier })) }));
        const places: unknown[] = read.regions.map(({ place }) => place);
        expect(places).toEqual([
            image,
            one,
            { kind: "unknown", stored: "image" },
            { kind: "unknown", stored: "cells" },
            { kind: "unknown", stored: "cell_groups" },
        ]);
    });

    it("scenario: The two meanings of rows", () => {
        expect(refusalOf(region({ place: { ...rows(box), kind: "rows" } }))).toBe("place.kind");
    });

    it("nobody saves an unknown kind", () => {
        expect(refusalOf(region({ place: { kind: "unknown", stored: "sphere" } }))).toBe("place.kind");
        expect(refusalOfChange({ place: { kind: "unknown", stored: "sphere" }, versionTag: null })).not.toBe("accepted");
    });
});

describe("the open view of a table with a region", () => {
    const table = (selection: object): unknown => ViewSchema.safeParse({ kind: "table", source: { path: "/a/de.csv" }, selection }).data;

    it("scenario: A person presses a region", () => {
        const rule = { kind: "saved", id: "r1", name: "Up" };
        const read = { rows: 100_000, of: 2_400_000 };
        expect(table({ rule, count: 312, names: ["TP53"], read })).toMatchObject({ selection: { rule, count: 312, read } });
        expect(table({ rule: box, count: 2 })).toMatchObject({ selection: { read: null } });
    });
});
