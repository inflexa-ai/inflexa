import { queryArtifactOrigins, queryDatasets, queryRunsByAnalysis, type ArtifactOrigin, type CortexRunRow, type DbError } from "@inflexa-ai/harness";
import type { Querier } from "@inflexa-ai/harness/state/db.js";
import type { BigIntStats } from "node:fs";
import { lstat, mkdir, realpath, stat } from "node:fs/promises";
import { homedir, userInfo } from "node:os";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";

import { Hono, type Context } from "hono";
import { err, ok, Result, ResultAsync } from "neverthrow";
import PQueue from "p-queue";
import { z } from "zod";

import {
    FILE_KINDS,
    type CardPreview,
    type FileKind,
    type FileOrigin,
    type FolderDataset,
    type FilePreview,
    type FolderEntryView,
    type FolderFacts,
    type FolderList,
    type FolderPreview,
    type FsSearch,
    type FsSearchHit,
    type AddPinRequest,
    type DeletePinResponse,
    type FolderPlace,
    type HomeFolder,
    type MakeFolderRequest,
    type PinList,
    type PinPlace,
    type PinView,
    type PlaceItem,
    type Places,
    type PlaceSection,
    type RecentFiles,
    type RecordRecentRequest,
    type RecordRecentResponse,
    type TablePreview,
    type TextPreview,
} from "../../api/fs.ts";
import { addPin, recordRecentFile, removePin } from "../../db/primary_mutation.ts";
// The SQLite error of the cli, aliased: `DbError` above is the Postgres error of the harness ledger.
import type { DbError as LocalDbError } from "../../db/errors.ts";
import { getAnalysis, listAnalysisPage, listPins, listRecentFiles, listItems } from "../../db/primary_query.ts";
import {
    compareEntries,
    countFolderEntries,
    entryDetails,
    readError,
    readFolder,
    scanFolder,
    type FolderEntry,
    type FolderReadError,
} from "../../lib/folder_listing.ts";
import { errnoCode, isReadableBy, processIdentity, statResultAsync, type ProcessIdentity } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { present } from "../../lib/present.ts";
import { ASCII_LOWERCASE, ASCII_UPPERCASE, consistsOf, trimTrailing } from "../../lib/text.ts";
import { ABSENT_CODES, contains, locateWorkspaceReadRoot, type ReadRoot } from "../../modules/analysis/boundary.ts";
import { defaultOutputSubdir } from "../../modules/analysis/output.ts";
import { extensionOf, fileKindOf, languageOf } from "../../modules/fs/file_kind.ts";
import { analysisPathOf } from "../../modules/project/analysis_links.ts";
import { sourcePlacesOf, type HostEntry, type SourcePlace } from "../../modules/project/project.ts";
import {
    createSearchIndexCache,
    DEFAULT_SEARCH_LIMITS,
    spawnWalkChild,
    type SearchIndexCache,
    type SearchLimits,
    type WalkSpawner,
} from "../../modules/fs/search_index.ts";
import { str256 } from "../../lib/types.ts";
import type { PickerPin } from "../../types/picker.ts";
import { analysisQueryGuard, DEFAULT_ANALYSIS_GUARD_OPTS, guardAnalysisId, type AnalysisGuardOpts } from "../analysis_guard.ts";
import type { ServerBoot } from "../boot.ts";
import {
    apiError,
    filterValue,
    holdConnection,
    internalError,
    listEnvelope,
    parseCount,
    parsePage,
    readBody,
    type PoolRuntime,
    type ServerEnv,
} from "../http.ts";
import {
    closeHandle,
    contentTypeOf,
    DEFAULT_FILE_ROUTE_OPTS,
    FORBIDDEN_MESSAGE,
    openPathWithNoLink,
    openRealPath,
    openWithNoLink,
    serveHandle,
    unreadable,
    type FileResponseOpts,
    type FileRouteOpts,
    type OpenedPath,
    type OpenFile,
} from "./files.ts";
import { messageOf } from "../../lib/cause.ts";

/**
 * A place from which the server finds mounted volumes. A `parent` root is a folder whose entries are the candidates, for
 * example `/Volumes`. A `volume` root is one candidate itself, for example the drive root `C:\`.
 */
export type VolumeRoot = { path: string; kind: "parent" | "volume" };

/** The one field of a run that the places read uses. */
type RunPlaceRow = Pick<CortexRunRow, "runId">;

/** The reads and the lock of the file system routes. A test replaces one to count the calls or to make a read fail. */
export type FsRouteOpts = FileRouteOpts &
    AnalysisGuardOpts & {
        readonly entryDetails: typeof entryDetails;
        /** The harness read of the step that wrote each path of a list. A test replaces it, because the real read needs Postgres. */
        readonly artifactOrigins: (pool: Querier, analysisId: string, paths: readonly string[]) => ResultAsync<ArtifactOrigin[], DbError>;
        /** The harness read of the folders that are one dataset, for the items of an analysis or of a source. A test replaces it, because the real read needs Postgres. */
        readonly datasets: typeof queryDatasets;
        /** The most bytes that the preview reads from the start of a file. A test sets a small value to cut the head of a small file. */
        readonly previewBytes: number;
        /** The home folder of the server user. A test gives a path behind a link without a change to the `HOME` of the shared process. */
        readonly homedir: () => string;
        /** The caps of the name search. A test sets small caps and a short TTL. */
        readonly search: SearchLimits;
        /** The clock of the search cache, for its TTL and its time budget. A test gives a fake clock. */
        readonly now: () => number;
        /** Starts the walk child of a search. A test runs the walk in the test process, holds a child, or fails the start. */
        readonly spawnWalk: WalkSpawner;
        /** Gets the search cache of the routes once at their creation, so that a test can stop its walks and its timer. */
        readonly onSearchCache?: (cache: SearchIndexCache) => void;
        /** The harness read of the newest runs of an analysis. A test replaces it, because the real read needs Postgres. */
        readonly listRuns: (pool: Querier, analysisId: string, page: { limit: number }) => ResultAsync<RunPlaceRow[], DbError>;
        /** The places in which the places read looks for mounted volumes. A test gives temporary folders. */
        readonly volumeRoots: () => readonly VolumeRoot[];
    };

/** The mounted-volume roots of the platform that runs the server. A platform with no known roots gives none. */
function platformVolumeRoots(): readonly VolumeRoot[] {
    switch (process.platform) {
        case "darwin":
            return [{ path: "/Volumes", kind: "parent" }];
        case "linux": {
            // The call throws when the OS user has no password entry. The per-user mount folders are then unknown.
            const user = Result.fromThrowable(
                () => userInfo().username,
                (cause) => cause,
            )();
            const perUser = user.isOk()
                ? [
                      { path: join("/media", user.value), kind: "parent" as const },
                      { path: join("/run/media", user.value), kind: "parent" as const },
                  ]
                : [];
            return [...perUser, { path: "/mnt", kind: "parent" }];
        }
        case "win32":
            return Array.from({ length: 26 }, (_, i): VolumeRoot => ({ path: `${String.fromCharCode(65 + i)}:\\`, kind: "volume" }));
        default:
            return [];
    }
}

/** The production {@link FsRouteOpts}. */
export const DEFAULT_FS_ROUTE_OPTS: FsRouteOpts = {
    ...DEFAULT_FILE_ROUTE_OPTS,
    ...DEFAULT_ANALYSIS_GUARD_OPTS,
    entryDetails,
    artifactOrigins: queryArtifactOrigins,
    datasets: queryDatasets,
    previewBytes: 64 * 1024,
    homedir,
    search: DEFAULT_SEARCH_LIMITS,
    now: Date.now,
    spawnWalk: spawnWalkChild,
    listRuns: queryRunsByAnalysis,
    volumeRoots: platformVolumeRoots,
};

