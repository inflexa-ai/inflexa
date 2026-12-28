import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { appendFileSync, chmodSync, copyFileSync, linkSync, lstatSync, mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { lstat } from "node:fs/promises";
import { join } from "node:path";

import { ageFile, writeOldFile } from "../../../test_support/old_file.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";

import { DEFAULT_WALK_OPTS, fileIdentityOf, isIgnoredWalkDir, lastingIdentityOf, METADATA_WIDTH, walkFiles, type WalkOpts } from "../staging.ts";

// The walk of a folder of the person, which `list_launch_dir` reads: the files under a folder, relative to it, with their
// sizes, in the depth-first `readdir` order, with the noise folders and each link left out, and each entry that cannot be
// read named.

/** win32 keeps only the read-only attribute of a POSIX mode, thus `chmod 000` cannot make a folder that the owner cannot read. */
const noPosixModes = process.platform === "win32";

let dir = "";

beforeEach(() => {
    dir = realTempDir("walk-test-");
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

/** The relative paths of a walk. */
function pathsOf(walked: { files: readonly { rel: string }[] }): string[] {
    return walked.files.map((file) => file.rel);
}

describe("walkFiles", () => {
    test("gives each file of the subtree, relative to the folder", async () => {
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "a.txt"), "a");
        writeFileSync(join(dir, "sub", "b.txt"), "b");
        writeFileSync(join(dir, "sub", "c.txt"), "ccc");
        const walked = await walkFiles(dir);
        expect([...walked.files].sort((x, y) => x.rel.localeCompare(y.rel))).toEqual([
            { rel: "a.txt", size: 1 },
            { rel: join("sub", "b.txt"), size: 1 },
            { rel: join("sub", "c.txt"), size: 3 },
        ]);
        expect(walked.skipped).toEqual([]);
        expect(walked.truncated).toBe(false);
    });

    test("follows no link: a link to a file or a folder outside the walked folder adds no file", async () => {
        const outside = realTempDir("walk-outside-");
        try {
            writeFileSync(join(dir, "real.txt"), "r");
            writeFileSync(join(outside, "secret.txt"), "s");
            symlinkSync(join(outside, "secret.txt"), join(dir, "alias.txt"));
            symlinkSync(outside, join(dir, "ext"), process.platform === "win32" ? "junction" : "dir");
            const walked = await walkFiles(dir);
            expect(pathsOf(walked)).toEqual(["real.txt"]);
            expect(walked.skipped).toEqual([]);
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    // NTFS file ids exceed 2^53, thus a Number id of a folder can round onto the id of the folder made before it. The
    // folders come first, thus their file ids are adjacent.
    test("gives the files of each of many sibling folders, whose file ids are adjacent", async () => {
        const names = Array.from({ length: 16 }, (_, index) => `d${String(index).padStart(2, "0")}`);
        for (const name of names) mkdirSync(join(dir, name));
        for (const name of names) writeFileSync(join(dir, name, "a.csv"), name);
        const walked = await walkFiles(dir);
        expect(pathsOf(walked).sort()).toEqual(names.map((name) => join(name, "a.csv")));
    });

    test("skips a dangling link without a failure", async () => {
        writeFileSync(join(dir, "kept.txt"), "k");
        symlinkSync(join(dir, "gone.txt"), join(dir, "broken.txt"));
        const walked = await walkFiles(dir);
        expect(pathsOf(walked)).toEqual(["kept.txt"]);
        expect(walked.skipped).toEqual([]);
    });

    test("never enters a noise folder", async () => {
        for (const noise of ["node_modules", ".git", ".inflexa", "work", ".snakemake", "__MACOSX"]) {
            mkdirSync(join(dir, noise));
            writeFileSync(join(dir, noise, "x"), "x");
        }
        mkdirSync(join(dir, "data"));
        writeFileSync(join(dir, "data", "counts.csv"), "c");
        expect(pathsOf(await walkFiles(dir))).toEqual([join("data", "counts.csv")]);
    });

    test.skipIf(process.platform !== "win32")("never enters a noise folder of another case on win32", async () => {
        mkdirSync(join(dir, "Work"));
        writeFileSync(join(dir, "Work", "x"), "x");
        writeFileSync(join(dir, "counts.csv"), "c");
        expect(pathsOf(await walkFiles(dir))).toEqual(["counts.csv"]);
    });

    test.skipIf(noPosixModes)("names a folder that it cannot read, and gives the rest", async () => {
        mkdirSync(join(dir, "locked"));
        writeFileSync(join(dir, "open.csv"), "o");
        writeFileSync(join(dir, "locked", "hidden.csv"), "h");
        chmodSync(join(dir, "locked"), 0o000);
        try {
            const walked = await walkFiles(dir);
            expect(pathsOf(walked)).toEqual(["open.csv"]);
            expect(walked.skipped).toEqual(["locked"]);
        } finally {
            chmodSync(join(dir, "locked"), 0o755);
        }
    });

    test("an absent walked folder gives no file and names nothing", async () => {
        expect(await walkFiles(join(dir, "absent"))).toEqual({ files: [], skipped: [], truncated: false });
    });

    test.skipIf(noPosixModes)("names the walked folder itself as `` when it cannot be read", async () => {
        chmodSync(dir, 0o000);
        try {
            expect((await walkFiles(dir)).skipped).toEqual([""]);
        } finally {
            chmodSync(dir, 0o755);
        }
    });

    test.skipIf(noPosixModes)("a walk at the entry limit reads no further folder", async () => {
        mkdirSync(join(dir, "a"));
        mkdirSync(join(dir, "b"));
        writeFileSync(join(dir, "a", "f.csv"), "f");
        // A folder that the walk cannot read: a read of it names it in `skipped`.
        chmodSync(join(dir, "b"), 0o000);
        try {
            // The root gives the 2 entries of the limit, thus the walk reads neither folder.
            const walked = await walkFiles(dir, { ...DEFAULT_WALK_OPTS, maxEntries: 2 });
            expect(pathsOf(walked)).toEqual([]);
            expect(walked.skipped).toEqual([]);
            expect(walked.truncated).toBe(true);
        } finally {
            chmodSync(join(dir, "b"), 0o755);
        }
    });

    test("two folders whose file ids round to one Number give the files of each", async () => {
        mkdirSync(join(dir, "x"));
        mkdirSync(join(dir, "y"));
        writeFileSync(join(dir, "x", "a.csv"), "a");
        writeFileSync(join(dir, "y", "b.csv"), "b");
        // Each folder gets an NTFS-sized file id. The ids of `x` and `y` differ only below the precision of a Number.
        const ids = new Map([
            [dir, 22236523161601596n],
            [join(dir, "x"), 22236523161601599n],
            [join(dir, "y"), 22236523161601600n],
        ]);
        const opts: WalkOpts = {
            ...DEFAULT_WALK_OPTS,
            lstat: async (path) => {
                const facts = await lstat(path, { bigint: true });
                const ino = ids.get(path);
                return ino === undefined ? facts : Object.assign(facts, { ino });
            },
        };
        expect(Number(ids.get(join(dir, "x")))).toBe(Number(ids.get(join(dir, "y"))));
        expect(pathsOf(await walkFiles(dir, opts)).sort()).toEqual([join("x", "a.csv"), join("y", "b.csv")]);
    });

    test("a folder that the walk entered gives its files once, when a bind mount repeats it", async () => {
        mkdirSync(join(dir, "a"));
        mkdirSync(join(dir, "b"));
        writeFileSync(join(dir, "a", "f.csv"), "f");
        writeFileSync(join(dir, "b", "f.csv"), "f");
        // `b` takes the identity of `a`, as a bind mount of `a` at `b` gives it.
        const opts: WalkOpts = {
            ...DEFAULT_WALK_OPTS,
            lstat: async (path) => (path === join(dir, "b") ? lstat(join(dir, "a"), { bigint: true }) : lstat(path, { bigint: true })),
        };
        expect(pathsOf(await walkFiles(dir, opts))).toHaveLength(1);
    });

    test("a wide folder keeps exactly the width of lstat calls in flight", async () => {
        for (let i = 0; i < 200; i++) writeFileSync(join(dir, `f${i}.csv`), "x");
        let inFlight = 0;
        let peak = 0;
        const opts: WalkOpts = {
            ...DEFAULT_WALK_OPTS,
            lstat: async (path) => {
                inFlight += 1;
                peak = Math.max(peak, inFlight);
                try {
                    await Promise.sleep(1);
                    return await lstat(path, { bigint: true });
                } finally {
                    inFlight -= 1;
                }
            },
        };
        expect((await walkFiles(dir, opts)).files).toHaveLength(200);
        expect(peak).toBe(METADATA_WIDTH);
    });

    test("a walk stops at the entry limit, and says that it stopped", async () => {
        for (let i = 0; i < 21; i++) writeFileSync(join(dir, `f${i}.csv`), "x");
        let calls = 0;
        const counted: WalkOpts["lstat"] = (path) => {
            calls += 1;
            return lstat(path, { bigint: true });
        };
        const past = await walkFiles(dir, { lstat: counted, maxEntries: 20 });
        expect(past.files).toHaveLength(20);
        expect(past.truncated).toBe(true);
        // The root and the 20 entries: the walk read no entry past the limit.
        expect(calls).toBe(21);
        // A walk that reaches the limit exactly cannot know that the tree ends there.
        const at = await walkFiles(dir, { ...DEFAULT_WALK_OPTS, maxEntries: 21 });
        expect(at.files).toHaveLength(21);
        expect(at.truncated).toBe(true);
        const below = await walkFiles(dir, { ...DEFAULT_WALK_OPTS, maxEntries: 22 });
        expect(below.files).toHaveLength(21);
        expect(below.truncated).toBe(false);
    });
});

describe("isIgnoredWalkDir", () => {
    test("a pass on win32 matches the noise folders with no regard to case, and on POSIX by the exact name", () => {
        expect(["Work", ".GIT", "__macosx", "work"].map((name) => isIgnoredWalkDir(name, "win32"))).toEqual([true, true, true, true]);
        expect(["Work", ".GIT", "work"].map((name) => isIgnoredWalkDir(name, "linux"))).toEqual([false, false, true]);
    });
});

describe("fileIdentityOf", () => {
    test("two NTFS file ids that round to one Number give two keys", () => {
        // The ids of a folder and its child on the Windows runner of CI.
        const parent = { dev: 1888613853n, ino: 22236523161601599n };
        const child = { dev: 1888613853n, ino: 22236523161601600n };
        expect(Number(parent.ino)).toBe(Number(child.ino));
        expect(fileIdentityOf(parent)).not.toBe(fileIdentityOf(child));
    });
});

describe("lastingIdentityOf", () => {
    const born = 1_798_407_694_970_123_400n;

    test("a new file with the inode of a deleted one has another identity", () => {
        expect(lastingIdentityOf({ ino: 9n, birthtimeNs: born, ctimeNs: born }, "darwin")).not.toBe(
            lastingIdentityOf({ ino: 9n, birthtimeNs: born - 50_000_000n, ctimeNs: born }, "darwin"),
        );
    });

    test("a file system with no birth time gives none, and an empty file of exFAT, whose inode is negative, has none", () => {
        expect([
            lastingIdentityOf({ ino: 9n, birthtimeNs: 0n, ctimeNs: born }, "darwin"),
            lastingIdentityOf({ ino: -11n, birthtimeNs: born, ctimeNs: born }, "darwin"),
        ]).toEqual([null, null]);
    });

    // Bun gives the change time as the birth time when the system refuses `statx`, and each edit then moves it.
    test("on Linux, a birth time that is equal to the change time gives none", () => {
        const equal = { ino: 9n, birthtimeNs: born, ctimeNs: born };
        expect(lastingIdentityOf(equal, "linux")).toBeNull();
        expect(lastingIdentityOf({ ...equal, ctimeNs: born + 1n }, "linux")).toBe(lastingIdentityOf(equal, "darwin"));
    });

    test("a real file with a link never shows two identities, whatever the system gives", async () => {
        const path = join(dir, "a.csv");
        const seen: (string | null)[] = [];
        const look = (at: string): void => void seen.push(lastingIdentityOf(lstatSync(at, { bigint: true })));
        writeFileSync(path, "one");
        look(path);
        linkSync(path, join(dir, "staged"));
        look(path);
        await Bun.sleep(20);
        appendFileSync(path, "two");
        look(path);
        await Bun.sleep(20);
        renameSync(path, join(dir, "b.csv"));
        look(join(dir, "b.csv"));
        look(join(dir, "staged"));
        const given = new Set(seen.slice(1));
        expect([...given]).toHaveLength(1);
        expect([null, ...given]).toContain(seen[0] ?? null);
    });

    // An id that NTFS gave on Windows: the sequence number 79 above the 48 bits of the place.
    const ntfs = 22236523161601600n;

    test("a file of NTFS has an identity on Windows", () => {
        expect(lastingIdentityOf({ ino: ntfs, birthtimeNs: born, ctimeNs: born }, "win32")).toBe(`${ntfs.toString(36)}-${born.toString(36)}`);
    });

    test.each([
        ["no creation time, which Bun gives as 2009", { ino: ntfs, birthtimeNs: 1_240_428_288_000_000_000n, ctimeNs: born }],
        ["no creation time, as the start of 1601", { ino: ntfs, birthtimeNs: -11_644_473_600_000_000_000n, ctimeNs: born }],
        ["a creation time in steps of 10 ms, as FAT and exFAT", { ino: ntfs, birthtimeNs: 1_798_407_694_970_000_000n, ctimeNs: born }],
        ["the byte offset of the folder entry as the file id, as FAT", { ino: 1_099_511_627_776n, birthtimeNs: born, ctimeNs: born }],
        ["the inode of a server as the file id", { ino: 4_294_967_297n, birthtimeNs: born, ctimeNs: born }],
        ["no file id", { ino: 0n, birthtimeNs: born, ctimeNs: born }],
        ["no unique file id, as ReFS can", { ino: -1n, birthtimeNs: born, ctimeNs: born }],
        ["no unique file id, with no sign", { ino: 0xffff_ffff_ffff_ffffn, birthtimeNs: born, ctimeNs: born }],
    ])("on Windows, a file system that gives %s gives no identity", (_kind, stats) => {
        expect(lastingIdentityOf(stats, "win32")).toBeNull();
    });
});

describe("the lasting identity of a real file", () => {
    const at = (name: string): string => join(dir, name);
    const identityOf = async (name: string): Promise<string | null> => lastingIdentityOf(await lstat(at(name), { bigint: true }));

    beforeEach(() => writeOldFile(at("a.csv"), "one"));

    test("it stays through an edit in place, a rename, and a move to another folder", async () => {
        const identity = await identityOf("a.csv");
        expect(identity).not.toBeNull();
        writeFileSync(at("a.csv"), "one and two");
        appendFileSync(at("a.csv"), ", and three");
        expect(await identityOf("a.csv")).toBe(identity);
        renameSync(at("a.csv"), at("a name that is longer than the old one.csv"));
        expect(await identityOf("a name that is longer than the old one.csv")).toBe(identity);
        mkdirSync(at("sub"));
        renameSync(at("a name that is longer than the old one.csv"), at("sub/a.csv"));
        expect(await identityOf("sub/a.csv")).toBe(identity);
    });

    test("a copy gets another one, and the original keeps its own", async () => {
        const identity = await identityOf("a.csv");
        copyFileSync(at("a.csv"), at("copy.csv"));
        ageFile(at("copy.csv"));
        expect(await identityOf("copy.csv")).not.toBeNull();
        expect(await identityOf("copy.csv")).not.toBe(identity);
        expect(await identityOf("a.csv")).toBe(identity);
    });

    test("a save that replaces the file gives the path the one of the new file", async () => {
        const identity = await identityOf("a.csv");
        writeOldFile(at("a.csv.tmp"), "two");
        const next = await identityOf("a.csv.tmp");
        renameSync(at("a.csv.tmp"), at("a.csv"));
        expect(next).not.toBeNull();
        expect(await identityOf("a.csv")).toBe(next);
        expect(next).not.toBe(identity);
    });

    // Windows gives the new file the creation time of the deleted one when it comes within 15 s, thus only the file id differs.
    test("a new file at the path of a deleted one gets another one", async () => {
        const identity = await identityOf("a.csv");
        rmSync(at("a.csv"));
        writeOldFile(at("a.csv"), "two");
        expect(await identityOf("a.csv")).not.toBeNull();
        expect(await identityOf("a.csv")).not.toBe(identity);
    });
});
