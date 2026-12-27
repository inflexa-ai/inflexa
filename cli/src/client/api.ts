import { randomBytes } from "node:crypto";

import { err, errAsync, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import { apiErrorSchema, type ApiError } from "../api/common.ts";
import { INSTALL_CHANNELS, type ServerDiscovery } from "../api/server.ts";
import type { JsonParseError } from "../extensions/json.ext.ts";
import { readPrefix } from "../lib/bytes.ts";
import { env, terminalText, visibleRow, visibleText } from "../lib/env.ts";
import { errnoCode, readFileResult, type FsError } from "../lib/fs.ts";
import { foreignHost, isPidAlive } from "../lib/lock.ts";
import { ensureLoopbackProxyBypass } from "../lib/loopback_proxy.ts";
import { isServerProof, SERVER_PROOF_PATH } from "../lib/server_proof.ts";
import { withoutPrefix, withoutSuffix } from "../lib/text.ts";

/** Where a client sends its requests, and the bearer token that it sends with each one. */
export type ServerEndpoint = {
    readonly baseUrl: string;
    readonly token: string;
};

/** Why a request to the local server failed. */
export type ClientError =
    /** No server answers: no usable discovery file (no server runs), or no listener on the port. */
    | { type: "unreachable"; reason: "not_running" | "connection_failed"; baseUrl: string; cause: unknown }
    /** A program answers at the address and did not prove that it is the server of the discovery file. It got no token and no request. */
    | { type: "unproven"; baseUrl: string }
    /** The caller aborted the request through its signal. */
    | { type: "aborted" }
    /** The server answered with an error status and an {@link ApiError} body. */
    | { type: "http"; status: number; body: ApiError }
    /** The body is not JSON, or an error body is not an {@link ApiError}. */
    | { type: "bad_json"; status: number; detail: string };

/** The method of a request to the local server. */
export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";

/** The parts of a request that a fetcher supplies. */
export type ApiRequest = {
    /** Sent as the JSON body. */
    readonly body?: unknown;
    readonly signal?: AbortSignal;
    /** More request headers, for a value that must not ride the URL, for example a secret. */
    readonly headers?: Record<string, string>;
};

/** How a client finds the server and sends a request. Tests replace both. */
export type ClientOpts = {
    /**
     * The server that proved itself for this one request ({@link proveServer}). Each request asks again, because a
     * different program can take the port at any time after the end of the server.
     */
    readonly discover: (signal?: AbortSignal) => ResultAsync<ServerEndpoint, ClientError>;
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
};

/** The production {@link ClientOpts}: the discovery file of this build channel, and the global `fetch`. */
export const DEFAULT_CLIENT_OPTS: ClientOpts = {
    discover: discoverServer,
    fetch: (url, init) => fetch(url, init),
};

/** The base URL of a server on `port`. The server binds `127.0.0.1` only. */
export function serverBaseUrl(port: number): string {
    return `http://127.0.0.1:${port}`;
}

const discoverySchema = z.object({
    pid: z.number().int().positive(),
    port: z.number().int().min(1).max(65535),
    token: z.string().min(1),
    // A message prints the version and the host, and a different process wrote the file.
    version: z.string().transform(visibleText),
    apiVersion: z.number().int(),
    startedAt: z.string(),
    channel: z.enum(["development", "production"]),
    // A server of an older version writes no identity. Its file must still read, so that a client after an
    // update can find that server and stop it: the pid probe then decides alone.
    machine: z.string().nullable().default(null),
    host: z.string().transform(visibleText).nullable().default(null),
    processStart: z.string().nullable().default(null),
    // A message reads the install, and nothing decides by it. A channel that a later server adds must not turn
    // the whole file into "no server", thus a value that this client cannot read becomes null.
    install: z
        .object({ path: z.string(), channel: z.enum(INSTALL_CHANNELS) })
        .nullable()
        .default(null)
        .catch(null),
});

/**
 * The discovery file at `path`, or `null` when no usable file is there: an absent file, or a file that is not
 * a discovery record. The error channel holds a file that exists but cannot be read.
 */
export function readServerDiscovery(path: string = env.serverFilePath): Result<ServerDiscovery | null, FsError> {
    return (
        readFileResult(path, "read the server discovery file")
            .map((raw): ServerDiscovery | null => JSON.parseWith(raw, discoverySchema))
            // `readFileSync` throws a Node errno error. A cause with no `code` reads as a failure that is not ENOENT.
            .orElse((e) => (errnoCode(e.cause) === "ENOENT" ? ok(null) : err(e)))
    );
}

/** More than each proof holds. A program that is not the server can send any length. */
const PROOF_MAX_BYTES = 1024;

/**
 * Make sure that the listener at `endpoint` holds the token, before it gets the token or a request. The listener gets a
 * new random nonce and nothing else, thus the answer to an old nonce is no proof. A proxy of the environment could pass on a
 * correct proof and then read the request, thus this and each later request go with no proxy.
 */
export function proveServer(endpoint: ServerEndpoint, fetchFn: ClientOpts["fetch"], signal?: AbortSignal): ResultAsync<ServerEndpoint, ClientError> {
    ensureLoopbackProxyBypass();
    const { baseUrl, token } = endpoint;
    const nonce = randomBytes(32).toString("hex");
    // A redirect would send the nonce to a server that can answer it.
    const init: RequestInit = signal === undefined ? { redirect: "manual" } : { redirect: "manual", signal };
    return ResultAsync.fromPromise(
        fetchFn(`${baseUrl}${SERVER_PROOF_PATH}?nonce=${nonce}`, init).then(async (response) => readPrefix(response.body, PROOF_MAX_BYTES)),
        (cause) => connectionError(baseUrl, signal, cause),
    ).andThen((answer): Result<ServerEndpoint, ClientError> => {
        if (answer.end === "fault") return err(connectionError(baseUrl, signal, answer.cause));
        return isServerProof(answer.text, token, Number(new URL(baseUrl).port), nonce) ? ok(endpoint) : err({ type: "unproven", baseUrl });
    });
}

/**
 * Find the local server through its discovery file: its port, and the token that it wrote at its start. The
 * file is read again at each request, thus a client that outlives a server restart sends the new token. A file whose
 * process on this machine is gone names no server, whatever listens on its port.
 */
function discoverServer(signal?: AbortSignal): ResultAsync<ServerEndpoint, ClientError> {
    const baseUrl = serverBaseUrl(env.serverPort);
    return readServerDiscovery()
        .mapErr((e): ClientError => ({ type: "unreachable", reason: "not_running", baseUrl, cause: e.cause }))
        .asyncAndThen((discovery) => {
            const gone = discovery === null || (foreignHost({ ...discovery, start: discovery.processStart }) === null && !isPidAlive(discovery.pid));
            return gone
                ? errAsync<ServerEndpoint, ClientError>({ type: "unreachable", reason: "not_running", baseUrl, cause: null })
                : proveServer({ baseUrl: serverBaseUrl(discovery.port), token: discovery.token }, DEFAULT_CLIENT_OPTS.fetch, signal);
        });
}

/**
 * Who reads the messages of {@link describeClientError} in this process: a command, or the chat. A send of the
 * chat does not start a server, as a command does: the chat offers the start in a dialog.
 */
export type ClientSurface = "command" | "chat";

let surface: ClientSurface = "command";

/** Name the {@link ClientSurface} of this process. The chat sets `chat` one time, before it renders. */
export function setClientSurface(next: ClientSurface): void {
    surface = next;
}

/** What a person does about a listener that did not prove itself. A server of an older version cannot do it. */
export function unprovenMessage(baseUrl: string): string {
    return `The program at ${baseUrl} did not prove that it is your Inflexa server, thus it got nothing. A server of an older version cannot prove it: run \`inflexa server stop\`, then start it again.`;
}

/**
 * One line for a person, for each {@link ClientError}. An unreachable server says what starts one on the
 * {@link ClientSurface} of this process, and names the command that shows the server.
 */
export function describeClientError(e: ClientError): string {
    switch (e.type) {
        case "unreachable": {
            const missing =
                e.reason === "not_running" ? `No Inflexa server runs: ${env.serverFilePath} names none.` : `No Inflexa server answers at ${e.baseUrl}.`;
            const starter =
                surface === "chat"
                    ? "This chat offers to start it, and each `inflexa` command starts it too."
                    : "The next inflexa command that needs a server starts it.";
            return `${missing} ${starter} \`inflexa server status\` shows it.`;
        }
        case "unproven":
            return unprovenMessage(e.baseUrl);
        case "aborted":
            return "The request to the Inflexa server was canceled.";
        case "http":
            return `${e.body.message} (HTTP ${e.status} ${e.body.error})`;
        case "bad_json":
            return `The Inflexa server sent a body that is not the expected JSON (HTTP ${e.status}): ${e.detail}`;
        default: {
            const exhaustive: never = e;
            throw new Error(`unhandled client error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/**
 * Send one JSON request to the local server, and give the JSON body of a success status as `T`.
 *
 * `T` is not validated at runtime. The server builds each body from the same `src/api/` type, and a command
 * connects only to a server of the same `apiVersion` (`ensureServer` in client/server.ts), thus the declared
 * type is the shape that arrives.
 */
export function request<T>(method: HttpMethod, path: string, req: ApiRequest = {}, opts: ClientOpts = DEFAULT_CLIENT_OPTS): ResultAsync<T, ClientError> {
    return send(method, path, req, "application/json", opts).andThen(({ response, baseUrl }) =>
        readJsonBody(response, baseUrl, req.signal).andThen((body): Result<T, ClientError> => {
            if (!response.ok) return err(errorFromBody(response.status, body));
            return ok(trustWireBody<T>(body));
        }),
    );
}

/** The first wait before a broken stream opens again, and the longest one. The wait doubles between the two. */
const STREAM_RETRY_FIRST_MS = 1_000;
const STREAM_RETRY_MAX_MS = 10_000;

/** The wait before a stream opens again after `breaks` breaks in a row: 1 s, 2 s, 4 s, up to 10 s. */
export function streamRetryDelayMs(breaks: number): number {
    return Math.min(STREAM_RETRY_MAX_MS, STREAM_RETRY_FIRST_MS * 2 ** Math.max(0, breaks - 1));
}

/**
 * Open an SSE response of the local server, and give its frames as they arrive.
 *
 * A refusal before the first frame is a JSON error body with an error status, thus it comes back on the
 * error channel of the result, the same as from {@link request}. After the stream opens, an error is a
 * frame of the stream, or a `connection_failed` item when the connection breaks.
 */
export function streamRequest<T>(
    method: HttpMethod,
    path: string,
    req: ApiRequest = {},
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<AsyncGenerator<Result<T, ClientError>>, ClientError> {
    return openStream<T>(method, path, req, opts).map((stream) => stream.frames);
}

/** An open SSE response: its headers, and its frames as they arrive. */
export type OpenStream<T> = {
    readonly headers: Headers;
    readonly frames: AsyncGenerator<Result<T, ClientError>>;
};

/** {@link streamRequest}, with the response headers, for a stream whose header names the resource, for example the turn id of a chat turn. */
export function openStream<T>(
    method: HttpMethod,
    path: string,
    req: ApiRequest = {},
    opts: ClientOpts = DEFAULT_CLIENT_OPTS,
): ResultAsync<OpenStream<T>, ClientError> {
    return send(method, path, req, "text/event-stream", opts).andThen(({ response, baseUrl }) => {
        if (!response.ok) return readJsonBody(response, baseUrl, req.signal).andThen((body) => errAsync(errorFromBody(response.status, body)));
        if (response.body === null) return errAsync<never, ClientError>({ type: "bad_json", status: response.status, detail: "the stream has no body" });
        return okAsync({ headers: response.headers, frames: readSseFrames<T>(response.body, baseUrl) });
    });
}

/**
 * Parse an SSE body into its frames. Each frame of this API is one `data:` line of JSON and a blank line.
 * A comment line (the `: open` line at the start of a stream, and the `: ping` heartbeat of the server) and
 * a field other than `data:` carry nothing for the reader. A frame that is not JSON gives a `bad_json` item, and the reader continues with the next one.
 * A broken connection gives one `connection_failed` item, then the reader ends.
 */
export async function* readSseFrames<T>(body: ReadableStream<Uint8Array>, baseUrl: string): AsyncGenerator<Result<T, ClientError>> {
    const reader = body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    let data: string[] = [];
    try {
        for (;;) {
            const chunk = await ResultAsync.fromPromise(reader.read(), (cause): ClientError => ({
                type: "unreachable",
                reason: "connection_failed",
                baseUrl,
                cause,
            }));
            if (chunk.isErr()) {
                // typecheck-disable-next-line must-use-result -- a yielded Result is consumed by the `for await` of the caller, which the rule cannot follow
                yield err(chunk.error);
                return;
            }
            if (chunk.value.done) return;
            buffer += decoder.decode(chunk.value.value, { stream: true });
            for (let newline = buffer.indexOf("\n"); newline !== -1; newline = buffer.indexOf("\n")) {
                const line = withoutSuffix(buffer.slice(0, newline), "\r");
                buffer = buffer.slice(newline + 1);
                if (line === "") {
                    // typecheck-disable-next-line must-use-result -- a yielded Result is consumed by the `for await` of the caller, which the rule cannot follow
                    if (data.length > 0) yield parseFrame<T>(data.join("\n"));
                    data = [];
                } else if (line.startsWith("data:")) {
                    data.push(withoutPrefix(line.slice("data:".length), " "));
                }
            }
        }
    } finally {
        // A consumer that stops early leaves the body open. The cancel releases the connection, and a
        // cancel of a finished stream is a no-op.
        void reader.cancel().catch(() => undefined);
    }
}

function send(
    method: HttpMethod,
    path: string,
    req: ApiRequest,
    accept: string,
    opts: ClientOpts,
): ResultAsync<{ response: Response; baseUrl: string }, ClientError> {
    return opts.discover(req.signal).andThen((endpoint) => {
        // Each optional key stays absent, not `undefined`: `fetch` turns the header record into `Headers`, where an
        // `undefined` value becomes the text "undefined", and `opts.fetch` is a replaceable function that can tell a
        // missing `body` or `signal` from an `undefined` one. A caller header passes through as it is.
        const headers: Record<string, string> = { ...req.headers, Authorization: `Bearer ${endpoint.token}`, Accept: accept };
        const init: RequestInit = { method, headers };
        if (req.body !== undefined) {
            headers["Content-Type"] = "application/json";
            init.body = JSON.stringify(req.body);
        }
        if (req.signal !== undefined) init.signal = req.signal;
        return ResultAsync.fromPromise(opts.fetch(`${endpoint.baseUrl}${path}`, init), (cause) => connectionError(endpoint.baseUrl, req.signal, cause)).map(
            (response) => ({ response, baseUrl: endpoint.baseUrl }),
        );
    });
}

/** The parsed JSON body. A body that is not JSON is a `bad_json` error that carries the start of the text. */
function readJsonBody(response: Response, baseUrl: string, signal: AbortSignal | undefined): ResultAsync<unknown, ClientError> {
    return ResultAsync.fromPromise(response.text(), (cause) => connectionError(baseUrl, signal, cause)).andThen((text) =>
        parseJson(text).mapErr((): ClientError => ({ type: "bad_json", status: response.status, detail: visibleRow(text.slice(0, 200)) })),
    );
}

/** A failed fetch or body read: `aborted` when the caller aborted, else the connection broke. */
function connectionError(baseUrl: string, signal: AbortSignal | undefined, cause: unknown): ClientError {
    return signal?.aborted ? { type: "aborted" } : { type: "unreachable", reason: "connection_failed", baseUrl, cause };
}

/**
 * `unknown`: the body is external input until a caller gives it a type. Each text of it can come from a model, a file
 * name, or a log, and the terminal library draws a control character as it is, thus none passes here.
 */
function parseJson(text: string): Result<unknown, JsonParseError> {
    return JSON.parseResult(text, z.unknown()).andThen(cleanJson);
}

/**
 * `value` with {@link terminalText} on each text and each property name: a name can be the id that another text holds.
 * Two names that become equal are an error, because one of the two values would go with no sign of it. The walk has its
 * own stack: `JSON.parse` reads a depth at which a recursion overflows. It changes `value` in place, which only `parseJson` holds.
 */
function cleanJson(value: unknown): Result<unknown, JsonParseError> {
    const root = { value };
    const open: object[] = [root];
    for (let node = open.pop(); node !== undefined; node = open.pop()) {
        const entries: [string, unknown][] = Object.entries(node);
        for (const [key, item] of entries) {
            const name = Array.isArray(node) ? key : terminalText(key);
            const clean = typeof item === "string" ? terminalText(item) : item;
            if (clean instanceof Object) open.push(clean);
            if (name === key && clean === item) continue;
            if (name !== key) {
                if (Object.hasOwn(node, name)) return err({ type: "malformed", cause: new Error("two property names differ only in a control character") });
                Reflect.deleteProperty(node, key);
            }
            // Not an assignment: an assignment to the name `__proto__` sets the prototype.
            Object.defineProperty(node, name, { value: clean, writable: true, enumerable: true, configurable: true });
        }
    }
    return ok(root.value);
}

/**
 * The one place where the client trusts the shape of a success body or an SSE frame, and gives it the type `T`
 * that the caller names. The body is not validated: a schema for each wire type of `src/api/` would turn a
 * mismatch into `bad_json`, which is not the behavior of the client.
 */
// oxlint-disable-next-line typescript/no-unnecessary-type-parameters -- `T` appears only in the return type because this is the one trusted cast of the client: each caller names the wire type that its route sends
function trustWireBody<T>(value: unknown): T {
    // SAFETY: (1) One checkout builds the server routes and the client fetchers from the same `src/api/` types, so
    // the declared `T` is the shape that the route sends. (2) A command connects through `ensureServer`, and the TUI
    // through its boot hook, and each of the two refuses a server of a different `apiVersion`. (3) Accepted residual:
    // `request` does not check the version itself, so it does not detect a version difference for a call that no
    // earlier check precedes, or for a server that a different build replaces during one client session.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the wire types, not a runtime check, carry the shape; a schema for each wire type would turn a mismatch into `bad_json`
    return value as T;
}

function parseFrame<T>(data: string): Result<T, ClientError> {
    return parseJson(data)
        .map((frame) => trustWireBody<T>(frame))
        .mapErr((): ClientError => ({ type: "bad_json", status: 200, detail: visibleRow(data.slice(0, 200)) }));
}

function errorFromBody(status: number, body: unknown): ClientError {
    const parsed = apiErrorSchema.safeParse(body);
    return parsed.success
        ? { type: "http", status, body: { ...parsed.data, message: visibleRow(parsed.data.message) } }
        : { type: "bad_json", status, detail: "the error body is not an API error" };
}