/** How many entries of one page read their facts at one time. A slow mount holds one slot and not the page. */
const ENTRY_READ_WIDTH = 16;

/** The count of the hits of a search without `limit`. */
const SEARCH_DEFAULT_LIMIT = 50;

/** The most hits of one search. */
const SEARCH_MAX_LIMIT = 200;

/** The most recent files that one scope keeps, and the most that one read of a scope looks at. */
const RECENT_FILES_CAP = 100;

/** The most items of the Local files that the places read looks at. `count` still holds all of them. */
const PLACE_ITEMS_CAP = 200;

/** The most runs of the analysis section. */
const PLACE_RUNS_CAP = 10;

/** The most step folders that the places read gives for one run. */
const PLACE_STEPS_CAP = 50;

/** The most pins of the favorites section. */
const PLACE_PINS_CAP = 50;

/** The most other analyses of the places read. */
const PLACE_ANALYSES_CAP = 20;

/** The most mounted volumes of the places read. */
const PLACE_DRIVES_CAP = 20;

/** The folders of the home folder that are places, in the order of the section. */
const HOME_PLACES = [
    { kind: "desktop", name: "Desktop" },
    { kind: "documents", name: "Documents" },
    { kind: "downloads", name: "Downloads" },
] as const;

/** The `limit` of the recent-file read when the request sends none. */
const RECENT_FILES_DEFAULT_LIMIT = 20;

/** The facts of one request that do not depend on the entry. */
type ListContext = {
    readonly identity: ProcessIdentity | null;
    /** The `hidden` value of the request. It sets the hidden rule of `itemCount`. */
    readonly hidden: boolean;
    /** The paths of the request that are an item of the Local files of the project of the analysis, or inside a folder item. */
    readonly places: ReadonlyMap<string, SourcePlace>;
    /** The analysis id when a route lists or searches for an analysis, used to avoid following agent links outside the project. */
    readonly analysisId?: string;
};

/** The places of `entries` in the Local files of the project of an analysis. An analysis that is gone has none. */
function sourcePlacesOfAnalysis(analysisId: string, entries: readonly HostEntry[]): Result<Map<string, SourcePlace>, LocalDbError> {
    return getAnalysis(analysisId).andThen((analysis) =>
        analysis === null ? ok(new Map<string, SourcePlace>()) : sourcePlacesOf(analysis.projectId, entries),
    );
}

async function entryView(entry: FolderEntry, list: ListContext, opts: FsRouteOpts): Promise<Omit<FolderEntryView, keyof LedgerFacts>> {
    if (list.analysisId !== undefined && entry.kind === "symlink") {
        const checked = await analysisPathOf(list.analysisId, entry.path);
        if (checked.isErr() || checked.value?.type === "outside_project") {
            return {
                name: entry.name,
                path: entry.path,
                type: entry.kind,
                kind: null,
                language: null,
                link: { target: null, broken: false, targetKind: null },
                size: null,
                modifiedAt: null,
                mode: null,
                readable: null,
                writable: null,
                hidden: entry.hidden,
                itemCount: null,
                isSource: list.places.has(entry.path),
            };
        }
    }
    const details = await opts.entryDetails(entry, list.identity);
    const isFolder = entry.kind === "folder" || details.link?.targetKind === "folder";
    const itemCount = isFolder
        ? await countFolderEntries(entry.path, list.hidden).match(
              (count) => count,
              () => null,
          )
        : null;
    return {
        name: entry.name,
        path: entry.path,
        type: entry.kind,
        kind: isFolder ? null : fileKindOf(entry.name),
        language: isFolder ? null : languageOf(entry.name),
        link: details.link,
        size: details.size,
        modifiedAt: details.modifiedMs === null ? null : new Date(details.modifiedMs).toISOString(),
        mode: details.mode,
        readable: details.readable,
        writable: details.writable,
        hidden: entry.hidden,
        itemCount,
        isSource: list.places.has(entry.path),
    };
}

/** The entries below the workspace root, by their path relative to it. */
function entriesBelow(entries: readonly FolderEntry[], root: string): Map<string, string> {
    const relativeOf = new Map<string, string>();
    for (const entry of entries) {
        if (entry.path !== root && contains(root, entry.path)) relativeOf.set(relative(root, entry.path).split(sep).join("/"), entry.path);
    }
    return relativeOf;
}

/** What the harness knows of an entry. */
type LedgerFacts = Pick<FolderEntryView, "origin" | "dataset">;

/**
 * The dataset of each folder of the page, keyed by the absolute path: one read for the workspace, and one for each
 * source. A failed read gives none, because a list with no dataset is better than no list.
 */
async function readDatasets(
    entries: readonly FolderEntry[],
    root: string | null,
    places: ReadonlyMap<string, SourcePlace>,
    pool: Querier,
    analysisId: string,
    opts: FsRouteOpts,
): Promise<ReadonlyMap<string, FolderDataset>> {
    const folders = entries.filter((entry) => entry.kind === "folder");
    const reads = new Map<string, { owner: Parameters<typeof queryDatasets>[1]; absoluteOf: Map<string, string> }>();
    if (root !== null) reads.set("workspace", { owner: { kind: "analysis", analysisId }, absoluteOf: entriesBelow(folders, root) });
    for (const { path } of folders) {
        const place = places.get(path);
        if (place === undefined) continue;
        const read = reads.get(place.sourceId) ?? { owner: { kind: "index_root", indexRootId: place.sourceId }, absoluteOf: new Map<string, string>() };
        read.absoluteOf.set(place.path, path);
        reads.set(place.sourceId, read);
    }
    const found = new Map<string, FolderDataset>();
    await Promise.all(
        [...reads.values()]
            .filter(({ absoluteOf }) => absoluteOf.size > 0)
            .map(({ owner, absoluteOf }) =>
                opts.datasets(pool, owner, [...absoluteOf.keys()]).match(
                    (datasets) => {
                        for (const [path, dataset] of datasets) {
                            const absolute = absoluteOf.get(path);
                            if (absolute !== undefined) found.set(absolute, { ...dataset });
                        }
                    },
                    (cause) => {
                        getLogger("server").warn({ err: cause }, "could not read the datasets for the list of a folder");
                    },
                ),
            ),
    );
    return found;
}

/**
 * The step that wrote each entry of the page, from one ledger read for the page. The ledger keys a path relative to the
 * workspace root, thus an entry outside the root, or equal to it, has no origin and no key in the read. The map is keyed by
 * the absolute entry path. A failed read gives an empty map, because a list with no origin is better than no list.
 */
async function readOrigins(
    entries: readonly FolderEntry[],
    root: string,
    pool: Querier,
    analysisId: string,
    opts: FsRouteOpts,
): Promise<ReadonlyMap<string, FileOrigin>> {
    const relativeOf = entriesBelow(entries, root);
    if (relativeOf.size === 0) return new Map();
    return opts.artifactOrigins(pool, analysisId, [...relativeOf.keys()]).match(
        (rows) => {
            const origins = new Map<string, FileOrigin>();
            for (const row of rows) {
                const path = relativeOf.get(row.path);
                // An `input` row has no run and no step, thus it is no origin.
                if (path !== undefined && row.runId !== null && row.stepId !== null) origins.set(path, { runId: row.runId, stepId: row.stepId });
            }
            return origins;
        },
        (cause) => {
            getLogger("server").warn({ err: cause }, "could not read the origins of the files for the list of a folder");
            return new Map<string, FileOrigin>();
        },
    );
}

