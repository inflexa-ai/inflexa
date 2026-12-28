import { afterEach, describe, expect, it } from "bun:test";
import type { OAuthClientProvider, StoredOAuthClientInformation, StoredOAuthTokens } from "@modelcontextprotocol/client";

import { createInMemoryCatalog } from "../../catalog/memory.js";
import { CredentialRefused, HostOutage, SignInRequired } from "../../catalog/sign-in.js";
import { ownerOf } from "../../catalog/owner.js";
import { resolveCatalog } from "../../catalog/resolve.js";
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

    it("sends no request to a server with no revocation endpoint, and a provider with no tokens has nothing to revoke", async () => {
        fixture = await startMcpOAuthFixture({ revocation: false });
        const { provider } = await signedIn(fixture);

        expect(await revokeMcpSignIn({ url: fixture.url, provider })).toEqual({ status: "no_endpoint" });
        expect(fixture.revoked).toEqual([]);
        expect(await revokeMcpSignIn({ url: fixture.url, provider: memoryProvider("http://127.0.0.1:1/callback", () => undefined) })).toEqual({
            status: "not_signed_in",
        });
    });
});
