/** The project-items spec, "The items of a drive follow its listing" and "A dataset of a drive is one item". */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import { writeDownloads, type DownloadRow } from "../../state/downloads.js";
import { deleteIndexRootProfiles, ensureIndexRootRow } from "../../state/index-root-profiles.js";
import { recordStoredFiles, upsertStepItems, writeItemColumns } from "../../state/items.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { MAX_LIST_PAGE, type HostFiles } from "../../workspace/host-files.js";
import type { ResolveProjectView } from "../../workspace/project-view.js";
import { memoryHost } from "../../workspace/__fixtures__/read-access.js";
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
        Promise.resolve({ project: { indexRoots: [{ indexRootId, name: indexRootId, root: { hostPath: "/unused" } }] }, output: null, siblings: [] });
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

const pathsOf = async (indexRootId: string): Promise<string[]> => (await itemsOf(indexRootId)).map((row) => row.path);

/** A host that gives the first page of `tree` and refuses the next one, thus a listing of a large tree is truncated. */
function truncating(tree: Tree): HostFiles {
    const { host } = memoryHost(tree);
    return { ...host, list: (session, query) => (query.cursor === null ? host.list(session, query) : okAsync({ kind: "refused" })) };
}

/** More files than one page of a listing holds. */
const LARGE_TREE: Tree = { ...Object.fromEntries(Array.from({ length: MAX_LIST_PAGE }, (_, i) => [`b${i}.csv`, "x"])), "c.csv": "x" };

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

    it("deletes each item of a drive that a person emptied", async () => {
        await sync("emptied", { "a.csv": "x" });
        const { summary } = await sync("emptied", {});
        expect(summary.count).toBe(0);
        expect(await pathsOf("emptied")).toEqual([]);
    });

    it("deletes nothing when the listing stops before its end, and a warning names the drive", async () => {
        await sync("cut", { "a.csv": "x", "z.csv": "x" });
        const { result, records } = syncOver("cut", truncating(LARGE_TREE));

        expect((await result).isOk()).toBe(true);
        const paths = await pathsOf("cut");
        expect(paths).toHaveLength(MAX_LIST_PAGE + 2);
        expect([paths[0], paths.at(-1)]).toEqual(["a.csv", "z.csv"]);
        expect(records.filter((record) => record.level === "warn").map((record) => record.fields.indexRootId)).toEqual(["cut"]);
    });

    it("changes no item when the host refuses the listing", async () => {
        await sync("refused", { "a.csv": "x" });
        const refusing: HostFiles = { ...memoryHost({}).host, list: () => okAsync({ kind: "refused" }) };

        const failure = (await syncOver("refused", refusing).result)._unsafeUnwrapErr();

        expect(failure.kind).toBe("scan_failed");
        expect(await pathsOf("refused")).toEqual(["a.csv"]);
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

        expect((await syncOver("truncated", truncating(LARGE_TREE)).result).isOk()).toBe(true);

        expect(await pathsOf("truncated")).toHaveLength(MAX_LIST_PAGE + 1);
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
        } as const;
        const item = { path: OUTPUT, sizeBytes: 9, format: "csv", columns: ["gene", "padj"], kind: "file" as const, origin };
        (await upsertStepItems(pool, { kind: "analysis", analysisId, projectId: "p1" }, [item]))._unsafeUnwrap();
        (
            await recordStoredFiles(pool, { analysisId, indexRootId, folder }, [{ path: item.path, sizeBytes: item.sizeBytes, version: "stored" }])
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
