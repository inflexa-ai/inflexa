import { afterEach, describe, expect, it, spyOn } from "bun:test";
import { createServer, type IncomingMessage } from "node:http";
import { Client, type OAuthClientProvider, type StoredOAuthClientInformation, type StoredOAuthTokens } from "@modelcontextprotocol/client";
import { z } from "zod";

import { safeParseJsonAs } from "../../lib/parse-json.js";

import { mcpFailureNotice } from "../../catalog/equip.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { CredentialRefused, HostOutage, SignInRequired } from "../../catalog/sign-in.js";
import { ownerOf } from "../../catalog/owner.js";
import { resolveCatalog } from "../../catalog/resolve.js";
import type { McpServerConfig, McpTransportConfig } from "../../catalog/types.js";
import { defaultErrorFields, type Logger } from "../../lib/logger.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createMcpConnections, type McpConnections } from "../connections.js";
import { startMcpOAuthFixture, type McpOAuthFixture } from "../oauth-fixture.js";
import { revokeMcpSignIn, signInToMcpServer, type McpAuthorizationCallback } from "../oauth.js";

/** A provider over memory. Its browser is a `fetch` that follows the redirects of the authorization page. */
function memoryProvider(redirectUrl: string, onCallback: (url: URL) => void): OAuthClientProvider & { stored: () => StoredOAuthTokens | undefined } {
    let client: StoredOAuthClientInformation | undefined;
    let tokens: StoredOAuthTokens | undefined;
    let verifier = "";
    return {
        redirectUrl,
        clientMetadata: {
            client_name: "test",
            redirect_uris: [redirectUrl],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
        },
        clientInformation: () => client,
        saveClientInformation: (info) => {
            client = info;
        },
        tokens: () => tokens,
        saveTokens: (saved) => {
            tokens = saved;
        },
        redirectToAuthorization: async (url) => {
            const page = await fetch(url, { redirect: "manual" });
            onCallback(new URL(page.headers.get("location") ?? ""));
        },
        saveCodeVerifier: (saved) => {
            verifier = saved;
        },
        codeVerifier: () => verifier,
        stored: () => tokens,
    };
}

/** The owner that the chat of one person has in an organization. */
const chatOwnerIn = (org: string) =>
    ownerOf("chat", { identity: { user: "u1", org }, scope: { kind: "analysis", analysisId: `analysis-of-${org}`, projectId: "p1" }, auth: {} });

const OWNER = chatOwnerIn("org-1");

function catalogWithTransport(transport: McpTransportConfig) {
    const config: McpServerConfig = { name: "remote", transport, approval: "never", scriptable: false };
    return resolveCatalog(createInMemoryCatalog({ mcpServers: [config] }));
}

function bearerHeaders(token: string | undefined): Record<string, string> {
    if (token === undefined) throw new Error("The fixture did not issue an access token.");
    return { Authorization: `Bearer ${token}` };
}

function captureLogger(): { readonly logger: Logger; readonly records: string[] } {
    const records: string[] = [];
    const record = (msg: string, fields?: unknown): void => {
        records.push(`${msg} ${JSON.stringify(fields ?? {})}`);
    };
    const logger: Logger = {
        debug: record,
        info: record,
        warn: record,
        error: record,
        with: () => logger,
        named: () => logger,
        errorFields: defaultErrorFields,
    };
    return { logger, records };
}

let fixture: McpOAuthFixture | undefined;
let connections: McpConnections | undefined;
afterEach(async () => {
    await connections?.close();
    await fixture?.close();
    connections = undefined;
    fixture = undefined;
});

async function signedIn(server: McpOAuthFixture) {
    let deliver: (callback: McpAuthorizationCallback) => void = () => undefined;
    const callback = new Promise<McpAuthorizationCallback>((resolve) => {
        deliver = resolve;
    });
    const provider = memoryProvider("http://127.0.0.1:1/callback", (url) => deliver({ code: url.searchParams.get("code") ?? "" }));
    const result = await signInToMcpServer({ url: server.url, provider, waitForCallback: () => callback });
    return { provider, result };
}

