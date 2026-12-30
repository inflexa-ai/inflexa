/**
 * The sign-in of an MCP server over OAuth. The host owns the browser, the callback, and the storage of the tokens.
 * The harness runs the protocol, thus a host needs no MCP library of its own.
 */

import { auth, discoverOAuthServerInfo, type OAuthClientProvider } from "@modelcontextprotocol/client";

import { z } from "zod";

import { safeParseJsonAs } from "../lib/parse-json.js";
import { errorMessageOf } from "../lib/thrown.js";

const JsonObjectSchema = z.looseObject({});
const OAuthErrorCodeSchema = z.object({ error: z.string() });
const NULL_BODY_STATUSES: ReadonlySet<number> = new Set([101, 204, 205, 304]);
const LOOPBACK_HOSTS: ReadonlySet<string> = new Set(["127.0.0.1", "localhost", "[::1]"]);
const REVOKE_TIMEOUT_MS = 10_000;
const MAX_OAUTH_ERROR_BYTES = 64 * 1024;
const MAX_OAUTH_BODY_BYTES = 1024 * 1024;
// RFC 6749, RFC 6750, RFC 7009, RFC 7591, and RFC 8707 error codes.
const ALLOWED_OAUTH_ERROR_CODES: ReadonlySet<string> = new Set([
    "invalid_request",
    "unauthorized_client",
    "access_denied",
    "unsupported_response_type",
    "invalid_scope",
    "server_error",
    "temporarily_unavailable",
    "invalid_client",
    "invalid_grant",
    "unsupported_grant_type",
    "invalid_token",
    "insufficient_scope",
    "unsupported_token_type",
    "invalid_redirect_uri",
    "invalid_client_metadata",
    "invalid_software_statement",
    "unapproved_software_statement",
    "invalid_target",
]);

function isLoopbackUrl(raw: string): boolean {
    try {
        return LOOPBACK_HOSTS.has(new URL(raw).hostname);
    } catch {
        return false;
    }
}

function isSafeRevocationEndpoint(endpoint: string, serverUrl: string): boolean {
    let parsed: URL;
    try {
        parsed = new URL(endpoint);
    } catch {
        return false;
    }
    return parsed.protocol === "https:" || (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname) && isLoopbackUrl(serverUrl));
}

function normalizeIssuer(issuer: string): string {
    return issuer.endsWith("/") ? issuer.slice(0, -1) : issuer;
}

function issuersMatch(stored: string | undefined, discovered: string | undefined): boolean {
    if (stored === undefined) return true;
    return discovered !== undefined && normalizeIssuer(stored) === normalizeIssuer(discovered);
}

function tryParseJsonObject(text: string): Record<string, unknown> | undefined {
    try {
        const parsed = safeParseJsonAs(text, JsonObjectSchema);
        return parsed.success ? parsed.data : undefined;
    } catch {
        return undefined;
    }
}

function sanitizedOAuthErrorBody(text: string): string {
    const object = tryParseJsonObject(text);
    const parsed = object === undefined ? undefined : OAuthErrorCodeSchema.safeParse(object);
    const code = parsed?.success === true && ALLOWED_OAUTH_ERROR_CODES.has(parsed.data.error) ? parsed.data.error : "server_error";
    return JSON.stringify({ error: code });
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string | undefined> {
    if (response.body === null) return "";
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    try {
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            total += value.byteLength;
            if (total > maxBytes) {
                await reader.cancel();
                return undefined;
            }
            chunks.push(value);
        }
    } catch {
        return undefined;
    } finally {
        reader.releaseLock();
    }
    return Buffer.concat(chunks).toString("utf8");
}

function sanitizedResponseHeaders(source: Headers): Headers {
    const headers = new Headers(source);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    return headers;
}

function sanitizedErrorResponse(source: Response, text: string): Response {
    return new Response(sanitizedOAuthErrorBody(text), { status: source.status, headers: sanitizedResponseHeaders(source.headers) });
}

export function isFormPost(target: string | URL | Request, init?: RequestInit): boolean {
    const method = (init?.method ?? (target instanceof Request ? target.method : "GET")).toUpperCase();
    if (method !== "POST") return false;
    const headers = init?.headers !== undefined ? new Headers(init.headers) : target instanceof Request ? target.headers : undefined;
    return headers?.get("content-type")?.toLowerCase().startsWith("application/x-www-form-urlencoded") === true;
}

/**
 * Strip `error_description` and raw response bodies from OAuth error responses before the SDK logs or throws them.
 * Redirects and safe error headers such as `dpop-nonce` are preserved; only a lowercase OAuth `error` code (or
 * `server_error`) remains in the body.
 */
export async function sanitizeOAuthResponse(response: Response, checkOkJsonError: boolean): Promise<Response> {
    if (response.status >= 300 && response.status < 400) {
        if (response.status === 304 || response.body === null) return response;
        const text = await readBoundedText(response, MAX_OAUTH_ERROR_BYTES);
        return sanitizedErrorResponse(response, text ?? "");
    }
    if (NULL_BODY_STATUSES.has(response.status) || response.body === null) return response;
    if (!response.ok) {
        const text = await readBoundedText(response, MAX_OAUTH_ERROR_BYTES);
        return sanitizedErrorResponse(response, text ?? "");
    }
    if (checkOkJsonError) {
        const text = await readBoundedText(response, MAX_OAUTH_BODY_BYTES);
        if (text === undefined) return sanitizedErrorResponse(response, "");
        const object = tryParseJsonObject(text);
        if (object === undefined || Object.hasOwn(object, "error")) {
            return sanitizedErrorResponse(response, object === undefined ? "" : text);
        }
        return new Response(text, { status: response.status, statusText: response.statusText, headers: response.headers });
    }
    return response;
}