/**
 * The views of `entries` for one request: the facts, the item count, the input mark, the origin, and the dataset of each entry, in the
 * order of `entries`. The inputs and the workspace root of `analysisId` are read one time for the request, and the origins
 * with one ledger read for `entries`. The error channel holds the 500 response to send.
 */
async function enrichEntries(
    c: Context<ServerEnv>,
    boot: ServerBoot<PoolRuntime>,
    opts: FsRouteOpts,
    identity: ProcessIdentity | null,
    entries: readonly FolderEntry[],
    hidden: boolean,
): Promise<Result<FolderEntryView[], Response>> {
    const analysisId = filterValue(c.req.query("analysisId"));
    let places = new Map<string, SourcePlace>();
    let origins: Promise<ReadonlyMap<string, FileOrigin>> = Promise.resolve(new Map());
    let datasets: Promise<ReadonlyMap<string, FolderDataset>> = Promise.resolve(new Map());
    if (analysisId !== undefined) {
        const held = sourcePlacesOfAnalysis(
            analysisId,
            entries.map(({ path, kind }) => ({ path, isFile: kind === "file" })),
        );
        if (held.isErr()) return err(internalError(c, held.error, "read the items of the project"));
        places = held.value;

        const runtime = boot.runtime();
        if (runtime !== null) {
            const root = await locateWorkspaceReadRoot(analysisId);
            if (root.isErr()) return err(internalError(c, root.error, "locate the workspace folder"));
            if (root.value !== null) origins = readOrigins(entries, root.value.canonical, runtime.reads, analysisId, opts);
            datasets = readDatasets(entries, root.value?.canonical ?? null, places, runtime.reads, analysisId, opts);
        }
    }

    const list: ListContext = { identity, hidden, places, analysisId };
    const queue = new PQueue({ concurrency: ENTRY_READ_WIDTH });
    const [views, originOf, datasetOf] = await Promise.all([
        Promise.all(entries.map((entry) => queue.add(() => entryView(entry, list, opts)))),
        origins,
        datasets,
    ]);
    return ok(views.map((view): FolderEntryView => ({ ...view, origin: originOf.get(view.path) ?? null, dataset: datasetOf.get(view.path) ?? null })));
}

/** The `hidden` query value of the list and the search: absent is false. The error channel holds the 400 response to send. */
function hiddenOf(c: Context<ServerEnv>): Result<boolean, Response> {
    const hidden = c.req.query("hidden");
    if (hidden !== undefined && hidden !== "true" && hidden !== "false") {
        return err(
            apiError(c, "validation_error", "`hidden` must be `true` or `false`.", {
                formErrors: [],
                fieldErrors: { hidden: ["must be true or false"] },
            }),
        );
    }
    return ok(hidden === "true");
}

/** The response of `GET /read` for a file: no extra header, and the download flag is set per request. */
const READ_ROUTE_RESPONSE: FileResponseOpts = { download: false, headers: {}, notAFile };

/** The 400 for a path that is not a regular file. */
function notAFile(c: Context<ServerEnv>): Response {
    return apiError(c, "validation_error", "`path` must name a file.", { formErrors: [], fieldErrors: { path: ["The path is not a file."] } });
}

/**
 * `path` as an absolute path with each `.` and `..` segment removed as text. The error channel holds the 400 response to
 * send, which names `field`. Each route of a file reads its path here, thus the rule has one home.
 */
export function absolutePathFrom(c: Context<ServerEnv>, path: string | undefined, field = "path"): Result<string, Response> {
    // `node:fs` refuses a NUL byte with `ERR_INVALID_ARG_VALUE`, a fault of the request and not a read failure.
    if (path === undefined || !isAbsolute(path) || path.includes("\0")) {
        return err(
            apiError(c, "validation_error", `\`${field}\` must be an absolute path.`, {
                formErrors: [],
                fieldErrors: { [field]: ["The path must be absolute."] },
            }),
        );
    }
    // `resolve` removes each `..` segment as text, before `realpath` sees the path.
    return ok(resolve(path));
}

/** The `path` query value, read by {@link absolutePathFrom}. */
function absolutePathOf(c: Context<ServerEnv>): Result<string, Response> {
    return absolutePathFrom(c, c.req.query("path"));
}

/**
 * The real path and the kind of the entry that a body `path` names, for a pin, a recent file, or the parent of a new
 * folder. The error channel holds the response to send: 400 for a path that is not absolute, 404 `not_found` when no
 * entry exists, and 403 `forbidden` with the code of the operating system for each other failure. Two spellings of one
 * folder give one real path.
 */
async function locatePath(c: Context<ServerEnv>, path: string, field = "path"): Promise<Result<{ realPath: string; isDir: boolean }, Response>> {
    const absolute = absolutePathFrom(c, path, field);
    if (absolute.isErr()) return err(absolute.error);
    const located = await ResultAsync.fromPromise(
        realpath(absolute.value).then(async (realPath) => ({ realPath, isDir: (await stat(realPath)).isDirectory() })),
        (cause) => cause,
    );
    if (located.isErr()) {
        return err(ABSENT_CODES.has(errnoCode(located.error) ?? "") ? apiError(c, "not_found", "No entry at the path.") : unreadable(c, located.error));
    }
    return ok(located.value);
}

/** A view of an analysis shows this text to the person. It does not name the target, because the target is what the route refuses to give. */
const OUTSIDE_PROJECT_MESSAGE =
    "The path goes through a link that leads outside the project, and a script can make such a link. To see the target, open its folder directly.";

/** What limits an open: an analysis, and a folder. */
export type OpenScope = { readonly analysisId: string | undefined; readonly root: ReadRoot | null };

/**
 * The folder `within` of a request as a root, for the open of `path` as text in it. A request with more than one open resolves
 * the folder one time, because a script can replace it with a link between two opens.
 */
export async function readRootOf(c: Context<ServerEnv>, within: string | undefined, path: string): Promise<Result<ReadRoot | null, Response>> {
    if (within === undefined) return ok(null);
    // The text decides before the disk does, thus the answer for a path outside the folder does not tell whether it exists.
    if (!contains(within, path)) return err(apiError(c, "forbidden", FORBIDDEN_MESSAGE));
    return ok({ text: within, canonical: await canonicalPathAsync(within) });
}

/**
 * The open of `path` for a preview, a read, or a list. With an `analysisId`, a link that an agent can write must not lead outside
 * the project. With a `root` of {@link readRootOf}, the path must lead to that folder or below it. With one
 * of the two, the open refuses a link that comes into the path after this test. The caller owns the handle. The error channel holds the response to send.
 */
export async function openTarget(
    c: Context<ServerEnv>,
    opts: FileRouteOpts,
    path: string,
    { analysisId, root }: OpenScope,
    notAFile: (c: Context<ServerEnv>) => Response,
): Promise<Result<OpenedPath, Response>> {
    if (analysisId === undefined) {
        if (root === null) return openRealPath(c, opts, "unlimited", path, notAFile);
        return openRealPath(c, { ...opts, open: (real) => openWithNoLink(real, root.canonical) }, [root], path, notAFile);
    }
    const found = await analysisPathOf(analysisId, path);
    if (found.isErr()) {
        const { error } = found;
        if (error.type !== "io_failed") return err(internalError(c, error, "read the folders of the project"));
        return err(ABSENT_CODES.has(errnoCode(error.cause) ?? "") ? apiError(c, "not_found", "No file at the path.") : unreadable(c, error.cause));
    }
    if (found.value === null) return err(apiError(c, "not_found", `No analysis has the id ${analysisId}.`));
    if (found.value.type === "outside_project") {
        return err(apiError(c, "forbidden", OUTSIDE_PROJECT_MESSAGE, { code: "outside_project" }));
    }
    if (root !== null && !contains(root.canonical, found.value.path)) return err(apiError(c, "forbidden", FORBIDDEN_MESSAGE));
    return openPathWithNoLink(c, found.value.path, notAFile, root?.canonical);
}

