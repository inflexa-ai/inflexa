import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import { hashOf, stepEntries } from "../step-datasets.js";

const MATRIX = "%%MatrixMarket matrix coordinate integer general\n1 1 1\n1 1 5\n";
const TENX = { "matrix.mtx": MATRIX, "barcodes.tsv": "AAAC-1\n", "features.tsv": "ENSG1\tTP53\n" };

let dir = "";

beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "step-datasets-"));
});
afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

function write(files: Readonly<Record<string, string>>): ArtifactManifestEntry[] {
    return Object.entries(files).map(([path, content]) => {
        mkdirSync(dirname(join(dir, path)), { recursive: true });
        writeFileSync(join(dir, path), content);
        return { stepId: "s1", runId: "r1", path, size: statSync(join(dir, path)).size, type: "output", hash: `sha256:${path}` };
    });
}

function below(folder: string, files: Readonly<Record<string, string>>): Record<string, string> {
    return Object.fromEntries(Object.entries(files).map(([name, content]) => [`${folder}/${name}`, content]));
}

async function shown(manifest: readonly ArtifactManifestEntry[]): Promise<(string | [string, string, number])[]> {
    return (await stepEntries(dir, manifest)).map((entry) => (entry.kind === "file" ? entry.path : [entry.path, entry.dataset, entry.members.length]));
}

describe("the entries of a step", () => {
    it("have a store as one entry, and each file beside it", async () => {
        const chunks = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`c/${i}`, "x"]));
        const store = below("work/output/cells.zarr", { "zarr.json": '{"zarr_format":3,"node_type":"group"}', ...chunks });
        expect(await shown(write({ ...store, "work/output/de.csv": "gene\n", "work/scripts/run.py": "1\n" }))).toEqual([
            "work/output/de.csv",
            "work/scripts/run.py",
            ["work/output/cells.zarr", "zarr", 21],
        ]);
    });

    it("keep the other file of a 10x folder as a file", async () => {
        expect(await shown(write(below("work/output/s1", { ...TENX, "README.md": "# s1\n" })))).toEqual([
            "work/output/s1/README.md",
            ["work/output/s1", "10x", 3],
        ]);
    });

    it("finds a store in any subfolder of the work directory", async () => {
        const chunks = Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`c/${i}`, "x"]));
        const store = below("work/results/visium.spatialdata.zarr", { "zarr.json": '{"zarr_format":3,"node_type":"group"}', ...chunks });
        expect(await shown(write({ ...store, "work/results/summary.csv": "a\n" }))).toEqual([
            "work/results/summary.csv",
            ["work/results/visium.spatialdata.zarr", "zarr", 6],
        ]);
    });

    it("keep a 10x matrix directly in the work directory as files, and a store outside of it", async () => {
        const files = { ...below("work", TENX), ...below("other/x.zarr", { "zarr.json": '{"zarr_format":3}' }) };
        expect(await shown(write(files))).toEqual(Object.keys(files));
    });

    it("keep a folder with only the name of a store as files", async () => {
        const files = below("work/output/old.zarr", { "a.csv": "a\n", "zarr.json": '{"note":"no format"}' });
        expect(await shown(write(files))).toEqual(Object.keys(files));
    });
});

describe("the hash of a dataset", () => {
    it("does not depend on the order, and changes with a member, a hash, and a count", () => {
        const [a, b] = write({ "work/output/z/a": "1", "work/output/z/b": "2" });
        if (a === undefined || b === undefined) throw new Error("no files");
        const hash = hashOf([a, b]);
        expect(hashOf([b, a])).toBe(hash);
        expect(new Set([hash, hashOf([a]), hashOf([a, { ...b, hash: "sha256:other" }]), hashOf([a, { ...b, path: "work/output/z/c" }])]).size).toBe(4);
    });
});
