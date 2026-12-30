import { randomUUIDv7 } from "bun";
import {
    revokeMcpSignIn,
    SignInRequired,
    type McpOAuthClientInformation,
    type McpOAuthClientMetadata,
    type McpOAuthDiscoveryState,
    type McpOAuthProvider,
    type McpOAuthTokens,
} from "@inflexa-ai/harness";
import { z } from "zod";

import { env } from "../../lib/env.ts";
import { acquireFileLock, holdsFileLock, releaseFileLock } from "../../lib/lock.ts";
import { getLogger } from "../../lib/log.ts";
import { createSecretStore, type SecretStoreOpts } from "./secret_store.ts";

/** The sign-in state of one MCP endpoint: the client registration, the tokens, and the code verifier of a flow in progress. */
export type McpTokenEntry = {
    readonly redirectUrl?: string;
    readonly clientInformation?: McpOAuthClientInformation;
    readonly tokens?: McpOAuthTokens;
    readonly codeVerifier?: string;
    /** Identifies one interactive sign-in; token refreshes keep it and a new sign-in replaces it. */
    readonly signInId?: string;
};

/** The outcome of a locked store update callback. */
export type McpTokenUpdate<T> =
    | { readonly action: "keep"; readonly result: T }
    | { readonly action: "write"; readonly entry: McpTokenEntry; readonly result: T }
    | { readonly action: "delete"; readonly result: T };

/**
 * Where the sign-in state of each MCP endpoint lives. On macOS the Keychain holds it, and a `0600` file is the
 * fallback when the Keychain refuses a write, for example a locked Keychain in an SSH session. On Linux and Windows
 * the file holds it. Each entry is keyed by the URL of the endpoint, thus a copy of a config entry under a new name
 * still reaches the same sign-in, and a different URL needs its own sign-in.
 */
export type McpTokenStore = {
    readonly read: (endpoint: string) => Promise<McpTokenEntry | undefined>;
    readonly update: <T>(endpoint: string, change: (current: McpTokenEntry | undefined) => McpTokenUpdate<T>) => Promise<T>;
};

/** The stored tokens: an access token and its type, plus the fields that the OAuth server adds. */
const TokensSchema = z.custom<McpOAuthTokens>((value) => z.looseObject({ access_token: z.string(), token_type: z.string() }).safeParse(value).success);

/** The stored registration: a client id, plus the fields that the OAuth server adds. */
const ClientInformationSchema = z.custom<McpOAuthClientInformation>((value) => z.looseObject({ client_id: z.string() }).safeParse(value).success);

/** The JSON form of an entry. */
const McpTokenEntrySchema = z.object({
    redirectUrl: z.string().optional(),
    clientInformation: ClientInformationSchema.optional(),
    tokens: TokensSchema.optional(),
    codeVerifier: z.string().optional(),
    signInId: z.string().optional(),
});

/** The Keychain service of the MCP sign-ins. */
const KEYCHAIN_SERVICE = "inflexa-mcp";

/** The secret store of the MCP sign-ins, injectable for tests. */
export type McpTokenStoreOpts = Partial<Omit<SecretStoreOpts, "service">> & {
    /** Override the lock wait budget for tests. */
    readonly lockWaitMs?: number;
};

let sharedStore: McpTokenStore | undefined;

function lockFailureMessage(error: { readonly type: string; readonly path: string }): string {
    switch (error.type) {
        case "timed_out":
            return `timed out waiting for MCP token store lock at ${error.path}`;
        case "lock_lost":
            return `lost MCP token store lock at ${error.path} before writing`;
        default:
            return `could not lock MCP token store at ${error.path}`;
    }
}

