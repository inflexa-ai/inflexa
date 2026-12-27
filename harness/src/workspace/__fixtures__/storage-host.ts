/**
 * A double of a managed host: a storage behind HTTP with pages, opaque cursors, signed ranges, and versions, and a
 * shared disk for the step folders that are not stored yet. It counts the requests and the bytes.
 */

import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import { allWithConcurrency } from "../../lib/async-utils.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { presentAt } from "../../lib/present.js";
import type { FsError } from "../../lib/fs-result.js";
import type { FileRange, FolderPage, FolderQuery, HostFiles, ListedFile, RangeOutcome, ReadRoot, Refused } from "../host-files.js";
import type { ViewSession } from "../project-view.js";

type Stored = { readonly version: string; readonly bytes: Uint8Array; readonly modifiedAt: string };

export type StorageCounts = { list: number; sign: number; ranges: number; bytes: number };

export type Storage = {
    readonly url: string;
    readonly counts: StorageCounts;
    /** Put a file at a key. A second put gives a new version, and the old one stays readable by its version. */
    readonly put: (key: string, content: string | Uint8Array) => void;
    readonly remove: (key: string) => void;
    /** A bucket without versions answers 412 for an old version. */
    readonly keepOldVersions: (keep: boolean) => void;
    /** Each page then follows an empty page with a cursor. */
    readonly giveEmptyPages: (give: boolean) => void;
    readonly stop: () => Promise<void>;
};

const CursorSchema = z.object({ after: z.string(), full: z.boolean() });

const seal = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString("base64url");
const unseal = (text: string): string => Buffer.from(text, "base64url").toString("utf8");

export function startStorage(): Storage {
    const now = new Map<string, Stored>();
    const versions = new Map<string, Stored>();
    const counts: StorageCounts = { list: 0, sign: 0, ranges: 0, bytes: 0 };
    let clock = 0;
    let old = true;
    let empty = false;

    function list(prefix: string, whole: boolean, cursor: string | null, pageSize: number): Response {
        counts.list++;
        const from = cursor === null ? { after: "", full: !empty } : parseJsonAs(unseal(cursor), CursorSchema);
        if (!from.full) return Response.json({ files: [], folders: [], nextCursor: seal({ after: from.after, full: true }) });
        const entries = new Map<string, Stored | null>();
        for (const [key, stored] of now) {
            if (!key.startsWith(prefix)) continue;
            const rest = key.slice(prefix.length);
            const slash = rest.indexOf("/");
            if (whole || slash < 0) entries.set(key, stored);
            else entries.set(prefix + rest.slice(0, slash + 1), null);
        }
        const keys = [...entries.keys()].filter((key) => key > from.after).sort((a, b) => (a < b ? -1 : 1));
        const page = keys.slice(0, pageSize);
        return Response.json({
            files: page.flatMap((key) => {
                const stored = entries.get(key);
                return stored ? [{ path: key, version: stored.version, size: stored.bytes.length, modifiedAt: stored.modifiedAt }] : [];
            }),
            folders: page.flatMap((key) => (entries.get(key) === null ? [key.slice(0, -1)] : [])),
            nextCursor: keys.length > page.length ? seal({ after: page.at(-1), full: !empty }) : null,
        });
    }

    function range(key: string, version: string, header: string | null): Response {
        counts.ranges++;
        const current = now.get(key);
        const stored = current?.version === version ? current : old ? versions.get(`${key}\0${version}`) : undefined;
        if (stored === undefined) return new Response(null, { status: current === undefined ? 404 : 412 });
        const [start = 0, end = 0] = (header ?? "").replace("bytes=", "").split("-").map(Number);
        const bytes = stored.bytes.slice(start, end + 1);
        counts.bytes += bytes.length;
        return new Response(bytes, { status: 206, headers: { "content-range": `bytes ${start}-${end}/${stored.bytes.length}` } });
    }

    const server = Bun.serve({
        port: 0,
        hostname: "127.0.0.1",
        fetch: (request) => {
            const { pathname, searchParams } = new URL(request.url);
            const text = (name: string): string => searchParams.get(name) ?? "";
            switch (pathname) {
                case "/list":
                    return list(text("prefix"), text("recursive") === "true", searchParams.get("cursor"), Number(text("pageSize")));
                case "/sign":
                    counts.sign++;
                    return new Response(null, { status: 204 });
                case "/object":
                    return range(text("key"), text("version"), request.headers.get("range"));
                default:
                    return new Response(null, { status: 500 });
            }
        },
    });

    return {
        url: server.url.origin,
        counts,
        put: (key, content) => {
            clock++;
            const bytes = typeof content === "string" ? new TextEncoder().encode(content) : content;
            const stored = { version: `v${clock}`, bytes, modifiedAt: new Date(1_700_000_000_000 + clock * 1000).toISOString() };
            now.set(key, stored);
            versions.set(`${key}\0${stored.version}`, stored);
        },
        remove: (key) => void now.delete(key),
        keepOldVersions: (keep) => {
            old = keep;
        },
        giveEmptyPages: (give) => {
            empty = give;
        },
        stop: () => server.stop(true),
    };
}

