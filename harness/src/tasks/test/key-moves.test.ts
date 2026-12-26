/** The file-key spec, through a look at an index root. The tests of `followFileKeys` show each record of a move. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RegionPlace } from "../../contracts/file-regions.js";
import { upsertNotes } from "../../state/file-notes.js";
import { listFileRegions, makeFileRegion } from "../../state/file-regions.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { recordStoredFiles, upsertStepItems } from "../../state/items.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { FileKeys, HostFiles } from "../../workspace/host-files.js";
import { endlessHost, memoryHost } from "../../workspace/__fixtures__/read-access.js";
import { syncIndexRootItems, type IndexRootSyncFailure, type SyncedIndexRoot } from "../index-root-items.js";

type Key = string | null | FileKeys;
/** The key of each file of an index root, by path. */
type Drive = Readonly<Record<string, Key>>;

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("key-moves"));
    for (const indexRootId of ["src1", "src2"]) (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const keysOf = (drive: Drive): Record<string, Partial<FileKeys>> =>
    Object.fromEntries(Object.entries(drive).map(([path, key]) => [path, typeof key === "string" ? { fileKey: key } : (key ?? {})]));
/** The files that prove a dataset, by name. */
const METADATA: Readonly<Record<string, string>> = { "zarr.json": '{"zarr_format":3}', "matrix.mtx": "%%MatrixMarket matrix coordinate integer general" };
const contentOf = (drive: Drive): Record<string, string> =>
    Object.fromEntries(Object.keys(drive).map((path) => [path, METADATA[path.slice(path.lastIndexOf("/") + 1)] ?? "x"]));

function lookOver(files: HostFiles, indexRootId = "src1") {
    const root = { indexRootId, name: indexRootId, root: { hostPath: "/unused" }, protected: false };
    const view = { project: { indexRoots: [root] }, output: null, outputsProtected: false, siblings: [] };
    const workspaceFs = createWorkspaceFilesystem({ files, resolveProjectView: () => Promise.resolve(view) });
    const session = {
        identity: { user: "embedder", org: "org-1" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "test", callPath: ["test"] },
        auth: makeLocalAuth(),
    } as const;
    return syncIndexRootItems({ pool, workspaceFs, logger: createCapturingLogger() }, session, indexRootId);
}

const look = async (drive: Drive, versions: Record<string, string> = {}, indexRootId = "src1"): Promise<SyncedIndexRoot> =>
    (await lookOver(memoryHost(contentOf(drive), versions, keysOf(drive)).host, indexRootId))._unsafeUnwrap();

async function note(path: string, words: string): Promise<void> {
    const item = { target: "item", path, note: { description: words, kind: "result-table" } } as const;
    (await upsertNotes(pool, { kind: "index_root", indexRootId: "src1" }, [{ note: item, embedding: [1, 2, 3], textDigest: null }]))._unsafeUnwrap();
}

async function notesOf(indexRootId = "src1"): Promise<Record<string, string>> {
    const { rows } = await pool.query<{ key: string; words: string }>("SELECT key, words FROM cortex_file_notes WHERE owner_id = $1", [indexRootId]);
    return Object.fromEntries(rows.map(({ key, words }) => [key, words]));
}

/** The key of each item of an owner, by path. */
async function itemsOf(ownerId = "src1"): Promise<Record<string, string | null>> {
    const { rows } = await pool.query<{ path: string; file_id: string | null }>("SELECT path, file_id FROM cortex_items WHERE owner_id = $1", [ownerId]);
    return Object.fromEntries(rows.map((row) => [row.path, row.file_id]));
}

describe("a look follows a known key to its new path", () => {
    it("scenario: A folder that moves", async () => {
        await look({ "raw/a.csv": "k1", "raw/b.csv": "k2", "raw/s.zarr/zarr.json": "k3", "raw/s.zarr/c/0": "k4" });
        for (const [path, words] of [
            ["raw/a.csv", "A"],
            ["raw/b.csv", "B"],
            ["raw/s.zarr", "S"],
        ] as const)
            await note(path, words);

        await look({ "2026/a.csv": "k1", "2026/b.csv": "k2", "2026/s.zarr/zarr.json": "k3", "2026/s.zarr/c/0": "k4" });

        expect(await notesOf()).toEqual({ "2026/a.csv": "A", "2026/b.csv": "B", "2026/s.zarr": "S" });
        expect(await itemsOf()).toEqual({ "2026/a.csv": "k1", "2026/b.csv": "k2", "2026/s.zarr": "k3" });
    });

    it("follows a 10x folder, which has no file for a region", async () => {
        const folderAt = (folder: string): Drive => ({
            [`${folder}/barcodes.tsv`]: "k1",
            [`${folder}/features.tsv`]: "k2",
            [`${folder}/matrix.mtx`]: "k3",
        });
        await look(folderAt("raw"));
        await note("raw", "Counts");

        await look(folderAt("2026"));

        expect(await notesOf()).toEqual({ "2026": "Counts" });
    });

    it("scenario: Two files that change places", async () => {
        await look({ "a.csv": "k1", "b.csv": "k2" });
        await note("a.csv", "A");
        await note("b.csv", "B");

        await look({ "a.csv": "k2", "b.csv": "k1" });

        expect(await notesOf()).toEqual({ "a.csv": "B", "b.csv": "A" });
    });

    it("scenario: A new file at an old path", async () => {
        await look({ "a.csv": "k1" });
        await note("a.csv", "A");

        await look({ "a.csv": "k9", "b.csv": "k1" });

        expect(await notesOf()).toEqual({ "b.csv": "A" });
        expect(await itemsOf()).toEqual({ "a.csv": "k9", "b.csv": "k1" });
    });

    it("scenario: An editor that saves over a file", async () => {
        await look({ "a.csv": "k1" });
        await note("a.csv", "A");

        await look({ "a.csv": "k2" }, { "a.csv": "2" });

        expect(await notesOf()).toEqual({ "a.csv": "A" });
        expect(await itemsOf()).toEqual({ "a.csv": "k2" });
    });

    it("scenario: A look that stops in the middle", async () => {
        await look({ "a.csv": "k1" });
        await note("a.csv", "A");
        await pool.query("CREATE FUNCTION stop_here() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'stopped'; END $$");
        await pool.query("CREATE TRIGGER stop_here BEFORE UPDATE ON cortex_file_notes FOR EACH ROW EXECUTE FUNCTION stop_here()");
        const renamed = { "b.csv": "k1" };

        const stopped = await lookOver(memoryHost(contentOf(renamed), {}, keysOf(renamed)).host);

        const stop = { kind: "store_failed", cause: { cause: { message: "stopped" } } } satisfies { kind: IndexRootSyncFailure["kind"]; cause: unknown };
        expect(stopped._unsafeUnwrapErr()).toMatchObject(stop);
        expect([await itemsOf(), await notesOf()]).toEqual([{ "a.csv": "k1" }, { "a.csv": "A" }]);
        await pool.query("DROP TRIGGER stop_here ON cortex_file_notes");
        await look(renamed);
        expect([await itemsOf(), await notesOf()]).toEqual([{ "b.csv": "k1" }, { "b.csv": "A" }]);
    });

    it("scenario: A listing that stops at its ceiling", async () => {
        await look({ "a.csv": "k1", "z.csv": "k2" });
        await note("a.csv", "A");
        const endless = endlessHost({ "b.csv": "x" }, "cells", {}, {}, { "b.csv": { fileKey: "k1" } });

        const { described } = (await lookOver(endless))._unsafeUnwrap();

        expect(await itemsOf()).toEqual({ "b.csv": "k1", "z.csv": "k2", cells: null });
        expect(await notesOf()).toEqual({ "b.csv": "A" });
        expect(described.unlisted.map(({ path }) => path)).toEqual(["/project/src1/z.csv"]);
    });

    it("moves nothing for a key at two paths, and nothing for a copy beside the file", async () => {
        await look({ "a.csv": "k1", "b.csv": "k2" });
        await note("a.csv", "A");
        await note("b.csv", "B");

        await look({ "c.csv": "k1", "d.csv": "k1", "b.csv": "k2", "e.csv": "k2" });

        expect(await notesOf()).toEqual({ "b.csv": "B" });
    });

    it("scenario: A file with no key", async () => {
        await look({ "a.csv": "k1" });
        await look({ "a.csv": null });
        expect(await itemsOf()).toEqual({ "a.csv": "k1" });
    });
});

describe("the findings and the outputs follow a key", () => {
    const OUTPUT = "runs/r1/s1/output/a.csv";

    beforeEach(async () => {
        const origin = {
            by: "step",
            runId: "r1",
            stepId: "s1",
            stepTitle: "DE",
            role: "output",
            hash: "h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        } as const;
        const item = { path: OUTPUT, sizeBytes: 1, format: "csv", columns: null, kind: "file" as const, origin };
        (await upsertStepItems(pool, { kind: "analysis", analysisId: "A", projectId: "p1" }, [item]))._unsafeUnwrap();
        await pool.query(`INSERT INTO cortex_memory_entries (id, analysis_id, type, text, confidence, origin, author_kind, author_id)
                          VALUES ('e1', 'A', 'finding', 'f', 'high', 'synthesis', 'agent', 'x')`);
        await pool.query("INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target) VALUES ('A', 'e1', 'file', $1)", [OUTPUT]);
    });

    const store = async (fileKey: string | null): Promise<void> => {
        const place = { analysisId: "A", indexRootId: "src1", folder: "out/A" };
        (await recordStoredFiles(pool, place, [{ path: OUTPUT, version: "1", sizeBytes: 1, fileKey }]))._unsafeUnwrap();
    };
    const targets = async (): Promise<string[]> =>
        (await pool.query<{ target: string }>("SELECT target FROM cortex_memory_links WHERE source_id = 'e1'")).rows.map(({ target }) => target);

    it("scenario: A host that stores an output and names no key", async () => {
        await store(null);
        await look({ [`out/A/${OUTPUT}`]: "k1" });
        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "k1" });
    });

    it("scenario: A finding whose output got another name", async () => {
        await store(null);
        await look({ [`out/A/${OUTPUT}`]: "k1" });

        await look({ "out/A/runs/r1/s1/output/b.csv": "k1" });

        expect(await targets()).toEqual(["runs/r1/s1/output/b.csv"]);
        expect(await itemsOf("A")).toEqual({ "runs/r1/s1/output/b.csv": "k1" });
    });

    it("follows an output that moved before the first look", async () => {
        await store("k1");
        await look({ "out/A/runs/r1/s1/output/b.csv": "k1" });
        expect(await targets()).toEqual(["runs/r1/s1/output/b.csv"]);
        expect(await itemsOf("A")).toEqual({ "runs/r1/s1/output/b.csv": "k1" });
    });

    it("moves the listed file when an output with another key has the same old path", async () => {
        await store("k9");
        const place = `out/A/${OUTPUT}`;
        await look({ [place]: "k1" }, { [place]: "2" });
        await note(place, "listed");

        await look({ "b.csv": "k1", "c.csv": "k9", "out/A/notes.txt": null });

        expect(await itemsOf()).toEqual({ "b.csv": "k1", "c.csv": "k9", "out/A/notes.txt": null });
        expect(await notesOf()).toEqual({ "b.csv": "listed" });
    });

    it("scenario: An output that leaves its analysis", async () => {
        await store(null);
        await look({ [`out/A/${OUTPUT}`]: "k1" });

        await look({ "shared/a.csv": "k1" });

        expect(await targets()).toEqual(["/project/src1/shared/a.csv"]);
        expect(await itemsOf("A")).toEqual({ [OUTPUT]: "k1" });
    });
});

