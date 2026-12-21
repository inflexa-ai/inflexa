/**
 * The entries of a compressed file, for the read tools of a script: a zip, a tar, a gzip-compressed tar, or one
 * gzip-compressed file.
 *
 * Each read runs on the host and holds the bytes in memory, thus each one has a cap. A zip names the size of each
 * entry in its index, thus a list reads no entry and a read decompresses one entry. A tar has no index, thus a list
 * and a read of a `.tar.gz` decompress the whole stream, up to {@link ARCHIVE_SCAN_CAP_BYTES}.
 *
 * The streamed extractors write a whole archive to disk, and their memory does not grow with the archive.
 */

import { mkdir, open, type FileHandle } from "node:fs/promises";
import { createHash } from "node:crypto";
import { basename, dirname, join } from "node:path";
import { gunzipSync } from "node:zlib";

import { Unzip, UnzipInflate, unzipSync } from "fflate";
import { err, ok, type Result } from "neverthrow";

import { errnoOf } from "../../lib/fs-result.js";

export type ArchiveKind = "zip" | "tar" | "tar-gzip" | "gzip";

/** The cap of the decompressed stream of a gzip-compressed tar or file that a list or a read decompresses. */
export const ARCHIVE_SCAN_CAP_BYTES = 64 * 1024 * 1024;

/**
 * The smallest record of one entry in a zip index. An index that declares more entries than its bytes hold lies: a
 * zip64 index declares up to 2^32 entries, and the index reader runs once for each declared entry, also over bytes
 * that hold no entry.
 */
const ZIP_INDEX_RECORD_BYTES = 46;

/** The most entries that a list gives. Each entry of a list goes to the main thread and into the result of a tool. */
export const MAX_ZIP_ENTRIES = 100_000;

export type ArchiveEntry = { readonly name: string; readonly bytes: number };

/** Why an entry did not read. `too_large` carries the size of the entry, when the archive names it. */
export type EntryRefusal =
    | { readonly kind: "not_found" }
    | { readonly kind: "too_large"; readonly bytes: number | undefined }
    | { readonly kind: "unparsable"; readonly detail: string };

/** The kind of a compressed file by its name, or `undefined` for a file that is not one. */
export function archiveKindOf(path: string): ArchiveKind | undefined {
    const lower = path.toLowerCase();
    if (lower.endsWith(".zip")) return "zip";
    if (lower.endsWith(".tar")) return "tar";
    if (lower.endsWith(".tar.gz") || lower.endsWith(".tgz")) return "tar-gzip";
    if (lower.endsWith(".gz")) return "gzip";
    return undefined;
}

/** The one entry of a gzip-compressed file: its name with no `.gz`. */
export function gzipEntryName(path: string): string {
    return basename(path).slice(0, -".gz".length);
}

/** The decompressed bytes of a gzip stream, or `too_large` past `cap`. */
function gunzip(content: Buffer, cap: number): Result<Buffer, EntryRefusal> {
    try {
        return ok(gunzipSync(content, { maxOutputLength: cap }));
    } catch (cause) {
        if (cause instanceof RangeError) return err({ kind: "too_large", bytes: undefined });
        return err({ kind: "unparsable", detail: "the gzip stream is damaged" });
    }
}

const TAR_BLOCK = 512;

/** One text field of a tar header: the bytes up to the first NUL. */
function tarText(block: Buffer, start: number, length: number): string {
    const field = block.subarray(start, start + length);
    const end = field.indexOf(0);
    return field.subarray(0, end === -1 ? field.length : end).toString("utf8");
}

/** The `path` record of a pax extended header, which names an entry longer than the header field holds. */
function paxPath(data: Buffer): string | undefined {
    for (const line of data.toString("utf8").split("\n")) {
        const record = line.slice(line.indexOf(" ") + 1);
        if (record.startsWith("path=")) return record.slice("path=".length);
    }
    return undefined;
}