/** The sign-in state of each MCP endpoint as JSON in a {@link SecretStore}, keyed by the URL of the endpoint. */
export function createMcpTokenStore(opts: McpTokenStoreOpts = {}): McpTokenStore {
    const filePath = opts.filePath ?? env.mcpTokensPath;
    const lockPath = `${filePath}.lock`;
    const secrets = createSecretStore({ ...opts, service: KEYCHAIN_SERVICE, filePath });
    let queue: Promise<void> = Promise.resolve();

    const readEntry = async (endpoint: string): Promise<McpTokenEntry | undefined> => {
        const text = await secrets.read(endpoint);
        if (text === undefined) return undefined;
        return JSON.parseWith(text, McpTokenEntrySchema) ?? undefined;
    };

    const runQueued = <T>(work: () => Promise<T>): Promise<T> => {
        const result = queue.then(work, work);
        queue = result.then(
            () => undefined,
            () => undefined,
        );
        return result;
    };

    return {
        read: readEntry,
        update: (endpoint, change) =>
            runQueued(async () => {
                const acquired = await acquireFileLock(lockPath, { createParent: true, waitMs: opts.lockWaitMs });
                if (acquired.isErr()) throw new Error(lockFailureMessage(acquired.error));
                const lock = acquired.value;
                try {
                    const current = await readEntry(endpoint);
                    const next = change(current);
                    if (next.action === "keep") return next.result;
                    const held = holdsFileLock(lock);
                    if (held.isErr() || !held.value) throw new Error(lockFailureMessage({ type: "lock_lost", path: lockPath }));
                    if (next.action === "write") await secrets.write(endpoint, JSON.stringify(next.entry));
                    else await secrets.remove(endpoint);
                    return next.result;
                } finally {
                    releaseFileLock(lock);
                }
            }),
    };
}

/** The single process-wide MCP token store shared by the customization service and the harness runtime. */
export function sharedMcpTokenStore(): McpTokenStore {
    if (sharedStore === undefined) sharedStore = createMcpTokenStore();
    return sharedStore;
}

/**
 * The current sign-in id of `endpoint`. Reads without taking the lock when an id already exists, and acquires the
 * lock only to backfill a legacy entry that has tokens without an id. A backfill failure leaves only that endpoint
 * with no usable sign-in id so other catalog entries stay available.
 */
export async function readMcpSignInId(store: McpTokenStore, endpoint: string): Promise<string | undefined> {
    let entry: McpTokenEntry | undefined;
    try {
        entry = await store.read(endpoint);
    } catch (cause) {
        getLogger("mcp-tokens").warn({ err: cause }, "could not read MCP sign-in entry");
        return undefined;
    }
    if (entry === undefined || entry.tokens === undefined) return undefined;
    if (entry.signInId !== undefined) return entry.signInId;
    try {
        return await store.update(endpoint, (current) => {
            if (current === undefined || current.tokens === undefined) return { action: "keep", result: undefined };
            if (current.signInId !== undefined) return { action: "keep", result: current.signInId };
            const signInId = randomUUIDv7();
            return { action: "write", entry: { ...current, signInId }, result: signInId };
        });
    } catch (cause) {
        getLogger("mcp-tokens").warn({ err: cause }, "could not persist sign-in id for legacy MCP entry");
        return undefined;
    }
}

/** Remove the stored entry for `endpoint` under the lock and return what was removed. */
export function takeMcpSignIn(store: McpTokenStore, endpoint: string): Promise<McpTokenEntry | undefined> {
    return store.update(endpoint, (current) => ({ action: "delete", result: current }));
}

/** What a provider of one server needs: the store, and either an interactive callback or a bound sign-in id. */
export type McpOAuthProviderOpts = {
    readonly server: string;
    readonly url: string;
    readonly store: McpTokenStore;
} & (
    | {
          /** The loopback callback of an interactive sign-in. */
          readonly redirectUrl: string;
          /** Open the authorization page. */
          readonly openBrowser?: (url: URL) => void;
          readonly signInId?: never;
          readonly revoke?: never;
      }
    | {
          /** The sign-in id that this non-interactive provider is bound to. `null` accepts no stored sign-in. */
          readonly signInId: string | null;
          readonly redirectUrl?: never;
          readonly openBrowser?: never;
          /** Revoke rotated tokens dropped when the bound sign-in is no longer active. */
          readonly revoke?: typeof revokeMcpSignIn;
      }
);

/** The redirect URL of a provider that cannot sign in. The server never sees it, because a refresh needs no redirect. */
const NON_INTERACTIVE_REDIRECT = "http://127.0.0.1/inflexa-mcp-callback";

/** A read-only provider holding one captured token set and its client registration for RFC 7009 revocation. */
export function createStaticRevokeProvider(tokens: McpOAuthTokens, clientInformation: McpOAuthClientInformation | undefined): McpOAuthProvider {
    const metadata: McpOAuthClientMetadata = {
        client_name: "Inflexa",
        redirect_uris: [NON_INTERACTIVE_REDIRECT],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
    };
    return {
        get redirectUrl() {
            return NON_INTERACTIVE_REDIRECT;
        },
        get clientMetadata() {
            return metadata;
        },
        clientInformation: () => clientInformation,
        saveClientInformation: () => undefined,
        tokens: () => tokens,
        saveTokens: () => undefined,
        redirectToAuthorization: () => undefined,
        saveCodeVerifier: () => undefined,
        codeVerifier: () => "",
    };
}

