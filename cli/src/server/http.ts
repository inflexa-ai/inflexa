import { isAbsolute } from "node:path";

import type { Context, Env, MiddlewareHandler } from "hono";
import { err, ok, type Result } from "neverthrow";
import { z, type ZodType } from "zod";
import type { Querier } from "@inflexa-ai/harness/state/db.js";

import { API_ERROR_STATUS, DEFAULT_PER_PAGE, MAX_PER_PAGE, type ApiError, type ApiErrorCode, type ListEnvelope, type PageQuery } from "../api/common.ts";
import { type RuntimeUnavailableDetails, type ServerBootState } from "../api/server.ts";
import { readPrefix } from "../lib/bytes.ts";
import { getLogger } from "../lib/log.ts";
import { isAsciiDigits } from "../lib/text.ts";
import { runEvery } from "../lib/timer.ts";
import type { HarnessRuntime } from "../modules/harness/runtime.ts";
import type { ServerBoot } from "./boot.ts";

/**
 * The part of the runtime handle that a route reads to query Postgres. The harness reads take a {@link Querier},
 * which a real `Pool` and a test stand-in that answers `query` both satisfy.
 */
export type PoolRuntime = {
    /** For a write. */
    readonly pool: Querier;
    /** For each read: it has a time limit, and it refuses a write. */
    readonly reads: Querier;
};

/**
 * The Hono environment of each route: `runtime` is set by {@link requireRuntime}, for the routes behind it.
 * A route that only reads the pool, or passes the handle to an injected read, is generic over `R`, and a test
 * gives a small handle for `R`.
 */
export type ServerEnv<R = HarnessRuntime> = {
    Variables: {
        runtime: R;
        /** Set by the credential check of `/api/*`: what the request proved. Unset on the sign-in route, which a nonce guards. */
        credential: "bearer" | "cookie";
    };
};

/**
 * The members of the `Bun.serve` server that a route reads. `Bun.serve` passes its server as the second argument of
 * `fetch`, which Hono gives as `c.env`. A request that no socket carries, an in-process `app.request()` of a test,
 * has no `c.env`, thus each read tolerates its absence. Hono types `c.env` as `any` for a bare `Context`, so the
 * listener functions take the environment as a type parameter that names these members.
 */
type ListenerBindings = {
    readonly port?: number;
    readonly timeout?: (request: Request, seconds: number) => void;
};

type ListenerEnv = Env & { Bindings?: ListenerBindings };

/**
 * The port that the listener bound, or `undefined` for a request that no socket carried, an in-process
 * `app.request()` of a test. `listen` in serve.ts gives `app.fetch` to `Bun.serve`, which passes its server as the
 * second argument of `fetch`. Hono gives that argument as `c.env`.
 */
export function listenerPort<E extends ListenerEnv>(c: Context<E>): number | undefined {
    const server: ListenerBindings | undefined = c.env;
    return server?.port;
}

/** Whether a decoded segment of a path is one safe segment: not empty, no separator, no NUL byte, and not `.` or `..`. */
export function isSafeId(id: string): boolean {
    return id !== "" && id !== "." && id !== ".." && !id.includes("/") && !id.includes("\\") && !id.includes("\0");
}

/**
 * The decoded segments of the path of the request after its first segment `prefix`, or `null` for a path under a
 * different prefix or with a segment that does not decode.
 */
export function pathSegments(c: Context, prefix: string): string[] | null {
    const raw = new URL(c.req.url).pathname.split("/").slice(1);
    if (raw[0] !== prefix) return null;
    try {
        return raw.slice(1).map((segment) => decodeURIComponent(segment));
    } catch {
        // A segment with a bad percent escape names no file.
        return null;
    }
}

/** An error response: the {@link ApiError} body, with the HTTP status of its code. */
export function apiError(c: Context, code: ApiErrorCode, message: string, details?: unknown): Response {
    const body: ApiError = details === undefined ? { error: code, message } : { error: code, message, details };
    return c.json(body, API_ERROR_STATUS[code]);
}

/**
 * The 500 `internal_error` response for a module or db `Result` that failed for a reason that the client
 * cannot act on, for example a `DbError` of type `query_failed`. The cause goes to the log only.
 */
