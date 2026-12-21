import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { gzipSync } from "node:zlib";

import { zipSync } from "fflate";

import { archiveKindOf, extractTarStream, extractZipStream, listArchive, MAX_ZIP_ENTRIES, readArchiveEntry, type ExtractOpts } from "../archive.js";

/** One tar header block for a regular file, with the checksum that a reader does not check. */
function tarHeader(name: string, size: number, type = "0"): Buffer {
    const header = Buffer.alloc(512);
    header.write(name.slice(0, 100), 0, "utf8");
    header.write(size.toString(8).padStart(11, "0"), 124, "ascii");
    header.write(type, 156, "ascii");
    header.write("ustar", 257, "ascii");
    return header;
}

function padded(data: Buffer): Buffer {
    return Buffer.concat([data, Buffer.alloc((512 - (data.length % 512)) % 512)]);
}

/** A tar of the files, with a GNU long-name entry for a name over 100 bytes. */
function tarOf(files: Record<string, string>): Buffer {
    const blocks: Buffer[] = [];
    for (const [name, text] of Object.entries(files)) {
        const data = Buffer.from(text);
        if (name.length > 100) {
            const longName = Buffer.from(`${name}\0`);
            blocks.push(tarHeader("././@LongLink", longName.length, "L"), padded(longName));
        }
        blocks.push(tarHeader(name, data.length), padded(data));
    }
    blocks.push(Buffer.alloc(1024));
    return Buffer.concat(blocks);
}

/** An extraction that takes each entry at its own path. */
const ALL: ExtractOpts = { place: (segments) => segments, maxFiles: 1000, byteRefusal: () => undefined };

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

describe("archiveKindOf", () => {
    test("names each kind by its extension, and nothing for another file", () => {
        expect(["a.zip", "a.tar", "a.tar.gz", "a.TGZ", "a.csv.gz", "a.csv"].map(archiveKindOf)).toEqual([
            "zip",
            "tar",
            "tar-gzip",
            "tar-gzip",
            "gzip",
            undefined,
        ]);
    });
});

describe("a tar", () => {
    const longName = `${"deep/".repeat(25)}counts.csv`;
    const tar = tarOf({ "GSE1/meta.tsv": "a\tb\n1\t2\n", [longName]: "gene,n\nTP53,4\n" });

    test("lists each regular file, also one with a long name, and reads one", () => {
        expect(listArchive("tar", "x.tar", tar)._unsafeUnwrap()).toEqual([
            { name: "GSE1/meta.tsv", bytes: 8 },
            { name: longName, bytes: 14 },
        ]);
        expect(readArchiveEntry("tar", "x.tar", tar, longName, 1024)._unsafeUnwrap().toString()).toBe("gene,n\nTP53,4\n");
    });

    test("a tar.gz reads the same, and an entry over the cap or absent is refused", () => {
        const gz = gzipSync(tar);
        expect(readArchiveEntry("tar-gzip", "x.tgz", gz, "GSE1/meta.tsv", 1024)._unsafeUnwrap().toString()).toBe("a\tb\n1\t2\n");
        expect(readArchiveEntry("tar-gzip", "x.tgz", gz, "GSE1/meta.tsv", 4)._unsafeUnwrapErr()).toEqual({ kind: "too_large", bytes: 8 });
        expect(readArchiveEntry("tar-gzip", "x.tgz", gz, "none.csv", 1024)._unsafeUnwrapErr()).toEqual({ kind: "not_found" });
    });
});

describe("a zip", () => {
    const zip = Buffer.from(zipSync({ "GSE1/counts.csv": Buffer.from("gene,n\nTP53,4\n"), "GSE1/": new Uint8Array() }));

    test("lists its files from the index, with no directory, and reads one", () => {
        expect(listArchive("zip", "x.zip", zip)._unsafeUnwrap()).toEqual([{ name: "GSE1/counts.csv", bytes: 14 }]);
        expect(readArchiveEntry("zip", "x.zip", zip, "GSE1/counts.csv", 1024)._unsafeUnwrap().toString()).toBe("gene,n\nTP53,4\n");
    });

    test("refuses an entry whose size passes the cap before it decompresses, and a damaged zip", () => {
        expect(readArchiveEntry("zip", "x.zip", zip, "GSE1/counts.csv", 4)._unsafeUnwrapErr()).toEqual({ kind: "too_large", bytes: 14 });
        expect(listArchive("zip", "x.zip", Buffer.from("not a zip"))._unsafeUnwrapErr().kind).toBe("unparsable");
    });
});