/** How many entries of a folder the folder preview names. */
const FOLDER_PREVIEW_NAMES = 10;

// A fatal decoder throws a `TypeError` on a byte sequence that is not UTF-8. Stream mode holds back an incomplete
// character at the end, which a cut head always risks.
const decodeUtf8 = Result.fromThrowable(
    (bytes: Uint8Array, stream: boolean): string => new TextDecoder("utf-8", { fatal: true }).decode(bytes, { stream }),
    (cause) => cause,
);

function notAFileOrFolder(c: Context<ServerEnv>): Response {
    return apiError(c, "validation_error", "`path` must name a file or a folder.", {
        formErrors: [],
        fieldErrors: { path: ["The path is not a file or a folder."] },
    });
}

function folderChanged(c: Context<ServerEnv>): Response {
    return apiError(c, "forbidden", "The path is not the folder that the server opened.");
}

/** The count of the fields of a header line. A separator inside double quotes does not split a field. */
function countFields(header: string, separator: string): number {
    let fields = 1;
    let quoted = false;
    for (const ch of header) {
        if (ch === '"') quoted = !quoted;
        else if (ch === separator && !quoted) fields += 1;
    }
    return fields;
}

/** The index of the first line end in `text` from `start` that is outside double quotes, or -1 when there is none. */
function recordEnd(text: string, start: number): number {
    let quoted = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '"') quoted = !quoted;
        else if (!quoted && (ch === "\n" || ch === "\r")) return i;
    }
    return -1;
}

/** The count of the records in `text` from `start`. A line end inside double quotes does not end a record, and an empty last line is no record. */
function countRecords(text: string, start: number): number {
    let records = 0;
    let quoted = false;
    let inRecord = false;
    for (let i = start; i < text.length; i += 1) {
        const ch = text[i];
        if (ch === '"') {
            quoted = !quoted;
            inRecord = true;
        } else if (!quoted && (ch === "\n" || ch === "\r")) {
            if (ch === "\r" && text[i + 1] === "\n") i += 1;
            records += 1;
            inRecord = false;
        } else {
            inRecord = true;
        }
    }
    return inRecord ? records + 1 : records;
}

/**
 * The member for the head of a file that is not a figure. `cut` is true when the file is longer than the head. A NUL byte,
 * or a byte sequence that is not UTF-8, gives `card`. A table needs a full line in the head and a separator in the header.
 * A `.txt` text note is a table only by its content, because the name of a GEO count matrix and of a text note look the same.
 * A `.txt` file that a whole name makes code, for example `CMakeLists.txt`, stays code.
 */
function previewHead(name: string, head: Uint8Array, cut: boolean): TablePreview | TextPreview | CardPreview {
    const card: CardPreview = { kind: "card", format: extensionOf(name), mediaType: contentTypeOf(name) };
    if (head.includes(0)) return card;
    const decoded = decodeUtf8(head, cut);
    if (decoded.isErr()) return card;

    let text = decoded.value;
    // The end of a cut head is a line that the cut may have split, thus the text stops at the last line end. A head with no line end keeps its text.
    const lastLineEnd = Math.max(text.lastIndexOf("\n"), text.lastIndexOf("\r"));
    if (cut && lastLineEnd >= 0) text = text.slice(0, lastLineEnd + 1);

    const headerEnd = recordEnd(text, 0);
    const holdsFullLine = !cut || headerEnd >= 0;
    const kind = fileKindOf(name);
    if (holdsFullLine && (kind === "table" || (kind === "doc" && extensionOf(name) === "txt"))) {
        const header = headerEnd < 0 ? text : text.slice(0, headerEnd);
        const separator = header.includes("\t") ? "\t" : header.includes(",") ? "," : null;
        if (separator !== null) {
            const bodyStart = headerEnd < 0 ? text.length : text.startsWith("\r\n", headerEnd) ? headerEnd + 2 : headerEnd + 1;
            return {
                kind: "table",
                text,
                separator,
                columnCount: countFields(header, separator),
                rowCount: cut ? null : countRecords(text, bodyStart),
            };
        }
    }
    return { kind: "text", language: languageOf(name), code: text };
}

/** Insert `entry` in `names`, which is in the order of the folder list, and keep the first {@link FOLDER_PREVIEW_NAMES}. */
function keepFirstNames(names: FolderEntry[], entry: FolderEntry): void {
    const at = names.findIndex((kept) => compareEntries(kept, entry) > 0);
    if (at < 0) {
        if (names.length < FOLDER_PREVIEW_NAMES) names.push(entry);
        return;
    }
    names.splice(at, 0, entry);
    if (names.length > FOLDER_PREVIEW_NAMES) names.pop();
}

/** The refusal when `realPath` is no longer the folder that a handle opened, or `null` when it is. The handle must still be open, thus no new folder has its inode. */
export async function replacedFolder(c: Context<ServerEnv>, realPath: string, opened: BigIntStats): Promise<Response | null> {
    const after = await ResultAsync.fromPromise(lstat(realPath, { bigint: true }), (cause) => cause);
    if (after.isErr()) return unreadable(c, after.error);
    return after.value.isDirectory() && after.value.dev === opened.dev && after.value.ino === opened.ino ? null : folderChanged(c);
}

/**
 * The response of `respond` for the real path of the folder `path`, a list of an analysis. With an `analysisId`, a
 * link that an agent can write must not lead outside the project ({@link openTarget}), and the response goes out only when the
 * real path is still the opened folder after the read.
 */
async function withFolder(
    c: Context<ServerEnv>,
    opts: FsRouteOpts,
    path: string,
    respond: (canonical: string, folderId: string | undefined) => Promise<Response>,
): Promise<Response> {
    const analysisId = filterValue(c.req.query("analysisId"));
    if (analysisId === undefined) {
        const canonical = await ResultAsync.fromPromise(realpath(path), (cause) => readError(path, cause));
        return canonical.isErr() ? readErrorResponse(c, canonical.error) : respond(canonical.value, undefined);
    }
    const notAFolder = (): Response => readErrorResponse(c, { type: "not_folder", path, cause: null });
    const opened = await openTarget(c, opts, path, { analysisId, root: null }, notAFolder);
    if (opened.isErr()) return opened.error;
    const { handle, realPath } = opened.value;
    try {
        const stats = await ResultAsync.fromPromise(handle.stat({ bigint: true }), (cause) => cause);
        if (stats.isErr()) return unreadable(c, stats.error);
        if (!stats.value.isDirectory()) return notAFolder();
        // The checked path keeps the letter case of the request. The spelling of the disk is the real path of the folder.
        const canonical = await ResultAsync.fromPromise(realpath(realPath), (cause) => readError(path, cause));
        if (canonical.isErr()) return readErrorResponse(c, canonical.error);
        // A link that comes into the path between the open and here makes `realpath` resolve to a different folder. The
        // test before `respond` refuses it, thus no read runs on the other folder, and the test after it refuses a folder
        // that moved during the read.
        const before = await replacedFolder(c, canonical.value, stats.value);
        if (before !== null) return before;
        const response = await respond(canonical.value, `${stats.value.dev}:${stats.value.ino}`);
        const after = await replacedFolder(c, canonical.value, stats.value);
        return after ?? response;
    } finally {
        await closeHandle(handle);
    }
}
/**
 * The folder member from one streamed read of the real path. The read is by path, because Node has no folder read through an open
 * handle, thus {@link replacedFolder} tests the path after the read.
 */