export function internalError(c: Context, cause: unknown, action: string): Response {
    getLogger("server").error({ err: cause, method: c.req.method, path: c.req.path }, `could not ${action}`);
    return apiError(c, "internal_error", "The server failed to handle the request.");
}

/** The byte limit of a JSON body that {@link readBody} reads, for a route that states no limit of its own. */
export const MAX_BODY_BYTES = 1024 * 1024;

/** The body limit of a route that carries a list of source paths (local-server, "A JSON body has a byte limit"). */
export const SOURCE_PATHS_BODY_MAX_BYTES = 16 * MAX_BODY_BYTES;

/** A path of a request body. The client resolves a relative path against its own folder, never the server. */
export const absolutePath = z.string().refine((path) => isAbsolute(path), "The path must be absolute.");

/** Options of {@link readBody}. */
export type ReadBodyOpts = {
    /** True for a route that a client can call with no body: an empty body then reads as `{}`. */
    readonly optional?: boolean;
    /** The byte limit of the body, for a route that states its own limit. The default is {@link MAX_BODY_BYTES}. */
    readonly maxBytes?: number;
    /** The message for a person about a body that `schema` refuses, or `undefined` for the general one. */
    readonly messageOf?: (error: z.ZodError) => string | undefined;
};

/**
 * The JSON body of the request, validated by `schema`. The error channel holds the response to send: 413
 * `body_too_large` for a body above the limit, 400 `invalid_json` for a body that is not JSON, and 400
 * `validation_error` with bounded `{ formErrors, fieldErrors }` in `details` for a body that `schema` refuses.
 */
export async function readBody<T>(c: Context, schema: ZodType<T>, opts: ReadBodyOpts = {}): Promise<Result<T, Response>> {
    const maxBytes = opts.maxBytes ?? MAX_BODY_BYTES;
    const tooLarge = (): Response => apiError(c, "body_too_large", `The body is larger than ${maxBytes} bytes.`);
    // A chunked body has no `Content-Length`, thus the bound of the read is the limit, and the header only refuses early.
    if (Number(c.req.header("Content-Length")) > maxBytes) {
        // The refusal does not wait for the cancel, and a cancel that fails changes nothing.
        void c.req.raw.body?.cancel().catch(() => undefined);
        return err(tooLarge());
    }
    const body = await readPrefix(c.req.raw.body, maxBytes);
    if (body.end === "bound") return err(tooLarge());
    if (body.end === "fault") return err(apiError(c, "invalid_json", "The body is not JSON."));
    const parsed = JSON.parseResult(opts.optional === true && body.text.trim() === "" ? "{}" : body.text, schema);
    if (parsed.isOk()) return ok(parsed.value);
    if (parsed.error.type === "malformed") return err(apiError(c, "invalid_json", "The body is not JSON."));
    const refused = parsed.error.error;
    return err(apiError(c, "validation_error", opts.messageOf?.(refused) ?? "A field of the body is not correct.", boundedValidationDetails(refused)));
}

const MAX_VALIDATION_FIELDS = 20;
const MAX_VALIDATION_ERRORS_PER_FIELD = 3;
const MAX_VALIDATION_MESSAGE_CHARS = 256;

function clipMessage(message: string): string {
    return message.length > MAX_VALIDATION_MESSAGE_CHARS ? `${message.slice(0, MAX_VALIDATION_MESSAGE_CHARS)}…` : message;
}

/** Bound validation error details so a request with many invalid elements cannot expand into a huge error response. */
function boundedValidationDetails(error: z.ZodError): { formErrors: string[]; fieldErrors: Record<string, string[]> } {
    const formErrors: string[] = [];
    // Use a Map so external keys such as `constructor` or `toString` never hit Object.prototype.
    const fields = new Map<string, string[]>();
    for (const issue of error.issues) {
        const key = issue.path[0];
        if (key === undefined) {
            if (formErrors.length < MAX_VALIDATION_ERRORS_PER_FIELD) formErrors.push(clipMessage(issue.message));
            continue;
        }
        const field = String(key);
        const existing = fields.get(field);
        if (existing === undefined) {
            if (fields.size >= MAX_VALIDATION_FIELDS) continue;
            fields.set(field, [clipMessage(issue.message)]);
            continue;
        }
        if (existing.length < MAX_VALIDATION_ERRORS_PER_FIELD) existing.push(clipMessage(issue.message));
    }
    return { formErrors, fieldErrors: Object.fromEntries(fields) };
}

