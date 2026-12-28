/**
 * What the stored items say about a listing that does not show the whole index root (project-items spec).
 *
 * A listing that stopped at its ceiling does not name each file, and a dataset whose metadata did not read shows its files
 * only. The items of the earlier listings still name them. Thus the scan covers these files too, and each note, group, and
 * variation of the profile finds its files.
 */

import { err, ok, type Result } from "neverthrow";

import { indexFilesOf } from "../input-scan/companions.js";
import { foldersAbove, folderShapeOf, isMemberOf, type FolderDataset, type FolderShape } from "../input-scan/datasets.js";
import { MAX_SCANNED_FILES, type ListedInput, type TreeListing, type UnlistedFile } from "../input-scan/scan.js";
import type { DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { ITEM_PAGE_ROWS } from "../state/file-rows.js";
import { readListedPage, type StoredListedFile } from "../state/listed-files.js";
import { canonicalRootOf, movedIn } from "./listed-items.js";

type DatasetShape = FolderShape | { readonly dataset: "indexed" };

/** A stored dataset. Its path starts with the root of the listing. */
type StoredDataset = DatasetShape & {
    readonly path: string;
    readonly members: number;
    readonly size: number;
    readonly version: string;
    readonly fileKey: string | null;
};

/** The items that a listing does not prove gone. A data file with its index is here only when the listing does not name the two. */
type StoredPart = { readonly files: readonly UnlistedFile[]; readonly datasets: readonly StoredDataset[] };

/**
 * After a listing that stopped, each stored file that it does not name, and each stored dataset folder. After a whole
 * listing, only the dataset folders whose metadata did not read, and those below such a folder. `too_large`: they are more
 * than the scan can hold.
 */
async function readStoredPart(pool: Querier, indexRootId: string, listing: TreeListing): Promise<Result<StoredPart | "too_large", DbError>> {
    const { truncated } = listing;
    const root = canonicalRootOf(indexRootId);
    const moved = movedIn(indexRootId, listing);
    const unread = new Set(listing.unreadCandidates);
    const named = new Set([...listing.files, ...listing.datasets.flatMap(({ members }) => members)].map(({ path }) => path));
    const indexes = indexFilesOf(listing.files);
    const isUnread = (path: string): boolean => unread.has(path) || [...foldersAbove(path)].some((folder) => unread.has(folder));
    const files: UnlistedFile[] = [];
    const datasets: StoredDataset[] = [];
    let after: string | null = null;
    do {
        const page: Result<StoredListedFile[], DbError> = await readListedPage(pool, indexRootId, after);
        if (page.isErr()) return err(page.error);
        for (const item of page.value) {
            const path = `${root}/${item.path}`;
            if (moved(item) && !named.has(path)) continue;
            if (item.kind === "file") {
                if (truncated && !named.has(path)) files.push({ path, size: item.sizeBytes, version: item.version, fileKey: item.fileKey });
                continue;
            }
            const isWhole = named.has(path) && 1 + (indexes.get(path)?.length ?? 0) >= item.members;
            const isKept = item.dataset === "indexed" ? truncated && !isWhole : !named.has(path) && (truncated || isUnread(path));
            if (isKept) datasets.push({ ...item, path, size: item.sizeBytes });
        }
        if (files.length + datasets.length > MAX_SCANNED_FILES) return ok("too_large");
        after = page.value.length < ITEM_PAGE_ROWS ? null : (page.value.at(-1)?.path ?? null);
    } while (after !== null);
    return ok({ files, datasets });
}

/** The nearest dataset folder above a path that holds the path as a member. */
function datasetAbove(shapes: ReadonlyMap<string, DatasetShape>, path: string): string | undefined {
    for (const folder of foldersAbove(path)) {
        const shape = shapes.get(folder);
        if (shape !== undefined && shape.dataset !== "indexed" && isMemberOf(shape, path.slice(folder.length + 1))) return folder;
    }
    return undefined;
}

/** The nearest store above a dataset. Each other kind holds only files, also when the name of a folder is one of a member. */
function storeAbove(shapes: ReadonlyMap<string, DatasetShape>, path: string): string | undefined {
    return [...foldersAbove(path)].find((folder) => shapes.get(folder)?.dataset === "zarr");
}

function isSameShape(a: DatasetShape, b: DatasetShape): boolean {
    return a.dataset === "dicom" && b.dataset === "dicom" ? a.anySliceName === b.anySliceName : a.dataset === b.dataset;
}

/**
 * Whether a listing says what a folder is. One that stopped can miss the second `.dcm` file of a series, thus it does not
 * prove that a stored series of `.dcm` slices has slices with other names.
 */
function isProof(before: DatasetShape | undefined, now: FolderShape, truncated: boolean): boolean {
    return !(truncated && before?.dataset === "dicom" && !before.anySliceName && now.dataset === "dicom" && now.anySliceName);
}

/**
 * Join a listing with the stored items. A stored dataset proves its folder when the listing gives no proof, thus a
 * subfolder with metadata of its own stays a part of it. A listing that stopped before it named each member of a stored
 * dataset leaves the dataset as its item says, unless it proves another shape.
 */
function joinStored(listing: TreeListing, stored: StoredPart): TreeListing {
    const before = new Map<string, DatasetShape>(stored.datasets.map((dataset) => [dataset.path, dataset]));
    const proven = new Map(
        listing.datasets.flatMap((dataset) => {
            const shape = folderShapeOf(dataset);
            return isProof(before.get(dataset.path), shape, listing.truncated) ? [[dataset.path, shape] as const] : [];
        }),
    );
    // After a cut, a stored dataset holds the stored ones in it. A whole listing deletes an item that this drops.
    const all = new Map([...(listing.truncated ? before : []), ...proven]);
    const unproven = new Map([...before].filter(([path]) => !proven.has(path) && storeAbove(all, path) === undefined));
    const outer: FolderDataset<ListedInput>[] = [];
    const inputs = [...listing.files];
    for (const dataset of listing.datasets) {
        if (proven.has(dataset.path) && storeAbove(unproven, dataset.path) === undefined) outer.push(dataset);
        else for (const member of dataset.members) inputs.push(member);
    }

    const pairs = [...unproven].flatMap(([path, { dataset }]) => (dataset === "indexed" ? [{ path }] : []));
    const indexes = indexFilesOf<{ readonly path: string }>([...listing.files, ...stored.files, ...pairs]);
    const pairOf = new Map(pairs.flatMap((pair) => [pair, ...(indexes.get(pair.path) ?? [])].map(({ path }) => [path, pair.path] as const)));

    const files: ListedInput[] = [];
    const claimed = new Map([...unproven.keys()].map((path): [string, ListedInput[]] => [path, []]));
    for (const input of inputs) (claimed.get(datasetAbove(unproven, input.path) ?? pairOf.get(input.path) ?? "") ?? files).push(input);

    const shapes = new Map<string, DatasetShape>([...outer.map((dataset) => [dataset.path, folderShapeOf(dataset)] as const), ...unproven]);
    const listed: FolderDataset<ListedInput>[] = [
        ...outer,
        ...[...unproven].flatMap(([path, { dataset }]) => (dataset === "indexed" ? [] : [{ kind: dataset, path, members: claimed.get(path) ?? [] }])),
    ];
    const counts = new Map(listed.map(({ path, members }) => [path, members.length]));
    const cut = stored.datasets.filter((item) => {
        const shape = shapes.get(item.path);
        if (!listing.truncated || shape === undefined || !isSameShape(shape, item)) return false;
        // With no proof, a file with no extension can be a slice by its name only, thus the count of the members says nothing.
        const isByName = item.dataset === "dicom" && item.anySliceName && unproven.has(item.path);
        return item.dataset === "indexed" || isByName || (counts.get(item.path) ?? 0) < item.members;
    });
    const cutPaths = new Set(cut.map(({ path }) => path));
    return {
        ...listing,
        files,
        datasets: listed.filter(({ path, members }) => members.length > 0 && !cutPaths.has(path)),
        unlisted: [
            ...stored.files.filter(({ path }) => !shapes.has(path) && !pairOf.has(path) && datasetAbove(shapes, path) === undefined),
            // The scan reads a data file with its index as a file.
            ...cut.map(({ path, dataset, members, size, version, fileKey }): UnlistedFile =>
                dataset === "indexed" ? { path, size, version, fileKey } : { path, size, version, fileKey, dataset: { kind: dataset, members } },
            ),
        ],
    };
}

/** The listing of an index root with what the stored items add to it. A whole listing whose datasets are clear needs nothing. */
export async function withStoredItems(pool: Querier, indexRootId: string, listing: TreeListing): Promise<Result<TreeListing | "too_large", DbError>> {
    if (!listing.truncated && listing.unreadCandidates.length === 0) return ok(listing);
    const stored = await readStoredPart(pool, indexRootId, listing);
    return stored.map((part) => (part === "too_large" ? part : joinStored(listing, part)));
}
