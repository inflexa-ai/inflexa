/** The host-files spec: the same cases against a disk, a storage behind HTTP, and a host that merges the two. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, open, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { errAsync, okAsync } from "neverthrow";

import { presentAt } from "../../lib/present.js";
import type { FsError } from "../../lib/fs-result.js";
import { createDiskFiles, rangeOf, type DiskFileKeys } from "../disk-files.js";
import {
    MAX_LIST_PAGE,
    MAX_RANGES,
    MAX_READ_BYTES,
    type FileAtVersion,
    type FolderPage,
    type HostFiles,
    type ListedFile,
    type ReadRoot,
    type Refused,
} from "../host-files.js";
import type { ViewSession } from "../project-view.js";
import { NO_KEYS } from "../__fixtures__/read-access.js";
import { createMergedFiles, createStorageFiles, startStorage, type Storage } from "../__fixtures__/storage-host.js";

const SESSION: ViewSession = { identity: { user: "u1", org: "o1" }, auth: {}, scope: { kind: "analysis", analysisId: "A", projectId: "P" } };
const OWN: ReadRoot = { kind: "own" };
const DRIVE: ReadRoot = { kind: "index_root", indexRootId: "d1" };

const nameOf = (root: ReadRoot): string => (root.kind === "own" ? "own" : root.kind === "sibling" ? root.analysisId : root.indexRootId);

let base: string;
let storage: Storage;
let disk: HostFiles;
let stored: HostFiles;

beforeEach(async () => {
    base = await mkdtemp(join(tmpdir(), "host-files-"));
    storage = startStorage();
    disk = createDiskFiles({ ...NO_KEYS, directoryOf: (_session, root) => Promise.resolve(join(base, nameOf(root))) });
    stored = createStorageFiles(storage, (_session, root) => nameOf(root));
});

afterEach(async () => {
    await storage.stop();
    await rm(base, { recursive: true, force: true });
});

async function putOnDisk(root: ReadRoot, path: string, content: string | Uint8Array): Promise<void> {
    const target = join(base, nameOf(root), path);
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, content);
}

function putInStorage(root: ReadRoot, path: string, content: string | Uint8Array): Promise<void> {
    storage.put(`${nameOf(root)}/${path}`, content);
    return Promise.resolve();
}

/** Each entry of each page of a folder, in the order of the paths. */
async function walk(files: HostFiles, root: ReadRoot, path: string, recursive: boolean, pageSize = 1000, between?: (page: number) => Promise<void>) {
    const pages: FolderPage[] = [];
    let cursor: string | null = null;
    do {
        const page: FolderPage | Refused = (await files.list(SESSION, { root, path, recursive, cursor, pageSize }))._unsafeUnwrap();
        if (page.kind === "refused") return page.kind;
        pages.push(page);
        cursor = page.nextCursor;
        await between?.(pages.length);
    } while (cursor !== null);
    return {
        pages: pages.length,
        files: pages.flatMap((page) => page.files.map((file) => file.path)).sort(),
        folders: pages.flatMap((page) => page.folders).sort(),
    };
}

async function find(files: HostFiles, root: ReadRoot, path: string): Promise<ListedFile> {
    const folder = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
    let cursor: string | null = null;
    do {
        const page: FolderPage | Refused = (await files.list(SESSION, { root, path: folder, recursive: false, cursor, pageSize: 1000 }))._unsafeUnwrap();
        if (page.kind === "refused") throw new Error("the folder is refused");
        const file = page.files.find((entry) => entry.path === path);
        if (file !== undefined) return file;
        cursor = page.nextCursor;
    } while (cursor !== null);
    throw new Error(`no file at ${path}`);
}

async function readText(files: HostFiles, root: ReadRoot, file: FileAtVersion, start = 0, length = file.size): Promise<string> {
    const outcome = presentAt((await files.read(SESSION, root, [{ file, start, length }]))._unsafeUnwrap(), 0);
    return outcome.kind === "ok" ? new TextDecoder().decode(outcome.bytes) : `<${outcome.kind}>`;
}

const places = [
    ["a disk", () => ({ files: disk, put: putOnDisk })],
    ["a storage", () => ({ files: stored, put: putInStorage })],
] as const;