/**
 * A count from a query value: a positive integer, at most `max` ({@link MAX_PER_PAGE} when the caller names
 * none). A value that is absent, or that is not a positive integer, gives `fallback`.
 */
export function parseCount(value: string | undefined, fallback: number, max: number = MAX_PER_PAGE): number {
    const count = value !== undefined && isAsciiDigits(value) && Number(value) > 0 ? Number(value) : fallback;
    return Math.min(count, max);
}

/**
 * The page that the `page` and `perPage` query values ask for. A value that is not a non-negative integer
 * (`page`) or a positive integer (`perPage`) falls back to the default and never gives a 400. A `perPage`
 * above {@link MAX_PER_PAGE} gives that cap.
 */
export function parsePage(page: string | undefined, perPage: string | undefined): PageQuery {
    const count = parseCount(perPage, DEFAULT_PER_PAGE);
    // A route multiplies the page by the count into an offset, thus a page whose offset is not a safe integer is a bad value.
    const pageNumber = page !== undefined && isAsciiDigits(page) && Number.isSafeInteger(Number(page) * count) ? Number(page) : 0;
    return { page: pageNumber, perPage: count };
}

/** An absent or empty query value is no filter, the same rule as the empty `project` of the analysis list. */
export function filterValue(value: string | undefined): string | undefined {
    return value === undefined || value === "" ? undefined : value;
}

/** A list response: `items` (one page) under `key`, with the paging fields over `total` items. */
export function listEnvelope<K extends string, T>(key: K, items: T[], total: number, page: PageQuery): ListEnvelope<K, T> {
    // SAFETY: a computed key widens to `string` in TypeScript, and no annotation carries a mapped type over the generic `K`.
    // The object carries exactly one items key, which is `key`, and the paging fields of `ListPage`.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the literal key `K` cannot be restored by an annotation (see SAFETY)
    return { [key]: items, total, page: page.page, perPage: page.perPage, hasMore: (page.page + 1) * page.perPage < total } as ListEnvelope<K, T>;
}

/**
 * A middleware for each route that needs the harness runtime. Until the boot is ready it gives 503
 * `unavailable`, with the boot phase in `details.phase` and the step in `details.step`. After that it sets `runtime` for the handler.
 */
export function requireRuntime<R>(boot: ServerBoot<R>): MiddlewareHandler<ServerEnv<R>> {
    return async (c, next) => {
        const runtime = boot.runtime();
        if (runtime === null) {
            const state = boot.state();
            return apiError(c, "unavailable", unavailableMessage(state), unavailableDetails(state));
        }
        c.set("runtime", runtime);
        await next();
    };
}

/**
 * The `details` of a 503 `unavailable` body: the phase, and the step. In `starting` the step is the one that
 * runs now, or `null` before the first step. In `failed` it is the step that failed, or `null` for a fault
 * before the first step. `setup_required` and a ready boot have no step.
 */
