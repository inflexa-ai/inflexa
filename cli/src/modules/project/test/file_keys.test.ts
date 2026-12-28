import { Database, SQLiteError } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import { chmodSync, statSync } from "node:fs";
import { copyFile, link, mkdir, rename, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import { db } from "../../../db/primary.ts";
import { insertAnchor } from "../../../db/primary_mutation.ts";
import * as query from "../../../db/primary_query.ts";
import { env } from "../../../lib/env.ts";
import { present } from "../../../lib/present.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis } from "../../../test_support/builders.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { keyedSource, type KeyedPassOpts, type KeyedSource, type StageHow } from "../../../test_support/keyed_source.ts";
import { writeOldFile } from "../../../test_support/old_file.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import * as staging from "../../staging/staging.ts";
import { findFileKeys, keyOfOpenFile, makeFileKeys, makeKeyOfOpenFile, settleKeysOfSource } from "../file_keys.ts";

const { getSourceState: realState, listFileKeys } = query;

let home: string;
/** The folder of the person. */
let mine: string;
let source: KeyedSource;
let owner: KeyedSource["owner"];

beforeEach(() => {
    freshDb();
    home = realTempDir("file-keys-");
    mine = join(home, "mine");
    source = keyedSource(home, mine);
    owner = source.owner;
    insertAnchor({ id: "n1", createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    insertTestAnalysis(buildAnalysis({ id: "a1", name: asStr256("A1"), slug: "a1", anchorId: "n1", projectId: source.projectId }));
});

afterEach(async () => {
    await rm(home, { recursive: true, force: true });
});

async function write(path: string, content: string): Promise<void> {
    await mkdir(dirname(join(mine, path)), { recursive: true });
    writeOldFile(join(mine, path), content);
}

const inSource = (path: string): string => source.inSource(path);

async function pass(how: StageHow = "link", opts: KeyedPassOpts = {}): Promise<void> {
    expect(await source.pass(how, opts)).toBe(true);
}

const place = (path: string) => source.place(path);
const draw = async (path: string): Promise<string> => present((await makeKeyOfOpenFile(owner, place(path), source.stagedDir))._unsafeUnwrap(), "the key");
const opened = async (path: string): Promise<string | null> => (await keyOfOpenFile(owner, place(path), source.stagedDir))._unsafeUnwrap();
const read = async (path: string): Promise<string | null> => (await findFileKeys(owner, [inSource(path)]))._unsafeUnwrap()[0] ?? null;

/** The key that the person and the agent see, after the look too. */
async function everywhere(path: string, how: StageHow = "link"): Promise<(string | null)[]> {
    const before = await opened(path);
    await pass(how);
    return [before, await opened(path), await read(path)];
}

const identityAt = (path: string): string => {
    const { ino, birthtimeNs } = statSync(join(mine, path), { bigint: true });
    return `${ino.toString(36)}-${birthtimeNs.toString(36)}`;
};

describe("a file with a region", () => {
    test("the person and the agent get one key, and a second draw makes no other one", async () => {
        await write("a.tiff", "one");
        await pass();
        expect(await opened("a.tiff")).toBeNull();
        const key = await draw("a.tiff");
        expect([await draw("a.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, key]);
    });

    test("a rename keeps the key, before and after the next look", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff")).toEqual([key, key, key]);
    });

    test("a folder that moves takes the keys along", async () => {
        await write("x/a.tiff", "one");
        await write("x/b.tiff", "two");
        await pass();
        const [a, b] = [await draw("x/a.tiff"), await draw("x/b.tiff")];
        await rename(join(mine, "x"), join(mine, "y"));
        expect([await opened("y/a.tiff"), await opened("y/b.tiff")]).toEqual([a, b]);
        await pass();
        expect([await read("y/a.tiff"), await read("y/b.tiff")]).toEqual([a, b]);
    });

    test("two files that change places keep their keys", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass();
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        await rename(join(mine, "a.tiff"), join(mine, "t"));
        await rename(join(mine, "b.tiff"), join(mine, "a.tiff"));
        await rename(join(mine, "t"), join(mine, "b.tiff"));
        expect([await opened("a.tiff"), await opened("b.tiff")]).toEqual([b, a]);
        await pass();
        expect([await opened("a.tiff"), await read("a.tiff"), await opened("b.tiff"), await read("b.tiff")]).toEqual([b, b, a, a]);
    });

    test("a new file at the old path of a renamed one has no key of the older one", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "old.tiff"));
        await write("a.tiff", "new");
        expect([await opened("a.tiff"), await opened("old.tiff")]).toEqual([null, key]);
        await pass();
        expect([await opened("a.tiff"), await opened("old.tiff"), await read("old.tiff")]).toEqual([null, key, key]);
        expect(await read("a.tiff")).not.toBe(key);
    });

    test("a new file at the path of a file that moved to another folder has no key, before the next look too", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.tiff"), join(mine, "sub/a.tiff"));
        await write("a.tiff", "new");
        expect([await opened("a.tiff"), await opened("sub/a.tiff")]).toEqual([null, key]);
        expect(await draw("a.tiff")).not.toBe(key);
    });

    test("a new file after a delete that a look saw has no key of the older one", async () => {
        // A pass takes an empty folder for a disk that is not connected.
        await write("other.tiff", "other");
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await rm(join(mine, "a.tiff"));
        await pass();
        await write("a.tiff", "new");
        expect(await opened("a.tiff")).toBeNull();
        await pass();
        expect([await opened("a.tiff"), (await read("a.tiff")) === key]).toEqual([null, false]);
    });

    test("a file that a person moves over another one brings its key, and the key of the other one goes", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass();
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff")).toEqual([a, a, a]);
        await rename(join(mine, "b.tiff"), join(mine, "c.tiff"));
        await write("b.tiff", "new");
        await pass();
        expect([await opened("b.tiff"), await opened("c.tiff")]).toEqual([null, a]);
        expect(b).not.toBe(a);
    });

    test("an edit in place, and a save that replaces the file, keep the key", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await write("a.tiff", "one and more");
        expect(await everywhere("a.tiff")).toEqual([key, key, key]);
        await write("tmp", "a save of an editor");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        expect(await everywhere("a.tiff")).toEqual([key, key, key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff")).toEqual([key, key, key]);
    });

    test("a copy has no key of its original, also when the original changes after it", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await copyFile(join(mine, "a.tiff"), join(mine, "copy.tiff"));
        await write("a.tiff", "one and more");
        expect([await opened("a.tiff"), await opened("copy.tiff")]).toEqual([key, null]);
        await pass();
        expect([await opened("a.tiff"), await opened("copy.tiff")]).toEqual([key, null]);
        expect(await read("copy.tiff")).not.toBe(key);
    });

    test("a backup with the time of its original does not take the key when an editor saves the original", async () => {
        const time = new Date("2026-01-02T03:04:05.000Z");
        await write("a.tiff", "one");
        await utimes(join(mine, "a.tiff"), time, time);
        await pass();
        const key = await draw("a.tiff");
        await copyFile(join(mine, "a.tiff"), join(mine, "backup.tiff"));
        await utimes(join(mine, "backup.tiff"), time, time);
        await write("tmp", "a save of an editor");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        await pass();
        expect([await opened("a.tiff"), await read("a.tiff"), await opened("backup.tiff")]).toEqual([key, key, null]);
    });

    test("a file that a look missed gets its key back", async () => {
        // A pass takes an empty folder for a disk that is not connected.
        await write("other.tiff", "other");
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(home, "away"));
        await pass();
        expect(await opened("a.tiff")).toBeNull();
        await rename(join(home, "away"), join(mine, "back.tiff"));
        expect(await everywhere("back.tiff")).toEqual([key, key, key]);
    });
});

