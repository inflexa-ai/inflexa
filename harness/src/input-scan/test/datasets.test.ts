/** The project-items spec, "A dataset of a drive is one item": which folders are one dataset, and what proves it. */

import { describe, expect, it } from "bun:test";
import { gzipSync } from "node:zlib";

import { findDatasets, isMemberOf, MAX_DATASET_PROBES, MAX_DICOM_PROBES } from "../datasets.js";

const ROOT = "/project/d1";
const MATRIX = "%%MatrixMarket matrix coordinate integer general\n3 2 1\n1 1 5\n";

/** A DICOM header with an explicit value representation, or an implicit one. */
function dicom(series: string, implicit = false): Buffer {
    const value = Buffer.from(series.length % 2 === 0 ? series : `${series}\0`, "latin1");
    const length = Buffer.alloc(4);
    if (implicit) length.writeUInt32LE(value.length);
    else length.write("UI", "latin1");
    if (!implicit) length.writeUInt16LE(value.length, 2);
    return Buffer.concat([Buffer.alloc(128), Buffer.from("DICM"), Buffer.from([0x20, 0x00, 0x0e, 0x00]), length, value]);
}

async function find(tree: Readonly<Record<string, string | Buffer>>, failing: readonly string[] = []) {
    const reads: string[] = [];
    const below = (path: string): string => path.slice(ROOT.length + 1);
    const content = new Map(Object.entries(tree).map(([path, bytes]) => [`${ROOT}/${path}`, Buffer.from(bytes)]));
    const files = [...content.keys()].map((path) => ({ path }));
    const found = await findDatasets({ root: ROOT, files }, (wanted, length) => {
        reads.push(...wanted.map((file) => file.path));
        return Promise.resolve(wanted.map((file) => (failing.includes(below(file.path)) ? undefined : content.get(file.path)?.subarray(0, length))));
    });
    return {
        datasets: found.datasets.map(({ kind, path, members }) => ({ kind, path: below(path), members: members.length })),
        files: found.files.map((file) => below(file.path)).sort(),
        reads: reads.map(below),
        unread: found.unread.map(below),
    };
}

const chunks = (folder: string, count: number): Record<string, string> =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`${folder}/c/${i}`, "x"]));

describe("a Zarr store", () => {
    it("is one dataset with no suffix in its name, for the two versions of the format", async () => {
        const found = await find({
            "cells/zarr.json": '{ "attributes": {}, "zarr_format" : 3, "node_type": "group" }',
            ...chunks("cells", 500),
            "old/.zgroup": '{"zarr_format":2}',
            "old/X/.zarray": '{"zarr_format":2}',
            "old/X/0.0": "x",
            "notes.md": "# Notes",
        });
        expect(found.datasets).toEqual([
            { kind: "zarr", path: "cells", members: 501 },
            { kind: "zarr", path: "old", members: 3 },
        ]);
        expect(found.files).toEqual(["notes.md"]);
        expect(found.reads).toEqual(["cells/zarr.json", "old/.zgroup"]);
    });

    it("is unread when its metadata does not read, and not when the metadata proves nothing", async () => {
        const tree = { "down/zarr.json": '{"zarr_format":3}', "down/c/0": "x", "text/zarr.json": "no format", "ok/zarr.json": '{"zarr_format":3}' };
        const found = await find(tree, ["down/zarr.json"]);
        expect(found.unread).toEqual(["down"]);
        expect(found.datasets.map(({ path }) => path)).toEqual(["ok"]);
        expect(found.files).toEqual(["down/c/0", "down/zarr.json", "text/zarr.json"]);
    });

    it("needs its metadata, and not only its name", async () => {
        const found = await find({ "old.zarr/a.csv": "x", "old.zarr/b.csv": "x", "conf/zarr.json": '{"zarr_format":30}', "text/zarr.json": "zarr_format 3" });
        expect(found.datasets).toEqual([]);
        expect(found.files).toHaveLength(4);
    });

    it("takes the format only from the top level of the metadata, as a whole value", async () => {
        const refused = {
            nested: '{"attributes":{"zarr_format":3},"node_type":"group"}',
            listed: '[{"zarr_format":3}]',
            text: '{"note":"\\"zarr_format\\":3,","a":1}',
            fraction: '{"zarr_format":3.5}',
            letters: '{"zarr_format":2abc}',
            cut: '{"zarr_format":3',
            noComma: '{"note" "zarr_format":3}',
        };
        const found = await find(Object.fromEntries(Object.entries(refused).map(([name, text]) => [`${name}/zarr.json`, text])));
        expect(found.datasets).toEqual([]);
    });

    it("reads metadata with a string that does not end in linear time", async () => {
        const start = performance.now();
        const found = await find({ "a/zarr.json": `{"${'\\"'.repeat(32 * 1024)}` });
        expect(found.datasets).toEqual([]);
        // A scan that starts again at each quote takes about a second for this text, and a linear one less than a millisecond.
        expect(performance.now() - start).toBeLessThan(200);
    });

    it("finds the format behind attributes with the same key, and in metadata that is longer than the read", async () => {
        const inner = '{"attributes":{"zarr_format":9,"text":"} \\" {"},"zarr_format":3,"rest":';
        const found = await find({ "a/zarr.json": `${inner}1}`, "b/zarr.json": `${inner}"${"x".repeat(100_000)}"}` });
        expect(found.datasets.map(({ path }) => path)).toEqual(["a", "b"]);
    });

    it("stays files at the root of the drive, because the root has no path for an item", async () => {
        expect((await find({ "zarr.json": '{"zarr_format":3}', "c/0": "x" })).datasets).toEqual([]);
    });
});

