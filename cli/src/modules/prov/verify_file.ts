import { open, lstat, stat, type FileHandle } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { crc32, createInflateRaw } from "node:zlib";

import {
    attestationSchema,
    BUNDLE_LIMITS,
    bundleSummaryOf,
    parseTrustFile,
    verifyBundle,
    verifyLegacyCopy,
    type BundleFiles,
    type BundleVerdict,
    type ProvAttestation,
    type ProvSigningError,
    type TrustFile,
} from "@inflexa-ai/prov-kernel";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { describeCause } from "../../lib/cause.ts";
import { visibleRow } from "../../lib/env.ts";
import { errnoCode, isAbsence, lookAtPath, READ_NO_FOLLOW_FLAGS, READ_NONBLOCK_FLAGS } from "../../lib/fs.ts";
import { keysOf } from "../../lib/types.ts";

// Offline verification of an exported provenance proof bundle (directory or ZIP) or a released
// legacy `.sig.json` export. It reads only the target files, any caller-supplied receipts, and
// the trust file — no database, no local server, no signing key, no network — so both the
// standalone `prov verify-file` command and the TUI client can run it locally.

const KIB = 1024;
const MIB = 1024 * KIB;
const GIB = 1024 * MIB;

/** Maximum byte size of a standalone small file (trust file, receipt, legacy `.sig.json`). */
export const MAX_SMALL_FILE = 64 * KIB;

/** Maximum byte size of a legacy PROV-JSON document (matches `prov-kernel`'s `MAX_DOCUMENT`). */
const MAX_LEGACY_DOCUMENT = 256 * MIB;

/** Maximum number of `--receipt` files accepted in a single verification run. */
export const MAX_RECEIPTS = 1000;

/** Maximum byte size of a ZIP bundle archive file. */
const MAX_ZIP_ARCHIVE_BYTES = 1 * GIB;

/** Maximum byte size of a ZIP Central Directory. */
export const MAX_ZIP_CENTRAL_DIR_BYTES = 16 * MIB;

/** Maximum number of entries in a ZIP bundle archive. */
export const MAX_ZIP_ENTRIES = 50_000;

/** Maximum total compressed bytes read in one ZIP verification: the passes of the verifier, and the entries that it does not read. */
const MAX_ZIP_COMPRESSED_READ_BYTES = BUNDLE_LIMITS.bytes * 2;
/** Maximum bytes of content in the entries that the verification does not read. */
const MAX_ZIP_REST_BYTES = GIB;

const READ_CHUNK_BYTES = 64 * KIB;
const INFLATE_CHUNK_BYTES = 16 * KIB;

const SIG_LFH = 0x04034b50;
const SIG_CDH = 0x02014b50;
const SIG_EOCD = 0x06054b50;
const SIG_ZIP64_EOCD = 0x06064b50;
const SIG_ZIP64_LOCATOR = 0x07064b50;
const SIG_SPANNED = 0x08074b50;

const ZIP_FLAG_DATA_DESCRIPTOR = 0x0008;
/** The level of deflate (bits 1 and 2), the data descriptor (bit 3), and UTF-8 names (bit 11). */
const ZIP_FLAGS_PERMITTED = 0x080e;
const DOS_FOLDER = 0x10;
// Each attribute of Windows, but not a volume label (0x08), a folder (0x10), a device (0x40), and a link (0x400).
const DOS_FILE_PERMITTED = 0xfba7;
const HOST_UNIX = 3;
const HOST_MACOS = 19;
const UNIX_TYPE_MASK = 0o170000;
const UNIX_FILE = 0o100000;
const UNIX_FOLDER = 0o040000;
// A tool that reads the local headers in order extracts an entry that is in such bytes, and the central directory hides it.
const UNCLAIMED_BYTES = "bytes that no part of the ZIP archive claims";
const EXTRA_ZIP64 = 0x0001;
// Zip64, the fields for times and owners (0x4453 is the security descriptor of Windows), and the mark of a `jar` file
// (0xcafe). A field that is not here can give the entry another name or another file type for one tool.
const EXTRA_PERMITTED: ReadonlySet<number> = new Set([EXTRA_ZIP64, 0x000a, 0x4453, 0x5455, 0x5855, 0x7855, 0x7875, 0xcafe]);
// DOS, Unix, NTFS (APPNOTE gives it 10, and Info-ZIP writes 11), VFAT, and macOS. The host decides how a tool reads the
// attributes, and 7-Zip reads those of an Amiga host in another form.
const HOSTS_PERMITTED: ReadonlySet<number> = new Set([0, HOST_UNIX, 10, 11, 14, HOST_MACOS]);
const ZIP_METHOD_STORED = 0;
const ZIP_METHOD_DEFLATE = 8;

const U16_MAX = 0xffff;
const U32_MAX = 0xffffffff;

/**
 * The trust file shipped in this release, or `null` until the production log public key is
 * committed. No config path, no environment variable, and no placeholder key.
 */
const RELEASE_TRUST_FILE_JSON: string | null = null;
let releaseTrustJsonOverride: string | null = null;

/** Test-only override for the shipped release trust JSON (pass `null` in `afterEach` to reset). */
export function __setReleaseTrustJsonForTest(json: string | null): void {
    releaseTrustJsonOverride = json;
}

function parseTrustText(text: string, path: string): Result<TrustFile, VerifyFileError> {
    if (Buffer.byteLength(text, "utf8") > MAX_SMALL_FILE) {
        return err({ type: "trust_unreadable", path, detail: `exceeds ${String(MAX_SMALL_FILE)} byte limit` });
    }
    return parseTrustFile(text).mapErr((e): VerifyFileError => ({
        type: "trust_unreadable",
        path,
        detail: e.field === "" ? "not a valid trust file JSON object" : `invalid field "${e.field}"`,
    }));
}

function loadReleaseTrustFile(): Result<TrustFile | null, VerifyFileError> {
    const raw = releaseTrustJsonOverride ?? RELEASE_TRUST_FILE_JSON;
    if (raw === null) return ok(null);
    return parseTrustText(raw, "release trust file");
}

/** Where the trust file used to verify a proof bundle came from. */
export type TrustSource = { kind: "release" } | { kind: "file"; path: string };

/**
 * The `Trust:` line of a bundle verdict. The path of a file is in quotes, thus no name of a file can read as the trust
 * of this release.
 */
export function formatTrustLine(trust: TrustSource): string {
    return trust.kind === "release" ? "Trust: of this release." : `Trust: file "${visibleRow(trust.path)}"`;
}

/** Options for {@link verifyExportFile}. */
export type VerifyExportOpts = {
    /** Explicit `--trust <path>` file. Overrides the release trust file when set. */
    readonly trustPath?: string;
    /** Explicit `--receipt <path>` files (checkpoint note, bundle directory, or bundle ZIP). */
    readonly receiptPaths?: readonly string[];
};

/** Operational, input, or archive failure before a verdict can be produced. */
export type VerifyFileError =
    | { type: "not_found"; path: string }
    | { type: "not_readable"; path: string; cause: unknown }
    | { type: "not_a_file_or_dir"; path: string }
    | { type: "trust_unreadable"; path: string; detail: string }
    | { type: "receipt_unreadable"; path: string; detail: string }
    | { type: "receipt_limit"; count: number; max: number }
    | { type: "unsafe_path"; path: string; detail: string }
    | { type: "archive_corrupt"; path: string; detail: string }
    | { type: "archive_limit"; path: string; detail: string }
    | { type: "crypto"; error: ProvSigningError };

/** Outcome of verifying a proof bundle or a released `.sig.json` export. */
export type VerifyExportOutcome =
    | { kind: "bundle"; verdict: BundleVerdict; trust: TrustSource }
    | { kind: "no-trust" }
    | { kind: "legacy"; verdict: BundleVerdict }
    | { kind: "no-attestation" };

