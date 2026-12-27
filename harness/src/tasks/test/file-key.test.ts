/** The file-key spec: what the harness knows about a file hangs on its key, through looks at the drives and a search. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RegionPlace } from "../../contracts/file-regions.js";
import { readDownloadSources, writeDownloads } from "../../state/downloads.js";
import { replaceProfileNotes, upsertStepNotes } from "../../state/file-notes.js";
import { listFileRegions, makeFileRegion } from "../../state/file-regions.js";
import { searchFiles, type FileHit } from "../../state/file-search.js";
import { ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { queryArtifactOrigins, recordStoredFiles, upsertStepOutputs } from "../../state/outputs.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { FindGoneKeys, HostFiles } from "../../workspace/host-files.js";
import { endlessHost, memoryHost } from "../../workspace/__fixtures__/read-access.js";
import { cleanGoneFiles } from "../gone-files.js";
import { syncIndexRootItems, type SyncedIndexRoot } from "../index-root-items.js";

/** The key of each file of an index root, by path. `null`: the host names none. */
type Drive = Readonly<Record<string, string | null>>;

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("file-key"));
    for (const indexRootId of ["src1", "src2"]) (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
});

afterEach(async () => {
    await drop();
});

const keysOf = (drive: Drive): Record<string, string> => Object.fromEntries(Object.entries(drive).flatMap(([path, key]) => (key === null ? [] : [[path, key]])));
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

/** The words of the profile of `src1` on the files with the given keys. */
async function describeFiles(words: Readonly<Record<string, string>>): Promise<void> {
    const page = Object.entries(words).map(([fileKey, description]) => ({
        note: { target: "item", fileKey, note: { description, kind: "result-table" } } as const,
        embedding: null,
        textDigest: null,
    }));
    (await replaceProfileNotes(pool, "src1", [page], { keepsOlder: true }))._unsafeUnwrap();
}

const PLACE = { analysisId: "A", indexRootId: "src1", folder: "out/A" };

async function hitsFor(word: string, { analysisIds = [] as string[] } = {}): Promise<FileHit[]> {
    const reach = { ownAnalysisId: null, analysisIds, indexRootIds: ["src1", "src2"], outputs: [PLACE], namesOnly: { analysisIds: [], indexRootIds: [] } };
    return (await searchFiles(pool, { ...searchedText(word), vector: null, reach, limit: 20 }))._unsafeUnwrap().hits;
}

/** The files that a search for a word finds in the two drives, by drive and path. */
async function foundBy(word: string): Promise<string[]> {
    return (await hitsFor(word)).map(({ owner, entry }) => `${owner.kind === "index_root" ? owner.indexRootId : owner.analysisId}/${entry}`).sort();
}

async function listedIn(indexRootId = "src1"): Promise<Record<string, string | null>> {
    const { rows } = await pool.query<{ path: string; file_key: string | null }>(
        "SELECT path, file_key FROM cortex_listed_files WHERE index_root_id = $1 ORDER BY path",
        [indexRootId],
    );
    return Object.fromEntries(rows.map((row) => [row.path, row.file_key]));
}

const OUTLINE: RegionPlace = {
    kind: "cells",
    map: "umap",
    corners: [
        [0, 0],
        [1, 0],
        [1, 1],
    ],
};
const regionFile = (fileKey: string) => ({ projectId: "p1", fileKey });
const drawOn = async (fileKey: string): Promise<void> =>
    void (
        await makeFileRegion(pool, regionFile(fileKey), { author: "ada", byAgent: false, region: { name: "Tumor", versionTag: null, place: OUTLINE } })
    )._unsafeUnwrap();
const regionsOf = async (fileKey: string): Promise<string[]> =>
    (await listFileRegions(pool, regionFile(fileKey)))._unsafeUnwrap().map(({ name }) => name);

