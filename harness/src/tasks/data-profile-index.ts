/**
 * The rows of a profile in the file index of the project, as a pure projection of the stored result: no model call, and
 * no scan.
 *
 * A group is one row, thus thousands of equal files give one hit. A file or a dataset has a row when an agent wrote a
 * note about it. A variation is a row too, because a person asks for "the visits" and not for a file. A member with no
 * note of its own has no row, and the group and the listing tools find it.
 */

import type { DataProfileItem, DataProfileResult, DataProfileVariation, DataProfileVariationPlace } from "../contracts/data-profile.js";
import type { FileNote } from "../contracts/file-notes.js";
import { presentFirst } from "../lib/present.js";
import { freeKey, slugify } from "../lib/slug.js";
import { fileIndexTier, noteText, type FileIndexProfileFacts } from "../workspace/file-index-writes.js";

/** The path of a file below the root of its owner, or `undefined` for a path outside the root. */
function entryOf(root: string, path: string): string | undefined {
    if (root === "") return path;
    return path.startsWith(`${root}/`) ? path.slice(root.length + 1) : undefined;
}

/**
 * A place that shows a variation. The cells of a column stay out of the row: its text goes to the embedding provider, and
 * a cell can hold data of a person. The values of a file name are in the paths of the rows already.
 */
function placeText(place: DataProfileVariationPlace): string {
    if (place.kind === "column") {
        const at = `column ${place.column} of ${place.path}`;
        return place.values === null ? at : `${at}: ${place.values.distinct} values${place.values.wholeFile ? "" : " in the first rows"}`;
    }
    const { distinct, sample } = place.values;
    return `file names ${place.template}: ${distinct} values (${sample.join(", ")}${distinct > sample.length ? ", …" : ""})`;
}

function placeDetails(place: DataProfileVariationPlace): Readonly<Record<string, unknown>> {
    if (place.kind === "name") return place;
    return { kind: place.kind, path: place.path, column: place.column, distinct: place.values?.distinct, wholeFile: place.values?.wholeFile };
}

function groupRow(item: DataProfileItem, name: string, note: FileNote | null): FileIndexProfileFacts {
    const { pattern, members, files, formats, slots } = item.facts;
    const described = note === null ? "No agent described these files yet." : noteText(note);
    return {
        type: "input-group",
        entry: item.id,
        description: `${name}: ${described} (${members} files, ${pattern})`,
        dataType: note?.kind,
        format: formats.length === 1 ? presentFirst(formats, "the one format").format : undefined,
        details: {
            name,
            pathPattern: pattern,
            count: members,
            fileCount: files,
            slots: slots.map(({ location, distinct, sample }) => ({ location, distinct, sample })),
        },
    };
}

function variationRow({ name, seenIn }: DataProfileVariation, used: Set<string>): FileIndexProfileFacts {
    return {
        type: "input-dimension",
        entry: `dimension/${freeKey(slugify(name, { maxLength: 60, fallback: "unnamed" }), used)}`,
        description: `${name} varies across these files. Seen in: ${seenIn.map(placeText).join("; ")}.`,
        details: { name, seenIn: seenIn.map(placeDetails) },
    };
}

/**
 * Each row of a completed profile, with no embedding. `root` is the root of the owner, which each path of the profile
 * starts with: `""` for an analysis, and `/project/{indexRootId}` for an index root. The entry of a file row is its path
 * below the root.
 */
export function buildProfileIndexRows({ result, root }: { readonly result: DataProfileResult; readonly root: string }): FileIndexProfileFacts[] {
    const items = result.items.flatMap((item): FileIndexProfileFacts[] => {
        const { target, note, facts } = item;
        switch (target.kind) {
            case "group":
                return [groupRow(item, target.name, note)];
            case "unclassified":
                return [];
            case "file":
            case "dataset": {
                const entry = entryOf(root, target.path);
                if (entry === undefined || note === null) return [];
                const format = target.kind === "file" ? facts.formats[0]?.format : undefined;
                return [
                    {
                        type: "input",
                        entry,
                        description: noteText(note),
                        dataType: note.kind,
                        format,
                        sizeBytes: facts.bytes,
                        tier: fileIndexTier(entry, true),
                    },
                ];
            }
            default: {
                const unhandled: never = target;
                throw new Error(`unhandled target: ${JSON.stringify(unhandled)}`);
            }
        }
    });
    const used = new Set<string>();
    return [...items, ...(result.overview?.varies ?? []).map((variation) => variationRow(variation, used))];
}
