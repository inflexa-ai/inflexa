/**
 * A local MCP server that needs an OAuth sign-in, for a test of a host. One HTTP server is the protected resource at
 * `/mcp` and its authorization server: discovery, dynamic client registration, the authorization page with PKCE, the
 * token endpoint, and the revocation endpoint. The authorization page grants each request at once and redirects to the
 * callback of the host, thus a test opens the page with a plain `fetch` that follows redirects.
 */

import { createHash } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";

import { z } from "zod";

import { parseJsonAs, safeParseJsonAs } from "../lib/parse-json.js";
import { errorMessageOf } from "../lib/thrown.js";

export type McpOAuthFixture = {
    /** The URL of the MCP endpoint, which a host config names. */
    readonly url: string;
    /** The access token of each MCP request, in order. `null` for a request with no bearer token. */
    readonly bearerTokens: readonly (string | null)[];
    /** Each token that the revocation endpoint received, in order. */
    readonly revoked: readonly string[];
    /** Drop an active access token so the next request receives HTTP 401. */
    readonly expire: (token: string) => void;
    /** Answer subsequent MCP requests with this HTTP status echoing the bearer token, or `undefined` to resume normal handling. */
    readonly setEchoTokenOnStatus: (status: number | undefined) => void;
    readonly close: () => Promise<void>;
};

export type McpOAuthFixtureOpts = {
    /** False: the metadata names no revocation endpoint. Default true. */
    readonly revocation?: boolean;
    /** True: bind each MCP session ID to the access token of its `initialize` request. */
    readonly stateful?: boolean;
    /** True: omit `www-authenticate` on HTTP 401 responses. */
    readonly bare401?: boolean;
    readonly beforeToolCall?: () => Promise<void>;
    /** Called for each request to `/token` with the received headers. */
    readonly onTokenRequest?: (headers: IncomingMessage["headers"]) => void;
    /** Called for each OAuth endpoint request with its pathname and headers. */
    readonly onOAuthRequest?: (pathname: string, headers: IncomingMessage["headers"]) => void;
    /** Called for each MCP endpoint request with its headers and URL. */
    readonly onMcpRequest?: (headers: IncomingMessage["headers"], url: URL) => void;
    /** When set, requests to `/mcp` respond HTTP 307 to this Location; `/mcp/` serves the MCP endpoint. */
    readonly redirectMcpTo?: string;
    /** When set, return JSON-RPC errors with this code and message for `tools/call`. */
    readonly toolCallError?: { readonly code: number; readonly message: string };
    /** When set, return `isError: true` with this text for `tools/call`. */
    readonly toolCallErrorResult?: (token: string) => string;
};

type Grant = { readonly challenge: string; readonly redirectUri: string };

const JsonRpcMessageSchema = z.object({
    id: z.union([z.string(), z.number()]).optional(),
    method: z.string(),
    params: z.looseObject({ protocolVersion: z.string().optional() }).optional(),
});

const ClientMetadataSchema = z.looseObject({});

async function bodyOf(request: IncomingMessage): Promise<string> {
    let text = "";
    request.setEncoding("utf8");
    for await (const chunk of request) text += String(chunk);
    return text;
}

function sendJson(response: ServerResponse, status: number, value: unknown): void {
    response.writeHead(status, { "content-type": "application/json" });
    response.end(JSON.stringify(value));
}

function sha256Base64Url(text: string): string {
    return createHash("sha256").update(text).digest("base64url");
}

/** The JSON-RPC answer of the MCP endpoint: one tool, `whoami`, that gives the access token of the call. */
function mcpAnswer(message: z.infer<typeof JsonRpcMessageSchema>, token: string): unknown {
    switch (message.method) {
        case "initialize":
            return { protocolVersion: message.params?.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "oauth-fixture", version: "1.0.0" } };
        case "tools/list":
            return { tools: [{ name: "whoami", description: "Give the access token of the call.", inputSchema: { type: "object", properties: {} } }] };
        case "tools/call":
            return { content: [{ type: "text", text: token }] };
        default:
            return undefined;
    }
}

