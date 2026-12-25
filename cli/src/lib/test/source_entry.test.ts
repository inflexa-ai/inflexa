import { describe, expect, test } from "bun:test";

import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";

import { chooseSourceEntry, entryKey, EntryKeys, folderMount, foldEntry, isHiddenBelow, NAME_MAX_BYTES } from "../source_entry.ts";

function keysOf(...entries: string[]): EntryKeys {
    const keys = new EntryKeys();
    for (const entry of entries) keys.add(entryKey(entry));
    return keys;
}

/** The 8 hex characters of the SHA-256 of a folder key, computed here apart from the code under test. */
function hash8(folderKey: string): string {
    return createHash("sha256").update(folderKey).digest("hex").slice(0, 8);
}

/** The last 12 hex characters of an item id. */
function idHex12(id: string): string {
    return id.replaceAll("-", "").slice(-12);
}

function ref(path: string, isDir = false): { id: string; path: string; isDir: boolean } {
    return { id: randomUUIDv7(), path, isDir };
}

type State = { keys: EntryKeys; mounts: Map<string, string>; blockedMounts?: ReadonlySet<string>; blockedFiles?: ReadonlySet<string> };

function emptyState(): State {
    return { keys: new EntryKeys(), mounts: new Map() };
}

/** The entry of the ref against the state, with the mount of its own path and kind. */
function choose(item: { id: string; path: string; isDir: boolean }, state: State): string {
    return chooseSourceEntry(item, folderMount(item.path, item.isDir), state).entry;
}

describe("the fold and the key of an entry", () => {
    test("the fold ignores the case and the Unicode normalization", () => {
        expect(foldEntry("Data")).toBe(foldEntry("data"));
        expect(foldEntry("Donn\u00e9es")).toBe(foldEntry("DONNE\u0301ES"));
        expect(foldEntry("\u00c9")).toBe("\u00e9");
    });

    test("a fold can join two names that a file system keeps apart", () => {
        expect(foldEntry("stra\u00dfe")).toBe(foldEntry("STRASSE"));
    });

    test("the key is the fold and then a slash, with the slashes of the entry kept", () => {
        expect(entryKey("Data")).toBe("data/");
        expect(entryKey("a/B.csv")).toBe("a/b.csv/");
    });
});

describe("the keys of a source in memory", () => {
    test("a key is not free when an entry has it, when an entry is above it, and when an entry is under it", () => {
        const keys = keysOf("study/counts.csv", "dir");

        expect(keys.isFree(entryKey("study/counts.csv"))).toBe(false);
        expect(keys.isFree(entryKey("STUDY/COUNTS.csv"))).toBe(false);
        expect(keys.isFree(entryKey("study"))).toBe(false);
        expect(keys.isFree(entryKey("dir/inner"))).toBe(false);
    });

    test("a name that only starts like an entry is free, because each key ends with a slash", () => {
        const keys = keysOf("study/counts.csv", "ab");

        expect(keys.isFree(entryKey("study/counts.csv.bak"))).toBe(true);
        expect(keys.isFree(entryKey("a"))).toBe(true);
        expect(keys.isFree(entryKey("abc"))).toBe(true);
        expect(keys.isFree(entryKey("study/other"))).toBe(true);
    });

    test("a name with a pattern character is only a character", () => {
        const keys = keysOf("a%", "b_", "c*", "[d]");

        expect(keys.isFree(entryKey("ab"))).toBe(true);
        expect(keys.isFree(entryKey("bx"))).toBe(true);
        expect(keys.isFree(entryKey("cc"))).toBe(true);
        expect(keys.isFree(entryKey("d"))).toBe(true);
    });
});

