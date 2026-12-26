/** The project-items spec, "The items of a drive follow its listing" and "A dataset of a drive is one item". */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { MAX_SCANNED_FILES, type UnlistedFile } from "../../input-scan/scan.js";
import { writeDownloads, type DownloadRow } from "../../state/downloads.js";
import { presentAt } from "../../lib/present.js";
import { replaceProfileNotes } from "../../state/file-notes.js";
import { deleteIndexRootProfiles, ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { recordStoredFiles, upsertStepItems, writeItemColumns } from "../../state/items.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { MAX_LIST_PAGE, type HostFiles } from "../../workspace/host-files.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { endlessHost, memoryHost } from "../../workspace/__fixtures__/read-access.js";
import { syncIndexRootItems, type SyncedIndexRoot } from "../index-root-items.js";

type Tree = Readonly<Record<string, string>>;

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("index-root-items"));
});

afterAll(async () => {
    await drop();
});

function syncOver(indexRootId: string, files: HostFiles) {
    const resolveProjectView: ResolveProjectView = () =>
        Promise.resolve({
            project: { indexRoots: [{ indexRootId, name: indexRootId, root: { hostPath: "/unused" }, protected: false }] },
            output: null,
            outputsProtected: false,
            siblings: [],
        });
    const session: AgentSession = {
        identity: { user: "embedder", org: "org-1" },
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: "test", callPath: ["test"] },
        auth: makeLocalAuth(),
    };
    const logger = createCapturingLogger();
    const deps = { pool, workspaceFs: createWorkspaceFilesystem({ files, resolveProjectView }), logger };
    return { result: syncIndexRootItems(deps, session, indexRootId), records: logger.records };
}

