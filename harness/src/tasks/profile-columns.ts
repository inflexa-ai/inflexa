/**
 * The values of the columns that an agent names as a place where something varies.
 *
 * The host reads them, thus no agent states a value. One read takes a bounded prefix of one file. The result is a value
 * that the pure resolution takes, thus the replay of a stored profile and the refresh of the facts resolve the same way.
 */

import type { AgentSession } from "../auth/types.js";
import type { DataProfileValues } from "../contracts/data-profile.js";
import { detectFormat, extensionChain } from "../input-scan/formats.js";
import { readColumn, READOUT_PREFIX_BYTES } from "../input-scan/readout.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import { presentAt } from "../lib/present.js";
import { scanMembers, valuesOf } from "../notes/note-targets.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { cutText } from "../lib/text.js";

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

/**
 * Read each named column of a kept file of the scan. A failed read is `unreadable`, never a throw. With `versionOf`, the
 * version of a file in the listing, a file that has another version by now is `unreadable` too.
 */
export async function readColumns(
    source: { readonly fs: WorkspaceFilesystem; readonly session: AgentSession; readonly detected: DetectedSets },
    named: readonly NamedColumn[],
    versionOf?: (path: string) => string | undefined,
): Promise<ColumnReads> {
    const { fs, session, detected } = source;
    const members = scanMembers(detected);
    const unique = new Map(named.map((column) => [columnKey(column), column]));
    const reads = new Map<string, ColumnRead>([...unique.keys()].map((key) => [key, { kind: "no_file" }]));
    const held = [...unique].flatMap(([key, { path, column }]) => {
        const file = members.get(path)?.file;
        return file === undefined ? [] : [{ key, column, file }];
    });
    const outcomes = await fs.readAccess.firstBytes(
        session,
        held.map(({ file }) => file.path),
        READOUT_PREFIX_BYTES,
        async (prefix, { size, version }, index): Promise<ColumnRead> => {
            const { column, file } = presentAt(held, index, "a named column");
            if (versionOf !== undefined && versionOf(file.path) !== version) return { kind: "unreadable" };
            // The scan does not read a file that the listing did not reach, thus only these bytes show its compression.
            const { wrapper } = detectFormat({ extensions: extensionChain(file.name), prefix });
            const found = await readColumn({ prefix, wrapper, format: file.format, more: size > prefix.length, column });
            if (found === undefined) return { kind: "unreadable" };
            if (found.cells === undefined) return { kind: "no_column", columns: found.columns };
            const { distinct, sample } = valuesOf(found.cells);
            return { kind: "values", values: { distinct, sample: sample.map((value) => cutText(value, MAX_SAMPLE_CHARS)), wholeFile: found.wholeFile } };
        },
    );
    for (const [index, { key }] of held.entries()) {
        const outcome = presentAt(outcomes, index, "the read of a named column");
        reads.set(key, outcome.kind === "ok" ? outcome.value : { kind: "unreadable" });
    }
    return reads;
}