describe("a 10x folder", () => {
    it("is one dataset of its three files, and another file of the folder stays", async () => {
        const found = await find({
            "s1/matrix.mtx.gz": gzipSync(MATRIX),
            "s1/barcodes.tsv.gz": "x",
            "s1/features.tsv.gz": "x",
            "s1/web_summary.html": "x",
            "s2/matrix.mtx": MATRIX,
            "s2/barcodes.tsv": "x",
            "s2/genes.tsv": "x",
        });
        expect(found.datasets).toEqual([
            { kind: "10x", path: "s1", members: 3 },
            { kind: "10x", path: "s2", members: 3 },
        ]);
        expect(found.files).toEqual(["s1/web_summary.html"]);
    });

    it("needs each role one time, and a matrix that says what it is", async () => {
        const labels = { "barcodes.tsv": "x", "genes.tsv": "x" };
        const inFolder = (folder: string, files: Record<string, string>): Record<string, string> =>
            Object.fromEntries(Object.entries(files).map(([name, content]) => [`${folder}/${name}`, content]));
        const found = await find({
            ...inFolder("two", { ...labels, "matrix.mtx": MATRIX, "matrix.mtx.gz": "x" }),
            ...inFolder("both", { ...labels, "matrix.mtx": MATRIX, "features.tsv": "x" }),
            ...inFolder("fake", { ...labels, "matrix.mtx": "gene,count\n" }),
            ...inFolder("part", { "matrix.mtx": MATRIX, "barcodes.tsv": "x" }),
        });
        expect(found.datasets).toEqual([]);
        expect(found.files).toHaveLength(13);
    });
});

describe("a DICOM series", () => {
    const slices = (folder: string, series: (i: number) => string, count: number, implicit = false): Record<string, Buffer> =>
        Object.fromEntries(Array.from({ length: count }, (_, i) => [`${folder}/${String(i).padStart(4, "0")}.dcm`, dicom(series(i), implicit)]));

    it("is one dataset, and the count of the reads does not grow with the slices", async () => {
        const found = await find({ ...slices("ct", () => "1.2.840.1", 400), ...slices("mr", () => "1.2.840.22", 2, true), "ct/readme.txt": "x" });
        expect(found.datasets).toEqual([
            { kind: "dicom", path: "ct", members: 400 },
            { kind: "dicom", path: "mr", members: 2 },
        ]);
        expect(found.files).toEqual(["ct/readme.txt"]);
        expect(found.reads.filter((path) => path.startsWith("ct/"))).toHaveLength(MAX_DICOM_PROBES);
        expect(found.reads).toContain("ct/0000.dcm");
        expect(found.reads).toContain("ct/0399.dcm");
    });

    it("stays files when the folder holds two series, one slice, or no DICOM", async () => {
        const found = await find({
            ...slices("mixed", (i) => (i < 5 ? "1.2.1" : "1.2.2"), 10),
            ...slices("one", () => "1.2.3", 1),
            "fake/a.dcm": "x",
            "fake/b.dcm": "x",
        });
        expect(found.datasets).toEqual([]);
        expect(found.files).toHaveLength(13);
    });

    const named = (folder: string, names: readonly string[], series = "1.2.840.1"): Record<string, Buffer> =>
        Object.fromEntries(names.map((name) => [`${folder}/${name}`, dicom(series)]));

    it("is one dataset with no extension in its names, and with the names of Siemens", async () => {
        const philips = Array.from({ length: 200 }, (_, i) => `I${(i + 1) * 10}`);
        const found = await find({
            ...named("ct", philips),
            ...named("mr", ["a.ima", "b.IMA"]),
            ...named("words", ["first", "second"]),
            "ct/README": "x",
            "ct/DICOMDIR": dicom("1.2.3"),
        });
        expect(found.datasets).toEqual([
            { kind: "dicom", path: "ct", members: 200 },
            { kind: "dicom", path: "mr", members: 2 },
            { kind: "dicom", path: "words", members: 2 },
        ]);
        expect(found.files).toEqual(["ct/DICOMDIR", "ct/README"]);
        expect(found.reads.filter((path) => path.startsWith("ct/"))).toHaveLength(MAX_DICOM_PROBES);
    });

    it("takes a file as a member by the names of its slices", () => {
        const names = ["1.dcm", "2.DCM", "a.IMA", "I10", "a.IMA;1", "README", "Readme", "DICOMDIR", "notes.txt", "seg/1.dcm", "seg/I10", ""];
        const membersOf = (anySliceName: boolean): string[] => names.filter((name) => isMemberOf({ dataset: "dicom", anySliceName }, name));

        expect(membersOf(false)).toEqual(["1.dcm", "2.DCM"]);
        expect(membersOf(true)).toEqual(["1.dcm", "2.DCM", "a.IMA", "I10"]);
    });

    it("stays files when no slice names a series", async () => {
        const found = await find({ ...named("ct", ["1.dcm", "2.dcm"], "\0"), ...named("mr", ["I1", "I2"], " ") });
        expect(found.datasets).toEqual([]);
        expect(found.files).toHaveLength(4);
    });

    it("stays files with no extension in its names when one file is a slice, when the bytes are no DICOM, or with two series", async () => {
        const found = await find({
            ...named("one", ["I1"]),
            "one/table1.csv": "x",
            "one/table2.csv": "x",
            "text/chr1": "x",
            "text/chr2": "x",
            ...named("two", ["I1"], "1.2.1"),
            ...named("two", ["I2"], "1.2.2"),
        });
        expect(found.datasets).toEqual([]);
        expect(found.files).toHaveLength(7);
    });

    it("holds only the .dcm files of a folder that has two of them, and each slice of a folder that has one", async () => {
        const found = await find({ ...named("ct", ["1.dcm", "2.dcm", "I10"]), "ct/I20": "x", "ct/3.ima": "x", ...named("mr", ["1.dcm", "I10", "2.IMA"]) });
        expect(found.datasets).toEqual([
            { kind: "dicom", path: "ct", members: 2 },
            { kind: "dicom", path: "mr", members: 3 },
        ]);
        expect(found.files).toEqual(["ct/3.ima", "ct/I10", "ct/I20"]);
    });
});

