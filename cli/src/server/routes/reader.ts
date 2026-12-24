import { Hono, type Context } from "hono";
import { ok, ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ReaderGrantRequest, ReaderUnavailableDetails } from "../../api/reader.ts";
import { DEFAULT_ANALYSIS_GUARD_OPTS, guardAnalysisId, type AnalysisGuardOpts } from "../analysis_guard.ts";
import type { DataReader, ReaderUseError } from "../data_reader.ts";
import { apiError, filterValue, holdConnection, readBody, type ServerEnv } from "../http.ts";
import { closeHandle, DEFAULT_FILE_ROUTE_OPTS, unreadable, versionTagOf, type FileRouteOpts } from "./files.ts";
import { absolutePathFrom, notAFile, openTarget } from "./fs.ts";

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

/** The routes under `/api/v1/reader`: a grant for one file, and the read of the page, which goes to the reader container. */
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

        const opened = await openTarget(c, opts, path.value, { analysisId, within: within.value }, notAFile);
        if (opened.isErr()) return opened.error;
        const { handle } = opened.value;
        const facts = await ResultAsync.fromPromise(handle.stat({ bigint: true }), (cause) => cause);
        if (facts.isErr() || !facts.value.isFile()) {
            await closeHandle(handle);
            return facts.isErr() ? unreadable(c, facts.error) : notAFile(c);
        }
        if (body.value.versionTag !== undefined && body.value.versionTag !== versionTagOf(facts.value)) {
            await closeHandle(handle);
            return apiError(c, "conflict", "The file changed. Open it again.");
        }
        return (await reader.grant(handle, facts.value, path.value)).match(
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