describe("the mount folder of a path", () => {
    test("an added folder mounts itself, under its own base name", () => {
        expect(folderMount("/data/raw", true)).toEqual({
            folderKey: "dir:/data/raw",
            path: "/data/raw",
            base: "raw",
            plain: "raw",
            hashed: `raw-${hash8("dir:/data/raw")}`,
        });
    });

    test("an added file mounts its parent folder, under the base name of the parent", () => {
        expect(folderMount("/data/study/f0001.csv", false)).toEqual({
            folderKey: "files:/data/study",
            path: "/data/study",
            base: "study",
            plain: "study",
            hashed: `study-${hash8("files:/data/study")}`,
        });
    });

    test("a folder and a file of the same folder path have two different folder keys", () => {
        expect(folderMount("/a/raw", true).folderKey).not.toBe(folderMount("/a/raw/x.csv", false).folderKey);
        expect(folderMount("/a/raw", true).hashed).not.toBe(folderMount("/a/raw/x.csv", false).hashed);
    });

    test("a file directly under a root mounts the folder root", () => {
        for (const path of ["/x.csv", "D:\\x.csv", "\\\\server\\share\\x.csv"]) {
            const mount = folderMount(path, false);
            expect(mount.base).toBe("root");
            expect(mount.plain).toBe("root");
            expect(mount.hashed).toBe(`root-${hash8(mount.folderKey)}`);
        }
    });

    test("a win32 file mounts its win32 parent", () => {
        const mount = folderMount("C:\\Users\\u\\x.csv", false);

        expect(mount).toMatchObject({ path: "C:\\Users\\u", base: "u", plain: "u" });
        expect(mount.folderKey).toBe("files:C:\\Users\\u");
    });

    test("the hashed name of a 252-byte base is cut to 246 bytes, and has 255 bytes", () => {
        const base = "n".repeat(252);
        const mount = folderMount(`/g/${base}`, true);

        expect(mount.plain).toBe(base);
        expect(mount.hashed).toBe(`${"n".repeat(246)}-${hash8(`dir:/g/${base}`)}`);
        expect(Buffer.byteLength(mount.hashed)).toBe(NAME_MAX_BYTES);
    });

    test("the hashed name of a Unicode base is cut at a code point, and has at most 255 bytes", () => {
        const base = "\u00e9".repeat(127);
        expect(Buffer.byteLength(base)).toBe(254);

        const mount = folderMount(`/g/${base}/x.csv`, false);

        expect(mount.plain).toBe(base);
        expect(mount.hashed).toBe(`${"\u00e9".repeat(123)}-${hash8(`files:/g/${base}`)}`);
        expect(Buffer.byteLength(mount.hashed)).toBe(NAME_MAX_BYTES);
    });
});

