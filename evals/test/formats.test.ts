import { describe, expect, test } from "bun:test";

import { formatCases } from "../cases/formats.js";

const graderOf = (id: string) => formatCases.find((c) => c.id === id)?.grade ?? (() => ({ pass: false, detail: `no case ${id}` }));

function xml(pixels: string, names: readonly string[]): string {
    return `<OME xmlns="x"><Image ID="Image:0"><Pixels ID="Pixels:0" SizeX="512" SizeY="512" ${pixels}>${names.map((name, at) => `<Channel ID="Channel:0:${at}" Name="${name}"/>`).join("")}</Pixels></Image></OME>`;
}

function grade(files: Readonly<Record<string, string>>, id = "format-image") {
    return graderOf(id)({ calls: [], asks: [], text: "", finishReason: "stop", stepFinishes: ["stop"], capped: false, files });
}

const SIZE = 'PhysicalSizeX="0.325" PhysicalSizeXUnit="µm" PhysicalSizeY="0.325" PhysicalSizeYUnit="µm"';
const NAMES = ["DAPI", "CD3", "CD20"];

describe("format-image", () => {
    test("passes on the channels and the pixel size, also with the default unit", () => {
        expect(grade({ "a.ome.tif": xml(SIZE, NAMES) }).pass).toBe(true);
        expect(grade({ "a.ome.tif": xml('PhysicalSizeX="0.325" PhysicalSizeY="0.325"', NAMES) }).pass).toBe(true);
    });

    test("fails on another unit, one size, or channels in another order", () => {
        expect(grade({ "a.ome.tif": xml(SIZE.replaceAll("µm", "nm"), NAMES) }).detail).toContain("a.ome.tif lacks the pixel size");
        expect(grade({ "a.ome.tif": xml('PhysicalSizeX="0.325"', NAMES) }).detail).toContain("a.ome.tif lacks the pixel size");
        expect(grade({ "a.ome.tif": xml(SIZE, ["CD3", "DAPI", "CD20"]) }).detail).toContain("a.ome.tif lacks the channels");
    });

    test("fails on a second image in another format", () => {
        expect(grade({ "a.ome.tif": xml(SIZE, NAMES), "a.tif": "II*" }).detail).toContain("a.tif matches");
        expect(grade({ "a.ome.tif": xml(SIZE, NAMES), "figures/qc.tif": "II*" }).pass).toBe(true);
    });

    test("takes only whole numbers as a label mask", () => {
        const mask = (type: string) => ({ "labels.ome.tif": xml(`Type="${type}" ${SIZE.replaceAll("0.325", "0.65")}`, []) });
        expect(grade(mask("uint16"), "format-image-held-out").pass).toBe(true);
        expect(grade(mask("float"), "format-image-held-out").detail).toContain("lacks whole numbers as labels");
    });
});
