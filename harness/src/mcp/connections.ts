/**
 * The MCP client of the harness. Each call runs in the harness process on the host, never in the sandbox. The harness
 * connects to a server at its first use and keeps the connection in a pool of fixed size. The pool keys a connection
 * on the credential owner, the credential source, and the config of the server, thus a connection of one authorization
 * never serves another.
 */

import { createHash } from "node:crypto";
import {
    Client,
    ProtocolError,
    SdkErrorCode,
    SdkHttpError,
    StreamableHTTPClientTransport,
    UnauthorizedError,
    type Tool as McpTool,
} from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { err, ok } from "neverthrow";
import { z } from "zod";

import type { McpAgentTools, McpServerFailure, McpToolSource } from "../catalog/equip.js";
import { credentialOwnerKey, credentialOwnerLevel } from "../catalog/owner.js";
import type { ResolvedCatalog } from "../catalog/resolve.js";
import { HostOutage, hostFailureOf, SignInRequired, type SignInNeed } from "../catalog/sign-in.js";
import type { CatalogOwner, McpServerConfig } from "../catalog/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { errorMessageOf, errorNameOf } from "../lib/thrown.js";
import type { Tool, ToolError } from "../tools/define-tool.js";
import { mcpToolNames } from "./names.js";
import { fetchOAuth, isFormPost } from "./oauth.js";
import { mcpOutputOf, type McpToolOutput } from "./result.js";

/** The time that a connect or a listing of tools can take before the server counts as absent. */
const CONNECT_TIMEOUT_MS = 30_000;

/** The most connections that the pool keeps open by default. */
export const DEFAULT_MCP_MAX_CONNECTIONS = 64;

/** The reason of a server that needs a sign-in. */
export const SIGN_IN_NECESSARY = "sign-in necessary";

const INVALID_HEADERS_MESSAGE = "The MCP header configuration is invalid.";
const HEADER_SOURCE_FAILED_MESSAGE = "The MCP header source did not answer.";
const HEADERS_CHANGED_MESSAGE = "The MCP headers changed during the request.";
const CREDENTIAL_REFUSED_MESSAGE = "the server refused the configured credential";
const POOL_CLOSED_MESSAGE = "The MCP connection pool is closed.";
const SERVER_DID_NOT_ANSWER_MESSAGE = "the server did not answer";
const PROTOCOL_REDIRECT_MESSAGE = "the server redirected from HTTP to HTTPS; configure the final HTTPS address";

const TRANSPORT_HEADERS: ReadonlySet<string> = new Set(["accept", "content-type", "last-event-id"]);
const REDIRECT_STATUSES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const MAX_MCP_TARGETS = 8;

class InvalidMcpHeaderError extends Error {
    override readonly name = "InvalidMcpHeaderError";

    constructor() {
        super(INVALID_HEADERS_MESSAGE);
    }
}

class HeaderSourceError extends Error {
    override readonly name = "HeaderSourceError";

    constructor() {
        super(HEADER_SOURCE_FAILED_MESSAGE);
    }
}

class PoolClosedError extends Error {
    override readonly name = "PoolClosedError";

    constructor() {
        super(POOL_CLOSED_MESSAGE);
    }
}

class HttpToHttpsRedirectError extends Error {
    override readonly name = "HttpToHttpsRedirectError";

    constructor() {
        super(PROTOCOL_REDIRECT_MESSAGE);
    }
}

function parseHeaders(values: Readonly<Record<string, string>>): Headers {
    try {
        const headers = new Headers(values);
        stripTransportHeaders(headers);
        return headers;
    } catch {
        throw new InvalidMcpHeaderError();
    }
}

function stripTransportHeaders(headers: Headers): void {
    for (const name of [...headers.keys()]) {
        if (TRANSPORT_HEADERS.has(name) || name.startsWith("mcp-")) headers.delete(name);
    }
}

function hashHeaders(headers: Headers): string {
    return createHash("sha256")
        .update(JSON.stringify([...headers].sort(([a], [b]) => a.localeCompare(b))))
        .digest("hex");
}

function recordAuthorizationSecrets(secrets: Set<string>, value: string | null): void {
    if (value === null) return;
    const space = value.indexOf(" ");
    const token = space === -1 ? value : value.slice(space + 1).trim();
    if (token.length >= 4) secrets.add(token);
    if (value.length >= 4) secrets.add(value);
}