/**
 * Each regular file of a tar, with its data. A GNU long name and a pax `path` record rename the entry that follows
 * them. A directory, a link, and each other special entry is no file, thus it is skipped.
 */
function tarFiles(tar: Buffer): Result<Array<{ name: string; data: Buffer }>, EntryRefusal> {
    const files: Array<{ name: string; data: Buffer }> = [];
    let offset = 0;
    let longName: string | undefined;
    while (offset + TAR_BLOCK <= tar.length) {
        const header = tar.subarray(offset, offset + TAR_BLOCK);
        if (header.every((byte) => byte === 0)) break;
        const size = Number.parseInt(tarText(header, 124, 12).trim() || "0", 8);
        if (!Number.isSafeInteger(size) || size < 0) return err({ kind: "unparsable", detail: "a tar header has no valid size" });
        const dataStart = offset + TAR_BLOCK;
        if (dataStart + size > tar.length) return err({ kind: "unparsable", detail: "the tar ends inside an entry" });
        const data = tar.subarray(dataStart, dataStart + size);
        const type = String.fromCharCode(header[156] ?? 0);
        const prefix = tarText(header, 257, 6) === "ustar" ? tarText(header, 345, 155) : "";
        const name = longName ?? (prefix === "" ? tarText(header, 0, 100) : `${prefix}/${tarText(header, 0, 100)}`);
        if (type === "L") longName = tarText(data, 0, data.length);
        else if (type === "x") longName = paxPath(data) ?? longName;
        else {
            longName = undefined;
            if (type === "0" || type === "\0") files.push({ name, data });
        }
        offset = dataStart + Math.ceil(size / TAR_BLOCK) * TAR_BLOCK;
    }
    return ok(files);
}

/** The tar inside a tar archive: the bytes themselves, or the decompressed stream of a `.tar.gz`. */
function tarOf(kind: "tar" | "tar-gzip", content: Buffer): Result<Buffer, EntryRefusal> {
    return kind === "tar" ? ok(content) : gunzip(content, ARCHIVE_SCAN_CAP_BYTES);
}

/** The throw that stops the index reader past {@link MAX_ZIP_ENTRIES}, or at an entry that the bytes of the zip cannot hold. */
class TooManyEntries extends Error {}

/** One file of a zip index, with the bytes of its compressed data. */
type ZipEntry = ArchiveEntry & { readonly compressed: number };

/** The files of a zip, as its index names them. A directory entry is no file. */
function zipIndex(content: Buffer): Result<ZipEntry[], EntryRefusal> {
    const entries: ZipEntry[] = [];
    let seen = 0;
    try {
        unzipSync(content, {
            filter: (file) => {
                seen += 1;
                if (seen > MAX_ZIP_ENTRIES || seen * ZIP_INDEX_RECORD_BYTES > content.length) throw new TooManyEntries();
                if (!file.name.endsWith("/")) entries.push({ name: file.name, bytes: file.originalSize, compressed: file.size });
                return false;
            },
        });
    } catch (cause) {
        if (cause instanceof TooManyEntries)
            return err({ kind: "unparsable", detail: `the zip index names more than ${String(MAX_ZIP_ENTRIES)} entries, or more entries than the zip holds` });
        return err({ kind: "unparsable", detail: "the zip is damaged" });
    }
    return ok(entries);
}

/**
 * The most compressed bytes that an entry of `size` bytes can hold. An encoder can pass the bound of zlib a little on
 * incompressible data, thus the bound is loose: it stops a lie of orders of magnitude, and an inflate past it.
 */
function compressedBound(size: number): number {
    return size * 2 + 1024;
}

