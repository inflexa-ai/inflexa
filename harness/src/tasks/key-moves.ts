/**
 * What the keys of a listing say about the records of an index root (file-key spec): which known file is at another path,
 * and which file got a new key with its move. `followFileKeys` then changes the records.
 */

import { err, ok, type Result } from "neverthrow";

import type { DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import type { FileMoves } from "../state/file-moves.js";
import { findOutputsByKey, ITEM_PAGE_ROWS, readListedPage, type StoredListedItem } from "../state/items.js";
import type { FileKeys } from "../workspace/host-files.js";

/** The value of each key that names one value. Two values of one key say nothing about it. */
function oneEach(entries: Iterable<readonly [key: string | null, value: string]>): Map<string, string> {
    const values = new Map<string, string>();
    const twice = new Set<string>();
    for (const [key, value] of entries) {
        if (key === null) continue;
        if (values.has(key) && values.get(key) !== value) twice.add(key);
        values.set(key, value);
    }
    for (const key of twice) values.delete(key);
    return values;
}

/**
 * Compare the keys of a listing with the keys that the items hold. `listed` has the items of the listing by path below the
 * root. `isWhole`: a file that the listing does not name is gone ({@link provesGone}). Else a file with the previous key
 * can still be there, thus no two keys join.
 */
export async function findFileMoves(
    pool: Querier,
    indexRootId: string,
    listed: ReadonlyMap<string, FileKeys>,
    places: FileMoves["places"],
    isWhole: boolean,
): Promise<Result<FileMoves, DbError>> {
    const pathOf = oneEach([...listed].map(([path, { fileKey }]) => [fileKey, path]));
    const oldPathOf = new Map<string, string>();
    const settled = new Set<string>();
    const oldPaths = new Set<string>();
    const compare = (fileKey: string, path: string): void => {
        const now = pathOf.get(fileKey);
        if (now === undefined || settled.has(fileKey)) return;
        const known = oldPathOf.get(fileKey);
        if (now === path) {
            settled.add(fileKey);
            oldPathOf.delete(fileKey);
            if (known !== undefined) oldPaths.delete(known);
        } else if (known === undefined && !oldPaths.has(path)) {
            oldPathOf.set(fileKey, path);
            oldPaths.add(path);
        }
    };

    let after: string | null = null;
    while (pathOf.size > 0) {
        const page: Result<StoredListedItem[], DbError> = await readListedPage(pool, { kind: "index_root", indexRootId }, after);
        if (page.isErr()) return err(page.error);
        for (const { path, fileKey } of page.value) if (fileKey !== null) compare(fileKey, path);
        const last = page.value.at(-1);
        if (last === undefined || page.value.length < ITEM_PAGE_ROWS) break;
        after = last.path;
    }

    // An output can move before the first look that lists it.
    const foldersOf = new Map<string, string[]>();
    for (const { analysisId, folder } of places) {
        const folders = foldersOf.get(analysisId);
        if (folders === undefined) foldersOf.set(analysisId, [folder]);
        else folders.push(folder);
    }
    const unknown = places.length === 0 ? [] : [...pathOf.keys()].filter((key) => !settled.has(key) && !oldPathOf.has(key));
    const outputs = await findOutputsByKey(pool, unknown);
    if (outputs.isErr()) return err(outputs.error);
    for (const { analysisId, path, fileKey } of outputs.value) {
        for (const folder of foldersOf.get(analysisId) ?? []) compare(fileKey, folder === "" ? path : `${folder}/${path}`);
    }

    const moved = [...oldPathOf].flatMap(([fileKey, from]) => {
        const to = pathOf.get(fileKey);
        return to === undefined ? [] : [{ fileKey, from, to }];
    });
    const movedKeys = new Set(moved.map(({ fileKey }) => fileKey));
    const current = new Set([...listed.values()].map(({ fileKey }) => fileKey));
    const ownerOf = isWhole
        ? oneEach([...listed].flatMap(([path, { previousKeys }]) => previousKeys.map((key) => [key, path] as const)))
        : new Map<string, string>();
    const rekeyed = [...listed].flatMap(([to, { fileKey, previousKeys }]) => {
        // A file that also moved has its new path first, and the next look joins its keys.
        if (fileKey === null || !pathOf.has(fileKey) || movedKeys.has(fileKey)) return [];
        const joined = [...new Set(previousKeys)].filter((key) => ownerOf.get(key) === to && !current.has(key));
        return joined.length === 0 ? [] : [{ previousKeys: joined, fileKey, to }];
    });
    return ok({ indexRootId, moved, rekeyed, places });
}