it("reads the folders of the other names of slices last, thus they leave no other dataset unread", async () => {
    const others = Array.from({ length: MAX_DATASET_PROBES }, (_, i) => [`objects/${i}/a1`, `objects/${i}/a2`, `siemens/${i}/a.ima`, `siemens/${i}/b.ima`]);
    const tree = {
        ...Object.fromEntries(others.flat().map((path) => [path, "x"])),
        "ct/1.dcm": dicom("1.2"),
        "ct/2.dcm": dicom("1.2"),
        "tenx/matrix.mtx": MATRIX,
        "tenx/barcodes.tsv": "x",
        "tenx/genes.tsv": "x",
        "cells/zarr.json": '{"zarr_format":3}',
    };
    const found = await find(tree);
    expect(found.datasets.map(({ path }) => path).sort()).toEqual(["cells", "ct", "tenx"]);
    expect(found.reads).toHaveLength(MAX_DATASET_PROBES);
    expect(found.unread.length).toBeGreaterThan(0);
    expect(found.unread.filter((path) => !path.startsWith("objects/") && !path.startsWith("siemens/"))).toEqual([]);
});

it("holds the first bytes of a bounded count of files at one time, also for folders with many probes", async () => {
    const slices = Array.from({ length: 150 }, (_, folder) => Array.from({ length: 6 }, (_, slice) => ({ path: `${ROOT}/ct${folder}/${slice}.dcm` })));
    const stores = Array.from({ length: 300 }, (_, i) => ({ path: `${ROOT}/s${i}/zarr.json` }));
    const asked: number[] = [];
    const { datasets } = await findDatasets({ root: ROOT, files: [...slices.flat(), ...stores] }, (wanted) => {
        asked.push(wanted.length);
        return Promise.resolve(wanted.map(({ path }) => (path.endsWith(".dcm") ? dicom("1.2") : Buffer.from('{"zarr_format":3}'))));
    });
    expect(datasets).toHaveLength(450);
    expect(Math.max(...asked)).toBeLessThanOrEqual(256);
});

it("reads nothing for a drive with no candidate, and keeps a store inside the folder of a series apart", async () => {
    expect((await find({ "raw/a.fastq": "x", "raw/b.fastq": "x" })).reads).toEqual([]);
    const found = await find({ "ct/1.dcm": dicom("1.2"), "ct/2.dcm": dicom("1.2"), "ct/seg/zarr.json": '{"zarr_format":3}', "ct/seg/c/0": "x" });
    expect(found.datasets).toEqual([
        { kind: "zarr", path: "ct/seg", members: 2 },
        { kind: "dicom", path: "ct", members: 2 },
    ]);
});