function secretValuesOf(headers: Headers): Set<string> {
    const secrets = new Set<string>();
    for (const [name, value] of headers) {
        if (name === "authorization") recordAuthorizationSecrets(secrets, value);
        else if (value.length >= 4) secrets.add(value);
    }
    return secrets;
}

function redactSecrets(text: string, secrets: Iterable<string>): string {
    const ordered = [...secrets].sort((a, b) => b.length - a.length);
    let out = text;
    for (const secret of ordered) out = out.replaceAll(secret, "[redacted]");
    return out;
}

function requestUrlOf(target: string | URL | Request): URL {
    return target instanceof Request ? new URL(target.url) : new URL(target.toString());
}

function endpointKey(url: URL): string {
    return `${url.origin}${url.pathname}${url.search}`;
}

async function liveHeaders(
    read: () => Promise<Readonly<Record<string, string>>>,
): Promise<{ readonly headers: Headers; readonly fingerprint: string; readonly secrets: Set<string> }> {
    let values: Readonly<Record<string, string>>;
    try {
        values = await read();
    } catch (failure) {
        if (failure instanceof SignInRequired) throw failure;
        const host = hostFailureOf(failure);
        if (host !== undefined) throw host;
        throw new HeaderSourceError();
    }
    const headers = parseHeaders(values);
    return { headers, fingerprint: hashHeaders(headers), secrets: secretValuesOf(headers) };
}

type PreparedHttp = {
    readonly staticHeaders?: Headers;
    readonly headerFingerprint: string;
    readonly secrets: Set<string>;
};

/** The shape of the config that decides a new connection. Credential objects are keyed separately by identity. */
function fingerprintOf(config: McpServerConfig, headerFingerprint: string | undefined): string {
    const { transport } = config;
    return transport.kind === "stdio"
        ? JSON.stringify(["stdio", transport.command, transport.args, transport.env])
        : JSON.stringify(["http", transport.url, headerFingerprint ?? ""]);
}

function transportOf(
    config: McpServerConfig,
    preparedHttp: PreparedHttp | undefined,
    onStderr: (text: string) => void,
): StdioClientTransport | StreamableHTTPClientTransport {
    const { transport } = config;
    if (transport.kind === "stdio") {
        const stdio = new StdioClientTransport({
            command: transport.command,
            args: [...transport.args],
            // The default environment of the SDK (HOME, PATH, and a few more) and the env of the config. Nothing else of
            // the harness process reaches the server.
            env: { ...getDefaultEnvironment(), ...transport.env },
            stderr: "pipe",
        });
        // A piped stream that nobody reads fills its buffer and stops the server, thus each chunk is read.
        stdio.stderr?.on("data", (chunk: Buffer | string) => onStderr(chunk.toString()));
        return stdio;
    }
    const url = new URL(transport.url);
    const { readHeaders } = transport;
    const configuredKey = endpointKey(url);
    const mcpTargets = new Set<string>([configuredKey]);
    const isOAuthDiscovery = (candidate: URL): boolean => candidate.pathname.startsWith("/.well-known/");
    const rememberMcpTarget = (key: string): void => {
        if (mcpTargets.has(key)) return;
        if (mcpTargets.size >= MAX_MCP_TARGETS) {
            for (const existing of mcpTargets) {
                if (existing !== configuredKey) {
                    mcpTargets.delete(existing);
                    break;
                }
            }
        }
        mcpTargets.add(key);
    };
    // Pass auth unwrapped so the SDK classifies OAuthClientProvider natively, including frozen providers and refresh.
    return new StreamableHTTPClientTransport(url, {
        authProvider: transport.auth,
        fetch: async (target, init) => {
            const requested = requestUrlOf(target);
            const targetKey = endpointKey(requested);
            // OAuth discovery and form-encoded token/revocation calls never receive configured MCP headers.
            if (isOAuthDiscovery(requested) || isFormPost(target, init) || !mcpTargets.has(targetKey)) {
                return fetchOAuth(target, init);
            }
            let headers: Headers;
            if (readHeaders !== undefined) {
                const live = await liveHeaders(readHeaders);
                // A server can bind its MCP session ID to the headers of the handshake.
                if (live.fingerprint !== preparedHttp?.headerFingerprint) throw new HostOutage(HEADERS_CHANGED_MESSAGE);
                headers = live.headers;
            } else {
                headers = new Headers(preparedHttp?.staticHeaders);
            }
            const sourceHeaders = init?.headers !== undefined ? new Headers(init.headers) : target instanceof Request ? target.headers : undefined;
            if (sourceHeaders !== undefined) {
                for (const [name, value] of sourceHeaders) headers.set(name, value);
            }
            if (preparedHttp !== undefined) recordAuthorizationSecrets(preparedHttp.secrets, headers.get("authorization"));
            const response = await fetch(target, { ...init, headers, redirect: "manual" });
            if (REDIRECT_STATUSES.has(response.status)) {
                const location = response.headers.get("location");
                if (location !== null) {
                    let nextUrl: URL | undefined;
                    try {
                        nextUrl = new URL(location, requested);
                    } catch {
                        nextUrl = undefined;
                    }
                    if (nextUrl !== undefined) {
                        if (requested.protocol === "http:" && nextUrl.protocol === "https:") {
                            throw new HttpToHttpsRedirectError();
                        }
                        if (nextUrl.origin === url.origin && !isOAuthDiscovery(nextUrl)) {
                            rememberMcpTarget(endpointKey(nextUrl));
                        }
                    }
                }
            }
            return response;
        },
    });
}

