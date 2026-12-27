import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from "bun:test";
import { renameSync, statSync } from "node:fs";
import { copyFile, link, mkdir, mkdtemp, realpath, rename, rm, stat, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { db } from "../../../db/primary.ts";
import { addFileKey, createProject, deleteStagedFiles, insertAnchor, writeStagedFiles } from "../../../db/primary_mutation.ts";
import * as primaryQuery from "../../../db/primary_query.ts";
import { listFileKeys, listLiveItemPaths } from "../../../db/primary_query.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { attachTestSource, freshDb, insertTestAnalysis, itemsOf } from "../../../test_support/db.ts";
import type { FileKeyOwner } from "../../../types/file_key.ts";
import { findFileKeys, keyOfOpenFile, makeFileKeys, makeKeyOfOpenFile, settleKeysOfSource } from "../file_keys.ts";

let home: string;
/** The folder of the person. */
let mine: string;
/** The staged entries of the source, which an agent reads. */
let staged: string;
/** The entry of the folder of the person in the source. */
let entry: string;
let sourceId: string;
let owner: FileKeyOwner;

beforeEach(async () => {
    freshDb();
    home = await realpath(await mkdtemp(join(tmpdir(), "file-keys-")));
    mine = join(home, "mine");
    staged = join(home, "staged");
    await mkdir(mine);
    await mkdir(staged);
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    const projectId = createProject({ name: asStr256("P1"), description: null, tags: [] })._unsafeUnwrap().id;
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId }));
    attachTestSource("a1", mine, true);
    sourceId = present(listLiveItemPaths(projectId, [mine])._unsafeUnwrap().get(mine), "the item").sourceId;
    entry = present(itemsOf(projectId)[0], "the item").entry;
    owner = { kind: "index_root", id: sourceId };
});

afterEach(async () => {
    mock.restore();
    await rm(home, { recursive: true, force: true });
});

async function write(path: string, text: string): Promise<void> {
    await mkdir(dirname(join(mine, path)), { recursive: true });
    await writeFile(join(mine, path), text);
}

/** The path of a file of the person in the source. */
const inSource = (path: string): string => `${entry}/${path}`;

let recorded: string[] = [];

/** What a pass does: the staged entries and their records are the files of the person again. Then the keys settle. */
async function pass(paths: readonly string[], how: "link" | "copy" = "link", beforeSettle: () => Promise<void> = () => Promise.resolve()): Promise<void> {
    const since = Date.now();
    await rm(staged, { recursive: true });
    await mkdir(staged);
    deleteStagedFiles(sourceId, recorded)._unsafeUnwrap();
    recorded = paths.map(inSource);
    const files = await Promise.all(
        paths.map(async (path) => {
            const target = join(staged, entry, path);
            await mkdir(dirname(target), { recursive: true });
            await (how === "link" ? link : copyFile)(join(mine, path), target);
            const facts = await stat(join(mine, path), { bigint: true });
            const sha256 = new Bun.CryptoHasher("sha256").update(await Bun.file(target).bytes()).digest("hex");
            return { path: inSource(path), versionTag: `${facts.size}:${facts.mtimeNs}:${facts.ctimeNs}`, sizeBytes: Number(facts.size), sha256 };
        }),
    );
    writeStagedFiles(sourceId, files)._unsafeUnwrap();
    await beforeSettle();
    (await settleKeysOfSource(sourceId, staged, since))._unsafeUnwrap();
}

const place = (path: string) => ({ path: inSource(path), root: mine, below: path, alone: false });
const draw = async (path: string): Promise<string> => present((await makeKeyOfOpenFile(owner, place(path), staged))._unsafeUnwrap(), "the key");
const opened = async (path: string): Promise<string | null> => (await keyOfOpenFile(owner, place(path), staged))._unsafeUnwrap();
const read = async (path: string): Promise<string | null> => (await findFileKeys(owner, staged, [inSource(path)]))._unsafeUnwrap()[0] ?? null;

/** The key that the person and the agent see, after the look too. */
async function everywhere(path: string, paths: readonly string[], how: "link" | "copy" = "link"): Promise<(string | null)[]> {
    const before = await opened(path);
    await pass(paths, how);
    return [before, await opened(path), await read(path)];
}