async function previewFolder(c: Context<ServerEnv>, realPath: string, opened: BigIntStats): Promise<Response> {
    const counts = new Map<FileKind | "folder", number>();
    const first: FolderEntry[] = [];
    const scanned = await scanFolder(realPath, false, (entry) => {
        const kind = entry.kind === "folder" ? "folder" : fileKindOf(entry.name);
        if (kind !== null) counts.set(kind, (counts.get(kind) ?? 0) + 1);
        keepFirstNames(first, entry);
    });
    // The handle opened a folder, thus a path that is not a folder now is a different entry.
    if (scanned.isErr()) return scanned.error.type === "not_folder" ? folderChanged(c) : readErrorResponse(c, scanned.error);

    const replaced = await replacedFolder(c, realPath, opened);
    if (replaced !== null) return replaced;

    const kinds: FolderPreview["kinds"] = [];
    for (const kind of ["folder", ...FILE_KINDS] as const) {
        const count = counts.get(kind) ?? 0;
        if (count > 0) kinds.push({ kind, count });
    }
    const body: FolderPreview = {
        kind: "folder",
        items: scanned.value,
        kinds,
        names: first.map((entry) => ({ name: entry.name, dir: entry.kind === "folder", kind: entry.kind === "folder" ? null : fileKindOf(entry.name) })),
    };
    return c.json(body satisfies FilePreview);
}

/**
 * Read up to `limit + 1` bytes from the start of the file, in a loop that ends at the end of the file. A count above
 * `limit` means that the file is longer than the head, and the extra byte is dropped.
 */
function readHead(handle: OpenFile, limit: number): ResultAsync<{ head: Uint8Array; cut: boolean }, unknown> {
    return ResultAsync.fromPromise(
        (async () => {
            const buffer = Buffer.alloc(limit + 1);
            let filled = 0;
            while (filled < buffer.length) {
                const { bytesRead } = await handle.read(buffer, filled, buffer.length - filled, filled);
                if (bytesRead === 0) break;
                filled += bytesRead;
            }
            return { head: buffer.subarray(0, Math.min(filled, limit)), cut: filled > limit };
        })(),
        (cause) => cause,
    );
}

/** The response for an open path. The caller owns the handle and closes it after this function. */
async function previewOpened(c: Context<ServerEnv>, opts: FsRouteOpts, handle: OpenFile, realPath: string): Promise<Response> {
    const stats = await ResultAsync.fromPromise(handle.stat({ bigint: true }), (cause) => cause);
    if (stats.isErr()) return unreadable(c, stats.error);
    if (stats.value.isDirectory()) return previewFolder(c, realPath, stats.value);
    if (!stats.value.isFile()) return notAFileOrFolder(c);

    // The name of the real path gives the kind, because the preview describes the file that it read.
    const name = basename(realPath);
    if (fileKindOf(name) === "figure") {
        const body: FilePreview = { kind: "figure", src: `/api/v1/fs/read?path=${encodeURIComponent(realPath)}`, alt: name };
        return c.json(body);
    }
    const read = await readHead(handle, opts.previewBytes);
    if (read.isErr()) return unreadable(c, read.error);
    return c.json(previewHead(name, read.value.head, read.value.cut) satisfies FilePreview);
}

function readErrorResponse(c: Parameters<typeof apiError>[0], error: FolderReadError): Response {
    switch (error.type) {
        case "absent":
            return apiError(c, "not_found", `No folder at ${error.path}.`);
        case "not_folder":
            return apiError(c, "validation_error", "`path` must name a folder.", { formErrors: [], fieldErrors: { path: ["The path is not a folder."] } });
        case "unreadable": {
            const reason = messageOf(error.cause);
            return apiError(c, "forbidden", `The server cannot read the folder ${error.path}: ${reason}`, { code: errnoCode(error.cause) });
        }
        default: {
            const unhandled: never = error.type;
            throw new Error(`unhandled folder read error: ${String(unhandled)}`);
        }
    }
}

const addPinBody = z.object({ path: z.string(), label: z.string().optional() }) satisfies z.ZodType<AddPinRequest>;

const makeFolderBody = z.object({ parent: z.string(), name: z.string() }) satisfies z.ZodType<MakeFolderRequest>;

/** The most bytes of one name on the file systems of each supported platform (`NAME_MAX` of APFS, ext4, and NTFS). */
const NAME_MAX_BYTES = 255;

/**
 * The trimmed `name` of a new folder when it is one path segment. The error channel holds the 400 response to send. A
 * separator or a NUL byte would make a path of more than one segment, or a path that `node:fs` refuses.
 */
function folderNameOf(c: Context<ServerEnv>, name: string): Result<string, Response> {
    const trimmed = name.trim();
    const fault =
        trimmed === "" || trimmed === "." || trimmed === ".."
            ? "must name one folder"
            : trimmed.includes("/") || trimmed.includes("\\") || trimmed.includes("\0")
              ? "must not hold `/`, `\\`, or a NUL byte"
              : Buffer.byteLength(trimmed, "utf8") > NAME_MAX_BYTES
                ? `must be at most ${NAME_MAX_BYTES} bytes`
                : null;
    if (fault === null) return ok(trimmed);
    return err(apiError(c, "validation_error", `\`name\` ${fault}.`, { formErrors: [], fieldErrors: { name: [fault] } }));
}

/**
 * The response for a failed `mkdir` of `path`. `EEXIST` is an entry of the name, and `ENOTDIR` a parent that a file
 * replaced after the locate. Each other failure gives 403 `forbidden` with the code, as a folder that the list cannot read.
 */
function makeFolderError(c: Context<ServerEnv>, path: string, cause: unknown): Response {
    switch (errnoCode(cause)) {
        case "EEXIST":
            return apiError(c, "conflict", `An entry exists at ${path}.`);
        case "ENOTDIR":
            return apiError(c, "conflict", "`parent` must name a folder.");
        case "ENOENT":
            return apiError(c, "not_found", "No folder at the parent path.");
        default:
            return apiError(c, "forbidden", `The server cannot make the folder ${path}: ${messageOf(cause)}`, { code: errnoCode(cause) });
    }
}

const recordRecentBody = z.object({ path: z.string(), analysisId: z.string().optional() }) satisfies z.ZodType<RecordRecentRequest>;

function pinView(pin: PickerPin, absolutePath: string | null): PinView {
    return {
        id: pin.id,
        createdAt: new Date(pin.createdAt).toISOString(),
        updatedAt: new Date(pin.updatedAt).toISOString(),
        path: pin.path,
        label: pin.label,
        isDir: pin.isDir,
        absolutePath,
    };
}

/**
 * The entry at a stored path from one `lstat`, or `null` when no entry exists at the path now. An `lstat` that fails for a
 * different reason keeps the entry, with the type of the stored `isDir`, because the person can still open the file.
 */
async function entryAt(path: string, isDir: boolean): Promise<FolderEntry | null> {
    const name = basename(path);
    const stats = await ResultAsync.fromPromise(lstat(path), (cause) => cause);
    if (stats.isErr()) {
        if (ABSENT_CODES.has(errnoCode(stats.error) ?? "")) return null;
        return { name, path, kind: isDir ? "folder" : "file", hidden: name.startsWith(".") };
    }
    const kind = stats.value.isDirectory() ? "folder" : stats.value.isSymbolicLink() ? "symlink" : "file";
    return { name, path, kind, hidden: name.startsWith(".") };
}

