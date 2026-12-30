/** Read accesses for tests: over the directories of a disk, over files in memory, and one that refuses each path. */

import { okAsync, ResultAsync } from "neverthrow";

import type { DiskFileKeys } from "../disk-files.js";
import { createWorkspaceDiskFiles, type DiskRootsDeps } from "../disk-roots.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../filesystem.js";
import type { FileKeyAnswer, FolderQuery, HostFiles, ListedFile, RangeOutcome, ReadRoot } from "../host-files.js";
import { EMPTY_PROJECT_VIEW } from "../project-view.js";
import { createReadAccess, type ReadAccess, type ReadableFile, type ReadAccessDeps, type ReadTarget } from "../read-access.js";

/** An embedder that knows no key of a file. */
export const NO_KEYS: DiskFileKeys = {
    findKeys: (_session, _root, paths) => okAsync(paths.map(() => null)),
    makeKeys: (_session, _root, paths) => okAsync(paths.map(() => null)),
};

/** An embedder that knows a file by its path, thus a file with a new name is another file. */
export const PATH_KEYS: DiskFileKeys = {
    findKeys: (_session, root, paths) => okAsync(paths.map((path) => pathKeyOf(root, path))),
    makeKeys: (_session, root, paths) => okAsync(paths.map((path) => pathKeyOf(root, path))),
};

export function pathKeyOf(root: ReadRoot, path: string): string {
    return `${root.kind === "index_root" ? root.indexRootId : root.kind}:${path}`;
}

/** The dependencies of the reads of an embedder that holds each root on a disk. */
export function diskReads(deps: DiskRootsDeps & Partial<DiskFileKeys>): ReadAccessDeps {
    return { files: createWorkspaceDiskFiles({ ...NO_KEYS, ...deps }), resolveProjectView: deps.resolveProjectView, logger: deps.logger };
}

/** The read access of a session whose own tree is `root`, and whose view holds nothing more. */
export function readAccessOver(root: string): ReadAccess {
    return createReadAccess(diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));
}

/** What a host was asked for: each listing by its folder, and each range. */
export type HostCalls = { readonly lists: string[]; readonly ranges: { readonly path: string; readonly start: number; readonly length: number }[] };

/**
 * A host that holds files in memory, by their path below any root. A file has the version `1` when `versions` does not
 * name it, and no key when `keys` does not name it.
 */
export function memoryHost(
    files: Readonly<Record<string, string | Uint8Array>>,
    versions: Readonly<Record<string, string>> = {},
    keys: Readonly<Record<string, string>> = {},
): { readonly host: HostFiles; readonly calls: HostCalls } {
    const calls: HostCalls = { lists: [], ranges: [] };
    const held = new Map(Object.entries(files).map(([path, content]) => [path, typeof content === "string" ? Buffer.from(content) : content]));
    const paths = [...held.keys()].sort((a, b) => (a < b ? -1 : 1));
    const listed = (path: string): ListedFile => ({
        path,
        version: versions[path] ?? "1",
        size: held.get(path)?.length ?? 0,
        modifiedAt: "2026-01-01T00:00:00.000Z",
        fileKey: keys[path] ?? null,
    });
    const entriesOf = ({ path: folder, recursive }: FolderQuery): Map<string, "file" | "folder"> => {
        const prefix = folder === "" ? "" : `${folder}/`;
        const entries = new Map<string, "file" | "folder">();
        for (const path of paths) {
            if (!path.startsWith(prefix)) continue;
            const slash = path.indexOf("/", prefix.length);
            if (recursive || slash < 0) entries.set(path, "file");
            else entries.set(path.slice(0, slash), "folder");
        }
        return entries;
    };
    return {
        calls,
        host: {
            list: (_session, query) => {
                calls.lists.push(query.path);
                const entries = [...entriesOf(query)];
                const start = Number(query.cursor ?? 0);
                const page = entries.slice(start, start + query.pageSize);
                return okAsync({
                    kind: "ok",
                    files: page.flatMap(([path, kind]) => (kind === "file" ? [listed(path)] : [])),
                    folders: page.flatMap(([path, kind]) => (kind === "folder" ? [path] : [])),
                    nextCursor: start + page.length < entries.length ? String(start + page.length) : null,
                });
            },
            read: (_session, _root, ranges) =>
                okAsync(
                    ranges.map(({ file, start, length }): RangeOutcome => {
                        const bytes = held.get(file.path)?.slice(start, start + length);
                        if (bytes === undefined) return { kind: "absent" };
                        calls.ranges.push({ path: file.path, start, length });
                        return { kind: "ok", bytes };
                    }),
                ),
            fileKeysOf: (_session, _root, asked) =>
                okAsync({
                    kind: "ok",
                    files: asked.map((path): FileKeyAnswer => {
                        const fileKey = keys[path];
                        return fileKey === undefined ? { status: "none" } : { status: "key", fileKey };
                    }),
                }),
        },
    };
}

