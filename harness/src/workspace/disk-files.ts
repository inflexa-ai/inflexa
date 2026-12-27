/**
 * The realization of `HostFiles` for a disk: each root is a host directory, and each listing and each read goes through
 * the confinement rule of the platform (`confined-open.ts`).
 */

import type { FileHandle } from "node:fs/promises";

import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import PQueue from "p-queue";

import type { FsError } from "../lib/fs-result.js";
import type { Logger } from "../lib/logger.js";
import {
    CONFINEMENT_RULE,
    diskVersionOf,
    listBelow,
    openBelow,
    provesDescriptorsOnWin32,
    readRange,
    type ListedEntry,
    type ListedPart,
} from "./confined-open.js";
import {
    keyPathsFault,
    queryFault,
    rangesFault,
    type FileKeyAnswer,
    type FileKeysOutcome,
    type FileRange,
    type FolderPage,
    type HostFiles,
    type ListedFile,
    type RangeOutcome,
    type ReadRoot,
    type Refused,
} from "./host-files.js";
import type { ViewSession } from "./project-view.js";

/**
 * The keys of the files. A disk has none, thus the embedder keeps them. A path can lead to another file after the check of
 * the harness, thus an embedder that opens the file opens it below the root of the path itself (`openBelow`).
 */
export type DiskFileKeys = {
    /** The keys that exist, in the order of the paths, `null` for a file with none. It makes no key. */
    readonly findKeys: (session: ViewSession, root: ReadRoot, paths: readonly string[]) => ResultAsync<readonly (string | null)[], FsError>;
    /** The keys in the order of the paths, a new one for a file that has none. `null`: the file is not there any more. */
    readonly makeKeys: (session: ViewSession, root: ReadRoot, paths: readonly string[]) => ResultAsync<readonly (string | null)[], FsError>;
};

export type DiskFilesDeps = DiskFileKeys & {
    /** The host directory of a root. A rejection is a failure of the call. */
    readonly directoryOf: (session: ViewSession, root: ReadRoot) => Promise<string>;
    readonly logger?: Logger;
};

/** The ranges that one call reads at one time. */
const READ_WIDTH = 8;

const REFUSED: Refused = { kind: "refused" };

const NO_ENTRY: ListedPart = { entries: [], next: null };

function childOf(folder: string, name: string): string {
    return folder === "" ? name : `${folder}/${name}`;
}

/** A file of a disk before its key is known. */
type DiskFile = Omit<ListedFile, "fileKey">;
type DiskPage = Omit<FolderPage, "files"> & { readonly files: readonly DiskFile[] };

function fileOf(folder: string, { name, size, version, modifiedAt }: Extract<ListedEntry, { type: "file" }>): DiskFile {
    return { path: childOf(folder, name), version, size, modifiedAt };
}

/** A part of a folder. `absent`: what a folder that is not there gives. */
async function partOf(
    directory: string,
    folder: string,
    { from, limit, absent }: { readonly from: string; readonly limit: number; readonly absent: ListedPart | Refused },
): Promise<Result<ListedPart | Refused, FsError>> {
    const listed = await listBelow(directory, folder, { from, limit });
    return listed.map((outcome) => (outcome.kind === "ok" ? outcome.value : outcome.kind === "out_of_scope" ? REFUSED : absent));
}

/** The direct entries of a folder. The cursor is the name of the next entry. */
async function direct(directory: string, folder: string, cursor: string | null, pageSize: number): Promise<Result<DiskPage | Refused, FsError>> {
    const listed = await partOf(directory, folder, { from: cursor ?? "", limit: pageSize, absent: NO_ENTRY });
    return listed.map((part) =>
        "kind" in part
            ? part
            : {
                  kind: "ok",
                  files: part.entries.flatMap((entry) => (entry.type === "file" ? [fileOf(folder, entry)] : [])),
                  folders: part.entries.flatMap((entry) => (entry.type === "directory" ? [childOf(folder, entry.name)] : [])),
                  nextCursor: part.next,
              },
    );
}

/**
 * Add the files below a folder to `files`, folder by folder, until it holds `limit`. `start` holds the segments of the
 * path to start from, thus a page opens only the folders on that path and after it.
 *
 * `isDrive`: a caller reads a file of a drive that no page names as gone. Thus a root that is not there, and an
 * entry that the walk knew and does not find, refuse the whole listing. In the tree of an analysis, a step can delete a folder at any time.
 */
async function collect(
    directory: string,
    folder: string,
    start: readonly string[],
    limit: number,
    files: DiskFile[],
    isDrive: boolean,
): Promise<Result<Refused | undefined, FsError>> {
    const [first = "", ...deeper] = start;
    let from: string | null = first;
    while (from !== null && files.length < limit) {
        const listed = await partOf(directory, folder, { from, limit: limit - files.length, absent: isDrive ? REFUSED : NO_ENTRY });
        if (listed.isErr()) return err(listed.error);
        const part = listed.value;
        if ("kind" in part) return ok(part);
        // The part before named `from`. Without it, the drive changed during the walk, or it is not mounted any more.
        const [next] = part.entries;
        if (isDrive && from !== "" && (next?.name !== from || (from === first && deeper.length > 0 && next.type === "file"))) return ok(REFUSED);
        for (const entry of part.entries) {
            if (files.length >= limit) return ok(undefined);
            if (entry.type === "file") {
                files.push(fileOf(folder, entry));
                continue;
            }
            // A subfolder that a link replaced during the walk is refused. Without it the listing is not whole, and a caller would read its files as gone.
            const below = await collect(directory, childOf(folder, entry.name), entry.name === first ? deeper : [], limit, files, isDrive);
            if (below.isErr() || below.value !== undefined) return below;
        }
        from = part.next;
    }
    return ok(undefined);
}