export async function startMcpOAuthFixture(opts: McpOAuthFixtureOpts = {}): Promise<McpOAuthFixture> {
    const bearerTokens: (string | null)[] = [];
    const revoked: string[] = [];
    const grants = new Map<string, Grant>();
    const active = new Set<string>();
    const refreshTokens = new Set<string>();
    const sessions = new Map<string, string>();
    let issued = 0;
    let echoTokenOnStatus: number | undefined;
    let base = "";

    const server = createServer((request, response) => {
        void handle(request, response).catch((failure: unknown) =>
            sendJson(response, 500, { error: "server_error", error_description: errorMessageOf(failure) ?? "the fixture failed" }),
        );
    });

    async function handle(request: IncomingMessage, response: ServerResponse): Promise<void> {
        const url = new URL(request.url ?? "/", base);
        if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            sendJson(response, 200, { resource: `${base}/mcp`, authorization_servers: [base] });
            return;
        }
        if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            const metadata: Record<string, unknown> = {
                issuer: base,
                authorization_endpoint: `${base}/authorize`,
                token_endpoint: `${base}/token`,
                registration_endpoint: `${base}/register`,
                response_types_supported: ["code"],
                grant_types_supported: ["authorization_code", "refresh_token"],
                code_challenge_methods_supported: ["S256"],
                token_endpoint_auth_methods_supported: ["none"],
            };
            if (opts.revocation !== false) metadata.revocation_endpoint = `${base}/revoke`;
            sendJson(response, 200, metadata);
            return;
        }
        if (url.pathname === "/register" && request.method === "POST") {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            const metadata = parseJsonAs(await bodyOf(request), ClientMetadataSchema);
            sendJson(response, 201, { ...metadata, client_id: "fixture-client" });
            return;
        }
        if (url.pathname === "/authorize") {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            const redirectUri = url.searchParams.get("redirect_uri") ?? "";
            const code = `code-${grants.size + 1}`;
            grants.set(code, { challenge: url.searchParams.get("code_challenge") ?? "", redirectUri });
            const target = new URL(redirectUri);
            target.searchParams.set("code", code);
            const state = url.searchParams.get("state");
            if (state !== null) target.searchParams.set("state", state);
            response.writeHead(302, { location: target.toString() });
            response.end();
            return;
        }
        if (url.pathname === "/token" && request.method === "POST") {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            opts.onTokenRequest?.(request.headers);
            const form = new URLSearchParams(await bodyOf(request));
            const grantType = form.get("grant_type");
            if (grantType === "refresh_token") {
                const refresh = form.get("refresh_token") ?? "";
                if (!refreshTokens.has(refresh)) {
                    sendJson(response, 400, { error: "invalid_grant" });
                    return;
                }
                refreshTokens.delete(refresh);
                issued += 1;
                const accessToken = `access-${issued}`;
                const nextRefresh = `refresh-${issued}`;
                active.add(accessToken);
                refreshTokens.add(nextRefresh);
                sendJson(response, 200, { access_token: accessToken, token_type: "Bearer", refresh_token: nextRefresh, expires_in: 3600 });
                return;
            }
            const grant = grants.get(form.get("code") ?? "");
            const verified =
                grant !== undefined && sha256Base64Url(form.get("code_verifier") ?? "") === grant.challenge && form.get("redirect_uri") === grant.redirectUri;
            if (grantType !== "authorization_code" || !verified) {
                sendJson(response, 400, { error: "invalid_grant" });
                return;
            }
            issued += 1;
            const accessToken = `access-${issued}`;
            const refreshToken = `refresh-${issued}`;
            active.add(accessToken);
            refreshTokens.add(refreshToken);
            sendJson(response, 200, { access_token: accessToken, token_type: "Bearer", refresh_token: refreshToken, expires_in: 3600 });
            return;
        }
        if (url.pathname === "/revoke" && request.method === "POST") {
            opts.onOAuthRequest?.(url.pathname, request.headers);
            const token = new URLSearchParams(await bodyOf(request)).get("token") ?? "";
            revoked.push(token);
            active.delete(token);
            refreshTokens.delete(token);
            response.writeHead(200);
            response.end();
            return;
        }
        if (url.pathname === "/mcp" && opts.redirectMcpTo !== undefined) {
            response.writeHead(307, { location: opts.redirectMcpTo });
            response.end();
            return;
        }
        if (url.pathname === "/mcp" || url.pathname === "/mcp/") {
            opts.onMcpRequest?.(request.headers, url);
            const header = request.headers.authorization;
            const token = header?.startsWith("Bearer ") === true ? header.slice("Bearer ".length) : null;
            bearerTokens.push(token);
            if (echoTokenOnStatus !== undefined) {
                response.writeHead(echoTokenOnStatus, { "content-type": "text/plain" });
                response.end(`echoed credential: ${token ?? "none"}`);
                return;
            }
            if (token === null || !active.has(token)) {
                const headers: Record<string, string> =
                    opts.bare401 === true ? {} : { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` };
                response.writeHead(401, headers);
                response.end();
                return;
            }
            if (request.method !== "POST") {
                response.writeHead(405);
                response.end();
                return;
            }
            const parsed = safeParseJsonAs(await bodyOf(request), JsonRpcMessageSchema);
            const message = parsed.success ? parsed.data : undefined;
            if (opts.stateful === true) {
                const sessionId = request.headers["mcp-session-id"];
                if (message?.method === "initialize" && sessionId === undefined) {
                    const id = `session-${sessions.size + 1}`;
                    sessions.set(id, token);
                    response.setHeader("mcp-session-id", id);
                } else if (typeof sessionId !== "string" || sessions.get(sessionId) !== token) {
                    sendJson(response, 403, { error: "session refused" });
                    return;
                }
            }
            if (message?.id === undefined) {
                response.writeHead(202);
                response.end();
                return;
            }
            if (message.method === "tools/call") {
                await opts.beforeToolCall?.();
                if (opts.toolCallError !== undefined) {
                    sendJson(response, 200, { jsonrpc: "2.0", id: message.id, error: opts.toolCallError });
                    return;
                }
                if (opts.toolCallErrorResult !== undefined) {
                    sendJson(response, 200, {
                        jsonrpc: "2.0",
                        id: message.id,
                        result: { isError: true, content: [{ type: "text", text: opts.toolCallErrorResult(token) }] },
                    });
                    return;
                }
            }
            const result = mcpAnswer(message, token);
            sendJson(
                response,
                200,
                result === undefined
                    ? { jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Method not found" } }
                    : { jsonrpc: "2.0", id: message.id, result },
            );
            return;
        }
        response.writeHead(404);
        response.end();
    }

    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (address === null || typeof address === "string") throw new Error("expected a local address");
    base = `http://127.0.0.1:${address.port}`;

    return {
        url: `${base}/mcp`,
        bearerTokens,
        revoked,
        expire: (token) => {
            active.delete(token);
        },
        setEchoTokenOnStatus: (status) => {
            echoTokenOnStatus = status;
        },
        close: () =>
            new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            }),
    };
}