/** The real path of `path` when it leads to a folder, and `null` for each other outcome. */
async function folderRealPath(path: string): Promise<string | null> {
    return ResultAsync.fromPromise(
        realpath(path).then(async (real) => ((await stat(real)).isDirectory() ? real : null)),
        (cause) => cause,
    ).unwrapOr(null);
}

/** The label of a place from its path: the name of the last segment, or the path itself for a root. */
function placeLabel(path: string): string {
    return basename(path) || path;
}

/**
 * The first `limit` distinct non-null results of `probe` over `items`, in the order of `items`. It probes one fixed-width
 * chunk at a time and stops at the first chunk that fills `limit`, thus a long list costs only what the answer needs. The
 * probes of a chunk settle in any order, but the fold reads them in the order of `items`. As a result, when two items give
 * the same `keyOf` value, the first item wins, and a duplicate does not count against `limit`.
 */
async function firstProbed<T, R>(items: readonly T[], limit: number, probe: (item: T) => Promise<R | null>, keyOf: (result: R) => string): Promise<R[]> {
    const found: R[] = [];
    const keys = new Set<string>();
    for (let at = 0; at < items.length && found.length < limit; at += ENTRY_READ_WIDTH) {
        const probed = await Promise.all(items.slice(at, at + ENTRY_READ_WIDTH).map(probe));
        for (const result of probed) {
            if (result === null || found.length >= limit) continue;
            const key = keyOf(result);
            if (keys.has(key)) continue;
            keys.add(key);
            found.push(result);
        }
    }
    return found;
}

/** The `analysis` section: the workspace, the sources of its project, and the runs with their steps. The error channel holds the 500 response. */
async function analysisPlaces(
    c: Context<ServerEnv>,
    boot: ServerBoot<PoolRuntime>,
    opts: FsRouteOpts,
    identity: ProcessIdentity | null,
    analysisId: string,
): Promise<Result<PlaceItem[], Response>> {
    const analysis = getAnalysis(analysisId);
    if (analysis.isErr()) return err(internalError(c, analysis.error, "read the analysis"));
    const root = await locateWorkspaceReadRoot(analysisId);
    if (root.isErr()) return err(internalError(c, root.error, "locate the workspace folder"));
    const listed = analysis.value === null ? ok({ items: [], total: 0 }) : listItems(analysis.value.projectId, { limit: PLACE_ITEMS_CAP, offset: 0 });
    if (listed.isErr()) return err(internalError(c, listed.error, "read the items of the project"));
    const refs = listed.value.items.map((row) => row.item);

    const items: PlaceItem[] = [];
    const workspace = root.value;
    if (workspace !== null && analysis.value !== null && (await folderRealPath(workspace.canonical)) !== null) {
        items.push({ kind: "workspace", label: analysis.value.name, path: workspace.canonical });
    }

    const queue = new PQueue({ concurrency: ENTRY_READ_WIDTH });
    const probed = await Promise.all(refs.map((item) => queue.add(() => entryAt(item.path, item.isDir))));
    const entries = probed.filter((entry) => entry !== null);

    const runtime = boot.runtime();
    // One ledger read for the runs, started with the origins read, and one origins read for all entries.
    const origins =
        runtime !== null && workspace !== null
            ? readOrigins(entries, workspace.canonical, runtime.reads, analysisId, opts)
            : Promise.resolve(new Map<string, FileOrigin>());
    const held =
        analysis.value === null
            ? ok(new Map<string, SourcePlace>())
            : sourcePlacesOf(
                  analysis.value.projectId,
                  refs.map(({ path, isDir }) => ({ path, isFile: !isDir })),
              );
    if (held.isErr()) return err(internalError(c, held.error, "read the items of the project"));
    const places = held.value;
    const datasets =
        runtime === null ? new Map<string, FolderDataset>() : readDatasets(entries, workspace?.canonical ?? null, places, runtime.reads, analysisId, opts);
    const runs =
        runtime !== null && workspace !== null
            ? await opts.listRuns(runtime.reads, analysisId, { limit: PLACE_RUNS_CAP }).match(
                  (rows) => rows,
                  (cause) => {
                      getLogger("server").warn({ err: cause }, "could not read the runs for the places of the picker");
                      return [];
                  },
              )
            : [];

    const list: ListContext = { identity, hidden: false, places, analysisId };
    const [views, originOf, datasetOf, runPlaces] = await Promise.all([
        Promise.all(entries.map((entry) => queue.add(() => entryView(entry, list, opts)))),
        origins,
        datasets,
        workspace === null ? [] : runPlacesOf(workspace.canonical, runs, queue),
    ]);
    items.push({
        kind: "sources",
        label: "Local files",
        count: listed.value.total,
        entries: views.map((view): FolderEntryView => ({ ...view, origin: originOf.get(view.path) ?? null, dataset: datasetOf.get(view.path) ?? null })),
    });
    items.push(...runPlaces);
    return ok(items);
}

/** A `run` item for each run whose folder exists, each followed by the `step` items of its folders. The queue bounds the folder reads. */
async function runPlacesOf(root: string, runs: readonly RunPlaceRow[], queue: PQueue): Promise<PlaceItem[]> {
    const read = await Promise.all(runs.map((run) => queue.add(() => readFolder(join(root, "runs", run.runId), false).unwrapOr(null))));
    const items: PlaceItem[] = [];
    for (const [index, folder] of read.entries()) {
        const run = runs[index];
        if (run === undefined || folder === null) continue;
        items.push({ kind: "run", label: run.runId, path: folder.path });
        for (const step of folder.entries.filter((entry) => entry.kind === "folder").slice(0, PLACE_STEPS_CAP)) {
            items.push({ kind: "step", label: step.name, path: step.path });
        }
    }
    return items;
}

/** The `favorites` section: the first pins, each resolved in a queue of fixed width. */
async function favoritePlaces(c: Context<ServerEnv>): Promise<Result<PlaceItem[], Response>> {
    const read = listPins({ limit: PLACE_PINS_CAP, offset: 0 });
    if (read.isErr()) return err(internalError(c, read.error, "list the pins"));
    const queue = new PQueue({ concurrency: ENTRY_READ_WIDTH });
    const items = await Promise.all(
        read.value.items.map((pin) =>
            queue.add(async (): Promise<PinPlace> => {
                const resolved = await ResultAsync.fromPromise(realpath(pin.path), (cause) => cause).unwrapOr(null);
                return { kind: "pin", label: pin.label ?? placeLabel(pin.path), path: resolved ?? pin.path, pinId: pin.id, lost: resolved === null };
            }),
        ),
    );
    return ok(items);
}

/** The `locations` section: the home folder, and each of its standard folders that exists. */
async function locationPlaces(opts: FsRouteOpts): Promise<PlaceItem[]> {
    const home = await canonicalPathAsync(opts.homedir());
    const standard = await Promise.all(
        HOME_PLACES.map(async ({ kind, name }): Promise<PlaceItem | null> => {
            const real = await folderRealPath(join(home, name));
            return real === null ? null : { kind, label: name, path: real };
        }),
    );
    return [{ kind: "home", label: placeLabel(home), path: home }, ...standard.filter((item) => item !== null)];
}

