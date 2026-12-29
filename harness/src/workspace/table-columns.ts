/** The format and the column names of a file that an item records: from its name, and from the header of a table. */

import type { AgentSession } from "../auth/types.js";
import { delimitedTable, isDelimitedFormat, textPrefix } from "../input-scan/delimited-table.js";
import { footerBelow, footerThrough, readParquetHeaders } from "../input-scan/parquet-header.js";
import { READOUT_PREFIX_BYTES } from "../input-scan/readout.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import type { Logger } from "../lib/logger.js";
import { cleanText } from "../state/file-rows.js";
import { openBelow, readRange } from "./confined-open.js";
import type { ReadAccess } from "./read-access.js";

/**
 * The most column names of one file. A wide matrix names a sample or a cell in each column, thus the bound keeps the
 * item small and its embedded text below the input limit of an embedding model. A search by words finds no name past it.
 */
export const MAX_TABLE_COLUMNS = 200;

/** Delimited headers of a step read at one time. */
const HEADER_READS = 16;

/** The format of a file by the last extension of its name, lowercase, or `null` for a name with no extension. */
export function fileFormatOf(path: string): string | null {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : null;
}

function isDelimitedFile(path: string): boolean {
    return isDelimitedFormat(fileFormatOf(path) ?? undefined);
}

export function isParquetFile(path: string): boolean {
    return fileFormatOf(path) === "parquet";
}

/** Whether the header of a file gives column names. */
export function isTableFile(path: string): boolean {
    return isDelimitedFile(path) || isParquetFile(path);
}

/**
 * The first names of a header, cleaned, or `null` when it has none. The bytes of the kept names have a bound here too,
 * because a byte that is no UTF-8 decodes to a character of 3 bytes.
 */
function keptNames(header: readonly string[]): string[] | null {
    const kept: string[] = [];
    let bytes = 0;
    for (const written of header) {
        const name = cleanText(written);
        if (name === "") continue;
        bytes += Buffer.byteLength(name);
        if (kept.length === MAX_TABLE_COLUMNS || bytes > READOUT_PREFIX_BYTES) break;
        kept.push(name);
    }
    return kept.length > 0 ? kept : null;
}

/**
 * The column names of a delimited table from the first bytes of its file, or `null` for a file of another format or with
 * no header line. `more` says that the file has bytes after `bytes`.
 */
export function delimitedColumnsOf(path: string, bytes: Uint8Array, more: boolean): string[] | null {
    const format = fileFormatOf(path);
    if (format === null || !isDelimitedFormat(format)) return null;
    const prefix = textPrefix(bytes, more);
    return prefix === undefined ? null : keptNames(delimitedTable(prefix, format)?.header ?? []);
}

/** The column names of each table whose header the harness read, by its path. */
export type TableColumns = ReadonlyMap<string, readonly string[]>;

/** The columns of each table among the files of a step, below its directory `root`. A header that does not read is absent, with a warning. */
export async function readStepColumns(root: string, paths: readonly string[], logger: Logger): Promise<TableColumns> {
    const delimited = await allWithConcurrency(
        paths.filter(isDelimitedFile).map(
            (path) => () =>
                openBelow(root, path, "file", async ({ handle, stats }) => {
                    const bytes = await readRange(handle, 0, Math.min(READOUT_PREFIX_BYTES, stats.size));
                    return delimitedColumnsOf(path, bytes, stats.size > bytes.length);
                }).match(
                    (outcome) => [path, outcome.kind === "ok" ? outcome.value : null] as const,
                    (error) => {
                        logger.warn("the header of a table was not read", { path, error: error.type });
                        return [path, null] as const;
                    },
                ),
        ),
        HEADER_READS,
    );
    const parquet = await readParquetHeaders(footerBelow(root), paths.filter(isParquetFile), { logger });
    const read = [...delimited, ...[...parquet].map(([path, { columns }]) => [path, keptNames(columns)] as const)];
    return new Map(read.flatMap(([path, names]) => (names === null ? [] : [[path, names] as const])));
}

/** The columns of a table at the version that the read gave. The path is below its root. */
export type ReadColumns = { readonly path: string; readonly version: string; readonly columns: readonly string[] };

/** The columns of each table among the paths that a session reads, by the given path. A file that does not read, or that is no table, is absent. */
export async function readColumnsOf(
    readAccess: ReadAccess,
    session: AgentSession,
    paths: readonly string[],
    logger: Logger,
): Promise<ReadonlyMap<string, ReadColumns>> {
    const files = [...new Set(paths)];
    const delimited = files.filter(isDelimitedFile);
    const read = await readAccess.firstBytes(session, delimited, READOUT_PREFIX_BYTES, (bytes, { target, size, version }) => ({
        path: target.relative,
        version,
        columns: delimitedColumnsOf(target.relative, bytes, size > bytes.length),
    }));
    const parquet = await readParquetHeaders(footerThrough(readAccess, session), files.filter(isParquetFile), { logger });
    const tables = [
        ...delimited.flatMap((path, index) => {
            const outcome = read[index];
            return outcome?.kind === "ok" ? [[path, outcome.value] as const] : [];
        }),
        ...[...parquet].map(([path, { columns, file }]) => [path, { path: file.target.relative, version: file.version, columns: keptNames(columns) }] as const),
    ];
    return new Map(tables.flatMap(([path, { columns, ...table }]) => (columns === null ? [] : [[path, { ...table, columns }] as const])));
}