describe("a previous key joins two keys of one file", () => {
    const file = (fileKey: string) => ({ projectId: "p1", fileKey, previousKeys: [] });
    const regionsOf = async (fileKey: string): Promise<string[]> => (await listFileRegions(pool, file(fileKey)))._unsafeUnwrap().map(({ name }) => name);
    const draw = async (fileKey: string): Promise<void> => {
        const place: RegionPlace = {
            kind: "cells",
            map: "umap",
            corners: [
                [0, 0],
                [1, 0],
                [1, 1],
            ],
        };
        (await makeFileRegion(pool, file(fileKey), { author: "ada", byAgent: false, region: { name: "Tumor", versionTag: null, place } }))._unsafeUnwrap();
    };

    it("scenario: A move to another drive", async () => {
        await look({ "a.csv": "k1", "b.csv": "k3" });
        await note("a.csv", "A");
        await draw("k1");

        await look({ "in/a.csv": { fileKey: "k2", previousKeys: ["k1"] } }, {}, "src2");
        await look({ "b.csv": "k3" });

        expect([await notesOf("src1"), await notesOf("src2")]).toEqual([{}, { "in/a.csv": "A" }]);
        expect([await regionsOf("k1"), await regionsOf("k2")]).toEqual([[], ["Tumor"]]);
    });

    it.each([true, false])("scenario: A file that goes to another drive and back, with a look between: %p", async (isSeen) => {
        await look({ "a.csv": "k1", "b.csv": "k9" });
        await note("a.csv", "A");
        await draw("k1");
        if (isSeen) await look({ "in/a.csv": { fileKey: "k2", previousKeys: ["k1"] } }, {}, "src2");

        await look({ "a.csv": { fileKey: "k3", previousKeys: ["k2", "k1"] }, "b.csv": "k9" });

        expect([await itemsOf(), await notesOf()]).toEqual([{ "a.csv": "k3", "b.csv": "k9" }, { "a.csv": "A" }]);
        expect([await itemsOf("src2"), await notesOf("src2")]).toEqual([{}, {}]);
        expect([await regionsOf("k1"), await regionsOf("k2"), await regionsOf("k3")]).toEqual([[], [], ["Tumor"]]);
    });

    it("joins the older key of a file that has its first key again", async () => {
        await draw("k2");
        await look({ "a.csv": { fileKey: "k1", previousKeys: ["k2", "k1"] } });
        expect(await regionsOf("k1")).toEqual(["Tumor"]);
    });

    it("scenario: A look at the old drive first", async () => {
        await look({ "a.csv": "k1", "b.csv": "k3" });
        await note("a.csv", "A");
        await draw("k1");

        await look({ "b.csv": "k3" });
        await look({ "in/a.csv": { fileKey: "k2", previousKeys: ["k1"] } }, {}, "src2");

        expect(await notesOf("src2")).toEqual({});
        expect(await regionsOf("k2")).toEqual(["Tumor"]);
    });

    it("keeps the note of a file whose key changed at its path", async () => {
        await look({ "a.csv": "k1" });
        await note("a.csv", "A");
        await draw("k1");

        await look({ "a.csv": { fileKey: "k2", previousKeys: ["k1"] } });

        expect([await itemsOf(), await notesOf()]).toEqual([{ "a.csv": "k2" }, { "a.csv": "A" }]);
        expect(await regionsOf("k2")).toEqual(["Tumor"]);
    });

    it("scenario: A listing that does not show whether the previous key is still there", async () => {
        await look({ "z.csv": "k1" });
        await note("z.csv", "Z");
        await draw("k1");
        const keys = { "b.csv": { fileKey: "k2", previousKeys: ["k1"] } };

        (await lookOver(endlessHost({ "b.csv": "x" }, "cells", {}, {}, keys)))._unsafeUnwrap();

        expect(await notesOf()).toEqual({ "z.csv": "Z" });
        expect(await regionsOf("k1")).toEqual(["Tumor"]);
    });

    it("moves a file again while the host still names its previous key", async () => {
        await look({ "a.csv": { fileKey: "k2", previousKeys: ["k1"] } });
        await note("a.csv", "A");
        await draw("k1");

        const again = { "b.csv": { fileKey: "k2", previousKeys: ["k1"] } };
        await look(again);
        expect(await notesOf()).toEqual({ "b.csv": "A" });
        await look(again);

        expect(await notesOf()).toEqual({ "b.csv": "A" });
        expect(await regionsOf("k2")).toEqual(["Tumor"]);
    });

    it("joins nothing for a previous key of two files, or of a file that is still there", async () => {
        await draw("k1");
        await look({ "a.csv": { fileKey: "k2", previousKeys: ["k1"] }, "b.csv": { fileKey: "k3", previousKeys: ["k1"] } });
        await look({ "a.csv": "k1", "b.csv": { fileKey: "k3", previousKeys: ["k1"] } });
        expect(await regionsOf("k1")).toEqual(["Tumor"]);
        await draw("k4");
        await look({ "a.csv": { fileKey: "k2", previousKeys: ["k4", "k1"] }, "b.csv": { fileKey: "k3", previousKeys: ["k1"] } });
        expect([await regionsOf("k1"), await regionsOf("k2")]).toEqual([["Tumor"], ["Tumor"]]);
    });
});