/** The files below a folder. The cursor is the path of the next file, below the folder. */
async function recursive(
    directory: string,
    folder: string,
    cursor: string | null,
    pageSize: number,
    isDrive: boolean,
): Promise<Result<DiskPage | Refused, FsError>> {
    const files: DiskFile[] = [];
    const collected = await collect(directory, folder, cursor?.split("/") ?? [], pageSize + 1, files, isDrive);
    return collected.map((refused) => {
        const next = files[pageSize]?.path;
        const nextCursor = next === undefined ? null : folder === "" ? next : next.slice(folder.length + 1);
        return refused ?? { kind: "ok", files: files.slice(0, pageSize), folders: [], nextCursor };
    });
}

/** The bytes of a range of an open file, or `changed` when the file is not at the version of the range before and after the read. */
export async function rangeOf(handle: Pick<FileHandle, "stat" | "read">, { file, start, length }: FileRange): Promise<RangeOutcome> {
    if (diskVersionOf(await handle.stat({ bigint: true })) !== file.version) return { kind: "changed" };
    const bytes = await readRange(handle, start, length);
    // A write during the read can leave the bytes of two versions in the buffer.
    if (bytes.length < length || diskVersionOf(await handle.stat({ bigint: true })) !== file.version) return { kind: "changed" };
    return { kind: "ok", bytes };
}

export function createDiskFiles(deps: DiskFilesDeps): HostFiles {
    if (CONFINEMENT_RULE === "win32") {
        void provesDescriptorsOnWin32().then((proves) => {
            if (!proves) deps.logger?.warn("the confinement of a read cannot prove the final path of a descriptor, and keeps only the check before the open");
        });
    }
    const directoryOf = (session: ViewSession, root: ReadRoot): ResultAsync<string, FsError> =>
        ResultAsync.fromPromise(deps.directoryOf(session, root), (cause): FsError => ({ type: "read_failed", op: "diskFiles.directoryOf", cause }));

    const keysOf = (
        session: ViewSession,
        root: ReadRoot,
        paths: readonly string[],
        { make }: { readonly make: boolean },
    ): ResultAsync<readonly (string | null)[], FsError> =>
        paths.length === 0
            ? okAsync([])
            : (make ? deps.makeKeys : deps.findKeys)(session, root, paths).andThen((keys) => {
                  if (keys.length === paths.length) return ok(keys);
                  const cause = new Error(`${keys.length} keys for ${paths.length} files`);
                  return err<never, FsError>({ type: "read_failed", op: make ? "diskFiles.makeKeys" : "diskFiles.findKeys", cause });
              });

    const withKeys = (session: ViewSession, root: ReadRoot, page: DiskPage | Refused): ResultAsync<FolderPage | Refused, FsError> => {
        if (page.kind === "refused") return okAsync(page);
        const { files, ...rest } = page;
        return keysOf(
            session,
            root,
            files.map(({ path }) => path),
            { make: false },
        ).map((keys) => ({ ...rest, files: files.map((file, index) => ({ ...file, fileKey: keys[index] ?? null })) }));
    };

    return {
        list: (session, query) => {
            const fault = queryFault(query);
            if (fault !== undefined) return errAsync({ type: "read_failed", op: "diskFiles.list", path: query.path, cause: fault });
            const { root, path, cursor, pageSize } = query;
            return directoryOf(session, root)
                .andThen(
                    (directory) =>
                        new ResultAsync(
                            query.recursive
                                ? recursive(directory, path, cursor, pageSize, root.kind === "index_root" && path === "")
                                : direct(directory, path, cursor, pageSize),
                        ),
                )
                .andThen((page) => withKeys(session, root, page));
        },

        read: (session, root, ranges) => {
            const fault = rangesFault(ranges);
            if (fault !== undefined) return errAsync({ type: "read_failed", op: "diskFiles.read", cause: fault });
            return directoryOf(session, root).andThen((directory) => {
                const queue = new PQueue({ concurrency: READ_WIDTH });
                const reads = ranges.map((range) =>
                    queue.add(async (): Promise<RangeOutcome> => {
                        const opened = await openBelow(directory, range.file.path, "file", ({ handle }) => rangeOf(handle, range));
                        return opened.match(
                            (outcome) => (outcome.kind === "ok" ? outcome.value : outcome.kind === "out_of_scope" ? REFUSED : { kind: "absent" }),
                            (error) => ({ kind: "failed", error }),
                        );
                    }),
                );
                return ResultAsync.fromSafePromise(Promise.all(reads));
            });
        },

        fileKeysOf: (session, root, paths, options) => {
            const fault = keyPathsFault(paths);
            if (fault !== undefined) return errAsync({ type: "read_failed", op: "diskFiles.fileKeysOf", cause: fault });
            return directoryOf(session, root)
                .andThen((directory) => ResultAsync.combine(paths.map((path) => openBelow(directory, path, "file", () => Promise.resolve()))))
                .andThen((opened): ResultAsync<FileKeysOutcome, FsError> => {
                    // A path that leaves the root is no file of it, and it costs no other path its key.
                    const there = paths.filter((_path, index) => opened[index]?.kind === "ok");
                    return keysOf(session, root, there, options).map((keys) => {
                        const keyOf = new Map(there.map((path, index) => [path, keys[index] ?? null]));
                        const files = paths.map((path): FileKeyAnswer => {
                            const fileKey = keyOf.get(path) ?? null;
                            return fileKey === null ? { status: "none" } : { status: "key", fileKey };
                        });
                        return { kind: "ok", files };
                    });
                });
        },
    };
}