// One refused `statx` stops the birth times of each file until the process ends, and the next process gets them again.
describe("a system that gives no identity for a while", () => {
    /** Runs `work` as a process that gets no identity. */
    async function without(work: () => Promise<void>): Promise<void> {
        const none = spyOn(staging, "lastingIdentityOf").mockReturnValue(null);
        try {
            await work();
            expect(none).toHaveBeenCalled();
        } finally {
            none.mockRestore();
        }
    }

    test.each(["link", "copy"] as const)("a file keeps its key when its identity goes and comes back, each staged entry a %s", async (how) => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass(how);
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        await without(async () => {
            expect([await opened("a.tiff"), await read("a.tiff"), await draw("a.tiff")]).toEqual([a, a, a]);
            await writeFile(join(mine, "a.tiff"), "one more");
            expect([await everywhere("a.tiff", how), await everywhere("b.tiff", how)]).toEqual([
                [a, a, a],
                [b, b, b],
            ]);
        });
        expect(await everywhere("a.tiff", how)).toEqual([a, a, a]);
        await rename(join(mine, "a.tiff"), join(mine, "c.tiff"));
        expect([await everywhere("c.tiff", how), await everywhere("b.tiff", how)]).toEqual([
            [a, a, a],
            [b, b, b],
        ]);
    });

    test.each(["link", "copy"] as const)("a key that a file got with no identity stays when the identity comes, each staged entry a %s", async (how) => {
        await write("a.tiff", "one");
        let key = "";
        await without(async () => {
            await pass(how);
            key = await draw("a.tiff");
            expect(await everywhere("a.tiff", how)).toEqual([key, key, key]);
        });
        expect(await everywhere("a.tiff", how)).toEqual([key, key, key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", how)).toEqual([key, key, key]);
    });

    test.each(["link", "copy"] as const)("a file that a person renames in that time gets its key back, each staged entry a %s", async (how) => {
        await write("a.tiff", "one");
        await pass(how);
        const key = await draw("a.tiff");
        await without(async () => {
            await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
            await pass(how);
        });
        expect(await everywhere("b.tiff", how)).toEqual([key, key, key]);
    });

    test.each(["link", "copy"] as const)(
        "a file that moves after that time, and before the next look, gets its key back, each staged entry a %s",
        async (how) => {
            await write("a.tiff", "one");
            await pass(how);
            const key = await draw("a.tiff");
            await without(() => pass(how));
            await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
            await write("a.tiff", "new");
            await pass(how);
            expect([await opened("b.tiff"), await read("b.tiff"), await opened("a.tiff")]).toEqual([key, key, null]);
        },
    );

    // On Linux, a new file shows none until its first change, although the files beside it show theirs.
    test.each(["link", "copy"] as const)("a new file with none, at the old path of a renamed one, never gets its key, each staged entry a %s", async (how) => {
        await write("a.tiff", "one");
        await write("x.tiff", "x");
        await pass(how);
        const [a, x] = [await draw("a.tiff"), await draw("x.tiff")];
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "x.tiff"), join(mine, "sub/x.tiff"));
        await write("a.tiff", "new");
        await write("x.tiff", "new x");
        const fresh = new Set(["a.tiff", "x.tiff"].map(identityAt));
        const real = staging.lastingIdentityOf;
        const none = spyOn(staging, "lastingIdentityOf").mockImplementation((facts) => {
            const identity = real(facts);
            return identity !== null && fresh.has(identity) ? null : identity;
        });
        onTestFinished(() => none.mockRestore());
        expect([await opened("a.tiff"), await opened("b.tiff"), await opened("sub/x.tiff")]).toEqual([null, a, x]);
        // The staged link of a file that left its folder still holds it. A copy does not.
        if (how === "link") expect(await opened("x.tiff")).toBeNull();
        await pass(how);
        expect([await opened("a.tiff"), await opened("b.tiff"), await opened("x.tiff"), await opened("sub/x.tiff")]).toEqual([null, a, null, x]);
        expect([await read("a.tiff"), await read("b.tiff"), await read("x.tiff"), await read("sub/x.tiff")]).toEqual([null, a, null, x]);
    });

    test.skipIf(process.platform === "win32")("a new file with none gets no key of the older file when the pass cannot read that one", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new");
        chmodSync(join(mine, "b.tiff"), 0o000);
        const [fresh, real] = [identityAt("a.tiff"), staging.lastingIdentityOf];
        const none = spyOn(staging, "lastingIdentityOf").mockImplementation((facts) => (real(facts) === fresh ? null : real(facts)));
        onTestFinished(() => none.mockRestore());
        await pass("copy");
        expect(await read("a.tiff")).toBeNull();
        expect((await makeFileKeys(owner, [inSource("a.tiff")]))._unsafeUnwrapErr()).toEqual({ type: "not_settled", path: inSource("a.tiff") });
        chmodSync(join(mine, "b.tiff"), 0o644);
        await pass("copy");
        expect([await read("a.tiff"), await read("b.tiff")]).toEqual([null, key]);
    });

    test("a file of an analysis keeps its key", async () => {
        const analysis = { kind: "analysis", id: "a1" } as const;
        const keyAt = async (path: string): Promise<string | null> => (await makeFileKeys({ ...analysis, directory: mine }, [path]))._unsafeUnwrap()[0] ?? null;
        await write("a.png", "one");
        await link(join(mine, "a.png"), join(home, "second-name"));
        const key = await keyAt("a.png");
        await without(async () => {
            await writeFile(join(mine, "a.png"), "one more");
            expect(await keyAt("a.png")).toBe(key);
        });
        expect(await keyAt("a.png")).toBe(key);
        await rename(join(mine, "a.png"), join(mine, "b.png"));
        expect(await keyAt("b.png")).toBe(key);
    });
});

