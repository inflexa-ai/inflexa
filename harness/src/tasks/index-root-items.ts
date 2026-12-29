/**
 * A look at an index root: the listed files become the same as the listing of the host (project-items spec). A look changes
 * no other record, because all else that the harness knows about a file hangs on its key.
 *
 * The listing also gives the files that a profile is about. A file in the folder of an analysis that the harness knows
 * is listed, and no model is asked about it, because a step described it.
 */

import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { DataProfileInputSignature } from "../contracts/data-profile.js";
import { listTree, type TreeListing, type UnlistedFile } from "../input-scan/scan.js";
import { dirnameOf } from "../input-scan/tokens.js";
import { tryQuery, type Connectable, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { presentFirst } from "../lib/present.js";
import type { Querier } from "../state/db.js";
import { recordIndexRootListing } from "../state/index-root-profiles.js";
import { readListedPage, type StoredListedFile } from "../state/listed-files.js";
import { knownAnalyses } from "../state/outputs.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { belowRoot, bytesOf, canonicalRootOf, itemDigestOf, itemsOf, provesGone, writeListing, type ListingItem } from "./listed-items.js";
import { askAfterLook, goneKeysOfEmptied, type LookPorts } from "./gone-files.js";
import { withStoredItems } from "./stored-listing.js";

export type IndexRootItemsDeps = LookPorts & {
    readonly pool: Querier & Connectable;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly logger: Logger;
};

/** The folder of an analysis in an index root, below the root. */
type OutputPlace = { readonly analysisId: string; readonly folder: string };

type IndexRootListing = {
    readonly all: TreeListing;
    /** The listing with no file in the folder of a known analysis. */
    readonly described: TreeListing;
    readonly places: readonly OutputPlace[];
    /** The files that `all` does not name are gone: see {@link provesGone}, or the host said it of each one. */
    readonly provesGone: boolean;
    /** Whether a stored file that `all` does not name is gone. A file that came after the answer of the host is not. */
    readonly isGone: (stored: StoredListedFile) => boolean;
};

/**
 * The files that a profile of the index root covers, each member of a dataset included. The signature holds each of them,
 * also one that the listing did not reach.
 */
export type ListingSummary = {
    readonly count: number;
    readonly totalBytes: number;
    readonly signature: DataProfileInputSignature;
    /** The files that the whole listing does not name are gone. */
    readonly provesGone: boolean;
};

/** What a profile of the index root covers, from the listing of the sync. `outputFolders`: the folders of the known analyses, below the root. */
export type SyncedIndexRoot = { readonly described: TreeListing; readonly summary: ListingSummary; readonly outputFolders: readonly string[] };

export type IndexRootSyncFailure =
    | { readonly kind: "store_failed"; readonly cause: DbError }
    /** The host gave no listing. No item changed. */
    | { readonly kind: "scan_failed"; readonly cause: unknown }
    /** The listing stopped at its ceiling, and the items that it does not name are more than a scan can hold. No item changed. */
    | { readonly kind: "too_large" }
    /**
     * The listing names no file, the index root has items, and the host did not say that each of them is gone. A root that is
     * not mounted looks the same. No item changed.
     */
    | { readonly kind: "emptied" };

function storeFailed(cause: DbError): IndexRootSyncFailure {
    return { kind: "store_failed", cause };
}

/** The outermost folder of a known analysis that holds the path, or that is the path of a dataset. */
function placeOf(folders: string, known: ReadonlySet<string>): OutputPlace | undefined {
    const segments = folders.split("/");
    const at = segments.findIndex((segment) => known.has(segment));
    const analysisId = segments[at];
    return analysisId === undefined ? undefined : { analysisId, folder: segments.slice(0, at + 1).join("/") };
}

export type KeyedFile = Pick<ListingItem, "fileKey" | "entryPath" | "version">;

/** Each file and each dataset of a listing by canonical path, with its key and its version. No path is known for the key of an unlisted dataset. */
export function keyedFilesOf(indexRootId: string, listing: TreeListing): ReadonlyMap<string, KeyedFile> {
    const root = canonicalRootOf(indexRootId);
    return new Map<string, KeyedFile>([
        ...[...itemsOf(root, listing)].map(([path, item]) => [`${root}/${path}`, item] as const),
        ...listing.unlisted.map(({ path, dataset, fileKey, version }) => [path, { fileKey, version, entryPath: dataset === undefined ? path : null }] as const),
    ]);
}

/** The key of each file that has one. */
export function fileKeysOf(files: ReadonlyMap<string, KeyedFile>): ReadonlyMap<string, string> {
    return new Map([...files].flatMap(([path, { fileKey }]) => (fileKey === null ? [] : [[path, fileKey] as const])));
}

/** List an index root, and find the files of the analyses that the harness knows. */
export function listIndexRoot(
    { pool, workspaceFs }: Pick<IndexRootItemsDeps, "pool" | "workspaceFs">,
    session: AgentSession,
    indexRootId: string,
): ResultAsync<IndexRootListing, IndexRootSyncFailure> {
    const root = canonicalRootOf(indexRootId);
    const listed = ResultAsync.fromPromise(listTree({ session, fs: workspaceFs, root }), (cause): IndexRootSyncFailure => ({ kind: "scan_failed", cause }));
    return listed.andThen((all) => {
        // A listing deletes each item that it does not hold, and a refusal does not say that the files are gone.
        if (all.refused) return errAsync<IndexRootListing, IndexRootSyncFailure>({ kind: "scan_failed", cause: new Error("the host refuses the listing") });
        if (all.files.length + all.datasets.length === 0) {
            return readListedPage(pool, indexRootId, null)
                .mapErr(storeFailed)
                .andThen((items): Result<IndexRootListing, IndexRootSyncFailure> => {
                    if (items.length === 0) return ok({ all, described: all, places: [], provesGone: provesGone(all), isGone: () => provesGone(all) });
                    return err(all.truncated ? { kind: "scan_failed", cause: new Error("the listing stopped before its first file") } : { kind: "emptied" });
                });
        }
        return new ResultAsync(withStoredItems(pool, indexRootId, all)).mapErr(storeFailed).andThen((whole) => {
            if (whole === "too_large") return errAsync<IndexRootListing, IndexRootSyncFailure>({ kind: "too_large" });
            return knownAnalyses(pool, folderNames(root, whole))
                .map((known) => splitListing(root, whole, known))
                .mapErr(storeFailed);
        });
    });
}

/** The folders of each file and the path of each dataset, below the root. */
function folderNames(root: string, { files, datasets, unlisted }: TreeListing): string[] {
    const folders = new Set([
        ...files.map(({ path }) => dirnameOf(belowRoot(root, path))),
        ...datasets.map(({ path }) => belowRoot(root, path)),
        ...unlisted.map((file) => foldersOf(root, file)),
    ]);
    const names = new Set([...folders].flatMap((folder) => folder.split("/")));
    names.delete("");
    return [...names];
}

/** The folders of a file, or the path of a dataset, below the root. */
function foldersOf(root: string, { path, dataset }: UnlistedFile): string {
    return dataset === undefined ? dirnameOf(belowRoot(root, path)) : belowRoot(root, path);
}

function splitListing(root: string, all: TreeListing, known: ReadonlySet<string>): IndexRootListing {
    const places = new Map<string, OutputPlace>();
    const isDescribed = (folders: string): boolean => {
        const place = placeOf(folders, known);
        if (place !== undefined) places.set(place.folder, place);
        return place === undefined;
    };
    const described: TreeListing = {
        ...all,
        files: all.files.filter(({ path }) => isDescribed(dirnameOf(belowRoot(root, path)))),
        datasets: all.datasets.filter(({ path }) => isDescribed(belowRoot(root, path))),
        unlisted: all.unlisted.filter((file) => isDescribed(foldersOf(root, file))),
    };
    return { all, described, places: [...places.values()], provesGone: provesGone(all), isGone: () => provesGone(all) };
}

function summaryOf(root: string, { described, provesGone }: IndexRootListing): ListingSummary {
    const { files, datasets, unlisted } = described;
    const inputs = [...files, ...datasets.flatMap(({ members }) => members)];
    const count = unlisted.reduce((sum, { dataset }) => sum + (dataset?.members ?? 1), inputs.length);
    return {
        count,
        totalBytes: unlisted.reduce((sum, { size }) => sum + size, bytesOf(inputs)),
        signature: { count, digest: itemDigestOf(root, described) },
        provesGone,
    };
}

const NO_FILES: TreeListing = { files: [], datasets: [], truncated: false, refused: false, unreadCandidates: [], unlisted: [] };

/** The listing of an index root that shows no file but had some: empty when the host calls each of them gone, else a failure. */
function listEmptied(deps: IndexRootItemsDeps, session: AgentSession, indexRootId: string): ResultAsync<IndexRootListing, IndexRootSyncFailure> {
    return new ResultAsync(goneKeysOfEmptied(deps, session, indexRootId))
        .mapErr(storeFailed)
        .andThen((gone): Result<IndexRootListing, IndexRootSyncFailure> => {
            if (gone === null) return err({ kind: "emptied" });
            const isGone = ({ fileKey }: StoredListedFile): boolean => fileKey !== null && gone.has(fileKey);
            return ok({ all: NO_FILES, described: NO_FILES, places: [], provesGone: true, isGone });
        });
}

/** The time of the database, as text: a JS `Date` drops its microseconds. */
function readDatabaseTime(pool: Querier): ResultAsync<string, DbError> {
    return tryQuery("indexRootItems.time", async () => {
        const { rows } = await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
        return presentFirst(rows, "the time of the database").now;
    });
}

/**
 * List an index root and make its items the same as the listing. Then ask the host which of the files that left are gone,
 * and tell it which other index roots wait for this one. The index root must have its profile row, thus a sync that ends
 * after the removal of the index root writes no item.
 */
export function syncIndexRootItems(deps: IndexRootItemsDeps, session: AgentSession, indexRootId: string): ResultAsync<SyncedIndexRoot, IndexRootSyncFailure> {
    const logger = deps.logger.named("index-root-items").with({ indexRootId });
    // The time from before the listing: a file that changes during it can be missing from it.
    return readDatabaseTime(deps.pool)
        .mapErr(storeFailed)
        .andThen((listedAfter) =>
            listIndexRoot(deps, session, indexRootId)
                .orElse((failure) => (failure.kind === "emptied" ? listEmptied({ ...deps, logger }, session, indexRootId) : err(failure)))
                .andThen((listing) => {
                    const { files, truncated, unlisted, unreadCandidates } = listing.all;
                    if (truncated)
                        logger.warn("the listing of the index root stopped before its end, thus no file that it does not name is gone", {
                            files: files.length,
                            unlisted: unlisted.length,
                        });
                    if (unreadCandidates.length > 0)
                        logger.warn("the metadata of folders that can be datasets was not read", { unreadCandidates: unreadCandidates.length });
                    const outputFolders = listing.places.map(({ folder }) => folder);
                    return (
                        new ResultAsync(writeListing({ pool: deps.pool, logger }, indexRootId, listing.all, { isGone: listing.isGone, outputFolders }))
                            .mapErr(storeFailed)
                            // A file came while the host answered, thus the index root is not empty. The next look goes on.
                            .andThen(({ unnamed }): Result<unknown, IndexRootSyncFailure> =>
                                listing.all === NO_FILES && unnamed > 0 ? err({ kind: "emptied" }) : ok(null),
                            )
                            .andThen(() => (truncated ? ok(undefined) : recordIndexRootListing(deps.pool, indexRootId, listedAfter).mapErr(storeFailed)))
                            .andThen(() => ResultAsync.fromSafePromise(askAfterLook({ ...deps, logger }, session, indexRootId)))
                            .map((): SyncedIndexRoot => ({
                                described: listing.described,
                                summary: summaryOf(canonicalRootOf(indexRootId), listing),
                                outputFolders,
                            }))
                    );
                }),
        );
}
