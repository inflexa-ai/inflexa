import { afterEach, describe, expect, test } from "bun:test";
import { createCipheriv } from "node:crypto";
import { closeSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, truncateSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateRawSync } from "node:zlib";

import { randomUUIDv7 } from "bun";
import { bundleSummaryOf, formatBundleVerdict } from "@inflexa-ai/prov-kernel";
import { z } from "zod";

import { logServiceFixture, writeBundleDir } from "../../../test_support/bundle_dir.ts";
import { present } from "../../../lib/present.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { writeLegacyExport } from "../../../test_support/legacy_export.ts";
import { awaitOk } from "../../../test_support/result.ts";
import {
    MAX_RECEIPTS,
    MAX_SMALL_FILE,
    MAX_ZIP_CENTRAL_DIR_BYTES,
    MAX_ZIP_ENTRIES,
    __setReleaseTrustJsonForTest,
    describeVerifyFileError,
    formatTrustLine,
    loadTrustFile,
    openDirectoryBundle,
    openZipBundle,
    verifyExportFile,
    verifyOutcomeExitCode,
} from "../verify_file.ts";
import { buildZip, filesToZip, type ZipEntrySpec } from "./zip_fixture.ts";

const bundleVectors = parsedJson(
    readFileSync(new URL("../../../../../prov-kernel/vectors/bundle.json", import.meta.url), "utf8"),
    z.strictObject({
        trust: z.looseObject({}),
        base: z.record(z.string(), z.string()),
        cases: z.array(
            z.object({
                name: z.string(),
                rule: z.string(),
                trust: z.looseObject({}).optional(),
                receipts: z.array(z.string()).optional(),
                change: z.record(z.string(), z.string().nullable()),
            }),
        ),
    }),
);

const tempDirs: string[] = [];

function makeTempDir(): string {
    const dir = join(tmpdir(), `prov-verify-file-test-${randomUUIDv7()}`);
    mkdirSync(dir, { recursive: true });
    tempDirs.push(dir);
    return dir;
}

