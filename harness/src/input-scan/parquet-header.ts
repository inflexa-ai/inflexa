/** The columns and the row count of a Parquet file, from its footer. No page decodes, and no row leaves the decode worker. */

import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { ownBuffer, withDecodeSlot } from "../lib/host-workers.js";
import type { Logger } from "../lib/logger.js";
import type { ParquetColumns } from "../report-model/parquet-footer.js";
import { TABLE_READ_CAP_BYTES } from "../tools/script/file-tools.js";
import { diskVersionOf, openBelow } from "../workspace/confined-open.js";
import { rangeOf } from "../workspace/disk-files.js";
import type { FileRange } from "../workspace/host-files.js";
import type { ReadableFile, ReadAccess } from "../workspace/read-access.js";
import { CONTAINER_READOUT_DEADLINE_MS, READOUT_CANCELLED, readoutFailure, readoutTooLarge } from "./host-readout.js";

/** The first read of the end of a Parquet file. Most footers fit in it. */
const PARQUET_TAIL_BYTES = 64 * 1024;

/** The length of the footer and the magic bytes, after the footer of a Parquet file. */
const PARQUET_TRAILER_BYTES = 8;

/** The time of all the headers of one {@link readParquetHeaders}. A crafted footer can take each read to its deadline. */
const PARQUET_HEADERS_BUDGET_MS = 30_000;

/** The footer of a Parquet file, and the facts of the file that the open gave. */
type Footer<File> = { readonly bytes: Buffer; readonly file: File };

/** Read the footer of the file at a path. The error is the reason that a readout shows. */
export type ReadFooter<File> = (path: string) => Promise<Result<Footer<File>, string>>;

export type ParquetHeader<File> = ParquetColumns & { readonly file: File };

/** The footers of the files that a session reads through the port of the host. */
export function footerThrough(readAccess: ReadAccess, session: AgentSession): ReadFooter<ReadableFile> {
    return (path) =>
        readAccess
            .open(session, path, {}, async ({ file, bytes }) => (await parquetFooter(file.size, bytes)).map((footer) => ({ bytes: footer, file })))
            .match(
                (outcome) => (outcome.kind === "ok" ? outcome.value : err(unreadable(outcome.kind))),
                () => err(unreadable("failed")),
            );
}

/** The footers of the files below a folder of the disk. A file that changes between two reads does not read. */
export function footerBelow(root: string): ReadFooter<FileRange["file"]> {
    return (path) =>
        openBelow(root, path, "file", async ({ handle }) => {
            const stats = await handle.stat({ bigint: true });
            const file = { path, size: Number(stats.size), version: diskVersionOf(stats) };
            const bytes = async (start: number, length: number): Promise<Buffer> => {
                const range = await rangeOf(handle, { file, start, length: Math.min(length, file.size - start) });
                if (range.kind !== "ok") throw new Error(`the range of the footer gave ${range.kind}`);
                return Buffer.from(range.bytes);
            };
            return (await parquetFooter(file.size, bytes)).map((footer) => ({ bytes: footer, file }));
        }).match(
            (outcome) => (outcome.kind === "ok" ? outcome.value : err(unreadable(outcome.kind))),
            () => err(unreadable("failed")),
        );
}

function unreadable(why: string): string {
    return `container unreadable (${why})`;
}

/**
 * Read the header of one Parquet file. The footer loads inside the decode slot, thus the process holds the footers of at
 * most the decode slots. The error is the reason that a readout shows.
 */
export async function readParquetHeader<File>(readFooter: ReadFooter<File>, path: string, signal: AbortSignal): Promise<Result<ParquetHeader<File>, string>> {
    const held = await withDecodeSlot(signal, async (run): Promise<Result<ParquetHeader<File>, string>> => {
        const footer = await readFooter(path);
        if (footer.isErr()) return err(footer.error);
        const read = await run({ kind: "parquet-columns", bytes: ownBuffer(footer.value.bytes) }, { deadlineMs: CONTAINER_READOUT_DEADLINE_MS });
        if (read.isErr()) return err(readoutFailure(read.error));
        if (read.value.kind !== "columns") return err("the parquet read did not succeed");
        const { columns, columnCount, rowCount } = read.value;
        return ok({ columns, columnCount, rowCount, file: footer.value.file });
    });
    return held.isOk() ? held.value : err(READOUT_CANCELLED);
}

/**
 * Read the headers of Parquet files, by path. One header reads at a time, thus a caller holds at most one decode slot of
 * the process. A header that does not read, and each header after the limit of time or after `signal`, is absent, and the
 * log says why.
 */
export async function readParquetHeaders<File>(
    readFooter: ReadFooter<File>,
    paths: readonly string[],
    { logger, signal }: { readonly logger: Logger; readonly signal?: AbortSignal },
): Promise<ReadonlyMap<string, ParquetHeader<File>>> {
    if (paths.length === 0) return new Map();
    const limit = AbortSignal.timeout(PARQUET_HEADERS_BUDGET_MS);
    const ended = signal === undefined ? limit : AbortSignal.any([signal, limit]);
    const headers = new Map<string, ParquetHeader<File>>();
    for (const [index, path] of paths.entries()) {
        const header = await readParquetHeader(readFooter, path, ended);
        if (header.isOk()) {
            headers.set(path, header.value);
        } else if (header.error !== READOUT_CANCELLED) {
            logger.warn("the header of a Parquet file did not read", { path, reason: header.error });
        } else {
            logger.warn("the read of the Parquet headers ended before the last file", { unread: paths.length - index, files: paths.length });
            break;
        }
    }
    return headers;
}

/** The end of a Parquet file from the start of its footer. A trailer that declares a wrong length gives what the decode refuses. */
async function parquetFooter(size: number, bytes: (start: number, length: number) => Promise<Buffer>): Promise<Result<Buffer, string>> {
    const tail = await bytes(Math.max(0, size - PARQUET_TAIL_BYTES), PARQUET_TAIL_BYTES);
    if (tail.length < PARQUET_TRAILER_BYTES || tail.toString("latin1", tail.length - 4) !== "PAR1") return ok(tail);
    const length = tail.readUInt32LE(tail.length - PARQUET_TRAILER_BYTES) + PARQUET_TRAILER_BYTES;
    if (length <= tail.length || length > size) return ok(tail);
    if (length > TABLE_READ_CAP_BYTES) return err(readoutTooLarge("footer", TABLE_READ_CAP_BYTES));
    return ok(Buffer.concat([await bytes(size - length, length - tail.length), tail]));
}