function isUnwrappedTypeError(failure: unknown): boolean {
    return failure instanceof TypeError && failure.cause === undefined && !("code" in failure && failure.code !== undefined);
}

type HttpFailure = {
    readonly reason: string;
    readonly toolError: string;
    readonly retryable: boolean;
    readonly signIn: boolean;
    readonly closeConnection: boolean;
    readonly status?: number;
    readonly protocolCode?: number;
    readonly errorName: string;
};

function safeErrorName(failure: unknown): string {
    return errorNameOf(failure) ?? typeof failure;
}

/**
 * Normalize an HTTP MCP failure into fixed harness text plus at most an HTTP or protocol status code. Raw SDK
 * messages, bodies, stacks, and causes never escape because a server or runtime error can include credential values.
 */
function httpFailureOf(server: string, failure: unknown): HttpFailure {
    const errorName = safeErrorName(failure);
    if (failure instanceof PoolClosedError) {
        return {
            reason: POOL_CLOSED_MESSAGE,
            toolError: `The MCP server ${server} did not answer: ${POOL_CLOSED_MESSAGE}`,
            retryable: false,
            signIn: false,
            closeConnection: false,
            errorName,
        };
    }
    if (failure instanceof InvalidMcpHeaderError || isUnwrappedTypeError(failure)) {
        return {
            reason: INVALID_HEADERS_MESSAGE,
            toolError: `The MCP server ${server} did not answer: ${INVALID_HEADERS_MESSAGE}`,
            retryable: false,
            signIn: false,
            closeConnection: true,
            errorName,
        };
    }
    if (failure instanceof HeaderSourceError) {
        return {
            reason: HEADER_SOURCE_FAILED_MESSAGE,
            toolError: `The MCP server ${server} did not answer: ${HEADER_SOURCE_FAILED_MESSAGE}`,
            retryable: false,
            signIn: false,
            closeConnection: true,
            errorName,
        };
    }
    if (failure instanceof HttpToHttpsRedirectError) {
        return {
            reason: PROTOCOL_REDIRECT_MESSAGE,
            toolError: `The MCP server ${server} did not answer: ${PROTOCOL_REDIRECT_MESSAGE}.`,
            retryable: false,
            signIn: false,
            closeConnection: true,
            errorName,
        };
    }
    if (needsSignIn(failure)) {
        return {
            reason: SIGN_IN_NECESSARY,
            toolError: `The MCP server ${server} refused the stored sign-in. The user must sign in to it again.`,
            retryable: false,
            signIn: true,
            closeConnection: true,
            errorName,
        };
    }
    if (failure instanceof ProtocolError) {
        const code = typeof failure.code === "number" ? failure.code : undefined;
        const reason = code === undefined ? "the server returned a protocol error" : `the server returned protocol error ${code}`;
        return {
            reason,
            toolError: `The MCP server ${server} returned a protocol error${code === undefined ? "." : ` (${code}).`}`,
            retryable: false,
            signIn: false,
            closeConnection: false,
            protocolCode: code,
            errorName,
        };
    }
    if (failure instanceof SdkHttpError) {
        const status = typeof failure.status === "number" ? failure.status : undefined;
        if (status === 401) {
            return {
                reason: CREDENTIAL_REFUSED_MESSAGE,
                toolError: `The MCP server ${server} refused the configured credential.`,
                retryable: false,
                signIn: false,
                closeConnection: true,
                status,
                errorName,
            };
        }
        const reason = status === undefined ? SERVER_DID_NOT_ANSWER_MESSAGE : `the server answered HTTP ${status}`;
        return {
            reason,
            toolError: `The MCP server ${server} did not answer: ${reason}`,
            retryable: true,
            signIn: false,
            closeConnection: true,
            status,
            errorName,
        };
    }
    return {
        reason: SERVER_DID_NOT_ANSWER_MESSAGE,
        toolError: `The MCP server ${server} did not answer.`,
        retryable: true,
        signIn: false,
        closeConnection: true,
        errorName,
    };
}

