/**
 * The MCP client of the harness. Each call runs in the harness process on the host, never in the sandbox. The harness
 * connects to a server at its first use and keeps the connection in a pool of fixed size. The pool keys a connection
 * on the credential owner and the config of the server, thus a connection of one owner never serves another.
 */

import { Client, SdkErrorCode, SdkHttpError, StreamableHTTPClientTransport, UnauthorizedError, type Tool as McpTool } from "@modelcontextprotocol/client";
import { getDefaultEnvironment, StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { err, ok } from "neverthrow";
import { z } from "zod";

import type { McpAgentTools, McpServerFailure, McpToolSource } from "../catalog/equip.js";
import { credentialOwnerKey, credentialOwnerLevel } from "../catalog/owner.js";
import type { ResolvedCatalog } from "../catalog/resolve.js";
import { hostFailureOf, SignInRequired, type SignInNeed } from "../catalog/sign-in.js";
import type { CatalogOwner, McpServerConfig } from "../catalog/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { errorMessageOf } from "../lib/thrown.js";
import type { Tool, ToolError } from "../tools/define-tool.js";
import { mcpToolNames } from "./names.js";
import { mcpOutputOf, type McpToolOutput } from "./result.js";

/** The time that a connect or a listing of tools can take before the server counts as absent. */
const CONNECT_TIMEOUT_MS = 30_000;

/** The most connections that the pool keeps open by default. */
export const DEFAULT_MCP_MAX_CONNECTIONS = 64;

/** The reason of a server that needs a sign-in. */
export const SIGN_IN_NECESSARY = "sign-in necessary";

/** The shape of the config that decides a new connection. The auth object is an object of the host, thus it is not part of it. */
function fingerprintOf(config: McpServerConfig): string {
    const { transport } = config;
    return transport.kind === "stdio"
        ? JSON.stringify(["stdio", transport.command, transport.args, transport.env])
        : JSON.stringify(["http", transport.url, transport.headers]);
}

function transportOf(config: McpServerConfig, onStderr: (text: string) => void): StdioClientTransport | StreamableHTTPClientTransport {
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
    return new StreamableHTTPClientTransport(new URL(transport.url), {
        requestInit: { headers: { ...transport.headers } },
        authProvider: transport.auth,
    });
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
    /** The calls in flight. The pool closes only a connection with none. */
    inFlight: number;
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
    // The last start failure, by the owner and the server name.
    const failures = new Map<string, { readonly ownerKey: string; readonly failure: McpServerFailure }>();
    // The last error output of each local server, by the key of its connection.
    const stderrTails = new Map<string, string>();
    const keepStderr = (key: string, text: string): void => {
        stderrTails.set(key, ((stderrTails.get(key) ?? "") + text).slice(-STDERR_TAIL_CHARS));
    };

    const closeConnection = async (key: string): Promise<void> => {
        const connection = connections.get(key);
        connections.delete(key);
        stderrTails.delete(key);
        if (connection === undefined) return;
        try {
            await (await connection.client).close();
        } catch (failure) {
            logger.warn("an MCP connection did not close", logger.errorFields(failure));
        }
    };

    /** Close the least recently used idle connections until the pool fits its size. */
    const trim = (): void => {
        for (const [key, connection] of connections) {
            if (connections.size <= maxConnections) return;
            if (connection.inFlight === 0) void closeConnection(key);
        }
    };

    const connectionOf = (config: McpServerConfig, ownerKey: string): { readonly key: string; readonly connection: Connection } => {
        const key = `${ownerKey}\0${fingerprintOf(config)}`;
        const known = connections.get(key);
        if (known !== undefined) {
            connections.delete(key);
            connections.set(key, known);
            return { key, connection: known };
        }
        const client = (async () => {
            const made = new Client(clientInfo);
            await made.connect(
                transportOf(config, (text) => keepStderr(key, text)),
                { timeout: CONNECT_TIMEOUT_MS },
            );
            return made;
        })();
        const connection: Connection = { client, inFlight: 0 };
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
                const { key, connection } = connectionOf(config, ownerKey);
                connection.inFlight += 1;
                try {
                    const client = await connection.client;
                    const result = await client.callTool({ name: tool.name, arguments: input }, { signal: ctx.signal });
                    const output = mcpOutputOf(result);
                    if (result.isError === true) return err({ error: output.text || `The MCP tool ${tool.name} failed.`, retryable: false });
                    return ok(output);
                } catch (failure) {
                    // The token failed before the request, thus the server did not get the call, and the work pauses.
                    if (hostFailureOf(failure) !== undefined) throw failure;
                    const error = mcpCallErrorOf(config.name, failure);
                    // A dead connection connects again at the next call. A refused sign-in keeps its connection.
                    if (error.retryable) await closeConnection(key);
                    return err(error);
                } finally {
                    connection.inFlight -= 1;
                    trim();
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
            const { key, connection } = connectionOf(config, ownerKey);
            connection.inFlight += 1;
            try {
                const client = await connection.client;
                listed = (await client.listTools(undefined, { timeout: CONNECT_TIMEOUT_MS })).tools;
            } catch (failure) {
                // A failure of the host is no state of the server: the build of the agent pauses its work.
                if (hostFailureOf(failure) !== undefined) {
                    connection.inFlight -= 1;
                    await closeConnection(key);
                    throw failure;
                }
                // An absent server is a normal state: the agent runs with its other tools, and it learns the reason. The
                // error output of a local server stays with the host, because it can hold a secret of the server.
                const signIn = needsSignIn(failure);
                const stderr = stderrTails.get(key)?.trim();
                const recorded: McpServerFailure = {
                    server,
                    target: mcpTargetOf(config),
                    at: new Date(),
                    reason: signIn ? SIGN_IN_NECESSARY : (errorMessageOf(failure) ?? "the server did not start"),
                    signIn: signIn ? signInNeedOf(failure, config, owner) : undefined,
                    stderr: stderr === undefined || stderr.length === 0 ? undefined : stderr,
                };
                failures.set(`${ownerKey}\0${server}`, { ownerKey, failure: recorded });
                unavailable.push(recorded);
                logger.warn("an MCP server did not answer; its tools are absent", { server, reason: recorded.reason, stderr, ...logger.errorFields(failure) });
                connection.inFlight -= 1;
                await closeConnection(key);
                continue;
            }
            connection.inFlight -= 1;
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
            await Promise.all([...connections.keys()].map((key) => closeConnection(key)));
        },
    };
}