export async function fetchOAuth(target: string | URL | Request, init?: RequestInit): Promise<Response> {
    const response = await fetch(target, init);
    return sanitizeOAuthResponse(response, isFormPost(target, init));
}

export type {
    OAuthDiscoveryState as McpOAuthDiscoveryState,
    OAuthClientInformationContext as McpOAuthContext,
    OAuthClientMetadata as McpOAuthClientMetadata,
    OAuthClientProvider as McpOAuthProvider,
    StoredOAuthClientInformation as McpOAuthClientInformation,
    StoredOAuthTokens as McpOAuthTokens,
} from "@modelcontextprotocol/client";

/** What the browser gives back on the callback of the host. */
export type McpAuthorizationCallback = {
    readonly code: string;
    /** The `iss` parameter of the callback, when the authorization server sends one. */
    readonly iss?: string;
};

export type McpSignInResult = { readonly status: "authorized" } | { readonly status: "failed"; readonly reason: string };

/**
 * Sign in to an MCP server. The first call refreshes a stored token when it can. Else it sends the user to the
 * authorization page through `provider.redirectToAuthorization`, waits for the callback of the host, and exchanges the
 * code for tokens, which the provider stores.
 */
export async function signInToMcpServer(input: {
    readonly url: string;
    readonly provider: OAuthClientProvider;
    readonly waitForCallback: () => Promise<McpAuthorizationCallback>;
}): Promise<McpSignInResult> {
    try {
        const first = await auth(input.provider, { serverUrl: input.url, fetchFn: fetchOAuth });
        if (first === "AUTHORIZED") return { status: "authorized" };
        const callback = await input.waitForCallback();
        const second = await auth(input.provider, { serverUrl: input.url, authorizationCode: callback.code, iss: callback.iss, fetchFn: fetchOAuth });
        return second === "AUTHORIZED" ? { status: "authorized" } : { status: "failed", reason: "the authorization server asked for a second redirect" };
    } catch (failure) {
        return { status: "failed", reason: errorMessageOf(failure) ?? "the sign-in failed" };
    }
}

/** The fields of the authorization server metadata that a revocation reads. */
const RevocationMetadataSchema = z.looseObject({ issuer: z.string().optional(), revocation_endpoint: z.string().optional() });

export type McpRevokeResult =
    | { readonly status: "revoked" }
    | { readonly status: "not_signed_in" }
    | { readonly status: "no_endpoint" }
    | { readonly status: "failed"; readonly reason: string };

/**
 * Revoke the stored tokens of an MCP server at its authorization server (RFC 7009): the refresh token first, because
 * a server can revoke the access tokens of a grant with it, then the access token. The SDK finds the endpoint, and it
 * gives no revocation call of its own. A server that publishes no revocation endpoint gets no request, and its tokens
 * expire on their own. The host deletes the stored tokens in each case.
 */
export async function revokeMcpSignIn(input: { readonly url: string; readonly provider: OAuthClientProvider }): Promise<McpRevokeResult> {
    try {
        const tokens = await input.provider.tokens();
        if (tokens === undefined) return { status: "not_signed_in" };
        const signal = AbortSignal.timeout(REVOKE_TIMEOUT_MS);
        const discovered = await discoverOAuthServerInfo(input.url, {
            fetchFn: (target, init) => fetchOAuth(target, { ...init, signal }),
        });
        const metadata = RevocationMetadataSchema.safeParse(discovered.authorizationServerMetadata);
        const endpoint = metadata.success ? metadata.data.revocation_endpoint : undefined;
        if (endpoint === undefined) return { status: "no_endpoint" };
        if (!isSafeRevocationEndpoint(endpoint, input.url)) return { status: "failed", reason: "the revocation endpoint is not HTTPS" };
        const discoveredIssuer = metadata.success ? metadata.data.issuer : undefined;
        if (!issuersMatch(tokens.issuer, discoveredIssuer)) return { status: "failed", reason: "the revocation issuer does not match the token issuer" };
        const client = await input.provider.clientInformation();
        if (!issuersMatch(client?.issuer, discoveredIssuer)) return { status: "failed", reason: "the revocation issuer does not match the client issuer" };
        const candidates = [
            { token: tokens.refresh_token, hint: "refresh_token" },
            { token: tokens.access_token, hint: "access_token" },
        ];
        for (const { token, hint } of candidates) {
            if (token === undefined) continue;
            const body = new URLSearchParams({ token, token_type_hint: hint });
            if (client !== undefined) body.set("client_id", client.client_id);
            if (client?.client_secret !== undefined) body.set("client_secret", client.client_secret);
            const response = await fetch(endpoint, {
                method: "POST",
                headers: { "content-type": "application/x-www-form-urlencoded" },
                body,
                redirect: "manual",
                signal,
            });
            if (!response.ok) return { status: "failed", reason: `the revocation endpoint answered ${response.status}` };
        }
        return { status: "revoked" };
    } catch (failure) {
        return { status: "failed", reason: errorMessageOf(failure) ?? "the revocation failed" };
    }
}