async function sync(indexRootId: string, tree: Tree, versions: Readonly<Record<string, string>> = {}): Promise<SyncedIndexRoot> {
    (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
    return (await syncOver(indexRootId, memoryHost(tree, versions).host).result)._unsafeUnwrap();
}

type Row = { path: string; shape: string; members: number | null; version: string; columns: string[] | null };

async function itemsOf(indexRootId: string): Promise<Row[]> {
    const { rows } = await pool.query<Row>({
        text: "SELECT path, shape, members, version, columns FROM cortex_items WHERE owner_id = $1 AND owner_kind = 'index_root' ORDER BY path",
        values: [indexRootId],
    });
    return rows;
}

/** Postgres gives a row a new `xmin` on each write of it. */
async function rowVersions(indexRootId: string): Promise<unknown[]> {
    const { rows } = await pool.query<{ path: string; xmin: string }>("SELECT path, xmin::text FROM cortex_items WHERE owner_id = $1 ORDER BY path", [
        indexRootId,
    ]);
    return rows;
}

/** The version of a dataset is a digest over its members, and a test of the paths does not name it. */
const unversioned = (files: readonly UnlistedFile[]): Omit<UnlistedFile, "version">[] => files.map(({ version: _version, ...file }) => file);

const pathsOf = async (indexRootId: string): Promise<string[]> => (await itemsOf(indexRootId)).map((row) => row.path);

describe("the items of a drive follow its listing", () => {
    it("writes no row when nothing changed", async () => {
        const tree = Object.fromEntries(Array.from({ length: 2500 }, (_, i) => [`raw/f${String(i).padStart(4, "0")}.csv`, "x"]));
        const first = await sync("same", tree);
        const before = await rowVersions("same");

        const second = await sync("same", tree);

        expect(before).toHaveLength(2500);
        expect(await rowVersions("same")).toEqual(before);
        expect(second.summary).toEqual(first.summary);
        expect(second.summary.count).toBe(2500);
    });

    it("writes a changed, a new, and a deleted file, and the columns of the old version go", async () => {
        await sync("diff", { "a.csv": "x", "b.csv": "x", "c.csv": "x" });
        const columns = ["a.csv", "b.csv"].map((path) => ({ path, version: "1", columns: ["gene"] }));
        (await writeItemColumns(pool, { kind: "index_root", indexRootId: "diff" }, columns))._unsafeUnwrap();

        await sync("diff", { "a.csv": "y", "b.csv": "x", "d.csv": "x" }, { "a.csv": "2" });

        expect((await itemsOf("diff")).map((row) => [row.path, row.version, row.columns])).toEqual([
            ["a.csv", "2", null],
            ["b.csv", "1", ["gene"]],
            ["d.csv", "1", null],
        ]);
    });

    it("changes nothing when a drive that had files lists none, and a drive that never had a file is empty", async () => {
        await sync("emptied", { "a.csv": "x" });
        const before = await rowVersions("emptied");

        expect((await syncOver("emptied", memoryHost({}).host).result)._unsafeUnwrapErr()).toEqual({ kind: "emptied" });

        expect(await rowVersions("emptied")).toEqual(before);
        expect((await sync("never-filled", {})).summary.count).toBe(0);
    });

    it("deletes nothing when the listing stops at its ceiling, describes the files that it did not reach, and a warning names the drive", async () => {
        await sync("cut", { "a.csv": "x", "deep/s1.bam": "xx", "deep/s1.bam.bai": "x", "z.csv": "x" });

        const { result, records } = syncOver("cut", endlessHost({ "b.csv": "x" }, "cells"));

        const { described, summary } = (await result)._unsafeUnwrap();
        expect(unversioned(described.unlisted)).toEqual([
            { path: "/project/cut/a.csv", size: 1 },
            { path: "/project/cut/z.csv", size: 1 },
            { path: "/project/cut/deep/s1.bam", size: 3 },
        ]);
        expect(summary.count).toBe(MAX_SCANNED_FILES + 3);
        expect(await pathsOf("cut")).toEqual(["a.csv", "b.csv", "cells", "deep/s1.bam", "z.csv"]);
        expect(records.filter((record) => record.level === "warn").map((record) => record.fields.indexRootId)).toEqual(["cut"]);
    });

    it("scans at most the ceiling of files that a cut listing did not reach, and one more is a failure that changes nothing", async () => {
        const add = (from: number, to: number) =>
            pool.query(
                `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at)
                 SELECT 'index_root', 'huge', 'old/' || n || '.csv', 'listed', 'file', 1, '1', now() FROM generate_series($1::int, $2::int) AS n`,
                [from, to],
            );
        (await ensureIndexRootRow(pool, "huge"))._unsafeUnwrap();
        await add(1, MAX_SCANNED_FILES);
        const atLimit = (await syncOver("huge", endlessHost({ "b.csv": "x" }, "cells")).result)._unsafeUnwrap();
        expect(atLimit.described.unlisted).toHaveLength(MAX_SCANNED_FILES);

        await add(MAX_SCANNED_FILES + 1, MAX_SCANNED_FILES + 1);
        const before = await rowVersions("huge");
        const failure = (await syncOver("huge", endlessHost({ "c.csv": "x" }, "cells")).result)._unsafeUnwrapErr();

        expect(failure).toEqual({ kind: "too_large" });
        expect(await rowVersions("huge")).toEqual(before);
    }, 60_000);

    it("changes no item when the host refuses the listing", async () => {
        await sync("refused", { "a.csv": "x" });
        const refusing: HostFiles = { ...memoryHost({}).host, list: () => okAsync({ kind: "refused" }) };

        const failure = (await syncOver("refused", refusing).result)._unsafeUnwrapErr();

        expect(failure.kind).toBe("scan_failed");
        expect(await pathsOf("refused")).toEqual(["a.csv"]);
    });

    it("reads no metadata after the host refused a page", async () => {
        const files = Array.from({ length: MAX_LIST_PAGE }, (_, i): [string, string] => [`cells/c/${i}`, "x"]);
        const { host, calls } = memoryHost({ ...Object.fromEntries(files), "a/zarr.json": '{"zarr_format":3}', "z.csv": "x" });
        const refusing: HostFiles = { ...host, list: (session, query) => (query.cursor === null ? host.list(session, query) : okAsync({ kind: "refused" })) };
        (await ensureIndexRootRow(pool, "refused-late"))._unsafeUnwrap();

        expect((await syncOver("refused-late", refusing).result)._unsafeUnwrapErr().kind).toBe("scan_failed");

        expect(calls.ranges).toEqual([]);
    });

    it("writes no item when the drive was removed during the listing", async () => {
        (await ensureIndexRootRow(pool, "removed"))._unsafeUnwrap();
        const { host } = memoryHost({ "a.csv": "x" });
        const removing: HostFiles = {
            ...host,
            list: (session, query) =>
                host.list(session, query).andThen((page) =>
                    deleteIndexRootProfiles(pool, ["removed"])
                        .map(() => page)
                        .orElse(() => okAsync(page)),
                ),
        };

        const failure = (await syncOver("removed", removing).result)._unsafeUnwrapErr();

        expect(failure.kind).toBe("store_failed");
        expect(await pathsOf("removed")).toEqual([]);
    });
});

describe("the time of the last listing of a drive", () => {
    /** As text, because a JS `Date` drops the microseconds of the column. */
    async function listedAt(indexRootId: string): Promise<string | null | undefined> {
        const { rows } = await pool.query<{ listed_at: string | null }>(
            "SELECT listed_at::text AS listed_at FROM cortex_index_root_profiles WHERE index_root_id = $1",
            [indexRootId],
        );
        return rows[0]?.listed_at;
    }

    it("is set by a listing, moves with the next one, and stays when the host refuses a listing", async () => {
        (await ensureIndexRootRow(pool, "timed"))._unsafeUnwrap();
        expect(await listedAt("timed")).toBeNull();

        await sync("timed", { "a.csv": "x" });
        const first = await listedAt("timed");
        await sync("timed", { "a.csv": "x" });
        const second = await listedAt("timed");

        expect(first).not.toBeNull();
        const { rows } = await pool.query<{ moved: boolean }>("SELECT $2::timestamptz > $1::timestamptz AS moved", [first, second]);
        expect(rows).toEqual([{ moved: true }]);

        const refusing: HostFiles = { ...memoryHost({}).host, list: () => okAsync({ kind: "refused" }) };
        expect((await syncOver("timed", refusing).result).isErr()).toBe(true);
        expect(await listedAt("timed")).toBe(second);
    });

    it("is the time when the listing began", async () => {
        (await ensureIndexRootRow(pool, "began"))._unsafeUnwrap();
        const { host } = memoryHost({ "a.csv": "x" });
        let during: string | undefined;
        const timing: HostFiles = {
            ...host,
            list: (session, query) =>
                host.list(session, query).andThen((page) =>
                    ResultAsync.fromSafePromise(
                        pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now").then(({ rows }) => {
                            during = rows[0]?.now;
                            return page;
                        }),
                    ),
                ),
        };

        expect((await syncOver("began", timing).result).isOk()).toBe(true);

        const { rows } = await pool.query<{ before: boolean }>("SELECT $1::timestamptz < $2::timestamptz AS before", [await listedAt("began"), during]);
        expect(rows).toEqual([{ before: true }]);
    });

    it("is not changed by a truncated listing", async () => {
        await sync("truncated", { "a.csv": "x" });
        const before = await listedAt("truncated");

        expect((await syncOver("truncated", endlessHost({ "b.csv": "x" }, "cells")).result).isOk()).toBe(true);

        expect(await pathsOf("truncated")).toEqual(["a.csv", "b.csv", "cells"]);
        expect(before).not.toBeNull();
        expect(await listedAt("truncated")).toBe(before);
    });
});