const SOURCE = { kind: "url", url: "https://data.test/a.csv" } as const;
const recordDownload = async (fileKey: string, path: string): Promise<void> => {
    const row = { fileKey, indexRootId: "src1", path, version: "1", sizeBytes: 1, requestKey: "url:a", requestPath: path, requestFiles: 1 };
    (await writeDownloads(pool, [{ ...row, source: SOURCE, analysisId: "A", reason: "The reference." }]))._unsafeUnwrap();
};
const sourceOf = async (indexRootId: string, path: string): Promise<unknown> =>
    (await readDownloadSources(pool, [{ indexRootId, path }]))._unsafeUnwrap()[0]?.source;

describe("what the harness knows about a file hangs on its key", () => {
    it.each([
        ["the old drive last", ["src2", "src1"]],
        ["the new drive last", ["src1", "src2"]],
    ])("scenario: A move to another drive, with a look at %s", async (_name, order) => {
        await look({ "in/a.csv": "k1", "stays.csv": "k2" });
        await describeFiles({ k1: "treated samples" });
        await recordDownload("k1", "in/a.csv");
        await drawOn("k1");
        const drives: Record<string, Drive> = { src1: { "stays.csv": "k2" }, src2: { "shared/a.csv": "k1" } };

        const found: string[][] = [];
        for (const indexRootId of order) {
            await look(drives[indexRootId] ?? {}, {}, indexRootId);
            found.push(await foundBy("treated"));
        }

        // A look at the old drive first leaves the file in no listing, and its words show nowhere.
        expect(found[0]).toEqual(order[0] === "src1" ? [] : ["src1/in/a.csv", "src2/shared/a.csv"]);
        expect(found[1]).toEqual(["src2/shared/a.csv"]);
        expect(await sourceOf("src2", "shared/a.csv")).toEqual(SOURCE);
        expect(await regionsOf("k1")).toEqual(["Tumor"]);
    });

    it("a folder that moves takes the words of each file and of each dataset in it", async () => {
        const folder = (name: string): Drive => ({
            [`${name}/a.csv`]: "k1",
            [`${name}/s.zarr/zarr.json`]: "k3",
            [`${name}/s.zarr/c/0`]: "k4",
            [`${name}/10x/barcodes.tsv`]: "k5",
            [`${name}/10x/features.tsv`]: "k6",
            [`${name}/10x/matrix.mtx`]: "k7",
        });
        await look(folder("raw"));
        await describeFiles({ k1: "treated", k3: "treated", k5: "treated" });

        await look(folder("2026"));

        expect(await foundBy("treated")).toEqual(["src1/2026/10x", "src1/2026/a.csv", "src1/2026/s.zarr"]);
        expect(await listedIn()).toEqual({ "2026/10x": "k5", "2026/a.csv": "k1", "2026/s.zarr": "k3" });
    });

    it("scenario: Two files that change places", async () => {
        await look({ "a.csv": "k1", "b.csv": "k2" });
        await describeFiles({ k1: "treated", k2: "control" });

        await look({ "a.csv": "k2", "b.csv": "k1" });

        expect([await foundBy("treated"), await foundBy("control")]).toEqual([["src1/b.csv"], ["src1/a.csv"]]);
    });

    it("scenario: A new file at an old path", async () => {
        await look({ "a.csv": "k1" });
        await describeFiles({ k1: "treated" });

        await look({ "a.csv": "k9", "b.csv": "k1" });

        expect(await foundBy("treated")).toEqual(["src1/b.csv"]);
    });

    it("scenario: A file with no key", async () => {
        await look({ "a.csv": "k1" });
        await look({ "a.csv": null });
        expect(await listedIn()).toEqual({ "a.csv": "k1" });
        await look({ "a.csv": null }, { "a.csv": "2" });
        expect(await listedIn()).toEqual({ "a.csv": null });
    });

    it("a moved file keeps the names of its columns", async () => {
        await look({ "a.csv": "k1" });
        await pool.query("UPDATE cortex_listed_files SET columns = '{gene,padj}'");
        await look({ "b.csv": "k1" });
        expect(await foundBy("padj")).toEqual(["src1/b.csv"]);
    });
});

