import { describe, expect, it } from "bun:test";

import { datasetFileOf, NewFileRegionSchema, UpdateFileRegionSchema } from "../file-regions.js";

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
            expect(UpdateFileRegionSchema.safeParse({ name }).success).toBe(false);
        }
        // 100 characters are 200 UTF-16 code units here.
        expect(refusalOf(region({ name: "🧬".repeat(100) }))).toBe("accepted");
        expect(refusalOf(region({ versionTag: "" }))).toBe("versionTag");
        expect(refusalOf(region({ versionTag: null }))).toBe("accepted");
        expect(refusalOf(region({ place: { kind: "cells", map: "", corners: square } }))).toBe("place.map");
    });
});

describe("a change of a region", () => {
    it("takes a name, a place, or both, and no other member", () => {
        const takes = (change: object): boolean => UpdateFileRegionSchema.safeParse(change).success;
        for (const change of [{ name: "Edge" }, { place: image }, { name: "Edge", place: volume }]) expect(takes(change)).toBe(true);
        for (const change of [{}, { name: "Edge", versionTag: "v2" }, { place: { ...image, corners: [...square, [0, 0]] } }]) expect(takes(change)).toBe(false);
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
