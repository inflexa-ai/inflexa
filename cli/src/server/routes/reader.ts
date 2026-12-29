import { lstat, stat } from "node:fs/promises";
import { join } from "node:path";

import { TENX_NAMES, tenxFilesOf } from "@inflexa-ai/harness/input-scan/datasets.js";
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

function notReadable(c: Context<ServerEnv>): Response {
    return apiError(c, "validation_error", "`path` must name a file or the folder of a 10x matrix.", {
        formErrors: [],
        fieldErrors: { path: ["The path is not a file, and not a folder with the three files of a 10x matrix."] },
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

/**
 * The three open files of the 10x matrix in an open folder. Each file passes the test of a file on its own, because a script
 * can put a link at each name. The test needs the path that the client asked: a link of a script on it decides too. The handle
 * of the folder stays open until the end, thus {@link replacedFolder} finds a folder that another one replaced. A folder that
 * was away only during the opens shows by its files, thus no grant mixes the files of two folders.
 */
async function openMatrix(c: Context<ServerEnv>, opts: ReaderRouteOpts, folder: OpenedEntry, scope: OpenScope): Promise<Result<AskedFiles, Response>> {
    const { realPath, file } = folder;
    const names = await matrixNamesIn(realPath);
    if (names === undefined) return err(notReadable(c));
    const opened = await Promise.all(names.map((name) => openEntry(c, opts, join(file.name, name), scope)));
    const files = opened.flatMap((one) => (one.isOk() ? [one.value.file] : []));
    const refusal = async (): Promise<Response | null> => {
        const [refused] = opened.flatMap((one) => (one.isErr() ? [one.error] : []));
        // A file that went away leaves a folder with no matrix, and the path of the client is still there.
        if (refused !== undefined) return refused.status === 404 ? notReadable(c) : refused;
        if (!files.every(({ facts }) => facts.isFile())) return notReadable(c);
        if (!(await areTheFilesOf(realPath, names, files))) return (await replacedFolder(c, realPath, file.facts)) ?? changed(c);
        return replacedFolder(c, realPath, file.facts);
    };
    const refused = await refusal();
    const [matrix, ...tables] = files;
    if (refused === null && matrix !== undefined) return ok([matrix, ...tables]);
    await closeAll(files);
    return err(refused ?? notReadable(c));
}

/** The open files of a grant for `path`: the file, or the three files of a 10x matrix, the matrix first. */
async function openGranted(c: Context<ServerEnv>, opts: ReaderRouteOpts, path: string, scope: OpenScope): Promise<Result<AskedFiles, Response>> {
    const entry = await openEntry(c, opts, path, scope);
    if (entry.isErr()) return err(entry.error);
    const { file } = entry.value;
    if (file.facts.isFile()) return ok([file]);
    try {
        return file.facts.isDirectory() ? await openMatrix(c, opts, entry.value, scope) : err(notReadable(c));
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