/** The end records of a zip64 whose index declares `count` entries, and holds none, after `padding` zero bytes. */
function zip64Claiming(count: number, padding = 0): Buffer {
    const record = Buffer.alloc(56);
    record.writeUInt32LE(0x06064b50, 0);
    record.writeUInt32LE(count, 32);
    const locator = Buffer.alloc(20);
    locator.writeUInt32LE(0x07064b50, 0);
    locator.writeUInt32LE(padding, 8);
    const end = Buffer.alloc(22);
    end.writeUInt32LE(0x06054b50, 0);
    end.writeUInt16LE(0xffff, 8);
    end.writeUInt16LE(0xffff, 10);
    return Buffer.concat([Buffer.alloc(padding), record, locator, end]);
}

/** A zip of one entry whose local header and index understate its decompressed size as `claimed` bytes. */
function zipUnderstating(name: string, content: Uint8Array, claimed: number): Buffer {
    const zip = Buffer.from(zipSync({ [name]: content }));
    zip.writeUInt32LE(claimed, zip.indexOf(Buffer.from([0x50, 0x4b, 0x03, 0x04])) + 22);
    zip.writeUInt32LE(claimed, zip.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02])) + 24);
    return zip;
}

describe("a zip bomb", () => {
    test("an index that declares more entries than its bytes hold gives a refusal and no entries", () => {
        expect(listArchive("zip", "x.zip", zip64Claiming(0xffffffff))._unsafeUnwrapErr()).toEqual({
            kind: "unparsable",
            detail: `the zip index names more than ${String(MAX_ZIP_ENTRIES)} entries, or more entries than the zip holds`,
        });
    });

    test("an index with more entries than the absolute cap gives a refusal, also when its bytes could hold them", () => {
        const padded = zip64Claiming(MAX_ZIP_ENTRIES + 1, (MAX_ZIP_ENTRIES + 2) * 46);

        expect(listArchive("zip", "x.zip", padded)._unsafeUnwrapErr().kind).toBe("unparsable");
    });

    test("lists each entry of a zip of many small files", () => {
        const files: Record<string, Uint8Array> = {};
        for (let i = 0; i < 2000; i++) files[`set/f${String(i)}.txt`] = new Uint8Array([i % 256]);

        expect(listArchive("zip", "x.zip", Buffer.from(zipSync(files)))._unsafeUnwrap()).toHaveLength(2000);
    });

    test("refuses an entry whose index understates its size, before it inflates", () => {
        const zip = zipUnderstating(
            "docProps/app.xml",
            new Uint8Array(4 * 1024 * 1024).map((_, i) => (i * 7919) % 251),
            100,
        );

        expect(readArchiveEntry("zip", "x.zip", zip, "docProps/app.xml", 1024)._unsafeUnwrapErr()).toEqual({
            kind: "unparsable",
            detail: "the entry docProps/app.xml declares a size smaller than its data",
        });
    });
});

/** A zip whose index names `name` twice: first with `first`, then with `second`. */
function zipNamingTwice(name: string, first: Uint8Array, second: Uint8Array): Buffer {
    const twin = `${name.slice(0, -1)}\u0000`;
    const zip = Buffer.from(zipSync({ [name]: first, [twin]: second }));
    for (let at = zip.indexOf(twin); at !== -1; at = zip.indexOf(twin, at + 1)) zip.write(name, at);
    return zip;
}

describe("a zip that names one entry twice", () => {
    test("reads only the first entry of the name, and never decompresses the second", () => {
        const zip = zipNamingTwice("docProps/app.xml", new TextEncoder().encode("<Pages>4</Pages>"), new Uint8Array(2048));

        expect(readArchiveEntry("zip", "x.zip", zip, "docProps/app.xml", 1024)._unsafeUnwrap().toString()).toBe("<Pages>4</Pages>");
    });
});

describe("a gzip-compressed file", () => {
    const gz = gzipSync(Buffer.from("gene,n\nTP53,4\n"));

    test("is one entry under its name with no .gz, and a read past the cap is refused", () => {
        expect(listArchive("gzip", "runs/counts.csv.gz", gz)._unsafeUnwrap()).toEqual([{ name: "counts.csv", bytes: 14 }]);
        expect(readArchiveEntry("gzip", "runs/counts.csv.gz", gz, "counts.csv", 1024)._unsafeUnwrap().toString()).toBe("gene,n\nTP53,4\n");
        expect(readArchiveEntry("gzip", "runs/counts.csv.gz", gz, "counts.csv", 4)._unsafeUnwrapErr()).toEqual({ kind: "too_large", bytes: undefined });
    });
});