/** The `otherAnalyses` section, from one page read. The cached anchor path gives each workspace path, thus no query runs for each analysis. */
async function otherAnalysisPlaces(c: Context<ServerEnv>, analysisId: string | undefined): Promise<Result<PlaceItem[], Response>> {
    const page = listAnalysisPage({ projectId: null, sort: "activity", limit: PLACE_ANALYSES_CAP + 1, offset: 0 });
    if (page.isErr()) return err(internalError(c, page.error, "list the analyses"));
    const others = page.value.items.filter(({ analysis }) => analysis.id !== analysisId).slice(0, PLACE_ANALYSES_CAP);
    const queue = new PQueue({ concurrency: ENTRY_READ_WIDTH });
    const items = await Promise.all(
        others.map(({ analysis, anchorPath }) =>
            queue.add(async (): Promise<PlaceItem | null> => {
                if (anchorPath === null) return null;
                const real = await folderRealPath(join(anchorPath, defaultOutputSubdir(analysis.slug)));
                return real === null ? null : { kind: "analysis", label: analysis.name, path: real };
            }),
        ),
    );
    return ok(items.filter((item) => item !== null));
}

/** The label of a drive: the drive letter with its colon, or the name of the volume folder. */
function driveLabel(path: string): string {
    const stripped = trimTrailing(path, "\\/");
    return stripped.length === 2 && stripped.endsWith(":") && consistsOf(stripped.slice(0, 1), ASCII_LOWERCASE + ASCII_UPPERCASE)
        ? stripped
        : placeLabel(stripped);
}

/**
 * The `drives` section: the mounted volumes of the roots, in name order, at most {@link PLACE_DRIVES_CAP}. A candidate gives
 * an item when its real path is a folder and is not `/`, which drops the link of a volume to the system root.
 */
async function drivePlaces(opts: FsRouteOpts): Promise<PlaceItem[]> {
    const candidates: string[] = [];
    for (const root of opts.volumeRoots()) {
        if (root.kind === "volume") {
            candidates.push(root.path);
            continue;
        }
        // An absent root gives no candidate.
        const folder = await readFolder(root.path, false).unwrapOr(null);
        if (folder !== null) candidates.push(...folder.entries.map((entry) => entry.path));
    }
    const byName = candidates.map((path) => ({ path, label: driveLabel(path) })).sort((a, b) => (a.label < b.label ? -1 : a.label > b.label ? 1 : 0));
    // Two roots can lead to one volume. The fold of `firstProbed` drops the later candidate by real path, in name order.
    return firstProbed(
        byName,
        PLACE_DRIVES_CAP,
        async (candidate): Promise<FolderPlace | null> => {
            const real = await folderRealPath(candidate.path);
            return real === null || real === "/" ? null : { kind: "drive", label: candidate.label, path: real };
        },
        (item) => item.path,
    );
}

/**
 * The file system routes under `/api/v1/fs`: the home folder, the entries of one folder, a name search under one folder, the
 * bytes of one file, the preview of one file or folder, and the pins (`/pins`), the recent files (`/recents`), and the
 * places (`/places`) of the picker, and the new folder of the picker (`POST /folders`).
 * They read each path of the machine with no root limit, except that a preview, a read, or a list of an analysis follows no link
 * of an agent out of the project, and that a read with `within` stays in the folder that the client names. The only writes are the rows of the pins and of the recent
 * files, and one new empty folder: it cannot change or remove data. The list, the recent-file read, and the places read use the harness runtime for the `origin` of their entries, and
 * the places read also for the runs, only when the boot is ready. Before that each `origin` is `null`, the places give no
 * run, and each route still answers.
 */