describe("a stored output that moves", () => {
    const OUTPUT = "runs/r1/s1/output/a.csv";

    beforeEach(async () => {
        const owner = { kind: "analysis", analysisId: "A", projectId: "p1" } as const;
        const ofStep = { by: "step", runId: "r1", stepId: "s1", stepTitle: "DE", role: "output", hash: "h", artifactType: "output" } as const;
        const output = { path: OUTPUT, sizeBytes: 1, format: "csv", columns: ["gene", "padj"], kind: "file" } as const;
        (await upsertStepOutputs(pool, owner, [{ ...output, origin: { ...ofStep, template: null, linkTarget: null } }]))._unsafeUnwrap();
        const note = { target: "item", path: OUTPUT, note: { title: "DE", description: "treated against control", kind: "result-table" } } as const;
        (await upsertStepNotes(pool, owner, [{ note, embedding: null, textDigest: null }]))._unsafeUnwrap();
        (await recordStoredFiles(pool, PLACE, [{ path: OUTPUT, version: "1", sizeBytes: 1, fileKey: "k1" }]))._unsafeUnwrap();
    });

    const places = async (): Promise<unknown[]> =>
        (await hitsFor("treated", { analysisIds: ["A"] })).map(({ owner, entry, words, origin }) => [owner, entry, words, origin.runId, origin.stepId]);

    it("is found with its words before the first look", async () => {
        expect(await places()).toEqual([[{ kind: "analysis", analysisId: "A" }, OUTPUT, "treated against control", "r1", "s1"]]);
    });

    it.each([
        ["the old drive last", ["src2", "src1"]],
        ["the new drive last", ["src1", "src2"]],
    ])("scenario: A stored output that moves to another drive, with a look at %s", async (_name, order) => {
        await look({ [`out/A/${OUTPUT}`]: "k1", "stays.csv": "k2" });
        const drives: Record<string, Drive> = { src1: { "stays.csv": "k2" }, src2: { "shared/a.csv": "k1" } };

        for (const indexRootId of order) await look(drives[indexRootId] ?? {}, {}, indexRootId);

        expect(await places()).toEqual([[{ kind: "index_root", indexRootId: "src2" }, "shared/a.csv", "treated against control", "r1", "s1"]]);
        expect((await hitsFor("padj")).map(({ entry }) => entry)).toEqual(["shared/a.csv"]);
        expect((await queryArtifactOrigins(pool, "A", [OUTPUT]))._unsafeUnwrap()).toMatchObject([{ path: OUTPUT, runId: "r1", stepId: "s1" }]);
    });
});

describe("a look writes the listing and nothing else", () => {
    it("scenario: A listing that names a known key at another path and stops at its ceiling", async () => {
        await look({ "raw/a.csv": "k1", "z.csv": "k2" });
        await describeFiles({ k1: "treated" });
        const endless = endlessHost({ "2026/a.csv": "x" }, "cells", {}, {}, { "2026/a.csv": "k1" });

        const { described } = (await lookOver(endless))._unsafeUnwrap();

        expect(await listedIn()).toEqual({ "2026/a.csv": "k1", cells: null, "z.csv": "k2" });
        expect(await foundBy("treated")).toEqual(["src1/2026/a.csv"]);
        expect(described.unlisted.map(({ path }) => path)).toEqual(["/project/src1/z.csv"]);
    });

    it("keeps the words and the download row of a file that is gone", async () => {
        await look({ "a.csv": "k1", "b.csv": "k2" });
        await describeFiles({ k1: "treated" });
        await recordDownload("k1", "a.csv");
        await look({ "b.csv": "k2" });
        expect(await foundBy("treated")).toEqual([]);

        await look({ "back.csv": "k1", "b.csv": "k2" });

        expect(await foundBy("treated")).toEqual(["src1/back.csv"]);
        expect(await sourceOf("src1", "back.csv")).toEqual(SOURCE);
    });
});