describe.each(places)("the files of %s", (_name, placeOf) => {
    it("lists the direct entries of a folder with the version, the size, and the time of each file", async () => {
        const { files, put } = placeOf();
        await put(DRIVE, "raw/a.csv", "x,y\n");
        await put(DRIVE, "raw/deep/b.csv", "1");
        await put(DRIVE, "other.csv", "1");

        const page = (await files.list(SESSION, { root: DRIVE, path: "raw", recursive: false, cursor: null, pageSize: 10 }))._unsafeUnwrap();

        expect(page).toMatchObject({ kind: "ok", files: [{ path: "raw/a.csv", size: 4 }], folders: ["raw/deep"], nextCursor: null });
        const [file] = page.kind === "ok" ? page.files : [];
        expect(file?.version).not.toBe("");
        expect(new Date(file?.modifiedAt ?? "").toISOString()).toBe(file?.modifiedAt ?? "");
    });

    it.each([1, 2, 3, 7, 1000])("gives each entry one time with pages of %d", async (pageSize) => {
        const { files, put } = placeOf();
        // `a.b` is before `a/` and `a-b` in one order and after it in another.
        const paths = ["a.b", "a/1", "a/2/x", "a/2/y", "a/3", "a-b", "b", "c/d/e/f", "é/ü"];
        for (const path of paths) await put(DRIVE, path, path);

        expect(await walk(files, DRIVE, "", true, pageSize)).toMatchObject({ files: [...paths].sort(), folders: [] });
        expect(await walk(files, DRIVE, "", false, pageSize)).toMatchObject({ files: ["a-b", "a.b", "b"], folders: ["a", "c", "é"] });
        expect(await walk(files, DRIVE, "a", true, pageSize)).toMatchObject({ files: ["a/1", "a/2/x", "a/2/y", "a/3"], folders: [] });
    });

    it("gives no entry for an absent folder and for a file asked as a folder", async () => {
        const { files, put } = placeOf();
        await put(DRIVE, "a.csv", "1");
        for (const path of ["absent", "a.csv", "absent/deep"]) expect(await walk(files, DRIVE, path, false)).toEqual({ pages: 1, files: [], folders: [] });
    });

    it("reads ranges of files in the order of the ranges", async () => {
        const { files, put } = placeOf();
        await put(DRIVE, "a.txt", "0123456789");
        await put(DRIVE, "b.txt", "abc");
        const [a, b] = [await find(files, DRIVE, "a.txt"), await find(files, DRIVE, "b.txt")];

        const outcomes = (
            await files.read(SESSION, DRIVE, [
                { file: a, start: 8, length: 2 },
                { file: b, start: 0, length: 3 },
                { file: a, start: 0, length: 1 },
            ])
        )._unsafeUnwrap();

        expect(outcomes.map((outcome) => (outcome.kind === "ok" ? new TextDecoder().decode(outcome.bytes) : outcome.kind))).toEqual(["89", "abc", "0"]);
    });

    it("says that a file is absent, and gives the other ranges of the batch", async () => {
        const { files, put } = placeOf();
        await put(DRIVE, "a.txt", "a");
        const a = await find(files, DRIVE, "a.txt");
        const gone = { ...a, path: "gone.txt" };

        const outcomes = (
            await files.read(
                SESSION,
                DRIVE,
                [gone, a].map((file) => ({ file, start: 0, length: 1 })),
            )
        )._unsafeUnwrap();

        expect(outcomes.map((outcome) => outcome.kind)).toEqual(["absent", "ok"]);
    });

    it("says that a file changed, and gives no byte of the new version", async () => {
        const { files, put } = placeOf();
        storage.keepOldVersions(false);
        await put(DRIVE, "a.txt", "old text");
        const old = await find(files, DRIVE, "a.txt");
        await put(DRIVE, "a.txt", "new text");

        expect(await readText(files, DRIVE, old)).toBe("<changed>");
        expect(await readText(files, DRIVE, await find(files, DRIVE, "a.txt"))).toBe("new text");
    });
});

