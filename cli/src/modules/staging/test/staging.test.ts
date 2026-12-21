import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { realTempDir } from "../../../test_support/temp_dir.ts";

import { folderIdentityOf, isIgnoredWalkDir, STAGING_WALK_FILTER, walkFiles } from "../staging.ts";

// The walk of a folder of the person, which `list_launch_dir` reads: the files under a folder, relative to it, in the
// depth-first `readdir` order, with the noise folders left out and each entry that cannot be read named.

/** win32 keeps only the read-only attribute of a POSIX mode, thus `chmod 000` cannot make a folder that the owner cannot read. */
const noPosixModes = process.platform === "win32";

let dir = "";

beforeEach(() => {
    dir = realTempDir("walk-test-");
});

afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
});

describe("walkFiles", () => {
    test("gives each file of the subtree, relative to the folder", async () => {
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "a.txt"), "a");
        writeFileSync(join(dir, "sub", "b.txt"), "b");
        const walked = await walkFiles(dir, STAGING_WALK_FILTER);
        expect([...walked.files].sort()).toEqual(["a.txt", join("sub", "b.txt")]);
        expect(walked.skipped).toEqual([]);
    });

    test("gives the target of a file link, and enters a folder link", async () => {
        const outside = realTempDir("walk-outside-");
        try {
            writeFileSync(join(dir, "real.txt"), "r");
            symlinkSync(join(dir, "real.txt"), join(dir, "alias.txt"));
            writeFileSync(join(outside, "inside.txt"), "i");
            symlinkSync(outside, join(dir, "ext"));
            const walked = await walkFiles(dir, STAGING_WALK_FILTER);
            expect([...walked.files].sort()).toEqual(["alias.txt", join("ext", "inside.txt"), "real.txt"]);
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
        const walked = await walkFiles(dir, STAGING_WALK_FILTER);
        expect([...walked.files].sort()).toEqual(names.map((name) => join(name, "a.csv")));
    });

    test("skips a dangling link without a failure", async () => {
        writeFileSync(join(dir, "kept.txt"), "k");
        symlinkSync(join(dir, "gone.txt"), join(dir, "broken.txt"));
        const walked = await walkFiles(dir, STAGING_WALK_FILTER);
        expect(walked.files).toEqual(["kept.txt"]);
        expect(walked.skipped).toEqual([]);
    });

    test("never enters a noise folder", async () => {
        for (const noise of ["node_modules", ".git", ".inflexa", "work", ".snakemake", "__MACOSX"]) {
            mkdirSync(join(dir, noise));
            writeFileSync(join(dir, noise, "x"), "x");
        }
        mkdirSync(join(dir, "data"));
        writeFileSync(join(dir, "data", "counts.csv"), "c");
        expect((await walkFiles(dir, STAGING_WALK_FILTER)).files).toEqual([join("data", "counts.csv")]);
    });

    test.skipIf(noPosixModes)("names a folder that it cannot read, and gives the rest", async () => {
        mkdirSync(join(dir, "locked"));
        writeFileSync(join(dir, "open.csv"), "o");
        writeFileSync(join(dir, "locked", "hidden.csv"), "h");
        chmodSync(join(dir, "locked"), 0o000);
        try {
            const walked = await walkFiles(dir, STAGING_WALK_FILTER);
            expect(walked.files).toEqual(["open.csv"]);
            expect(walked.skipped).toEqual(["locked"]);
        } finally {
            chmodSync(join(dir, "locked"), 0o755);
        }
    });

    test("an absent walked folder gives no file and names nothing", async () => {
        expect(await walkFiles(join(dir, "absent"), STAGING_WALK_FILTER)).toEqual({ files: [], skipped: [] });
    });

    test.skipIf(noPosixModes)("names the walked folder itself as `` when it cannot be read", async () => {
        chmodSync(dir, 0o000);
        try {
            expect((await walkFiles(dir, STAGING_WALK_FILTER)).skipped).toEqual([""]);
        } finally {
            chmodSync(dir, 0o755);
        }
    });

    test("ends at a folder link that points back up the tree", async () => {
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "sub", "a.csv"), "a");
        symlinkSync(dir, join(dir, "sub", "back"));
        expect((await walkFiles(dir, STAGING_WALK_FILTER)).files).toEqual([join("sub", "a.csv")]);
    });

    test("two aliases of one folder give its files under the alias that comes first in the depth-first readdir order, on each run", async () => {
        const outside = realTempDir("walk-alias-");
        try {
            writeFileSync(join(outside, "f.csv"), "f");
            mkdirSync(join(dir, "a", "deep"), { recursive: true });
            symlinkSync(outside, join(dir, "a", "deep", "link"));
            symlinkSync(outside, join(dir, "b"));
            const order = readdirSync(dir);
            const expected = order.indexOf("a") < order.indexOf("b") ? join("a", "deep", "link", "f.csv") : join("b", "f.csv");
            for (let run = 0; run < 5; run++) expect((await walkFiles(dir, STAGING_WALK_FILTER)).files).toEqual([expected]);
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });
});

describe("isIgnoredWalkDir", () => {
    test("a pass on win32 matches the noise folders with no regard to case, and on POSIX by the exact name", () => {
        expect(["Work", ".GIT", "__macosx", "work"].map((name) => isIgnoredWalkDir(name, "win32"))).toEqual([true, true, true, true]);
        expect(["Work", ".GIT", "work"].map((name) => isIgnoredWalkDir(name, "linux"))).toEqual([false, false, true]);
    });
});

describe("folderIdentityOf", () => {
    test("two NTFS file ids that round to one Number give two keys", () => {
        // The ids of a folder and its child on the Windows runner of CI.
        const parent = { dev: 1888613853n, ino: 22236523161601599n };
        const child = { dev: 1888613853n, ino: 22236523161601600n };
        expect(Number(parent.ino)).toBe(Number(child.ino));
        expect(folderIdentityOf(parent)).not.toBe(folderIdentityOf(child));
    });
});