describe("a source whose files are copies", () => {
    test("a rename keeps the key for the person and the agent", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", "copy")).toEqual([key, key, key]);
    });

    test("another file with the same bytes and the same time does not get the key", async () => {
        const time = new Date("2026-01-02T03:04:05.000Z");
        await write("a.tiff", "one");
        await utimes(join(mine, "a.tiff"), time, time);
        await pass("copy");
        await draw("a.tiff");
        await write("b.tiff", "one");
        await utimes(join(mine, "b.tiff"), time, time);
        await rm(join(mine, "a.tiff"));
        await pass("copy");
        expect([await opened("b.tiff"), await read("b.tiff")]).toEqual([null, identityAt("b.tiff")]);
        expect(listFileKeys(owner)._unsafeUnwrap()[0]?.goneAt).not.toBeNull();
    });

    test("an original that is not there changes nothing, and a rename after it comes back keeps the key", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two!");
        await pass("copy");
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];
        const rows = listFileKeys(owner)._unsafeUnwrap();
        await rename(mine, join(home, "unmounted"));
        await pass("copy");
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual(rows);
        expect([await read("a.tiff"), await read("b.tiff")]).toEqual([a, b]);

        await rename(join(home, "unmounted"), mine);
        await rename(join(mine, "a.tiff"), join(mine, "c.tiff"));
        expect(await everywhere("c.tiff", "copy")).toEqual([a, a, a]);
    });

    test("a new file that comes to the path between the copy and the look does not get the key", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new one");
        (await settleKeysOfSource(owner.id, listFileKeys(owner)._unsafeUnwrap(), { isLost: false, recordChanges: 0 }))._unsafeUnwrap();
        await pass("copy");
        expect([await opened("b.tiff"), await read("b.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, null, identityAt("a.tiff")]);
    });

    test("a renamed file that a person edits during the pass keeps the key, and the new file at its old path never keeps it", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new one");
        await pass("copy", { beforeSettle: () => write("b.tiff", "an edit") });
        expect(await opened("b.tiff")).toBe(key);
        await pass("copy");
        expect([await opened("b.tiff"), await read("b.tiff"), await opened("a.tiff"), await read("a.tiff")]).toEqual([key, key, null, identityAt("a.tiff")]);
    });

    test("a save that replaces the file keeps the key, and a rename after it too", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        expect(await everywhere("a.tiff", "copy")).toEqual([key, key, key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff", "copy")).toEqual([key, key, key]);
    });

    test("a new file at the path of a renamed one has no key, before the next look too", async () => {
        for (const folder of ["", "sub/"]) {
            const [path, old] = [`${folder}a.tiff`, `${folder}old.tiff`];
            await write(path, "one");
            await pass("copy");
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
        await pass("copy");
        const [a, b] = [await draw("a.tiff"), await draw("b.tiff")];

        await rename(join(mine, "b.tiff"), join(mine, "c.tiff"));
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await pass("copy");
        expect([await read("b.tiff"), await read("c.tiff")]).toEqual([a, b]);

        await rename(join(mine, "b.tiff"), join(mine, "t"));
        await rename(join(mine, "c.tiff"), join(mine, "b.tiff"));
        await rename(join(mine, "t"), join(mine, "c.tiff"));
        await pass("copy");
        expect([await read("b.tiff"), await read("c.tiff")]).toEqual([b, a]);
    });

    test("an edit keeps the key", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await draw("a.tiff");
        await write("a.tiff", "one and more");
        expect(await everywhere("a.tiff", "copy")).toEqual([key, key, key]);
    });

    test("a copy with no region has a key for the harness, which a rename keeps and an edit too", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await read("a.tiff");
        expect(key).toBe(identityAt("a.tiff"));
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("b.tiff", "an edit");
        await pass("copy");
        expect(await read("b.tiff")).toBe(key);
    });
});