describe("the files of a storage", () => {
    it("goes on after an empty page that has a cursor", async () => {
        storage.giveEmptyPages(true);
        for (const name of ["a", "b", "c"]) storage.put(`d1/${name}`, name);

        expect(await walk(stored, DRIVE, "", false, 2)).toEqual({ pages: 4, files: ["a", "b", "c"], folders: [] });
    });

    it("gives the bytes of an old version when the storage keeps it", async () => {
        storage.put("d1/a.txt", "old");
        const old = await find(stored, DRIVE, "a.txt");
        storage.put("d1/a.txt", "new");

        expect(await readText(stored, DRIVE, old)).toBe("old");
    });
});

describe("the files of a disk", () => {
    it("refuses a link out of the root, and a recursive listing does not enter it", async () => {
        await putOnDisk(DRIVE, "in/a.txt", "a");
        await mkdir(join(base, "outside"));
        await writeFile(join(base, "outside", "secret.txt"), "secret");
        await symlink(join(base, "outside"), join(base, "d1", "out"));
        await symlink(join(base, "outside", "secret.txt"), join(base, "d1", "leaf.txt"));

        expect(await walk(disk, DRIVE, "out", false)).toBe("refused");
        expect(await walk(disk, DRIVE, "", true)).toMatchObject({ files: ["in/a.txt", "leaf.txt", "out"] });
        expect(await readText(disk, DRIVE, await find(disk, DRIVE, "leaf.txt"), 0, 1)).toBe("<refused>");
    });

    it("sees a write that keeps the size and sets the change time back", async () => {
        await putOnDisk(DRIVE, "a.txt", "one");
        const path = join(base, "d1", "a.txt");
        const time = new Date("2026-01-01T00:00:00Z");
        await utimes(path, time, time);
        const old = await find(disk, DRIVE, "a.txt");
        await writeFile(path, "two");
        await utimes(path, time, time);

        expect(await readText(disk, DRIVE, old)).toBe("<changed>");
    });

    it("says that the file changed when a script writes it during the read", async () => {
        await putOnDisk(DRIVE, "a.txt", "old text");
        const file = await find(disk, DRIVE, "a.txt");
        const handle = await open(join(base, "d1", "a.txt"));
        try {
            const read = handle.read.bind(handle);
            const written = await rangeOf(
                Object.assign(handle, {
                    read: async (buffer: Buffer, offset: number, length: number, position: number) => {
                        const answer = await read(buffer, offset, length, position);
                        await writeFile(join(base, "d1", "a.txt"), "new text");
                        return answer;
                    },
                }),
                { file, start: 0, length: 8 },
            );
            expect(written).toEqual({ kind: "changed" });
        } finally {
            await handle.close();
        }
    });

    it.each([0, -1, 1.5, MAX_LIST_PAGE + 1])("fails a page of %d entries", async (pageSize) => {
        await putOnDisk(DRIVE, "a.txt", "a");
        const failed = await disk.list(SESSION, { root: DRIVE, path: "", recursive: false, cursor: null, pageSize });
        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "diskFiles.list" });
    });

    it("refuses the whole listing of a drive whose folder is not there, and gives no entry for an absent tree of an analysis", async () => {
        expect(await walk(disk, { kind: "index_root", indexRootId: "unmounted" }, "", true)).toBe("refused");
        expect(await walk(disk, { kind: "sibling", analysisId: "absent" }, "", true)).toEqual({ pages: 1, files: [], folders: [] });
    });

    it.each([
        ["a folder", ["a"]],
        ["a folder in a folder", ["a/2"]],
        ["the root", [""]],
    ])("refuses the next page of a drive when %s goes during the listing", async (_what, [gone = ""]) => {
        for (const path of ["a/1", "a/2/x", "a/2/y", "b"]) await putOnDisk(DRIVE, path, "1");

        const listed = await walk(disk, DRIVE, "", true, 2, (page) =>
            page === 1 ? rm(join(base, nameOf(DRIVE), gone), { recursive: true }) : Promise.resolve(),
        );

        expect(listed).toBe("refused");
    });

    it("refuses the next page of a drive when its root shows no file any more, or when a file is in the place of the folder", async () => {
        const root = join(base, nameOf(DRIVE));
        for (const path of ["a", "b", "c"]) await putOnDisk(DRIVE, path, "1");
        const unmounted = await walk(disk, DRIVE, "", true, 1, async (page) => {
            if (page !== 1) return;
            await rm(root, { recursive: true });
            await mkdir(root);
        });
        expect(unmounted).toBe("refused");

        for (const path of ["d/1", "d/2", "e"]) await putOnDisk(DRIVE, path, "1");
        const replaced = await walk(disk, DRIVE, "", true, 1, async (page) => {
            if (page !== 1) return;
            await rm(join(root, "d"), { recursive: true });
            await writeFile(join(root, "d"), "1");
        });
        expect(replaced).toBe("refused");
    });

    it("fails ranges outside the bounds of the port, and reads none of them", async () => {
        await putOnDisk(DRIVE, "a.txt", "0123456789");
        const file = await find(disk, DRIVE, "a.txt");
        const large = { ...file, size: 2 * MAX_READ_BYTES };
        const outside = [
            [{ file, start: 0, length: 0 }],
            [{ file, start: -1, length: 1 }],
            [{ file, start: 8, length: 3 }],
            [{ file, start: 0, length: 0.5 }],
            [{ file: large, start: 0, length: MAX_READ_BYTES + 1 }],
            [0, 1].map((half) => ({ file: large, start: half, length: MAX_READ_BYTES / 2 + 1 })),
            Array.from({ length: MAX_RANGES + 1 }, () => ({ file, start: 0, length: 1 })),
        ];
        for (const ranges of outside) {
            expect((await disk.read(SESSION, DRIVE, ranges))._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "diskFiles.read" });
        }
    });

    it("gives a failure with a type when the root does not resolve", async () => {
        const broken = createDiskFiles({ ...NO_KEYS, directoryOf: () => Promise.reject(new Error("no root")) });

        const failed = await broken.list(SESSION, { root: OWN, path: "", recursive: false, cursor: null, pageSize: 1 });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "diskFiles.directoryOf" });
    });
});

