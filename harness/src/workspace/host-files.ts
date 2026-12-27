/**
 * The files that the host reads for a session: one port to list a folder and to read ranges of files at a version.
 *
 * `ReadAccess` decides each path before it calls the port, thus the host never sees a path that the session cannot read.
 * The host decides where the bytes are, on a disk or in a storage, and no caller knows it. The path of a file does not
 * change when its place changes.
 *
 * A step folder of the own tree has one place: the disk while its folder is there, and the storage after that. A folder
 * above the step folders, for example `runs/{runId}`, can thus have entries in two places. The host merges them, and for
 * a step folder that the disk has, only the entries of the disk count. A folder that is in the two places is one entry.
 * A file of the run folder itself, for example `synthesis.json`, and a file below `imports/` each have a place of their
 * own: the disk while it holds the file, and the storage after that.
 */

import type { ResultAsync } from "neverthrow";

import type { FsError } from "../lib/fs-result.js";
import type { ViewSession } from "./project-view.js";

/** The tree of a path: `own` is the tree of the scope of the session. */
export type ReadRoot =
    | { readonly kind: "own" }
    | { readonly kind: "index_root"; readonly indexRootId: string }
    | { readonly kind: "sibling"; readonly analysisId: string };

/** The most entries of one page of a listing: files and folders together. */
export const MAX_LIST_PAGE = 1000;

/** The most ranges of one `read`. */
export const MAX_RANGES = 100;

/** The most bytes that the ranges of one `read` ask for together. The host can hold them all in memory. */
export const MAX_READ_BYTES = 64 * 1024 * 1024;

/** The most paths of one `fileKeysOf`. */
export const MAX_KEY_PATHS = 100;

/** The most keys of one `findGoneKeys`. */
export const MAX_GONE_KEYS = 1000;

/** A file at one version. The path is below its root. */
export type FileAtVersion = {
    readonly path: string;
    /** Opaque, and compared for equality only. Two different contents of one path never have one version. */
    readonly version: string;
    readonly size: number;
};

export type ListedFile = FileAtVersion & {
    /** ISO 8601. A writer can set it, for example a copy that keeps the time of its source. */
    readonly modifiedAt: string;
    /**
     * Which file the path holds: an opaque text of 1 to 200 characters that stays when the host moves the file to another
     * path, also in another index root. `null` says nothing.
     */
    readonly fileKey: string | null;
};

export type FolderQuery = {
    readonly root: ReadRoot;
    /** Below the root, `""` for the root itself. */
    readonly path: string;
    /** True: each file below the folder, and no folder in the answer. */
    readonly recursive: boolean;
    /** The `nextCursor` of the page before for the same query, `null` for the first page. */
    readonly cursor: string | null;
    /** From 1 to {@link MAX_LIST_PAGE}. */
    readonly pageSize: number;
};

/**
 * One page of a folder. An absent folder and an empty folder give the same answer, because a storage has no folders: no
 * entry and no cursor. A page can have no entry and still have a cursor.
 *
 * The recursive listing of a whole index root is the exception: the harness reads a file that no page names as gone. A
 * host that can tell gives `refused` when the root is not there, for example because it is not mounted, or when the entry
 * that the page starts at is not there any more.
 *
 * The pages of a folder that does not change give each entry exactly one time, also when a step folder goes from the disk
 * to the storage between two pages. Thus a cursor of a merged folder must hold which folders the disk gave, and where the
 * storage continues in a folder that left the disk before its end. The entries have no promised order: the caller sorts
 * them.
 */
export type FolderPage = {
    readonly kind: "ok";
    readonly files: readonly ListedFile[];
    /** The paths of the direct folders, below the root. */
    readonly folders: readonly string[];
    readonly nextCursor: string | null;
};

/**
 * The host does not serve the path to this session, for example because a link leaves the root, or because the project
 * does not mount the index root any more. The harness reads it as out of scope.
 */
export type Refused = { readonly kind: "refused" };

/** `start + length` is at most the size of the file, and `length` is at least 1. */
export type FileRange = { readonly file: FileAtVersion; readonly start: number; readonly length: number };

export type RangeOutcome =
    /** Exactly `length` bytes of that version. */
    | { readonly kind: "ok"; readonly bytes: Uint8Array }
    /** The path holds another version, and the host cannot give the bytes of the asked one. */
    | { readonly kind: "changed" }
    | { readonly kind: "absent" }
    | Refused
    | { readonly kind: "failed"; readonly error: FsError };

/** `none`: the host has no key of the file, and when it was asked to make one, it has no such file. `busy`: another operation holds the path now. */
export type FileKeyAnswer = { readonly status: "key"; readonly fileKey: string } | { readonly status: "none" } | { readonly status: "busy" };

export type FileKeysOutcome = { readonly kind: "ok"; readonly files: readonly FileKeyAnswer[] } | Refused;

export type HostFiles = {
    readonly list: (session: ViewSession, query: FolderQuery) => ResultAsync<FolderPage | Refused, FsError>;
    /**
     * The outcomes are in the order of the ranges, and one failed range costs no other range. An `err` is a failure of
     * the whole call, for example a refused signature.
     */
    readonly read: (session: ViewSession, root: ReadRoot, ranges: readonly FileRange[]) => ResultAsync<readonly RangeOutcome[], FsError>;
    /**
     * The keys of at most {@link MAX_KEY_PATHS} files of one root, in the order of the paths. With `make: true` the host
     * makes a key for a file that has none. With `make: false` it makes none. An outage is an `err`, and never `none`.
     */
    readonly fileKeysOf: (
        session: ViewSession,
        root: ReadRoot,
        paths: readonly string[],
        options: { readonly make: boolean },
    ) => ResultAsync<FileKeysOutcome, FsError>;
};

/**
 * Those of at most {@link MAX_GONE_KEYS} keys whose file the host no longer has. A key of another organization is not
 * gone. A failure is an `err`, and never an empty or a full list. The harness deletes what it knows about a gone file.
 */
export type FindGoneKeys = (scope: { readonly organizationId: string }, fileKeys: readonly string[]) => ResultAsync<readonly string[], FsError>;

/** Why a query is outside the bounds of the port, or `undefined`. */
export function queryFault({ pageSize }: FolderQuery): Error | undefined {
    if (Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= MAX_LIST_PAGE) return undefined;
    return new Error(`a page of ${pageSize} entries is not from 1 to ${MAX_LIST_PAGE}`);
}

/** Why the paths of one question are outside the bounds of the port, or `undefined`. */
export function keyPathsFault(paths: readonly string[]): Error | undefined {
    return paths.length <= MAX_KEY_PATHS ? undefined : new Error(`${paths.length} paths are more than ${MAX_KEY_PATHS}`);
}

/** Why the ranges of one read are outside the bounds of the port, or `undefined`. */
export function rangesFault(ranges: readonly FileRange[]): Error | undefined {
    if (ranges.length > MAX_RANGES) return new Error(`${ranges.length} ranges are more than ${MAX_RANGES}`);
    let bytes = 0;
    for (const { file, start, length } of ranges) {
        const fits = Number.isSafeInteger(start) && Number.isSafeInteger(length) && start >= 0 && length >= 1 && start <= file.size - length;
        if (!fits) return new Error(`the range of ${length} bytes from ${start} is not in the ${file.size} bytes of the file`);
        bytes += length;
    }
    return bytes > MAX_READ_BYTES ? new Error(`the ranges ask for ${bytes} bytes, more than ${MAX_READ_BYTES}`) : undefined;
}