async function revokeDroppedTokens(
    server: string,
    url: string,
    tokens: McpOAuthTokens,
    clientInformation: McpOAuthClientInformation | undefined,
    revoke: typeof revokeMcpSignIn,
): Promise<void> {
    try {
        const result = await revoke({ url, provider: createStaticRevokeProvider(tokens, clientInformation) });
        if (result.status === "failed") {
            getLogger("mcp-tokens").warn({ server, reason: result.reason }, "could not revoke dropped MCP tokens");
        }
    } catch {
        getLogger("mcp-tokens").warn({ server }, "could not revoke dropped MCP tokens");
    }
}

/**
 * The OAuth client of one MCP server over the token store. A provider for a tool call reads and refreshes the stored
 * tokens for its bound `signInId`. A provider for `inflexa mcp auth` keeps its client registration in memory until
 * `saveTokens` writes the complete new sign-in entry with a fresh UUIDv7 `signInId`.
 */
export function createMcpOAuthProvider(opts: McpOAuthProviderOpts): McpOAuthProvider {
    const isInteractive = opts.redirectUrl !== undefined;
    const redirectUrl = opts.redirectUrl ?? NON_INTERACTIVE_REDIRECT;
    const matchesBound = (entry: McpTokenEntry | undefined): entry is McpTokenEntry =>
        !isInteractive && opts.signInId !== null && entry !== undefined && entry.signInId === opts.signInId;
    let codeVerifier: string | undefined;
    let discoveryState: McpOAuthDiscoveryState | undefined;
    let interactiveClientInfo: McpOAuthClientInformation | undefined;
    let boundClientInfo: McpOAuthClientInformation | undefined;
    const metadata: McpOAuthClientMetadata = {
        client_name: "Inflexa",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code", "refresh_token"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
    };
    return {
        get redirectUrl() {
            return redirectUrl;
        },
        get clientMetadata() {
            return metadata;
        },
        clientInformation: async () => {
            if (isInteractive) return interactiveClientInfo;
            const entry = await opts.store.read(opts.url);
            if (!matchesBound(entry)) throw new SignInRequired();
            boundClientInfo = entry.clientInformation;
            return entry.clientInformation;
        },
        saveClientInformation: async (clientInformation) => {
            if (isInteractive) {
                interactiveClientInfo = clientInformation;
                return;
            }
            await opts.store.update(opts.url, (current) => {
                if (!matchesBound(current)) return { action: "keep", result: undefined };
                boundClientInfo = clientInformation;
                return { action: "write", entry: { ...current, clientInformation, redirectUrl }, result: undefined };
            });
        },
        tokens: async () => {
            if (isInteractive) return undefined;
            const entry = await opts.store.read(opts.url);
            if (!matchesBound(entry)) throw new SignInRequired();
            return entry.tokens;
        },
        saveTokens: async (tokens) => {
            if (isInteractive) {
                const entry: McpTokenEntry = {
                    clientInformation: interactiveClientInfo,
                    redirectUrl,
                    tokens,
                    signInId: randomUUIDv7(),
                };
                await opts.store.update(opts.url, () => ({ action: "write", entry, result: undefined }));
                return;
            }
            let dropped: boolean;
            try {
                dropped = await opts.store.update(opts.url, (current) => {
                    if (!matchesBound(current)) return { action: "keep", result: true };
                    return { action: "write", entry: { ...current, tokens }, result: false };
                });
            } catch (failure) {
                await revokeDroppedTokens(opts.server, opts.url, tokens, boundClientInfo, opts.revoke ?? revokeMcpSignIn);
                throw failure;
            }
            if (dropped) {
                await revokeDroppedTokens(opts.server, opts.url, tokens, boundClientInfo, opts.revoke ?? revokeMcpSignIn);
            }
        },
        redirectToAuthorization: (authorizationUrl) => {
            opts.openBrowser?.(authorizationUrl);
        },
        saveCodeVerifier: (verifier) => {
            codeVerifier = verifier;
        },
        // The SDK asks for the verifier only after it saved one in the same flow. An empty verifier makes the token
        // exchange fail at the authorization server, which the sign-in then reports.
        codeVerifier: () => codeVerifier ?? "",
        // The SDK binds the callback to the authorization server that started the flow (SEP-2352). One sign-in runs in
        // one process, thus the state lives beside the verifier.
        saveDiscoveryState: (state) => {
            discoveryState = state;
        },
        discoveryState: () => discoveryState,
    };
}