test("a linked file with no region has a key for the harness, which a rename keeps", async () => {
    await write("a.tiff", "one");
    await pass();
    const key = await read("a.tiff");
    expect(key).not.toBeNull();
    await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
    await pass();
    expect(await read("b.tiff")).toBe(key);
    expect(await draw("b.tiff")).toBe(present(key));
});

test("a file of an analysis has its key from its place in the workspace, and a missing file gets none", async () => {
    const run = { kind: "analysis", id: "a1" } as const;
    await write("runs/r1/plot.png", "one");
    const plot = { path: "runs/r1/plot.png", root: mine, below: "runs/r1/plot.png", alone: false };
    const key = (await makeKeyOfOpenFile(run, plot, null))._unsafeUnwrap();
    expect(key).not.toBeNull();
    expect((await findFileKeys({ ...run, directory: mine }, ["runs/r1/plot.png", "gone.png"]))._unsafeUnwrap()).toEqual([key, null]);
    expect((await makeKeyOfOpenFile(run, { path: "gone.png", root: mine, below: "gone.png", alone: false }, null))._unsafeUnwrap()).toBeNull();
});

describe("a file of an analysis, which has no pass", () => {
    const root = (): string => join(mine, "runs");
    const at = (path: string) => ({ path, root: root(), below: path, alone: false });
    const analysis = { kind: "analysis", id: "a1" } as const;
    const person = async (path: string): Promise<string | null> => (await keyOfOpenFile(analysis, at(path), null))._unsafeUnwrap();
    const agent = async (path: string): Promise<string | null> => (await findFileKeys({ ...analysis, directory: root() }, [path]))._unsafeUnwrap()[0] ?? null;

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
        expect((await makeFileKeys({ ...analysis, directory: root() }, ["r1/b.png"]))._unsafeUnwrap()).not.toEqual([other]);
    });
});