export function fsRoutes(boot: ServerBoot<PoolRuntime>, opts: FsRouteOpts = DEFAULT_FS_ROUTE_OPTS): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();
    // A process cannot change its own ids, thus one read serves each request.
    const identity = processIdentity();

    // One cache for the routes: each keystroke of a picker reads the index that its first search built.
    const searchCache = createSearchIndexCache(opts.search, opts.now, opts.spawnWalk);
    opts.onSearchCache?.(searchCache);

    routes.use("*", analysisQueryGuard(opts));

    routes.get("/home", async (c) => {
        const body: HomeFolder = { path: await canonicalPathAsync(opts.homedir()) };
        return c.json(body);
    });

    routes.get("/list", async (c) => {
        const path = absolutePathOf(c);
        if (path.isErr()) return path.error;
        const hidden = hiddenOf(c);
        if (hidden.isErr()) return hidden.error;
        // A read on a slow mount can run for longer than 10 s.
        holdConnection(c);
        return withFolder(c, opts, path.value, async (canonical) => {
            // With a prefix, the read keeps the hidden names, because only a prefix that starts with a dot can select one.
            const namePrefix = filterValue(c.req.query("namePrefix"))?.toLowerCase();
            const folder = await readFolder(canonical, hidden.value || namePrefix !== undefined);
            if (folder.isErr()) return readErrorResponse(c, folder.error);

            const { path: resolved, entries: read } = folder.value;
            const entries = namePrefix === undefined ? read : read.filter((entry) => entry.name.toLowerCase().startsWith(namePrefix));
            const page = parsePage(c.req.query("page"), c.req.query("perPage"));
            const pageEntries = entries.slice(page.page * page.perPage, (page.page + 1) * page.perPage);

            const [items, readable] = await Promise.all([
                enrichEntries(c, boot, opts, identity, pageEntries, hidden.value),
                statResultAsync(resolved, "fsRoutes:folderStat").match(
                    (stats) => (identity ? isReadableBy(stats, identity) : null),
                    () => null,
                ),
            ]);
            if (items.isErr()) return items.error;
            const facts: FolderFacts = { path: resolved, readable };
            const body: FolderList = { ...listEnvelope("entries", items.value, entries.length, page), folder: facts };
            return c.json(body);
        });
    });

    // The walk takes no signal of the request: a picker aborts its request at each keystroke, and the next keystroke reads
    // the same index. A walk ends at a cap, at the end of the scope, or at an eviction.
    routes.get("/search", async (c) => {
        const path = absolutePathOf(c);
        if (path.isErr()) return path.error;
        const hidden = hiddenOf(c);
        if (hidden.isErr()) return hidden.error;
        const query = filterValue(c.req.query("q")) ?? "";
        const limit = parseCount(c.req.query("limit"), SEARCH_DEFAULT_LIMIT, SEARCH_MAX_LIMIT);
        // A walk on a slow mount can run for longer than 10 s before its first answer.
        holdConnection(c);
        return withFolder(c, opts, path.value, async (canonical, folderId) => {
            const found = await searchCache.search(canonical, hidden.value, query, limit, folderId);
            if (found.isErr())
                return found.error.type === "spawn_failed"
                    ? internalError(c, found.error.cause, "start the walk of the search")
                    : readErrorResponse(c, found.error);

            const { hits, truncated } = found.value;
            const views = await enrichEntries(
                c,
                boot,
                opts,
                identity,
                hits.map((hit) => hit.entry),
                hidden.value,
            );
            if (views.isErr()) return views.error;
            // `enrichEntries` gives one view for each entry, in the order of the entries, thus index `k` holds a view.
            const items = hits.map((hit, k): FsSearchHit => ({ entry: present(views.value[k], "the view of a search hit"), subpath: hit.subpath }));
            const body: FsSearch = { hits: items, truncated };
            return c.json(body);
        });
    });

    routes.get("/read", async (c) => {
        const path = absolutePathOf(c);
        if (path.isErr()) return path.error;
        const download = c.req.query("download");
        if (download !== undefined && download !== "1") {
            return apiError(c, "validation_error", "`download` is 1 or absent.", { formErrors: [], fieldErrors: { download: ["must be 1"] } });
        }
        // An empty `within` is an error and not an absent one: a client that sends it asks for a limit.
        const withinQuery = c.req.query("within");
        const within = withinQuery === undefined ? ok(undefined) : absolutePathFrom(c, withinQuery, "within");
        if (within.isErr()) return within.error;
        // The real path of a file on a hung mount can take more than 10 s.
        holdConnection(c);
        const root = await readRootOf(c, within.value, path.value);
        if (root.isErr()) return root.error;
        const opened = await openTarget(c, opts, path.value, { analysisId: filterValue(c.req.query("analysisId")), root: root.value }, notAFile);
        if (opened.isErr()) return opened.error;
        return serveHandle(c, opts, opened.value.handle, path.value, { ...READ_ROUTE_RESPONSE, download: download === "1" });
    });

    routes.get("/preview", async (c) => {
        const path = absolutePathOf(c);
        if (path.isErr()) return path.error;
        // The real path of a file on a hung mount can take more than 10 s.
        holdConnection(c);
        const opened = await openTarget(c, opts, path.value, { analysisId: filterValue(c.req.query("analysisId")), root: null }, notAFileOrFolder);
        if (opened.isErr()) return opened.error;
        try {
            return await previewOpened(c, opts, opened.value.handle, opened.value.realPath);
        } finally {
            await closeHandle(opened.value.handle);
        }
    });

    routes.get("/places", async (c) => {
        // The reads of the places can wait on a slow mount for longer than 10 s.
        holdConnection(c);
        const analysisId = filterValue(c.req.query("analysisId"));
        const [analysis, favorites, locations, others, drives] = await Promise.all([
            analysisId === undefined ? Promise.resolve(null) : analysisPlaces(c, boot, opts, identity, analysisId),
            favoritePlaces(c),
            locationPlaces(opts),
            otherAnalysisPlaces(c, analysisId),
            drivePlaces(opts),
        ]);
        if (analysis !== null && analysis.isErr()) return analysis.error;
        if (favorites.isErr()) return favorites.error;
        if (others.isErr()) return others.error;
        const sections: PlaceSection[] = [
            ...(analysis === null || analysis.isErr() ? [] : [{ id: "analysis" as const, items: analysis.value }]),
            { id: "favorites", items: favorites.value },
            { id: "locations", items: locations },
            { id: "otherAnalyses", items: others.value },
            { id: "drives", items: drives },
        ];
        return c.json({ sections } satisfies Places);
    });

    routes.get("/pins", async (c) => {
        // The real path of a pin on a hung mount can take more than 10 s.
        holdConnection(c);
        const page = parsePage(c.req.query("page"), c.req.query("perPage"));
        const read = listPins({ limit: page.perPage, offset: page.page * page.perPage });
        if (read.isErr()) return internalError(c, read.error, "list the pins");

        // A failure of any kind means that the server cannot locate the path, and the pin stays in the list as lost.
        const queue = new PQueue({ concurrency: ENTRY_READ_WIDTH });
        const pins = await Promise.all(
            read.value.items.map((pin) =>
                queue.add(async () => pinView(pin, await ResultAsync.fromPromise(realpath(pin.path), (cause) => cause).unwrapOr(null))),
            ),
        );
        const body: PinList = listEnvelope("pins", pins, read.value.total, page);
        return c.json(body);
    });

    routes.post("/pins", async (c) => {
        const body = await readBody(c, addPinBody);
        if (body.isErr()) return body.error;
        let label: string | null = null;
        if (body.value.label !== undefined) {
            const trimmed = str256(body.value.label);
            if (trimmed.isOk()) label = trimmed.value;
            else if (trimmed.error === "too_long") {
                return apiError(c, "validation_error", "`label` must be at most 256 characters.", {
                    formErrors: [],
                    fieldErrors: { label: ["must be at most 256 characters"] },
                });
            }
        }
        const located = await locatePath(c, body.value.path);
        if (located.isErr()) return located.error;
        return addPin({ path: located.value.realPath, label, isDir: located.value.isDir }).match(
            ({ pin, created }) => c.json(pinView(pin, pin.path), created ? 201 : 200),
            (e) => internalError(c, e, "add the pin"),
        );
    });

    routes.delete("/pins/:id", (c) =>
        removePin(c.req.param("id")).match(
            (changed) => (changed === 0 ? apiError(c, "not_found", "Pin not found.") : c.json({ deleted: true } satisfies DeletePinResponse)),
            (e) => internalError(c, e, "remove the pin"),
        ),
    );

    // No `recursive`: a missing parent is a 404, and an existing entry of the name is a 409 that keeps the entry.
    routes.post("/folders", async (c) => {
        const body = await readBody(c, makeFolderBody);
        if (body.isErr()) return body.error;
        const name = folderNameOf(c, body.value.name);
        if (name.isErr()) return name.error;
        const parent = await locatePath(c, body.value.parent, "parent");
        if (parent.isErr()) return parent.error;
        if (!parent.value.isDir) return apiError(c, "conflict", "`parent` must name a folder.");

        const path = join(parent.value.realPath, name.value);
        const made = await ResultAsync.fromPromise(mkdir(path), (cause) => cause);
        if (made.isErr()) return makeFolderError(c, path, made.error);
        const entry: FolderEntry = { name: name.value, path, kind: "folder", hidden: name.value.startsWith(".") };
        const list: ListContext = { identity, hidden: false, places: new Map() };
        return c.json({ ...(await entryView(entry, list, opts)), origin: null, dataset: null } satisfies FolderEntryView, 201);
    });

    routes.post("/recents", async (c) => {
        const body = await readBody(c, recordRecentBody);
        if (body.isErr()) return body.error;
        const located = await locatePath(c, body.value.path);
        if (located.isErr()) return located.error;
        // The query guard does not see a body value, thus the same steps run here, before the write.
        const analysisId = filterValue(body.value.analysisId);
        if (analysisId !== undefined) {
            const blocked = guardAnalysisId(c, analysisId, opts);
            if (blocked !== null) return blocked;
        }
        return recordRecentFile({ path: located.value.realPath, isDir: located.value.isDir, analysisId: analysisId ?? null, cap: RECENT_FILES_CAP }).match(
            () => c.json({ recorded: true } satisfies RecordRecentResponse),
            // The analysis can go between the guard and the write. The foreign key then refuses the row.
            (e) =>
                e.type === "constraint_violation" && e.constraint === "foreign_key"
                    ? apiError(c, "not_found", `No analysis has the id ${analysisId ?? ""}.`)
                    : internalError(c, e, "record the recent file"),
        );
    });

    routes.get("/recents", async (c) => {
        // An `lstat` on a hung mount can take more than 10 s.
        holdConnection(c);
        const analysisId = filterValue(c.req.query("analysisId"));
        const limit = parseCount(c.req.query("limit"), RECENT_FILES_DEFAULT_LIMIT, RECENT_FILES_CAP);
        const rows = listRecentFiles({ analysisId: analysisId ?? null, limit: RECENT_FILES_CAP });
        if (rows.isErr()) return internalError(c, rows.error, "list the recent files");

        // Each chunk is one fixed-width read of the disk. The loop stops at the first chunk that fills `limit`.
        const entries: FolderEntry[] = [];
        for (let at = 0; at < rows.value.length && entries.length < limit; at += ENTRY_READ_WIDTH) {
            const chunk = rows.value.slice(at, at + ENTRY_READ_WIDTH);
            const probed = await Promise.all(chunk.map((row) => entryAt(row.path, row.isDir)));
            for (const entry of probed) {
                if (entries.length >= limit) break;
                // A missing path keeps its row: an unmounted volume comes back, and only the cap of a post removes a row.
                if (entry !== null) entries.push(entry);
            }
        }

        const views = await enrichEntries(c, boot, opts, identity, entries, false);
        if (views.isErr()) return views.error;
        const body: RecentFiles = { entries: views.value };
        return c.json(body);
    });

    return routes;
}