describe("the keys of a disk", () => {
    const known: Record<string, string> = { "raw/b.csv": "k-b" };
    const over = (keys: Partial<DiskFileKeys> = {}): HostFiles =>
        createDiskFiles({
            directoryOf: (_session, root) => Promise.resolve(join(base, nameOf(root))),
            findKeys: (_session, _root, paths) => okAsync(paths.map((path) => known[path] ?? null)),
            makeKeys: (_session, _root, paths) => okAsync(paths.map((path) => known[path] ?? `new:${path}`)),
            ...keys,
        });
    const query = { root: DRIVE, path: "raw", recursive: false, cursor: null, pageSize: 10 };
    const DOWN: FsError = { type: "read_failed", op: "test.keys", cause: new Error("down") };

    beforeEach(async () => {
        for (const name of ["a.csv", "b.csv"]) await putOnDisk(DRIVE, `raw/${name}`, "x");
    });

    it("names in a listing the key of each file that has one", async () => {
        const page = (await over().list(SESSION, query))._unsafeUnwrap();
        const files = page.kind === "ok" ? page.files : [];
        expect(files.map(({ path, fileKey }) => [path, fileKey])).toEqual([
            ["raw/a.csv", null],
            ["raw/b.csv", "k-b"],
        ]);
    });

    it("makes a key only when it is asked to", async () => {
        const keysOf = async (make: boolean) => (await over().fileKeysOf(SESSION, DRIVE, ["raw/a.csv", "raw/b.csv"], { make }))._unsafeUnwrap();
        expect(await keysOf(false)).toEqual({ kind: "ok", files: [{ status: "none" }, { status: "key", fileKey: "k-b" }] });
        expect(await keysOf(true)).toEqual({
            kind: "ok",
            files: [
                { status: "key", fileKey: "new:raw/a.csv" },
                { status: "key", fileKey: "k-b" },
            ],
        });
    });

    it("makes no key for a path that leaves the root or that holds no file, and the other paths keep theirs", async () => {
        const asked: string[] = [];
        const files = over({
            makeKeys: (_session, _root, paths) => {
                asked.push(...paths);
                return okAsync(paths.map(() => "k"));
            },
        });
        await writeFile(join(base, "outside.csv"), "x");
        await symlink(join(base, "outside.csv"), join(base, nameOf(DRIVE), "link.csv"));
        const paths = ["link.csv", "../outside.csv", "raw/a.csv", "none.csv"];
        expect((await files.fileKeysOf(SESSION, DRIVE, paths, { make: true }))._unsafeUnwrap()).toEqual({
            kind: "ok",
            files: [{ status: "none" }, { status: "none" }, { status: "key", fileKey: "k" }, { status: "none" }],
        });
        expect(asked).toEqual(["raw/a.csv"]);
    });

    it("fails when the embedder cannot answer, for a wrong count of keys, and for more than 100 paths", async () => {
        const down = over({ findKeys: () => errAsync(DOWN), makeKeys: () => errAsync(DOWN) });
        expect((await down.list(SESSION, query))._unsafeUnwrapErr()).toEqual(DOWN);
        for (const make of [true, false]) expect((await down.fileKeysOf(SESSION, DRIVE, ["raw/a.csv"], { make }))._unsafeUnwrapErr()).toEqual(DOWN);
        const short = over({ findKeys: () => okAsync(["k"]), makeKeys: () => okAsync([]) });
        expect((await short.list(SESSION, query))._unsafeUnwrapErr()).toMatchObject({ op: "diskFiles.findKeys" });
        expect((await short.fileKeysOf(SESSION, DRIVE, ["raw/a.csv"], { make: true }))._unsafeUnwrapErr()).toMatchObject({ op: "diskFiles.makeKeys" });
        const many = Array.from({ length: 101 }, () => "raw/a.csv");
        expect((await over().fileKeysOf(SESSION, DRIVE, many, { make: false }))._unsafeUnwrapErr()).toMatchObject({ op: "diskFiles.fileKeysOf" });
    });
});