/** Runs `change` after the first look of the next call, before the call reads the rows. */
function afterTheLook(change: () => void): void {
    const real = primaryQuery.listFileKeys;
    spyOn(primaryQuery, "listFileKeys").mockImplementationOnce((asked) => {
        const before = real(asked);
        change();
        return before;
    });
}

const identityAt = (path: string): string => {
    const { ino, birthtimeNs } = statSync(join(mine, path), { bigint: true });
    return `${ino.toString(36)}-${birthtimeNs.toString(36)}`;
};

describe("a file with a region", () => {
    test("the person and the agent get one key, and a second draw makes no other one", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        expect(await opened("a.tiff")).toBeNull();
        const key = await draw("a.tiff");
        expect([await draw("a.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, key]);
    });

    test("a rename keeps the key, before and after the next look", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"])).toEqual([key, key, key]);
    });

    test("a folder that moves takes the keys along", async () => {
        await write("x/a.tiff", "one");
        await write("x/b.tiff", "two");
        await pass(["x/a.tiff", "x/b.tiff"]);
        const [a, b] = [await draw("x/a.tiff"), await draw("x/b.tiff")];
        await rename(join(mine, "x"), join(mine, "y"));
        expect([await opened("y/a.tiff"), await opened("y/b.tiff")]).toEqual([a, b]);
        await pass(["y/a.tiff", "y/b.tiff"]);
        expect([await read("y/a.tiff"), await read("y/b.tiff")]).toEqual([a, b]);
    });

    test("two files that change places keep their keys", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass(["a.tiff", "b.tiff"]);
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        await rename(join(mine, "a.tiff"), join(mine, "t"));
        await rename(join(mine, "b.tiff"), join(mine, "a.tiff"));
        await rename(join(mine, "t"), join(mine, "b.tiff"));
        expect([await opened("a.tiff"), await opened("b.tiff")]).toEqual([b, a]);
        await pass(["a.tiff", "b.tiff"]);
        expect([await opened("a.tiff"), await read("a.tiff"), await opened("b.tiff"), await read("b.tiff")]).toEqual([b, b, a, a]);
    });

    test("a new file at the old path of a renamed one has no key of the older one", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "old.tiff"));
        await write("a.tiff", "new");
        expect([await opened("a.tiff"), await opened("old.tiff")]).toEqual([null, key]);
        await pass(["a.tiff", "old.tiff"]);
        expect([await opened("a.tiff"), await opened("old.tiff"), await read("old.tiff")]).toEqual([null, key, key]);
        expect(await read("a.tiff")).not.toBe(key);
    });

    test("a new file at the path of a file that moved to another folder has no key, before the next look too", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.tiff"), join(mine, "sub/a.tiff"));
        await write("a.tiff", "new");
        expect([await opened("a.tiff"), await opened("sub/a.tiff")]).toEqual([null, key]);
        expect(await draw("a.tiff")).not.toBe(key);
    });

    test("a new file after a delete that a look saw has no key of the older one", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await rm(join(mine, "a.tiff"));
        await pass([]);
        await write("a.tiff", "new");
        expect(await opened("a.tiff")).toBeNull();
        await pass(["a.tiff"]);
        expect([await opened("a.tiff"), (await read("a.tiff")) === key]).toEqual([null, false]);
    });

    test("a file that a person moves over another one brings its key, and the key of the other one goes", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass(["a.tiff", "b.tiff"]);
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"])).toEqual([a, a, a]);
        await rename(join(mine, "b.tiff"), join(mine, "c.tiff"));
        await write("b.tiff", "new");
        await pass(["b.tiff", "c.tiff"]);
        expect([await opened("b.tiff"), await opened("c.tiff")]).toEqual([null, a]);
        expect(b).not.toBe(a);
    });

    test("an edit in place, and a save that replaces the file, keep the key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await write("a.tiff", "one and more");
        expect(await everywhere("a.tiff", ["a.tiff"])).toEqual([key, key, key]);
        await write("tmp", "a save of an editor");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        expect(await everywhere("a.tiff", ["a.tiff"])).toEqual([key, key, key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"])).toEqual([key, key, key]);
    });

    test("a copy has no key of its original, also when the original changes after it", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await copyFile(join(mine, "a.tiff"), join(mine, "copy.tiff"));
        await write("a.tiff", "one and more");
        expect([await opened("a.tiff"), await opened("copy.tiff")]).toEqual([key, null]);
        await pass(["a.tiff", "copy.tiff"]);
        expect([await opened("a.tiff"), await opened("copy.tiff")]).toEqual([key, null]);
        expect(await read("copy.tiff")).not.toBe(key);
    });

    test("a backup with the time of its original does not take the key when an editor saves the original", async () => {
        const time = new Date("2026-01-02T03:04:05.000Z");
        await write("a.tiff", "one");
        await utimes(join(mine, "a.tiff"), time, time);
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await copyFile(join(mine, "a.tiff"), join(mine, "backup.tiff"));
        await utimes(join(mine, "backup.tiff"), time, time);
        await write("tmp", "a save of an editor");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        await pass(["a.tiff", "backup.tiff"]);
        expect([await opened("a.tiff"), await read("a.tiff"), await opened("backup.tiff")]).toEqual([key, key, null]);
    });

    test("a file that a look missed gets its key back", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(home, "away"));
        await pass([]);
        expect(await opened("a.tiff")).toBeNull();
        await rename(join(home, "away"), join(mine, "back.tiff"));
        expect(await everywhere("back.tiff", ["back.tiff"])).toEqual([key, key, key]);
    });
});