/** Each file of a compressed file, with its decompressed size. */
export function listArchive(kind: ArchiveKind, path: string, content: Buffer): Result<ArchiveEntry[], EntryRefusal> {
    switch (kind) {
        case "zip":
            return zipIndex(content).map((entries) => entries.map(({ name, bytes }) => ({ name, bytes })));
        case "gzip": {
            // The last 4 bytes of a gzip stream hold the decompressed size, modulo 2^32.
            const bytes = content.length >= 4 ? content.readUInt32LE(content.length - 4) : 0;
            return ok([{ name: gzipEntryName(path), bytes }]);
        }
        case "tar":
        case "tar-gzip":
            return tarOf(kind, content)
                .andThen(tarFiles)
                .map((files) => files.map((file) => ({ name: file.name, bytes: file.data.length })));
        default: {
            const unhandled: never = kind;
            throw new Error(`unhandled archive kind: ${String(unhandled)}`);
        }
    }
}

/** The decompressed bytes of one entry, up to `cap`. */
export function readArchiveEntry(kind: ArchiveKind, path: string, content: Buffer, entry: string, cap: number): Result<Buffer, EntryRefusal> {
    switch (kind) {
        case "zip": {
            const index = zipIndex(content);
            if (index.isErr()) return err(index.error);
            const found = index.value.find((file) => file.name === entry);
            if (found === undefined) return err({ kind: "not_found" });
            if (found.bytes > cap) return err({ kind: "too_large", bytes: found.bytes });
            if (found.compressed > compressedBound(found.bytes))
                return err({ kind: "unparsable", detail: `the entry ${entry} declares a size smaller than its data` });
            // An index can name an entry twice, and each copy declares its own size. Thus only the first copy, the one
            // that the cap checked, decompresses.
            let taken = false;
            const first = (file: { readonly name: string; readonly originalSize: number }): boolean => {
                if (taken || file.name !== entry) return false;
                taken = true;
                return file.originalSize <= cap;
            };
            try {
                const data = unzipSync(content, { filter: first })[entry];
                if (data === undefined) return err({ kind: "not_found" });
                // The index can lie about the size, thus the cap holds on the bytes too.
                if (data.length > cap) return err({ kind: "too_large", bytes: data.length });
                return ok(Buffer.from(data.buffer, data.byteOffset, data.length));
            } catch {
                return err({ kind: "unparsable", detail: `the entry ${entry} did not decompress` });
            }
        }
        case "gzip":
            if (entry !== gzipEntryName(path)) return err({ kind: "not_found" });
            return gunzip(content, cap);
        case "tar":
        case "tar-gzip": {
            const files = tarOf(kind, content).andThen(tarFiles);
            if (files.isErr()) return err(files.error);
            const found = files.value.find((file) => file.name === entry);
            if (found === undefined) return err({ kind: "not_found" });
            if (found.data.length > cap) return err({ kind: "too_large", bytes: found.data.length });
            return ok(found.data);
        }
        default: {
            const unhandled: never = kind;
            throw new Error(`unhandled archive kind: ${String(unhandled)}`);
        }
    }
}

/**
 * Why a streamed extraction stopped. `unsafe_entry` names an entry whose path leaves the directory of the extraction,
 * and `over_limit` gives the limit that the archive passed.
 */
export type ExtractRefusal =
    | { readonly kind: "unsafe_entry"; readonly entry: string }
    | { readonly kind: "unparsable"; readonly detail: string }
    | { readonly kind: "over_limit"; readonly detail: string };

/** A file that a streamed extraction wrote. `path` is relative to the directory of the extraction, and `sha256` is 64 lowercase hex digits. */
export type ExtractedFile = { readonly path: string; readonly sizeBytes: number; readonly sha256: string };

/** Each file that a streamed extraction wrote, and the count of the entries that it left out. */
export type ExtractSummary = {
    readonly files: readonly ExtractedFile[];
    readonly skippedLinks: number;
    /** The entries that `place` left out. */
    readonly leftOut: number;
    /** The files whose path an earlier entry holds, also with a different case on a disk that ignores the case. */
    readonly clashes: number;
};

