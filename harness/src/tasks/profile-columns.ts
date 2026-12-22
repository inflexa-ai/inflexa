/**
 * The values of the columns that an agent names as a place where something varies.
 *
 * The host reads them, thus no agent states a value. One read takes a bounded prefix of one file. The result is a value
 * that the pure resolution takes, thus the replay of a stored profile and the refresh of the facts resolve the same way.
 */

import type { AgentSession } from "../auth/types.js";
import type { DataProfileValues } from "../contracts/data-profile.js";
import { READOUT_CONCURRENCY } from "../input-scan/enrich.js";
import { readColumn, READOUT_PREFIX_BYTES } from "../input-scan/readout.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import { allWithConcurrency } from "../lib/async-utils.js";
import { scanMembers, valuesOf } from "../notes/note-targets.js";
import type { ReadBytesResult, WorkspaceFilesystem } from "../workspace/filesystem.js";

/** The most characters of one sampled value: a cell can hold a whole text. */
const MAX_SAMPLE_CHARS = 200;

export type NamedColumn = { readonly path: string; readonly column: string };

export type ColumnRead =
    | { readonly kind: "values"; readonly values: DataProfileValues & { readonly wholeFile: boolean } }
    /** The header of the table does not hold the column. */
    | { readonly kind: "no_column"; readonly columns: readonly string[] }
    /** The scan holds no file at the path. */
    | { readonly kind: "no_file" }
    /** The host cannot read the file as a table, for example an HDF5 file. */
    | { readonly kind: "unreadable" };

export type ColumnReads = ReadonlyMap<string, ColumnRead>;

export function columnKey({ path, column }: NamedColumn): string {
    return JSON.stringify([path, column]);
}

/** The columns that the places of variations name. */
export function namedColumns(
    varies: readonly { readonly seenIn: readonly (({ readonly kind: "column" } & NamedColumn) | { readonly kind: "name" })[] }[],
): NamedColumn[] {
    return varies.flatMap((variation) => variation.seenIn.flatMap((place) => (place.kind === "column" ? [{ path: place.path, column: place.column }] : [])));
}

/** Read each named column of a kept file of the scan. A failed read is `unreadable`, never a throw. */
export async function readColumns(
    source: { readonly fs: WorkspaceFilesystem; readonly session: AgentSession; readonly detected: DetectedSets },
    named: readonly NamedColumn[],
): Promise<ColumnReads> {
    const { fs, session, detected } = source;
    const members = scanMembers(detected);
    const reads = new Map<string, ColumnRead>();
    const readOne = async ({ path, column }: NamedColumn): Promise<ColumnRead> => {
        const file = members.get(path)?.file;
        if (file === undefined) return { kind: "no_file" };
        const read = await fs.readBytes({ session, path, length: READOUT_PREFIX_BYTES }).unwrapOr<ReadBytesResult>({ kind: "not_found" });
        if (read.kind !== "ok") return { kind: "unreadable" };
        const found = await readColumn({ prefix: read.bytes, wrapper: file.wrapper, format: file.format, more: file.size > read.bytes.length, column });
        if (found === undefined) return { kind: "unreadable" };
        if (found.cells === undefined) return { kind: "no_column", columns: found.columns };
        const { distinct, sample } = valuesOf(found.cells);
        return { kind: "values", values: { distinct, sample: sample.map((value) => value.slice(0, MAX_SAMPLE_CHARS)), wholeFile: found.wholeFile } };
    };
    const unique = [...new Map(named.map((column) => [columnKey(column), column] as const))];
    await allWithConcurrency(
        unique.map(([key, column]) => async () => {
            reads.set(key, await readOne(column));
        }),
        READOUT_CONCURRENCY,
    );
    return reads;
}