/** Human-readable error message for a {@link VerifyFileError}, sanitized for terminal output. */
export function describeVerifyFileError(error: VerifyFileError): string {
    switch (error.type) {
        case "not_found":
            return `File not found: ${visibleRow(error.path)}`;
        case "not_readable":
            return `Could not read ${visibleRow(error.path)}: ${visibleRow(describeCause(error.cause))}`;
        case "not_a_file_or_dir":
            return `Not a regular file or directory: ${visibleRow(error.path)}`;
        case "trust_unreadable":
            return `Could not read trust file ${visibleRow(error.path)}: ${visibleRow(error.detail)}`;
        case "receipt_unreadable":
            return `Could not read receipt ${visibleRow(error.path)}: ${visibleRow(error.detail)}`;
        case "receipt_limit":
            return `Too many --receipt files (${String(error.count)}); the maximum is ${String(error.max)}.`;
        case "unsafe_path":
            return `Refused unsafe path in bundle (${visibleRow(error.path)}): ${visibleRow(error.detail)}`;
        case "archive_corrupt":
            return `Could not read bundle archive ${visibleRow(error.path)}: ${visibleRow(error.detail)}`;
        case "archive_limit":
            return `Bundle archive ${visibleRow(error.path)} exceeds verifier limit: ${visibleRow(error.detail)}`;
        case "crypto":
            return `Verification failed internally (${error.error.type}).`;
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled VerifyFileError: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Exit code for a {@link VerifyExportOutcome}:
 * - `0` only on a `confirmed` proof bundle.
 * - `2` on bundle `cannot confirm`, no release trust file, valid legacy `.sig.json`, or missing sidecar.
 * - `1` on `failed` (`conflict` / `fork` / `LEGACY_DIFFERS`) or a damaged/oversized legacy `.sig.json` or document.
 */
export function verifyOutcomeExitCode(outcome: VerifyExportOutcome): 0 | 1 | 2 {
    switch (outcome.kind) {
        case "no-trust":
        case "no-attestation":
            return 2;
        case "bundle": {
            const summary = bundleSummaryOf(outcome.verdict);
            if (summary === "confirmed") return 0;
            return summary === "cannot confirm" ? 2 : 1;
        }
        case "legacy": {
            const { reasons } = outcome.verdict.results.bytes;
            const isCleanLegacy = reasons.length > 0 && reasons.every(({ code }) => code === "LEGACY_FORMAT");
            return isCleanLegacy ? 2 : 1;
        }
        default: {
            const exhaustive: never = outcome;
            throw new Error(`unhandled VerifyExportOutcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

// --- Bounded low-level file reading ---

/**
 * Read up to `limit + 1` bytes from an already-open regular-file handle, starting at byte 0.
 * Stops as soon as `limit + 1` bytes are observed so a growing file cannot exceed the bound.
 */
async function readBoundedFromHandle(handle: FileHandle, limit: number): Promise<Uint8Array> {
    const target = limit + 1;
    const chunks: Uint8Array[] = [];
    let total = 0;
    let position = 0;
    while (total < target) {
        const want = Math.min(READ_CHUNK_BYTES, target - total);
        const buf = Buffer.allocUnsafe(want);
        const { bytesRead } = await handle.read(buf, 0, want, position);
        if (bytesRead === 0) break;
        chunks.push(bytesRead === want ? buf : buf.subarray(0, bytesRead));
        total += bytesRead;
        position += bytesRead;
    }
    if (chunks.length === 0) return new Uint8Array(0);
    if (chunks.length === 1) return chunks[0] ?? new Uint8Array(0);
    return Buffer.concat(chunks, total);
}

/** Read exact `length` bytes at `offset` from `handle`, returning `null` if EOF is hit early. */
async function readExactFromHandle(handle: FileHandle, offset: number, length: number): Promise<Buffer | null> {
    if (length === 0) return Buffer.alloc(0);
    const buf = Buffer.allocUnsafe(length);
    let read = 0;
    while (read < length) {
        const { bytesRead } = await handle.read(buf, read, length - read, offset + read);
        if (bytesRead === 0) return null;
        read += bytesRead;
    }
    return buf;
}

async function closeQuietly(handle: FileHandle): Promise<void> {
    try {
        await handle.close();
    } catch {
        // Closing a read-only handle on teardown has no recovery action.
    }
}

type BoundedReadError = { kind: "absent" } | { kind: "not_file" } | { kind: "too_large" } | { kind: "io"; cause: unknown };

/**
 * Open a top-level user-supplied regular file (following symlinks on the top-level path itself,
 * never blocking on a FIFO) and read at most `limit` bytes. Returns `too_large` without allocating
 * a full `limit + 1` buffer when `stats.size > limit` or when the file grows past `limit`.
 */
async function readRegularFileBounded(path: string, limit: number): Promise<Result<Uint8Array, BoundedReadError>> {
    let handle: FileHandle;
    try {
        handle = await open(path, READ_NONBLOCK_FLAGS);
    } catch (cause) {
        return isAbsence(cause) ? err({ kind: "absent" }) : err({ kind: "io", cause });
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) return err({ kind: "not_file" });
        if (info.size > limit) return err({ kind: "too_large" });
        const bytes = await readBoundedFromHandle(handle, limit);
        if (bytes.length > limit) return err({ kind: "too_large" });
        return ok(bytes);
    } catch (cause) {
        return err({ kind: "io", cause });
    } finally {
        await closeQuietly(handle);
    }
}

/**
 * Whether a regular file starts with a ZIP signature. The name does not decide: a legacy export can have each name.
 */
async function hasZipMagic(path: string): Promise<Result<boolean, VerifyFileError>> {
    let handle: FileHandle;
    try {
        handle = await open(path, READ_NONBLOCK_FLAGS);
    } catch (cause) {
        return isAbsence(cause) ? err({ type: "not_found", path }) : err({ type: "not_readable", path, cause });
    }
    try {
        if (!(await handle.stat()).isFile()) return err({ type: "not_a_file_or_dir", path });
        const header = await readExactFromHandle(handle, 0, 4);
        if (header === null) return ok(false);
        const sig = header.readUInt32LE(0);
        return ok(sig === SIG_LFH || sig === SIG_EOCD || sig === SIG_SPANNED);
    } catch (cause) {
        return err({ type: "not_readable", path, cause });
    } finally {
        await closeQuietly(handle);
    }
}

// --- Safe relative bundle path validation ---

// The characters that each tool keeps. `unzip` cuts a name at `;`, Windows reads `:` as a stream and `~` as the mark of a
// short name, and tools for Windows write `_` for other characters. Thus a name with one can replace another file.
const SAFE_PATH_CHARACTERS: ReadonlySet<string> = new Set("ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789 ()+,-./=@_");

/**
 * Validate a relative POSIX path inside a bundle (directory or ZIP). Rejects each character outside
 * `SAFE_PATH_CHARACTERS`, a leading `/`, empty segments, `.`, `..`, and a dot or a space at the end of a segment.
 */
function splitSafeBundlePath(relPath: string, allowTrailingSlash: boolean): string[] | null {
    for (const character of relPath) if (!SAFE_PATH_CHARACTERS.has(character)) return null;
    const trimmed = allowTrailingSlash && relPath.endsWith("/") ? relPath.slice(0, -1) : relPath;
    const segments = trimmed.split("/");
    for (const seg of segments) {
        // This covers `.` and `..`, and Windows removes a dot and a space at the end of a name.
        if (seg.length === 0 || seg.endsWith(".") || seg.endsWith(" ")) return null;
    }
    return segments;
}

// --- Directory BundleFiles reader ---

// `path.join` and the `fs.realpath` of Bun remove a `..` of the base from the text, and POSIX looks at a link first.
function appendSegment(base: string, segment: string): string {
    const hasTrailingSep = base.endsWith("/") || (sep === "\\" && base.endsWith("\\"));
    return hasTrailingSep ? `${base}${segment}` : `${base}${sep}${segment}`;
}

/**
 * Open a directory bundle as a bounded {@link BundleFiles} reader. Reads the folder that `stat(rootDir)`
 * finds, validates every requested relative path, refuses symbolic links on every segment, and stops
 * at `limit + 1` bytes.
 */
export function openDirectoryBundle(rootDir: string): BundleFiles<VerifyFileError> {
    // Windows reads `C:x` from the current folder of the drive, and `C:\x` from its root. POSIX has no such form, and
    // there `resolve` can name another folder, because it removes a `..` before the system looks at a link.
    const root = process.platform === "win32" ? resolve(rootDir) : rootDir;
    return {
        read(relPath: string, limit: number): ResultAsync<Uint8Array | null, VerifyFileError> {
            return new ResultAsync(readDirectoryEntry(root, relPath, limit));
        },
    };
}

async function readDirectoryEntry(rootDir: string, relPath: string, limit: number): Promise<Result<Uint8Array | null, VerifyFileError>> {
    const segments = splitSafeBundlePath(relPath, false);
    if (segments === null) return err({ type: "unsafe_path", path: relPath, detail: "path must be relative ASCII with no traversal" });

    // Refuse any symbolic link along parent and leaf segments, recording `(dev, ino)` to catch a swap before `open`.
    const parents: { path: string; dev: number; ino: number }[] = [];
    let leafDev = 0;
    let leafIno = 0;
    let current = rootDir;
    for (let i = 0; i < segments.length; i++) {
        const segment = segments[i] ?? "";
        current = appendSegment(current, segment);
        let info;
        try {
            info = await lstat(current);
        } catch (cause) {
            return isAbsence(cause) ? ok(null) : err({ type: "not_readable", path: current, cause });
        }
        if (info.isSymbolicLink()) return err({ type: "unsafe_path", path: relPath, detail: `symbolic link at ${segment}` });
        const isLast = i === segments.length - 1;
        if (!isLast) {
            if (!info.isDirectory()) return ok(null);
            parents.push({ path: current, dev: info.dev, ino: info.ino });
        } else {
            if (info.isDirectory()) return ok(null);
            if (!info.isFile()) return err({ type: "unsafe_path", path: relPath, detail: "expected a regular file" });
            leafDev = info.dev;
            leafIno = info.ino;
        }
    }

    let handle: FileHandle;
    try {
        handle = await open(current, READ_NO_FOLLOW_FLAGS);
    } catch (cause) {
        if (isAbsence(cause)) return ok(null);
        if (errnoCode(cause) === "ELOOP") return err({ type: "unsafe_path", path: relPath, detail: "symbolic link refused" });
        return err({ type: "not_readable", path: current, cause });
    }
    try {
        const info = await handle.stat();
        if (!info.isFile()) return err({ type: "unsafe_path", path: relPath, detail: "expected a regular file" });
        if (info.dev !== leafDev || info.ino !== leafIno) {
            return err({ type: "unsafe_path", path: relPath, detail: "file changed during open" });
        }
        for (const parent of parents) {
            const reInfo = await lstat(parent.path);
            if (reInfo.isSymbolicLink() || !reInfo.isDirectory() || reInfo.dev !== parent.dev || reInfo.ino !== parent.ino) {
                return err({ type: "unsafe_path", path: relPath, detail: "parent directory changed during open" });
            }
        }
        if (info.size > limit) return ok(new Uint8Array(limit + 1));
        return ok(await readBoundedFromHandle(handle, limit));
    } catch (cause) {
        return err({ type: "not_readable", path: current, cause });
    } finally {
        await closeQuietly(handle);
    }
}

// --- Zero-dependency bounded ZIP BundleFiles reader ---

type ZipEntry = {
    name: string;
    method: number;
    crc32: number;
    compressedSize: number;
    uncompressedSize: number;
    dataStart: number;
};

/** Options for {@link openZipBundle}. */
export type OpenZipOpts = {
    /** Override the total compressed-byte read budget across one verification (defaults to `2 * BUNDLE_LIMITS.bytes`). */
    readonly maxCompressedReadBytes?: number;
};

type OpenedZip = {
    /** The size of the archive, from the open handle. */
    readonly size: number;
    files: BundleFiles<VerifyFileError>;
    /**
     * Decode each entry that `files` did not give, and drop its content. An entry can hide another one after the end of
     * its stream, and a tool that reads in order extracts that one over a file that the verdict confirms.
     */
    decodeRest: () => Promise<Result<void, VerifyFileError>>;
    close: () => Promise<void>;
};

function readUInt64Safe(buf: Buffer, offset: number): number | null {
    const big = buf.readBigUInt64LE(offset);
    if (big > BigInt(Number.MAX_SAFE_INTEGER)) return null;
    return Number(big);
}

/** Upper bound on compressed bytes for a single entry declaring `uncompressedSize` bytes. */
function maxCompressedFor(uncompressedSize: number): number {
    // The fixed Huffman code of deflate takes up to 9 bits for a byte, and Bun writes it at level 1 for random bytes.
    return uncompressedSize + Math.ceil(uncompressedSize / 8) + 64 * KIB;
}

/**
 * The length of the data descriptor at `offset`, or `null` when it does not agree with the central entry. The signature
 * is necessary: without it, a tool that reads in order can miss the descriptor, and then look for the next entry in a wrong
 * place.
 */
async function matchDataDescriptor(
    handle: FileHandle,
    offset: number,
    isZip64Sizes: boolean,
    central: { readonly entryCrc: number; readonly compressedSize: number; readonly uncompressedSize: number },
): Promise<number | null> {
    const length = isZip64Sizes ? 24 : 16;
    const buf = await readExactFromHandle(handle, offset, length);
    if (buf === null || buf.readUInt32LE(0) !== SIG_SPANNED || buf.readUInt32LE(4) !== central.entryCrc) return null;
    const comp = isZip64Sizes ? readUInt64Safe(buf, 8) : buf.readUInt32LE(8);
    const uncomp = isZip64Sizes ? readUInt64Safe(buf, 16) : buf.readUInt32LE(12);
    return comp === central.compressedSize && uncomp === central.uncompressedSize ? length : null;
}

/**
 * The fault of the first two entries that one folder cannot hold together, or `null`. The key of a name is in lower case,
 * because macOS and Windows read two names that differ only in case as one. In the key, `/` becomes the lowest
 * character, thus an entry below a file comes directly after that file, and one look at each neighbor is sufficient.
 */
function findNameClash(entries: readonly { readonly name: string; readonly isDirEntry: boolean }[]): string | null {
    const keyed = entries.map(({ name, isDirEntry }) => ({
        name,
        isDirEntry,
        key: (isDirEntry ? name.slice(0, -1) : name).toLowerCase().replaceAll("/", "\0"),
    }));
    keyed.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
    for (const [i, entry] of keyed.entries()) {
        const next = keyed[i + 1];
        if (next === undefined) break;
        if (next.key === entry.key) return `duplicate entry name "${next.name}"`;
        if (!entry.isDirEntry && next.key.startsWith(`${entry.key}\0`)) return `entry "${next.name}" is below the file "${entry.name}"`;
    }
    return null;
}

/**
 * The payload of the Zip64 field (`0x0001`) in a ZIP extra buffer, or `null` without one. Two readers must not read the
 * buffer in two ways, thus a second Zip64 field, a field that is not permitted, and a byte outside a field are faults.
 */
function readZip64Extra(extra: Buffer): Result<Buffer | null, string> {
    let zip64: Buffer | null = null;
    let pos = 0;
    while (pos < extra.length) {
        if (pos + 4 > extra.length) return err("malformed extra field");
        const headerId = extra.readUInt16LE(pos);
        const end = pos + 4 + extra.readUInt16LE(pos + 2);
        if (end > extra.length) return err("malformed extra field");
        if (!EXTRA_PERMITTED.has(headerId)) return err(`extra field 0x${headerId.toString(16).padStart(4, "0")} is not supported`);
        if (headerId === EXTRA_ZIP64) {
            if (zip64 !== null) return err("second Zip64 extra field");
            zip64 = extra.subarray(pos + 4, end);
        }
        pos = end;
    }
    return ok(zip64);
}

function parseZip64Extra(
    field: Buffer,
    needUncompressed: boolean,
    needCompressed: boolean,
    needOffset: boolean,
    needDisk: boolean,
): { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number; diskStart?: number } | null {
    let cursor = 0;
    const end = field.length;
    const out: { uncompressedSize?: number; compressedSize?: number; localHeaderOffset?: number; diskStart?: number } = {};
    if (needUncompressed) {
        if (cursor + 8 > end) return null;
        const v = readUInt64Safe(field, cursor);
        if (v === null) return null;
        out.uncompressedSize = v;
        cursor += 8;
    }
    if (needCompressed) {
        if (cursor + 8 > end) return null;
        const v = readUInt64Safe(field, cursor);
        if (v === null) return null;
        out.compressedSize = v;
        cursor += 8;
    }
    if (needOffset) {
        if (cursor + 8 > end) return null;
        const v = readUInt64Safe(field, cursor);
        if (v === null) return null;
        out.localHeaderOffset = v;
        cursor += 8;
    }
    if (needDisk) {
        if (cursor + 4 > end) return null;
        out.diskStart = field.readUInt32LE(cursor);
        cursor += 4;
    }
    // A byte that no sentinel calls for can contradict an ordinary value.
    return cursor === end ? out : null;
}

/**
 * Compare the local header `lfh` and its `extra` with the central entry. Gives whether the local header has a Zip64
 * extra, or the contradiction. A local value must equal the central one, or be 0 where a writer can leave it open: in
 * a streamed entry (bit 3), and in a Zip64 extra that the writer reserved and then did not need.
 */
function checkLocalHeader(
    lfh: Buffer,
    extra: Buffer,
    central: { readonly entryCrc: number; readonly compressedSize: number; readonly uncompressedSize: number; readonly zip64Sizes: boolean },
): Result<boolean, string> {
    const agrees = (local: number | undefined, value: number, open: boolean): boolean => local === value || (open && local === 0);
    const streamed = (lfh.readUInt16LE(6) & ZIP_FLAG_DATA_DESCRIPTOR) !== 0;
    const comp = lfh.readUInt32LE(18);
    const uncomp = lfh.readUInt32LE(22);
    const sentinel = comp === U32_MAX;

    if (!agrees(lfh.readUInt32LE(14), central.entryCrc, streamed)) return err("CRC mismatch between local and central headers");
    if (sentinel !== (uncomp === U32_MAX)) return err("partial local Zip64 sentinel");
    if (!sentinel && !agrees(comp, central.compressedSize, streamed)) return err("compressed size mismatch");
    if (!sentinel && !agrees(uncomp, central.uncompressedSize, streamed)) return err("uncompressed size mismatch");

    const zip64 = readZip64Extra(extra);
    if (zip64.isErr()) return err(`local ${zip64.error}`);
    if (!sentinel && zip64.value === null) {
        // Tools do not agree on the width of such a data descriptor.
        return streamed && central.zip64Sizes ? err("Zip64 sizes of a streamed entry only in the central directory") : ok(false);
    }
    const sizes = zip64.value === null ? null : parseZip64Extra(zip64.value, true, true, false, false);
    if (sizes === null) return err("missing or malformed local Zip64 extra");
    const open = streamed || !sentinel;
    if (!agrees(sizes.uncompressedSize, central.uncompressedSize, open) || !agrees(sizes.compressedSize, central.compressedSize, open)) {
        return err("mismatched local Zip64 sizes");
    }
    return ok(true);
}

type EndRecord = {
    readonly diskNumber: number;
    readonly cdStartDisk: number;
    readonly entriesOnDisk: number;
    readonly totalEntries: number;
    readonly cdSize: number;
    readonly cdOffset: number;
};

const END_SENTINELS: EndRecord = {
    diskNumber: U16_MAX,
    cdStartDisk: U16_MAX,
    entriesOnDisk: U16_MAX,
    totalEntries: U16_MAX,
    cdSize: U32_MAX,
    cdOffset: U32_MAX,
};

function hasEndSentinel(end: EndRecord): boolean {
    return keysOf(END_SENTINELS).some((field) => end[field] === END_SENTINELS[field]);
}

/** Whether each value of the ordinary end record is its sentinel or the value of the Zip64 record. */
function endRecordsAgree(end: EndRecord, zip64: EndRecord): boolean {
    return keysOf(END_SENTINELS).every((field) => end[field] === END_SENTINELS[field] || end[field] === zip64[field]);
}

/**
 * Open a ZIP proof bundle as a random-access {@link BundleFiles} reader.
 * Enforces archive size, Central Directory size, entry count, full-archive LFH + data-descriptor +
 * Zip64 consistency and non-overlapping byte ranges, unique safe ASCII names, stored/deflate
 * methods, per-entry and total compressed-byte bounds, streamed inflation aborting past `limit`,
 * and CRC-32 verification. Caller must invoke `close()` in `finally`.
 */
export async function openZipBundle(archivePath: string, opts: OpenZipOpts = {}): Promise<Result<OpenedZip, VerifyFileError>> {
    const corrupt = (detail: string): Result<never, VerifyFileError> => err({ type: "archive_corrupt", path: archivePath, detail });
    const overLimit = (detail: string): Result<never, VerifyFileError> => err({ type: "archive_limit", path: archivePath, detail });

    let handle: FileHandle;
    try {
        handle = await open(archivePath, READ_NONBLOCK_FLAGS);
    } catch (cause) {
        return isAbsence(cause) ? err({ type: "not_found", path: archivePath }) : err({ type: "not_readable", path: archivePath, cause });
    }

    let transferred = false;
    try {
        const info = await handle.stat();
        if (!info.isFile()) return err({ type: "not_a_file_or_dir", path: archivePath });
        const fileSize = info.size;
        if (fileSize > MAX_ZIP_ARCHIVE_BYTES) {
            return overLimit(`archive size ${String(fileSize)} exceeds ${String(MAX_ZIP_ARCHIVE_BYTES)} bytes`);
        }
        if (fileSize < 22) return corrupt("file is smaller than a ZIP end-of-central-directory record");

        // An archive comment can hold another archive, and tools do not agree on the end record to take. Thus no comment.
        const eocdOffset = fileSize - 22;
        const eocd = await readExactFromHandle(handle, eocdOffset, 22);
        if (eocd === null) return corrupt("could not read end of archive");
        if (eocd.readUInt32LE(0) !== SIG_EOCD || eocd.readUInt16LE(20) !== 0)
            return corrupt("the archive does not end with its end record: it is cut, or it has a comment");

        let end: EndRecord = {
            diskNumber: eocd.readUInt16LE(4),
            cdStartDisk: eocd.readUInt16LE(6),
            entriesOnDisk: eocd.readUInt16LE(8),
            totalEntries: eocd.readUInt16LE(10),
            cdSize: eocd.readUInt32LE(12),
            cdOffset: eocd.readUInt32LE(16),
        };
        let cdEndLimit = eocdOffset;

        // Some readers use a Zip64 record only for a sentinel value, and others use it each time that its locator is
        // there. Thus the locator decides here, and the two records must agree.
        const locator = eocdOffset < 20 ? null : await readExactFromHandle(handle, eocdOffset - 20, 20);
        if (locator !== null && locator.readUInt32LE(0) === SIG_ZIP64_LOCATOR) {
            const locatorDisk = locator.readUInt32LE(4);
            const zip64EocdOffset = readUInt64Safe(locator, 8);
            const totalDisks = locator.readUInt32LE(16);
            if (locatorDisk !== 0 || totalDisks !== 1 || zip64EocdOffset === null || zip64EocdOffset + 56 > eocdOffset - 20) {
                return corrupt("invalid or multi-disk Zip64 locator");
            }
            const z64 = await readExactFromHandle(handle, zip64EocdOffset, 56);
            if (z64 === null || z64.readUInt32LE(0) !== SIG_ZIP64_EOCD) return corrupt("invalid Zip64 end-of-central-directory record");
            const recordSize = readUInt64Safe(z64, 4);
            const entriesOnDisk = readUInt64Safe(z64, 24);
            const totalEntries = readUInt64Safe(z64, 32);
            const cdSize = readUInt64Safe(z64, 40);
            const cdOffset = readUInt64Safe(z64, 48);
            if (
                recordSize === null ||
                recordSize < 44 ||
                zip64EocdOffset + 12 + recordSize !== eocdOffset - 20 ||
                entriesOnDisk === null ||
                totalEntries === null ||
                cdSize === null ||
                cdOffset === null
            ) {
                return corrupt("malformed Zip64 end-of-central-directory fields");
            }
            const z64End: EndRecord = { diskNumber: z64.readUInt32LE(16), cdStartDisk: z64.readUInt32LE(20), entriesOnDisk, totalEntries, cdSize, cdOffset };
            if (!endRecordsAgree(end, z64End)) return corrupt("the end record contradicts the Zip64 end record");
            end = z64End;
            cdEndLimit = zip64EocdOffset;
        } else if (hasEndSentinel(end)) {
            return corrupt("missing Zip64 locator");
        }

        const { diskNumber, cdStartDisk, entriesOnDisk, totalEntries, cdSize, cdOffset } = end;
        if (diskNumber !== 0 || cdStartDisk !== 0 || entriesOnDisk !== totalEntries) return corrupt("multi-disk ZIP archives are not supported");
        if (totalEntries > MAX_ZIP_ENTRIES) {
            return overLimit(`archive has ${String(totalEntries)} entries, above the maximum of ${String(MAX_ZIP_ENTRIES)}`);
        }
        if (cdSize > MAX_ZIP_CENTRAL_DIR_BYTES) {
            return overLimit(`central directory size ${String(cdSize)} exceeds ${String(MAX_ZIP_CENTRAL_DIR_BYTES)} bytes`);
        }
        if (cdOffset > cdEndLimit || cdSize > cdEndLimit - cdOffset) return corrupt("central directory extends past end of archive");
        if (cdOffset + cdSize !== cdEndLimit) return corrupt(UNCLAIMED_BYTES);

        const cd = await readExactFromHandle(handle, cdOffset, cdSize);
        if (cd === null) return corrupt("could not read central directory");

        type ParsedCdEntry = {
            name: string;
            nameLen: number;
            isDirEntry: boolean;
            flags: number;
            method: number;
            entryCrc: number;
            compressedSize: number;
            uncompressedSize: number;
            localHeaderOffset: number;
            zip64Sizes: boolean;
        };

        const cdEntries: ParsedCdEntry[] = [];
        // The key is the name in lower case.
        const entries = new Map<string, ZipEntry>();
        let pos = 0;

        for (let i = 0; i < totalEntries; i++) {
            if (pos + 46 > cdSize || cd.readUInt32LE(pos) !== SIG_CDH) return corrupt(`invalid central directory header at entry ${String(i)}`);
            const host = cd.readUInt8(pos + 5);
            if (!HOSTS_PERMITTED.has(host)) return corrupt(`unsupported ZIP host ${String(host)} at entry ${String(i)}`);
            const flags = cd.readUInt16LE(pos + 8);
            if ((flags & ~ZIP_FLAGS_PERMITTED) !== 0)
                return corrupt(`unsupported ZIP flags 0x${flags.toString(16)} (for example, encryption) at entry ${String(i)}`);
            const method = cd.readUInt16LE(pos + 10);
            if (method !== ZIP_METHOD_STORED && method !== ZIP_METHOD_DEFLATE) return corrupt(`unsupported ZIP compression method ${String(method)}`);
            const entryCrc = cd.readUInt32LE(pos + 16);
            let compressedSize = cd.readUInt32LE(pos + 20);
            let uncompressedSize = cd.readUInt32LE(pos + 24);
            const nameLen = cd.readUInt16LE(pos + 28);
            const extraLen = cd.readUInt16LE(pos + 30);
            const commentLen = cd.readUInt16LE(pos + 32);
            let diskStart = cd.readUInt16LE(pos + 34);
            let localHeaderOffset = cd.readUInt32LE(pos + 42);

            if (pos + 46 + nameLen + extraLen + commentLen > cdSize) return corrupt(`truncated central directory entry ${String(i)}`);

            const nameBytes = cd.subarray(pos + 46, pos + 46 + nameLen);
            const extra = cd.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
            const needUncomp = uncompressedSize === U32_MAX;
            const needComp = compressedSize === U32_MAX;
            const needOff = localHeaderOffset === U32_MAX;
            const needDisk = diskStart === U16_MAX;
            const zip64 = readZip64Extra(extra);
            if (zip64.isErr()) return corrupt(`${zip64.error} at entry ${String(i)}`);
            if (needUncomp || needComp || needOff || needDisk) {
                const z64Extra = zip64.value === null ? null : parseZip64Extra(zip64.value, needUncomp, needComp, needOff, needDisk);
                if (z64Extra === null) return corrupt(`missing or malformed Zip64 extra field at entry ${String(i)}`);
                if (z64Extra.uncompressedSize !== undefined) uncompressedSize = z64Extra.uncompressedSize;
                if (z64Extra.compressedSize !== undefined) compressedSize = z64Extra.compressedSize;
                if (z64Extra.localHeaderOffset !== undefined) localHeaderOffset = z64Extra.localHeaderOffset;
                if (z64Extra.diskStart !== undefined) diskStart = z64Extra.diskStart;
            } else if (zip64.value !== null) {
                return corrupt(`unexpected Zip64 extra field at entry ${String(i)}`);
            }
            if (diskStart !== 0) return corrupt("multi-disk ZIP entry is not supported");

            const name = nameBytes.toString("latin1");
            if (splitSafeBundlePath(name, true) === null) {
                return corrupt(`the entry name "${name}" has a character or a form that not each tool keeps`);
            }

            const isDirEntry = name.endsWith("/");
            // Of each host, because `unzip` also takes the Unix type from an entry of a DOS host.
            const attributes = cd.readUInt32LE(pos + 38);
            const unixType = (attributes >>> 16) & UNIX_TYPE_MASK;
            // Without the high half, a tool can take the Unix type of a Unix host from the low half.
            const isTypeInLowHalf = (host === HOST_UNIX || host === HOST_MACOS) && attributes >>> 16 === 0 && (attributes & UNIX_TYPE_MASK) !== 0;
            const permitted = isDirEntry ? DOS_FILE_PERMITTED | DOS_FOLDER : DOS_FILE_PERMITTED;
            const isOtherDosType = isTypeInLowHalf || (attributes & 0xffff & ~permitted) !== 0;
            if (isOtherDosType || (unixType !== 0 && unixType !== (isDirEntry ? UNIX_FOLDER : UNIX_FILE)))
                return corrupt(`entry "${name}" has a file type that does not match its name, or that is not in its usual place`);
            if (isDirEntry && uncompressedSize !== 0) {
                return corrupt(`directory entry "${name}" has non-empty data`);
            }
            if (method === ZIP_METHOD_STORED && compressedSize !== uncompressedSize) {
                return corrupt(`stored entry "${name}" has mismatched sizes`);
            }
            // A tool that reads the local headers in order cannot find the end of the content of such an entry.
            if (method === ZIP_METHOD_STORED && (flags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0 && compressedSize !== 0) {
                return corrupt(`stored entry "${name}" has content and a data descriptor`);
            }

            if (localHeaderOffset > cdOffset || 30 + nameLen > cdOffset - localHeaderOffset) {
                return corrupt(`entry "${name}" extends past central directory`);
            }

            cdEntries.push({
                name,
                nameLen,
                isDirEntry,
                flags,
                method,
                entryCrc,
                compressedSize,
                uncompressedSize,
                localHeaderOffset,
                zip64Sizes: needComp || needUncomp,
            });
            pos += 46 + nameLen + extraLen + commentLen;
        }

        if (pos !== cdSize) return corrupt("trailing bytes in central directory");
        const clash = findNameClash(cdEntries);
        if (clash !== null) return corrupt(clash);

        // Sort entries by local header offset first so the first overlapping byte range fails
        // immediately without reading local extra fields or descriptors for subsequent entries.
        cdEntries.sort((a, b) => a.localHeaderOffset - b.localHeaderOffset);
        let prevEndOffset = 0;

        for (let i = 0; i < cdEntries.length; i++) {
            const entry = cdEntries[i];
            if (entry === undefined) continue;
            const { name, nameLen, flags, method, entryCrc, compressedSize, uncompressedSize, localHeaderOffset } = entry;

            if (localHeaderOffset < prevEndOffset) return corrupt("overlapping ZIP entries");
            if (localHeaderOffset > prevEndOffset) return corrupt(UNCLAIMED_BYTES);
            const nextOffset = i + 1 < cdEntries.length ? (cdEntries[i + 1]?.localHeaderOffset ?? cdOffset) : cdOffset;

            // Validate every entry's Local File Header, Zip64 extra, and bit-3 data descriptor up front so
            // unread entries cannot hide overlapping byte ranges or local/central header mismatches.
            const lfh = await readExactFromHandle(handle, localHeaderOffset, 30);
            if (lfh === null || lfh.readUInt32LE(0) !== SIG_LFH) return corrupt(`invalid local header for "${name}"`);
            const lfhFlags = lfh.readUInt16LE(6);
            const lfhMethod = lfh.readUInt16LE(8);
            const lfhNameLen = lfh.readUInt16LE(26);
            const lfhExtraLen = lfh.readUInt16LE(28);

            if ((lfhFlags & ~ZIP_FLAGS_PERMITTED) !== 0) return corrupt(`unsupported ZIP flags 0x${lfhFlags.toString(16)} in the local header for "${name}"`);
            if ((lfhFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== (flags & ZIP_FLAG_DATA_DESCRIPTOR)) {
                return corrupt(`data-descriptor flag mismatch for "${name}"`);
            }
            if (lfhMethod !== method) return corrupt(`compression method mismatch for "${name}"`);
            if (lfhNameLen !== nameLen) return corrupt(`name length mismatch for "${name}"`);

            const lfhName = await readExactFromHandle(handle, localHeaderOffset + 30, lfhNameLen);
            if (lfhName === null || lfhName.toString("latin1") !== name) return corrupt(`local header name mismatch for "${name}"`);

            const dataStart = localHeaderOffset + 30 + lfhNameLen + lfhExtraLen;
            if (dataStart > cdOffset || compressedSize > cdOffset - dataStart) {
                return corrupt(`entry "${name}" extends past central directory`);
            }
            const dataEnd = dataStart + compressedSize;
            if (dataEnd > nextOffset) return corrupt("overlapping ZIP entries");
            let endOffset = dataEnd;

            const lfhExtra = await readExactFromHandle(handle, localHeaderOffset + 30 + lfhNameLen, lfhExtraLen);
            if (lfhExtra === null) return corrupt(`truncated local extra field for "${name}"`);
            const local = checkLocalHeader(lfh, lfhExtra, entry);
            if (local.isErr()) return corrupt(`${local.error} for "${name}"`);

            if ((lfhFlags & ZIP_FLAG_DATA_DESCRIPTOR) !== 0) {
                const descLen = await matchDataDescriptor(handle, dataEnd, local.value, entry);
                if (descLen === null) return corrupt(`invalid or mismatched data descriptor for "${name}"`);
                endOffset = dataEnd + descLen;
                if (endOffset > nextOffset) return corrupt("overlapping ZIP entries");
            }

            prevEndOffset = endOffset;
            entries.set(name.toLowerCase(), { name, method, crc32: entryCrc, compressedSize, uncompressedSize, dataStart });
        }

        if (prevEndOffset !== cdOffset) return corrupt(UNCLAIMED_BYTES);

        const maxTotalCompressed = opts.maxCompressedReadBytes ?? MAX_ZIP_COMPRESSED_READ_BYTES;
        const compressedBudget = { left: maxTotalCompressed, max: maxTotalCompressed };
        const given = new Set<string>();
        const files: BundleFiles<VerifyFileError> = {
            read(relPath: string, limit: number): ResultAsync<Uint8Array | null, VerifyFileError> {
                return new ResultAsync(readZipEntry(handle, archivePath, entries, compressedBudget, relPath, limit)).map((bytes) => {
                    if (bytes !== null && bytes.length <= limit) given.add(relPath);
                    return bytes;
                });
            },
        };
        const decodeRest = async (): Promise<Result<void, VerifyFileError>> => {
            const rest = [...entries.values()].filter((entry) => !given.has(entry.name));
            if (rest.reduce((sum, entry) => sum + entry.uncompressedSize, 0) > MAX_ZIP_REST_BYTES) {
                return overLimit(`the entries that the verification does not read exceed ${String(MAX_ZIP_REST_BYTES)} bytes`);
            }
            for (const entry of rest) {
                const decoded = await decodeZipEntry(handle, archivePath, entry, compressedBudget, entry.uncompressedSize, false);
                if (decoded.isErr()) return err(decoded.error);
            }
            return ok(undefined);
        };
        transferred = true;
        return ok({ files, size: fileSize, decodeRest, close: () => closeQuietly(handle) });
    } catch (cause) {
        return err({ type: "not_readable", path: archivePath, cause });
    } finally {
        if (!transferred) await closeQuietly(handle);
    }
}

async function readZipEntry(
    handle: FileHandle,
    archivePath: string,
    entries: ReadonlyMap<string, ZipEntry>,
    compressedBudget: { left: number; max: number },
    relPath: string,
    limit: number,
): Promise<Result<Uint8Array | null, VerifyFileError>> {
    const entry = entries.get(relPath.toLowerCase());
    if (entry === undefined) return ok(null);
    // On macOS and Windows, the extracted folder gives this file for the path.
    if (entry.name !== relPath) {
        return err({ type: "archive_corrupt", path: archivePath, detail: `entry "${entry.name}" has the name of "${relPath}" in another case` });
    }

    // Short-circuit declared oversize entries without reading or inflating from disk.
    if (entry.uncompressedSize > limit) return ok(new Uint8Array(limit + 1));

    return decodeZipEntry(handle, archivePath, entry, compressedBudget, limit, true);
}

/** The content of an entry with its size and CRC compared, or an empty buffer without `keep`. */
async function decodeZipEntry(
    handle: FileHandle,
    archivePath: string,
    entry: ZipEntry,
    compressedBudget: { left: number; max: number },
    limit: number,
    keep: boolean,
): Promise<Result<Uint8Array, VerifyFileError>> {
    if (entry.compressedSize > compressedBudget.left) {
        return err({
            type: "archive_limit",
            path: archivePath,
            detail: `total compressed bytes read exceeds ${String(compressedBudget.max)}`,
        });
    }
    compressedBudget.left -= entry.compressedSize;

    const corrupt = (detail: string): Result<never, VerifyFileError> => err({ type: "archive_corrupt", path: archivePath, detail });
    const maxComp = maxCompressedFor(entry.uncompressedSize);
    if (entry.compressedSize > maxComp) {
        return corrupt(
            `entry "${entry.name}" compressed size ${String(entry.compressedSize)} exceeds bound ${String(maxComp)} for declared size ${String(entry.uncompressedSize)}`,
        );
    }
    if (entry.method !== ZIP_METHOD_STORED) return inflateBoundedEntry(handle, archivePath, entry, limit, keep);

    const chunks: Buffer[] = [];
    let crc = 0;
    try {
        for (let done = 0; done < entry.compressedSize;) {
            const chunk = await readExactFromHandle(handle, entry.dataStart + done, Math.min(MIB, entry.compressedSize - done));
            if (chunk === null) return corrupt(`truncated stored data for "${entry.name}"`);
            crc = crc32(chunk, crc);
            done += chunk.length;
            if (keep) chunks.push(chunk);
        }
    } catch (cause) {
        return err({ type: "not_readable", path: archivePath, cause });
    }
    if (crc >>> 0 !== entry.crc32) return corrupt(`CRC-32 mismatch for "${entry.name}"`);
    return ok(chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks));
}

/**
 * Stream-inflate a deflate ZIP entry, aborting as soon as output exceeds `limit` bytes.
 * Because `createInflateRaw` emits chunks up to `INFLATE_CHUNK_BYTES` (16 KiB), transient output
 * inside zlib can overshoot `limit` by at most one chunk before `destroy()` runs and buffered chunks
 * are cleared; the returned sentinel buffer is always exact `limit + 1` bytes.
 */
async function inflateBoundedEntry(
    handle: FileHandle,
    archivePath: string,
    entry: ZipEntry,
    limit: number,
    keep: boolean,
): Promise<Result<Uint8Array, VerifyFileError>> {
    const relPath = entry.name;
    const inflater = createInflateRaw({ chunkSize: INFLATE_CHUNK_BYTES });
    const chunks: Buffer[] = [];
    const state: { inflatedBytes: number; crc: number; exceeded: boolean; error: unknown } = { inflatedBytes: 0, crc: 0, exceeded: false, error: null };
    const stopped = (): boolean => state.exceeded || state.error !== null || inflater.destroyed;

    const finished = new Promise<void>((resolve) => {
        inflater.on("data", (chunk: Buffer) => {
            if (state.exceeded || state.error !== null) return;
            state.inflatedBytes += chunk.length;
            if (state.inflatedBytes > limit) {
                state.exceeded = true;
                chunks.length = 0;
                inflater.destroy();
                return;
            }
            state.crc = crc32(chunk, state.crc);
            if (keep) chunks.push(chunk);
        });
        inflater.on("error", (e: unknown) => {
            if (!state.exceeded && state.error === null) {
                state.error = e;
                chunks.length = 0;
            }
            resolve();
        });
        inflater.on("end", () => resolve());
        inflater.on("close", () => resolve());
    });

    const waitDrain = (): Promise<void> =>
        new Promise((resolve) => {
            if (stopped()) {
                resolve();
                return;
            }
            const done = (): void => {
                inflater.off("drain", done);
                inflater.off("close", done);
                inflater.off("error", done);
                resolve();
            };
            inflater.once("drain", done);
            inflater.once("close", done);
            inflater.once("error", done);
        });

    let remaining = entry.compressedSize;
    let offset = entry.dataStart;
    try {
        while (remaining > 0 && !stopped()) {
            const want = Math.min(INFLATE_CHUNK_BYTES, remaining);
            const buf = await readExactFromHandle(handle, offset, want);
            if (stopped()) break;
            if (buf === null) {
                chunks.length = 0;
                inflater.destroy();
                await finished;
                return err({ type: "archive_corrupt", path: archivePath, detail: `truncated compressed data for "${relPath}"` });
            }
            offset += want;
            remaining -= want;
            if (!inflater.write(buf)) await waitDrain();
        }
    } catch (cause) {
        chunks.length = 0;
        inflater.destroy();
        await finished;
        return err({ type: "not_readable", path: archivePath, cause });
    }
    if (!stopped()) inflater.end();
    await finished;

    // Without `keep`, the limit is the declared size, thus more output is damage and not a file above a limit.
    if (state.exceeded && keep) return ok(new Uint8Array(limit + 1));
    if (state.exceeded) return err({ type: "archive_corrupt", path: archivePath, detail: `more data than the declared size of "${relPath}"` });
    if (state.error !== null) {
        return err({ type: "archive_corrupt", path: archivePath, detail: `corrupt deflate stream for "${relPath}": ${describeCause(state.error)}` });
    }
    if (inflater.bytesWritten !== entry.compressedSize) {
        return err({ type: "archive_corrupt", path: archivePath, detail: `bytes after the deflate stream of "${relPath}"` });
    }
    if (state.inflatedBytes !== entry.uncompressedSize) {
        return err({
            type: "archive_corrupt",
            path: archivePath,
            detail: `uncompressed size mismatch for "${relPath}" (expected ${String(entry.uncompressedSize)}, got ${String(state.inflatedBytes)})`,
        });
    }
    if (state.crc >>> 0 !== entry.crc32) {
        return err({ type: "archive_corrupt", path: archivePath, detail: `CRC-32 mismatch for "${relPath}"` });
    }
    return ok(chunks.length === 1 ? (chunks[0] ?? Buffer.alloc(0)) : Buffer.concat(chunks));
}

// --- Trust file and receipt loaders ---

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

function decodeStrictUtf8(bytes: Uint8Array): string | null {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return null;
    }
}

/** Load and validate a trust file from disk (bounded to 64 KiB, parsed via `parseTrustFile`). */
export async function loadTrustFile(path: string): Promise<Result<TrustFile, VerifyFileError>> {
    const raw = await readRegularFileBounded(path, MAX_SMALL_FILE);
    if (raw.isErr()) {
        const detail =
            raw.error.kind === "absent"
                ? "file not found"
                : raw.error.kind === "not_file"
                  ? "not a regular file"
                  : raw.error.kind === "too_large"
                    ? `exceeds maximum size of ${String(MAX_SMALL_FILE)} bytes`
                    : describeCause(raw.error.cause);
        return err({ type: "trust_unreadable", path, detail });
    }
    const text = decodeStrictUtf8(raw.value);
    if (text === null) return err({ type: "trust_unreadable", path, detail: "file is not valid UTF-8" });
    return parseTrustText(text, path);
}

/** Extract the raw underlying cause/detail from a nested error without repeating the outer path prefix. */
function innerErrorDetail(error: VerifyFileError): string {
    switch (error.type) {
        case "not_found":
            return "file not found";
        case "not_readable":
            return describeCause(error.cause);
        case "not_a_file_or_dir":
            return "not a regular file or directory";
        case "trust_unreadable":
        case "receipt_unreadable":
        case "archive_corrupt":
        case "archive_limit":
            return error.detail;
        case "unsafe_path":
            return `unsafe path (${error.path}): ${error.detail}`;
        case "receipt_limit":
            return `too many receipts (${String(error.count)})`;
        case "crypto":
            return error.error.type;
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled VerifyFileError: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Read one `--receipt <path>` into raw bytes (bounded to `64 KiB + 1` so `verifyBundle` reports
 * `LIMIT` on an oversized receipt). Accepts a plain checkpoint note file, a bundle directory
 * (reads `checkpoint.txt`), or a bundle ZIP (reads `checkpoint.txt`).
 */
async function readReceiptBytes(path: string, archiveBudget: { left: number }): Promise<Result<Uint8Array, VerifyFileError>> {
    let info;
    try {
        info = await stat(path);
    } catch (cause) {
        return err({ type: "receipt_unreadable", path, detail: isAbsence(cause) ? "file not found" : describeCause(cause) });
    }

    if (info.isDirectory()) {
        const dir = openDirectoryBundle(path);
        const bytes = await dir.read("checkpoint.txt", MAX_SMALL_FILE);
        if (bytes.isErr()) return err({ type: "receipt_unreadable", path, detail: innerErrorDetail(bytes.error) });
        if (bytes.value === null) return err({ type: "receipt_unreadable", path, detail: "bundle directory has no checkpoint.txt" });
        return ok(bytes.value);
    }

    if (!info.isFile()) return err({ type: "receipt_unreadable", path, detail: "not a regular file or directory" });

    const zipCheck = await hasZipMagic(path);
    if (zipCheck.isErr()) return err({ type: "receipt_unreadable", path, detail: innerErrorDetail(zipCheck.error) });
    if (zipCheck.value) {
        const opened = await openZipBundle(path);
        if (opened.isErr()) return err({ type: "receipt_unreadable", path, detail: innerErrorDetail(opened.error) });
        try {
            archiveBudget.left -= opened.value.size;
            if (archiveBudget.left < 0) {
                return err({ type: "receipt_unreadable", path, detail: `the receipt archives together exceed ${String(MAX_ZIP_ARCHIVE_BYTES)} bytes` });
            }
            const bytes = await opened.value.files.read("checkpoint.txt", MAX_SMALL_FILE);
            if (bytes.isErr()) return err({ type: "receipt_unreadable", path, detail: innerErrorDetail(bytes.error) });
            if (bytes.value === null) return err({ type: "receipt_unreadable", path, detail: "bundle archive has no checkpoint.txt" });
            return ok(bytes.value);
        } finally {
            await opened.value.close();
        }
    }

    const raw = await readRegularFileBounded(path, MAX_SMALL_FILE);
    if (raw.isErr()) {
        if (raw.error.kind === "too_large") return ok(new Uint8Array(MAX_SMALL_FILE + 1));
        const detail = raw.error.kind === "absent" ? "file not found" : raw.error.kind === "not_file" ? "not a regular file" : describeCause(raw.error.cause);
        return err({ type: "receipt_unreadable", path, detail });
    }
    return ok(raw.value);
}

// --- Legacy `.sig.json` bounded verification ---

/**
 * Construct a kernel-matching `BundleVerdict` for pre-`verifyLegacyCopy` failures (unreadable,
 * malformed, or oversized `.sig.json`, or unreadable/non-UTF-8/oversized legacy document).
 * Matches `prov-kernel/src/bundle.ts`'s `verifyLegacyCopy` shape so `formatBundleVerdict` renders it identically.
 */
function legacyProblemVerdict(code: "FILE_UNREADABLE" | "LIMIT"): BundleVerdict {
    const legacy = (): BundleVerdict["results"]["inclusion"] => ({
        state: "not checked",
        reasons: [{ code: "LEGACY_FORMAT", folder: "", count: 1, first: null }],
    });
    return {
        log: null,
        analysisId: null,
        lastRecord: null,
        documentThrough: null,
        amended: null,
        signers: [],
        gaps: [],
        operators: null,
        results: {
            inclusion: legacy(),
            authorship: legacy(),
            completeness: legacy(),
            freshness: legacy(),
            bytes: { state: "not checked", reasons: [{ code, folder: "", count: 1, first: null }] },
            receipts: legacy(),
        },
    };
}

async function verifyLegacyFile(provPath: string, sigPath: string): Promise<Result<VerifyExportOutcome, VerifyFileError>> {
    const rawSig = await readRegularFileBounded(sigPath, MAX_SMALL_FILE);
    if (rawSig.isErr()) {
        // A link that leads nowhere is an attestation that does not read, not an export without one.
        if (rawSig.error.kind === "absent" && (await lookAtPath(sigPath, lstat)) === "gone") return ok({ kind: "no-attestation" });
        if (rawSig.error.kind === "too_large") return ok({ kind: "legacy", verdict: legacyProblemVerdict("LIMIT") });
        return ok({ kind: "legacy", verdict: legacyProblemVerdict("FILE_UNREADABLE") });
    }
    const sigText = decodeStrictUtf8(rawSig.value);
    if (sigText === null) return ok({ kind: "legacy", verdict: legacyProblemVerdict("FILE_UNREADABLE") });

    const attestation: ProvAttestation | null = JSON.parseWith(sigText, attestationSchema);
    if (attestation === null) return ok({ kind: "legacy", verdict: legacyProblemVerdict("FILE_UNREADABLE") });

    const rawDoc = await readRegularFileBounded(provPath, MAX_LEGACY_DOCUMENT);
    if (rawDoc.isErr()) {
        if (rawDoc.error.kind === "too_large") return ok({ kind: "legacy", verdict: legacyProblemVerdict("LIMIT") });
        return ok({ kind: "legacy", verdict: legacyProblemVerdict("FILE_UNREADABLE") });
    }
    // `ignoreBOM: true` preserves any leading UTF-8 BOM so a BOM-prepended file fails with LEGACY_DIFFERS.
    const docText = decodeStrictUtf8(rawDoc.value);
    if (docText === null) return ok({ kind: "legacy", verdict: legacyProblemVerdict("FILE_UNREADABLE") });

    const checked = await verifyLegacyCopy(docText, attestation);
    return checked.match(
        (verdict): Result<VerifyExportOutcome, VerifyFileError> => ok({ kind: "legacy", verdict }),
        (error): Result<VerifyExportOutcome, VerifyFileError> => err({ type: "crypto", error }),
    );
}

// --- Public entry point ---

/**
 * Verify a proof bundle (directory or ZIP archive) with `verifyBundle`, or a released legacy
 * `<path>` + `<path>.sig.json` export with `verifyLegacyCopy`.
 *
 * Precedence for `<path>`:
 * 1. Directory -> bundle directory.
 * 2. Regular file with ZIP magic (`PK\x03\x04` / `PK\x05\x06` / `PK\x07\x08`) -> ZIP bundle.
 * 3. Other regular file with `<path>.sig.json` present -> legacy export.
 * 4. Other regular file with no `.sig.json` -> `{ kind: "no-attestation" }`.
 */
export function verifyExportFile(path: string, opts: VerifyExportOpts = {}): ResultAsync<VerifyExportOutcome, VerifyFileError> {
    return new ResultAsync(verifyExportFileImpl(path, opts));
}

async function verifyExportFileImpl(path: string, opts: VerifyExportOpts): Promise<Result<VerifyExportOutcome, VerifyFileError>> {
    let info;
    try {
        info = await stat(path);
    } catch (cause) {
        return isAbsence(cause) ? err({ type: "not_found", path }) : err({ type: "not_readable", path, cause });
    }

    if (!info.isDirectory() && !info.isFile()) return err({ type: "not_a_file_or_dir", path });

    // Validate explicit `--trust` and `--receipt` inputs upfront so a typo is never silently skipped.
    const receiptPaths = opts.receiptPaths ?? [];
    if (receiptPaths.length > MAX_RECEIPTS) return err({ type: "receipt_limit", count: receiptPaths.length, max: MAX_RECEIPTS });

    let explicitTrust: TrustFile | null = null;
    if (opts.trustPath !== undefined) {
        const loaded = await loadTrustFile(opts.trustPath);
        if (loaded.isErr()) return err(loaded.error);
        explicitTrust = loaded.value;
    }
    const receiptArchiveBudget = { left: MAX_ZIP_ARCHIVE_BYTES };
    const receipts: Uint8Array[] = [];
    for (const receiptPath of receiptPaths) {
        const loaded = await readReceiptBytes(receiptPath, receiptArchiveBudget);
        if (loaded.isErr()) return err(loaded.error);
        receipts.push(loaded.value);
    }

    const isDir = info.isDirectory();
    let isZip = false;
    if (!isDir) {
        const zipCheck = await hasZipMagic(path);
        if (zipCheck.isErr()) return err(zipCheck.error);
        isZip = zipCheck.value;
    }

    if (!isDir && !isZip) {
        const sigPath = `${path}.sig.json`;
        return verifyLegacyFile(path, sigPath);
    }

    let trustFile: TrustFile | null;
    let trust: TrustSource;
    if (explicitTrust !== null && opts.trustPath !== undefined) {
        trustFile = explicitTrust;
        trust = { kind: "file", path: opts.trustPath };
    } else {
        const releaseTrust = loadReleaseTrustFile();
        if (releaseTrust.isErr()) return err(releaseTrust.error);
        trustFile = releaseTrust.value;
        trust = { kind: "release" };
    }
    if (trustFile === null) return ok({ kind: "no-trust" });

    if (isDir) {
        const dirFiles = openDirectoryBundle(path);
        const verdict = await verifyBundle(dirFiles, { trustFile, receipts }).mapErr(normalizeBundleError);
        return verdict.map((v): VerifyExportOutcome => ({ kind: "bundle", verdict: v, trust }));
    }

    const opened = await openZipBundle(path);
    if (opened.isErr()) return err(opened.error);
    try {
        const verdict = await verifyBundle(opened.value.files, { trustFile, receipts }).mapErr(normalizeBundleError);
        if (verdict.isOk() && bundleSummaryOf(verdict.value) === "confirmed") {
            const rest = await opened.value.decodeRest();
            if (rest.isErr()) return err(rest.error);
        }
        return verdict.map((v): VerifyExportOutcome => ({ kind: "bundle", verdict: v, trust }));
    } finally {
        await opened.value.close();
    }
}

function normalizeBundleError(error: VerifyFileError | ProvSigningError): VerifyFileError {
    switch (error.type) {
        case "not_found":
        case "not_readable":
        case "not_a_file_or_dir":
        case "trust_unreadable":
        case "receipt_unreadable":
        case "receipt_limit":
        case "unsafe_path":
        case "archive_corrupt":
        case "archive_limit":
        case "crypto":
            return error;
        default:
            return { type: "crypto", error };
    }
}
