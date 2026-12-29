/**
 * The files and the datasets of a listing of an index root as items (project-items spec). A write compares the listing with
 * the stored rows by path, version, and key, and writes only the difference.
 */

import { createHash } from "node:crypto";

import { err, ok, type Result } from "neverthrow";

import { datasetFileOf } from "../contracts/file-regions.js";
import { indexFilesOf } from "../input-scan/companions.js";
import { folderShapeOf, type FolderShape } from "../input-scan/datasets.js";
import { detectFormat, extensionChain } from "../input-scan/formats.js";
import type { ListedInput, TreeListing } from "../input-scan/scan.js";
import { basenameOf, dirnameOf } from "../input-scan/tokens.js";
import type { DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import { ITEM_PAGE_ROWS } from "../state/file-rows.js";
import { deleteListedFiles, readListedPage, upsertListedFiles, type ListedFile, type StoredListedFile } from "../state/listed-files.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";

export function canonicalRootOf(indexRootId: string): string {
    return `${PROJECT_ROOT}/${indexRootId}`;
}

/** The path of a listed file below the root of its index root. */
export function belowRoot(root: string, path: string): string {
    return path.slice(root.length + 1);
}

/** A digest over the path and the version of each entry, whatever their order. */
function digestOf(entries: readonly { readonly path: string; readonly version: string }[]): string {
    const lines = entries.map(({ path, version }) => JSON.stringify([path, version])).sort((a, b) => (a < b ? -1 : 1));
    return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function bytesOf(files: readonly ListedInput[]): number {
    return files.reduce((sum, { file }) => sum + file.size, 0);
}

/** `entryPath` is the canonical path of the file whose key is the key of the item: of a dataset, the file that stands for it. */
export type ListingItem = ListedFile & { readonly entryPath: string | null };

/** `entry` is the file that stands for the dataset, and its key is the key of the dataset. */
function datasetItem(
    path: string,
    shape: FolderShape | { readonly dataset: "indexed" },
    format: string | null,
    members: readonly ListedInput[],
    entry: ListedInput | undefined,
): ListingItem {
    const newest = members.reduce((latest, { file }) => Math.max(latest, Date.parse(file.modifiedAt)), 0);
    return {
        ...shape,
        kind: "dataset",
        members: members.length,
        path,
        sizeBytes: bytesOf(members),
        format,
        columns: null,
        version: digestOf(members.map(({ path: member, file }) => ({ path: member, version: file.version }))),
        modifiedAt: new Date(newest).toISOString(),
        fileKey: entry?.file.fileKey ?? null,
        entryPath: entry?.path ?? null,
    };
}

/** The file that stands for a dataset folder: the one that holds its regions, else the first one by name. */
function entryOf({ path, members }: TreeListing["datasets"][number]): ListedInput | undefined {
    const direct = new Map(members.flatMap((member) => (dirnameOf(member.path) === path ? [[basenameOf(member.path), member] as const] : [])));
    const names = [...direct.keys()].sort();
    return direct.get(datasetFileOf(names) ?? names[0] ?? "");
}

/** The items of a listing, by path below `root`. */
export function itemsOf(root: string, { files, datasets }: Pick<TreeListing, "files" | "datasets">): Map<string, ListingItem> {
    const items = new Map<string, ListingItem>();
    const indexes = indexFilesOf(files);
    const indexFiles = new Set([...indexes.values()].flat());
    for (const input of files) {
        if (indexFiles.has(input)) continue;
        const path = belowRoot(root, input.path);
        const { format: named } = detectFormat({ extensions: extensionChain(basenameOf(path)), prefix: null });
        const format = named === "unknown" ? null : named;
        const own = indexes.get(input.path);
        const { size, version, modifiedAt, fileKey } = input.file;
        items.set(
            path,
            own === undefined
                ? { kind: "file", path, sizeBytes: size, format, columns: null, version, modifiedAt, fileKey, entryPath: input.path }
                : datasetItem(path, { dataset: "indexed" }, format, [input, ...own], input),
        );
    }
    for (const dataset of datasets) {
        const path = belowRoot(root, dataset.path);
        items.set(path, datasetItem(path, folderShapeOf(dataset), dataset.kind, dataset.members, entryOf(dataset)));
    }
    return items;
}

/**
 * A digest over the items that a listing and the stored items give. An unlisted file has the version of its item, thus the
 * place where a listing stopped does not change the digest.
 */
export function itemDigestOf(root: string, listing: TreeListing): string {
    return digestOf([...itemsOf(root, listing).values(), ...listing.unlisted.map(({ path, version }) => ({ path: belowRoot(root, path), version }))]);
}

/**
 * Whether a file that a listing does not name is gone. A listing that stopped does not say it. An empty listing does not
 * say it either: a drive that is not mounted looks the same.
 */
export function provesGone({ truncated, refused, files, datasets }: TreeListing): boolean {
    return !truncated && !refused && files.length + datasets.length > 0;
}

/**
 * Whether a listing names the key of a stored file or dataset at another path, thus it moved, also when the listing
 * stopped. The file that stands for a dataset is below the path of the dataset.
 */
export function movedIn(indexRootId: string, { files, datasets }: Pick<TreeListing, "files" | "datasets">): (stored: StoredListedFile) => boolean {
    const root = canonicalRootOf(indexRootId);
    const pathOf = new Map([...files, ...datasets.flatMap((dataset) => entryOf(dataset) ?? [])].map(({ path, file }) => [file.fileKey, path]));
    return ({ path, fileKey }) => {
        const now = fileKey === null ? undefined : pathOf.get(fileKey);
        const before = `${root}/${path}`;
        return now !== undefined && now !== before && !now.startsWith(`${before}/`);
    };
}

/**
 * Make the listed files of an index root the same as a listing. It deletes the row of a file that the listing does not name
 * when `isGone` says so, and the old row of a file that the listing names at another path. It gives the count of the other
 * rows that the listing does not name.
 *
 * The new row of a moved file comes before the delete of the old one, thus no reader finds the file listed nowhere, and
 * the new row takes the columns of the old one. `outputFolders` are the folders of the known analyses, below the root: no
 * words of the index root speak about a file there.
 */
export async function writeListing(
    { pool, logger }: { readonly pool: Querier; readonly logger: Logger },
    indexRootId: string,
    listing: TreeListing,
    { isGone, outputFolders }: { readonly isGone: (stored: StoredListedFile) => boolean; readonly outputFolders: readonly string[] },
): Promise<Result<{ readonly unnamed: number }, DbError>> {
    const listed = itemsOf(canonicalRootOf(indexRootId), listing);
    const moved = movedIn(indexRootId, listing);
    const changed = new Map(listed);
    const gone: string[] = [];
    let unnamed = 0;
    let after: string | null = null;
    do {
        const page: Result<StoredListedFile[], DbError> = await readListedPage(pool, indexRootId, after);
        if (page.isErr()) return err(page.error);
        for (const stored of page.value) {
            const { path, version, fileKey } = stored;
            const now = listed.get(path);
            if (now === undefined) {
                if (isGone(stored) || moved(stored)) gone.push(path);
                else unnamed += 1;
            } else if (now.version === version && (now.fileKey === null || now.fileKey === fileKey)) changed.delete(path);
        }
        after = page.value.length < ITEM_PAGE_ROWS ? null : (page.value.at(-1)?.path ?? null);
    } while (after !== null);
    const upserted = await upsertListedFiles(pool, indexRootId, [...changed.values()], outputFolders);
    if (upserted.isErr()) return err(upserted.error);
    const deleted = await deleteListedFiles(pool, indexRootId, gone, outputFolders);
    if (deleted.isErr()) return err(deleted.error);
    const { written, refused } = upserted.value;
    logger.info("the listed files follow the listing", { listed: listed.size, written, deleted: deleted.value });
    if (refused > 0) logger.warn("files with a path that no row can hold are not listed", { refused });
    return ok({ unnamed });
}
