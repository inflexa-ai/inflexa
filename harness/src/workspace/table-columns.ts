/** The format and the column names of a file that an item records: from its name, and from the header of a delimited table. */

import { okAsync, type ResultAsync } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { delimitedTable, isDelimitedFormat, textPrefix } from "../input-scan/delimited-table.js";
import { READOUT_PREFIX_BYTES } from "../input-scan/readout.js";
import type { FsError } from "../lib/fs-result.js";
import { openBelow, type OpenedBelow } from "./confined-open.js";
import type { ReadAccess } from "./read-access.js";

/**
 * The most column names of one file. A wide matrix names a sample or a cell in each column, thus the bound keeps the
 * item small and its embedded text below the input limit of an embedding model. An exact match finds no name past it.
 */
export const MAX_TABLE_COLUMNS = 200;

/** The format of a file by the last extension of its name, lowercase, or `null` for a name with no extension. */
export function fileFormatOf(path: string): string | null {
    const name = path.slice(path.lastIndexOf("/") + 1);
    const dot = name.lastIndexOf(".");
    return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : null;
}

/** Whether the format of a file gives its column names in a header line. */
export function isTableFile(path: string): boolean {
    return isDelimitedFormat(fileFormatOf(path) ?? undefined);
}

/**
 * The column names of a table from the first bytes of its file, or `null` for a file that is no delimited table or that
 * has no header line. `more` says that the file has bytes after `bytes`.
 */
export function tableColumnsOf(path: string, bytes: Uint8Array, more: boolean): string[] | null {
    const format = fileFormatOf(path);
    if (format === null || !isDelimitedFormat(format)) return null;
    const prefix = textPrefix(bytes, more);
    const names = prefix === undefined ? [] : (delimitedTable(prefix, format)?.header ?? []).filter((name) => name !== "").slice(0, MAX_TABLE_COLUMNS);
    return names.length > 0 ? names : null;
}

async function columnsOfHandle(path: string, { handle, stats }: OpenedBelow): Promise<string[] | null> {
    const buffer = Buffer.alloc(Math.min(READOUT_PREFIX_BYTES, stats.size));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return tableColumnsOf(path, buffer.subarray(0, bytesRead), stats.size > bytesRead);
}

/** The column names of the table at `relative` below `root`, or `null` for a file that is no table or not below the root. */
export function readTableColumns(root: string, relative: string): ResultAsync<string[] | null, FsError> {
    if (!isTableFile(relative)) return okAsync(null);
    return openBelow(root, relative, "file", (opened) => columnsOfHandle(relative, opened)).map((outcome) => (outcome.kind === "ok" ? outcome.value : null));
}

/** The columns of a table at the version that the read gave. The path is below its root. */
export type ReadColumns = { readonly path: string; readonly version: string; readonly columns: readonly string[] };

/** The columns of each table among the paths, by the given path. A file that does not read, or that is no table, is absent. */
export async function readColumnsOf(readAccess: ReadAccess, session: AgentSession, paths: readonly string[]): Promise<ReadonlyMap<string, ReadColumns>> {
    const tables = [...new Set(paths)].filter(isTableFile);
    const read = await readAccess.firstBytes(session, tables, READOUT_PREFIX_BYTES, (bytes, { target, size, version }) => ({
        path: target.relative,
        version,
        columns: tableColumnsOf(target.relative, bytes, size > bytes.length),
    }));
    return new Map(
        tables.flatMap((path, index): [string, ReadColumns][] => {
            const outcome = read[index];
            if (outcome?.kind !== "ok" || outcome.value.columns === null) return [];
            return [[path, { ...outcome.value, columns: outcome.value.columns }]];
        }),
    );
}