describe("a source whose files are copies", () => {
    test("a rename keeps the key for the person and the agent", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"], "copy")).toEqual([key, key, key]);
    });

    test("another file with the same bytes and the same time does not get the key", async () => {
        const time = new Date("2026-01-02T03:04:05.000Z");
        await write("a.tiff", "one");
        await utimes(join(mine, "a.tiff"), time, time);
        await pass(["a.tiff"], "copy");
        await draw("a.tiff");
        await copyFile(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await utimes(join(mine, "b.tiff"), time, time);
        await rm(join(mine, "a.tiff"));
        await pass(["b.tiff"], "copy");
        expect([await opened("b.tiff"), await read("b.tiff")]).toEqual([null, null]);
    });

    test("an original that is not there changes nothing, and a rename after it comes back keeps the key", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two!");
        await pass(["a.tiff", "b.tiff"], "copy");
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        const rows = listFileKeys(owner)._unsafeUnwrap();
        await rename(mine, join(home, "unmounted"));
        (await settleKeysOfSource(sourceId, staged, 0))._unsafeUnwrap();
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual(rows);
        expect([await read("a.tiff"), await read("b.tiff")]).toEqual([a, b]);

        await rename(join(home, "unmounted"), mine);
        await rename(join(mine, "a.tiff"), join(mine, "c.tiff"));
        expect(await everywhere("c.tiff", ["b.tiff", "c.tiff"], "copy")).toEqual([a, a, a]);
    });

    test("a new file that comes to the path between the copy and the look does not get the key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new one");
        (await settleKeysOfSource(sourceId, staged, 0))._unsafeUnwrap();
        await pass(["a.tiff", "b.tiff"], "copy");
        expect([await opened("b.tiff"), await read("b.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, null, null]);
    });

    test("a renamed file that a person edits during the pass keeps the key, and the new file at its old path never keeps it", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new one");
        await pass(["a.tiff", "b.tiff"], "copy", () => write("b.tiff", "an edit"));
        expect(await opened("b.tiff")).toBe(key);
        await pass(["a.tiff", "b.tiff"], "copy");
        expect([await opened("b.tiff"), await read("b.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, null, null]);
    });

    test("a save that replaces the file keeps the key, and a rename after it too", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await draw("a.tiff");
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        expect(await everywhere("a.tiff", ["a.tiff"], "copy")).toEqual([key, key, key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"], "copy")).toEqual([key, key, key]);
    });

    test("a new file at the path of a renamed one has no key, before the next look too", async () => {
        for (const folder of ["", "sub/"]) {
            const [path, old] = [`${folder}a.tiff`, `${folder}old.tiff`];
            await write(path, "one");
            await pass([path], "copy");
            const key = await draw(path);
            await rename(join(mine, path), join(mine, old));
            await write(path, "new");
            expect([folder, await opened(path), await opened(old)]).toEqual([folder, null, key]);
            const drawn = await draw(path);
            expect([folder, drawn === key, await opened(path), await opened(old)]).toEqual([folder, false, drawn, key]);
        }
    });

    test("a chain of renames and an exchange keep each key at its file", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two!");
        await pass(["a.tiff", "b.tiff"], "copy");
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];

        await rename(join(mine, "b.tiff"), join(mine, "c.tiff"));
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await pass(["b.tiff", "c.tiff"], "copy");
        expect([await read("b.tiff"), await read("c.tiff")]).toEqual([a, b]);

        await rename(join(mine, "b.tiff"), join(mine, "t"));
        await rename(join(mine, "c.tiff"), join(mine, "b.tiff"));
        await rename(join(mine, "t"), join(mine, "c.tiff"));
        await pass(["b.tiff", "c.tiff"], "copy");
        expect([await read("b.tiff"), await read("c.tiff")]).toEqual([b, a]);
    });

    test("an edit keeps the key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await draw("a.tiff");
        await write("a.tiff", "one and more");
        expect(await everywhere("a.tiff", ["a.tiff"], "copy")).toEqual([key, key, key]);
    });

    test("a copy with no region has no key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        expect(await read("a.tiff")).toBeNull();
    });
});

