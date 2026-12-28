import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, beforeEach, describe, expect, test } from "bun:test";

import { contentHashOf, packContent, type PackEntry } from "../content-pack.ts";
import { describeContentError, extractContent } from "../content_extract.ts";

const FILES: PackEntry[] = [
    { path: "skills/report-html/SKILL.md", bytes: Buffer.from("# Report HTML\n", "utf8") },
    { path: "skills/report-html/references/blocks.md", bytes: Buffer.from("block reference", "utf8") },
    // A font is binary, thus the asset entry carries bytes that are not text.
    { path: "assets/space-grotesk-latin-wght-normal.woff2", bytes: Buffer.from([0x77, 0x4f, 0x46, 0x32, 0x00, 0xff]) },
];

const HASH = contentHashOf(FILES);

let root: string;

beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "content-extract-"));
});

afterEach(() => {
    rmSync(root, { recursive: true, force: true });
});

/**
 * Write the archive into the content directory, and give the path of the archive.
 *
 * The prune removes each sibling of the hash directory that has no `.tmp-` prefix, and the archive file is
 * such a sibling. Thus a case that extracts two times calls this function again.
 */
function writeArchive(): string {
    const path = join(root, "content.pack");
    writeFileSync(path, packContent(FILES));
    return path;
}

describe("extractContent", () => {
    test("a fresh extract writes the two trees with the bytes of the archive", () => {
        const dirs = extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();

        expect(dirs).toEqual({
            skillsDir: join(root, HASH, "skills"),
            assetsDir: join(root, HASH, "assets"),
        });
        for (const dir of [dirs.skillsDir, dirs.assetsDir]) {
            expect(existsSync(dir)).toBe(true);
        }
        for (const file of FILES) {
            expect(readFileSync(join(root, HASH, file.path)).equals(file.bytes)).toBe(true);
        }
    });

    test.each(["skills", "assets"])("a hash directory that lost its %s tree gets each file again", (lost) => {
        extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();
        rmSync(join(root, HASH, lost), { recursive: true });
        // A server that runs reads the other tree, thus that tree must stay the same one.
        const kept = join(root, HASH, lost === "skills" ? "assets" : "skills");
        const inode = statSync(kept).ino;

        extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();

        for (const file of FILES) expect(readFileSync(join(root, HASH, file.path)).equals(file.bytes)).toBe(true);
        expect(statSync(kept).ino).toBe(inode);
        expect(readdirSync(root)).toEqual([HASH]);
    });

    test.each([
        ["no hash directory", []],
        ["a hash directory that lost one tree", ["skills"]],
    ])("a second process that finishes between the check and the move keeps its tree: %s", (_name, trees) => {
        for (const tree of trees) mkdirSync(join(root, HASH, tree), { recursive: true });
        const archivePath = writeArchive();
        const input = { archivePath, contentDir: root, contentHash: HASH };
        const witness = join(root, HASH, "skills", "witness.txt");

        // The extract reads the path of the archive after its check of the directory and before its rename.
        const dirs = extractContent({
            ...input,
            get archivePath() {
                extractContent(input)._unsafeUnwrap();
                writeFileSync(witness, "of the second process");
                writeArchive();
                return archivePath;
            },
        })._unsafeUnwrap();

        expect(dirs.skillsDir).toBe(join(root, HASH, "skills"));
        expect(readFileSync(witness, "utf8")).toBe("of the second process");
        expect(readdirSync(root)).toEqual([HASH]);
    });

    test.skipIf(process.platform === "win32").each([
        ["the content directory", () => root],
        ["an incomplete hash directory", () => join(root, HASH)],
    ])("%s that is not writable gives a sentence that says so, and leaves no staging directory", (_name, locked) => {
        mkdirSync(join(root, HASH, "skills"), { recursive: true });
        const archivePath = writeArchive();
        chmodSync(locked(), 0o555);
        try {
            const error = extractContent({ archivePath, contentDir: root, contentHash: HASH })._unsafeUnwrapErr();

            expect(error).toMatchObject({ type: "unwritable", path: locked() });
            expect(describeContentError(error)).toContain(`${locked()} is not writable`);
            expect(readdirSync(root).toSorted()).toEqual([HASH, "content.pack"].toSorted());
        } finally {
            chmodSync(locked(), 0o755);
        }
    });

    test("a tree that cannot come back for a different reason gives a sentence that names it", () => {
        const target = join(root, HASH);
        mkdirSync(join(target, "skills"), { recursive: true });
        // A link to nothing is no tree, and no directory can move onto it.
        symlinkSync(join(root, "nowhere"), join(target, "assets"));

        const error = extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "missing", path: join(target, "assets") });
        expect(describeContentError(error)).toStartWith(`${join(target, "assets")} is missing`);
        expect(describeContentError(error)).not.toContain("writable");
    });

    test("a hash directory that cannot come into place gives the cause of its own move", () => {
        // A link to nothing: the whole tree cannot replace it, and a tree on its own cannot move below it.
        symlinkSync(join(root, "nowhere"), join(root, HASH));

        const error = extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrapErr();

        expect(error).toMatchObject({ type: "missing", path: join(root, HASH), cause: { code: "ENOTDIR" } });
    });

    test("a complete hash directory is reused, thus no extract runs", () => {
        const first = extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();
        // A file that the archive does not carry proves the reuse. A second extract replaces the whole tree
        // under one rename, thus it removes this file.
        const witness = join(first.skillsDir, "witness.txt");
        writeFileSync(witness, "keep me");

        const second = extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();

        expect(second).toEqual(first);
        expect(readFileSync(witness, "utf8")).toBe("keep me");
    });

    test("an absent content hash gives no_content_hash, and it writes nothing", () => {
        const error = extractContent({ archivePath: join(root, "content.pack"), contentDir: root, contentHash: undefined })._unsafeUnwrapErr();

        expect(error).toEqual({ type: "no_content_hash" });
        expect(readdirSync(root)).toEqual([]);
    });

    test("the extract prunes a stale hash directory, and it spares a .tmp- sibling", () => {
        const stale = join(root, "0123456789abcdef");
        mkdirSync(join(stale, "skills"), { recursive: true });
        // Another process can be in the middle of an extract under its own pid, thus a staging directory
        // survives the prune.
        const staging = join(root, ".tmp-0123456789abcdef-4242");
        mkdirSync(staging, { recursive: true });

        extractContent({ archivePath: writeArchive(), contentDir: root, contentHash: HASH })._unsafeUnwrap();

        expect(existsSync(stale)).toBe(false);
        expect(existsSync(staging)).toBe(true);
    });

    test("an archive path that names no file gives archive_read_failed", () => {
        const error = extractContent({ archivePath: join(root, "absent.pack"), contentDir: root, contentHash: HASH })._unsafeUnwrapErr();

        expect(error.type).toBe("archive_read_failed");
    });
});
