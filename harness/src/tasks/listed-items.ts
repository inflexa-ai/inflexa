/**
 * The items of the files that a host lists (project-items spec): the files of an index root. A write compares the
 * listing with the stored items by path, version, and key, and writes only the difference.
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
import {
    deleteListedItems,
    ITEM_PAGE_ROWS,
    readListedPage,
    upsertListedItems,
    type ListedItem,
    type StoredListedItem,
    type WriteOwner,
} from "../state/items.js";
import type { FileKeys } from "../workspace/host-files.js";

/** The path of a listed file below the root of its owner. The root of an analysis is `""`, because its paths are relative. */
export function belowRoot(root: string, path: string): string {
    return root === "" ? path : path.slice(root.length + 1);
}

/** A digest over the path and the version of each entry, whatever their order. */
function digestOf(entries: readonly { readonly path: string; readonly version: string }[]): string {
    const lines = entries.map(({ path, version }) => JSON.stringify([path, version])).sort((a, b) => (a < b ? -1 : 1));
    return createHash("sha256").update(lines.join("\n")).digest("hex");
}

export function bytesOf(files: readonly ListedInput[]): number {
    return files.reduce((sum, { file }) => sum + file.size, 0);
}

type KeyedItem = ListedItem & FileKeys;

/** `entry` is the file that stands for the dataset, and its key is the key of the dataset. */
function datasetItem(
    path: string,
    shape: FolderShape | { readonly dataset: "indexed" },
    format: string | null,
    members: readonly ListedInput[],
    entry: ListedInput | undefined,
): KeyedItem {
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
        previousKeys: entry?.file.previousKeys ?? [],
    };
}

/** The file that stands for a dataset folder: the one that holds its regions, else the first one by name. */
function entryOf({ path, members }: TreeListing["datasets"][number]): ListedInput | undefined {
    const direct = new Map(members.flatMap((member) => (dirnameOf(member.path) === path ? [[basenameOf(member.path), member] as const] : [])));
    const names = [...direct.keys()].sort();
    return direct.get(datasetFileOf(names) ?? names[0] ?? "");
}

/** The items of a listing, by path below `root`. */
export function itemsOf(root: string, { files, datasets }: Pick<TreeListing, "files" | "datasets">): Map<string, KeyedItem> {
    const items = new Map<string, KeyedItem>();
    const indexes = indexFilesOf(files);
    const indexFiles = new Set([...indexes.values()].flat());
    for (const input of files) {
        if (indexFiles.has(input)) continue;
        const path = belowRoot(root, input.path);
        const { format: named } = detectFormat({ extensions: extensionChain(basenameOf(path)), prefix: null });
        const format = named === "unknown" ? null : named;
        const own = indexes.get(input.path);
        const { size, version, modifiedAt, fileKey, previousKeys } = input.file;
        items.set(
            path,
            own === undefined
                ? { kind: "file", path, sizeBytes: size, format, columns: null, version, modifiedAt, fileKey, previousKeys }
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
 * say it either: a drive that is not mounted looks the same. Each delete of an item, a note, or a download row that
 * follows a listing asks this.
 */
export function provesGone({ truncated, refused, files, datasets }: TreeListing): boolean {
    return !truncated && !refused && files.length + datasets.length > 0;
}

/**
 * Make the listed items of an owner the same as a listing. `root` is the root that each listed path starts with. A listing
 * that does not prove a file gone ({@link provesGone}) deletes nothing.
 */
export async function writeListedItems(
    { pool, logger }: { readonly pool: Querier; readonly logger: Logger },
    owner: WriteOwner,
    root: string,
    listing: TreeListing,
): Promise<Result<void, DbError>> {
    const listed = itemsOf(root, listing);
    const changed = new Map(listed);
    let deleted = 0;
    let after: string | null = null;
    do {
        const page: Result<StoredListedItem[], DbError> = await readListedPage(pool, owner, after);
        if (page.isErr()) return err(page.error);
        for (const { path, version, fileKey } of page.value) {
            const now = listed.get(path);
            if (now?.version === version && (now.fileKey === null || now.fileKey === fileKey)) changed.delete(path);
        }
        const gone = !provesGone(listing) ? [] : page.value.filter(({ path }) => !listed.has(path)).map(({ path }) => path);
        const removed = await deleteListedItems(pool, owner, gone);
        if (removed.isErr()) return err(removed.error);
        deleted += removed.value;
        after = page.value.length < ITEM_PAGE_ROWS ? null : (page.value.at(-1)?.path ?? null);
    } while (after !== null);
    const upserted = await upsertListedItems(pool, owner, [...changed.values()]);
    if (upserted.isErr()) return err(upserted.error);
    const { written, refused } = upserted.value;
    logger.info("the items follow the listing", { listed: listed.size, written, deleted });
    if (refused > 0) logger.warn("files with a path that no item can hold have no item", { refused });
    return ok(undefined);
}