afterEach(() => {
    __setReleaseTrustJsonForTest(null);
    for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("verifyExportFile — proof bundles (directory and ZIP)", () => {
    test("confirmed proof bundle directory with receipt and without receipt", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        const trustPath = join(dir, "trust.json");
        const receiptPath = join(dir, "receipt.txt");
        writeBundleDir(bundleDir, logServiceFixture.files);
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        writeFileSync(receiptPath, logServiceFixture.receipts[0] ?? "");

        const withReceipt = await awaitOk(verifyExportFile(bundleDir, { trustPath, receiptPaths: [receiptPath] }));
        expect(withReceipt.kind).toBe("bundle");
        if (withReceipt.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(withReceipt.verdict)).toBe("confirmed");
        expect(withReceipt.verdict.results.receipts.state).toBe("pass");
        expect(withReceipt.trust).toEqual({ kind: "file", path: trustPath });
        expect(verifyOutcomeExitCode(withReceipt)).toBe(0);

        const withoutReceipt = await awaitOk(verifyExportFile(bundleDir, { trustPath }));
        expect(withoutReceipt.kind).toBe("bundle");
        if (withoutReceipt.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(withoutReceipt.verdict)).toBe("confirmed");
        expect(formatBundleVerdict(withoutReceipt.verdict)).toStartWith("Confirmed. No receipt was compared.");
        expect(verifyOutcomeExitCode(withoutReceipt)).toBe(0);
    });

    test.each([
        ["deflate", { method: 8 as const }, {}],
        ["stored", { method: 0 as const }, {}],
        ["data-descriptor signed (bit 3)", { method: 8 as const, dataDescriptor: true }, {}],
        ["Zip64", { method: 8 as const, zip64: true }, { zip64Eocd: true }],
        ["Zip64 + data-descriptor", { method: 8 as const, zip64: true, dataDescriptor: true }, { zip64Eocd: true }],
        ["streamed LFH-Zip64 + bit-3 descriptor with 32-bit CD sizes", { method: 8 as const, streamedLfhZip64: true }, {}],
    ])("confirmed proof bundle ZIP archive (%s) passes offline verification", async (_label, entryOpts, zipOpts) => {
        const dir = makeTempDir();
        const zipPath = join(dir, "bundle.zip");
        const trustPath = join(dir, "trust.json");
        const receiptPath = join(dir, "receipt.txt");
        writeFileSync(zipPath, filesToZip(logServiceFixture.files, entryOpts, zipOpts));
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        writeFileSync(receiptPath, logServiceFixture.receipts[0] ?? "");

        const outcome = await awaitOk(verifyExportFile(zipPath, { trustPath, receiptPaths: [receiptPath] }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        expect(verifyOutcomeExitCode(outcome)).toBe(0);
    });

    // The bundle format: "A verifier takes no fact from this file" (`policy.txt`), and "A reader ignores a file that this
    // section does not name".
    test("damage in `policy.txt` changes no verdict, in a folder and in a ZIP archive", async () => {
        const files = { ...logServiceFixture.files, "policy.txt": "damaged" };
        await expectConfirmedInBoth(files, filesToZip(files));
    });

    test.each([
        { name: "stored", entry: { method: 0 } },
        { name: "stored and streamed", entry: { method: 0, dataDescriptor: true } },
        { name: "deflated and streamed", entry: { dataDescriptor: true } },
    ])("an empty file of the format ($name) changes no verdict", async ({ entry }) => {
        const files = { ...logServiceFixture.files, "consistency/8-8.txt": "" };
        const full = Object.entries(logServiceFixture.files).map(([name, text]) => ({ name, data: Buffer.from(text) }));
        const zip = buildZip([...full, { name: "consistency/8-8.txt", data: Buffer.alloc(0), ...entry }]);
        await expectConfirmedInBoth(files, zip);
    });

    test.each(["log", "keys/2"])("a file `%s`, where the format has an optional folder, changes no verdict in a folder and in a ZIP archive", async (name) => {
        const files = Object.fromEntries(Object.entries(logServiceFixture.files).filter(([path]) => !path.startsWith(`${name}/`)));
        files[name] = "a note";
        await expectConfirmedInBoth(files, filesToZip(files));
    });

    async function expectConfirmedInBoth(files: Record<string, string>, zip: Buffer): Promise<void> {
        const dir = makeTempDir();
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, files);
        const zipPath = join(dir, "bundle.zip");
        writeFileSync(zipPath, zip);
        for (const path of [bundleDir, zipPath]) {
            const outcome = await awaitOk(verifyExportFile(path, { trustPath }));
            if (outcome.kind !== "bundle") throw new Error("expected bundle");
            expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        }
    }

    const document = { name: "document.prov.json", data: Buffer.from('{"forged":true}') };
    const forged = buildZip([document]);
    const forgedLocal = forged.subarray(0, forged.readUInt32LE(forged.length - 6));
    const policy = Buffer.from("policy");
    test.each<{ name: string; extra: ZipEntrySpec; detail: string }>([
        {
            name: "after the deflate stream of a file that the kernel does not read",
            extra: { name: "note.txt", data: policy, rawCompressed: Buffer.concat([deflateRawSync(policy), forgedLocal]) },
            detail: 'bytes after the deflate stream of "note.txt"',
        },
        {
            name: "after such a deflate stream, in a streamed entry",
            extra: { name: "note.txt", data: policy, rawCompressed: Buffer.concat([deflateRawSync(policy), forgedLocal]), dataDescriptor: true },
            detail: 'bytes after the deflate stream of "note.txt"',
        },
        {
            name: "in a stored entry with content and a data descriptor",
            extra: { name: "note.txt", data: Buffer.concat([policy, forgedLocal]), method: 0, dataDescriptor: true },
            detail: 'stored entry "note.txt" has content and a data descriptor',
        },
        {
            name: "that is empty, with a data descriptor that has no signature",
            extra: { name: "note.txt", data: Buffer.alloc(0), method: 0, dataDescriptor: true, unsignedDataDescriptor: true },
            detail: 'invalid or mismatched data descriptor for "note.txt"',
        },
        {
            name: "with Zip64 sizes only in the central directory, and a data descriptor",
            extra: { name: "note.txt", data: policy, dataDescriptor: true, zip64: true, omitLfhZip64: true },
            detail: 'Zip64 sizes of a streamed entry only in the central directory for "note.txt"',
        },
        { name: "with a name in another case", extra: { ...document, name: "Document.prov.json" }, detail: 'duplicate entry name "Document.prov.json"' },
        ...[
            "document.prov.json.",
            "document.prov.json ",
            "document.prov.json:x",
            "DOCUME~1.JSO",
            "document.prov.json;1",
            "document.prov.json;",
            "a?b",
            "a\\b",
        ].map((name) => ({
            name: `with the name "${name}"`,
            extra: { ...document, name },
            detail: `the entry name "${name}" has a character or a form that not each tool keeps`,
        })),
        {
            name: "below a file",
            extra: { ...document, name: "Document.prov.json/x" },
            detail: 'entry "Document.prov.json/x" is below the file "document.prov.json"',
        },
        {
            name: "with the DOS attribute of a folder",
            extra: { name: "note.txt", data: policy, attributes: 0x10 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the DOS attribute of a volume label",
            extra: { name: "note.txt", data: policy, attributes: 0x08 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        { name: "with too much data", extra: { name: "note.txt", data: policy, overrideUncomp: 3 }, detail: 'more data than the declared size of "note.txt"' },
        {
            name: "with less data",
            extra: { name: "note.txt", data: policy, overrideUncomp: 99 },
            detail: 'uncompressed size mismatch for "note.txt" (expected 99, got 6)',
        },
        { name: "with a wrong CRC", extra: { name: "note.txt", data: policy, method: 0, overrideCrc: 1 }, detail: 'CRC-32 mismatch for "note.txt"' },
        { name: "with a wrong CRC in deflate", extra: { name: "note.txt", data: policy, overrideCrc: 1 }, detail: 'CRC-32 mismatch for "note.txt"' },
        {
            name: "with the Windows attribute of a link",
            extra: { name: "note.txt", data: policy, attributes: 0x400, host: 0 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the Windows attribute of a link on a folder",
            extra: { name: "d/", data: Buffer.alloc(0), method: 0, attributes: 0x410, host: 10 },
            detail: 'entry "d/" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the Windows attribute of a device",
            extra: { name: "note.txt", data: policy, attributes: 0x40, host: 0 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the DOS attribute of a volume label on a folder",
            extra: { name: "d/", data: Buffer.alloc(0), method: 0, attributes: 0x18, host: 0 },
            detail: 'entry "d/" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the Unix type of a link in the low half of the attributes",
            extra: { name: "note.txt", data: policy, attributes: 0xa000, host: 3 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the Unix type of a folder in the low half of the attributes, on macOS",
            extra: { name: "note.txt", data: policy, attributes: 0x4000, host: 19 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "with the matching Unix type only in the low half of the attributes",
            extra: { name: "note.txt", data: policy, attributes: 0x81a4, host: 3 },
            detail: 'entry "note.txt" has a file type that does not match its name, or that is not in its usual place',
        },
        {
            name: "of an Amiga host",
            extra: { name: "note.txt", data: policy, host: 1 },
            detail: `unsupported ZIP host 1 at entry ${String(Object.keys(logServiceFixture.files).length)}`,
        },
        {
            name: "that is a folder with content",
            extra: { name: "d/", data: policy },
            detail: 'directory entry "d/" has non-empty data',
        },
        {
            name: "that is a folder with a CRC",
            extra: { name: "d/", data: Buffer.alloc(0), method: 0, overrideCrc: 1 },
            detail: 'CRC-32 mismatch for "d/"',
        },
        {
            name: "that is a deflated folder with bytes after its stream",
            extra: { name: "d/", data: Buffer.alloc(0), rawCompressed: Buffer.concat([deflateRawSync(Buffer.alloc(0)), forgedLocal]) },
            detail: 'bytes after the deflate stream of "d/"',
        },
    ])("a good bundle with an entry $name is not confirmed", async ({ extra, detail }) => {
        const dir = makeTempDir();
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        const path = join(dir, "bundle.zip");
        const good = Object.entries(logServiceFixture.files).map(([name, text]) => ({ name, data: Buffer.from(text) }));
        writeFileSync(path, buildZip([...good, extra]));
        expect((await verifyExportFile(path, { trustPath }))._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail });
    });

    test.each([
        { name: "Document.prov.json", detail: 'duplicate entry name "document.prov.json"' },
        { name: "document.prov.json/x", detail: 'entry "document.prov.json/x" is below the file "document.prov.json"' },
    ])("a good bundle after a first entry `$name` is not confirmed", async ({ name, detail }) => {
        const path = join(makeTempDir(), "bundle.zip");
        const good = Object.entries(logServiceFixture.files).map(([file, text]) => ({ name: file, data: Buffer.from(text) }));
        writeFileSync(path, buildZip([{ ...document, name }, ...good]));
        expect((await openZipBundle(path))._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail });
    });

    test("a folder of the format in another case is not absent, because macOS and Windows extract it to the same folder", async () => {
        const dir = makeTempDir();
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));
        const path = join(dir, "bundle.zip");
        writeFileSync(
            path,
            buildZip(
                Object.entries(logServiceFixture.files).map(([name, text]) => ({
                    name: name.startsWith("log/") ? `L${name.slice(1)}` : name,
                    data: Buffer.from(text),
                })),
            ),
        );
        const error = (await verifyExportFile(path, { trustPath }))._unsafeUnwrapErr();
        if (error.type !== "archive_corrupt") throw new Error("expected archive_corrupt");
        expect(error.detail).toStartWith('entry "Log/');
        expect(error.detail).toEndWith("in another case");
    });

    test.each<{ name: string; extra: Partial<ZipEntrySpec> }>([
        ...[0x0002, 0x0004, 0x0006, 0x0800].map((flags) => ({ name: `the flags 0x${flags.toString(16)}`, extra: { flags } })),
        ...[0, 3, 10, 11, 14, 19].map((host) => ({ name: `the host ${String(host)}`, extra: { host } })),
        { name: "each other attribute of Windows", extra: { attributes: 0xfba7 } },
        { name: "a Unix type and the low bits of ditto and 7-Zip", extra: { attributes: 0x81a4c000, host: 3 } },
        { name: "each character of a name", extra: { name: "a ()+,-.=@_/Z9" } },
        { name: "a folder with the attributes of Unix and DOS", extra: { name: "d/", data: Buffer.alloc(0), method: 0, attributes: 0x41ed0010 } },
        { name: "a deflated and streamed folder", extra: { name: "d/", data: Buffer.alloc(0), dataDescriptor: true } },
    ])("a good bundle with an entry that has $name is confirmed", async ({ extra }) => {
        const good = Object.entries(logServiceFixture.files).map(([name, text]) => ({ name, data: Buffer.from(text) }));
        await expectConfirmedInBoth(logServiceFixture.files, buildZip([...good, { name: "note.txt", data: policy, ...extra }]));
    });

    test.each([
        { name: "a text", comment: Buffer.from("a comment"), extra: 0, detail: "the archive does not end with its end record: it is cut, or it has a comment" },
        { name: "another archive", comment: forged, extra: 0, detail: "bytes that no part of the ZIP archive claims" },
        {
            name: "another archive and one byte",
            comment: Buffer.concat([forged, Buffer.of(0)]),
            extra: 0,
            detail: "the archive does not end with its end record: it is cut, or it has a comment",
        },
        {
            name: "a byte that the end record does not claim",
            comment: Buffer.from("x"),
            extra: 1,
            detail: "the archive does not end with its end record: it is cut, or it has a comment",
        },
        {
            name: "a length with no comment",
            comment: Buffer.alloc(0),
            extra: -1,
            detail: "the archive does not end with its end record: it is cut, or it has a comment",
        },
    ])("a good bundle with an archive comment is not confirmed: $name", async ({ comment, extra, detail }) => {
        const dir = makeTempDir();
        const path = join(dir, "bundle.zip");
        const zip = filesToZip(logServiceFixture.files);
        zip.writeUInt16LE(comment.length - extra, zip.length - 2);
        writeFileSync(path, Buffer.concat([zip, comment]));
        expect((await openZipBundle(path))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path,
            detail,
        });
    });

    test("a file is not a folder for a name that only starts in the same way", async () => {
        const names = ["a", "a.b", "a b/x", "a-b/x", "B", "c/", "c/x"];
        const path = join(makeTempDir(), "bundle.zip");
        writeFileSync(path, buildZip(names.map((name) => ({ name, data: Buffer.alloc(0), method: 0 }))));
        await (await openZipBundle(path))._unsafeUnwrap().close();
    });

    test("the entries that the kernel does not read count for the limit of compressed bytes", async () => {
        const path = join(makeTempDir(), "bundle.zip");
        const data = Buffer.from("12345678");
        writeFileSync(path, buildZip(["a", "b"].map((name) => ({ name, data, method: 0 }))));
        for (const { max, isRefused } of [
            { max: 16, isRefused: false },
            { max: 15, isRefused: true },
        ]) {
            const opened = (await openZipBundle(path, { maxCompressedReadBytes: max }))._unsafeUnwrap();
            try {
                await awaitOk(opened.files.read("a", 8));
                const rest = await opened.decodeRest();
                if (isRefused) {
                    expect(rest._unsafeUnwrapErr()).toEqual({ type: "archive_limit", path, detail: "total compressed bytes read exceeds 15" });
                } else {
                    expect(rest.isOk()).toBe(true);
                }
            } finally {
                await opened.close();
            }
        }
    });

    // The content is shorter than its declared size, thus an archive below the limit fails later, with another error.
    test.each<{ over: number; error: { type: "archive_corrupt" | "archive_limit"; detail: string } }>([
        { over: 0, error: { type: "archive_corrupt", detail: 'uncompressed size mismatch for "a" (expected 536870912, got 6)' } },
        { over: 1, error: { type: "archive_limit", detail: "the entries that the verification does not read exceed 1073741824 bytes" } },
    ])("the entries that the kernel does not read have a limit together: $over bytes over it", async ({ over, error }) => {
        const path = join(makeTempDir(), "bundle.zip");
        const half = 512 * 1024 * 1024;
        writeFileSync(
            path,
            buildZip([
                { name: "a", data: policy, overrideUncomp: half },
                { name: "b", data: policy, overrideUncomp: half + over },
            ]),
        );
        const opened = (await openZipBundle(path))._unsafeUnwrap();
        try {
            expect((await opened.decodeRest())._unsafeUnwrapErr()).toEqual({ ...error, path });
        } finally {
            await opened.close();
        }
    });

    test("ZIP archive with empty directory entries still verifies cleanly", async () => {
        const dir = makeTempDir();
        const zipPath = join(dir, "with-dirs.zip");
        const trustPath = join(dir, "trust.json");
        const specs: ZipEntrySpec[] = [
            { name: "history/", data: new Uint8Array(0), method: 0 },
            ...Object.entries(logServiceFixture.files).map(([name, text]) => ({ name, data: Buffer.from(text, "utf8") })),
        ];
        writeFileSync(zipPath, buildZip(specs));
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const outcome = await awaitOk(verifyExportFile(zipPath, { trustPath }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        expect(verifyOutcomeExitCode(outcome)).toBe(0);
    });

    test("a stored bundle directory or bundle ZIP is accepted as a --receipt", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        const receiptZip = join(dir, "receipt-bundle.zip");
        const trustPath = join(dir, "trust.json");
        writeBundleDir(bundleDir, logServiceFixture.files);
        writeFileSync(receiptZip, filesToZip({ "checkpoint.txt": logServiceFixture.receipts[0] ?? "" }));
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const outcome = await awaitOk(verifyExportFile(bundleDir, { trustPath, receiptPaths: [bundleDir, receiptZip] }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        expect(outcome.verdict.results.receipts.state).toBe("pass");
    });

    test("magic-sniffed ZIP bundle and ZIP receipt (without .zip suffix) verify and take precedence over .sig.json", async () => {
        const dir = makeTempDir();
        const binPath = join(dir, "bundle.bin");
        const receiptBinPath = join(dir, "receipt.bin");
        const trustPath = join(dir, "trust.json");
        writeFileSync(binPath, filesToZip(logServiceFixture.files));
        writeFileSync(`${binPath}.sig.json`, '{"not":"a valid attestation"}');
        writeFileSync(receiptBinPath, filesToZip({ "checkpoint.txt": logServiceFixture.receipts[0] ?? "" }));
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const outcome = await awaitOk(verifyExportFile(binPath, { trustPath, receiptPaths: [receiptBinPath] }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        expect(outcome.verdict.results.receipts.state).toBe("pass");
    });

    test("ZIP archive takes precedence over a .sig.json sidecar beside it", async () => {
        const dir = makeTempDir();
        const zipPath = join(dir, "bundle.zip");
        const trustPath = join(dir, "trust.json");
        writeFileSync(zipPath, filesToZip(logServiceFixture.files));
        writeFileSync(`${zipPath}.sig.json`, '{"not":"a valid attestation"}');
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const outcome = await awaitOk(verifyExportFile(zipPath, { trustPath }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
    });

    test("bundle without --trust returns no-trust (exit 2) when release has no trust file, uses release trust when configured, and refuses malformed release trust", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        writeBundleDir(bundleDir, logServiceFixture.files);

        const noTrust = await awaitOk(verifyExportFile(bundleDir));
        expect(noTrust).toEqual({ kind: "no-trust" });
        expect(verifyOutcomeExitCode(noTrust)).toBe(2);

        __setReleaseTrustJsonForTest(JSON.stringify(logServiceFixture.trust));
        const withRelease = await awaitOk(verifyExportFile(bundleDir));
        expect(withRelease.kind).toBe("bundle");
        if (withRelease.kind !== "bundle") throw new Error("expected bundle");
        expect(withRelease.trust).toEqual({ kind: "release" });
        expect(bundleSummaryOf(withRelease.verdict)).toBe("confirmed");
        expect(verifyOutcomeExitCode(withRelease)).toBe(0);

        __setReleaseTrustJsonForTest("{malformed release trust");
        expect((await verifyExportFile(bundleDir))._unsafeUnwrapErr()).toEqual({
            type: "trust_unreadable",
            path: "release trust file",
            detail: "not a valid trust file JSON object",
        });
    });

    test("bundle cannot confirm (missing head claim, declared reset) exits 2; conflict and fork exit 1", async () => {
        const dir = makeTempDir();
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        // Missing head claim -> cannot confirm (exit 2)
        const noHeadDir = join(dir, "no-head");
        writeBundleDir(noHeadDir, { ...logServiceFixture.files, "head.intoto.json": null });
        const noHead = await awaitOk(verifyExportFile(noHeadDir, { trustPath }));
        expect(noHead.kind).toBe("bundle");
        if (noHead.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(noHead.verdict)).toBe("cannot confirm");
        expect(verifyOutcomeExitCode(noHead)).toBe(2);

        // Changed document -> DOCUMENT_DIFFERS conflict (exit 1)
        const tamperedDir = join(dir, "tampered");
        writeBundleDir(tamperedDir, { ...logServiceFixture.files, "document.prov.json": '{"prefix":{"inflexa":"https://inflexa.ai/prov#"}}' });
        const tampered = await awaitOk(verifyExportFile(tamperedDir, { trustPath }));
        expect(tampered.kind).toBe("bundle");
        if (tampered.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(tampered.verdict)).toBe("failed");
        expect(tampered.verdict.results.bytes.reasons.map((r) => r.code)).toContain("DOCUMENT_DIFFERS");
        expect(verifyOutcomeExitCode(tampered)).toBe(1);

        // Declared reset and fork from kernel vectors
        const vectorTrustPath = join(dir, "vector-trust.json");
        writeFileSync(vectorTrustPath, JSON.stringify(bundleVectors.trust));

        const resetCase = bundleVectors.cases.find((c) => c.name === "a successor, and a receipt of the old log");
        if (resetCase === undefined) throw new Error("expected declared-reset vector");
        const resetDir = join(dir, "reset");
        writeBundleDir(resetDir, { ...bundleVectors.base, ...resetCase.change });
        const resetTrustPath = resetCase.trust !== undefined ? join(dir, "reset-trust.json") : vectorTrustPath;
        if (resetCase.trust !== undefined) writeFileSync(resetTrustPath, JSON.stringify(resetCase.trust));
        const resetReceipts = (resetCase.receipts ?? []).map((text, idx) => {
            const p = join(dir, `reset-r-${String(idx)}.txt`);
            writeFileSync(p, text);
            return p;
        });
        const reset = await awaitOk(verifyExportFile(resetDir, { trustPath: resetTrustPath, receiptPaths: resetReceipts }));
        expect(reset.kind).toBe("bundle");
        if (reset.kind !== "bundle") throw new Error("expected bundle");
        expect(reset.verdict.results.receipts.state).toBe("declared reset");
        expect(bundleSummaryOf(reset.verdict)).toBe("cannot confirm");
        expect(verifyOutcomeExitCode(reset)).toBe(2);

        const forkCase = bundleVectors.cases.find((c) => c.name === "two roots of one size");
        if (forkCase === undefined) throw new Error("expected fork vector");
        const forkDir = join(dir, "fork");
        writeBundleDir(forkDir, { ...bundleVectors.base, ...forkCase.change });
        const forkReceipts = (forkCase.receipts ?? []).map((text, idx) => {
            const p = join(dir, `fork-r-${String(idx)}.txt`);
            writeFileSync(p, text);
            return p;
        });
        const fork = await awaitOk(verifyExportFile(forkDir, { trustPath: vectorTrustPath, receiptPaths: forkReceipts }));
        expect(fork.kind).toBe("bundle");
        if (fork.kind !== "bundle") throw new Error("expected bundle");
        expect(fork.verdict.results.receipts.state).toBe("fork");
        expect(verifyOutcomeExitCode(fork)).toBe(1);
    });
});

describe("directory and ZIP security & size bounds", () => {
    test("directory reader refuses symlinks on parent or leaf segments, traversal, and non-files", async () => {
        const dir = makeTempDir();
        const outside = join(dir, "outside.txt");
        writeFileSync(outside, "secret");
        const bundleDir = join(dir, "bundle");
        mkdirSync(join(bundleDir, "history"), { recursive: true });
        mkdirSync(join(bundleDir, "dir-as-file"));
        symlinkSync(outside, join(bundleDir, "checkpoint.txt"));
        symlinkSync(dir, join(bundleDir, "keys"));

        const reader = openDirectoryBundle(bundleDir);
        expect((await reader.read("../outside.txt", 1024))._unsafeUnwrapErr().type).toBe("unsafe_path");
        expect((await reader.read("/etc/passwd", 1024))._unsafeUnwrapErr().type).toBe("unsafe_path");
        expect((await reader.read("a\\b", 1024))._unsafeUnwrapErr().type).toBe("unsafe_path");
        expect((await reader.read("checkpoint.txt", 1024))._unsafeUnwrapErr().type).toBe("unsafe_path");
        expect((await reader.read("keys/0/subject.json", 1024))._unsafeUnwrapErr().type).toBe("unsafe_path");
        expect(await awaitOk(reader.read("dir-as-file", 1024))).toBeNull();
        writeFileSync(join(bundleDir, "file-as-dir"), "x");
        expect(await awaitOk(reader.read("file-as-dir/a.json", 1024))).toBeNull();
        expect(await awaitOk(reader.read("missing.json", 1024))).toBeNull();
        expect(await awaitOk(reader.read("missing/a.json", 1024))).toBeNull();
    });

    test("directory reader preserves symlink + .. root verbatim so it reads the same directory as stat()", async () => {
        const dir = makeTempDir();
        const dirA = join(dir, "a");
        const dirB = join(dir, "b");
        const subB = join(dirB, "sub");
        mkdirSync(dirA, { recursive: true });
        mkdirSync(subB, { recursive: true });
        writeFileSync(join(dirA, "manifest.json"), "from-a", "utf8");
        writeFileSync(join(dirB, "manifest.json"), "from-b", "utf8");
        symlinkSync(subB, join(dirA, "link"));

        // OS `stat(a/link/..)` resolves `link` to `b/sub`, then `..` to `b`.
        const reader = openDirectoryBundle(`${join(dirA, "link")}/..`);
        const got = await awaitOk(reader.read("manifest.json", 1024));
        expect(new TextDecoder().decode(got ?? undefined)).toBe("from-b");
    });

    test.skipIf(process.platform === "win32")("directory reader preserves literal trailing backslash in POSIX directory names", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle\\");
        const trustPath = join(dir, "trust.json");
        writeBundleDir(bundleDir, logServiceFixture.files);
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const outcome = await awaitOk(verifyExportFile(bundleDir, { trustPath }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bundleSummaryOf(outcome.verdict)).toBe("confirmed");
        expect(verifyOutcomeExitCode(outcome)).toBe(0);
    });

    test.skipIf(process.platform === "win32")("directory reader refuses a FIFO inside a bundle without blocking", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        mkdirSync(bundleDir, { recursive: true });
        const fifo = join(bundleDir, "manifest.json");
        expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
        const reader = openDirectoryBundle(bundleDir);
        expect((await reader.read("manifest.json", 1024))._unsafeUnwrapErr()).toEqual({
            type: "unsafe_path",
            path: "manifest.json",
            detail: "expected a regular file",
        });
    });

    test("directory reader caps reads at limit + 1 (including limit = 0), and oversized manifest gives FORMAT_UNSUPPORTED", async () => {
        const dir = makeTempDir();
        const bundleDir = join(dir, "bundle");
        const trustPath = join(dir, "trust.json");
        writeBundleDir(bundleDir, logServiceFixture.files);
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        const reader = openDirectoryBundle(bundleDir);
        const manifestBytes = Buffer.from(logServiceFixture.files["manifest.json"] ?? "", "utf8");
        expect((await awaitOk(reader.read("manifest.json", manifestBytes.length)))?.length).toBe(manifestBytes.length);
        expect((await awaitOk(reader.read("manifest.json", manifestBytes.length - 1)))?.length).toBe(manifestBytes.length);
        expect((await awaitOk(reader.read("manifest.json", 0)))?.length).toBe(1);
        expect(await awaitOk(reader.read("nope.json", 0))).toBeNull();

        // Oversized history page -> LIMIT (exit 2)
        const bigHistoryDir = join(dir, "big-history");
        writeBundleDir(bigHistoryDir, { ...logServiceFixture.files, "history/000000000000.jsonl": "x".repeat(4 * 1024 * 1024 + 1) });
        const bigHistory = await awaitOk(verifyExportFile(bigHistoryDir, { trustPath }));
        expect(bigHistory.kind).toBe("bundle");
        if (bigHistory.kind !== "bundle") throw new Error("expected bundle");
        expect(bigHistory.verdict.results.inclusion.reasons.map((r) => r.code)).toContain("LIMIT");
        expect(verifyOutcomeExitCode(bigHistory)).toBe(2);

        // Oversized manifest.json -> FORMAT_UNSUPPORTED (exit 2)
        const bigManifestDir = join(dir, "big-manifest");
        writeBundleDir(bigManifestDir, { ...logServiceFixture.files, "manifest.json": "x".repeat(MAX_SMALL_FILE + 1) });
        const bigManifest = await awaitOk(verifyExportFile(bigManifestDir, { trustPath }));
        expect(bigManifest.kind).toBe("bundle");
        if (bigManifest.kind !== "bundle") throw new Error("expected bundle");
        expect(bigManifest.verdict.results.inclusion.reasons.map((r) => r.code)).toContain("FORMAT_UNSUPPORTED");
        expect(verifyOutcomeExitCode(bigManifest)).toBe(2);
    });

    test("ZIP reader refuses overlapping entries (nested CD LFH, LFH-extra-level even if unread, and bit-3 descriptor overlap)", async () => {
        const dir = makeTempDir();

        // (a) Genuine CD-level overlap: entry 1's complete valid LFH+name+data sits INSIDE entry 0's stored payload.
        const inner = buildZip([{ name: "b.txt", data: Buffer.from("bbbb"), method: 0 }]);
        const innerCdPos = inner.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        const innerLocal = inner.subarray(0, innerCdPos);
        const outerWithInner = buildZip([
            { name: "a.txt", data: innerLocal, method: 0 },
            { name: "b.txt", data: Buffer.from("bbbb"), method: 0 },
        ]);
        // Entry 0's payload starts at 30 + "a.txt".length = 35; point entry 1's CD localHeaderOffset to 35.
        const cd0 = outerWithInner.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]));
        const cd1 = outerWithInner.indexOf(Buffer.from([0x50, 0x4b, 0x01, 0x02]), cd0 + 4);
        outerWithInner.writeUInt32LE(35, cd1 + 42);
        const nestedPath = join(dir, "overlap-nested-cd.zip");
        writeFileSync(nestedPath, outerWithInner);
        expect((await openZipBundle(nestedPath))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path: nestedPath,
            detail: "overlapping ZIP entries",
        });

        // (b) LFH extra length pushes entry 0's data past entry 1's LFH -> open-time overlap refusal (even if unread).
        const base = buildZip([
            { name: "a.txt", data: Buffer.from("aaaaaaaaaaaaaaaaaaaa"), method: 0 },
            { name: "b.txt", data: Buffer.from("bbbbbbbbbbbbbbbbbbbb"), method: 0 },
        ]);
        const lfhOverlap = Buffer.from(base);
        lfhOverlap.writeUInt16LE(10, 28);
        const lfhOverlapPath = join(dir, "overlap-lfh.zip");
        writeFileSync(lfhOverlapPath, lfhOverlap);
        expect((await openZipBundle(lfhOverlapPath))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path: lfhOverlapPath,
            detail: "overlapping ZIP entries",
        });

        // (c) Genuine bit-3 data-descriptor overlap: entry 1's valid LFH starts directly after the signature of entry 0's
        // descriptor, and its first 12 bytes (`0x04034b50`, `20`, `8`) match the rest of it (`crc=0x04034b50, comp=20, uncomp=8`).
        // Deleting `endOffset = dataEnd + descLen` would fail this test.
        const ddEntry0Lfh = Buffer.alloc(30);
        ddEntry0Lfh.writeUInt32LE(0x04034b50, 0);
        ddEntry0Lfh.writeUInt16LE(20, 4);
        ddEntry0Lfh.writeUInt16LE(0x0008, 6);
        ddEntry0Lfh.writeUInt16LE(8, 8);
        ddEntry0Lfh.writeUInt16LE(5, 26); // "a.txt"
        const ddEntry0Payload = Buffer.alloc(20, 0);
        const ddSignature = Buffer.of(0x50, 0x4b, 0x07, 0x08);
        const entry1Offset = 30 + 5 + 20 + 4;
        const entry1Data = Buffer.from("world");
        const entry1Comp = deflateRawSync(entry1Data);
        const entry1Crc = 0x3a771143; // crc32("world")
        const ddEntry1Lfh = Buffer.alloc(30);
        ddEntry1Lfh.writeUInt32LE(0x04034b50, 0); // u32le(0) = 0x04034b50 == entry0.crc
        ddEntry1Lfh.writeUInt16LE(20, 4); // u32le(4) = 20 == entry0.comp
        ddEntry1Lfh.writeUInt16LE(0, 6);
        ddEntry1Lfh.writeUInt16LE(8, 8); // u32le(8) = 8 == entry0.uncomp
        ddEntry1Lfh.writeUInt16LE(0, 10);
        ddEntry1Lfh.writeUInt32LE(entry1Crc, 14);
        ddEntry1Lfh.writeUInt32LE(entry1Comp.length, 18);
        ddEntry1Lfh.writeUInt32LE(entry1Data.length, 22);
        ddEntry1Lfh.writeUInt16LE(5, 26); // "b.txt"
        const localAll = Buffer.concat([ddEntry0Lfh, Buffer.from("a.txt"), ddEntry0Payload, ddSignature, ddEntry1Lfh, Buffer.from("b.txt"), entry1Comp]);
        const cdh0 = Buffer.alloc(46);
        cdh0.writeUInt32LE(0x02014b50, 0);
        cdh0.writeUInt16LE(20, 4);
        cdh0.writeUInt16LE(20, 6);
        cdh0.writeUInt16LE(0x0008, 8);
        cdh0.writeUInt16LE(8, 10);
        cdh0.writeUInt32LE(0x04034b50, 16);
        cdh0.writeUInt32LE(20, 20);
        cdh0.writeUInt32LE(8, 24);
        cdh0.writeUInt16LE(5, 28);
        cdh0.writeUInt32LE(0, 42);
        const cdh1 = Buffer.alloc(46);
        cdh1.writeUInt32LE(0x02014b50, 0);
        cdh1.writeUInt16LE(20, 4);
        cdh1.writeUInt16LE(20, 6);
        cdh1.writeUInt16LE(0, 8);
        cdh1.writeUInt16LE(8, 10);
        cdh1.writeUInt32LE(entry1Crc, 16);
        cdh1.writeUInt32LE(entry1Comp.length, 20);
        cdh1.writeUInt32LE(entry1Data.length, 24);
        cdh1.writeUInt16LE(5, 28);
        cdh1.writeUInt32LE(entry1Offset, 42);
        const cdAll = Buffer.concat([cdh0, Buffer.from("a.txt"), cdh1, Buffer.from("b.txt")]);
        const eocdAll = Buffer.alloc(22);
        eocdAll.writeUInt32LE(0x06054b50, 0);
        eocdAll.writeUInt16LE(2, 8);
        eocdAll.writeUInt16LE(2, 10);
        eocdAll.writeUInt32LE(cdAll.length, 12);
        eocdAll.writeUInt32LE(localAll.length, 16);
        const ddOverlapPath = join(dir, "overlap-dd.zip");
        writeFileSync(ddOverlapPath, Buffer.concat([localAll, cdAll, eocdAll]));
        expect((await openZipBundle(ddOverlapPath))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path: ddOverlapPath,
            detail: "overlapping ZIP entries",
        });

        // (d) A bit-3 data descriptor with another signature, CRC, or size is rejected explicitly as a descriptor mismatch.
        const ddZip = buildZip([
            { name: "a.txt", data: Buffer.from("hello"), method: 8, dataDescriptor: true },
            { name: "b.txt", data: Buffer.from("world"), method: 0 },
        ]);
        const ddSigPos = ddZip.indexOf(ddSignature);
        for (const at of [0, 4, 8, 12]) {
            const badDd = Buffer.from(ddZip);
            badDd.writeUInt32LE(0x12345678, ddSigPos + at);
            const badDdPath = join(dir, "bad-dd.zip");
            writeFileSync(badDdPath, badDd);
            expect((await openZipBundle(badDdPath))._unsafeUnwrapErr()).toEqual({
                type: "archive_corrupt",
                path: badDdPath,
                detail: 'invalid or mismatched data descriptor for "a.txt"',
            });
        }
    });

    // The ordinary end record is the last 22 bytes: disk 4, disk of the directory 6, entries on the disk 8, all entries 10,
    // size of the directory 12, offset of the directory 16. The Zip64 record starts 76 bytes before it.
    const endRecords: { name: string; zip64: boolean; change: (zip: Buffer, end: number) => void; detail: string | null }[] = [
        ...[4, 6, 8, 10].map((at) => ({
            name: `a contradiction at ${String(at)}`,
            zip64: true,
            change: (z: Buffer, end: number) => void z.writeUInt16LE(7, end + at),
            detail: "the end record contradicts the Zip64 end record",
        })),
        ...[12, 16].map((at) => ({
            name: `a contradiction at ${String(at)}`,
            zip64: true,
            change: (z: Buffer, end: number) => void z.writeUInt32LE(7, end + at),
            detail: "the end record contradicts the Zip64 end record",
        })),
        {
            name: "no sentinel, and a Zip64 record with another entry count",
            zip64: true,
            change: (z, end) => {
                writeTrueEnd(z, end);
                z.writeBigUInt64LE(2n, end - 76 + 24);
                z.writeBigUInt64LE(2n, end - 76 + 32);
            },
            detail: "the end record contradicts the Zip64 end record",
        },
        { name: "no sentinel, and a Zip64 record that agrees", zip64: true, change: (z, end) => writeTrueEnd(z, end), detail: null },
        { name: "a sentinel and no Zip64 record", zip64: false, change: (z, end) => void z.writeUInt16LE(0xffff, end + 10), detail: "missing Zip64 locator" },
    ];

    function writeTrueEnd(zip: Buffer, end: number): void {
        const record = end - 76;
        zip.writeUInt16LE(0, end + 4);
        zip.writeUInt16LE(0, end + 6);
        zip.writeUInt16LE(1, end + 8);
        zip.writeUInt16LE(1, end + 10);
        zip.writeUInt32LE(Number(zip.readBigUInt64LE(record + 40)), end + 12);
        zip.writeUInt32LE(Number(zip.readBigUInt64LE(record + 48)), end + 16);
    }

    test.each(endRecords)("ZIP end record with $name", async ({ zip64, change, detail }) => {
        const zip = buildZip([{ name: "a.txt", data: Buffer.from("hello") }], { zip64Eocd: zip64 });
        change(zip, zip.length - 22);
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, zip);
        const opened = await openZipBundle(path);
        if (detail === null) return opened._unsafeUnwrap().close();
        expect(opened._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail });
    });

    const hello = { name: "a.txt", data: Buffer.from("hello") };
    // The local header of `a.txt` starts the archive: CRC at 14, sizes at 18 and 22, name at 30, and the Zip64 extra at
    // 35, with its length at 37, the uncompressed size at 39, and the compressed size at 47.
    const localHeaders: { name: string; spec: ZipEntrySpec; change: (zip: Buffer) => void; detail: string | null }[] = [
        { name: "another CRC", spec: hello, change: (z) => z.writeUInt32LE(0xdeadbeef, 14), detail: "CRC mismatch between local and central headers" },
        { name: "a CRC of 0", spec: hello, change: (z) => z.writeUInt32LE(0, 14), detail: "CRC mismatch between local and central headers" },
        { name: "another method", spec: hello, change: (z) => z.writeUInt16LE(0, 8), detail: "compression method mismatch" },
        { name: "another name", spec: hello, change: (z) => z.write("b", 30, "latin1"), detail: "local header name mismatch" },
        { name: "a compressed size of 0", spec: hello, change: (z) => z.writeUInt32LE(0, 18), detail: "compressed size mismatch" },
        { name: "another uncompressed size", spec: hello, change: (z) => z.writeUInt32LE(99, 22), detail: "uncompressed size mismatch" },
        { name: "one Zip64 sentinel", spec: { ...hello, zip64: true }, change: (z) => z.writeUInt32LE(999, 22), detail: "partial local Zip64 sentinel" },
        {
            name: "sentinels and no extra",
            spec: { ...hello, zip64: true, omitLfhZip64: true },
            change: () => {},
            detail: "missing or malformed local Zip64 extra",
        },
        { name: "another Zip64 size", spec: { ...hello, zip64: true }, change: (z) => z.writeBigUInt64LE(123n, 39), detail: "mismatched local Zip64 sizes" },
        {
            name: "another Zip64 compressed size",
            spec: { ...hello, zip64: true },
            change: (z) => z.writeBigUInt64LE(123n, 47),
            detail: "mismatched local Zip64 sizes",
        },
        { name: "a Zip64 size of 0", spec: { ...hello, zip64: true }, change: (z) => z.writeBigUInt64LE(0n, 39), detail: "mismatched local Zip64 sizes" },
        {
            name: "true sizes and a Zip64 extra that contradicts them",
            spec: { ...hello, zip64: true },
            change: (z) => {
                writeTrueSizes(z);
                z.writeBigUInt64LE(123n, 39);
            },
            detail: "mismatched local Zip64 sizes",
        },
        {
            name: "true sizes and an extra longer than its field",
            spec: { ...hello, zip64: true },
            change: (z) => {
                writeTrueSizes(z);
                z.writeUInt16LE(17, 37);
            },
            detail: "local malformed extra field",
        },
        {
            name: "true sizes and a reserved Zip64 extra",
            spec: { ...hello, zip64: true },
            change: (z) => {
                writeTrueSizes(z);
                z.fill(0, 39, 55);
            },
            detail: null,
        },
        {
            name: "streamed, another CRC",
            spec: { ...hello, dataDescriptor: true },
            change: (z) => z.writeUInt32LE(0xdeadbeef, 14),
            detail: "CRC mismatch between local and central headers",
        },
        {
            name: "streamed, another compressed size",
            spec: { ...hello, dataDescriptor: true },
            change: (z) => z.writeUInt32LE(1, 18),
            detail: "compressed size mismatch",
        },
        {
            name: "streamed, another uncompressed size",
            spec: { ...hello, dataDescriptor: true },
            change: (z) => z.writeUInt32LE(999, 22),
            detail: "uncompressed size mismatch",
        },
        { name: "streamed, only the uncompressed size known", spec: { ...hello, dataDescriptor: true }, change: (z) => z.writeUInt32LE(5, 22), detail: null },
        {
            name: "streamed, one Zip64 sentinel",
            spec: { ...hello, dataDescriptor: true },
            change: (z) => z.writeUInt32LE(0xffffffff, 18),
            detail: "partial local Zip64 sentinel",
        },
        {
            name: "streamed, sentinels and no extra",
            spec: { ...hello, dataDescriptor: true },
            change: (z) => z.fill(0xff, 18, 26),
            detail: "missing or malformed local Zip64 extra",
        },
        {
            name: "streamed, a Zip64 extra of 8 bytes",
            spec: { ...hello, streamedLfhZip64: true },
            // The 8 bytes that the field does not hold are a field for a time.
            change: (z) => {
                z.writeUInt16LE(8, 37);
                z.writeUInt32LE(0x0004_5455, 47);
            },
            detail: "missing or malformed local Zip64 extra",
        },
        {
            name: "streamed, another Zip64 size",
            spec: { ...hello, streamedLfhZip64: true },
            change: (z) => z.writeBigUInt64LE(123n, 39),
            detail: "mismatched local Zip64 sizes",
        },
        {
            name: "streamed, only the uncompressed Zip64 size known",
            spec: { ...hello, streamedLfhZip64: true },
            change: (z) => z.writeBigUInt64LE(5n, 39),
            detail: null,
        },
    ];

    function writeTrueSizes(zip: Buffer): void {
        zip.writeUInt32LE(Number(zip.readBigUInt64LE(47)), 18);
        zip.writeUInt32LE(Number(zip.readBigUInt64LE(39)), 22);
    }

    test.each(localHeaders)("ZIP local header with $name", async ({ spec, change, detail }) => {
        const zip = buildZip([spec]);
        change(zip);
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, zip);
        const opened = await openZipBundle(path);
        if (detail !== null) {
            expect(opened._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail: `${detail} for "a.txt"` });
            return;
        }
        const archive = opened._unsafeUnwrap();
        try {
            const bytes = (await archive.files.read("a.txt", 1024))._unsafeUnwrap();
            expect(Buffer.from(present(bytes)).toString()).toBe("hello");
        } finally {
            await archive.close();
        }
    });

    const extraField = (id: number, payload: Buffer): Buffer => {
        const header = Buffer.alloc(4);
        header.writeUInt16LE(id, 0);
        header.writeUInt16LE(payload.length, 2);
        return Buffer.concat([header, payload]);
    };
    const zip64Field = (size: bigint): Buffer => extraField(0x0001, Buffer.from(new BigUint64Array([size, size]).buffer));

    // A stored `a.txt` with these two extra buffers, and with the Zip64 sentinel in the sizes of the headers that ask for it
    function zipWithExtras(local: Buffer, central: Buffer, sentinels: boolean): Buffer {
        const plain = buildZip([{ ...hello, method: 0 }]);
        const cdOffset = plain.readUInt32LE(plain.length - 22 + 16);
        const lfh = plain.subarray(0, 35);
        const cdh = plain.subarray(cdOffset, plain.length - 22);
        const end = plain.subarray(plain.length - 22);
        lfh.writeUInt16LE(local.length, 28);
        cdh.writeUInt16LE(central.length, 30);
        if (sentinels) {
            lfh.fill(0xff, 18, 26);
            cdh.fill(0xff, 20, 28);
        }
        end.writeUInt32LE(cdh.length + central.length, 12);
        end.writeUInt32LE(cdOffset + local.length, 16);
        return Buffer.concat([lfh, local, plain.subarray(35, cdOffset), cdh, central, end]);
    }

    const none = Buffer.alloc(0);
    const time = extraField(0x5455, Buffer.of(1, 0, 0, 0, 0));
    const otherName = extraField(0x7075, Buffer.concat([Buffer.of(1, 0, 0, 0, 0), Buffer.from("b.txt")]));
    const unixLink = extraField(0x756e, Buffer.alloc(14));
    const libarchiveMode = extraField(0x6c78, Buffer.alloc(8));
    const five = zip64Field(5n);
    test.each([
        ...[0x000a, 0x4453, 0x5455, 0x5855, 0x7855, 0x7875, 0xcafe].map((id) => {
            const field = extraField(id, Buffer.alloc(4));
            return { name: `the field 0x${id.toString(16)} in each header`, local: field, central: field, sentinels: false, detail: null };
        }),
        { name: "a time beside the Zip64 fields", local: Buffer.concat([time, five]), central: Buffer.concat([five, time]), sentinels: true, detail: null },
        { name: "a second local name", local: otherName, central: none, sentinels: false, detail: 'local extra field 0x7075 is not supported for "a.txt"' },
        { name: "a second central name", local: none, central: otherName, sentinels: false, detail: "extra field 0x7075 is not supported at entry 0" },
        { name: "a link of Unix", local: none, central: unixLink, sentinels: false, detail: "extra field 0x756e is not supported at entry 0" },
        {
            name: "a mode of libarchive",
            local: libarchiveMode,
            central: none,
            sentinels: false,
            detail: 'local extra field 0x6c78 is not supported for "a.txt"',
        },
        {
            name: "a second local Zip64 field",
            local: Buffer.concat([five, zip64Field(7n)]),
            central: five,
            sentinels: true,
            detail: 'local second Zip64 extra field for "a.txt"',
        },
        {
            name: "a second central Zip64 field",
            local: five,
            central: Buffer.concat([five, time, zip64Field(7n)]),
            sentinels: true,
            detail: "second Zip64 extra field at entry 0",
        },
        {
            name: "a byte after the local fields",
            local: Buffer.concat([time, Buffer.of(0)]),
            central: none,
            sentinels: false,
            detail: 'local malformed extra field for "a.txt"',
        },
        {
            name: "a central field past the end, after a good one",
            local: five,
            central: Buffer.concat([five, time.subarray(0, 8)]),
            sentinels: true,
            detail: "malformed extra field at entry 0",
        },
    ])("ZIP extra fields with $name", async ({ local, central, sentinels, detail }) => {
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, zipWithExtras(local, central, sentinels));
        const opened = await openZipBundle(path);
        if (detail !== null) {
            expect(opened._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail });
            return;
        }
        const archive = opened._unsafeUnwrap();
        try {
            expect(Buffer.from(present((await archive.files.read("a.txt", 1024))._unsafeUnwrap())).toString()).toBe("hello");
        } finally {
            await archive.close();
        }
    });

    test.each([
        { type: "a file", name: "a.txt", host: 3, mode: 0o100644, isRefused: false },
        { type: "a file with no type", name: "a.txt", host: 3, mode: 0o000644, isRefused: false },
        { type: "a symbolic link of a DOS host", name: "a.txt", host: 0, mode: 0o120777, isRefused: true },
        { type: "a symbolic link", name: "a.txt", host: 3, mode: 0o120777, isRefused: true },
        { type: "a symbolic link of macOS", name: "a.txt", host: 19, mode: 0o120777, isRefused: true },
        { type: "a named pipe", name: "a.txt", host: 3, mode: 0o010644, isRefused: true },
        { type: "a folder with the name of a file", name: "a.txt", host: 3, mode: 0o040755, isRefused: true },
        { type: "a folder", name: "d/", host: 3, mode: 0o040755, isRefused: false },
        { type: "a file with the name of a folder", name: "d/", host: 3, mode: 0o100644, isRefused: true },
    ])("ZIP entry of type $type", async ({ name, host, mode, isRefused }) => {
        const zip = buildZip([name === "a.txt" ? hello : { name, data: none, method: 0 }]);
        const central = zip.readUInt32LE(zip.length - 22 + 16);
        zip.writeUInt8(host, central + 5);
        zip.writeUInt16LE(mode, central + 40);
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, zip);
        const opened = await openZipBundle(path);
        if (!isRefused) return opened._unsafeUnwrap().close();
        expect(opened._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path,
            detail: `entry "${name}" has a file type that does not match its name, or that is not in its usual place`,
        });
    });

    // `a.txt`, `b.txt`, and with `zip64` the Zip64 end record at 76 bytes and its locator at 20 bytes before the last record
    function zipWithHiddenEntry(place: "first" | "between" | "last" | "afterDirectory" | "afterZip64", zip64: boolean): Buffer {
        const other = buildZip([{ ...hello, data: Buffer.from("other") }]);
        const hidden = other.subarray(0, other.readUInt32LE(other.length - 6));
        const zip = buildZip([hello, { name: "b.txt", data: Buffer.from("world") }], { zip64Eocd: zip64 });
        const end = zip.length - 22;
        const record = end - 76;
        const directory = zip64 ? Number(zip.readBigUInt64LE(record + 48)) : zip.readUInt32LE(end + 16);
        const secondInDirectory = directory + 46 + 5;
        const second = zip.readUInt32LE(secondInDirectory + 42);
        const at = { first: 0, between: second, last: directory, afterDirectory: zip64 ? record : end, afterZip64: end - 20 }[place];
        if (at === 0) zip.writeUInt32LE(hidden.length, directory + 42);
        if (at <= second) zip.writeUInt32LE(second + hidden.length, secondInDirectory + 42);
        if (at <= directory) zip.writeUInt32LE(directory + hidden.length, end + 16);
        if (zip64 && at <= record) zip.writeBigUInt64LE(BigInt(record + hidden.length), end - 20 + 8);
        return Buffer.concat([zip.subarray(0, at), hidden, zip.subarray(at)]);
    }

    test.each([
        { place: "first", zip64: false, detail: "bytes that no part of the ZIP archive claims" },
        { place: "between", zip64: false, detail: "bytes that no part of the ZIP archive claims" },
        { place: "last", zip64: false, detail: "bytes that no part of the ZIP archive claims" },
        { place: "afterDirectory", zip64: false, detail: "bytes that no part of the ZIP archive claims" },
        { place: "afterDirectory", zip64: true, detail: "bytes that no part of the ZIP archive claims" },
        { place: "afterZip64", zip64: true, detail: "malformed Zip64 end-of-central-directory fields" },
    ] as const)("ZIP archive with a hidden entry: $place, Zip64 $zip64", async ({ place, zip64, detail }) => {
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, zipWithHiddenEntry(place, zip64));
        expect((await openZipBundle(path))._unsafeUnwrapErr()).toEqual({ type: "archive_corrupt", path, detail });
    });

    test("ZIP entry whose valid deflate stream is longer than its data", async () => {
        const data = createCipheriv("aes-128-ctr", Buffer.alloc(16), Buffer.alloc(16)).update(Buffer.alloc(2 * 1024 * 1024));
        const rawCompressed = deflateRawSync(data, { level: 1 });
        expect(rawCompressed.length).toBeGreaterThan(data.length + 70 * 1024);
        const path = join(makeTempDir(), "a.zip");
        writeFileSync(path, buildZip([{ name: "a.bin", data, rawCompressed }]));
        const opened = (await openZipBundle(path))._unsafeUnwrap();
        try {
            expect(Buffer.from(present((await opened.files.read("a.bin", data.length))._unsafeUnwrap())).equals(data)).toBe(true);
        } finally {
            await opened.close();
        }
    });

    test("ZIP reader refuses duplicate names, encrypted entries, unsupported methods, bad CRC, corrupt deflate, traversal, padding, and archive limits", async () => {
        const dir = makeTempDir();

        // Duplicate name (both identical and file-vs-directory collision)
        const dupPath = join(dir, "dup.zip");
        writeFileSync(
            dupPath,
            buildZip([
                { name: "a.txt", data: Buffer.from("1") },
                { name: "a.txt", data: Buffer.from("2") },
            ]),
        );
        expect((await openZipBundle(dupPath))._unsafeUnwrapErr()).toMatchObject({ type: "archive_corrupt", detail: 'duplicate entry name "a.txt"' });

        const dirFileDupPath = join(dir, "dup-dir-file.zip");
        writeFileSync(
            dirFileDupPath,
            buildZip([
                { name: "a/", data: new Uint8Array(0), method: 0 },
                { name: "a", data: Buffer.from("1") },
            ]),
        );
        expect((await openZipBundle(dirFileDupPath))._unsafeUnwrapErr()).toMatchObject({ type: "archive_corrupt", detail: 'duplicate entry name "a"' });

        // Data-descriptor flag mismatch (LFH sets bit 3 while CD has bit 3 clear)
        const ddMismatch = buildZip([{ name: "a.txt", data: Buffer.from("hello"), method: 0 }]);
        ddMismatch.writeUInt16LE(0x0008, 6);
        const ddMismatchPath = join(dir, "dd-mismatch.zip");
        writeFileSync(ddMismatchPath, ddMismatch);
        expect((await openZipBundle(ddMismatchPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: 'data-descriptor flag mismatch for "a.txt"',
        });

        // Deflate uncompressed size mismatch (valid deflate stream whose actual output length != header uncompressedSize)
        const badDeflateLenPath = join(dir, "bad-deflate-len.zip");
        writeFileSync(badDeflateLenPath, buildZip([{ name: "a.txt", data: Buffer.from("hello"), method: 8, overrideUncomp: 99 }]));
        const badDeflateLenOpened = (await openZipBundle(badDeflateLenPath))._unsafeUnwrap();
        try {
            expect((await badDeflateLenOpened.files.read("a.txt", 1024))._unsafeUnwrapErr()).toMatchObject({
                type: "archive_corrupt",
                detail: 'uncompressed size mismatch for "a.txt" (expected 99, got 5)',
            });
        } finally {
            await badDeflateLenOpened.close();
        }

        // A byte after the deflate stream, inside the declared compressed size
        const tailPath = join(dir, "deflate-tail.zip");
        const stream = deflateRawSync(Buffer.from("hello"));
        writeFileSync(tailPath, buildZip([{ name: "a.txt", data: Buffer.from("hello"), rawCompressed: Buffer.concat([stream, Buffer.of(7)]) }]));
        const tailOpened = (await openZipBundle(tailPath))._unsafeUnwrap();
        try {
            expect((await tailOpened.files.read("a.txt", 1024))._unsafeUnwrapErr()).toEqual({
                type: "archive_corrupt",
                path: tailPath,
                detail: 'bytes after the deflate stream of "a.txt"',
            });
        } finally {
            await tailOpened.close();
        }

        // A central Zip64 extra beside a true local offset and true sizes
        const strayPath = join(dir, "stray-central.zip");
        const stray = buildZip([{ name: "a.txt", data: Buffer.from("hello"), zip64: true }]);
        const strayCentral = stray.readUInt32LE(stray.length - 22 + 16);
        stray.writeUInt32LE(Number(stray.readBigUInt64LE(strayCentral + 46 + 5 + 12)), strayCentral + 20);
        stray.writeUInt32LE(5, strayCentral + 24);
        stray.writeUInt32LE(0, strayCentral + 42);
        writeFileSync(strayPath, stray);
        expect((await openZipBundle(strayPath))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path: strayPath,
            detail: "unexpected Zip64 extra field at entry 0",
        });
        // The same extra, with a sentinel for the offset only: the two sizes in it are left over
        stray.writeUInt32LE(0xffffffff, strayCentral + 42);
        stray.writeBigUInt64LE(0n, strayCentral + 46 + 5 + 4);
        writeFileSync(strayPath, stray);
        expect((await openZipBundle(strayPath))._unsafeUnwrapErr()).toEqual({
            type: "archive_corrupt",
            path: strayPath,
            detail: "missing or malformed Zip64 extra field at entry 0",
        });

        // Multi-disk EOCD
        const multiDiskPath = join(dir, "multi-disk.zip");
        writeFileSync(multiDiskPath, buildZip([], { diskNumber: 1 }));
        expect((await openZipBundle(multiDiskPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: "multi-disk ZIP archives are not supported",
        });

        // Archive file size above MAX_ZIP_ARCHIVE_BYTES (1 GiB + 1 via zero-block sparse file)
        const hugeArchivePath = join(dir, "huge.zip");
        writeFileSync(hugeArchivePath, "");
        truncateSync(hugeArchivePath, 1024 * 1024 * 1024 + 1);
        const hugeErr = (await openZipBundle(hugeArchivePath))._unsafeUnwrapErr();
        expect(hugeErr.type).toBe("archive_limit");
        if (hugeErr.type === "archive_limit") expect(hugeErr.detail).toContain("archive size");

        // Encrypted entry
        const encPath = join(dir, "enc.zip");
        writeFileSync(encPath, buildZip([{ name: "a.txt", data: Buffer.from("1"), flags: 0x0001 }]));
        expect((await openZipBundle(encPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: "unsupported ZIP flags 0x1 (for example, encryption) at entry 0",
        });

        // Another flag, only in the local header
        const flagPath = join(dir, "flag.zip");
        const flagged = buildZip([{ name: "a.txt", data: Buffer.from("1") }]);
        flagged.writeUInt16LE(0x2000, 6);
        writeFileSync(flagPath, flagged);
        expect((await openZipBundle(flagPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: 'unsupported ZIP flags 0x2000 in the local header for "a.txt"',
        });

        // Unsupported compression method
        const methodPath = join(dir, "method.zip");
        writeFileSync(methodPath, buildZip([{ name: "a.txt", data: Buffer.from("1"), method: 12 }]));
        expect((await openZipBundle(methodPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: "unsupported ZIP compression method 12",
        });

        // Traversal name
        const travPath = join(dir, "trav.zip");
        writeFileSync(travPath, buildZip([{ name: "../escape.txt", data: Buffer.from("1") }]));
        expect((await openZipBundle(travPath))._unsafeUnwrapErr()).toMatchObject({
            type: "archive_corrupt",
            detail: 'the entry name "../escape.txt" has a character or a form that not each tool keeps',
        });

        // Bad CRC-32 (exact limit also passes on valid entry)
        const badCrcPath = join(dir, "bad-crc.zip");
        writeFileSync(badCrcPath, buildZip([{ name: "a.txt", data: Buffer.from("hello"), overrideCrc: 0xdeadbeef }]));
        const badCrc = (await openZipBundle(badCrcPath))._unsafeUnwrap();
        try {
            expect((await badCrc.files.read("a.txt", 5))._unsafeUnwrapErr()).toMatchObject({
                type: "archive_corrupt",
                detail: 'CRC-32 mismatch for "a.txt"',
            });
        } finally {
            await badCrc.close();
        }

        // Exact limit passes and limit - 1 returns limit bytes sentinel
        const exactZipPath = join(dir, "exact.zip");
        writeFileSync(exactZipPath, buildZip([{ name: "a.txt", data: Buffer.from("hello"), method: 8 }]));
        const exactZip = (await openZipBundle(exactZipPath))._unsafeUnwrap();
        try {
            expect(new TextDecoder().decode((await awaitOk(exactZip.files.read("a.txt", 5))) ?? undefined)).toBe("hello");
            expect((await awaitOk(exactZip.files.read("a.txt", 4)))?.length).toBe(5);
        } finally {
            await exactZip.close();
        }

        // Corrupt deflate stream
        const badDeflatePath = join(dir, "bad-deflate.zip");
        writeFileSync(badDeflatePath, buildZip([{ name: "a.txt", data: Buffer.from("hello"), method: 8, rawCompressed: Buffer.from([0xff, 0xff, 0xff]) }]));
        const badDeflate = (await openZipBundle(badDeflatePath))._unsafeUnwrap();
        try {
            const badDeflateErr = (await badDeflate.files.read("a.txt", 1024))._unsafeUnwrapErr();
            expect(badDeflateErr.type).toBe("archive_corrupt");
            if (badDeflateErr.type === "archive_corrupt") expect(badDeflateErr.detail).toContain('corrupt deflate stream for "a.txt"');
        } finally {
            await badDeflate.close();
        }

        // Valid deflate bytes + 70 KiB trailing padding for a 1-byte entry at a real 64 KiB limit:
        // createInflateRaw accepts trailing garbage, so this test fails if maxCompressedFor(entry.uncompressedSize) is removed.
        const validDeflate = deflateRawSync(Buffer.from("x"));
        const paddedStream = Buffer.concat([validDeflate, Buffer.alloc(70 * 1024, 0)]);
        const paddedPath = join(dir, "padded.zip");
        writeFileSync(paddedPath, buildZip([{ name: "a.txt", data: Buffer.from("x"), method: 8, rawCompressed: paddedStream, overrideUncomp: 1 }]));
        const padded = (await openZipBundle(paddedPath))._unsafeUnwrap();
        try {
            const paddedErr = (await padded.files.read("a.txt", MAX_SMALL_FILE))._unsafeUnwrapErr();
            expect(paddedErr.type).toBe("archive_corrupt");
            if (paddedErr.type === "archive_corrupt") expect(paddedErr.detail).toContain("exceeds bound");
        } finally {
            await padded.close();
        }

        // Total compressed-byte read budget across entries (`archive_limit`)
        const budgetPath = join(dir, "budget.zip");
        writeFileSync(
            budgetPath,
            buildZip([
                { name: "a.txt", data: Buffer.from("12345"), method: 0 },
                { name: "b.txt", data: Buffer.from("67890"), method: 0 },
            ]),
        );
        const budgeted = (await openZipBundle(budgetPath, { maxCompressedReadBytes: 9 }))._unsafeUnwrap();
        try {
            expect((await awaitOk(budgeted.files.read("a.txt", 1024)))?.length).toBe(5);
            const budgetErr = (await budgeted.files.read("b.txt", 1024))._unsafeUnwrapErr();
            expect(budgetErr).toMatchObject({ type: "archive_limit", detail: "total compressed bytes read exceeds 9" });
        } finally {
            await budgeted.close();
        }

        // Mid-read handle I/O failure returns `not_readable` inside ResultAsync (no uncaught rejection) for stored and deflate
        const ioFailPath = join(dir, "io-fail.zip");
        writeFileSync(
            ioFailPath,
            buildZip([
                { name: "stored.txt", data: Buffer.from("hello"), method: 0 },
                { name: "deflate.txt", data: Buffer.from("hello"), method: 8 },
            ]),
        );
        const ioFail = (await openZipBundle(ioFailPath))._unsafeUnwrap();
        await ioFail.close();
        expect((await ioFail.files.read("stored.txt", 1024))._unsafeUnwrapErr()).toMatchObject({ type: "not_readable" });
        expect((await ioFail.files.read("deflate.txt", 1024))._unsafeUnwrapErr()).toMatchObject({ type: "not_readable" });

        // Entry count above MAX_ZIP_ENTRIES (Zip64 EOCD header check)
        const tooManyPath = join(dir, "too-many.zip");
        writeFileSync(tooManyPath, buildZip([], { forceTotalEntries: MAX_ZIP_ENTRIES + 1 }));
        const tooManyErr = (await openZipBundle(tooManyPath))._unsafeUnwrapErr();
        expect(tooManyErr.type).toBe("archive_limit");
        if (tooManyErr.type === "archive_limit") expect(tooManyErr.detail).toContain("entries");

        // Central Directory size above MAX_ZIP_CENTRAL_DIR_BYTES
        const bigCdPath = join(dir, "big-cd.zip");
        writeFileSync(bigCdPath, buildZip([], { forceCdSize: MAX_ZIP_CENTRAL_DIR_BYTES + 1 }));
        const bigCdErr = (await openZipBundle(bigCdPath))._unsafeUnwrapErr();
        expect(bigCdErr.type).toBe("archive_limit");
        if (bigCdErr.type === "archive_limit") expect(bigCdErr.detail).toContain("central directory size");
    });

    test("ZIP bomb (lying CD uncompressedSize) stops inflating at limit + 1 bytes and yields LIMIT / FORMAT_UNSUPPORTED", async () => {
        const dir = makeTempDir();
        const trustPath = join(dir, "trust.json");
        writeFileSync(trustPath, JSON.stringify(logServiceFixture.trust));

        // 10 MiB of zeros compresses to ~10 KiB; CD lies and claims uncompressedSize = 100.
        const bombData = Buffer.alloc(10 * 1024 * 1024, 0);
        const bombCompressed = deflateRawSync(bombData);
        const specs: ZipEntrySpec[] = Object.entries(logServiceFixture.files).map(([name, text]) =>
            name === "checkpoint.txt"
                ? { name, data: bombData, method: 8, rawCompressed: bombCompressed, overrideUncomp: 100 }
                : { name, data: Buffer.from(text, "utf8"), method: 8 },
        );
        const bombZipPath = join(dir, "bomb.zip");
        writeFileSync(bombZipPath, buildZip(specs));

        const outcome = await awaitOk(verifyExportFile(bombZipPath, { trustPath }));
        expect(outcome.kind).toBe("bundle");
        if (outcome.kind !== "bundle") throw new Error("expected bundle");
        expect(outcome.verdict.results.inclusion.reasons.map((r) => r.code)).toContain("LIMIT");
        expect(verifyOutcomeExitCode(outcome)).toBe(2);

        // Bomb on manifest.json -> FORMAT_UNSUPPORTED
        const manifestBombSpecs: ZipEntrySpec[] = Object.entries(logServiceFixture.files).map(([name, text]) =>
            name === "manifest.json"
                ? { name, data: bombData, method: 8, rawCompressed: bombCompressed, overrideUncomp: 100 }
                : { name, data: Buffer.from(text, "utf8"), method: 8 },
        );
        const manifestBombPath = join(dir, "manifest-bomb.zip");
        writeFileSync(manifestBombPath, buildZip(manifestBombSpecs));
        const manifestOutcome = await awaitOk(verifyExportFile(manifestBombPath, { trustPath }));
        expect(manifestOutcome.kind).toBe("bundle");
        if (manifestOutcome.kind !== "bundle") throw new Error("expected bundle");
        expect(manifestOutcome.verdict.results.inclusion.reasons.map((r) => r.code)).toContain("FORMAT_UNSUPPORTED");
        expect(verifyOutcomeExitCode(manifestOutcome)).toBe(2);
    });

    test("trust file and receipt bounds reject invalid/oversized trust files, damaged/missing receipts, and too many receipts", async () => {
        const dir = makeTempDir();
        const validTrustJson = JSON.stringify(logServiceFixture.trust);

        // Missing trust file -> trust_unreadable with "file not found"
        const missingTrust = join(dir, "no-such-trust.json");
        expect((await loadTrustFile(missingTrust))._unsafeUnwrapErr()).toEqual({
            type: "trust_unreadable",
            path: missingTrust,
            detail: "file not found",
        });

        // Exact 64 KiB valid trust JSON passes; 64 KiB + 1 byte fails specifically on size limit (not JSON parse).
        const exactTrust = join(dir, "exact-trust.json");
        writeFileSync(exactTrust, validTrustJson + " ".repeat(MAX_SMALL_FILE - Buffer.byteLength(validTrustJson, "utf8")));
        expect((await loadTrustFile(exactTrust)).isOk()).toBe(true);

        const bigTrust = join(dir, "big-trust.json");
        writeFileSync(bigTrust, validTrustJson + " ".repeat(MAX_SMALL_FILE + 1 - Buffer.byteLength(validTrustJson, "utf8")));
        const bigTrustErr = (await loadTrustFile(bigTrust))._unsafeUnwrapErr();
        expect(bigTrustErr.type).toBe("trust_unreadable");
        if (bigTrustErr.type === "trust_unreadable") expect(bigTrustErr.detail).toContain("exceeds maximum size");

        const badTrust = join(dir, "bad-trust.json");
        writeFileSync(badTrust, '{"format":"inflexa.ai/prov/trust/v1","logKeys":[]}');
        const badTrustErr = (await loadTrustFile(badTrust))._unsafeUnwrapErr();
        expect(badTrustErr.type).toBe("trust_unreadable");
        if (badTrustErr.type === "trust_unreadable") expect(badTrustErr.detail).toContain("invalid field");

        // Valid non-object JSON reports an accurate trust-file JSON object error rather than "not valid JSON".
        const arrayTrust = join(dir, "array-trust.json");
        writeFileSync(arrayTrust, "[]");
        const arrayTrustErr = (await loadTrustFile(arrayTrust))._unsafeUnwrapErr();
        expect(arrayTrustErr).toMatchObject({ type: "trust_unreadable", detail: "not a valid trust file JSON object" });

        const bundleDir = join(dir, "bundle");
        const trustPath = join(dir, "trust.json");
        writeBundleDir(bundleDir, logServiceFixture.files);
        writeFileSync(trustPath, validTrustJson);

        // Oversized shipped release trust JSON obeys the same 64 KiB UTF-8 byte bound.
        __setReleaseTrustJsonForTest(validTrustJson + " ".repeat(MAX_SMALL_FILE + 1 - Buffer.byteLength(validTrustJson, "utf8")));
        const bigReleaseErr = (await verifyExportFile(bundleDir))._unsafeUnwrapErr();
        expect(bigReleaseErr.type).toBe("trust_unreadable");
        if (bigReleaseErr.type === "trust_unreadable") expect(bigReleaseErr.detail).toContain("exceeds");
        __setReleaseTrustJsonForTest(null);

        const tooManyReceipts = Array.from({ length: MAX_RECEIPTS + 1 }, () => join(dir, "r.txt"));
        expect((await verifyExportFile(bundleDir, { trustPath, receiptPaths: tooManyReceipts }))._unsafeUnwrapErr()).toMatchObject({
            type: "receipt_limit",
        });

        // Damaged receipt note -> RECEIPT_UNREADABLE (exit 2)
        const badReceipt = join(dir, "bad-receipt.txt");
        writeFileSync(badReceipt, "not a signed checkpoint note\n");
        const badReceiptOutcome = await awaitOk(verifyExportFile(bundleDir, { trustPath, receiptPaths: [badReceipt] }));
        expect(badReceiptOutcome.kind).toBe("bundle");
        if (badReceiptOutcome.kind !== "bundle") throw new Error("expected bundle");
        expect(badReceiptOutcome.verdict.results.receipts.reasons.map((r) => r.code)).toContain("RECEIPT_UNREADABLE");
        expect(verifyOutcomeExitCode(badReceiptOutcome)).toBe(2);

        // Bundle dir and bundle ZIP receipts without checkpoint.txt -> receipt_unreadable (exit 1)
        const emptyReceiptDir = join(dir, "empty-receipt-dir");
        mkdirSync(emptyReceiptDir);
        const dirReceiptErr = (await verifyExportFile(bundleDir, { trustPath, receiptPaths: [emptyReceiptDir] }))._unsafeUnwrapErr();
        expect(dirReceiptErr).toMatchObject({ type: "receipt_unreadable", detail: "bundle directory has no checkpoint.txt" });

        const emptyReceiptZip = join(dir, "empty-receipt.zip");
        writeFileSync(emptyReceiptZip, buildZip([{ name: "manifest.json", data: Buffer.from("{}") }]));
        const zipReceiptErr = (await verifyExportFile(bundleDir, { trustPath, receiptPaths: [emptyReceiptZip] }))._unsafeUnwrapErr();
        expect(zipReceiptErr).toMatchObject({ type: "receipt_unreadable", detail: "bundle archive has no checkpoint.txt" });

        // Corrupt ZIP receipt error detail does not double-wrap the outer path prefix
        const corruptReceiptZip = join(dir, "corrupt-receipt.zip");
        writeFileSync(corruptReceiptZip, "PK\u0003\u0004 not a zip");
        const corruptReceiptErr = (await verifyExportFile(bundleDir, { trustPath, receiptPaths: [corruptReceiptZip] }))._unsafeUnwrapErr();
        expect(corruptReceiptErr.type).toBe("receipt_unreadable");
        const rendered = describeVerifyFileError(corruptReceiptErr);
        expect(rendered.indexOf(corruptReceiptZip)).toBe(rendered.lastIndexOf(corruptReceiptZip));

        // One valid 600 MiB receipt archive (its last entry is sparse) fits the shared 1 GiB budget; two do not.
        const gapBytes = 600 * 1024 * 1024;
        const smallZip = buildZip([
            { name: "checkpoint.txt", data: Buffer.from(logServiceFixture.receipts[0] ?? "") },
            { name: "zeros.bin", data: Buffer.alloc(0), method: 0 },
        ]);
        const cdOffset = smallZip.readUInt32LE(smallZip.length - 22 + 16);
        const zerosLocal = cdOffset - 30 - "zeros.bin".length;
        const zerosCentral = smallZip.length - 22 - 46 - "zeros.bin".length;
        for (const at of [zerosLocal + 18, zerosLocal + 22, zerosCentral + 20, zerosCentral + 24]) smallZip.writeUInt32LE(gapBytes, at);
        smallZip.writeUInt32LE(cdOffset + gapBytes, smallZip.length - 22 + 16);
        const bigArchive = join(dir, "big-archive.zip");
        const fd = openSync(bigArchive, "w");
        try {
            writeSync(fd, smallZip, 0, cdOffset, 0);
            writeSync(fd, smallZip, cdOffset, smallZip.length - cdOffset, cdOffset + gapBytes);
        } finally {
            closeSync(fd);
        }
        const oneArchive = await awaitOk(verifyExportFile(bundleDir, { trustPath, receiptPaths: [bigArchive] }));
        expect(verifyOutcomeExitCode(oneArchive)).toBe(0);
        expect((await verifyExportFile(bundleDir, { trustPath, receiptPaths: [bigArchive, bigArchive] }))._unsafeUnwrapErr()).toEqual({
            type: "receipt_unreadable",
            path: bigArchive,
            detail: "the receipt archives together exceed 1073741824 bytes",
        });

        // Oversized single receipt -> LIMIT (exit 2)
        const bigReceipt = join(dir, "big-receipt.txt");
        writeFileSync(bigReceipt, "x".repeat(MAX_SMALL_FILE + 1));
        const bigReceiptOutcome = await awaitOk(verifyExportFile(bundleDir, { trustPath, receiptPaths: [bigReceipt] }));
        expect(bigReceiptOutcome.kind).toBe("bundle");
        if (bigReceiptOutcome.kind !== "bundle") throw new Error("expected bundle");
        expect(bigReceiptOutcome.verdict.results.receipts.reasons.map((r) => r.code)).toContain("LIMIT");
        expect(verifyOutcomeExitCode(bigReceiptOutcome)).toBe(2);
    });

    test.skipIf(process.platform === "win32")("FIFO target is refused without blocking (not_a_file_or_dir)", async () => {
        const dir = makeTempDir();
        const fifo = join(dir, "pipe.fifo");
        const proc = Bun.spawnSync(["mkfifo", fifo]);
        expect(proc.exitCode).toBe(0);
        expect((await verifyExportFile(fifo))._unsafeUnwrapErr()).toEqual({ type: "not_a_file_or_dir", path: fifo });
    });

    test("a trust file whose name is the text of the release trust still reads as a file", () => {
        expect(formatTrustLine({ kind: "release" })).toBe("Trust: of this release.");
        expect(formatTrustLine({ kind: "file", path: "of this release." })).toBe('Trust: file "of this release."');
    });

    test("describeVerifyFileError and formatTrustLine sanitize control characters", () => {
        const msg = describeVerifyFileError({ type: "not_found", path: "bad\u001b[31m\npath" });
        expect(msg).not.toContain("\u001b");
        expect(msg).not.toContain("\n");
        const trust = formatTrustLine({ kind: "file", path: "trust\u001b[31m\n.json" });
        expect(trust).not.toContain("\u001b");
        expect(trust).not.toContain("\n");
    });
});

describe("verifyExportFile — legacy .sig.json exports", () => {
    test.skipIf(process.platform === "win32").each(["nowhere", "plain.txt/x"])("a .sig.json link to %s is damaged, not absent", async (target) => {
        const dir = makeTempDir();
        const { provPath, sigPath } = await writeLegacyExport(dir);
        writeFileSync(join(dir, "plain.txt"), "");
        rmSync(sigPath);
        symlinkSync(join(dir, target), sigPath);

        const outcome = await awaitOk(verifyExportFile(provPath));
        if (outcome.kind !== "legacy") throw new Error(`expected legacy, got ${outcome.kind}`);
        expect(outcome.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(outcome)).toBe(1);
    });

    test("a legacy export with the name of a ZIP archive is still a legacy export", async () => {
        const dir = makeTempDir();
        const { provPath, sigPath } = await writeLegacyExport(dir);
        const path = join(dir, "report.zip");
        renameSync(provPath, path);
        expect(await awaitOk(verifyExportFile(path))).toEqual({ kind: "no-attestation" });
        renameSync(sigPath, `${path}.sig.json`);
        const outcome = await awaitOk(verifyExportFile(path));
        if (outcome.kind !== "legacy") throw new Error(`expected legacy, got ${outcome.kind}`);
        expect(outcome.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LEGACY_FORMAT"]);
    });

    test("valid legacy .sig.json gives LEGACY_FORMAT, honest summary, and exit 2", async () => {
        const dir = makeTempDir();
        const { provPath } = await writeLegacyExport(dir);

        const outcome = await awaitOk(verifyExportFile(provPath));
        expect(outcome.kind).toBe("legacy");
        if (outcome.kind !== "legacy") throw new Error("expected legacy");
        expect(bundleSummaryOf(outcome.verdict)).toBe("cannot confirm");
        expect(formatBundleVerdict(outcome.verdict)).toContain("Integrity only, legacy format, key not bound.");
        expect(verifyOutcomeExitCode(outcome)).toBe(2);
    });

    test("prepended UTF-8 BOM on legacy document fails with LEGACY_DIFFERS and exit 1", async () => {
        const dir = makeTempDir();
        const { provPath, provJson } = await writeLegacyExport(dir);
        writeFileSync(provPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(provJson, "utf8")]));

        const outcome = await awaitOk(verifyExportFile(provPath));
        expect(outcome.kind).toBe("legacy");
        if (outcome.kind !== "legacy") throw new Error("expected legacy");
        expect(outcome.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LEGACY_DIFFERS"]);
        expect(verifyOutcomeExitCode(outcome)).toBe(1);
    });

    test("damaged, schema-invalid, non-UTF-8, or oversized legacy files keep exit 1 (and exact 64 KiB .sig.json passes)", async () => {
        const dir = makeTempDir();
        const { provPath, sigPath } = await writeLegacyExport(dir);
        const validSig = readFileSync(sigPath, "utf8");

        // Exact 64 KiB valid .sig.json passes with LEGACY_FORMAT (exit 2)
        writeFileSync(sigPath, validSig + " ".repeat(MAX_SMALL_FILE - Buffer.byteLength(validSig, "utf8")));
        const exactSig = await awaitOk(verifyExportFile(provPath));
        expect(exactSig.kind).toBe("legacy");
        if (exactSig.kind !== "legacy") throw new Error("expected legacy");
        expect(exactSig.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LEGACY_FORMAT"]);
        expect(verifyOutcomeExitCode(exactSig)).toBe(2);

        // Malformed JSON
        writeFileSync(sigPath, "not json");
        const badJson = await awaitOk(verifyExportFile(provPath));
        expect(badJson.kind).toBe("legacy");
        if (badJson.kind !== "legacy") throw new Error("expected legacy");
        expect(badJson.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(badJson)).toBe(1);

        // Schema-mismatch JSON
        writeFileSync(sigPath, '{"payloadType":"wrong"}');
        const badSchema = await awaitOk(verifyExportFile(provPath));
        expect(badSchema.kind).toBe("legacy");
        if (badSchema.kind !== "legacy") throw new Error("expected legacy");
        expect(badSchema.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(badSchema)).toBe(1);

        // Oversized .sig.json (64 KiB + 1 byte of valid padded JSON)
        writeFileSync(sigPath, validSig + " ".repeat(MAX_SMALL_FILE + 1 - Buffer.byteLength(validSig, "utf8")));
        const bigSig = await awaitOk(verifyExportFile(provPath));
        expect(bigSig.kind).toBe("legacy");
        if (bigSig.kind !== "legacy") throw new Error("expected legacy");
        expect(bigSig.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LIMIT"]);
        expect(verifyOutcomeExitCode(bigSig)).toBe(1);

        // Non-UTF-8 .sig.json -> FILE_UNREADABLE (exit 1)
        writeFileSync(sigPath, Buffer.from([0xff, 0xfe, 0xfd]));
        const badUtf8Sig = await awaitOk(verifyExportFile(provPath));
        expect(badUtf8Sig.kind).toBe("legacy");
        if (badUtf8Sig.kind !== "legacy") throw new Error("expected legacy");
        expect(badUtf8Sig.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(badUtf8Sig)).toBe(1);

        // Non-UTF-8 legacy document with valid .sig.json -> FILE_UNREADABLE (exit 1)
        writeFileSync(sigPath, validSig);
        writeFileSync(provPath, Buffer.from([0xff, 0xfe, 0xfd]));
        const badUtf8Doc = await awaitOk(verifyExportFile(provPath));
        expect(badUtf8Doc.kind).toBe("legacy");
        if (badUtf8Doc.kind !== "legacy") throw new Error("expected legacy");
        expect(badUtf8Doc.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(badUtf8Doc)).toBe(1);

        // Oversized legacy document (256 MiB + 1 sparse file) -> LIMIT (exit 1)
        writeFileSync(provPath, "");
        truncateSync(provPath, 256 * 1024 * 1024 + 1);
        const bigDoc = await awaitOk(verifyExportFile(provPath));
        expect(bigDoc.kind).toBe("legacy");
        if (bigDoc.kind !== "legacy") throw new Error("expected legacy");
        expect(bigDoc.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["LIMIT"]);
        expect(verifyOutcomeExitCode(bigDoc)).toBe(1);
        writeFileSync(provPath, '{"entity":{}}');

        // Small-order Ed25519 key in .sig.json (all-zero point, 43 base64url A's)
        writeFileSync(
            sigPath,
            JSON.stringify({
                payloadType: "application/json; profile=prov-json",
                payloadDigestAlgorithm: "SHA-256",
                payloadDigest: "00".repeat(32),
                payloadDigestMethod: "verbatim",
                signatureAlgorithm: "Ed25519",
                signature: "00".repeat(64),
                publicKey: { kty: "OKP", crv: "Ed25519", x: "A".repeat(43) },
            }),
        );
        const smallOrder = await awaitOk(verifyExportFile(provPath));
        expect(smallOrder.kind).toBe("legacy");
        if (smallOrder.kind !== "legacy") throw new Error("expected legacy");
        expect(smallOrder.verdict.results.bytes.reasons.map((r) => r.code)).toEqual(["FILE_UNREADABLE"]);
        expect(verifyOutcomeExitCode(smallOrder)).toBe(1);
    });

    test("plain file without .sig.json returns no-attestation and exit 2", async () => {
        const dir = makeTempDir();
        const provPath = join(dir, "plain.json");
        writeFileSync(provPath, '{"entity":{}}');

        const outcome = await awaitOk(verifyExportFile(provPath));
        expect(outcome).toEqual({ kind: "no-attestation" });
        expect(verifyOutcomeExitCode(outcome)).toBe(2);
    });
});