const PageSchema = z.object({
    files: z.array(z.object({ path: z.string(), version: z.string(), size: z.number(), modifiedAt: z.string() })),
    folders: z.array(z.string()),
    nextCursor: z.string().nullable(),
});

/** Where a root is in the storage. */
export type PrefixOf = (session: ViewSession, root: ReadRoot) => string;

/** The most files of one signature request of the service. */
const SIGN_BATCH = 100;

/** `HostFiles` over the storage alone. */
export function createStorageFiles(storage: Storage, prefixOf: PrefixOf): HostFiles {
    const failed = (op: string, cause: unknown): FsError => ({ type: "fetch_failed", op, cause });

    async function list({ root, path, recursive, cursor, pageSize }: FolderQuery, session: ViewSession): Promise<FolderPage> {
        const base = `${prefixOf(session, root)}/`;
        const query = new URLSearchParams({ prefix: path === "" ? base : `${base}${path}/`, recursive: String(recursive), pageSize: String(pageSize) });
        if (cursor !== null) query.set("cursor", cursor);
        const answer = await fetch(`${storage.url}/list?${query}`);
        if (!answer.ok) throw new Error(`the listing gave ${answer.status}`);
        const page = parseJsonAs(await answer.text(), PageSchema);
        return {
            kind: "ok",
            files: page.files.map((file): ListedFile => ({ ...file, path: file.path.slice(base.length), fileKey: null })),
            folders: page.folders.map((folder) => folder.slice(base.length)),
            nextCursor: page.nextCursor,
        };
    }

    async function get(base: string, { file, start, length }: FileRange): Promise<RangeOutcome> {
        const query = new URLSearchParams({ key: `${base}/${file.path}`, version: file.version });
        const answer = await fetch(`${storage.url}/object?${query}`, { headers: { range: `bytes=${start}-${start + length - 1}` } });
        if (answer.status === 404) return { kind: "absent" };
        if (answer.status === 412) return { kind: "changed" };
        if (answer.status !== 206) return { kind: "failed", error: failed("storage.range", new Error(`the range gave ${answer.status}`)) };
        return { kind: "ok", bytes: new Uint8Array(await answer.arrayBuffer()) };
    }

    return {
        list: (session, query) => ResultAsync.fromPromise(list(query, session), (cause) => failed("storage.list", cause)),
        read: (session, root, ranges) =>
            ResultAsync.fromPromise(
                (async () => {
                    const files = new Set(ranges.map(({ file }) => `${file.path}\0${file.version}`)).size;
                    for (let signed = 0; signed < files; signed += SIGN_BATCH) await fetch(`${storage.url}/sign`);
                    return Promise.all(ranges.map((range) => get(prefixOf(session, root), range)));
                })(),
                (cause) => failed("storage.read", cause),
            ),
        fileKeysOf: (_session, _root, paths) => okAsync({ kind: "ok", files: paths.map(() => ({ status: "none" }) as const) }),
    };
}

const MergeCursorSchema = z.object({
    place: z.enum(["disk", "storage"]),
    cursor: z.string().nullable(),
    /** The last path that the disk gave. */
    last: z.string(),
    /** Each folder, and each file in no step folder, that the disk gave. `null`: the disk gave all of it. A path: it left the disk, and the storage gives what comes after that path. */
    given: z.record(z.string(), z.string().nullable()),
});

/** The step folders that one page looks for on the disk at one time. */
const LOOK_WIDTH = 8;

/** `runs/{runId}/{stepId}` of a path at or below it, or `undefined`. */
function stepFolderOf(path: string): string | undefined {
    const segments = path.split("/");
    return segments[0] === "runs" && segments.length >= 3 ? segments.slice(0, 3).join("/") : undefined;
}

/** The step folder that holds a file. A file of the run folder itself is in none. */
function stepFolderOfFile(path: string): string | undefined {
    return path.split("/").length > 3 ? stepFolderOf(path) : undefined;
}

/** The order of a walk of the disk: by the name of each segment. The order of the keys differs, because `/` is after `-` and `.`. */
function isAfter(path: string, last: string): boolean {
    const [left, right] = [path.split("/"), last.split("/")];
    const at = left.findIndex((segment, index) => segment !== right[index]);
    const [a, b] = [left[at], right[at]];
    return a !== undefined && (b === undefined || a > b);
}

/**
 * `HostFiles` of a managed host: the own tree is on the shared disk while a step folder is there, and each other root
 * is in the storage. A file of the run folder itself and a file below `imports/` are in the storage when the disk does not
 * hold them. Each other path is on the disk. A listing gives the entries of the disk first, then the entries of the
 * storage that the disk did not give.
 *
 * A step folder leaves the disk in one move, and its files stay the same. After each page of the disk, the host looks
 * if the step folders that hold its files are still there. The page gives no entry of a folder that is gone, and the storage gives
 * the rest of that folder, after the last path that a page before gave.
 */