/** Where the entries of an extraction land, and what they can take. */
export type ExtractOpts = {
    /** The segments below the directory at which a file lands, or `null` to leave it out. It gets the checked segments of the entry. */
    readonly place: (segments: readonly string[]) => readonly string[] | null;
    readonly maxFiles: number;
    /** The reason that `fileBytes` of one file, after `bytes` of the files before it, break a limit. */
    readonly byteRefusal: (bytes: number, fileBytes: number) => string | undefined;
};

class ExtractStop extends Error {
    constructor(readonly refusal: ExtractRefusal) {
        super(describeExtractRefusal(refusal));
    }
}

export function describeExtractRefusal(refusal: ExtractRefusal): string {
    return refusal.kind === "unsafe_entry" ? `the entry ${refusal.entry} leaves the directory of the archive` : refusal.detail;
}

/**
 * The segments of one archive entry, or a refusal for an absolute entry or an entry with a `..` segment. A backslash
 * counts as a separator, because a zip made on Windows can use it.
 */
function entrySegments(entry: string): string[] {
    const driveLetter = entry.charAt(1) === ":" && entry.charAt(0).toLowerCase() !== entry.charAt(0).toUpperCase();
    if (entry.startsWith("/") || entry.startsWith("\\") || driveLetter) throw new ExtractStop({ kind: "unsafe_entry", entry });
    const segments = entry
        .replaceAll("\\", "/")
        .split("/")
        .filter((segment) => segment !== "" && segment !== ".");
    if (segments.some((segment) => segment === ".." || segment.includes("\0"))) throw new ExtractStop({ kind: "unsafe_entry", entry });
    return segments;
}

/** One file of an extraction: its handle, and the hash of the bytes that reached it. */
class ExtractSink {
    private size = 0;
    private readonly hash = createHash("sha256");

    constructor(
        private readonly target: ExtractTarget,
        private readonly path: string,
        private readonly handle: FileHandle,
    ) {}

    async write(chunk: Buffer): Promise<void> {
        this.size += chunk.length;
        const refusal = this.target.opts.byteRefusal(this.target.bytes, this.size);
        if (refusal !== undefined) throw new ExtractStop({ kind: "over_limit", detail: refusal });
        this.hash.update(chunk);
        await this.handle.appendFile(chunk);
    }

    /** Count the complete file. */
    finish(): void {
        this.target.bytes += this.size;
        this.target.files.push({ path: this.path, sizeBytes: this.size, sha256: this.hash.digest("hex") });
    }

    async close(): Promise<void> {
        await this.handle.close();
    }
}

/** The directory of an extraction, and what landed in it. */
class ExtractTarget {
    readonly files: ExtractedFile[] = [];
    bytes = 0;
    skippedLinks = 0;
    leftOut = 0;
    clashes = 0;
    private opened = 0;

    constructor(
        private readonly dest: string,
        readonly opts: ExtractOpts,
    ) {}

    /** Open the file of an entry, or give `undefined` for an entry that does not land. */
    async open(segments: readonly string[]): Promise<ExtractSink | undefined> {
        const placed = this.opts.place(segments);
        if (placed === null || placed.length === 0) {
            this.leftOut += 1;
            return undefined;
        }
        if (this.opened >= this.opts.maxFiles) throw new ExtractStop({ kind: "over_limit", detail: `the archive holds more than ${this.opts.maxFiles} files` });
        const host = join(this.dest, ...placed);
        try {
            await mkdir(dirname(host), { recursive: true });
            const handle = await open(host, "wx");
            this.opened += 1;
            return new ExtractSink(this, placed.join("/"), handle);
        } catch (cause) {
            // `ENOTDIR` and `EEXIST` also come from a folder of the entry that an earlier file holds.
            const code = errnoOf(cause);
            if (code !== "EEXIST" && code !== "ENOTDIR") throw cause;
            this.clashes += 1;
            return undefined;
        }
    }

    summary(): ExtractSummary {
        return { files: this.files, skippedLinks: this.skippedLinks, leftOut: this.leftOut, clashes: this.clashes };
    }
}