/**
 * True for a failure that a new sign-in repairs: the host has no token (`SignInRequired`), the server refused the token
 * and no refresh could renew it (`UnauthorizedError`), or the server refused the token again after `onUnauthorized`.
 */
export function needsSignIn(failure: unknown): boolean {
    if (failure instanceof SignInRequired || failure instanceof UnauthorizedError) return true;
    return failure instanceof SdkHttpError && failure.code === SdkErrorCode.ClientHttpAuthentication;
}

/**
 * The tool error of a failed MCP call. A sign-in that the server refuses, and that the host cannot renew, needs the
 * user: the error says so and names the server. Any other failure is a server that did not answer.
 */
export function mcpCallErrorOf(server: string, failure: unknown): ToolError {
    if (needsSignIn(failure)) {
        return { error: `The MCP server ${server} refused the stored sign-in. The user must sign in to it again.`, retryable: false };
    }
    return { error: `The MCP server ${server} did not answer: ${errorMessageOf(failure) ?? "unknown error"}`, retryable: true, cause: failure };
}

/** The server that a config reaches: the URL, or the command of a local server. */
export function mcpTargetOf(config: McpServerConfig): string {
    return config.transport.kind === "stdio" ? config.transport.command : config.transport.url;
}

/** The sign-in of a server: the target and the owner that the host named, else the URL of the server and the level of the catalog. */
function signInNeedOf(failure: unknown, config: McpServerConfig, owner: CatalogOwner): SignInNeed {
    const named = failure instanceof SignInRequired ? failure : undefined;
    return { target: named?.target ?? { kind: "mcp", url: mcpTargetOf(config) }, owner: named?.owner ?? credentialOwnerLevel(owner) };
}

/** The input of an MCP tool: a JSON object. The server validates it against its own schema. */
const McpInputSchema = z.record(z.string(), z.json());

type Connection = {
    readonly client: Promise<Client>;
    readonly isHttp: boolean;
    readonly ownerKey: string;
    readonly url: string;
    readonly authId: number;
    readonly headerId: number;
    readonly headerFingerprint: string;
    readonly secrets: Set<string>;
    /** The calls in flight. The pool closes only a connection with none. */
    inFlight: number;
    closeWhenIdle: boolean;
    closing?: Promise<void>;
};

export type McpConnections = McpToolSource & {
    /** Close each connection. The assembly calls it at shutdown. */
    readonly close: () => Promise<void>;
    /** The last start failure of each server of `owner`, by name. A later start of the server for the owner clears it. */
    readonly failuresOf: (owner: CatalogOwner) => ReadonlyMap<string, McpServerFailure>;
    /** The last start failure of each server name, of each owner. A host with one library for each owner reads it. */
    readonly allFailures: () => ReadonlyMap<string, McpServerFailure>;
    /** The count of open connections. */
    readonly size: () => number;
};

/** The most characters of the error output of a local server that a failure keeps: its last lines. */
const STDERR_TAIL_CHARS = 2000;

export type McpConnectionsDeps = {
    readonly logger?: Logger;
    /** The name and the version that the client gives each server. */
    readonly clientInfo?: { readonly name: string; readonly version: string };
    /** The most idle connections that the pool keeps open. Absent: `DEFAULT_MCP_MAX_CONNECTIONS`. */
    readonly maxConnections?: number;
};