test("a linked file with no region has a key for the harness, which a rename keeps", async () => {
    await write("a.tiff", "one");
    await pass(["a.tiff"]);
    const key = await read("a.tiff");
    expect(key).not.toBeNull();
    await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
    await pass(["b.tiff"]);
    expect(await read("b.tiff")).toBe(key);
    expect(await draw("b.tiff")).toBe(present(key));
});

test("a file of an analysis has its key from its place in the workspace, and a missing file gets none", async () => {
    const run: FileKeyOwner = { kind: "analysis", id: "a1" };
    await write("runs/r1/plot.png", "one");
    const plot = { path: "runs/r1/plot.png", root: mine, below: "runs/r1/plot.png", alone: false };
    const key = (await makeKeyOfOpenFile(run, plot, null))._unsafeUnwrap();
    expect(key).not.toBeNull();
    expect((await findFileKeys(run, mine, ["runs/r1/plot.png", "gone.png"]))._unsafeUnwrap()).toEqual([key, null]);
    expect((await makeKeyOfOpenFile(run, { path: "gone.png", root: mine, below: "gone.png", alone: false }, null))._unsafeUnwrap()).toBeNull();
});

describe("a file of an analysis, which has no pass", () => {
    const root = (): string => join(mine, "runs");
    const at = (path: string) => ({ path, root: root(), below: path, alone: false });
    const analysis: FileKeyOwner = { kind: "analysis", id: "a1" };
    const person = async (path: string): Promise<string | null> => (await keyOfOpenFile(analysis, at(path), null))._unsafeUnwrap();
    const agent = async (path: string): Promise<string | null> => (await findFileKeys(analysis, root(), [path]))._unsafeUnwrap()[0] ?? null;

    test("a new file at the path of a renamed one does not get its key, and a save keeps it", async () => {
        await write("runs/r1/a.png", "one");
        const key = (await makeKeyOfOpenFile(analysis, at("r1/a.png"), null))._unsafeUnwrap();
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(root(), "r1/a.png"));
        expect([await person("r1/a.png"), await agent("r1/a.png")]).toEqual([key, key]);

        await write("runs/r1/b.png", "two");
        const other = (await makeKeyOfOpenFile(analysis, at("r1/b.png"), null))._unsafeUnwrap();
        await rename(join(root(), "r1/b.png"), join(root(), "r1/c.png"));
        await write("runs/r1/b.png", "three");
        expect([await person("r1/c.png"), await agent("r1/c.png"), await person("r1/b.png")]).toEqual([other, other, null]);
        expect(await agent("r1/b.png")).not.toBe(other);
        expect((await makeFileKeys(analysis, root(), ["r1/b.png"]))._unsafeUnwrap()).not.toEqual([other]);
    });
});

