import { parseStructureUrl } from "@inflexa-ai/harness/contracts/index.js";
import { Hono } from "hono";
import { ResultAsync } from "neverthrow";
import PQueue from "p-queue";

import { formatIecBytes, readBytePrefix } from "../../lib/bytes.ts";
import { getLogger } from "../../lib/log.ts";
import { apiError, holdConnection, type ServerEnv } from "../http.ts";
import { contentTypeOf } from "./files.ts";

/** The folder of the model files of AlphaFold DB: the one address that this route reads. */
const MODEL_FOLDER = "https://alphafold.ebi.ac.uk/files/";

/** The most characters of a name. The name of a real model is far shorter, and a short name cannot carry other data to the host. */
const NAME_MAX_LENGTH = 64;

/** The most bytes of a model after the decompression, the limit that the app has for a structure. */
export const MODEL_MAX_BYTES = 16 * 1024 * 1024;

/** The most models that the server reads at one time. It bounds the memory of the route and the load on the host. */
export const MODEL_READ_WIDTH = 4;

/** The most requests that wait for a read. A chat shows far fewer cards at one time. */
export const MODEL_WAIT_LIMIT = 64;

/** How the route reaches AlphaFold DB. A test gives a stand-in for the host and a short time. */
export type StructureRouteOpts = {
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    /** The time limit of the wait for a place, the request, and the read of the body together. */
    readonly timeoutMs: number;
};

/** The production {@link StructureRouteOpts}. */
export const DEFAULT_STRUCTURE_ROUTE_OPTS: StructureRouteOpts = { fetch: (url, init) => fetch(url, init), timeoutMs: 30_000 };

/** The address of the model file `name`, or `null` for a name that the grammar of the harness does not admit as it is. */
function modelUrl(name: string): string | null {
    if (name.length > NAME_MAX_LENGTH) return null;
    const url = `${MODEL_FOLDER}${name}`;
    // The parse resolves `..`, thus a name counts only when the address comes back unchanged.
    return parseStructureUrl(url)?.url === url ? url : null;
}

type ModelRead =
    | { readonly kind: "read"; readonly bytes: Uint8Array<ArrayBuffer> }
    | { readonly kind: "gone" | "tooLarge" }
    | { readonly kind: "failed"; readonly cause: unknown };

/** Read the model at `url`. The read is whole before it returns: AlphaFold DB sends no size, thus only the read shows that a model is too large. */
async function readModel(url: string, signal: AbortSignal, opts: StructureRouteOpts): Promise<ModelRead> {
    const answered = await ResultAsync.fromPromise(opts.fetch(url, { signal, redirect: "error" }), (cause) => cause);
    if (answered.isErr()) return { kind: "failed", cause: answered.error };
    const response = answered.value;
    if (response.status !== 200) {
        // An unread body holds its socket until the time limit.
        void response.body?.cancel().catch(() => undefined);
        return response.status === 404 ? { kind: "gone" } : { kind: "failed", cause: new Error(`HTTP ${response.status}`) };
    }
    const model = await readBytePrefix(response.body, MODEL_MAX_BYTES, { signal });
    switch (model.end) {
        case "whole":
            return { kind: "read", bytes: model.bytes };
        case "bound":
            return { kind: "tooLarge" };
        case "fault":
            return { kind: "failed", cause: model.cause };
        default: {
            const exhaustive: never = model;
            throw new Error(`unhandled end of a model: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The route `GET /alphafold/:name`: one model file of AlphaFold DB, which the server fetches because the page connects
 * to its own server only.
 */
export function structureRoutes(opts: StructureRouteOpts = DEFAULT_STRUCTURE_ROUTE_OPTS): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();
    const reads = new PQueue({ concurrency: MODEL_READ_WIDTH });

    routes.get("/alphafold/:name", async (c) => {
        const name = c.req.param("name");
        const url = modelUrl(name);
        if (url === null) return apiError(c, "validation_error", "The name is not a model file of AlphaFold DB.");
        if (reads.size >= MODEL_WAIT_LIMIT) return apiError(c, "unavailable", "Too many models load at this time. Try again later.");
        holdConnection(c);
        const client = c.req.raw.signal;
        const signal = AbortSignal.any([client, AbortSignal.timeout(opts.timeoutMs)]);
        const model = await ResultAsync.fromPromise(
            reads.add(() => readModel(url, signal, opts), { signal }),
            (cause) => cause,
        ).match(
            (read) => read,
            (cause): ModelRead => ({ kind: "failed", cause }),
        );
        switch (model.kind) {
            case "read":
                return c.body(model.bytes, 200, { "Content-Type": contentTypeOf(name), "X-Content-Type-Options": "nosniff", "Cache-Control": "no-store" });
            case "gone":
                return apiError(c, "not_found", "AlphaFold DB does not have this version of the model.");
            case "tooLarge":
                return apiError(c, "body_too_large", `The model is larger than ${formatIecBytes(MODEL_MAX_BYTES)}.`);
            case "failed":
                if (!client.aborted) getLogger("server").warn({ err: model.cause, name }, "could not read a model of AlphaFold DB");
                return apiError(c, "unavailable", "AlphaFold DB did not give the model. Try again later.");
            default: {
                const exhaustive: never = model;
                throw new Error(`unhandled model: ${JSON.stringify(exhaustive)}`);
            }
        }
    });

    return routes;
}