/** Reads exact byte counts from a stream of chunks, and holds at most one chunk beyond the bytes that it gives. */
class ChunkReader {
    private readonly iterator: AsyncIterator<Uint8Array>;
    private pending: Buffer = Buffer.alloc(0);
    private ended = false;

    constructor(source: AsyncIterable<Uint8Array>) {
        this.iterator = source[Symbol.asyncIterator]();
    }

    private async pull(): Promise<boolean> {
        if (this.ended) return false;
        const next = await this.iterator.next();
        if (next.done === true) {
            this.ended = true;
            return false;
        }
        const chunk = Buffer.from(next.value);
        this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
        return true;
    }

    /** Exactly `length` bytes, or `undefined` when the stream ends first. Use it only for a small `length`. */
    async take(length: number): Promise<Buffer | undefined> {
        while (this.pending.length < length) if (!(await this.pull())) return undefined;
        const taken = this.pending.subarray(0, length);
        this.pending = this.pending.subarray(length);
        return taken;
    }

    /** Give `length` bytes to `sink`, chunk by chunk. False when the stream ends first. */
    async pipe(length: number, sink: (chunk: Buffer) => Promise<void>): Promise<boolean> {
        let left = length;
        while (left > 0) {
            if (this.pending.length === 0 && !(await this.pull())) return false;
            const part = this.pending.subarray(0, Math.min(left, this.pending.length));
            this.pending = this.pending.subarray(part.length);
            left -= part.length;
            await sink(part);
        }
        return true;
    }
}

/** The size field of a tar header: octal text, or the base-256 form of GNU tar for an entry of 8 GiB or more. */
function tarSize(header: Buffer): number {
    const first = header[124] ?? 0;
    if ((first & 0x80) === 0) return Number.parseInt(tarText(header, 124, 12).trim() || "0", 8);
    let size = first & 0x7f;
    for (let index = 125; index < 136; index++) size = size * 256 + (header[index] ?? 0);
    return size;
}

/** The longest GNU long name or pax header that the extractor holds in memory. */
const TAR_META_CAP_BYTES = 1024 * 1024;

/**
 * Extract a tar stream into `dest`, a directory that exists. The memory holds one chunk of the stream at a time, and
 * a GNU long name or a pax header up to {@link TAR_META_CAP_BYTES}. Only a regular file and the directories above it
 * reach the disk: a link, an empty directory, and each other special entry do not. An entry whose path is absolute or
 * holds `..` stops the extraction.
 */
export async function extractTarStream(source: AsyncIterable<Uint8Array>, dest: string, opts: ExtractOpts): Promise<Result<ExtractSummary, ExtractRefusal>> {
    const reader = new ChunkReader(source);
    const target = new ExtractTarget(dest, opts);
    let longName: string | undefined;
    try {
        for (;;) {
            const header = await reader.take(TAR_BLOCK);
            if (header === undefined || header.every((byte) => byte === 0)) break;
            const size = tarSize(header);
            if (!Number.isSafeInteger(size) || size < 0) return err({ kind: "unparsable", detail: "a tar header has no valid size" });
            const padding = Math.ceil(size / TAR_BLOCK) * TAR_BLOCK - size;
            const type = String.fromCharCode(header[156] ?? 0);
            const prefix = tarText(header, 257, 6) === "ustar" ? tarText(header, 345, 155) : "";
            const name = longName ?? (prefix === "" ? tarText(header, 0, 100) : `${prefix}/${tarText(header, 0, 100)}`);

            if (type === "L" || type === "x") {
                if (size > TAR_META_CAP_BYTES) return err({ kind: "unparsable", detail: "a tar name header is too large" });
                const data = await reader.take(size + padding);
                if (data === undefined) return err({ kind: "unparsable", detail: "the tar ends inside an entry" });
                const meta = data.subarray(0, size);
                longName = type === "L" ? tarText(meta, 0, meta.length) : (paxPath(meta) ?? longName);
                continue;
            }
            longName = undefined;

            let sink: ExtractSink | undefined;
            if (type === "0" || type === "\0" || type === "7") sink = await target.open(entrySegments(name));
            else if (type === "1" || type === "2") target.skippedLinks += 1;
            try {
                const whole = await reader.pipe(size, async (chunk) => {
                    await sink?.write(chunk);
                });
                if (!whole) return err({ kind: "unparsable", detail: "the tar ends inside an entry" });
                sink?.finish();
            } finally {
                await sink?.close();
            }
            if ((await reader.take(padding)) === undefined) return err({ kind: "unparsable", detail: "the tar ends inside an entry" });
        }
    } catch (cause) {
        if (cause instanceof ExtractStop) return err(cause.refusal);
        throw cause;
    }
    return ok(target.summary());
}