/**
 * A host whose recursive listing never ends: `files`, and then the chunks of one Zarr store in the folder `store`. It also
 * holds the files `beyond`, which the listing does not reach. A read of a path finds them.
 */
export function endlessHost(
    files: Readonly<Record<string, string | Uint8Array>>,
    store: string,
    beyond: Readonly<Record<string, string | Uint8Array>> = {},
    versions: Readonly<Record<string, string>> = {},
    keys: Readonly<Record<string, string>> = {},
): HostFiles {
    const reached = { ...files, [`${store}/zarr.json`]: '{"zarr_format":3}' };
    const { host } = memoryHost({ ...reached, ...beyond }, versions, keys);
    const start = memoryHost(reached, versions, keys).host;
    const chunksOf = (page: number, count: number): ListedFile[] =>
        Array.from({ length: count }, (_, i) => ({
            path: `${store}/c/${page}-${i}`,
            version: "1",
            size: 1,
            modifiedAt: "2026-01-01T00:00:00.000Z",
            fileKey: null,
        }));
    return {
        ...host,
        list: (session, query) => {
            if (!query.recursive) return host.list(session, query);
            if (query.cursor === null) return start.list(session, query).map((page) => (page.kind === "ok" ? { ...page, nextCursor: "1" } : page));
            const page = Number(query.cursor);
            return okAsync({ kind: "ok", files: chunksOf(page, query.pageSize), folders: [], nextCursor: String(page + 1) });
        },
    };
}

/** A workspace whose own tree holds `files` in memory. `beforeRead` runs before each read of ranges. */
export function memoryWorkspace(
    files: Readonly<Record<string, string | Uint8Array>>,
    beforeRead: () => Promise<void> = () => Promise.resolve(),
): { readonly fs: WorkspaceFilesystem; readonly calls: HostCalls } {
    const { host, calls } = memoryHost(files);
    const waiting: HostFiles = { ...host, read: (...args) => ResultAsync.fromSafePromise(beforeRead()).andThen(() => host.read(...args)) };
    return { fs: createWorkspaceFilesystem({ files: waiting, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }), calls };
}

/** The target of a path of the own tree of `analysisId`, as a fake read seam gives it. */
export function ownTarget(named: string | ReadableFile, analysisId = "analysis-001"): ReadTarget {
    if (typeof named !== "string") return named.target;
    const path = named;
    const prefix = `/${analysisId}/`;
    const relative = path.startsWith(prefix) ? path.slice(prefix.length) : path.startsWith("/") ? path.slice(1) : path;
    return { kind: "ok", root: { kind: "own" }, relative, canonical: `/${analysisId}/${relative}` };
}

/** A read access for a fake read seam whose test reads no path through it: each path is out of scope, and the view is empty. */
export const refusingReadAccess: ReadAccess = {
    resolve: () => okAsync({ kind: "out_of_scope" }),
    allows: (_session, paths) => okAsync(paths.map(() => ({ kind: "out_of_scope" }) as const)),
    find: () => okAsync({ kind: "out_of_scope" }),
    findEach: (_session, paths) => okAsync(paths.map(() => ({ kind: "out_of_scope" }) as const)),
    list: () => okAsync({ kind: "out_of_scope" }),
    open: () => okAsync({ kind: "out_of_scope" }),
    firstBytes: (_session, files) => Promise.resolve(files.map(() => ({ kind: "out_of_scope" }) as const)),
    fileKeysOf: (_session, paths) => okAsync(paths.map(() => ({ status: "out_of_scope" }) as const)),
    view: () => okAsync(EMPTY_PROJECT_VIEW),
    outputsIn: () => okAsync([]),
    reader: () => okAsync({ view: EMPTY_PROJECT_VIEW, decide: (paths) => okAsync(paths.map(() => ({ kind: "out_of_scope" }) as const)) }),
};