describe("the download rows of a drive", () => {
    it("go with their files, and stay for a member of a dataset", async () => {
        const tree = { "cells/zarr.json": '{"zarr_format":3}', "cells/c/0": "x", "web/a.fa": "x", "web/b.fa": "x" };
        await sync("ledger", tree);
        const row = (path: string): DownloadRow => ({
            indexRootId: "ledger",
            path,
            version: "1",
            sizeBytes: 1,
            requestKey: path,
            requestPath: path,
            requestFiles: 1,
            source: { kind: "url", url: `https://example.org/${path}` },
            analysisId: "a1",
            reason: "A reference",
        });
        (await writeDownloads(pool, ["cells/c/0", "web/a.fa", "web/b.fa"].map(row)))._unsafeUnwrap();

        const { "web/b.fa": _gone, ...rest } = tree;
        await sync("ledger", rest);

        const { rows } = await pool.query("SELECT path FROM cortex_downloads WHERE index_root_id = 'ledger' ORDER BY path");
        expect(rows).toEqual([{ path: "cells/c/0" }, { path: "web/a.fa" }]);
    });

    it("stay when a download writes them during the listing, and go when they are older and their file is gone", async () => {
        const row = (path: string): DownloadRow => ({
            indexRootId: "late",
            path,
            version: "1",
            sizeBytes: 1,
            requestKey: path,
            requestPath: path,
            requestFiles: 1,
            source: { kind: "url", url: `https://example.org/${path}` },
            analysisId: "a1",
            reason: "A reference",
        });
        (await writeDownloads(pool, [row("gone.csv")]))._unsafeUnwrap();
        (await ensureIndexRootRow(pool, "late"))._unsafeUnwrap();
        const { host } = memoryHost({ "a.csv": "x" });
        const downloading: HostFiles = {
            ...host,
            list: (session, query) =>
                host.list(session, query).andThen((page) =>
                    writeDownloads(pool, [row("late.csv")])
                        .map(() => page)
                        .orElse(() => okAsync(page)),
                ),
        };

        expect((await syncOver("late", downloading).result).isOk()).toBe(true);

        const { rows } = await pool.query("SELECT path FROM cortex_downloads WHERE index_root_id = 'late' ORDER BY path");
        expect(rows).toEqual([{ path: "late.csv" }]);
    });
});