describe("the keys of one call", () => {
    const analysis = { kind: "analysis", id: "a1" } as const;

    test("a new file at the path of a file that moved to another folder does not get its key", async () => {
        await write("a.csv", "one");
        const [key] = (await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap();
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.csv"), join(mine, "sub", "b.csv"));
        await write("a.csv", "new");
        for (const paths of [
            ["a.csv", "sub/b.csv"],
            ["sub/b.csv", "a.csv"],
        ]) {
            const moved = paths.indexOf("sub/b.csv");
            for (const read of [findFileKeys, makeFileKeys]) {
                const keys = (await read({ ...analysis, directory: mine }, paths))._unsafeUnwrap();
                expect(keys[moved]).toBe(present(key ?? null, "the key of the moved file"));
                expect(new Set(keys).size).toBe(2);
            }
        }
    });

    test("the row of the file that moved stays live at its new path, and a save there keeps the key", async () => {
        await write("a.csv", "one");
        const [key] = (await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap();
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.csv"), join(mine, "sub", "b.csv"));
        await write("a.csv", "new");
        (await makeFileKeys({ ...analysis, directory: mine }, ["a.csv", "sub/b.csv"]))._unsafeUnwrap();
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
        expect((await makeFileKeys({ ...analysis, directory: mine }, ["sub/b.csv"]))._unsafeUnwrap()).toEqual([key ?? null]);
    });

    test("a file that a save took the key of gets another key when it comes back", async () => {
        await write("a.csv", "one");
        await link(join(mine, "a.csv"), join(home, "backup.csv"));
        const [key] = (await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap();
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.csv"));
        expect((await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap()).toEqual([key ?? null]);
        await rename(join(home, "backup.csv"), join(mine, "b.csv"));
        const [found] = (await findFileKeys({ ...analysis, directory: mine }, ["b.csv"]))._unsafeUnwrap();
        const [made] = (await makeFileKeys({ ...analysis, directory: mine }, ["b.csv"]))._unsafeUnwrap();
        expect(found).toBeNull();
        expect(made).not.toBe(key);
    });

    test("three files that move round keep their keys and live rows", async () => {
        const names = ["a.csv", "b.csv", "c.csv"];
        for (const name of names) await write(name, name);
        const keys = (await makeFileKeys({ ...analysis, directory: mine }, names))._unsafeUnwrap();
        await rename(join(mine, "c.csv"), join(home, "between"));
        await rename(join(mine, "b.csv"), join(mine, "c.csv"));
        await rename(join(mine, "a.csv"), join(mine, "b.csv"));
        await rename(join(home, "between"), join(mine, "a.csv"));
        expect((await makeFileKeys({ ...analysis, directory: mine }, ["b.csv"]))._unsafeUnwrap()).toEqual([keys[0] ?? null]);
        const rows = listFileKeys(analysis)._unsafeUnwrap();
        expect(new Map(rows.map((row) => [row.path, row.goneAt === null ? row.key : null]))).toEqual(
            new Map([
                ["b.csv", keys[0] ?? null],
                ["c.csv", keys[1] ?? null],
                ["a.csv", keys[2] ?? null],
            ]),
        );
    });

    test("calls at one time over two names of one file give one key, also when an older row has its identity as the key", async () => {
        await write("a.csv", "one");
        await link(join(mine, "a.csv"), join(home, "backup.csv"));
        const [taken] = (await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap();
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.csv"));
        expect((await makeFileKeys({ ...analysis, directory: mine }, ["a.csv"]))._unsafeUnwrap()).toEqual([taken ?? null]);
        await rename(join(home, "backup.csv"), join(mine, "b.csv"));
        await link(join(mine, "b.csv"), join(mine, "c.csv"));
        const made = await Promise.all(["b.csv", "c.csv", "b.csv", "c.csv"].map((path) => makeFileKeys({ ...analysis, directory: mine }, [path])));
        const keys = new Set(made.map((one) => one._unsafeUnwrap()[0]));
        expect(keys.size).toBe(1);
        expect(keys.has(taken)).toBe(false);
    });
});

describe("a link that leads out of the root", () => {
    test("gives no key to the file behind it", async () => {
        await writeFile(join(home, "secret.tiff"), "secret");
        await symlink(home, join(mine, "out"));
        await symlink(join(home, "secret.tiff"), join(mine, "file.tiff"));
        await pass();
        for (const path of ["out/secret.tiff", "file.tiff", "../secret.tiff"]) {
            expect([path, (await makeKeyOfOpenFile(owner, place(path), source.stagedDir))._unsafeUnwrap()]).toEqual([path, null]);
            expect([path, await read(path), (await makeFileKeys(owner, [inSource(path)]))._unsafeUnwrap()]).toEqual([path, null, [null]]);
        }
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });
});

describe("a region that an agent draws", () => {
    const drawn = async (path: string): Promise<string | null> => (await makeFileKeys(owner, [inSource(path)]))._unsafeUnwrap()[0] ?? null;

    test("the person gets the key of the agent, and the agent the key of the person", async () => {
        await write("a.tiff", "one");
        await write("b.tiff", "two");
        await pass();
        const a = await drawn("a.tiff");
        expect([await opened("a.tiff"), await read("a.tiff")]).toEqual([a, a]);
        const b = await draw("b.tiff");
        expect(await drawn("b.tiff")).toBe(b);
    });

    test("a linked file keeps the key after a rename", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await drawn("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        expect(await everywhere("b.tiff")).toEqual([key, key, key]);
    });

    test("a copy keeps the key after a rename and a pass, and its row holds the identity of the original", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const key = await drawn("a.tiff");
        expect(
            listFileKeys(owner)
                ._unsafeUnwrap()
                .map((row) => row.identity),
        ).toEqual([key]);
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await pass("copy");
        expect([await opened("b.tiff"), await read("b.tiff")]).toEqual([key, key]);
    });

    test("two drawings at one time get one key", async () => {
        await write("a.tiff", "one");
        await pass("copy");
        const keys = await Promise.all(Array.from({ length: 40 }, () => drawn("a.tiff")));
        expect(new Set(keys).size).toBe(1);
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(1);
    });

    test("a person who draws on a new file while an agent draws on the older staged one never gets the key of the older file", async () => {
        const paths = Array.from({ length: 40 }, (_, i) => `${i}.tiff`);
        for (const path of paths) await write(path, path);
        await pass();
        await mkdir(join(mine, "sub"));
        for (const path of paths) {
            await rename(join(mine, path), join(mine, "sub", path));
            await write(path, "new");
        }
        // The agent gets the key of the older file, or an error when the person was first. It never decides what the person gets.
        const persons = await Promise.all(paths.map(async (path) => (await Promise.all([makeFileKeys(owner, [inSource(path)]), draw(path)]))[1]));
        expect(await Promise.all(paths.map(opened))).toEqual(persons);
        const older = await Promise.all(paths.map((path) => opened(`sub/${path}`)));
        expect(persons.filter((key, at) => key === older[at])).toEqual([]);
    });

    test("one call makes the key of each file in the order of the paths, and one file with two names has one key", async () => {
        const paths = ["b.tiff", "sub/c.tiff", "a.tiff"];
        for (const path of paths) await write(path, path);
        await link(join(mine, "a.tiff"), join(mine, "again.tiff"));
        await pass();
        const known = await drawn("sub/c.tiff");
        const [b, c, a, gone, again, twice] = (
            await makeFileKeys(owner, ["b.tiff", "sub/c.tiff", "a.tiff", "gone.tiff", "again.tiff", "b.tiff"].map(inSource))
        )._unsafeUnwrap();
        expect([c, gone, again, twice]).toEqual([known, null, a, b]);
        expect(new Set([a, b, c]).size).toBe(3);
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(3);
        expect(await Promise.all([opened("b.tiff"), opened("sub/c.tiff"), opened("a.tiff")])).toMatchObject([b, c, a]);
    });

    test("two calls at one time over the same files that are copies give the same keys", async () => {
        const paths = Array.from({ length: 30 }, (_, i) => `${i}.tiff`);
        for (const path of paths) await write(path, path);
        await pass("copy");
        const asked = paths.map(inSource);
        const [one, two] = await Promise.all([makeFileKeys(owner, asked), makeFileKeys(owner, asked.toReversed())]);
        expect(one._unsafeUnwrap()).toEqual(two._unsafeUnwrap().toReversed());
        expect(listFileKeys(owner)._unsafeUnwrap()).toHaveLength(30);
    });

    test.each(["link", "copy"] as const)("one call for a moved file and a new file at its old path, each staged entry a %s", async (how) => {
        await write("a.tiff", "one");
        await pass(how);
        const key = await drawn("a.tiff");
        await mkdir(join(mine, "sub"));
        await rename(join(mine, "a.tiff"), join(mine, "sub/a.tiff"));
        await write("a.tiff", "new");
        await pass(how);
        const asked = [inSource("a.tiff"), inSource("sub/a.tiff")];
        expect((await makeFileKeys(owner, asked))._unsafeUnwrap()).toEqual([identityAt("a.tiff"), key]);
        expect((await findFileKeys(owner, asked))._unsafeUnwrap()).toEqual([identityAt("a.tiff"), key]);
    });

    test("a record with no identity gives no key, and an agent that draws gets an error", async () => {
        await write("a.tiff", "one");
        await pass();
        db()._unsafeUnwrap().run("UPDATE staged_files SET identity = NULL");
        expect(await read("a.tiff")).toBeNull();
        expect((await makeFileKeys(owner, [inSource("a.tiff")]))._unsafeUnwrapErr()).toEqual({ type: "not_settled", path: inSource("a.tiff") });
    });

    test("a file that is not staged gets no key", async () => {
        expect(await drawn("a.tiff")).toBeNull();
        expect(listFileKeys(owner)._unsafeUnwrap()).toEqual([]);
    });
});

describe.each(["link", "copy"] as const)("a call between the records of a pass and the settle of the keys, each entry a %s", (how) => {
    test("a new file at the path of a renamed one never gets its key, and an agent that draws there gets an error", async () => {
        await write("a.tiff", "one");
        await pass(how);
        const key = await draw("a.tiff");
        // The older file is not staged yet, as in the middle of a pass over many files.
        await rename(join(mine, "a.tiff"), join(home, "later.tiff"));
        await write("a.tiff", "new");
        await pass(how, {
            beforeSettle: async () => {
                expect(await read("a.tiff")).toBeNull();
                expect((await makeFileKeys(owner, [inSource("a.tiff")]))._unsafeUnwrapErr()).toEqual({ type: "not_settled", path: inSource("a.tiff") });
                await rename(join(home, "later.tiff"), join(mine, "z.tiff"));
                expect(await source.pass(how)).toBe(true);
            },
        });
        expect([await read("z.tiff"), await opened("z.tiff"), await opened("a.tiff")]).toEqual([key, key, null]);
    });

    test("a row that a person made during the pass stays, although the records are older", async () => {
        await write("a.tiff", "one");
        await pass(how);
        const older = await draw("a.tiff");
        let newer = "";
        await pass(how, {
            beforeSettle: async () => {
                await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
                await write("a.tiff", "new");
                newer = await draw("a.tiff");
            },
        });
        expect([await opened("a.tiff"), await opened("b.tiff"), newer === older]).toEqual([newer, older, false]);
        const rows = listFileKeys(owner)._unsafeUnwrap();
        expect(rows.flatMap((row) => (row.goneAt === null ? [[row.key, row.path]] : [])).toSorted()).toEqual(
            [
                [newer, inSource("a.tiff")],
                [older, inSource("b.tiff")],
            ].toSorted(),
        );
        await pass(how);
        expect([await read("a.tiff"), await read("b.tiff")]).toEqual([newer, older]);
    });

    test("a new file that a person draws on during the pass keeps its path, although the pass saw a renamed file there", async () => {
        await write("a.tiff", "one");
        await pass(how);
        const older = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        let newer = "";
        await pass(how, {
            beforeSettle: async () => {
                await mkdir(join(mine, "sub"));
                await rename(join(mine, "b.tiff"), join(mine, "sub", "c.tiff"));
                await write("b.tiff", "new");
                newer = await draw("b.tiff");
            },
        });
        expect([await opened("b.tiff"), await opened("sub/c.tiff"), newer === older]).toEqual([newer, older, false]);
        await pass(how);
        expect([await read("b.tiff"), await read("sub/c.tiff")]).toEqual([newer, older]);
    });
});

/** win32 has no such mode, and root reads each file. */
describe.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a look that fails is an error, and changes no row", () => {
    const analysis = { kind: "analysis", id: "a1" } as const;

    test.each([
        ["the file cannot be read", "r1/a.csv", 0o000],
        ["the folder of a new file at an old path cannot be listed", "r1", 0o300],
    ])("%s", async (_, target, mode) => {
        await write("r1/a.csv", "one");
        const files = { ...analysis, directory: mine };
        const place = { path: "r1/a.csv", root: mine, below: "r1/a.csv", alone: false };
        (await makeFileKeys(files, ["r1/a.csv"]))._unsafeUnwrap();
        await rename(join(mine, "r1/a.csv"), join(mine, "r1/b.csv"));
        await write("r1/a.csv", "new");
        const rows = listFileKeys(analysis)._unsafeUnwrap();
        chmodSync(join(mine, target), mode);
        try {
            const refusals = [
                (await findFileKeys(files, ["r1/a.csv"]))._unsafeUnwrapErr(),
                (await makeFileKeys(files, ["r1/a.csv"]))._unsafeUnwrapErr(),
                (await keyOfOpenFile(analysis, place, null))._unsafeUnwrapErr(),
                (await makeKeyOfOpenFile(analysis, place, null))._unsafeUnwrapErr(),
            ];
            for (const refusal of refusals) expect(refusal).toMatchObject({ type: "permission_denied", path: join(mine, target) });
        } finally {
            chmodSync(join(mine, target), 0o755);
        }
        expect(listFileKeys(analysis)._unsafeUnwrap()).toEqual(rows);
    });

    test("a new file at the old path of a renamed one that the pass cannot read does not get its key", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        const rows = listFileKeys(owner)._unsafeUnwrap();
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        await write("a.tiff", "new");
        chmodSync(join(mine, "b.tiff"), 0o000);
        await pass();
        expect([listFileKeys(owner)._unsafeUnwrap(), await read("a.tiff")]).toEqual([rows, null]);
        chmodSync(join(mine, "b.tiff"), 0o644);
        await pass();
        expect([await read("b.tiff"), await read("a.tiff")]).toEqual([key, identityAt("a.tiff")]);
    });

    test("a new file at the old path of a file that moved to a folder of the source that the pass cannot read does not get its key", async () => {
        const other = join(home, "other");
        await mkdir(other);
        const entry = source.add(other, true);
        await write("a.tiff", "one");
        await write("stays.tiff", "stays");
        await pass();
        const key = await draw("a.tiff");
        const rows = listFileKeys(owner)._unsafeUnwrap();
        await rename(join(mine, "a.tiff"), join(other, "a.tiff"));
        await write("a.tiff", "new");
        chmodSync(other, 0o000);
        await pass();
        chmodSync(other, 0o755);
        expect([listFileKeys(owner)._unsafeUnwrap(), await read("a.tiff")]).toEqual([rows, null]);
        await pass();
        expect((await findFileKeys(owner, [`${entry}/a.tiff`, inSource("a.tiff")]))._unsafeUnwrap()).toEqual([key, identityAt("a.tiff")]);
    });

    test("a file that stays unreadable does not hold the save of another file back", async () => {
        await write("a.tiff", "one");
        await write("closed.tiff", "closed");
        chmodSync(join(mine, "closed.tiff"), 0o000);
        await pass();
        const key = await draw("a.tiff");
        await write("tmp", "a save");
        await rename(join(mine, "tmp"), join(mine, "a.tiff"));
        await pass();
        expect(await read("a.tiff")).toBe(key);
    });

    test("a renamed file that the pass cannot read keeps its row, and the key comes with the file", async () => {
        await write("a.tiff", "one");
        await pass();
        const key = await draw("a.tiff");
        await rename(join(mine, "a.tiff"), join(mine, "b.tiff"));
        chmodSync(join(mine, "b.tiff"), 0o000);
        await pass();
        expect(listFileKeys(owner)._unsafeUnwrap()[0]?.goneAt).toBeNull();
        chmodSync(join(mine, "b.tiff"), 0o644);
        await pass();
        expect(await everywhere("b.tiff")).toEqual([key, key, key]);
    });
});

test("a new file with the size and the time of a file whose staged link stayed does not get its key", async () => {
    const time = new Date("2026-01-02T03:04:05.000Z");
    await write("a.tiff", "one");
    await utimes(join(mine, "a.tiff"), time, time);
    await pass();
    const older = await read("a.tiff");
    await rm(join(mine, "a.tiff"));
    await write("a.tiff", "two");
    await utimes(join(mine, "a.tiff"), time, time);
    expect(await read("a.tiff")).toBe(older);
    await pass();
    expect(await read("a.tiff")).toBe(identityAt("a.tiff"));
    expect(identityAt("a.tiff")).not.toBe(older ?? "");
});

test("a link at the path of a file with a region gives nobody the key of that file, and a deleted file still gives it", async () => {
    await write("a.tiff", "one");
    await write("stays.tiff", "stays");
    await pass();
    const key = await draw("a.tiff");
    await rename(join(mine, "a.tiff"), join(home, "away.tiff"));
    expect(await opened("a.tiff")).toBe(key);
    for (const target of [join(home, "away.tiff"), join(mine, "stays.tiff"), join(home, "nothing")]) {
        await symlink(target, join(mine, "a.tiff"));
        expect([target, await opened("a.tiff")]).toEqual([target, null]);
        expect((await makeKeyOfOpenFile(owner, place("a.tiff"), source.stagedDir))._unsafeUnwrap()).toBeNull();
        await rm(join(mine, "a.tiff"));
    }
});

test("a record that another process writes while the keys settle gives no key to a new file", async () => {
    await write("a.tiff", "one");
    await pass();
    const key = await draw("a.tiff");
    const before = listFileKeys(owner)._unsafeUnwrap();
    const { recordChanges } = present(query.getSourceState(owner.id)._unsafeUnwrap(), "the state");
    using other = new Database(env.dbPath);
    const read = spyOn(query, "getSourceState");
    onTestFinished(() => read.mockRestore());
    let isRefused = false;
    read.mockImplementationOnce((id) => {
        const state = realState(id);
        try {
            // The file moved, a download came to its path, and its records are not whole.
            other.transaction(() => {
                other.run("UPDATE source_states SET record_changes = record_changes + 1, records_whole = 0 WHERE source_id = ?", [id]);
                other.run("UPDATE staged_files SET identity = 'new' WHERE source_id = ? AND path = ?", [id, inSource("a.tiff")]);
            })();
        } catch (cause) {
            isRefused = cause instanceof SQLiteError && cause.code === "SQLITE_BUSY";
        }
        return state;
    });

    (await settleKeysOfSource(owner.id, before, { isLost: false, recordChanges }))._unsafeUnwrap();

    expect(read).toHaveBeenCalledTimes(1);
    expect(listFileKeys(owner)._unsafeUnwrap()).toMatchObject([{ key, identity: identityAt("a.tiff") }]);
    expect(isRefused).toBe(true);
});