export function createMergedFiles(disk: HostFiles, stored: HostFiles): HostFiles {
    const onDisk = (session: ViewSession, folder: string): ResultAsync<boolean, FsError> =>
        disk
            .list(session, { root: { kind: "own" }, path: folder, recursive: false, cursor: null, pageSize: 1 })
            .map((page) => page.kind === "ok" && page.files.length + page.folders.length > 0);

    async function fromDisk(session: ViewSession, query: FolderQuery, at: z.infer<typeof MergeCursorSchema>): Promise<Result<FolderPage | Refused, FsError>> {
        const listed = await disk.list(session, { ...query, cursor: at.cursor });
        if (listed.isErr() || listed.value.kind === "refused") return listed;
        const { files, folders, nextCursor } = listed.value;
        const step = stepFolderOf(query.path);
        const lastStep = stepFolderOfFile(at.last);
        const held = [...new Set([step, lastStep, ...files.map((file) => stepFolderOfFile(file.path))].filter((folder) => folder !== undefined))];
        const there = await allWithConcurrency(
            held.map((folder) => () => onDisk(session, folder)),
            LOOK_WIDTH,
        );
        const gone = new Set<string>();
        for (const [index, folder] of held.entries()) {
            const found = presentAt(there, index);
            if (found.isErr()) return err(found.error);
            if (!found.value) gone.add(folder);
        }
        const given = { ...at.given };
        // The entry of a folder is all that a listing above it gives, thus a move cannot cut it.
        for (const folder of folders) given[stepFolderOf(folder) ?? folder] = null;
        for (const file of files) if (stepFolderOfFile(file.path) === undefined) given[file.path] = null;
        for (const folder of held) given[folder] = gone.has(folder) ? (at.given[folder] ?? (lastStep === folder ? at.last : "")) : null;
        const page = {
            files: files.filter((file) => !gone.has(stepFolderOfFile(file.path) ?? "")),
            folders: folders.filter((folder) => !gone.has(stepFolderOf(folder) ?? "")),
        };
        const last = [...page.files.map((file) => file.path), ...page.folders].reduce((left, right) => (isAfter(right, left) ? right : left), at.last);
        const isWhole = nextCursor === null && step !== undefined && !gone.has(step);
        const next = { place: nextCursor === null ? "storage" : "disk", cursor: nextCursor, last, given };
        return ok({ kind: "ok", ...page, nextCursor: isWhole ? null : JSON.stringify(next) });
    }

    async function fromStorage(
        session: ViewSession,
        query: FolderQuery,
        at: z.infer<typeof MergeCursorSchema>,
    ): Promise<Result<FolderPage | Refused, FsError>> {
        const listed = await stored.list(session, { ...query, cursor: at.cursor });
        if (listed.isErr() || listed.value.kind === "refused") return listed;
        const { files, folders, nextCursor } = listed.value;
        const isNew = (path: string, unit: string): boolean => {
            if (!["runs", "imports"].includes(unit.split("/")[0] ?? "")) return false;
            const after = at.given[unit];
            return after === undefined || (after !== null && isAfter(path, after));
        };
        return ok({
            kind: "ok",
            files: files.filter((file) => isNew(file.path, stepFolderOfFile(file.path) ?? file.path)),
            folders: folders.filter((folder) => isNew(folder, stepFolderOf(folder) ?? folder)),
            nextCursor: nextCursor === null ? null : JSON.stringify({ ...at, cursor: nextCursor }),
        });
    }

    async function merged(session: ViewSession, query: FolderQuery): Promise<Result<FolderPage | Refused, FsError>> {
        if (query.cursor !== null) {
            const at = parseJsonAs(query.cursor, MergeCursorSchema);
            return (at.place === "disk" ? fromDisk : fromStorage)(session, query, at);
        }
        const step = stepFolderOf(query.path);
        const there = step === undefined ? ok(true) : await onDisk(session, step);
        if (there.isErr()) return err(there.error);
        return (there.value ? fromDisk : fromStorage)(session, query, { place: there.value ? "disk" : "storage", cursor: null, last: "", given: {} });
    }

    return {
        list: (session, query) => (query.root.kind === "own" ? new ResultAsync(merged(session, query)) : stored.list(session, query)),
        fileKeysOf: stored.fileKeysOf,
        read: (session, root, ranges) => {
            if (root.kind !== "own") return stored.read(session, root, ranges);
            return new ResultAsync(
                (async (): Promise<Result<readonly RangeOutcome[], FsError>> => {
                    const outcomes: RangeOutcome[] = [];
                    for (const range of ranges) {
                        const step = stepFolderOfFile(range.file.path);
                        const there = step === undefined ? ok(true) : await onDisk(session, step);
                        if (there.isErr()) return err(there.error);
                        let read = await (there.value ? disk : stored).read(session, root, [range]);
                        if (step === undefined && read.isOk() && read.value[0]?.kind === "absent") read = await stored.read(session, root, [range]);
                        if (read.isErr()) return read;
                        const outcome = read.value[0];
                        // A version of the disk names nothing in the storage, thus the file is another version there.
                        if (outcome !== undefined) outcomes.push(!there.value && outcome.kind === "absent" ? { kind: "changed" } : outcome);
                    }
                    return ok(outcomes);
                })(),
            );
        },
    };
}