describe("a dataset of a drive", () => {
    it("is one item with its members, and a changed member gives it another version", async () => {
        const chunks = Object.fromEntries(Array.from({ length: 20 }, (_, i) => [`cells/c/${i}`, "x"]));
        const tree = { ...chunks, "cells/zarr.json": '{"zarr_format":3}', "notes.md": "# Notes" };
        const { summary } = await sync("store", tree);
        const before = await itemsOf("store");

        await sync("store", tree, { "cells/c/7": "2" });
        const after = await itemsOf("store");

        expect(before.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["cells", "zarr", 21],
            ["notes.md", "file", null],
        ]);
        expect(after[0]?.version).not.toBe(before[0]?.version);
        expect(after[1]?.version).toBe(before[1]?.version);
        expect(summary.count).toBe(22);
    });

    /** The host of `tree`, whose reads fail. */
    const unreadable = (tree: Tree, versions: Readonly<Record<string, string>> = {}): HostFiles => ({
        ...memoryHost(tree, versions).host,
        read: (_session, _root, ranges) =>
            okAsync(
                ranges.map(() => ({ kind: "failed", error: { type: "read_failed", op: "hostFiles.read", cause: new Error("the host is down") } }) as const),
            ),
    });

    it("stays one item with the members of the listing when its metadata does not read, and a gone file still goes", async () => {
        const tree = { "cells/zarr.json": '{"zarr_format":3}', "cells/c/0": "x", "old.csv": "x" };
        await sync("unproven", tree);
        const before = (await itemsOf("unproven"))[0];
        const { "old.csv": _gone, ...rest } = tree;

        const { described } = (await syncOver("unproven", unreadable({ ...rest, "cells/c/1": "x" })).result)._unsafeUnwrap();

        expect(described).toMatchObject({ files: [], datasets: [{ kind: "zarr", path: "/project/unproven/cells" }], unlisted: [] });
        const after = await itemsOf("unproven");
        expect(after.map((row) => [row.path, row.shape, row.members])).toEqual([["cells", "zarr", 3]]);
        expect(after[0]?.version).not.toBe(before?.version);
    });

    it("stays files when no item proves it and its metadata does not read", async () => {
        (await ensureIndexRootRow(pool, "never-proven"))._unsafeUnwrap();
        (await syncOver("never-proven", unreadable({ "cells/zarr.json": '{"zarr_format":3}', "cells/c/0": "x" })).result)._unsafeUnwrap();
        expect(await pathsOf("never-proven")).toEqual(["cells/c/0", "cells/zarr.json"]);
    });

    it("keeps the store in a DICOM folder, and the file beside its slices, when the slices do not read", async () => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const tree = { "ct/1.dcm": slice, "ct/2.dcm": slice, "ct/I10": "x", "ct/seg2/zarr.json": '{"zarr_format":3}', "ct/seg2/c/0": "x" };
        await sync("series", tree);
        const before = await itemsOf("series");
        expect(before.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["ct", "dicom", 2],
            ["ct/I10", "file", null],
            ["ct/seg2", "zarr", 2],
        ]);
        const { host } = memoryHost(tree);
        const failed = { kind: "failed", error: { type: "read_failed", op: "hostFiles.read", cause: new Error("the host is down") } } as const;
        const slicesDown: HostFiles = {
            ...host,
            read: (session, root, ranges) =>
                host
                    .read(session, root, ranges)
                    .map((outcomes) => outcomes.map((outcome, i) => (ranges[i]?.file.path.endsWith(".dcm") === true ? failed : outcome))),
        };

        (await syncOver("series", slicesDown).result)._unsafeUnwrap();

        expect(await itemsOf("series")).toEqual(before);
    });

    it.each<[name: string, reached: string[]]>([
        ["one slice", ["1.dcm"]],
        ["its slices", ["1.dcm", "2.dcm"]],
        ["one slice and the files beside it", ["1.dcm", "I10", "reads"]],
    ])("keeps the items of the files beside its .dcm slices when a listing stops after %s", async (name, reached) => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const id = `beside-${name.replaceAll(" ", "-")}`;
        const tree: Tree = { "ct/1.dcm": slice, "ct/2.dcm": slice, "ct/I10": "x", "ct/reads": "xx", "ct/reads.bai": "x" };
        await sync(id, tree);
        const before = await itemsOf(id);
        expect(before.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["ct", "dicom", 2],
            ["ct/I10", "file", null],
            ["ct/reads", "indexed", 2],
        ]);

        const named = Object.fromEntries(Object.entries(tree).filter(([path]) => reached.includes(path.slice("ct/".length))));
        const { described } = (await syncOver(id, endlessHost(named, "store")).result)._unsafeUnwrap();

        expect((await itemsOf(id)).filter((row) => row.path !== "store")).toEqual(before);
        const covered = [...described.files, ...described.datasets, ...described.unlisted].map(({ path }) => path.slice(`/project/${id}/`.length));
        expect(covered.filter((path) => path !== "store").sort()).toEqual(["ct", "ct/I10", "ct/reads"]);
    });

    it.each([
        ["of text", "x"],
        ["of the same series", `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`],
    ])("gives a new file %s beside its .dcm slices an item of its own when a listing stops after one slice", async (name, content) => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const id = `new-beside-${name.replaceAll(" ", "-")}`;
        await sync(id, { "ct/1.dcm": slice, "ct/2.dcm": slice });
        const [series] = await itemsOf(id);

        (await syncOver(id, endlessHost({ "ct/1.dcm": slice, "ct/I10": content }, "store")).result)._unsafeUnwrap();

        const [after, beside] = await itemsOf(id);
        expect(after).toEqual(series);
        expect([beside?.path, beside?.shape, beside?.members]).toEqual(["ct/I10", "file", null]);
    });

    it("keeps a series with no extension in its names, and the store below it, when a listing stops in it or cannot read it", async () => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const tree: Tree = { "ct/I10": slice, "ct/I20": slice, "ct/I30": slice, "ct/README": "x", "ct/seg/c/0": "x", "ct/seg/zarr.json": '{"zarr_format":3}' };
        await sync("philips", tree);
        const before = await itemsOf("philips");
        expect(before.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["ct", "dicom", 3],
            ["ct/README", "file", null],
            ["ct/seg", "zarr", 2],
        ]);
        const { host } = memoryHost(tree);
        const failed = { kind: "failed", error: { type: "read_failed", op: "hostFiles.read", cause: new Error("the host is down") } } as const;
        const slicesDown: HostFiles = {
            ...host,
            read: (session, root, ranges) =>
                host
                    .read(session, root, ranges)
                    .map((outcomes) => outcomes.map((outcome, i) => (ranges[i]?.file.path.includes("/I") === true ? failed : outcome))),
        };

        (await syncOver("philips", slicesDown).result)._unsafeUnwrap();
        expect(await itemsOf("philips")).toEqual(before);

        const { described } = (await syncOver("philips", endlessHost({ "ct/I10": slice }, "store")).result)._unsafeUnwrap();
        expect((await itemsOf("philips")).filter((row) => row.path !== "store")).toEqual(before);
        expect(described.unlisted.map(({ path }) => path).sort()).toEqual(["ct", "ct/README", "ct/seg"].map((path) => `/project/philips/${path}`));
    });

    it("holds only the .dcm files when a cut listing of a series with other names shows two of them", async () => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        await sync("renamed", { "ct/I10": slice, "ct/I20": slice, "ct/I30": slice });

        const reached = { "ct/1.dcm": slice, "ct/2.dcm": slice, "ct/I10": slice };
        const { described } = (await syncOver("renamed", endlessHost(reached, "store")).result)._unsafeUnwrap();

        const rows = (await itemsOf("renamed")).filter((row) => row.path !== "store");
        expect(rows.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["ct", "dicom", 2],
            ["ct/I10", "file", null],
        ]);
        expect((await pool.query("SELECT any_slice_name FROM cortex_items WHERE owner_id = 'renamed' AND path = 'ct'")).rows).toEqual([
            { any_slice_name: false },
        ]);
        expect(described.unlisted.filter(({ path }) => path.startsWith("/project/renamed/ct"))).toEqual([]);
    });

    it("keeps a series with other names when a cut listing shows a file that is no slice in place of a slice", async () => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const seriesOf = async (): Promise<Row | undefined> => (await itemsOf("notes")).find((row) => row.path === "ct");
        await sync("notes", { "ct/I10": slice, "ct/NOTES": "x" });
        (await syncOver("notes", endlessHost({ "ct/I10": slice, "ct/I20": slice }, "store")).result)._unsafeUnwrap();
        const before = await seriesOf();
        expect([before?.shape, before?.members]).toEqual(["dicom", 2]);

        (await syncOver("notes", endlessHost({ "ct/I10": slice, "ct/NOTES": "x" }, "store")).result)._unsafeUnwrap();

        expect(await seriesOf()).toEqual(before);
    });

    it("follows the names of the slices when the second .dcm file comes, and when it goes", async () => {
        const slice = `${"\0".repeat(128)}DICM\x20\0\x0e\0UI\x04\x001.23`;
        const mixed: Tree = { "ct/1.dcm": slice, "ct/I10": slice };
        const shapes = async (): Promise<unknown[]> => (await itemsOf("names")).map((row) => [row.path, row.shape, row.members]);

        await sync("names", mixed);
        expect(await shapes()).toEqual([["ct", "dicom", 2]]);
        await sync("names", { ...mixed, "ct/2.dcm": slice });
        expect(await shapes()).toEqual([
            ["ct", "dicom", 2],
            ["ct/I10", "file", null],
        ]);
        await sync("names", mixed);
        expect(await shapes()).toEqual([["ct", "dicom", 2]]);
    });

    it("keeps its item when a cut listing names fewer members, and a file next to the members of a 10x folder keeps its own item", async () => {
        const tenx = { "cells/matrix.mtx": "%%MatrixMarket matrix", "cells/barcodes.tsv": "x", "cells/genes.tsv": "x", "cells/readme.md": "x" };
        await sync("part", tenx);
        const before = await itemsOf("part");
        expect(before.map((row) => [row.path, row.members])).toEqual([
            ["cells", 3],
            ["cells/readme.md", null],
        ]);

        const reached = { "cells/genes.tsv": "x", "cells/readme.md": "x" };
        const { described } = (await syncOver("part", endlessHost(reached, "store")).result)._unsafeUnwrap();

        expect((await itemsOf("part")).filter((row) => row.path !== "store")).toEqual(before);
        expect(described.files.map(({ path }) => path)).toEqual(["/project/part/cells/readme.md"]);
        expect(unversioned(described.unlisted)).toEqual([{ path: "/project/part/cells", size: 23, dataset: { kind: "10x", members: 3 } }]);
    });

    it("keeps its row when the store above it, with an item too, does not read, and the listing names the files of the two", async () => {
        const inner = { "cells/counts/c/0": "x", "cells/counts/zarr.json": '{"zarr_format":3}' };
        await sync("two-stores", inner);
        const whole = { ...inner, "cells/zarr.json": '{"zarr_format":3}' };
        (await syncOver("two-stores", endlessHost(whole, "store")).result)._unsafeUnwrap();
        await pool.query("DELETE FROM cortex_items WHERE owner_id = 'two-stores' AND path = 'store'");
        const shapes = async (): Promise<unknown[]> => (await itemsOf("two-stores")).map((row) => [row.path, row.shape]);
        expect(await shapes()).toEqual([
            ["cells", "zarr"],
            ["cells/counts", "zarr"],
        ]);

        (await syncOver("two-stores", unreadable(whole)).result)._unsafeUnwrap();

        expect(await shapes()).toEqual([
            ["cells", "zarr"],
            ["cells/counts", "zarr"],
        ]);
    });

    it("keeps its row and its note when the metadata of a folder above it does not read", async () => {
        const store = { "a/cells/zarr.json": '{"zarr_format":3}', "a/cells/c/0": "x" };
        await sync("above", store);
        const note = { target: "item", path: "a/cells", note: { description: "The cells.", kind: "single-cell" } } as const;
        (await replaceProfileNotes(pool, { kind: "index_root", indexRootId: "above" }, [[{ note, textDigest: null, embedding: null }]]))._unsafeUnwrap();
        const { host } = memoryHost({ ...store, "a/zarr.json": '{"zarr_format":3}' });
        const down: HostFiles = {
            ...host,
            read: (_session, _root, ranges) =>
                okAsync(
                    ranges.map(() => ({ kind: "failed", error: { type: "read_failed", op: "hostFiles.read", cause: new Error("the host is down") } }) as const),
                ),
        };

        (await syncOver("above", down).result)._unsafeUnwrap();

        expect((await itemsOf("above")).map((row) => [row.path, row.shape, row.members])).toEqual([
            ["a/cells", "zarr", 2],
            ["a/zarr.json", "file", null],
        ]);
        const { rows } = await pool.query("SELECT key FROM cortex_file_notes WHERE owner_id = 'above'");
        expect(rows).toEqual([{ key: "a/cells" }]);
    });

    it("is no file that a cut listing did not reach when the listing names a data file and its index", async () => {
        const pair = { "s1.bam": "xx", "s1.bam.bai": "x" };
        await sync("whole-pair", pair);
        const before = await itemsOf("whole-pair");

        const { described } = (await syncOver("whole-pair", endlessHost(pair, "store")).result)._unsafeUnwrap();

        expect((await itemsOf("whole-pair")).filter((row) => row.path !== "store")).toEqual(before);
        expect(unversioned(described.unlisted)).toEqual([]);
        expect(described.files.map(({ path }) => path)).toEqual(["/project/whole-pair/s1.bam", "/project/whole-pair/s1.bam.bai"]);
    });

    it.each<[name: string, reached: string[]]>([
        ["a data file, before its index", ["s1.bam"]],
        ["an index, before its data file", ["s1.bai"]],
        ["a file before the two", ["a.csv"]],
    ])("keeps the item of a data file with its index when a listing stops after %s", async (_name, reached) => {
        const id = `pair-${presentAt(reached, 0).replaceAll(".", "-")}`;
        const index = reached[0] === "s1.bai" ? "s1.bai" : "s1.bam.bai";
        const tree: Tree = { "a.csv": "x", "s1.bam": "xx", [index]: "x" };
        await sync(id, tree);
        const before = await itemsOf(id);
        expect(before.map((row) => [row.path, row.shape, row.members])).toEqual([
            ["a.csv", "file", null],
            ["s1.bam", "indexed", 2],
        ]);
        const start = Object.fromEntries(Object.entries(tree).filter(([path]) => reached.includes(path)));

        const { described } = (await syncOver(id, endlessHost(start, "store")).result)._unsafeUnwrap();

        expect((await itemsOf(id)).filter((row) => row.path !== "store")).toEqual(before);
        expect(unversioned(described.unlisted)).toContainEqual({ path: `/project/${id}/s1.bam`, size: 3 });
        expect(described.files.map(({ path }) => path)).toEqual(reached.filter((path) => path === "a.csv").map((path) => `/project/${id}/${path}`));
    });

    it.each<[name: string, tree: Tree, reached: string[]]>([
        ["a pair of the same stem", { s1: "x", "s1.bai": "x", "s1.bam": "xx", "s1.bam.bai": "x" }, ["s1", "s1.bai"]],
        ["an index and the index of that index", { "s1.bai": "x", "s1.bai.csi": "x", "s1.bam": "xx" }, ["s1.bai", "s1.bai.csi"]],
        [
            "a store whose folder has the name of an index",
            { "s1.bai/c/0": "x", "s1.bai/zarr.json": '{"zarr_format":3}', "s1.bam": "xx", "s1.bam.bai": "x" },
            ["s1.bai/c/0", "s1.bai/zarr.json"],
        ],
    ])("takes only its own index files when a listing stops after %s", async (name, tree, reached) => {
        const id = name.replaceAll(" ", "-");
        await sync(id, tree);
        const before = await itemsOf(id);
        const start = Object.fromEntries(Object.entries(tree).filter(([path]) => reached.includes(path)));

        const { described } = (await syncOver(id, endlessHost(start, "store")).result)._unsafeUnwrap();

        expect((await itemsOf(id)).filter((row) => row.path !== "store")).toEqual(before);
        expect(described.unlisted.map(({ path }) => path)).toEqual([`/project/${id}/s1.bam`]);
    });

    it("leaves a new index to the file of the same stem that the listing did not reach", async () => {
        await sync("late-stem", { s1: "x", "s1.bam": "xx", "s1.bam.bai": "x" });
        const before = await itemsOf("late-stem");

        const { described } = (await syncOver("late-stem", endlessHost({ "s1.bai": "x" }, "store")).result)._unsafeUnwrap();

        expect(described.files.map(({ path }) => path)).toEqual(["/project/late-stem/s1.bai"]);
        expect((await itemsOf("late-stem")).filter((row) => row.path !== "store" && row.path !== "s1.bai")).toEqual(before);
    });

    it("counts its index one time when the index has an item of its own from an earlier listing", async () => {
        await sync("own-index", { "s1.bam.bai": "x" });
        (await syncOver("own-index", endlessHost({ "s1.bam": "xx", "s1.bam.bai": "x" }, "store")).result)._unsafeUnwrap();
        expect((await pathsOf("own-index")).filter((path) => path !== "store")).toEqual(["s1.bam", "s1.bam.bai"]);

        const { described } = (await syncOver("own-index", endlessHost({}, "store")).result)._unsafeUnwrap();

        expect(unversioned(described.unlisted)).toEqual([{ path: "/project/own-index/s1.bam", size: 3 }]);
    });

    it.each<[name: string, reached: string[]]>([
        ["nothing of the two", []],
        ["the inner one", ["cells/counts/c/0", "cells/counts/zarr.json"]],
    ])("holds the dataset inside it, when the two have an item and a listing stops after %s", async (name, reached) => {
        const id = `nested-${name.replaceAll(" ", "-")}`;
        const inner = { "cells/counts/c/0": "x", "cells/counts/zarr.json": '{"zarr_format":3}' };
        await sync(id, inner);
        const whole = { ...inner, "cells/zarr.json": '{"zarr_format":3}' };
        (await syncOver(id, endlessHost(whole, "store")).result)._unsafeUnwrap();
        const before = await itemsOf(id);
        expect(before.map((row) => [row.path, row.members]).slice(0, 2)).toEqual([
            ["cells", 3],
            ["cells/counts", 2],
        ]);
        const start = Object.fromEntries(Object.entries(whole).filter(([path]) => reached.includes(path)));

        const { described } = (await syncOver(id, endlessHost(start, "store")).result)._unsafeUnwrap();

        expect((await itemsOf(id)).filter((row) => row.path !== "store")).toEqual(before.filter((row) => row.path !== "store"));
        expect(described.unlisted.map(({ path, dataset }) => [path, dataset?.members])).toEqual([[`/project/${id}/cells`, 3]]);
        expect(described.datasets.map(({ path }) => path)).toEqual([`/project/${id}/store`]);
    });

    it("that a cut listing proves wins over the items of its folder: a dataset of another kind, and a file that is a member now", async () => {
        const mtx = { "a/matrix.mtx": "%%MatrixMarket matrix", "a/barcodes.tsv": "x", "a/genes.tsv": "x" };
        await sync("proof", { ...mtx, "b/old.csv": "x" });
        const store = (folder: string): Tree => ({ [`${folder}/zarr.json`]: '{"zarr_format":3}' });

        const { described } = (await syncOver("proof", endlessHost({ ...store("a"), ...store("b") }, "store")).result)._unsafeUnwrap();

        expect(described.datasets.map(({ kind, path, members }) => [kind, path, members.length]).slice(0, 2)).toEqual([
            ["zarr", "/project/proof/a", 1],
            ["zarr", "/project/proof/b", 1],
        ]);
        expect(unversioned(described.unlisted)).toEqual([]);
        expect((await itemsOf("proof")).map((row) => [row.path, row.shape]).slice(0, 2)).toEqual([
            ["a", "zarr"],
            ["b", "zarr"],
        ]);
    });

    it("is a BAM file with its index, and a checksum keeps its own item", async () => {
        await sync("bam", { "s1.bam": "x", "s1.bam.bai": "x", "s1.bam.md5": "x", "s2.bam": "x", "s3.bai": "x" });
        expect((await itemsOf("bam")).map((row) => [row.path, row.shape, row.members])).toEqual([
            ["s1.bam", "indexed", 2],
            ["s1.bam.md5", "file", null],
            ["s2.bam", "file", null],
            ["s3.bai", "file", null],
        ]);
    });
});

