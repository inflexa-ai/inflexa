/**
 * What the stored items say about a listing that does not show the whole index root (project-items spec).
 *
 * A listing that stopped at its ceiling does not name each file, and a dataset whose metadata did not read shows its files
 * only. The items of the earlier listings still name them. Thus the scan covers these files too, and each note, group, and
 * variation of the profile finds its files.
 */

import { err, ok, type Result } from "neverthrow";

import { indexFilesOf } from "../input-scan/companions.js";
import { foldersAbove, isDcm, isMemberOf, slicesOf, type FolderDataset } from "../input-scan/datasets.js";
import { MAX_SCANNED_FILES, type ListedInput, type TreeListing, type UnlistedFile } from "../input-scan/scan.js";
import type { DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { ITEM_PAGE_ROWS, readListedPage, type DatasetKind, type ItemOwner, type StoredListedItem } from "../state/items.js";

/** A stored dataset. Its path starts with the root of the listing. */
type StoredDataset = { readonly path: string; readonly kind: DatasetKind; readonly members: number; readonly size: number; readonly version: string };

/** The items that a listing does not prove gone. A data file with its index is here only when the listing does not name the two. */
type StoredPart = {
    readonly files: readonly UnlistedFile[];
    readonly datasets: readonly StoredDataset[];
    /** The path of each stored file, and of each data file with its index. A member of a dataset has no item. */
    readonly own: ReadonlySet<string>;
};

/**
 * After a listing that stopped, each stored file that it does not name, and each stored dataset folder. After a whole
 * listing, only the dataset folders whose metadata did not read, and those below such a folder. `too_large`: they are more
 * than the scan can hold.
 */
async function readStoredPart(pool: Querier, owner: ItemOwner, root: string, listing: TreeListing): Promise<Result<StoredPart | "too_large", DbError>> {
    const { truncated } = listing;
    const unread = new Set(listing.unreadCandidates);
    const named = new Set([...listing.files, ...listing.datasets.flatMap(({ members }) => members)].map(({ path }) => path));
    const indexes = indexFilesOf(listing.files);
    const isUnread = (path: string): boolean => unread.has(path) || [...foldersAbove(path)].some((folder) => unread.has(folder));
    const files: UnlistedFile[] = [];
    const datasets: StoredDataset[] = [];
    const own = new Set<string>();
    let after: string | null = null;
    do {
        const page: Result<StoredListedItem[], DbError> = await readListedPage(pool, owner, after);
        if (page.isErr()) return err(page.error);
        for (const item of page.value) {
            const path = `${root}/${item.path}`;
            if (item.kind === "file" || item.dataset === "indexed") own.add(path);
            if (item.kind === "file") {
                if (truncated && !named.has(path)) files.push({ path, size: item.sizeBytes, version: item.version });
                continue;
            }
            const isWhole = named.has(path) && 1 + (indexes.get(path)?.length ?? 0) >= item.members;
            const isKept = item.dataset === "indexed" ? truncated && !isWhole : !named.has(path) && (truncated || isUnread(path));
            if (isKept) datasets.push({ path, kind: item.dataset, members: item.members, size: item.sizeBytes, version: item.version });
        }
        if (files.length + datasets.length > MAX_SCANNED_FILES) return ok("too_large");
        after = page.value.length < ITEM_PAGE_ROWS ? null : (page.value.at(-1)?.path ?? null);
    } while (after !== null);
    return ok({ files, datasets, own });
}

/** The nearest dataset folder above a path that holds the path as a member. */
function datasetAbove(kinds: ReadonlyMap<string, DatasetKind>, path: string): string | undefined {
    for (const folder of foldersAbove(path)) {
        const kind = kinds.get(folder);
        if (kind !== undefined && kind !== "indexed" && isMemberOf(kind, path.slice(folder.length + 1))) return folder;
    }
    return undefined;
}

/** The nearest store above a dataset. Each other kind holds only files, also when the name of a folder is one of a member. */
function storeAbove(kinds: ReadonlyMap<string, DatasetKind>, path: string): string | undefined {
    return [...foldersAbove(path)].find((folder) => kinds.get(folder) === "zarr");
}

/**
 * Join a listing with the stored items. A stored dataset proves its folder when the listing gives no proof, thus a
 * subfolder with metadata of its own stays a part of it. A listing that stopped before it named each member of a stored
 * dataset leaves the dataset as its item says.
 */
function joinStored(listing: TreeListing, stored: StoredPart): TreeListing {
    const proven = new Map(listing.datasets.map(({ path, kind }) => [path, kind]));
    // After a cut, a stored dataset holds the stored ones in it. A whole listing deletes an item that this drops.
    const all = new Map([...(listing.truncated ? stored.datasets : []).map(({ path, kind }) => [path, kind] as const), ...proven]);
    const unproven = new Map(
        stored.datasets.flatMap(({ path, kind }) => (proven.has(path) || storeAbove(all, path) !== undefined ? [] : [[path, kind] as const])),
    );
    const outer: FolderDataset<ListedInput>[] = [];
    const inputs = [...listing.files];
    for (const dataset of listing.datasets) {
        if (storeAbove(unproven, dataset.path) === undefined) outer.push(dataset);
        else for (const member of dataset.members) inputs.push(member);
    }

    const pairs = [...unproven].flatMap(([path, kind]) => (kind === "indexed" ? [{ path }] : []));
    const indexes = indexFilesOf<{ readonly path: string }>([...listing.files, ...stored.files, ...pairs]);
    const pairOf = new Map(pairs.flatMap((pair) => [pair, ...(indexes.get(pair.path) ?? [])].map(({ path }) => [path, pair.path] as const)));

    // A cut listing does not show the slices that keep another name out, but the item of the file does.
    const dcmOnly = new Set(outer.filter(({ kind, members }) => kind === "dicom" && members.every(({ path }) => isDcm(path))).map(({ path }) => path));
    const holderOf = (kinds: ReadonlyMap<string, DatasetKind>, path: string): string | undefined => {
        const folder = datasetAbove(kinds, path);
        if (folder === undefined || kinds.get(folder) !== "dicom" || isDcm(path)) return folder;
        return dcmOnly.has(folder) || (unproven.has(folder) && stored.own.has(path)) ? undefined : folder;
    };

    const files: ListedInput[] = [];
    const claimed = new Map([...unproven.keys()].map((path): [string, ListedInput[]] => [path, []]));
    for (const input of inputs) (claimed.get(holderOf(unproven, input.path) ?? pairOf.get(input.path) ?? "") ?? files).push(input);
    for (const [path, held] of claimed) {
        if (unproven.get(path) !== "dicom") continue;
        const slices = new Set(slicesOf(held));
        claimed.set(path, [...slices]);
        files.push(...held.filter((input) => !slices.has(input)));
    }

    const kinds = new Map([...outer.map(({ path, kind }) => [path, kind] as const), ...unproven]);
    const listed: FolderDataset<ListedInput>[] = [
        ...outer,
        ...[...unproven].flatMap(([path, kind]) => (kind === "indexed" ? [] : [{ kind, path, members: claimed.get(path) ?? [] }])),
    ];
    const counts = new Map(listed.map(({ path, members }) => [path, members.length]));
    const cut = stored.datasets.filter(
        ({ path, kind, members }) => listing.truncated && kinds.get(path) === kind && (kind === "indexed" || (counts.get(path) ?? 0) < members),
    );
    const cutPaths = new Set(cut.map(({ path }) => path));
    return {
        ...listing,
        files,
        datasets: listed.filter(({ path, members }) => members.length > 0 && !cutPaths.has(path)),
        unlisted: [
            ...stored.files.filter(({ path }) => !kinds.has(path) && !pairOf.has(path) && holderOf(kinds, path) === undefined),
            // The scan reads a data file with its index as a file.
            ...cut.map(({ path, kind, members, size, version }): UnlistedFile =>
                kind === "indexed" ? { path, size, version } : { path, size, version, dataset: { kind, members } },
            ),
        ],
    };
}

/** The listing of an index root with what the stored items add to it. A whole listing whose datasets are clear needs nothing. */
export async function withStoredItems(
    pool: Querier,
    owner: ItemOwner,
    root: string,
    listing: TreeListing,
): Promise<Result<TreeListing | "too_large", DbError>> {
    if (!listing.truncated && listing.unreadCandidates.length === 0) return ok(listing);
    const stored = await readStoredPart(pool, owner, root, listing);
    return stored.map((part) => (part === "too_large" ? part : joinStored(listing, part)));
}