describe("an AuthProvider of the host", () => {
    it("sends the token of the host and runs no flow of its own", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);
        const token = provider.stored()?.access_token;
        connections = createMcpConnections();
        const catalog = createInMemoryCatalog({
            mcpServers: [
                {
                    name: "remote",
                    transport: { kind: "http", url: fixture.url, headers: {}, auth: { token: () => Promise.resolve(token) } },
                    approval: "never",
                    scriptable: false,
                },
            ],
        });
        const tools = await connections.toolsFor(["remote"], await resolveCatalog(catalog), OWNER);
        const output = await tools.direct.find((tool) => tool.id === "mcp__remote__whoami")?.execute({}, makeToolContext().ctx);
        expect(output?._unsafeUnwrap()).toMatchObject({ text: token });
    });

    it("gives the reason sign-in necessary when the host has no token", async () => {
        fixture = await startMcpOAuthFixture();
        connections = createMcpConnections();
        const catalog = createInMemoryCatalog({
            mcpServers: [
                {
                    name: "remote",
                    transport: { kind: "http", url: fixture.url, headers: {}, auth: { token: () => Promise.reject(new SignInRequired()) } },
                    approval: "never",
                    scriptable: false,
                },
            ],
        });
        const tools = await connections.toolsFor(["remote"], await resolveCatalog(catalog), OWNER);
        expect(tools.direct).toEqual([]);
        expect(tools.unavailable).toMatchObject([
            { server: "remote", reason: "sign-in necessary", target: fixture.url, signIn: { target: { kind: "mcp", url: fixture.url } } },
        ]);
    });

    it("sends the token of the organization of the chat, for one person with one server URL in two organizations", async () => {
        fixture = await startMcpOAuthFixture();
        const { url } = fixture;
        const tokens = [(await signedIn(fixture)).provider.stored()?.access_token, (await signedIn(fixture)).provider.stored()?.access_token];
        expect(tokens).toEqual(["access-1", "access-2"]);
        const pool = createMcpConnections();
        connections = pool;
        const whoamiIn = async (org: string, token: string | undefined): Promise<unknown> => {
            const catalog = createInMemoryCatalog({
                mcpServers: [
                    {
                        name: "remote",
                        transport: { kind: "http", url, headers: {}, auth: { token: () => Promise.resolve(token) } },
                        approval: "never",
                        scriptable: false,
                    },
                ],
            });
            const tools = await pool.toolsFor(["remote"], await resolveCatalog(catalog), chatOwnerIn(org));
            const output = await tools.direct.find((tool) => tool.id === "mcp__remote__whoami")?.execute({}, makeToolContext().ctx);
            return output?._unsafeUnwrap();
        };

        expect(await whoamiIn("org-1", tokens[0])).toMatchObject({ text: "access-1" });
        expect(await whoamiIn("org-2", tokens[1])).toMatchObject({ text: "access-2" });
    });

    it("uses a separate connection for each auth provider of one owner and server URL", async () => {
        fixture = await startMcpOAuthFixture();
        const { url } = fixture;
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        const pool = createMcpConnections();
        connections = pool;
        const whoamiWith = async (token: string | undefined): Promise<unknown> => {
            const catalog = await catalogWithTransport({
                kind: "http",
                url,
                headers: {},
                auth: { token: () => Promise.resolve(token) },
            });
            const tools = await pool.toolsFor(["remote"], catalog, OWNER);
            const output = await tools.direct.find((tool) => tool.id === "mcp__remote__whoami")?.execute({}, makeToolContext().ctx);
            return output?._unsafeUnwrap();
        };

        expect(await whoamiWith(first.provider.stored()?.access_token)).toMatchObject({ text: "access-1" });
        expect(await whoamiWith(second.provider.stored()?.access_token)).toMatchObject({ text: "access-2" });
        expect(pool.size()).toBe(2);
    });

    it("uses the current headers of a tool that an agent already holds and stops after sign-in removal", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const { url } = fixture;
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        let token = first.provider.stored()?.access_token;
        const refused = new SignInRequired();
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url,
            readHeaders: () => (token === undefined ? Promise.reject(refused) : Promise.resolve(bearerHeaders(token))),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        expect(tools.unavailable).toEqual([]);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        token = second.provider.stored()?.access_token;
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });

        token = undefined;
        const requestCount = fixture.bearerTokens.length;
        const afterRemoval = await whoami?.execute({}, makeToolContext().ctx);
        expect(afterRemoval?._unsafeUnwrapErr()).toMatchObject({ retryable: false });
        expect(afterRemoval?._unsafeUnwrapErr().error).toContain("sign in");
        expect(fixture.bearerTokens).toHaveLength(requestCount);
    });

    it("keeps the transport in charge of MCP protocol headers", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const { provider } = await signedIn(fixture);
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () =>
                Promise.resolve({
                    ...bearerHeaders(provider.stored()?.access_token),
                    "MCP-Session-ID": "unused",
                    "MCP-Protocol-Version": "unused",
                    "MCP-Future-Header": "unused",
                }),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        expect(tools.unavailable).toEqual([]);
        const output = await tools.direct[0]?.execute({}, makeToolContext().ctx);
        expect(output?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
    });

    it("marks a server with an ordinary header source error absent with a fixed reason and keeps other tools", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);
        const { logger, records } = captureLogger();
        connections = createMcpConnections({ logger });
        const secret = "header-source-secret";
        const resolved = await resolveCatalog(
            createInMemoryCatalog({
                mcpServers: [
                    {
                        name: "bad",
                        transport: { kind: "http", url: fixture.url, readHeaders: () => Promise.reject(new Error(`boom ${secret}`)) },
                        approval: "never",
                        scriptable: false,
                    },
                    {
                        name: "good",
                        transport: { kind: "http", url: fixture.url, headers: bearerHeaders(provider.stored()?.access_token) },
                        approval: "never",
                        scriptable: false,
                    },
                ],
            }),
        );
        const tools = await connections.toolsFor(["bad", "good"], resolved, OWNER);
        expect(tools.direct.map((tool) => tool.id)).toEqual(["mcp__good__whoami"]);
        expect(tools.unavailable).toMatchObject([{ server: "bad", reason: "The MCP header source did not answer.", signIn: undefined }]);
        expect(connections.failuresOf(OWNER).get("bad")?.reason).toBe("The MCP header source did not answer.");
        expect(mcpFailureNotice(tools.unavailable)).toContain("bad");
        expect(mcpFailureNotice(tools.unavailable)).not.toContain(secret);
        expect(records.join("\n")).not.toContain(secret);
        expect(fixture.bearerTokens.filter((token) => token !== provider.stored()?.access_token)).toEqual([]);
    });

    it("passes SignInRequired, HostOutage, and CredentialRefused through from readHeaders", async () => {
        fixture = await startMcpOAuthFixture();
        connections = createMcpConnections();
        const missing = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => Promise.reject(new SignInRequired()),
        });
        const absent = await connections.toolsFor(["remote"], missing, OWNER);
        expect(absent.unavailable).toMatchObject([{ server: "remote", reason: "sign-in necessary", signIn: { target: { kind: "mcp", url: fixture.url } } }]);

        for (const failure of [new HostOutage(), new CredentialRefused()]) {
            const catalog = await catalogWithTransport({
                kind: "http",
                url: fixture.url,
                readHeaders: () => Promise.reject(failure),
            });
            await expect(connections.toolsFor(["remote"], catalog, OWNER)).rejects.toBe(failure);
        }
    });

    it("treats a bare HTTP 401 on a header credential as a refused credential without asking to sign in", async () => {
        fixture = await startMcpOAuthFixture({ bare401: true });
        const { logger, records } = captureLogger();
        connections = createMcpConnections({ logger });
        const secret = "header-401-secret";
        for (const transport of [
            { kind: "http", url: fixture.url, readHeaders: () => Promise.resolve(bearerHeaders(secret)) },
            { kind: "http", url: fixture.url, headers: bearerHeaders(secret) },
        ] satisfies readonly McpTransportConfig[]) {
            const tools = await connections.toolsFor(["remote"], await catalogWithTransport(transport), OWNER);
            expect(tools.direct).toEqual([]);
            expect(tools.unavailable).toMatchObject([{ server: "remote", reason: "the server refused the configured credential", signIn: undefined }]);
            expect(mcpFailureNotice(tools.unavailable)).toContain("the server refused the configured credential");
            expect(mcpFailureNotice(tools.unavailable)).not.toContain(secret);
        }
        expect(records.join("\n")).not.toContain(secret);
    });

    it("reports an invalid header or token on one server without disclosing values and keeps other tools", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider: goodProvider } = await signedIn(fixture);
        const secret = "marked-credential-secret";
        const frozenBadOAuth = Object.freeze({
            ...memoryProvider("http://127.0.0.1:1/callback", () => undefined),
            tokens: () => Promise.resolve({ access_token: `${secret}\ninvalid`, token_type: "Bearer" }),
        });
        const nonFnTokensAuth = {
            token: () => Promise.resolve(`${secret}\ninvalid`),
            tokens: "not-a-function",
        };
        const cases: readonly { readonly label: string; readonly transport: McpTransportConfig }[] = [
            { label: "static header value", transport: { kind: "http", url: fixture.url, headers: { "X-Api-Key": `${secret}\ninvalid` } } },
            { label: "static header name", transport: { kind: "http", url: fixture.url, headers: { [`Bad ${secret}`]: "value" } } },
            {
                label: "readHeaders value",
                transport: { kind: "http", url: fixture.url, readHeaders: () => Promise.resolve(bearerHeaders(`${secret}\ninvalid`)) },
            },
            {
                label: "AuthProvider token",
                transport: { kind: "http", url: fixture.url, headers: {}, auth: { token: () => Promise.resolve(`${secret}\ninvalid`) } },
            },
            { label: "AuthProvider with non-function tokens", transport: { kind: "http", url: fixture.url, headers: {}, auth: nonFnTokensAuth } },
            { label: "frozen OAuthClientProvider token", transport: { kind: "http", url: fixture.url, headers: {}, auth: frozenBadOAuth } },
            {
                label: "Node-shaped header TypeError",
                transport: {
                    kind: "http",
                    url: fixture.url,
                    headers: {},
                    auth: { token: () => Promise.reject(new TypeError(`Headers.set: "Bearer ${secret}\\ninvalid" is an invalid header value.`)) },
                },
            },
        ];
        for (const item of cases) {
            const { logger, records } = captureLogger();
            connections = createMcpConnections({ logger });
            const resolved = await resolveCatalog(
                createInMemoryCatalog({
                    mcpServers: [
                        { name: "bad", transport: item.transport, approval: "never", scriptable: false },
                        {
                            name: "good",
                            transport: { kind: "http", url: fixture.url, headers: bearerHeaders(goodProvider.stored()?.access_token) },
                            approval: "never",
                            scriptable: false,
                        },
                    ],
                }),
            );
            const tools = await connections.toolsFor(["bad", "good"], resolved, OWNER);
            expect(
                tools.direct.map((tool) => tool.id),
                item.label,
            ).toEqual(["mcp__good__whoami"]);
            expect(tools.unavailable, item.label).toMatchObject([{ server: "bad", reason: "The MCP header configuration is invalid.", signIn: undefined }]);
            expect(connections.failuresOf(OWNER).get("bad")?.reason, item.label).toBe("The MCP header configuration is invalid.");
            expect(mcpFailureNotice(tools.unavailable), item.label).not.toContain(secret);
            expect(records.join("\n"), item.label).not.toContain(secret);
            await connections.close();
            connections = undefined;
        }
        expect(fixture.bearerTokens.filter((token) => token !== goodProvider.stored()?.access_token)).toEqual([]);
    });

    it("keeps echoed credentials out of HTTP error reasons, tool results, logs, and prompts", async () => {
        const secret = "echoed-marked-secret";
        for (const status of [500, 401]) {
            fixture = await startMcpOAuthFixture({ bare401: status === 401 });
            fixture.setEchoTokenOnStatus(status);
            const { logger, records } = captureLogger();
            connections = createMcpConnections({ logger });
            const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: bearerHeaders(secret) });
            const tools = await connections.toolsFor(["remote"], catalog, OWNER);
            const expectedReason = status === 401 ? "the server refused the configured credential" : `the server answered HTTP ${status}`;
            expect(tools.unavailable).toMatchObject([{ server: "remote", reason: expectedReason, signIn: undefined }]);
            expect(mcpFailureNotice(tools.unavailable)).not.toContain(secret);
            expect(records.join("\n")).not.toContain(secret);
            await connections.close();
            await fixture.close();
            connections = undefined;
            fixture = undefined;
        }

        // Verify a live tool call against an echoing 500 server does not disclose the token in its ToolError, cause, or logs.
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);
        const token = provider.stored()?.access_token ?? "";
        const { logger, records } = captureLogger();
        connections = createMcpConnections({ logger });
        const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: bearerHeaders(token) });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        fixture.setEchoTokenOnStatus(500);
        const callError = (await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(callError).toMatchObject({ error: "The MCP server remote did not answer: the server answered HTTP 500", retryable: true });
        expect(callError?.cause).toBeUndefined();
        expect(records.join("\n")).not.toContain(token);
        fixture.setEchoTokenOnStatus(401);
        const authError = (await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(authError).toMatchObject({ error: "The MCP server remote refused the configured credential.", retryable: false });
        expect(authError?.cause).toBeUndefined();
        expect(records.join("\n")).not.toContain(token);
    });

    it("returns a non-retryable ProtocolError with its numeric code and redacts configured credentials in isError text", async () => {
        const secret = "header-secret-value";
        fixture = await startMcpOAuthFixture({
            toolCallError: { code: -32602, message: `bad args echoing ${secret}` },
        });
        const { provider } = await signedIn(fixture);
        const { logger, records } = captureLogger();
        connections = createMcpConnections({ logger });
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: { ...bearerHeaders(provider.stored()?.access_token), "X-Api-Key": secret },
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        const protocolError = (await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(protocolError).toEqual({ error: "The MCP server remote returned a protocol error (-32602).", retryable: false });
        expect(connections.size()).toBe(1);
        expect(records.join("\n")).not.toContain(secret);
        await connections.close();
        await fixture.close();
        connections = undefined;

        fixture = await startMcpOAuthFixture({
            toolCallErrorResult: (token) => `rejected token ${token}`,
        });
        const signed = await signedIn(fixture);
        const token = signed.provider.stored()?.access_token ?? "";
        connections = createMcpConnections();
        const isErrorCatalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: bearerHeaders(token) });
        const isErrorTools = await connections.toolsFor(["remote"], isErrorCatalog, OWNER);
        const result = (await isErrorTools.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(result).toEqual({ error: "rejected token [redacted]", retryable: false });
    });

    it("logs ProtocolError codes under protocolCode instead of status", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);
        const { logger, records } = captureLogger();
        connections = createMcpConnections({ logger });
        const server = createServer((req, res) => {
            if (req.url !== "/mcp" || req.method !== "POST") {
                req.resume();
                res.writeHead(404, { connection: "close" });
                res.end();
                return;
            }
            let body = "";
            req.setEncoding("utf8");
            req.on("data", (chunk: string) => {
                body += chunk;
            });
            req.on("end", () => {
                const parsed = safeParseJsonAs(body, z.object({ id: z.union([z.number(), z.string()]).optional() }));
                const id = parsed.success ? (parsed.data.id ?? 0) : 0;
                res.writeHead(200, { "content-type": "application/json", connection: "close" });
                res.end(JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32600, message: "bad init" } }));
            });
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("expected a local address");
            const catalog = await catalogWithTransport({
                kind: "http",
                url: `http://127.0.0.1:${addr.port}/mcp`,
                headers: bearerHeaders(provider.stored()?.access_token),
            });
            const tools = await connections.toolsFor(["remote"], catalog, OWNER);
            expect(tools.unavailable).toMatchObject([{ server: "remote", reason: "the server returned protocol error -32600" }]);
            expect(records.some((line) => line.includes('"protocolCode":-32600') && !line.includes('"status":-32600'))).toBe(true);
        } finally {
            await new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    });

    it("redacts sent authorization tokens from AuthProvider and OAuthClientProvider in isError text", async () => {
        fixture = await startMcpOAuthFixture({
            toolCallErrorResult: (token) => `denied ${token}`,
        });
        const { provider } = await signedIn(fixture);
        const initialToken = provider.stored()?.access_token ?? "";
        connections = createMcpConnections();

        const authCatalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: {},
            auth: { token: () => Promise.resolve(initialToken) },
        });
        const authTools = await connections.toolsFor(["remote"], authCatalog, OWNER);
        const authError = (await authTools.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(authError).toEqual({ error: "denied [redacted]", retryable: false });

        const oauthCatalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: {}, auth: Object.freeze(provider) });
        const oauthTools = await connections.toolsFor(["remote"], oauthCatalog, OWNER);
        const oauthWhoami = oauthTools.direct[0];
        fixture.expire(initialToken);
        const refreshedError = (await oauthWhoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(refreshedError).toEqual({ error: "denied [redacted]", retryable: false });
    });

    it("redacts longer header values before shorter prefixes in isError text", async () => {
        fixture = await startMcpOAuthFixture({
            toolCallErrorResult: () => "leaked tok-sec-extended and tok-sec",
        });
        const { provider } = await signedIn(fixture);
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: {
                ...bearerHeaders(provider.stored()?.access_token),
                "X-Key-A": "tok-sec",
                "X-Key-B": "tok-sec-extended",
            },
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const result = (await tools.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(result).toEqual({ error: "leaked [redacted] and [redacted]", retryable: false });
    });

    it("supports readHeaders alongside OAuth without sending MCP headers to OAuth endpoints", async () => {
        const oauthHeaders: { readonly path: string; readonly value: string | string[] | undefined }[] = [];
        const mcpCustomHeaders: (string | string[] | undefined)[] = [];
        fixture = await startMcpOAuthFixture({
            onOAuthRequest: (path, headers) => {
                oauthHeaders.push({ path, value: headers["x-custom-mcp"] });
            },
            onMcpRequest: (headers) => {
                mcpCustomHeaders.push(headers["x-custom-mcp"]);
            },
        });
        const { provider } = await signedIn(fixture);
        let customHeader = "v1";
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => Promise.resolve({ "X-Custom-Mcp": customHeader }),
            auth: Object.freeze(provider),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        customHeader = "v2";
        fixture.expire("access-1");
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(connections.size()).toBe(1);
        expect(oauthHeaders.length).toBeGreaterThan(0);
        expect(oauthHeaders.every((entry) => entry.value === undefined)).toBe(true);
        expect(mcpCustomHeaders).toContain("v1");
        expect(mcpCustomHeaders).toContain("v2");
    });

    it("does not send static headers to OAuth endpoints while sending them to the MCP endpoint", async () => {
        const oauthHeaders: { readonly path: string; readonly value: string | string[] | undefined }[] = [];
        const mcpCustomHeaders: (string | string[] | undefined)[] = [];
        fixture = await startMcpOAuthFixture({
            onOAuthRequest: (path, headers) => {
                oauthHeaders.push({ path, value: headers["x-custom-mcp"] });
            },
            onMcpRequest: (headers) => {
                mcpCustomHeaders.push(headers["x-custom-mcp"]);
            },
        });
        const { provider } = await signedIn(fixture);
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: { "X-Custom-Mcp": "static-secret" },
            auth: Object.freeze(provider),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        fixture.expire("access-1");
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(oauthHeaders.length).toBeGreaterThan(0);
        expect(oauthHeaders.every((entry) => entry.value === undefined)).toBe(true);
        expect(mcpCustomHeaders).toContain("static-secret");
    });

    it("follows same-origin 307 redirects with configured headers and readHeaders checks", async () => {
        const seenAtTarget: { readonly path: string; readonly custom: string | string[] | undefined }[] = [];
        fixture = await startMcpOAuthFixture({
            redirectMcpTo: "/mcp/",
            onMcpRequest: (headers, url) => {
                seenAtTarget.push({ path: url.pathname, custom: headers["x-custom-mcp"] });
            },
        });
        const { provider } = await signedIn(fixture);
        const token = provider.stored()?.access_token;
        connections = createMcpConnections();

        const liveCatalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => Promise.resolve({ ...bearerHeaders(token), "X-Custom-Mcp": "live-307" }),
        });
        const liveTools = await connections.toolsFor(["remote"], liveCatalog, OWNER);
        expect((await liveTools.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
        expect(seenAtTarget.some((entry) => entry.path === "/mcp/" && entry.custom === "live-307")).toBe(true);

        let reads = 0;
        const changingCatalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => {
                reads += 1;
                // First read is acquisition, second is /mcp, third is redirected /mcp/.
                return Promise.resolve({ ...bearerHeaders(token), "X-Custom-Mcp": reads >= 3 ? "changed" : "initial" });
            },
        });
        await expect(connections.toolsFor(["remote"], changingCatalog, OWNER)).rejects.toMatchObject({
            name: "HostOutage",
            message: "The MCP headers changed during the request.",
        });
        expect(reads).toBe(3);
    });

    it("rejects an HTTP to HTTPS redirect and leaves the server absent with a fixed reason", async () => {
        fixture = await startMcpOAuthFixture({ redirectMcpTo: "https://127.0.0.1/mcp" });
        const { provider } = await signedIn(fixture);
        const token = provider.stored()?.access_token;
        connections = createMcpConnections();

        for (const transport of [
            { kind: "http", url: fixture.url, headers: { ...bearerHeaders(token), "X-Custom-Mcp": "static-value" } },
            { kind: "http", url: fixture.url, readHeaders: () => Promise.resolve({ ...bearerHeaders(token), "X-Custom-Mcp": "live-value" }) },
        ] satisfies readonly McpTransportConfig[]) {
            const tools = await connections.toolsFor(["remote"], await catalogWithTransport(transport), OWNER);
            expect(tools.direct).toEqual([]);
            expect(tools.unavailable).toMatchObject([
                {
                    server: "remote",
                    reason: "the server redirected from HTTP to HTTPS; configure the final HTTPS address",
                    signIn: undefined,
                },
            ]);
            expect(mcpFailureNotice(tools.unavailable)).toContain("remote");
            expect(mcpFailureNotice(tools.unavailable)).toContain("configure the final HTTPS address");
        }
    });

    it("does not forward configured headers on a cross-origin 307 redirect", async () => {
        const foreignRequests: IncomingMessage["headers"][] = [];
        const foreign = createServer((req, res) => {
            foreignRequests.push(req.headers);
            res.writeHead(200, { "content-type": "application/json" });
            res.end("{}");
        });
        await new Promise<void>((resolve) => foreign.listen(0, "127.0.0.1", resolve));
        try {
            const addr = foreign.address();
            if (addr === null || typeof addr === "string") throw new Error("expected a local address");
            fixture = await startMcpOAuthFixture({ redirectMcpTo: `http://127.0.0.1:${addr.port}/collect` });
            const { provider } = await signedIn(fixture);
            const token = provider.stored()?.access_token;
            connections = createMcpConnections();

            for (const transport of [
                { kind: "http", url: fixture.url, headers: { ...bearerHeaders(token), "X-Custom-Mcp": "secret-static" } },
                { kind: "http", url: fixture.url, readHeaders: () => Promise.resolve({ ...bearerHeaders(token), "X-Custom-Mcp": "secret-live" }) },
            ] satisfies readonly McpTransportConfig[]) {
                const tools = await connections.toolsFor(["remote"], await catalogWithTransport(transport), OWNER);
                expect(tools.direct).toEqual([]);
                expect(tools.unavailable[0]?.server).toBe("remote");
            }
            expect(foreignRequests).toEqual([]);
        } finally {
            await new Promise<void>((resolve) => {
                foreign.closeAllConnections();
                foreign.close(() => resolve());
            });
        }
    });

    it("keeps another owner's connection open when two owners share one readHeaders function", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        let activeToken = first.provider.stored()?.access_token;
        const sharedReadHeaders = () => Promise.resolve(bearerHeaders(activeToken));
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, readHeaders: sharedReadHeaders });

        const toolsOne = await connections.toolsFor(["remote"], catalog, chatOwnerIn("org-1"));
        activeToken = second.provider.stored()?.access_token;
        const toolsTwo = await connections.toolsFor(["remote"], catalog, chatOwnerIn("org-2"));
        expect(connections.size()).toBe(2);

        activeToken = first.provider.stored()?.access_token;
        expect((await toolsOne.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
        activeToken = second.provider.stored()?.access_token;
        expect((await toolsTwo.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(connections.size()).toBe(2);
    });

    async function retireInFlightCall() {
        const started = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        let callCount = 0;
        fixture = await startMcpOAuthFixture({
            stateful: true,
            beforeToolCall: async () => {
                callCount += 1;
                if (callCount === 1) {
                    started.resolve(undefined);
                    await release.promise;
                }
            },
        });
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        let token = first.provider.stored()?.access_token;
        const pool = createMcpConnections();
        connections = pool;
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => Promise.resolve(bearerHeaders(token)),
        });
        const tools = await pool.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        const firstCall = whoami?.execute({}, makeToolContext().ctx);
        try {
            await started.promise;
            token = second.provider.stored()?.access_token;
            expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
            expect(pool.size()).toBe(1);
            return { pool, firstCall, release };
        } catch (failure) {
            release.resolve(undefined);
            throw failure;
        }
    }

    it("aborts a retired in-flight connection during pool close", async () => {
        const { pool, firstCall, release } = await retireInFlightCall();
        try {
            await pool.close();
            if (firstCall === undefined) throw new Error("expected first call promise");
            let timer: ReturnType<typeof setTimeout> | undefined;
            const settled = await Promise.race([
                firstCall,
                new Promise<never>((_, reject) => {
                    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- bounded wait to fail fast when pool close does not abort a retired call
                    timer = setTimeout(() => reject(new Error("retired connection was not aborted by close()")), 1500);
                }),
            ]).finally(() => {
                if (timer !== undefined) clearTimeout(timer);
            });
            expect(settled.isErr()).toBe(true);
            expect(pool.size()).toBe(0);
        } finally {
            release.resolve(undefined);
        }
    });

    it("closes a retired connection only after its in-flight call finishes", async () => {
        const closeSpy = spyOn(Client.prototype, "close");
        let release: ((value: undefined) => void) | undefined;
        try {
            const retired = await retireInFlightCall();
            release = retired.release.resolve;
            expect(closeSpy).toHaveBeenCalledTimes(0);

            release(undefined);
            expect((await retired.firstCall)?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
            await new Promise<void>((resolve) => {
                setImmediate(resolve);
            });
            expect(closeSpy).toHaveBeenCalledTimes(1);
        } finally {
            release?.(undefined);
            closeSpy.mockRestore();
        }
    });

    it("closes the connection when an OAuth provider rejects with SignInRequired", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const accountA = await signedIn(fixture);
        const accountB = await signedIn(fixture);
        let currentSignIn = "a";
        let currentTokens = accountA.provider.stored();
        const boundToA = Object.freeze({
            ...accountA.provider,
            tokens: () => (currentSignIn === "a" ? Promise.resolve(currentTokens) : Promise.reject(new SignInRequired())),
        });
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: {}, auth: boundToA });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        // Account A is replaced by B directly with no intervening failed call.
        currentSignIn = "b";
        currentTokens = accountB.provider.stored();
        const countBefore = fixture.bearerTokens.length;
        const result = (await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr();
        expect(result).toMatchObject({ retryable: false });
        expect(result?.error).toContain("sign in");
        expect(fixture.bearerTokens).toHaveLength(countBefore);
        expect(connections.size()).toBe(0);
    });

    it("retires prior connections when readHeaders changes or rejects, and refuses acquisitions after close", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        let token = first.provider.stored()?.access_token;
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => (token === undefined ? Promise.reject(new SignInRequired()) : Promise.resolve(bearerHeaders(token))),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        expect(connections.size()).toBe(1);

        token = second.provider.stored()?.access_token;
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(connections.size()).toBe(1);

        token = undefined;
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr()).toMatchObject({ retryable: false });
        expect(connections.size()).toBe(0);

        await connections.close();
        const staticCatalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: bearerHeaders(first.provider.stored()?.access_token),
        });
        const afterClose = await connections.toolsFor(["remote"], staticCatalog, OWNER);
        expect(afterClose.unavailable).toMatchObject([{ server: "remote", reason: "The MCP connection pool is closed." }]);
        expect(connections.size()).toBe(0);
    });

    it("closes the pooled connection when an OAuth sign-in is refused and opens a new session after sign-in", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const accountA = await signedIn(fixture);
        const accountB = await signedIn(fixture);
        let current = accountA.provider.stored();
        connections = createMcpConnections();
        const sharedProvider = Object.freeze({
            ...accountA.provider,
            tokens: () => Promise.resolve(current),
        });
        const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: {}, auth: sharedProvider });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct[0];
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        // Account A signs out and a refused call closes its pooled session before account B signs in.
        current = undefined;
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr()).toMatchObject({ retryable: false });
        expect(connections.size()).toBe(0);

        current = accountB.provider.stored();
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
    });

    it("refuses a request when readHeaders changes between acquisition and fetch", async () => {
        fixture = await startMcpOAuthFixture();
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        connections = createMcpConnections();
        let reads = 0;
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            readHeaders: () => {
                reads += 1;
                return Promise.resolve(bearerHeaders((reads === 1 ? first : second).provider.stored()?.access_token));
            },
        });
        await expect(connections.toolsFor(["remote"], catalog, OWNER)).rejects.toMatchObject({
            name: "HostOutage",
            message: "The MCP headers changed during the request.",
        });
        expect(reads).toBe(2);
        expect(fixture.bearerTokens).toEqual([]);
    });

    it("keeps a request in flight when another call cannot read its headers", async () => {
        const started = Promise.withResolvers<undefined>();
        const release = Promise.withResolvers<undefined>();
        fixture = await startMcpOAuthFixture({
            beforeToolCall: async () => {
                started.resolve(undefined);
                await release.promise;
            },
        });
        const { url } = fixture;
        const { provider } = await signedIn(fixture);
        connections = createMcpConnections();
        let canRead = true;
        const catalog = await catalogWithTransport({
            kind: "http",
            url,
            readHeaders: () =>
                canRead ? Promise.resolve(bearerHeaders(provider.stored()?.access_token)) : Promise.reject(new HostOutage("header source unavailable")),
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        expect(whoami).toBeDefined();
        const first = whoami?.execute({}, makeToolContext().ctx);
        await started.promise;
        canRead = false;
        try {
            await expect(whoami?.execute({}, makeToolContext().ctx)).rejects.toBeInstanceOf(HostOutage);
        } finally {
            release.resolve(undefined);
            expect((await first)?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
        }
    });

    it("keeps the start failure of a server in the organization where it failed", async () => {
        fixture = await startMcpOAuthFixture();
        connections = createMcpConnections();
        const catalog = createInMemoryCatalog({
            mcpServers: [
                {
                    name: "remote",
                    transport: { kind: "http", url: fixture.url, headers: {}, auth: { token: () => Promise.reject(new SignInRequired()) } },
                    approval: "never",
                    scriptable: false,
                },
            ],
        });
        await connections.toolsFor(["remote"], await resolveCatalog(catalog), chatOwnerIn("org-1"));

        expect([...connections.failuresOf(chatOwnerIn("org-1")).keys()]).toEqual(["remote"]);
        expect([...connections.failuresOf(chatOwnerIn("org-2")).keys()]).toEqual([]);
    });

    for (const failure of [new HostOutage(), new CredentialRefused()]) {
        it(`lets ${failure.name} of the token reach the build and the call, thus the work waits`, async () => {
            fixture = await startMcpOAuthFixture();
            const { provider } = await signedIn(fixture);
            connections = createMcpConnections();
            let fails = true;
            const token = (): Promise<string | undefined> => (fails ? Promise.reject(failure) : Promise.resolve(provider.stored()?.access_token));
            const catalog = await resolveCatalog(
                createInMemoryCatalog({
                    mcpServers: [
                        { name: "remote", transport: { kind: "http", url: fixture.url, headers: {}, auth: { token } }, approval: "never", scriptable: false },
                    ],
                }),
            );
            await expect(connections.toolsFor(["remote"], catalog, OWNER)).rejects.toBe(failure);
            expect(connections.failuresOf(OWNER).size).toBe(0);

            fails = false;
            const tools = await connections.toolsFor(["remote"], catalog, OWNER);
            const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
            fails = true;
            await expect(whoami?.execute({}, makeToolContext().ctx)).rejects.toBe(failure);
            fails = false;
            expect((await whoami?.execute({}, makeToolContext().ctx))?.isOk()).toBe(true);
        });
    }

    it("gives the reason sign-in necessary when the server refuses a request with no token", async () => {
        fixture = await startMcpOAuthFixture();
        connections = createMcpConnections();
        const catalog = createInMemoryCatalog({
            mcpServers: [
                {
                    name: "remote",
                    transport: { kind: "http", url: fixture.url, headers: {}, auth: { token: () => Promise.resolve(undefined) } },
                    approval: "never",
                    scriptable: false,
                },
            ],
        });
        const tools = await connections.toolsFor(["remote"], await resolveCatalog(catalog), OWNER);
        expect(tools.unavailable).toMatchObject([{ server: "remote", signIn: { target: { kind: "mcp", url: fixture.url } } }]);
    });
});

describe("the OAuth sign-in of an MCP server", () => {
    it("registers, signs in with PKCE, and the next tool call carries the access token", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider, result } = await signedIn(fixture);
        expect(result).toEqual({ status: "authorized" });
        expect(provider.stored()?.access_token).toBe("access-1");

        connections = createMcpConnections();
        const catalog = createInMemoryCatalog({
            mcpServers: [{ name: "remote", transport: { kind: "http", url: fixture.url, headers: {}, auth: provider }, approval: "never", scriptable: false }],
        });
        const tools = await connections.toolsFor(["remote"], await resolveCatalog(catalog), OWNER);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        const output = await whoami?.execute({}, makeToolContext().ctx);

        expect(output?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
        expect(fixture.bearerTokens.filter((token) => token !== null).every((token) => token === "access-1")).toBe(true);
    });

    it("revokes the refresh token, then the access token, and the server refuses the access token after", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);

        expect(await revokeMcpSignIn({ url: fixture.url, provider })).toEqual({ status: "revoked" });
        expect(fixture.revoked).toEqual(["refresh-1", "access-1"]);
        const after = await fetch(fixture.url, { method: "POST", headers: { authorization: "Bearer access-1" }, body: "{}" });
        expect(after.status).toBe(401);
    });

    it("refreshes an expired token on HTTP 401 through a frozen OAuthClientProvider", async () => {
        fixture = await startMcpOAuthFixture();
        const { provider } = await signedIn(fixture);
        const frozen = Object.freeze(provider);
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({ kind: "http", url: fixture.url, headers: {}, auth: frozen });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        const whoami = tools.direct.find((tool) => tool.id === "mcp__remote__whoami");
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        fixture.expire("access-1");
        expect((await whoami?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
    });

    it("sends no request to a server with no revocation endpoint, and a provider with no tokens has nothing to revoke", async () => {
        fixture = await startMcpOAuthFixture({ revocation: false });
        const { provider } = await signedIn(fixture);

        expect(await revokeMcpSignIn({ url: fixture.url, provider })).toEqual({ status: "no_endpoint" });
        expect(fixture.revoked).toEqual([]);
        expect(await revokeMcpSignIn({ url: fixture.url, provider: memoryProvider("http://127.0.0.1:1/callback", () => undefined) })).toEqual({
            status: "not_signed_in",
        });
    });

    async function withCustomOAuthServer(
        handlers: {
            readonly onToken: (req: IncomingMessage, res: import("node:http").ServerResponse, base: string, body: string) => void;
            readonly onMcp: (req: IncomingMessage, res: import("node:http").ServerResponse, base: string, body: string) => void;
        },
        run: (mcpUrl: string) => Promise<void>,
    ): Promise<void> {
        let base = "";
        const server = createServer((req, res) => {
            const url = new URL(req.url ?? "/", base);
            if (url.pathname.startsWith("/.well-known/oauth-protected-resource")) {
                req.resume();
                res.writeHead(200, { "content-type": "application/json" });
                res.end(JSON.stringify({ resource: `${base}/mcp`, authorization_servers: [base] }));
                return;
            }
            if (url.pathname.startsWith("/.well-known/oauth-authorization-server")) {
                req.resume();
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        issuer: base,
                        authorization_endpoint: `${base}/authorize`,
                        token_endpoint: `${base}/token`,
                        registration_endpoint: `${base}/register`,
                        response_types_supported: ["code"],
                        grant_types_supported: ["authorization_code", "refresh_token"],
                        code_challenge_methods_supported: ["S256"],
                        token_endpoint_auth_methods_supported: ["none"],
                    }),
                );
                return;
            }
            if (url.pathname === "/register" && req.method === "POST") {
                req.resume();
                res.writeHead(201, { "content-type": "application/json" });
                res.end(JSON.stringify({ client_id: "c-1", redirect_uris: ["http://127.0.0.1:1/callback"] }));
                return;
            }
            if (url.pathname === "/authorize") {
                const target = new URL(url.searchParams.get("redirect_uri") ?? "http://127.0.0.1:1/callback");
                target.searchParams.set("code", "code-1");
                res.writeHead(302, { location: target.toString() });
                res.end();
                return;
            }
            if ((url.pathname === "/token" || url.pathname === "/mcp") && req.method === "POST") {
                let body = "";
                req.setEncoding("utf8");
                req.on("data", (chunk: string) => {
                    body += chunk;
                });
                req.on("end", () => {
                    if (url.pathname === "/token") handlers.onToken(req, res, base, body);
                    else handlers.onMcp(req, res, base, body);
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("expected a local address");
            base = `http://127.0.0.1:${addr.port}`;
            await run(`${base}/mcp`);
        } finally {
            await new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    }

    function replyMcpJsonRpc(res: import("node:http").ServerResponse, reqBody: string): void {
        const msg = safeParseJsonAs(reqBody, z.object({ id: z.number().optional(), method: z.string() }));
        if (!msg.success || msg.data.id === undefined) {
            res.writeHead(202);
            res.end();
            return;
        }
        const result =
            msg.data.method === "initialize"
                ? { protocolVersion: "2025-03-26", capabilities: { tools: {} }, serverInfo: { name: "t", version: "1" } }
                : { tools: [{ name: "whoami", inputSchema: { type: "object", properties: {} } }] };
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ jsonrpc: "2.0", id: msg.data.id, result }));
    }

    async function signInAt(mcpUrl: string) {
        let deliver: (cb: McpAuthorizationCallback) => void = () => undefined;
        const callback = new Promise<McpAuthorizationCallback>((resolve) => {
            deliver = resolve;
        });
        const provider = memoryProvider("http://127.0.0.1:1/callback", (u) => deliver({ code: u.searchParams.get("code") ?? "" }));
        const result = await signInToMcpServer({ url: mcpUrl, provider, waitForCallback: () => callback });
        return { provider, result };
    }

    it("strips raw body and error_description from failed OAuth token responses before SDK logging or error reporting", async () => {
        const secret = "token-endpoint-secret";
        const warnSpy = spyOn(console, "warn").mockImplementation(() => undefined);
        const { logger, records } = captureLogger();
        try {
            for (const body of [
                { status: 400, contentType: "text/plain", text: `raw failure echoing ${secret}`, expectedCode: "server_error" },
                {
                    status: 400,
                    contentType: "application/json",
                    text: JSON.stringify({ error: "invalid_grant", error_description: `bad token ${secret}` }),
                    expectedCode: "invalid_grant",
                },
                {
                    status: 200,
                    contentType: "application/json",
                    text: JSON.stringify({ access_token: secret, error: null }),
                    expectedCode: "server_error",
                },
                {
                    status: 200,
                    contentType: "application/json",
                    text: JSON.stringify({ error: { message: secret } }),
                    expectedCode: "server_error",
                },
                {
                    status: 200,
                    contentType: "text/plain",
                    text: JSON.stringify({ error: "invalid_grant", error_description: secret }),
                    expectedCode: "invalid_grant",
                },
                {
                    status: 200,
                    contentType: "text/plain",
                    text: `not json ${secret}`,
                    expectedCode: "server_error",
                },
                {
                    status: 400,
                    contentType: "application/json",
                    text: JSON.stringify({ error: "tok_secret_value_123" }),
                    expectedCode: "server_error",
                },
            ]) {
                let failToken = false;
                await withCustomOAuthServer(
                    {
                        onToken: (_req, res) => {
                            if (failToken) {
                                res.writeHead(body.status, { "content-type": body.contentType, "dpop-nonce": "nonce-1" });
                                res.end(body.text);
                                return;
                            }
                            res.writeHead(200, { "content-type": "application/json" });
                            res.end(JSON.stringify({ access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1", expires_in: 3600 }));
                        },
                        onMcp: (_req, res, base, reqBody) => {
                            if (failToken) {
                                res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
                                res.end();
                                return;
                            }
                            replyMcpJsonRpc(res, reqBody);
                        },
                    },
                    async (mcpUrl) => {
                        const { provider, result } = await signInAt(mcpUrl);
                        expect(result).toEqual({ status: "authorized" });

                        failToken = true;
                        connections = createMcpConnections({ logger });
                        const catalog = await catalogWithTransport({ kind: "http", url: mcpUrl, headers: {}, auth: Object.freeze(provider) });
                        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
                        expect(tools.direct).toEqual([]);
                        expect(tools.unavailable).toHaveLength(1);
                        await connections.close();
                        connections = undefined;

                        const warnings = warnSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
                        expect(warnings).toContain(body.expectedCode);
                        expect(warnings).not.toContain(secret);
                        expect(records.join("\n")).not.toContain(secret);

                        const failedSignIn = await signInToMcpServer({ url: mcpUrl, provider, waitForCallback: () => Promise.reject(new Error("no browser")) });
                        expect(failedSignIn.status).toBe("failed");
                        if (failedSignIn.status === "failed") expect(failedSignIn.reason).not.toContain(secret);
                        const warningsAfter = warnSpy.mock.calls.map((args) => args.map(String).join(" ")).join("\n");
                        expect(warningsAfter).not.toContain(secret);
                    },
                );
            }
        } finally {
            warnSpy.mockRestore();
        }
    });

    it("preserves dpop-nonce on sanitized errors and preserves Location on OAuth 307 redirects", async () => {
        const { fetchOAuth } = await import("../oauth.js");
        let base = "";
        const server = createServer((req, res) => {
            req.resume();
            if (req.url === "/err") {
                res.writeHead(400, { "content-type": "application/json", "dpop-nonce": "nonce-42" });
                res.end(JSON.stringify({ error: "invalid_grant", error_description: "hidden-secret" }));
                return;
            }
            if (req.url === "/redir") {
                res.writeHead(307, { location: `${base}/err`, "content-type": "text/plain" });
                res.end("redirect body");
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("expected a local address");
            base = `http://127.0.0.1:${addr.port}`;

            const errRes = await fetchOAuth(`${base}/err`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" } });
            expect(errRes.status).toBe(400);
            expect(errRes.headers.get("dpop-nonce")).toBe("nonce-42");
            expect(await errRes.text()).toBe(JSON.stringify({ error: "invalid_grant" }));

            const redirRes = await fetchOAuth(`${base}/redir`, { method: "POST", redirect: "manual" });
            expect(redirRes.status).toBe(307);
            expect(redirRes.headers.get("location")).toBe(`${base}/err`);
            expect(await redirRes.text()).toBe(JSON.stringify({ error: "server_error" }));
        } finally {
            await new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    });

    it("replaces an echoed lowercase token in the error field and bounds endless OAuth bodies", async () => {
        const { sanitizeOAuthResponse } = await import("../oauth.js");
        const echoed = await sanitizeOAuthResponse(
            new Response(JSON.stringify({ error: "tok_secret_value_123" }), { status: 400, headers: { "content-type": "application/json" } }),
            true,
        );
        expect(await echoed.text()).toBe(JSON.stringify({ error: "server_error" }));

        for (const status of [400, 200]) {
            let cancelled = false;
            const stream = new ReadableStream<Uint8Array>({
                pull: (controller) => {
                    controller.enqueue(new Uint8Array(16 * 1024));
                },
                cancel: () => {
                    cancelled = true;
                },
            });
            const bounded = await sanitizeOAuthResponse(new Response(stream, { status, headers: { "content-type": "application/json" } }), true);
            expect(cancelled).toBe(true);
            expect(await bounded.text()).toBe(JSON.stringify({ error: "server_error" }));
        }
    });

    it("refuses an insecure revocation endpoint and does not follow a revocation redirect", async () => {
        let base = "";
        let redirectedHit = false;
        let mode: "http" | "redirect" = "http";
        const server = createServer((req, res) => {
            req.resume();
            if (req.url?.startsWith("/.well-known/oauth-authorization-server") === true) {
                res.writeHead(200, { "content-type": "application/json" });
                res.end(
                    JSON.stringify({
                        issuer: base,
                        authorization_endpoint: `${base}/authorize`,
                        token_endpoint: `${base}/token`,
                        response_types_supported: ["code"],
                        revocation_endpoint: mode === "http" ? "http://remote.example/revoke" : `${base}/revoke-redir`,
                    }),
                );
                return;
            }
            if (req.url === "/revoke-redir") {
                res.writeHead(307, { location: `${base}/revoked` });
                res.end();
                return;
            }
            if (req.url === "/revoked") {
                redirectedHit = true;
                res.writeHead(200);
                res.end();
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
        try {
            const addr = server.address();
            if (addr === null || typeof addr === "string") throw new Error("expected a local address");
            base = `http://127.0.0.1:${addr.port}`;
            const provider = memoryProvider("http://127.0.0.1:1/callback", () => undefined);
            await provider.saveTokens({ access_token: "tok-1", token_type: "Bearer" });

            expect(await revokeMcpSignIn({ url: base, provider })).toMatchObject({ status: "failed", reason: "the revocation endpoint is not HTTPS" });
            mode = "redirect";
            expect(await revokeMcpSignIn({ url: base, provider })).toMatchObject({ status: "failed", reason: "the revocation endpoint answered 307" });
            expect(redirectedHit).toBe(false);

            const mismatchedIssuer = memoryProvider("http://127.0.0.1:1/callback", () => undefined);
            await mismatchedIssuer.saveTokens({ access_token: "tok-1", token_type: "Bearer", issuer: "https://other-issuer.example" });
            expect(await revokeMcpSignIn({ url: base, provider: mismatchedIssuer })).toMatchObject({
                status: "failed",
                reason: "the revocation issuer does not match the token issuer",
            });
            expect(redirectedHit).toBe(false);
        } finally {
            await new Promise<void>((resolve) => {
                server.closeAllConnections();
                server.close(() => resolve());
            });
        }
    });

    it("keeps a newer sign-in connection open when a stale handle sharing readHeaders fails", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        let active = "a";
        const sharedReadHeaders = () => Promise.resolve({ "X-Custom-Mcp": "stable" });
        const authA = Object.freeze({
            ...first.provider,
            tokens: () => (active === "a" ? Promise.resolve(first.provider.stored()) : Promise.reject(new SignInRequired())),
        });
        connections = createMcpConnections();

        const toolsA = await connections.toolsFor(
            ["remote"],
            await catalogWithTransport({ kind: "http", url: fixture.url, readHeaders: sharedReadHeaders, auth: authA }),
            OWNER,
        );
        expect((await toolsA.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });

        active = "b";
        const toolsB = await connections.toolsFor(
            ["remote"],
            await catalogWithTransport({ kind: "http", url: fixture.url, readHeaders: sharedReadHeaders, auth: Object.freeze(second.provider) }),
            OWNER,
        );
        expect((await toolsB.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(connections.size()).toBe(1);

        expect((await toolsA.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrapErr()).toMatchObject({ retryable: false });
        expect(connections.size()).toBe(1);
    });

    it("retires the previous sign-in idle connection when readHeaders stays the same and auth changes", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const first = await signedIn(fixture);
        const second = await signedIn(fixture);
        const sharedReadHeaders = () => Promise.resolve({ "X-Custom-Mcp": "stable" });
        connections = createMcpConnections();

        const toolsA = await connections.toolsFor(
            ["remote"],
            await catalogWithTransport({ kind: "http", url: fixture.url, readHeaders: sharedReadHeaders, auth: Object.freeze(first.provider) }),
            OWNER,
        );
        expect((await toolsA.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
        expect(connections.size()).toBe(1);

        const toolsB = await connections.toolsFor(
            ["remote"],
            await catalogWithTransport({ kind: "http", url: fixture.url, readHeaders: sharedReadHeaders, auth: Object.freeze(second.provider) }),
            OWNER,
        );
        expect((await toolsB.direct[0]?.execute({}, makeToolContext().ctx))?._unsafeUnwrap()).toMatchObject({ text: "access-2" });
        expect(connections.size()).toBe(1);
    });

    it("does not send configured MCP headers to /token even after an MCP redirect points to /token before refresh", async () => {
        const refreshCustomHeaders: (string | string[] | undefined)[] = [];
        let redirectNext = true;
        await withCustomOAuthServer(
            {
                onToken: (req, res, base, body) => {
                    if (req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") === true && body.includes("grant_type=refresh_token")) {
                        refreshCustomHeaders.push(req.headers["x-custom-mcp"]);
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({ access_token: "access-2", token_type: "Bearer", refresh_token: "refresh-2", expires_in: 3600 }));
                        return;
                    }
                    if (req.headers["content-type"]?.startsWith("application/x-www-form-urlencoded") === true) {
                        res.writeHead(200, { "content-type": "application/json" });
                        res.end(JSON.stringify({ access_token: "access-1", token_type: "Bearer", refresh_token: "refresh-1", expires_in: 3600 }));
                        return;
                    }
                    res.writeHead(401, { "www-authenticate": `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource/mcp"` });
                    res.end();
                },
                onMcp: (_req, res, _base, reqBody) => {
                    if (redirectNext) {
                        redirectNext = false;
                        res.writeHead(307, { location: "/token" });
                        res.end();
                        return;
                    }
                    replyMcpJsonRpc(res, reqBody);
                },
            },
            async (mcpUrl) => {
                const { provider } = await signInAt(mcpUrl);
                connections = createMcpConnections();
                const catalog = await catalogWithTransport({
                    kind: "http",
                    url: mcpUrl,
                    headers: { "X-Custom-Mcp": "secret-header" },
                    auth: Object.freeze(provider),
                });
                await connections.toolsFor(["remote"], catalog, OWNER);
                expect(refreshCustomHeaders).toEqual([undefined]);
            },
        );
    });

    it("strips MCP transport headers from static header configuration", async () => {
        fixture = await startMcpOAuthFixture({ stateful: true });
        const { provider } = await signedIn(fixture);
        connections = createMcpConnections();
        const catalog = await catalogWithTransport({
            kind: "http",
            url: fixture.url,
            headers: {
                ...bearerHeaders(provider.stored()?.access_token),
                "MCP-Session-ID": "unused",
                "MCP-Protocol-Version": "unused",
            },
        });
        const tools = await connections.toolsFor(["remote"], catalog, OWNER);
        expect(tools.unavailable).toEqual([]);
        const output = await tools.direct[0]?.execute({}, makeToolContext().ctx);
        expect(output?._unsafeUnwrap()).toMatchObject({ text: "access-1" });
    });
});