export function unavailableDetails(state: ServerBootState): RuntimeUnavailableDetails {
    switch (state.phase) {
        case "setup_required":
            return { phase: state.phase, step: null };
        case "starting":
            return { phase: state.phase, step: state.boot.step?.id ?? null };
        case "failed":
            return { phase: state.phase, step: state.failedStep };
        case "ready":
            return { phase: state.phase, step: null };
        default: {
            const exhaustive: never = state;
            throw new Error(`unhandled boot phase: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * The 503 message for a person: the phase, the cause of a failed boot, and the command after which the server
 * boots again. A command prints it as its remedy, thus it names no API route.
 */
function unavailableMessage(state: ServerBootState): string {
    if (state.phase === "setup_required") {
        const remedy = state.missing.includes("terminal_setup")
            ? "An `inflexa setup` run holds the settings that the boot reads. The server boots when that run ends."
            : "Finish these setup steps in Inflexa Pro or in the chat.";
        return `The Inflexa server needs setup before it boots its runtime (phase \`setup_required\`). Missing: ${state.missing.join(", ")}.\n  ${remedy}`;
    }
    if (state.phase !== "failed") return "The Inflexa server is still booting its runtime (phase `starting`). Try again in a moment.";
    const after =
        state.bootError.code === "sign_in_required" ? "The server boots again after the sign-in." : "Then run `inflexa up`: the server boots again after it.";
    return `The Inflexa server could not boot its runtime (phase \`failed\`). ${state.bootError.message}\n  ${after}`;
}

/**
 * Lift the 10 s idle timeout of `Bun.serve` for this request. Call it in a route whose work can run for longer
 * than 10 s before the response, for example a hash of a large input set or a wait behind the farm queue.
 * Bun closes a connection with no byte for 10 s, and the client then gets no response.
 *
 * Bun 1.4.0 closes only a request with no body, for example a GET or a POST that a client sends with no body.
 * A route that reads a JSON body has no need of the call. `machine.test.ts` pins both sides over a real listener.
 */
export function holdConnection<E extends ListenerEnv>(c: Context<E>): void {
    // `app.request()` in a test passes no server, thus the call is a no-op there.
    const server: ListenerBindings | undefined = c.env;
    server?.timeout?.(c.req.raw, 0);
}

/** The interval of the `: ping` comment on an open SSE stream. `Bun.serve` closes a connection that is silent for 10 s. */
export const SSE_PING_MS = 5_000;

/** The send side of an open SSE stream. */
export type SseWriter = {
    /** Sends one `data: <JSON>` frame, after an `id:` line when `id` is given. After the client disconnects it does nothing. */
    send(frame: unknown, id?: string): void;
    /** Aborts when the client disconnects. */
    readonly signal: AbortSignal;
};

/** The options of {@link sseResponse}. Tests shorten the ping interval. */
export type SseOpts = {
    readonly pingMs: number;
    /** Extra response headers, for example a turn id. */
    readonly headers: Record<string, string>;
};

/** The production {@link SseOpts}. */
export const DEFAULT_SSE_OPTS: SseOpts = { pingMs: SSE_PING_MS, headers: {} };

/**
 * An SSE response whose frames `produce` sends. Each frame is `data: <JSON>` and a blank line, with no
 * `event:` field. A frame with an id carries an `id:` line first, and a client sends it back as `Last-Event-ID`. The stream sends the comment `: open` at once, and `: ping` each
 * `pingMs`. It closes when `produce` settles. A rejected `produce` closes the stream too, after a log line: an error that a client must see
 * is a frame that `produce` sends before it settles.
 */
export function sseResponse(produce: (writer: SseWriter) => Promise<void>, opts: SseOpts = DEFAULT_SSE_OPTS): Response {
    const encoder = new TextEncoder();
    const disconnect = new AbortController();
    let open = true;
    let stopPing: (() => void) | undefined;

    const body = new ReadableStream<Uint8Array>({
        start(controller) {
            const write = (text: string): void => {
                if (open) controller.enqueue(encoder.encode(text));
            };
            const close = (): void => {
                if (!open) return;
                open = false;
                stopPing?.();
                controller.close();
            };
            // `Bun.serve` sends the response headers with the first body bytes. The headers carry the id that a
            // client needs to abort the work, thus they cannot wait for the first frame of a slow producer.
            write(": open\n\n");
            stopPing = runEvery(opts.pingMs, () => write(": ping\n\n"));
            const writer: SseWriter = {
                send: (frame, id) => write(`${id === undefined ? "" : `id: ${id}\n`}data: ${JSON.stringify(frame)}\n\n`),
                signal: disconnect.signal,
            };
            void produce(writer).then(close, (cause: unknown) => {
                getLogger("server").error({ err: cause }, "an SSE producer failed");
                close();
            });
        },
        cancel() {
            open = false;
            stopPing?.();
            disconnect.abort();
        },
    });

    return new Response(body, { headers: { "Content-Type": "text/event-stream", "Cache-Control": "no-cache", ...opts.headers } });
}