describe("the keys of one call", () => {
    const analysis: FileKeyOwner = { kind: "analysis", id: "a1" };

    test("a new file at the path of a file that moved to another folder does not get its key", async () => {
        await write("a.csv", "one");
        const [key] = (await makeFileKeys(analysis, mine, ["a.csv"]))._unsafeUnwrap();
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.csv"), join(mine, "sub", "b.csv"));
        await write("a.csv", "new");
        for (const paths of [
            ["a.csv", "sub/b.csv"],
            ["sub/b.csv", "a.csv"],
        ]) {
            const moved = paths.indexOf("sub/b.csv");
            for (const read of [findFileKeys, makeFileKeys]) {
                const keys = (await read(analysis, mine, paths))._unsafeUnwrap();
                expect(keys[moved]).toBe(present(key ?? null, "the key of the moved file"));
                expect(new Set(keys).size).toBe(2);
            }
        }
    });

    test("the row of the file that moved stays live at its new path, and a save there keeps the key", async () => {
        await write("a.csv", "one");
        const [key] = (await makeFileKeys(analysis, mine, ["a.csv"]))._unsafeUnwrap();
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.csv"), join(mine, "sub", "b.csv"));
        await write("a.csv", "new");
        (await makeFileKeys(analysis, mine, ["a.csv", "sub/b.csv"]))._unsafeUnwrap();
        expect(
            new Map(
                listFileKeys(analysis)
                    ._unsafeUnwrap()
                    .map((row) => [row.path, row.goneAt]),
            ),
        ).toEqual(
            new Map([
                ["a.csv", null],
                ["sub/b.csv", null],
            ]),
        );
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "sub", "b.csv"));
        expect((await makeFileKeys(analysis, mine, ["sub/b.csv"]))._unsafeUnwrap()).toEqual([key ?? null]);
    });

    test("a file that a save took the key of gets another key when it comes back", async () => {
        await write("a.csv", "one");
        await link(join(mine, "a.csv"), join(home, "backup.csv"));
        const [key] = (await makeFileKeys(analysis, mine, ["a.csv"]))._unsafeUnwrap();
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.csv"));
        const identity = identityAt("a.csv");
        db()._unsafeUnwrap().query("UPDATE file_keys SET identity = ? WHERE path = 'a.csv'").run(identity);
        await rename(join(home, "backup.csv"), join(mine, "b.csv"));
        const [found] = (await findFileKeys(analysis, mine, ["b.csv"]))._unsafeUnwrap();
        const [made] = (await makeFileKeys(analysis, mine, ["b.csv"]))._unsafeUnwrap();
        expect(found).toBeNull();
        expect(made).not.toBe(key);
    });

    test.each(["tmp", "other.csv"])(
        "a call whose look is older than the disk takes the row of the newer call, which stays live: %s over a.csv",
        async (from) => {
            await write("a.csv", "one");
            await write(from, "two");
            let newer = "";
            afterTheLook(() => {
                renameSync(join(mine, from), join(mine, "a.csv"));
                const identity = identityAt("a.csv");
                newer = addFileKey(analysis, { key: identity, path: "a.csv", identity, over: null })._unsafeUnwrap().key;
            });
            const [key] = (await makeFileKeys(analysis, mine, ["a.csv", "other.csv"]))._unsafeUnwrap();
            expect(key).toBe(newer);
            expect(
                listFileKeys(analysis)
                    ._unsafeUnwrap()
                    .filter((row) => row.path === "a.csv")
                    .map((row) => [row.key, row.goneAt]),
            ).toEqual([[newer, null]]);
        },
    );
});

describe("a link that leads out of the root", () => {
    test("gives no key to the file behind it", async () => {
        await writeFile(join(home, "secret.tiff"), "secret");
        // With a second name it looks like a staged entry, which has a key with no row.
        await link(join(home, "secret.tiff"), join(home, "second.tiff"));
        await symlink(home, join(mine, "out"));
        await mkdir(join(staged, entry));
        await symlink(home, join(staged, entry, "out"));
        await symlink(join(home, "secret.tiff"), join(mine, "file.tiff"));
        for (const path of ["out/secret.tiff", "file.tiff", "../secret.tiff"]) {
            expect([path, (await makeKeyOfOpenFile(owner, place(path), staged))._unsafeUnwrap()]).toEqual([path, null]);
            expect([path, await read(path), (await makeFileKeys(owner, staged, [inSource(path)]))._unsafeUnwrap()]).toEqual([path, null, [null]]);
        }
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });
});