describe("a host that merges the disk and the storage", () => {
    let merged: HostFiles;

    beforeEach(async () => {
        merged = createMergedFiles(disk, stored);
        // Step `a` runs, and its old copy is in the storage. Step `b` is stored, and its folder is gone.
        await putOnDisk(OWN, "runs/r1/a/out.csv", "working copy");
        await putOnDisk(OWN, "runs/r1/a/plot.png", "p");
        await putInStorage(OWN, "runs/r1/a/out.csv", "old copy");
        await putInStorage(OWN, "runs/r1/b/out.csv", "stored");
        await putInStorage(OWN, "runs/r0/c/out.csv", "stored");
    });

    it.each([1, 2, 1000])("lists each step folder from its one place, with pages of %d", async (pageSize) => {
        expect(await walk(merged, OWN, "runs/r1", true, pageSize)).toMatchObject({ files: ["runs/r1/a/out.csv", "runs/r1/a/plot.png", "runs/r1/b/out.csv"] });
        expect(await walk(merged, OWN, "runs/r1", false, pageSize)).toMatchObject({ files: [], folders: ["runs/r1/a", "runs/r1/b"] });
        expect(await walk(merged, OWN, "runs", false, pageSize)).toMatchObject({ files: [], folders: ["runs/r0", "runs/r1"] });
    });

    it("gives no entry a second time when a step folder goes to the storage between two pages", async () => {
        const listed = await walk(merged, OWN, "runs/r1", true, 2, async (page) => {
            if (page !== 1) return;
            await putInStorage(OWN, "runs/r1/a/plot.png", "p");
            await rm(join(base, "own", "runs", "r1", "a"), { recursive: true });
        });

        expect(listed).toMatchObject({ files: ["runs/r1/a/out.csv", "runs/r1/a/plot.png", "runs/r1/b/out.csv"] });
    });

    const FILES_OF_A = ["fig/1.png", "fig/2.png", "out.csv", "plot.png", "z.csv"].map((name) => `runs/r1/a/${name}`);

    it.each([
        ["the run", "runs/r1", 1],
        ["the run", "runs/r1", 2],
        ["the run", "runs/r1", 3],
        ["the step folder", "runs/r1/a", 1],
        ["the step folder", "runs/r1/a", 2],
        ["the step folder", "runs/r1/a", 4],
    ])("gives the rest of a step folder that goes to the storage after the first page of %s (%s, pages of %d)", async (_name, path, pageSize) => {
        for (const file of FILES_OF_A) await putOnDisk(OWN, file, "p");
        const listed = await walk(merged, OWN, path, true, pageSize, async (page) => {
            if (page !== 1) return;
            for (const file of FILES_OF_A) await putInStorage(OWN, file, "p");
            await rm(join(base, "own", "runs", "r1", "a"), { recursive: true });
        });

        expect(listed).toMatchObject({ files: path === "runs/r1" ? [...FILES_OF_A, "runs/r1/b/out.csv"] : FILES_OF_A });
    });

    it.each([1, 2])("gives the rest of the direct entries of a step folder that moves, with pages of %d", async (pageSize) => {
        for (const file of FILES_OF_A) await putOnDisk(OWN, file, "p");
        const listed = await walk(merged, OWN, "runs/r1/a", false, pageSize, async (page) => {
            if (page !== 1) return;
            for (const file of FILES_OF_A) await putInStorage(OWN, file, "p");
            await rm(join(base, "own", "runs", "r1", "a"), { recursive: true });
        });

        expect(listed).toMatchObject({ files: FILES_OF_A.slice(2), folders: ["runs/r1/a/fig"] });
    });

    it("looks for no folder on the disk again when a listing gives only folders", async () => {
        const asked: string[] = [];
        const counting: HostFiles = {
            ...disk,
            list: (session, query) => {
                asked.push(query.path);
                return disk.list(session, query);
            },
        };
        await walk(createMergedFiles(counting, stored), OWN, "runs/r1", false);
        expect(asked).toEqual(["runs/r1"]);
    });

    it("asks no storage for a step folder that stays on the disk", async () => {
        await walk(merged, OWN, "runs/r1/a", true, 1);
        expect(storage.counts.list).toBe(0);
    });

    it("lists and reads a file of the run folder itself from the disk", async () => {
        await putOnDisk(OWN, "runs/r1/synthesis.json", "{}");

        expect(await walk(merged, OWN, "runs/r1", false)).toMatchObject({ files: ["runs/r1/synthesis.json"], folders: ["runs/r1/a", "runs/r1/b"] });
        expect(await readText(merged, OWN, await find(merged, OWN, "runs/r1/synthesis.json"))).toBe("{}");
    });

    it.each([1, 2, 1000])("gives a synthesis and an import that only the storage holds, one time, with pages of %d", async (pageSize) => {
        for (const path of ["runs/r1/synthesis.json", "imports/old.csv"]) await putInStorage(OWN, path, "stored");
        await putOnDisk(OWN, "imports/new.csv", "working copy");
        await putInStorage(OWN, "imports/new.csv", "old copy");

        expect(await walk(merged, OWN, "runs/r1", false, pageSize)).toMatchObject({
            files: ["runs/r1/synthesis.json"],
            folders: ["runs/r1/a", "runs/r1/b"],
        });
        expect(await walk(merged, OWN, "imports", true, pageSize)).toMatchObject({ files: ["imports/new.csv", "imports/old.csv"] });
        expect(await readText(merged, OWN, await find(merged, OWN, "runs/r1/synthesis.json"))).toBe("stored");
        expect(await readText(merged, OWN, await find(merged, OWN, "imports/new.csv"))).toBe("working copy");
    });

    it("says that a file of the run folder changed after it went to the storage", async () => {
        const path = "runs/r1/synthesis.json";
        await putOnDisk(OWN, path, "{}");
        const working = await find(merged, OWN, path);
        await putInStorage(OWN, path, "{}");
        await rm(join(base, "own", path));

        expect(await readText(merged, OWN, working)).toBe("<changed>");
        expect(await readText(merged, OWN, await find(merged, OWN, path))).toBe("{}");
    });

    it("reads the working copy, and says that the file changed after its folder went to the storage", async () => {
        const working = await find(merged, OWN, "runs/r1/a/out.csv");
        expect(await readText(merged, OWN, working)).toBe("working copy");

        await putInStorage(OWN, "runs/r1/a/out.csv", "working copy");
        await rm(join(base, "own", "runs", "r1", "a"), { recursive: true });

        expect(await readText(merged, OWN, working)).toBe("<changed>");
        expect(await readText(merged, OWN, await find(merged, OWN, "runs/r1/a/out.csv"))).toBe("working copy");
    });
});
