import { lstat, readdir, stat } from "node:fs/promises";
import { join } from "node:path";

import { TENX_NAMES, tenxFilesOf, ZARR_ROOT_NAMES, zarrFilesOf } from "@inflexa-ai/harness/input-scan/datasets.js";
import { Hono, type Context } from "hono";
import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { ReaderGrantRequest, ReaderUnavailableDetails } from "../../api/reader.ts";
import type { AskedFile, AskedFiles } from "../../modules/harness/reader_questions.ts";
import { DEFAULT_ANALYSIS_GUARD_OPTS, guardAnalysisId, type AnalysisGuardOpts } from "../analysis_guard.ts";
import { versionTagOfFiles, type DataReader, type ReaderUseError } from "../data_reader.ts";
import { apiError, filterValue, holdConnection, readBody, type ServerEnv } from "../http.ts";
import { closeHandle, DEFAULT_FILE_ROUTE_OPTS, unreadable, type FileRouteOpts } from "./files.ts";
import { absolutePathFrom, openTarget, readRootOf, replacedFolder, type OpenScope } from "./fs.ts";

/** The disk reads and the analysis lock of the reader routes. Tests replace them. */
export type ReaderRouteOpts = FileRouteOpts & AnalysisGuardOpts;

/** The production {@link ReaderRouteOpts}. */
export const DEFAULT_READER_ROUTE_OPTS: ReaderRouteOpts = { ...DEFAULT_FILE_ROUTE_OPTS, ...DEFAULT_ANALYSIS_GUARD_OPTS };

const grantBody = z.object({
    path: z.string(),
    analysisId: z.string().optional(),
    within: z.string().optional(),
    versionTag: z.string().optional(),
}) satisfies z.ZodType<ReaderGrantRequest>;

/** The headers of the reader that a client gets. */
const READER_ANSWER_HEADERS = ["Content-Type", "Content-Length", "Retry-After"];

const RETRY_SECONDS = "1";