describe("a streamed extraction", () => {
    function chunks(data: Buffer, size = 700): Readable {
        const pieces: Buffer[] = [];
        for (let offset = 0; offset < data.length; offset += size) pieces.push(data.subarray(offset, offset + size));
        return Readable.from(pieces);
    }

    let dest = "";
    beforeEach(async () => {
        dest = await mkdtemp(join(tmpdir(), "extract-"));
    });
    afterEach(async () => {
        await rm(dest, { recursive: true, force: true });
    });

    test("a tar writes each file, also one with a long name, and skips a link", async () => {
        const longName = `${"deep/".repeat(25)}counts.csv`;
        const tar = tarOf({ "GSE1/meta.tsv": "a\tb\n", [longName]: "gene,n\n" });
        const withLink = Buffer.concat([tarHeader("GSE1/link", 0, "2"), tar]);
        const summary = (await extractTarStream(chunks(withLink), dest, ALL))._unsafeUnwrap();
        expect(summary).toEqual({
            files: [
                { path: "GSE1/meta.tsv", sizeBytes: 4, sha256: sha256("a\tb\n") },
                { path: longName, sizeBytes: 7, sha256: sha256("gene,n\n") },
            ],
            skippedLinks: 1,
            leftOut: 0,
            clashes: 0,
        });
        expect(await readFile(join(dest, "GSE1/meta.tsv"), "utf8")).toBe("a\tb\n");
        expect(await readFile(join(dest, longName), "utf8")).toBe("gene,n\n");
        expect(await readdir(join(dest, "GSE1"))).toEqual(["meta.tsv"]);
    });

    test("a tar entry that leaves the directory stops the extraction, and writes nothing outside", async () => {
        const inner = join(dest, "inner");
        await mkdir(inner);
        const refusal = (await extractTarStream(chunks(tarOf({ "../../escape.txt": "x" })), inner, ALL))._unsafeUnwrapErr();
        expect(refusal).toEqual({ kind: "unsafe_entry", entry: "../../escape.txt" });
        expect(await readdir(dest)).toEqual(["inner"]);
        expect((await extractTarStream(chunks(tarOf({ "/etc/x": "x" })), inner, ALL))._unsafeUnwrapErr()).toEqual({ kind: "unsafe_entry", entry: "/etc/x" });
    });

    test("a tar that ends inside an entry is unparsable", async () => {
        const tar = tarOf({ "a.txt": "x".repeat(2000) });
        const refusal = (await extractTarStream(chunks(tar.subarray(0, 1024)), dest, ALL))._unsafeUnwrapErr();
        expect(refusal.kind).toBe("unparsable");
    });

    test("a zip writes each file", async () => {
        const zip = Buffer.from(zipSync({ "set/": {}, "set/a.gmt": new TextEncoder().encode("HALLMARK_X\tna\tTP53\n".repeat(500)) }));
        const summary = (await extractZipStream(chunks(zip), dest, ALL))._unsafeUnwrap();
        expect(summary.files.map((file) => file.path)).toEqual(["set/a.gmt"]);
        expect(await readFile(join(dest, "set/a.gmt"), "utf8")).toBe("HALLMARK_X\tna\tTP53\n".repeat(500));
    });

    test("the first of two entries with one path wins, and the second counts as a clash", async () => {
        const tar = Buffer.concat([tarOf({ "a.txt": "first" }).subarray(0, 1024), tarOf({ "a.txt": "second" })]);
        const summary = (await extractTarStream(chunks(tar), dest, ALL))._unsafeUnwrap();
        expect(summary).toMatchObject({ files: [{ path: "a.txt", sizeBytes: 5 }], clashes: 1 });
        expect(await readFile(join(dest, "a.txt"), "utf8")).toBe("first");
    });

    test("an archive with one file past the count stops", async () => {
        const opts = { ...ALL, maxFiles: 1 };
        const tar = tarOf({ "a.txt": "a", "b.txt": "b" });
        const zip = Buffer.from(zipSync({ "a.txt": new Uint8Array(1), "b.txt": new Uint8Array(1) }));
        await mkdir(join(dest, "zip"));
        expect((await extractTarStream(chunks(tar), dest, opts))._unsafeUnwrapErr().kind).toBe("over_limit");
        expect((await extractZipStream(chunks(zip), join(dest, "zip"), opts))._unsafeUnwrapErr().kind).toBe("over_limit");
    });

    test("the bytes of a zip stop at the limit", async () => {
        const opts = { ...ALL, byteRefusal: (bytes: number, fileBytes: number) => (bytes + fileBytes > 10 ? "over 10 bytes" : undefined) };
        const zip = Buffer.from(zipSync({ "a.txt": new Uint8Array(100_000) }));
        expect((await extractZipStream(chunks(zip), dest, opts))._unsafeUnwrapErr()).toEqual({ kind: "over_limit", detail: "over 10 bytes" });
    });

    test("a zip entry that leaves the directory stops the extraction", async () => {
        const zip = Buffer.from(zipSync({ "../x.txt": new TextEncoder().encode("x") }));
        expect((await extractZipStream(chunks(zip), dest, ALL))._unsafeUnwrapErr()).toEqual({ kind: "unsafe_entry", entry: "../x.txt" });
        expect(await readdir(dest)).toEqual([]);
    });
});