describe("the outputs of a known analysis in a drive", () => {
    const OUTPUT = "runs/r1/de/output/de.csv";

    async function registerOutput(analysisId: string, indexRootId: string, folder: string): Promise<void> {
        const origin = {
            by: "step",
            runId: "r1",
            stepId: "de",
            stepTitle: "DE",
            role: "output",
            hash: "sha256:h",
            artifactType: "output",
            template: null,
            linkTarget: null,
        } as const;
        const item = { path: OUTPUT, sizeBytes: 9, format: "csv", columns: ["gene", "padj"], kind: "file" as const, origin };
        (await upsertStepItems(pool, { kind: "analysis", analysisId, projectId: "p1" }, [item]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId, indexRootId, folder }, [
                { path: item.path, sizeBytes: item.sizeBytes, version: "stored", fileKey: null },
            ])
        )._unsafeUnwrap();
    }

    it("have items with the columns of the step, and stay out of what a profile describes", async () => {
        await registerOutput("an-1", "outputs", "out/an-1");

        const path = `out/an-1/${OUTPUT}`;
        const { described, summary } = await sync("outputs", { "raw/a.csv": "x", [path]: "gene,padj", "out/other/b.csv": "x" }, { [path]: "stored" });

        expect((await itemsOf("outputs")).map((row) => [row.path, row.columns])).toEqual([
            [`out/an-1/${OUTPUT}`, ["gene", "padj"]],
            ["out/other/b.csv", null],
            ["raw/a.csv", null],
        ]);
        expect(described.files.map(({ path }) => path)).toEqual(["/project/outputs/out/other/b.csv", "/project/outputs/raw/a.csv"]);
        expect(summary.count).toBe(2);
    });

    it("stay out of what a profile describes when a cut listing did not reach them", async () => {
        await registerOutput("an-4", "cut-outputs", "out/an-4");
        const path = `out/an-4/${OUTPUT}`;
        await sync("cut-outputs", { "raw/a.csv": "x", [path]: "gene,padj" }, { [path]: "stored" });

        const { described } = (await syncOver("cut-outputs", endlessHost({}, "out/an-4/cells")).result)._unsafeUnwrap();

        expect(described).toMatchObject({ files: [], datasets: [], unlisted: [{ path: "/project/cut-outputs/raw/a.csv", size: 1, version: "1" }] });
        expect(await pathsOf("cut-outputs")).toEqual(["out/an-4/cells", path, "raw/a.csv"]);
    });

    it("move the place where a listing stops, and the digest of the described files stays", async () => {
        await registerOutput("an-5", "signed", "out/an-5");
        const tree = { "cells/c/0": "x", "cells/zarr.json": '{"zarr_format":3}', "raw/a.csv": "x", "raw/s1.bam": "xx", "raw/s1.bam.bai": "x" };
        const whole = await sync("signed", tree);
        const digestAfter = async (reached: readonly string[], versions: Readonly<Record<string, string>> = {}): Promise<unknown> => {
            const part = (isReached: boolean) => Object.fromEntries(Object.entries(tree).filter(([path]) => reached.includes(path) === isReached));
            const { result } = syncOver("signed", endlessHost(part(true), "out/an-5/cells", part(false), versions));
            return (await result)._unsafeUnwrap().summary.signature.digest;
        };

        for (const reached of [[], ["cells/c/0"], ["cells/zarr.json", "raw/s1.bam.bai"], ["raw/a.csv", "raw/s1.bam"], Object.keys(tree)]) {
            expect(await digestAfter(reached)).toBe(whole.summary.signature.digest);
        }

        expect(await digestAfter(["raw/a.csv"], { "raw/a.csv": "2" })).not.toBe(whole.summary.signature.digest);
    });

    it("get no columns when the bytes are not those of the step", async () => {
        await registerOutput("an-2", "changed-output", "an-2");
        await sync("changed-output", { [`an-2/${OUTPUT}`]: "gene,padj,more" });
        expect((await itemsOf("changed-output")).map((row) => row.columns)).toEqual([null]);
    });

    it("leave nothing to describe in a drive that holds only them", async () => {
        await registerOutput("an-3", "only-outputs", "an-3");
        const path = `an-3/${OUTPUT}`;
        const { summary } = await sync("only-outputs", { [path]: "gene,padj" }, { [path]: "stored" });
        expect(summary.count).toBe(0);
        expect(await pathsOf("only-outputs")).toEqual([`an-3/${OUTPUT}`]);
    });
});