describe("the facts of a gone file go after 30 days", () => {
    const asked: { organizationId: string; keys: readonly string[] }[] = [];
    const answering =
        (gone: readonly string[] | "all"): FindGoneKeys =>
        ({ organizationId }, keys) => {
            asked.push({ organizationId, keys });
            return okAsync(gone === "all" ? [...keys] : keys.filter((key) => gone.includes(key)));
        };
    const clean = async (findGoneKeys: FindGoneKeys, organizationId = "o1") => (await cleanGoneFiles({ pool, findGoneKeys }, { organizationId }))._unsafeUnwrap();
    const passDays = (days: number) => pool.query("UPDATE cortex_gone_files SET gone_since = gone_since - make_interval(days => $1)", [days]);
    const wordsLeft = async (): Promise<string[]> =>
        (await pool.query<{ file_key: string }>("SELECT file_key FROM cortex_file_notes ORDER BY file_key")).rows.map((row) => row.file_key);

    beforeEach(async () => {
        asked.length = 0;
        await look({ "a.csv": "k1", "b.csv": "k2", "c.csv": "k3" });
        await describeFiles({ k1: "treated", k2: "control" });
        await recordDownload("k1", "a.csv");
        await drawOn("k1");
        await look({ "b.csv": "k2", "c.csv": "k3" });
    });

    it("scenario: A host that knows no key", async () => {
        expect(await clean(answering("all"))).toEqual({ marked: 1, deleted: 0 });
        await passDays(29);
        expect(await clean(answering("all"))).toEqual({ marked: 0, deleted: 0 });
        expect(await wordsLeft()).toEqual(["k1", "k2"]);
        // Only a key with words and in no listing is asked for.
        expect(asked).toEqual([
            { organizationId: "o1", keys: ["k1"] },
            { organizationId: "o1", keys: ["k1"] },
        ]);
    });

    it("scenario: A file that is gone for 30 days", async () => {
        await clean(answering(["k1"]));
        await passDays(30);
        expect(await clean(answering(["k1"]))).toEqual({ marked: 0, deleted: 1 });
        expect(await wordsLeft()).toEqual(["k2"]);
        expect(await regionsOf("k1")).toEqual(["Tumor"]);
        await look({ "a.csv": "k1", "b.csv": "k2" });
        expect(await sourceOf("src1", "a.csv")).toBeUndefined();
    });

    it("scenario: A key that comes back", async () => {
        await clean(answering(["k1"]));
        await passDays(29);
        await look({ "a.csv": "k1", "b.csv": "k2" });
        await look({ "b.csv": "k2" });
        await passDays(2);
        expect(await clean(answering(["k1"]))).toEqual({ marked: 1, deleted: 0 });
        expect(await wordsLeft()).toEqual(["k1", "k2"]);
    });

    it("scenario: Two organizations in one database", async () => {
        await clean(answering(["k1"]), "o1");
        await passDays(30);
        await clean(answering([]), "o2");
        expect(await clean(answering(["k1"]), "o1")).toEqual({ marked: 0, deleted: 1 });
    });

    it("an answer that the key is not gone deletes the mark", async () => {
        await clean(answering(["k1"]));
        await passDays(30);
        await clean(answering([]));
        expect(await clean(answering(["k1"]))).toEqual({ marked: 1, deleted: 0 });
    });

    it("scenario: A host that does not answer", async () => {
        const down: FindGoneKeys = () => errAsync({ type: "fetch_failed", op: "test.gone", cause: new Error("down") });
        expect((await cleanGoneFiles({ pool, findGoneKeys: down }, { organizationId: "o1" }))._unsafeUnwrapErr()).toMatchObject({ op: "test.gone" });
        expect((await pool.query("SELECT FROM cortex_gone_files")).rowCount).toBe(0);
        expect(await wordsLeft()).toEqual(["k1", "k2"]);
    });
});