describe("a region that an agent draws", () => {
    const drawn = async (path: string): Promise<string | null> => (await makeFileKeys(owner, staged, [inSource(path)]))._unsafeUnwrap()[0] ?? null;

    test("the person gets the key of the agent, and the agent the key of the person", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass(["a.tiff", "b.tiff"]);
        const a = await drawn("a.tiff");
        expect([await opened("a.tiff"), await read("a.tiff")]).toEqual([a, a]);
        const b = await draw("b.tiff");
        expect(await drawn("b.tiff")).toBe(b);
    });

    test("a linked file keeps the key after a rename", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const key = await drawn("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", ["b.tiff"])).toEqual([key, key, key]);
    });

    test("a copy keeps the key after a rename and a pass, and its row holds the identity of the original", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const key = await drawn("a.tiff");
        expect(
            listFileKeys(owner)
                ._unsafeUnwrap()
                .map((row) => row.identity),
        ).toEqual([key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await pass(["b.tiff"], "copy");
        expect([await opened("b.tiff"), await read("b.tiff")]).toEqual([key, key]);
    });

    test("two drawings at one time get one key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"], "copy");
        const keys = await Promise.all(Array.from({ length: 40 }, () => drawn("a.tiff")));
        expect(new Set(keys).size).toBe(1);
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(1);
    });

    test("a person who draws on a new file while an agent draws on the older staged one never gets the key of the older file", async () => {
        const paths = Array.from({ length: 40 }, (_, i) => `${i}.tiff`);
        for (const path of paths) await write(path, path);
        await pass(paths);
        await mkdir(join(mine, "sub"));
        for (const path of paths) {
            await rename(join(mine, path), join(mine, "sub", path));
            await write(path, "new");
        }
        const persons = await Promise.all(paths.map(async (path) => (await Promise.all([drawn(path), draw(path)]))[1]));
        expect(await Promise.all(paths.map(opened))).toEqual(persons);
        const older = await Promise.all(paths.map((path) => opened(`sub/${path}`)));
        expect(persons.filter((key, at) => key === older[at])).toEqual([]);
    });

    test("a person whose new file is at the path that an agent keys in the same moment gets another key", async () => {
        await write("a.tiff", "one");
        await pass(["a.tiff"]);
        const older = identityAt("a.tiff");
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.tiff"), join(mine, "sub", "a.tiff"));
        await write("a.tiff", "new");
        afterTheLook(() => {
            addFileKey(owner, { key: older, path: inSource("a.tiff"), identity: older, over: null })._unsafeUnwrap();
        });
        expect(await draw("a.tiff")).toBe(identityAt("a.tiff"));
        expect(await opened("sub/a.tiff")).toBe(older);
    });

    test("one call makes the key of each file in the order of the paths, and one file with two names has one key", async () => {
        const paths = ["b.tiff", "sub/c.tiff", "a.tiff"];
        for (const path of paths) await write(path, path);
        await link(join(mine, "a.tiff"), join(mine, "again.tiff"));
        await pass([...paths, "again.tiff"]);
        const known = await drawn("sub/c.tiff");
        const [b, c, a, gone, again, twice] = (
            await makeFileKeys(owner, staged, ["b.tiff", "sub/c.tiff", "a.tiff", "gone.tiff", "again.tiff", "b.tiff"].map(inSource))
        )._unsafeUnwrap();
        expect([c, gone, again, twice]).toEqual([known, null, a, b]);
        expect(new Set([a, b, c]).size).toBe(3);
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(3);
        expect(await Promise.all([opened("b.tiff"), opened("sub/c.tiff"), opened("a.tiff")])).toMatchObject([b, c, a]);
    });

    test("two calls at one time over the same files that are copies give the same keys", async () => {
        const paths = Array.from({ length: 30 }, (_, i) => `${i}.tiff`);
        for (const path of paths) await write(path, path);
        await pass(paths, "copy");
        const asked = paths.map(inSource);
        const [one, two] = await Promise.all([makeFileKeys(owner, staged, asked), makeFileKeys(owner, staged, asked.toReversed())]);
        expect(one._unsafeUnwrap()).toEqual(two._unsafeUnwrap().toReversed());
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(30);
    });

    test("a file that is not staged gets no key", async () => {
        expect(await drawn("a.tiff")).toBeNull();
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });
});