function useError(c: Context<ServerEnv>, error: ReaderUseError): Response {
    switch (error.type) {
        case "starting":
            c.header("Retry-After", RETRY_SECONDS);
            return apiError(c, "reader_starting", "The data reader starts. Try again in a moment.", error.step);
        case "unavailable":
            return apiError(c, "reader_unavailable", error.fault.message, { reason: error.fault.reason } satisfies ReaderUnavailableDetails);
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled reader error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function changed(c: Context<ServerEnv>): Response {
    return apiError(c, "conflict", "The file changed. Open it again.");
}

/** The most files of a Zarr store that one reader grant opens (`GRANT_FILES`). */
const MAX_ZARR_GRANT_FILES = 1_000;
/** Maximum nested directory depth walked inside a Zarr store folder. */
const MAX_ZARR_DEPTH = 16;
/** Batch size for opening files of a multi-file folder grant. */
const OPEN_BATCH = 32;

function notReadable(c: Context<ServerEnv>): Response {
    return apiError(c, "validation_error", "`path` must name a file, a 10x matrix folder, or a Zarr store.", {
        formErrors: [],
        fieldErrors: { path: ["The path is not a file, a 10x matrix folder, or a Zarr store."] },
    });
}

async function closeAll(files: readonly AskedFile[]): Promise<void> {
    await Promise.all(files.map(({ handle }) => closeHandle(handle)));
}

type OpenedEntry = { readonly file: AskedFile; readonly realPath: string };

async function openEntry(c: Context<ServerEnv>, opts: ReaderRouteOpts, path: string, scope: OpenScope): Promise<Result<OpenedEntry, Response>> {
    const opened = await openTarget(c, opts, path, scope, notReadable);
    if (opened.isErr()) return err(opened.error);
    const { handle, realPath } = opened.value;
    const facts = await ResultAsync.fromPromise(handle.stat({ bigint: true }), (cause) => cause);
    if (facts.isOk()) return ok({ file: { handle, facts: facts.value, name: path }, realPath });
    await closeHandle(handle);
    return err(unreadable(c, facts.error));
}

/** The names of the three files of a 10x matrix in a folder, the matrix first. It follows no link, and it opens nothing. */
async function matrixNamesIn(folder: string): Promise<readonly string[] | undefined> {
    const named = await Promise.all(
        TENX_NAMES.map(async (name) => {
            const facts = await ResultAsync.fromPromise(lstat(join(folder, name)), (cause) => cause);
            return facts.isOk() && (facts.value.isFile() || facts.value.isSymbolicLink()) ? [{ path: name }] : [];
        }),
    );
    return tenxFilesOf(named.flat())?.map(({ path }) => path);
}

/** Whether each name of the folder still leads to the file that is open for it. */
async function areTheFilesOf(folder: string, names: readonly string[], files: readonly AskedFile[]): Promise<boolean> {
    const now = await Promise.all(names.map((name) => ResultAsync.fromPromise(stat(join(folder, name), { bigint: true }), (cause) => cause)));
    return now.every((one, at) => one.isOk() && one.value.ino === files[at]?.facts.ino && one.value.dev === files[at].facts.dev);
}

/** The relative POSIX paths of all files in a Zarr store folder, root metadata first. Follows no symlinks during walk. */
async function zarrNamesIn(folder: string): Promise<readonly string[] | undefined> {
    const roots = await Promise.all(
        ZARR_ROOT_NAMES.map(async (name) => {
            const facts = await ResultAsync.fromPromise(lstat(join(folder, name)), (cause) => cause);
            return facts.isOk() && (facts.value.isFile() || facts.value.isSymbolicLink());
        }),
    );
    if (!roots.some(Boolean)) return undefined;

    const collected: string[] = [];
    const queue: { readonly dir: string; readonly prefix: string; readonly depth: number }[] = [{ dir: folder, prefix: "", depth: 0 }];
    while (queue.length > 0) {
        const current = queue.shift();
        if (current === undefined) break;
        const entries = await ResultAsync.fromPromise(readdir(current.dir, { withFileTypes: true }), (cause) => cause);
        if (entries.isErr()) return undefined;
        for (const entry of entries.value) {
            const rel = current.prefix === "" ? entry.name : `${current.prefix}/${entry.name}`;
            if (entry.isDirectory()) {
                if (current.depth >= MAX_ZARR_DEPTH) return undefined;
                queue.push({ dir: join(current.dir, entry.name), prefix: rel, depth: current.depth + 1 });
            } else if (entry.isFile() || entry.isSymbolicLink()) {
                collected.push(rel);
                if (collected.length > MAX_ZARR_GRANT_FILES) return undefined;
            }
        }
    }
    return zarrFilesOf(collected.map((path) => ({ path })))?.map(({ path }) => path);
}

/**
 * The open files of a multi-file folder dataset (10x matrix or Zarr store). Each file passes the test of a file on its own,
 * because a script can put a link at each name. The handle of the folder stays open until the end, thus {@link replacedFolder}
 * finds a folder that another one replaced.
 */
async function openDatasetFiles(
    c: Context<ServerEnv>,
    opts: ReaderRouteOpts,
    folder: OpenedEntry,
    scope: OpenScope,
    names: readonly string[],
    preservePaths: boolean,
): Promise<Result<AskedFiles, Response>> {
    const { realPath, file } = folder;
    const files: AskedFile[] = [];
    let firstRefusal: Response | undefined;
    for (let start = 0; start < names.length && firstRefusal === undefined; start += OPEN_BATCH) {
        const slice = names.slice(start, start + OPEN_BATCH);
        const batch = await Promise.all(slice.map((name) => openEntry(c, opts, join(file.name, name), scope)));
        for (let at = 0; at < batch.length; at += 1) {
            const one = batch[at];
            const rel = slice[at];
            if (one === undefined) continue;
            if (one.isOk()) {
                files.push(preservePaths && rel !== undefined ? { ...one.value.file, grantPath: rel } : one.value.file);
            } else if (firstRefusal === undefined) {
                firstRefusal = one.error;
            }
        }
    }
    const refusal = async (): Promise<Response | null> => {
        // A file that went away leaves a folder with an incomplete dataset, and the path of the client is still there.
        if (firstRefusal !== undefined) return firstRefusal.status === 404 ? notReadable(c) : firstRefusal;
        if (!files.every(({ facts }) => facts.isFile())) return notReadable(c);
        if (!(await areTheFilesOf(realPath, names, files))) return (await replacedFolder(c, realPath, file.facts)) ?? changed(c);
        return replacedFolder(c, realPath, file.facts);
    };
    const refused = await refusal();
    const [head, ...rest] = files;
    if (refused === null && head !== undefined) return ok([head, ...rest]);
    await closeAll(files);
    return err(refused ?? notReadable(c));
}

/** The open files of a grant for `path`: the file, the three files of a 10x matrix, or the members of a Zarr store. */
async function openGranted(c: Context<ServerEnv>, opts: ReaderRouteOpts, path: string, scope: OpenScope): Promise<Result<AskedFiles, Response>> {
    const entry = await openEntry(c, opts, path, scope);
    if (entry.isErr()) return err(entry.error);
    const { file, realPath } = entry.value;
    if (file.facts.isFile()) return ok([file]);
    try {
        if (!file.facts.isDirectory()) return err(notReadable(c));
        const matrix = await matrixNamesIn(realPath);
        if (matrix !== undefined) return await openDatasetFiles(c, opts, entry.value, scope, matrix, false);
        const zarr = await zarrNamesIn(realPath);
        return zarr === undefined ? err(notReadable(c)) : await openDatasetFiles(c, opts, entry.value, scope, zarr, true);
    } finally {
        await closeHandle(file.handle);
    }
}

/** The routes under `/api/v1/reader`: a grant for one file or one 10x matrix, and the read of the page, which goes to the reader container. */
export function readerRoutes(reader: DataReader, opts: ReaderRouteOpts = DEFAULT_READER_ROUTE_OPTS): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();

    routes.post("/grants", async (c) => {
        const body = await readBody(c, grantBody);
        if (body.isErr()) return body.error;
        const path = absolutePathFrom(c, body.value.path);
        if (path.isErr()) return path.error;
        // An empty `within` is an error and not an absent one: a client that sends it asks for a limit.
        const within = body.value.within === undefined ? ok(undefined) : absolutePathFrom(c, body.value.within, "within");
        if (within.isErr()) return within.error;
        const analysisId = filterValue(body.value.analysisId);
        if (analysisId !== undefined) {
            const blocked = guardAnalysisId(c, analysisId, opts);
            if (blocked !== null) return blocked;
        }

        const { versionTag } = body.value;
        const root = await readRootOf(c, within.value, path.value);
        if (root.isErr()) return root.error;
        const files = await openGranted(c, opts, path.value, { analysisId, root: root.value });
        // A client that has a version had a readable path, thus a path that is none now is a change.
        if (files.isErr()) return versionTag !== undefined && files.error.status === 400 ? changed(c) : files.error;
        if (versionTag !== undefined && versionTag !== versionTagOfFiles(files.value)) {
            await closeAll(files.value);
            return changed(c);
        }
        return (await reader.grant(files.value)).match(
            (grant) => c.json(grant),
            (error) => useError(c, error),
        );
    });

    routes.post("/read", async (c) => {
        // A read can take 20 s before its first byte.
        holdConnection(c);
        const read = await reader.read(c.req.raw);
        if (read.isErr()) {
            if (read.error.type === "unavailable") return useError(c, read.error);
            // The client of the reader knows this error of the contract, and tries again with the same grant.
            return c.json({ error: "busy" }, 503, { "Retry-After": RETRY_SECONDS });
        }
        const headers = new Headers({ "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
        for (const name of READER_ANSWER_HEADERS) {
            const value = read.value.headers.get(name);
            if (value !== null) headers.set(name, value);
        }
        return new Response(read.value.body, { status: read.value.status, headers });
    });

    return routes;
}
