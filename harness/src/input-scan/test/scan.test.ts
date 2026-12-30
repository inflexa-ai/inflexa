import { describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";

import type { AgentSession } from "../../auth/types.js";
import { detectSets } from "../detect-sets.js";
import { buildSetMenu, renderSetMenu } from "../menu.js";
import { listTree, MAX_SCANNED_FILES, renderInputScanManifest, scanInputTree, scanListing } from "../scan.js";
import { presentFind } from "../../lib/present.js";
import { memoryWorkspace } from "../../workspace/__fixtures__/read-access.js";

const SESSION: AgentSession = {
    identity: { user: "scan-test", org: "org-1" },
    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
    provenance: { agentId: "scan-test", callPath: [] },
    auth: {},
};

const GZIP = Buffer.from([0x1f, 0x8b, 0x08, 0x00, 0, 0, 0, 0, 0, 0, 0, 0]);

/** A workspace that holds each path, with the bytes that `bytesOf` gives. */
function workspaceOf(paths: readonly string[], bytesOf: (path: string) => string | Uint8Array = () => "text") {
    return memoryWorkspace(Object.fromEntries(paths.map((path) => [path, bytesOf(path)])));
}

describe("scanInputTree", () => {
    it("walks nested directories in one pass", async () => {
        const paths = ["data/inputs/vcf/S001.vcf.gz", "data/inputs/vcf/S002.vcf.gz", "data/inputs/meta/samplesheet.csv", "data/inputs/docs/paper.pdf"];
        const scan = await scanInputTree({ session: SESSION, fs: workspaceOf(paths).fs, root: "data/inputs" });

        expect(scan.files.map((f) => f.path).sort()).toEqual([...paths].sort());
        expect(scan.manifest.fileCount).toBe(4);
        expect(scan.manifest.truncated).toBe(false);
        expect(Object.hasOwn(scan.manifest, "scanLimit")).toBe(false);
    });

    it("takes the format of a set and of a file in no set from the first bytes", async () => {
        const { fs } = workspaceOf(["data/inputs/a.vcf.gz", "data/inputs/b.csv"], (path) => (path.endsWith(".csv") ? "id,value\n1,2\n" : GZIP));
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        const vcf = presentFind(scan.files, (f) => f.path.endsWith(".vcf.gz"));
        expect(vcf.format).toBe("vcf");
        expect(vcf.wrapper).toBe("gzip");
        expect(presentFind(scan.files, (f) => f.path.endsWith(".csv")).format).toBe("csv");
    });

    it("reads the first bytes of one file of a set, and gives its format and wrapper to each file of the set", async () => {
        const bgzip = Buffer.from([0x1f, 0x8b, 0x08, 0x04, 0, 0, 0, 0, 0, 0, 6, 0, 0x42, 0x43]);
        const set = Array.from({ length: 3000 }, (_, i) => `data/inputs/vcf/PATIENT_${String(i + 1).padStart(4, "0")}.vcf.gz`);
        const { fs, calls } = workspaceOf([...set, "data/inputs/samples.csv"], (path) => (path.endsWith(".csv") ? "id\n1\n" : bgzip));
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        expect(calls.ranges.length).toBeLessThanOrEqual(2);
        expect(calls.ranges.every(({ length }) => length <= 512)).toBe(true);
        expect(calls.lists).toHaveLength(4);
        const inSet = scan.files.filter((f) => f.path.includes("/vcf/"));
        expect(inSet).toHaveLength(3000);
        expect(new Set(inSet.map((f) => [f.format, f.wrapper].join(" ")))).toEqual(new Set(["vcf bgzip"]));
    });

    it("gives a store of 500 chunks as one dataset, in the manifest and in the menu of a profile", async () => {
        const chunks = Array.from({ length: 500 }, (_, i) => `data/inputs/cells/c/${i}`);
        const { fs } = workspaceOf([...chunks, "data/inputs/cells/zarr.json", "data/inputs/samples.csv"], (path) =>
            path.endsWith("zarr.json") ? '{"zarr_format":3}' : "id\n1\n",
        );
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        const texts = [renderInputScanManifest(scan.manifest), renderSetMenu(buildSetMenu(detectSets(scan.files)), "data/inputs")];
        for (const text of texts) {
            expect(text).toContain("- data/inputs/cells (one zarr dataset of 501 files, ");
            expect(text).not.toContain("cells/c");
        }
        expect(scan.manifest.fileCount).toBe(502);
    });

    it("gives the datasets, the groups, and the missing index files of one mixed listing", async () => {
        const slice = Buffer.concat([Buffer.alloc(128), Buffer.from("DICM"), Buffer.from([0x20, 0x00, 0x0e, 0x00]), Buffer.from("UI\x04\x001.2\0", "latin1")]);
        const matrix = (sample: string): Record<string, string> => ({
            [`cells/${sample}/matrix.mtx`]: "%%MatrixMarket matrix coordinate integer general\n",
            [`cells/${sample}/barcodes.tsv`]: "AAAC-1\n",
            [`cells/${sample}/genes.tsv`]: "g1\n",
        });
        const files: Record<string, string | Uint8Array> = {
            ...matrix("S01"),
            ...matrix("S02"),
            "derived/store/zarr.json": '{"zarr_format":3}',
            "derived/store/c/0": "x",
            "images/ct/1.dcm": slice,
            "images/ct/2.dcm": slice,
            "bam/S01.bam": GZIP,
            "bam/S01.bam.bai": "x",
            "bam/S02.bam": GZIP,
            "bam/S02.bam.bai": "x",
            "bam/S03.bam": GZIP,
            "spectra/tissue.imzML": '<?xml version="1.0"?>\n<mzML>',
            "spectra/tissue.ibd": "x",
            "genetics/hap.vcf": "##fileformat=VCFv4.3\n",
            "genetics/hap.vcf.ibd": "x",
            "plates/layout of the wells.txt": "A1\n",
            ...Object.fromEntries(["001", "002", "003"].map((plate) => [`plates/plate_${plate}.csv`, "well,signal\nA1,1\n"])),
        };
        const { fs } = memoryWorkspace(Object.fromEntries(Object.entries(files).map(([path, bytes]) => [`in/${path}`, bytes])));
        const scan = await scanInputTree({ session: SESSION, fs, root: "in" });
        const detected = detectSets(scan.files);

        expect(Object.fromEntries(scan.files.flatMap(({ path, dataset }) => (dataset === undefined ? [] : [[path, dataset]])))).toEqual({
            "in/cells/S01": { kind: "10x", members: 3 },
            "in/cells/S02": { kind: "10x", members: 3 },
            "in/images/ct": { kind: "dicom", members: 2 },
            "in/derived/store": { kind: "zarr", members: 2 },
        });
        expect(detected.sets.map(({ members }) => members.map(({ path }) => path)).sort()).toEqual([
            ["in/bam/S01.bam", "in/bam/S02.bam", "in/bam/S03.bam"],
            ["in/cells/S01", "in/cells/S02"],
            ["in/plates/plate_001.csv", "in/plates/plate_002.csv", "in/plates/plate_003.csv"],
        ]);
        expect(detected.sets.flatMap(({ completeness }) => completeness.incompleteSample)).toEqual([{ path: "in/bam/S03.bam", missingCompanions: [".bai"] }]);
        expect(detected.leftoverMembers.map(({ path, format }) => [path, format]).sort()).toEqual([
            ["in/derived/store", "zarr"],
            ["in/genetics/hap.vcf", "vcf"],
            ["in/genetics/hap.vcf.ibd", "unknown"],
            ["in/images/ct", "dicom"],
            ["in/plates/layout of the wells.txt", "text"],
            ["in/spectra/tissue.imzML", "imzml"],
        ]);
        expect(detected.leftoverMembers.flatMap(({ path, companions }) => companions.map((companion) => [path, companion.path]))).toEqual([
            ["in/spectra/tissue.imzML", "in/spectra/tissue.ibd"],
        ]);
    });

    it("finds what files with no extension are from one file of their set", async () => {
        const { fs, calls } = workspaceOf(
            Array.from({ length: 200 }, (_, i) => `data/inputs/part_${String(i).padStart(3, "0")}`),
            () => GZIP,
        );
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        expect(calls.ranges).toHaveLength(1);
        expect(scan.files.every((f) => f.wrapper === "gzip")).toBe(true);
    });

    it("reads one file for each format of a set, thus a compressed member does not give its wrapper to a plain one", async () => {
        const paths = Array.from({ length: 40 }, (_, i) => `data/inputs/s_${String(i).padStart(3, "0")}.csv${i % 2 === 0 ? ".gz" : ""}`);
        const { fs } = workspaceOf(paths, (path) => (path.endsWith(".gz") ? GZIP : "id\n1\n"));
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        expect(scan.files.filter((f) => f.wrapper === "gzip").map((f) => f.path)).toEqual(paths.filter((path) => path.endsWith(".gz")));
    });

    it("stops at its ceiling and says so, rather than sampling silently", async () => {
        const paths = Array.from({ length: 50 }, (_, i) => `data/inputs/run_${i}.csv`);
        const scan = await scanInputTree({ session: SESSION, fs: workspaceOf(paths).fs, root: "data/inputs", limit: 20 });

        expect(scan.files).toHaveLength(20);
        expect(scan.manifest.truncated).toBe(true);
        expect(scan.manifest.scanLimit).toBe(20);
        expect(renderInputScanManifest(scan.manifest)).toContain("INCOMPLETE");
    });

    it("has a ceiling two orders of magnitude above the largest observed tree", () => {
        expect(MAX_SCANNED_FILES).toBeGreaterThanOrEqual(100_000);
    });

    it("renders a bounded briefing for a large tree", async () => {
        const paths = Array.from({ length: 3200 }, (_, i) => `data/inputs/vcf/PATIENT_${String(i + 1).padStart(4, "0")}.vcf.gz`);
        const scan = await scanInputTree({ session: SESSION, fs: workspaceOf(paths).fs, root: "data/inputs" });
        const rendered = renderInputScanManifest(scan.manifest);

        expect(scan.manifest.fileCount).toBe(3200);
        // ~2 KB of structure in place of ~270 KB of bare paths, and not one line per file.
        expect(rendered.length).toBeLessThan(4000);
        expect(rendered.split("\n").length).toBeLessThan(60);
        expect(rendered).toContain("3200 files");
    });

    it("gives a file that the listing did not reach the format of its name, or of a listed file of its set, with no lookup of its path", async () => {
        const { fs, calls } = workspaceOf(["in/a_1.dat", "in/b/x.tsv.gz"], () => GZIP);
        const args = { session: SESSION, fs, root: "in" };
        const listing = await listTree(args);
        const listsOfListing = calls.lists.length;
        const unlisted = ["in/a_2.dat", "in/late/y.csv"].map((path) => ({ path, size: 5, version: "1", fileKey: null }));

        const scan = await scanListing(args, { ...listing, truncated: true, unlisted });

        expect(scan.files.map(({ path, format, wrapper }) => [path, format, wrapper])).toEqual([
            ["in/a_1.dat", "unknown", "gzip"],
            ["in/b/x.tsv.gz", "tsv", "gzip"],
            ["in/a_2.dat", "unknown", "gzip"],
            ["in/late/y.csv", "csv", undefined],
        ]);
        expect(calls.lists).toHaveLength(listsOfListing);
    });

    it("keeps the format of a dataset when the host also lists a file at its path", async () => {
        const { fs } = memoryWorkspace({ "in/cells": GZIP, "in/cells/zarr.json": '{"zarr_format":3}' });
        const scan = await scanInputTree({ session: SESSION, fs, root: "in" });
        expect(scan.files.map(({ path, format, wrapper }) => [path, format, wrapper])).toEqual([["in/cells", "zarr", undefined]]);
    });

    it("stops scanning empty pages with advancing cursors and marks the manifest incomplete", async () => {
        const { fs: base } = memoryWorkspace({});
        let calls = 0;
        const fs = {
            ...base,
            list: () => {
                calls += 1;
                if (calls > 250) {
                    throw new Error("unbounded scan kept requesting empty pages");
                }
                return okAsync({
                    kind: "ok" as const,
                    target: { kind: "ok" as const, root: { kind: "own" as const }, relative: "", canonical: "/a1" },
                    entries: [],
                    nextCursor: `page-${calls}`,
                });
            },
        };
        const scan = await scanInputTree({ session: SESSION, fs, root: "data/inputs" });

        expect(calls).toBe(200);
        expect(scan.files).toEqual([]);
        expect(scan.manifest.truncated).toBe(true);
        expect(scan.manifest.scanLimit).toBe(200);
        expect(scan.manifest.scanLimitKind).toBe("pages");
        expect(renderInputScanManifest(scan.manifest)).toContain("200-page ceiling");
    });
});