/**
 * The size of each piece of the zip stream that the decoder reads at one time. The decoder gives its output with no
 * pause, thus a small piece bounds the bytes that wait for the disk.
 */
const ZIP_PIECE_BYTES = 16 * 1024;

/**
 * Extract a zip stream into `dest`, a directory that exists, with the streamed `Unzip` of `fflate`. A streamed zip
 * reads the local headers only, and a local header does not mark a link. Thus a link entry reaches the disk as a
 * regular file that holds the target text, and no link is ever made. An entry whose path is absolute or holds `..`
 * stops the extraction.
 */
export async function extractZipStream(source: AsyncIterable<Uint8Array>, dest: string, opts: ExtractOpts): Promise<Result<ExtractSummary, ExtractRefusal>> {
    const target = new ExtractTarget(dest, opts);
    let entries = 0;
    const work: Array<() => Promise<void>> = [];
    const sinks = new Set<ExtractSink>();
    let failure: ExtractRefusal | undefined;

    const unzip = new Unzip((file) => {
        if (failure !== undefined) return;
        entries += 1;
        let segments: string[];
        try {
            segments = entrySegments(file.name);
        } catch (cause) {
            if (cause instanceof ExtractStop) failure = cause.refusal;
            return;
        }
        if (file.name.endsWith("/") || file.name.endsWith("\\")) return;
        let sink: ExtractSink | undefined;
        work.push(async () => {
            sink = await target.open(segments);
            if (sink !== undefined) sinks.add(sink);
        });
        file.ondata = (error, data, final) => {
            if (error !== null) {
                failure ??= { kind: "unparsable", detail: `the entry ${file.name} did not decompress` };
                return;
            }
            const copy = Buffer.from(data);
            work.push(async () => {
                if (sink === undefined) return;
                if (copy.length > 0) await sink.write(copy);
                if (!final) return;
                sink.finish();
                sinks.delete(sink);
                await sink.close();
            });
        };
        try {
            file.start();
        } catch {
            failure ??= { kind: "unparsable", detail: `the entry ${file.name} uses a compression that the extractor cannot read` };
        }
    });
    unzip.register(UnzipInflate);

    const drain = async (): Promise<void> => {
        while (work.length > 0) await work.shift()?.();
    };
    const push = (piece: Uint8Array, final: boolean): void => {
        try {
            unzip.push(piece, final);
        } catch {
            failure ??= { kind: "unparsable", detail: "the zip is damaged" };
        }
    };

    try {
        for await (const chunk of source) {
            for (let offset = 0; offset < chunk.length && failure === undefined; offset += ZIP_PIECE_BYTES) {
                push(chunk.subarray(offset, offset + ZIP_PIECE_BYTES), false);
                await drain();
            }
            if (failure !== undefined) break;
        }
        if (failure === undefined) {
            push(new Uint8Array(0), true);
            await drain();
        }
    } catch (cause) {
        if (!(cause instanceof ExtractStop)) throw cause;
        failure = cause.refusal;
    } finally {
        for (const sink of sinks) await sink.close().catch(() => undefined);
    }
    if (failure !== undefined) return err(failure);
    if (entries === 0) return err({ kind: "unparsable", detail: "the zip holds no entry" });
    return ok(target.summary());
}
