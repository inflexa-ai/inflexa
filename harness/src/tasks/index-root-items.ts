/**
 * The items of an index root follow the listing of the host (project-items spec).
 *
 * The listing also gives the files that a profile is about. A file in the folder of an analysis that the harness knows
 * has an item, and no model is asked about it, because a step wrote a note on it.
 */

import { err, errAsync, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import type { DataProfileInputSignature } from "../contracts/data-profile.js";
import { listTree, type TreeListing, type UnlistedFile } from "../input-scan/scan.js";
import { dirnameOf } from "../input-scan/tokens.js";
import { tryQuery, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import { presentFirst } from "../lib/present.js";
import type { Querier } from "../state/db.js";
import { deleteDownloads, readDownloadPage } from "../state/downloads.js";
import { recordIndexRootListing } from "../state/index-root-profiles.js";
import { copyOutputColumns, ITEM_PAGE_ROWS, knownAnalyses, readListedPage } from "../state/items.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";
import { belowRoot, bytesOf, itemDigestOf, provesGone, writeListedItems } from "./listed-items.js";
import { withStoredItems } from "./stored-listing.js";

export type IndexRootItemsDeps = {
    readonly pool: Querier;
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
};

/**
 * The files that a profile of the index root covers, each member of a dataset included. The signature holds each of them,
 * also one that the listing did not reach.
 */
export type ListingSummary = {
    readonly count: number;
    readonly totalBytes: number;
    readonly signature: DataProfileInputSignature;
    /** See {@link provesGone}, over the whole listing. */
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
    /** The listing names no file, and the index root has items. A root that is not mounted looks the same. No item changed. */
    | { readonly kind: "emptied" };

export function canonicalRootOf(indexRootId: string): string {
    return `${PROJECT_ROOT}/${indexRootId}`;
}

/** The outermost folder of a known analysis that holds the path, or that is the path of a dataset. */
function placeOf(folders: string, known: ReadonlySet<string>): OutputPlace | undefined {
    const segments = folders.split("/");
    const at = segments.findIndex((segment) => known.has(segment));
    const analysisId = segments[at];
    return analysisId === undefined ? undefined : { analysisId, folder: segments.slice(0, at + 1).join("/") };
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
        const storeFailed = (cause: DbError): IndexRootSyncFailure => ({ kind: "store_failed", cause });
        const owner = { kind: "index_root", indexRootId } as const;
        if (all.files.length + all.datasets.length === 0) {
            return readListedPage(pool, owner, null)
                .mapErr(storeFailed)
                .andThen((items) => (items.length > 0 ? err({ kind: "emptied" } as const) : ok({ all, described: all, places: [] })));
        }
        return new ResultAsync(withStoredItems(pool, owner, root, all)).mapErr(storeFailed).andThen((whole) => {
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
    return { all, described, places: [...places.values()] };
}

function summaryOf(root: string, { all, described }: IndexRootListing): ListingSummary {
    const { files, datasets, unlisted } = described;
    const inputs = [...files, ...datasets.flatMap(({ members }) => members)];
    const count = unlisted.reduce((sum, { dataset }) => sum + (dataset?.members ?? 1), inputs.length);
    return {
        count,
        totalBytes: unlisted.reduce((sum, { size }) => sum + size, bytesOf(inputs)),
        signature: { count, digest: itemDigestOf(root, described) },
        provesGone: provesGone(all),
    };
}

/** Delete the download rows of the files that a complete listing does not name. A member of a dataset is a file here. */
async function dropGoneDownloads(pool: Querier, indexRootId: string, { files, datasets }: TreeListing, listedAfter: string): Promise<Result<void, DbError>> {
    const root = canonicalRootOf(indexRootId);
    let present: ReadonlySet<string> | undefined;
    let after: string | null = null;
    do {
        const page: Result<{ path: string; version: string }[], DbError> = await readDownloadPage(pool, indexRootId, after);
        if (page.isErr()) return err(page.error);
        const last = page.value.at(-1);
        if (last === undefined) return ok(undefined);
        const held = (present ??= new Set([...files, ...datasets.flatMap(({ members }) => members)].map(({ path }) => belowRoot(root, path))));
        const gone = page.value.filter(({ path }) => !held.has(path)).map(({ path }) => path);
        const removed = await deleteDownloads(pool, indexRootId, gone, listedAfter);
        if (removed.isErr()) return err(removed.error);
        after = page.value.length < ITEM_PAGE_ROWS ? null : last.path;
    } while (after !== null);
    return ok(undefined);
}

/** The time of the database, as text: a JS `Date` drops its microseconds. */
function readDatabaseTime(pool: Querier): ResultAsync<string, DbError> {
    return tryQuery("indexRootItems.time", async () => {
        const { rows } = await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
        return presentFirst(rows, "the time of the database").now;
    });
}

async function writeListing(
    { pool, logger }: IndexRootItemsDeps,
    indexRootId: string,
    { all, places }: IndexRootListing,
    listedAfter: string,
): Promise<Result<void, DbError>> {
    const written = await writeListedItems({ pool, logger }, { kind: "index_root", indexRootId }, canonicalRootOf(indexRootId), all);
    if (written.isErr()) return written;
    const copied = await copyOutputColumns(pool, indexRootId, places);
    if (copied.isErr()) return err(copied.error);
    if (all.truncated) return ok(undefined);
    const dropped = provesGone(all) ? await dropGoneDownloads(pool, indexRootId, all, listedAfter) : ok(undefined);
    return dropped.isErr() ? dropped : recordIndexRootListing(pool, indexRootId, listedAfter);
}

/**
 * List an index root and make its items the same as the listing. The index root must have its profile row, thus a sync
 * that ends after the removal of the index root writes no item.
 */
export function syncIndexRootItems(deps: IndexRootItemsDeps, session: AgentSession, indexRootId: string): ResultAsync<SyncedIndexRoot, IndexRootSyncFailure> {
    const logger = deps.logger.named("index-root-items").with({ indexRootId });
    // A row is inserted after the placement of its file, thus a row older than this time has a file that the listing
    // can see. A newer row can name a file that the listing does not have, and it stays.
    return readDatabaseTime(deps.pool)
        .mapErr((cause): IndexRootSyncFailure => ({ kind: "store_failed", cause }))
        .andThen((listedAfter) =>
            listIndexRoot(deps, session, indexRootId).andThen((listing) => {
                const { files, truncated, unlisted, unreadCandidates } = listing.all;
                if (truncated)
                    logger.warn("the listing of the index root stopped before its end, thus no item is deleted", {
                        files: files.length,
                        unlisted: unlisted.length,
                    });
                if (unreadCandidates.length > 0)
                    logger.warn("the metadata of folders that can be datasets was not read", { unreadCandidates: unreadCandidates.length });
                return new ResultAsync(writeListing({ ...deps, logger }, indexRootId, listing, listedAfter))
                    .map((): SyncedIndexRoot => ({
                        described: listing.described,
                        summary: summaryOf(canonicalRootOf(indexRootId), listing),
                        outputFolders: listing.places.map(({ folder }) => folder),
                    }))
                    .mapErr((cause): IndexRootSyncFailure => ({ kind: "store_failed", cause }));
            }),
        );
}