export function createMcpConnections(deps: McpConnectionsDeps = {}): McpConnections {
    const logger = (deps.logger ?? createNoopLogger()).named("mcp");
    const clientInfo = deps.clientInfo ?? { name: "inflexa", version: "1" };
    const maxConnections = deps.maxConnections ?? DEFAULT_MCP_MAX_CONNECTIONS;
    // The insertion order is the order of the last use: a use moves the connection to the end.
    const connections = new Map<string, Connection>();
    // Retired connections still in flight or closing, drained by `close()`.
    const retired = new Set<Connection>();
    // The last start failure, by the owner and the server name.
    const failures = new Map<string, { readonly ownerKey: string; readonly failure: McpServerFailure }>();
    // The last error output of each local server, by the key of its connection.
    const stderrTails = new Map<string, string>();
    // Monotonic IDs for auth providers and header sources so distinct authorizations never share a connection.
    const credentialSourceIds = new WeakMap<object, number>();
    let nextCredentialSourceId = 1;
    let closed = false;
    // Read through a function so TypeScript does not narrow `closed` to false across an await.
    const isClosed = (): boolean => closed;
    const sourceIdOf = (source: object | undefined): number => {
        if (source === undefined) return 0;
        let id = credentialSourceIds.get(source);
        if (id === undefined) {
            id = nextCredentialSourceId;
            nextCredentialSourceId += 1;
            credentialSourceIds.set(source, id);
        }
        return id;
    };
    const credentialSourceIdsOf = (config: McpServerConfig): { readonly authId: number; readonly headerId: number } => {
        if (config.transport.kind !== "http") return { authId: 0, headerId: 0 };
        return { authId: sourceIdOf(config.transport.auth), headerId: sourceIdOf(config.transport.readHeaders) };
    };
    const keepStderr = (key: string, text: string): void => {
        stderrTails.set(key, ((stderrTails.get(key) ?? "") + text).slice(-STDERR_TAIL_CHARS));
    };

    const closeClient = (connection: Connection): Promise<void> => {
        if (connection.closing !== undefined) return connection.closing;
        retired.add(connection);
        connection.closing = (async () => {
            try {
                let client: Client;
                try {
                    client = await connection.client;
                } catch {
                    return;
                }
                try {
                    await client.close();
                } catch (failure) {
                    logger.warn("an MCP connection did not close", connection.isHttp ? undefined : logger.errorFields(failure));
                }
            } finally {
                retired.delete(connection);
            }
        })();
        return connection.closing;
    };

    const closeConnection = (key: string, connection: Connection): Promise<void> => {
        if (connections.get(key) === connection) {
            connections.delete(key);
            stderrTails.delete(key);
        }
        return closeClient(connection);
    };

    const retireMatching = (shouldRetire: (connection: Connection) => boolean): void => {
        for (const [key, connection] of [...connections]) {
            if (!shouldRetire(connection)) continue;
            if (connection.inFlight === 0) {
                void closeConnection(key, connection);
            } else {
                connection.closeWhenIdle = true;
                connections.delete(key);
                stderrTails.delete(key);
                retired.add(connection);
            }
        }
    };

    const releaseConnection = (connection: Connection): void => {
        connection.inFlight -= 1;
        if (connection.closeWhenIdle && connection.inFlight === 0) {
            void closeClient(connection);
            return;
        }
        trim();
    };

    /** Close the least recently used idle connections until the pool fits its size. */
    const trim = (): void => {
        for (const [key, connection] of [...connections]) {
            if (connections.size <= maxConnections) return;
            if (connection.inFlight === 0) void closeConnection(key, connection);
        }
    };

    const acquireConnection = async (config: McpServerConfig, ownerKey: string): Promise<{ readonly key: string; readonly connection: Connection }> => {
        if (isClosed()) throw new PoolClosedError();
        const { authId, headerId } = credentialSourceIdsOf(config);
        const url = config.transport.kind === "http" ? config.transport.url : "";
        let preparedHttp: PreparedHttp | undefined;
        if (config.transport.kind === "http") {
            if (config.transport.readHeaders !== undefined) {
                try {
                    const { fingerprint, secrets } = await liveHeaders(config.transport.readHeaders);
                    preparedHttp = { headerFingerprint: fingerprint, secrets };
                } catch (failure) {
                    if (!(failure instanceof HostOutage)) retireMatching((connection) => connection.headerId === headerId);
                    throw failure;
                }
                if (isClosed()) throw new PoolClosedError();
            } else {
                const staticHeaders = parseHeaders(config.transport.headers);
                preparedHttp = { staticHeaders, headerFingerprint: hashHeaders(staticHeaders), secrets: secretValuesOf(staticHeaders) };
            }
        }
        const headerFingerprint = preparedHttp?.headerFingerprint ?? "";
        const key = `${ownerKey}\0${authId}\0${headerId}\0${fingerprintOf(config, preparedHttp?.headerFingerprint)}`;
        if (headerId !== 0) {
            retireMatching(
                (connection) =>
                    connection.headerId === headerId &&
                    connection.ownerKey === ownerKey &&
                    connection.url === url &&
                    ((connection.authId !== 0 && authId !== 0 && connection.authId < authId) ||
                        (connection.authId === authId && connection.headerFingerprint !== headerFingerprint)),
            );
        }
        const known = connections.get(key);
        if (known !== undefined) {
            known.inFlight += 1;
            connections.delete(key);
            connections.set(key, known);
            return { key, connection: known };
        }
        const client = (async () => {
            const made = new Client(clientInfo);
            await made.connect(
                transportOf(config, preparedHttp, (text) => keepStderr(key, text)),
                { timeout: CONNECT_TIMEOUT_MS },
            );
            return made;
        })();
        const connection: Connection = {
            client,
            isHttp: config.transport.kind === "http",
            ownerKey,
            url,
            authId,
            headerId,
            headerFingerprint,
            secrets: preparedHttp?.secrets ?? new Set(),
            inFlight: 1,
            closeWhenIdle: false,
        };
        connections.set(key, connection);
        // A failed connect leaves no connection behind, thus the next use connects again.
        client.catch(() => {
            if (connections.get(key) === connection) connections.delete(key);
        });
        trim();
        return { key, connection };
    };

    const toolOf = (config: McpServerConfig, ownerKey: string, tool: McpTool, name: string): Tool<Record<string, unknown>, McpToolOutput> => {
        // The Anthropic API refuses `oneOf`, `anyOf` and `allOf` at the top level of a tool schema, and one refused
        // tool fails each model request of the agent. The MCP server still checks the arguments of each call.
        const { oneOf: _oneOf, anyOf: _anyOf, allOf: _allOf, ...accepted } = tool.inputSchema;
        const jsonSchema: Record<string, unknown> = { ...accepted, type: "object" };
        const built: Tool<Record<string, unknown>, McpToolOutput> = {
            id: name,
            description: tool.description ?? tool.title ?? `The tool ${tool.name} of the MCP server ${config.name}.`,
            inputSchema: McpInputSchema,
            jsonSchema,
            execute: async (input, ctx) => {
                let key: string | undefined;
                let connection: Connection | undefined;
                try {
                    ({ key, connection } = await acquireConnection(config, ownerKey));
                    const client = await connection.client;
                    const result = await client.callTool({ name: tool.name, arguments: input }, { signal: ctx.signal });
                    const output = mcpOutputOf(result);
                    if (result.isError === true) {
                        const text = config.transport.kind === "http" ? redactSecrets(output.text, connection.secrets) : output.text;
                        return err({ error: text || `The MCP tool ${tool.name} failed.`, retryable: false });
                    }
                    return ok(output);
                } catch (failure) {
                    // The token failed before the request, thus the server did not get the call, and the work pauses.
                    if (hostFailureOf(failure) !== undefined) throw failure;
                    if (config.transport.kind === "http") {
                        const normalized = httpFailureOf(config.name, failure);
                        if (normalized.closeConnection && key !== undefined && connection !== undefined) await closeConnection(key, connection);
                        return err({ error: normalized.toolError, retryable: normalized.retryable });
                    }
                    const error: ToolError = mcpCallErrorOf(config.name, failure);
                    if (error.retryable && key !== undefined && connection !== undefined) await closeConnection(key, connection);
                    return err(error);
                } finally {
                    if (connection !== undefined) releaseConnection(connection);
                }
            },
        };
        // The approval is a setting of the server. The annotations of a server are hints, and the harness does not trust
        // them. The grant names the server by its target, thus two servers with one name never share a grant.
        if (config.approval === "always") {
            built.approval = (input) => ({
                title: `Run ${tool.name} on the MCP server ${config.name}`,
                command: `${config.name}: ${tool.name} ${JSON.stringify(input)}`,
                grantKey: `mcp:${mcpTargetOf(config)}:${tool.name}`,
            });
        }
        return built;
    };

    /** The last failure of each server name, of one owner key, or of each owner key. */
    const latestByServer = (ownerKey: string | undefined): ReadonlyMap<string, McpServerFailure> => {
        const byServer = new Map<string, McpServerFailure>();
        for (const entry of failures.values()) {
            if (ownerKey !== undefined && entry.ownerKey !== ownerKey) continue;
            const known = byServer.get(entry.failure.server);
            if (known === undefined || known.at <= entry.failure.at) byServer.set(entry.failure.server, entry.failure);
        }
        return byServer;
    };

    const toolsFor = async (servers: readonly string[], resolved: ResolvedCatalog, owner: CatalogOwner): Promise<McpAgentTools> => {
        const ownerKey = credentialOwnerKey(owner);
        const direct: Tool[] = [];
        const script: Tool[] = [];
        const unavailable: McpServerFailure[] = [];
        for (const server of servers) {
            const config = resolved.mcpServers.get(server);
            if (config === undefined) continue;
            let listed: readonly McpTool[];
            let key: string | undefined;
            let connection: Connection | undefined;
            try {
                ({ key, connection } = await acquireConnection(config, ownerKey));
                const client = await connection.client;
                listed = (await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS })).tools;
            } catch (failure) {
                // A failure of the host is no state of the server: the build of the agent pauses its work.
                if (hostFailureOf(failure) !== undefined) {
                    if (connection !== undefined) releaseConnection(connection);
                    throw failure;
                }
                // An absent server is a normal state: the agent runs with its other tools, and it learns the reason. The
                // error output of a local server stays with the host, because it can hold a secret of the server.
                let reason: string;
                let signIn = false;
                let stderr: string | undefined;
                let logFields: Record<string, unknown>;
                if (config.transport.kind === "http") {
                    const normalized = httpFailureOf(server, failure);
                    reason = normalized.reason;
                    signIn = normalized.signIn;
                    logFields = { server, reason, status: normalized.status, protocolCode: normalized.protocolCode, errorName: normalized.errorName };
                } else {
                    stderr = key === undefined ? undefined : stderrTails.get(key)?.trim();
                    reason = errorMessageOf(failure) ?? "the server did not start";
                    logFields = { server, reason, stderr, ...logger.errorFields(failure) };
                }
                const recorded: McpServerFailure = {
                    server,
                    target: mcpTargetOf(config),
                    at: new Date(),
                    reason,
                    signIn: signIn ? signInNeedOf(failure, config, owner) : undefined,
                    stderr: stderr === undefined || stderr.length === 0 ? undefined : stderr,
                };
                failures.set(`${ownerKey}\0${server}`, { ownerKey, failure: recorded });
                unavailable.push(recorded);
                logger.warn("an MCP server did not answer; its tools are absent", logFields);
                if (connection !== undefined) releaseConnection(connection);
                if (key !== undefined && connection !== undefined) await closeConnection(key, connection);
                continue;
            }
            releaseConnection(connection);
            failures.delete(`${ownerKey}\0${server}`);
            const names = mcpToolNames(
                server,
                listed.map((tool) => tool.name),
            );
            for (const tool of listed) {
                const built = toolOf(config, ownerKey, tool, names.get(tool.name) ?? tool.name);
                direct.push(built);
                if (config.scriptable) script.push(built);
            }
        }
        trim();
        return { direct, script, unavailable };
    };

    return {
        toolsFor,
        failuresOf: (owner) => latestByServer(credentialOwnerKey(owner)),
        allFailures: () => latestByServer(undefined),
        size: () => connections.size,
        close: async () => {
            closed = true;
            const active = [...connections.entries()].map(([key, connection]) => closeConnection(key, connection));
            const draining = [...retired].map((connection) => closeClient(connection));
            await Promise.all([...active, ...draining]);
        },
    };
}