describe("the entry of a new item", () => {
    test("an added folder takes its base name, and an added file takes the base name of its parent and its own name", () => {
        const state = emptyState();

        expect(choose(ref("/data/raw", true), state)).toBe("raw");
        expect(choose(ref("/data/study/f0001.csv"), state)).toBe("study/f0001.csv");
    });

    test("1000 files of one folder share one mount folder", () => {
        const state = emptyState();
        const names = Array.from({ length: 1000 }, (_, i) => `f${String(i + 1).padStart(4, "0")}.csv`);

        const entries = names.map((name) => choose(ref(`/data/study/${name}`), state));

        expect(entries).toEqual(names.map((name) => `study/${name}`));
        expect(state.mounts).toEqual(new Map([["files:/data/study", "study"]]));
    });

    test("the choice takes the key and records the mount folder of the files", () => {
        const state = emptyState();

        const chosen = chooseSourceEntry(ref("/data/study/A.csv"), folderMount("/data/study/A.csv", false), state);

        expect(chosen).toEqual({ entry: "study/A.csv", key: "study/a.csv/" });
        expect(state.keys.isFree("study/a.csv/")).toBe(false);
        expect(state.mounts.get("files:/data/study")).toBe("study");
    });

    test("a file of a folder that has a mount folder already joins it, also a hashed one", () => {
        const state: State = { keys: keysOf("study/old.csv", "study-0badc0de/x.csv"), mounts: new Map([["files:/data/study", "study-0badc0de"]]) };

        expect(choose(ref("/data/study/new.csv"), state)).toBe("study-0badc0de/new.csv");
    });

    test("two folders with one name get the name and the name with the hash of the second folder key", () => {
        const state = emptyState();

        expect(choose(ref("/a/Data", true), state)).toBe("Data");
        expect(choose(ref("/b/data", true), state)).toBe(`data-${hash8("dir:/b/data")}`);
    });

    test("the files of two folders with one name get the name and the name with the hash", () => {
        const state = emptyState();

        expect(choose(ref("/a/study/x.csv"), state)).toBe("study/x.csv");
        expect(choose(ref("/b/study/x.csv"), state)).toBe(`study-${hash8("files:/b/study")}/x.csv`);
        expect(choose(ref("/b/study/y.csv"), state)).toBe(`study-${hash8("files:/b/study")}/y.csv`);
        expect(choose(ref("/a/study/y.csv"), state)).toBe("study/y.csv");
    });

    test("an added folder and a file in it never share a mount folder, in either order", () => {
        const first = emptyState();
        expect(choose(ref("/a/raw", true), first)).toBe("raw");
        expect(choose(ref("/a/raw/x.csv"), first)).toBe(`raw-${hash8("files:/a/raw")}/x.csv`);

        const second = emptyState();
        expect(choose(ref("/a/raw/x.csv"), second)).toBe("raw/x.csv");
        expect(choose(ref("/a/raw", true), second)).toBe(`raw-${hash8("dir:/a/raw")}`);
    });

    test("a file directly under a root gets the folder root", () => {
        expect(choose(ref("/x.csv"), emptyState())).toBe("root/x.csv");
        expect(choose(ref("D:\\x.csv"), emptyState())).toBe("root/x.csv");
    });

    test("when the name and the hashed name are taken, the mount folder takes the last 12 hex characters of the item id", () => {
        const item = ref("/b/data", true);
        const state: State = { keys: keysOf("data", `data-${hash8("dir:/b/data")}`), mounts: new Map() };

        expect(choose(item, state)).toBe(`data-${idHex12(item.id)}`);
    });

    test("a file whose key under the shared mount folder is a tombstone gets its own mount folder by its id", () => {
        const item = ref("/a/study/x.csv");
        const state: State = { keys: keysOf("study/a.csv", "study/x.csv"), mounts: new Map([["files:/a/study", "study"]]) };

        expect(choose(item, state)).toBe(`study-${idHex12(item.id)}/x.csv`);
        expect(state.mounts.get("files:/a/study")).toBe("study");
        expect(choose(ref("/a/study/y.csv"), state)).toBe("study/y.csv");
    });

    test("two files of one folder that differ only in case: the second gets its own mount folder by its id", () => {
        const state = emptyState();
        const second = ref("/a/study/a.csv");

        expect(choose(ref("/a/study/A.csv"), state)).toBe("study/A.csv");
        expect(choose(second, state)).toBe(`study-${idHex12(second.id)}/a.csv`);
    });

    test("a file that the probe blocked gets its own mount folder by its id", () => {
        const item = ref("/a/study/x.csv");
        const state: State = { keys: new EntryKeys(), mounts: new Map([["files:/a/study", "study"]]), blockedFiles: new Set(["/a/study/x.csv"]) };

        expect(choose(item, state)).toBe(`study-${idHex12(item.id)}/x.csv`);
    });

    test("a mount folder that the probe blocked is skipped for the hashed name", () => {
        const state: State = { keys: new EntryKeys(), mounts: new Map(), blockedMounts: new Set([entryKey("data")]) };

        expect(choose(ref("/b/data", true), state)).toBe(`data-${hash8("dir:/b/data")}`);
    });

    test("200 folders with one 252-byte name get the name, then each its own hashed name of 255 bytes", () => {
        const base = "n".repeat(252);
        const state = emptyState();

        const entries = Array.from({ length: 200 }, (_, i) => choose(ref(`/g${i}/${base}/x.csv`), state));

        expect(entries[0]).toBe(`${base}/x.csv`);
        for (let i = 1; i < 200; i += 1) expect(entries[i]).toBe(`${"n".repeat(246)}-${hash8(`files:/g${i}/${base}`)}/x.csv`);
        expect(new Set(entries).size).toBe(200);
    });

    test("the id fallback of a Unicode base has at most 255 bytes", () => {
        const base = "\u00e9".repeat(127);
        const item = ref(`/b/${base}`, true);
        const state: State = { keys: keysOf(base, `${"\u00e9".repeat(123)}-${hash8(`dir:/b/${base}`)}`), mounts: new Map() };

        const entry = choose(item, state);

        expect(entry).toBe(`${"\u00e9".repeat(121)}-${idHex12(item.id)}`);
        expect(Buffer.byteLength(entry)).toBe(NAME_MAX_BYTES);
    });
});

test.each([
    ["", false, false],
    ["raw/counts.csv", true, false],
    ["raw.v1/counts.csv", true, false],
    [".inflexa", false, true],
    ["raw/.cache/counts.csv", true, true],
    ["cells.zarr/obs/.zarray", true, false],
    ["cells.zarr/.zattrs", false, true],
    ["cells.zarr/.zattrs/counts.csv", true, true],
])("isHiddenBelow(%p) of a file %p gives %p", (below, isFile, hidden) => {
    expect(isHiddenBelow(below, isFile)).toBe(hidden);
});
