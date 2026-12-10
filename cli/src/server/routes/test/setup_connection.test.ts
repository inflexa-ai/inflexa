import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import type { Hono } from "hono";
import { err, ok } from "neverthrow";
import { z } from "zod";

import type { ServerBootState, ShutdownMode } from "../../../api/server.ts";
import type { ConnectionSignInFrame } from "../../../api/setup.ts";
import { readSseFrames } from "../../../client/api.ts";
import type { ContainerRuntime } from "../../../lib/container.ts";
import { runtimes } from "../../../lib/container.ts";
import { readConfig, writeConfig } from "../../../lib/config.ts";
import { env } from "../../../lib/env.ts";
import { checkEndpointHost, type ResolveHost } from "../../../lib/model_endpoint.ts";
import { recordOrEmpty } from "../../../lib/json_record.ts";
import { present } from "../../../lib/present.ts";
import { MODEL_KEY_ACCOUNT } from "../../../modules/customization/credentials.ts";
import type { SecretStore } from "../../../modules/customization/secret_store.ts";
import type { ConnectionModelsBody, DirectConnectionBody } from "../../../api/setup.ts";
import { writeAgentModel } from "../../../modules/harness/config.ts";
import { LISTING_BODY_MAX_BYTES } from "../../../modules/harness/model_listing.ts";
import {
    DEFAULT_DIRECT_WRITE_OPTS,
    listDirectConnectionModels,
    writeProbedDirectConnection,
    type ProviderLoginOpts,
    type SignInError,
} from "../../../modules/infra/setup.ts";
import type { OAuthAccountKind } from "../../../modules/infra/oauth_accounts.ts";
import { createPageGrantStore } from "../../report_page_grants.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { COUNTED_BODY_CHUNK, countedBody } from "../../../test_support/stream.ts";
import { idleLifecycle } from "../../../test_support/server.ts";
import { until } from "../../../test_support/until.ts";
import { buildApp } from "../../app.ts";
import { createBrowserSessionStore } from "../../browser_session.ts";
import { createSetupService, SETUP_RUN_CONFLICT, type SetupService } from "../../setup.ts";
import { idleSetup } from "../../../test_support/setup.ts";
import type { FsError } from "../../../lib/fs.ts";
import type { ServerBoot } from "../../boot.ts";
import { createServerLifecycle, type ServerLifecycle } from "../../lifecycle.ts";
import type { ServerEnv } from "../../http.ts";
import { DEFAULT_SETUP_CONNECTION_ROUTE_OPTS, setupConnectionRoutes, type SetupConnectionRouteOpts } from "../setup_connection.ts";

// The routes alone, with no app and no bearer check, except the test of the paths. Each test gives the work that it
// expects, and each other work fails the request. The write tests run the real write over a fake endpoint, a store in
// memory, and the config.json of the sandbox.

const KEY = "sk-ant-secret-0123456789abcdef";
const BOOTING = "The model connection cannot change while the server boots. Try again when the boot ends.";
const AUTH_URL = "https://claude.ai/oauth/authorize?code=true&client_id=9d1c250a&state=s1";
const identity = { version: "0.0.0-test", apiVersion: 1, startedAt: "2026-10-02T00:00:00.000Z" } as const;

const STATES: Record<ServerBootState["phase"], ServerBootState> = {
    starting: { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } },
    setup_required: { ...identity, phase: "setup_required", missing: ["connection"], postgresJob: null },
    ready: { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-sonnet-5" } },
    failed: {
        ...identity,
        phase: "failed",
        bootError: { code: "sign_in_required", message: "Sign in with `inflexa up`.", detailLines: [] },
        attemptStartedAt: identity.startedAt,
        failedAt: identity.startedAt,
        failedStep: null,
    },
};

/** A boot in `phase` that counts the calls of `start`. */
function bootIn(phase: ServerBootState["phase"]): { boot: ServerBoot; starts: () => number } {
    let starts = 0;
    return {
        boot: {
            state: () => STATES[phase],
            runtime: () => null,
            start: () => {
                starts += 1;
                return Promise.resolve();
            },
        },
        starts: () => starts,
    };
}

function unexpected(name: string): () => never {
    return () => {
        throw new Error(`the test did not expect a call of ${name}`);
    };
}

/** The connection step of a test that expects no answer of 200. */
const NO_SETUP: Pick<SetupService, "connection" | "setupRun"> = { connection: unexpected("connection"), setupRun: () => null };

type RouteLifecycle = Parameters<typeof setupConnectionRoutes>[2];

/** The lifecycle of a test that expects no restart, in a server that does not stop. */
const NO_RESTART: RouteLifecycle = { requestRestart: unexpected("requestRestart"), stopping: () => null, restarting: () => false };

/** A lifecycle that accepts each restart and records its mode. */
function restartLog(): { lifecycle: RouteLifecycle; modes: ShutdownMode[] } {
    const modes: ShutdownMode[] = [];
    return {
        modes,
        lifecycle: {
            requestRestart: (mode) => {
                modes.push(mode);
                return ok({ mode, activeTurns: 0 });
            },
            stopping: () => null,
            restarting: () => false,
        },
    };
}

/** The cause of a restart whose successor did not start, as the lifecycle of the server gives it. */
const SUCCESSOR_FAILED: FsError = { type: "io_failed", op: "start the detached server", cause: new Error("the successor did not start") };

/** A lifecycle in a server that does not stop, whose restart cannot start. */
const RESTART_FAILS: RouteLifecycle = { requestRestart: () => err(SUCCESSOR_FAILED), stopping: () => null, restarting: () => false };

/**
 * The lifecycle of the server (`createServerLifecycle`) over a turn registry with no turns and an exit that only counts.
 * Each start of a successor gives its outcome to `successors`, and `failSuccessor` makes the next starts fail.
 */
function serverLifecycle(): { lifecycle: ServerLifecycle; successors: ("started" | "failed")[]; failSuccessor: (fail: boolean) => void; exits: () => number } {
    const successors: ("started" | "failed")[] = [];
    let failing = false;
    let exits = 0;
    const lifecycle = createServerLifecycle({
        drainLimitMs: 60_000,
        abortGraceMs: 5_000,
        refuseNewTurns: () => undefined,
        runningTurnCount: () => 0,
        abortRunningTurns: () => undefined,
        whenNoRunningTurns: () => Promise.resolve(),
        // With no turns the wait for the turns wins each race, thus the clock never fires.
        sleep: () => new Promise<void>(() => undefined),
        exit: () => {
            exits += 1;
            return Promise.resolve();
        },
        startSuccessor: () => {
            successors.push(failing ? "failed" : "started");
            return failing ? err(SUCCESSOR_FAILED) : ok({ end: () => undefined });
        },
    });
    return {
        lifecycle,
        successors,
        failSuccessor: (fail) => {
            failing = fail;
        },
        exits: () => exits,
    };
}

/** A line of the log. The serializer writes an Error `err` as an object with its message, and each other value as it is. */
const logLine = z.looseObject({ msg: z.string(), err: z.json().optional() });

/** The `err` field of the log line whose message is `msg`, or `undefined` when no line has that message. */
function loggedCause(lines: readonly string[], msg: string): z.infer<typeof logLine>["err"] {
    return lines.map((line) => parsedJson(line, logLine)).find((entry) => entry.msg === msg)?.err;
}

/** A resolver of the host check that gives a public address for each name, thus only an IP literal can be refused. */
const PUBLIC_NAMES: ResolveHost = () => Promise.resolve(["93.184.215.14"]);

/**
 * Each work fails the request, except `onShutdown` and `checkHost`: the routes register their stop hook when they are
 * built, and each body passes the host check. The check is the real one over {@link PUBLIC_NAMES}.
 */
const UNEXPECTED: SetupConnectionRouteOpts = {
    engine: unexpected("engine"),
    signIn: unexpected("signIn"),
    write: unexpected("write"),
    listModels: unexpected("listModels"),
    checkHost: (baseURL) => checkEndpointHost(baseURL, PUBLIC_NAMES),
    deliver: unexpected("deliver"),
    onShutdown: () => undefined,
};

/** The stored value of each account of `held`, with the JSON of the value parsed: the store keeps the endpoint with the key. */
function heldValues(held: ReadonlyMap<string, string>): [string, unknown][] {
    return [...held].map(([account, value]) => [account, parsedJson(value, z.json())]);
}

/** True when each character of `text` is ASCII. */
function isAscii(text: string): boolean {
    for (let i = 0; i < text.length; i++) if (text.charCodeAt(i) > 0x7f) return false;
    return true;
}

const ENGINE: ContainerRuntime = runtimes.docker;

/** A gate that a fake awaits, and that the test opens. */
function gate(): { wait: Promise<void>; open: () => void } {
    const { promise, resolve } = Promise.withResolvers<undefined>();
    return { wait: promise.then(() => undefined), open: () => resolve(undefined) };
}

/** `settled` when `promise` settles before the next macrotask, which runs each pending microtask first. */
function settledAtOnce(promise: Promise<unknown>): Promise<"settled" | "pending"> {
    return Promise.race([promise.then(() => "settled" as const), Promise.sleep(0).then(() => "pending" as const)]);
}

function send(routes: Hono<ServerEnv>, method: string, path: string, body?: unknown): Promise<Response> {
    const init: RequestInit = body === undefined ? { method } : { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
    return Promise.resolve(routes.request(path, init));
}

/** Each frame of a sign-in stream, until the stream closes. */
async function framesOf(response: Response): Promise<ConnectionSignInFrame[]> {
    const frames: ConnectionSignInFrame[] = [];
    for await (const item of readSseFrames<ConnectionSignInFrame>(present(response.body), "http://test")) frames.push(item._unsafeUnwrap());
    return frames;
}

/** The body of a key write of `claude-sonnet-5` to the Anthropic API. */
function keyBody(over: Partial<DirectConnectionBody> = {}): DirectConnectionBody {
    return { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", model: "claude-sonnet-5", credential: { kind: "key", key: KEY }, ...over };
}

/**
 * A sign-in that sends the authorization URL, then waits for `wait` and gives `outcome`: a boolean is a sign-in that
 * succeeded, true when its record changed the `models` block, and an error is a sign-in that failed. It records the
 * provider and the signal.
 */
function scriptedSignIn(
    outcome: boolean | SignInError,
    wait: Promise<void> = Promise.resolve(),
): { signIn: SetupConnectionRouteOpts["signIn"]; calls: { provider: OAuthAccountKind; signal: AbortSignal | undefined }[] } {
    const calls: { provider: OAuthAccountKind; signal: AbortSignal | undefined }[] = [];
    return {
        calls,
        signIn: async (_rt, provider, opts: ProviderLoginOpts) => {
            calls.push({ provider, signal: opts.signal });
            await opts.onAuthorize(AUTH_URL, new URL(provider === "claude" ? "http://localhost:54545/" : "http://localhost:1455/"));
            await wait;
            return typeof outcome === "boolean" ? ok(outcome) : err(outcome);
        },
    };
}

describe("PUT / — the write of a direct connection", () => {
    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    /** The production routes, with the write over `endpoint`, a store in memory, and the config.json of the sandbox. */
    function writeRoutes(
        boot: ServerBoot,
        endpoint: (url: string) => Response,
        refuseWrite?: Error,
        lifecycle: RouteLifecycle = NO_RESTART,
    ): { routes: Hono<ServerEnv>; held: Map<string, string> } {
        const held = new Map<string, string>();
        const store: Pick<SecretStore, "read" | "write" | "remove"> = {
            read: (account) => Promise.resolve(held.get(account)),
            write: (account, value) => {
                if (refuseWrite !== undefined) return Promise.reject(refuseWrite);
                held.set(account, value);
                return Promise.resolve();
            },
            remove: (account) => {
                held.delete(account);
                return Promise.resolve();
            },
        };
        const routes = setupConnectionRoutes(boot, createSetupService(), lifecycle, {
            ...UNEXPECTED,
            write: (input, call) => writeProbedDirectConnection(input, call, { doFetch: (url) => Promise.resolve(endpoint(url)), store }),
        });
        return { routes, held };
    }

    /** The stored value of a key write of {@link KEY} on the Anthropic API, as {@link heldValues} gives it. */
    const STORED_ANTHROPIC_KEY = { provider: "anthropic", baseURL: "https://api.anthropic.com/v1", key: KEY } as const;

    test("scenario: a new key for the same connection needs no restart — config.json keeps its models block, and the answer says restarting: false", async () => {
        const models = {
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "stored", scheme: "x-api-key" },
                contextWindow: 200_000,
                requestTimeoutMs: 120_000,
            },
            agents: { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" },
        };
        // Written by a person, not by writeConfig: only a person sets `contextWindow`, in the order of the person.
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models }, null, 4));
        const before = recordOrEmpty(readConfig().models);
        const server = serverLifecycle();
        const { routes, held } = writeRoutes(
            bootIn("ready").boot,
            (url) => (url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({})),
            undefined,
            server.lifecycle,
        );
        held.set(MODEL_KEY_ACCOUNT, "sk-ant-old-key-0123456789");

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(recordOrEmpty(readConfig().models)).toEqual(before);
        expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, STORED_ANTHROPIC_KEY]]);
        expect(server.successors).toEqual([]);
        expect(server.lifecycle.stopping()).toBeNull();
    });

    test.each([
        ["a base URL with a trailing slash", { baseURL: "https://gw.example/v1/" }, { provider: "anthropic", baseURL: "https://gw.example/v1", key: KEY }],
        [
            "the implied protocol written out",
            { protocol: "anthropic" },
            { provider: "anthropic", baseURL: "https://gw.example/v1", protocol: "anthropic", key: KEY },
        ],
    ] as const)(
        "scenario: a write form of the same endpoint keeps the connection — %s keeps the base URL, the contextWindow, and each pin, and a ready server does not restart",
        async (_name, over, stored) => {
            const models = {
                connection: {
                    mode: "direct",
                    provider: "anthropic",
                    baseURL: "https://gw.example/v1",
                    auth: { kind: "stored", scheme: "x-api-key" },
                    contextWindow: 200_000,
                },
                agents: { conversation: "claude-sonnet-5", sandbox: "claude-opus-5" },
            };
            mkdirSync(dirname(env.configPath), { recursive: true });
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models }, null, 4));
            const server = serverLifecycle();
            const { routes, held } = writeRoutes(
                bootIn("ready").boot,
                (url) => (url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({})),
                undefined,
                server.lifecycle,
            );
            held.set(MODEL_KEY_ACCOUNT, "sk-ant-old-key-0123456789");

            const response = await send(routes, "PUT", "/", keyBody({ baseURL: "https://gw.example/v1", ...over }));

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toEqual({
                connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
                restarting: false,
            });
            expect(recordOrEmpty(readConfig().models)).toEqual(models);
            expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, stored]]);
            expect(server.successors).toEqual([]);
        },
    );

    /** A direct connection with a stored key on the Anthropic API, and a pin for each agent. */
    const READY_DIRECT_MODELS = {
        connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } },
        agents: { conversation: "claude-sonnet-5", sandbox: "claude-sonnet-5" },
    } as const;

    test("scenario: a new key for the same connection needs no restart — a different writer that changes the models block during the probes does not count as a change of the write", async () => {
        seedReadyDirect();
        const server = serverLifecycle();
        const { routes, held } = writeRoutes(
            bootIn("ready").boot,
            (url) => {
                // A settings change of the person, while the probes of the write run. Its own route restarts the server.
                if (url.endsWith("/models")) writeAgentModel("sandbox", "claude-opus-5")._unsafeUnwrap();
                return url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({});
            },
            undefined,
            server.lifecycle,
        );

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(server.successors).toEqual([]);
        expect(server.lifecycle.stopping()).toBeNull();
        expect(recordOrEmpty(readConfig().models)).toEqual({ ...READY_DIRECT_MODELS, agents: { ...READY_DIRECT_MODELS.agents, sandbox: "claude-opus-5" } });
        expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, STORED_ANTHROPIC_KEY]]);
    });

    test("scenario: a change in ready applies through a restart — a key write for a new endpoint changes the models block, and the server restarts in the mode drain", async () => {
        seedReadyDirect();
        const server = serverLifecycle();
        const { routes } = writeRoutes(
            bootIn("ready").boot,
            (url) => (url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({})),
            undefined,
            server.lifecycle,
        );

        const response = await send(routes, "PUT", "/", keyBody({ baseURL: "https://gw.corp/v1" }));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: true,
        });
        expect(server.successors).toEqual(["started"]);
        expect(server.lifecycle.stopping()).toBe("drain");
        expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).baseURL).toBe("https://gw.corp/v1");
    });

    /** Write {@link READY_DIRECT_MODELS} as the config.json of the sandbox. */
    function seedReadyDirect(): void {
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: READY_DIRECT_MODELS }));
    }

    test.each(["https://gw.example/v1/", "https://gw.example/v1//"])(
        "the PUT trims the trailing slash of the base URL %s before the write: a new endpoint is saved with no trailing slash",
        async (baseURL) => {
            const probed: string[] = [];
            const { routes } = writeRoutes(bootIn("failed").boot, (url) => {
                probed.push(url);
                return url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({});
            });

            const response = await send(routes, "PUT", "/", keyBody({ baseURL }));

            expect(response.status).toBe(200);
            expect(recordOrEmpty(readConfig().models).connection).toEqual({
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://gw.example/v1",
                auth: { kind: "stored", scheme: "x-api-key" },
            });
            expect(probed).toEqual(["https://gw.example/v1/models", "https://gw.example/v1/messages"]);
        },
    );

    test.each([
        ["a host that is not ASCII, which goes into punycode", "https://gäteway.example/v1", "https://xn--gteway-bua.example/v1"],
        ["a path that is not ASCII, which goes into percent-encoding", "https://gw.example/v1/über", "https://gw.example/v1/%C3%BCber"],
        ["a path that is not ASCII and a trailing slash", "https://gw.example/v1/über/", "https://gw.example/v1/%C3%BCber"],
        ["an upper-case host and the default port of https", "HTTPS://GW.Example:443/v1", "https://gw.example/v1"],
        ["the default port of http and a trailing slash", "http://gw.example:80/v1/", "http://gw.example/v1"],
        ["the first character past the C1 controls and U+00A0 (U+00A1)", "https://gw.example/v1\u00a1", "https://gw.example/v1%C2%A1"],
        // U+200B is a format character: `trim` keeps it, and it is not a control character. Thus the check of the text
        // lets it pass, and the URL form decides: a path encodes it, and a host drops it.
        ["a zero-width space (U+200B) in the path, which goes into percent-encoding", "https://gw.example/v1\u200b", "https://gw.example/v1%E2%80%8B"],
        ["a zero-width space (U+200B) in the host, which the URL form drops", "https://gw\u200b.example/v1", "https://gw.example/v1"],
        ["the first and the last visible ASCII character, which stay", "https://gw.example/!v1~", "https://gw.example/!v1~"],
    ])(
        "scenario: the base URL is saved in its URL form — the PUT saves a base URL with %s in its ASCII URL form: config.json, the stored key value, and each probe get that form",
        async (_name, baseURL, saved) => {
            const probed: string[] = [];
            const { routes, held } = writeRoutes(bootIn("failed").boot, (url) => {
                probed.push(url);
                return url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({});
            });

            const response = await send(routes, "PUT", "/", keyBody({ baseURL }));

            expect(response.status).toBe(200);
            expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).baseURL).toBe(saved);
            expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, { provider: "anthropic", baseURL: saved, key: KEY }]]);
            expect([...held.values()].every(isAscii)).toBe(true);
            expect(probed).toEqual([`${saved}/models`, `${saved}/messages`]);
        },
    );

    test("scenario: a key is stored after the probes pass — 200 with the ConnectionSetup, a boot attempt, and no key in the answer", async () => {
        const { boot, starts } = bootIn("failed");
        const { routes, held } = writeRoutes(boot, (url) =>
            url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({}),
        );

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        const text = await response.text();
        expect(parsedJson(text, z.json())).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(text).not.toContain(KEY);
        expect(starts()).toBe(1);
        expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, STORED_ANTHROPIC_KEY]]);
        expect(recordOrEmpty(recordOrEmpty(readConfig().models).connection).auth).toEqual({ kind: "stored", scheme: "x-api-key" });
        expect(readFileSync(env.configPath, "utf8")).not.toContain(KEY);
    });

    test("scenario: a helper command goes through the same route — the probes get its token, config.json gets the command source and the pin of each agent, and the store gets no key", async () => {
        const { boot, starts } = bootIn("failed");
        const probed: string[] = [];
        // The text of the command does not hold the token that it prints.
        const command = "printf 'tok-%s' helper";
        const { routes, held } = writeRoutes(boot, (url) => {
            probed.push(url);
            return url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({});
        });

        const response = await send(routes, "PUT", "/", keyBody({ credential: { kind: "command", command, scheme: "bearer" } }));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(recordOrEmpty(readConfig().models)).toEqual({
            connection: {
                mode: "direct",
                provider: "anthropic",
                baseURL: "https://api.anthropic.com/v1",
                auth: { kind: "command", command, scheme: "bearer" },
            },
            agents: { conversation: "claude-sonnet-5", sandbox: "claude-sonnet-5" },
        });
        expect(probed).toEqual(["https://api.anthropic.com/v1/models", "https://api.anthropic.com/v1/messages"]);
        expect(held.size).toBe(0);
        expect(readFileSync(env.configPath, "utf8")).not.toContain("tok-helper");
        expect(starts()).toBe(1);
    });

    test("scenario: a write with no model waits for the choice of the models — 200, no agent has a choice, and the boot start is called", async () => {
        const boot = bootIn("setup_required");
        const { routes } = writeRoutes(boot.boot, (url) => Response.json(url.endsWith("/models") ? { data: [{ id: "claude-opus-5-5" }] } : {}));
        writeAgentModel("conversation", "claude-old")._unsafeUnwrap();

        const response = await send(routes, "PUT", "/", keyBody({ model: undefined }));

        expect(response.status).toBe(200);
        expect(recordOrEmpty(readConfig().models).agents).toEqual({});
        expect(boot.starts()).toBe(1);
    });

    test("scenario: an endpoint with no listing asks for a model — 400 validation_error on the field `model`, nothing is written, and no boot attempt", async () => {
        const boot = bootIn("setup_required");
        const { routes, held } = writeRoutes(boot.boot, () => new Response(null, { status: 404 }));

        const response = await send(routes, "PUT", "/", keyBody({ model: undefined }));

        expect(response.status).toBe(400);
        const reason = "The endpoint lists no models. Send a model, which proves the credential.";
        expect(await errorBody(response)).toEqual({
            error: "validation_error",
            message: reason,
            details: { formErrors: [], fieldErrors: { model: [reason] } },
        });
        expect(held.size).toBe(0);
        expect(existsSync(env.configPath)).toBe(false);
        expect(boot.starts()).toBe(0);
    });

    test("scenario: a rejected credential writes nothing — 400 validation_error with the reason, no key, and no boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const { routes, held } = writeRoutes(boot, () => new Response(null, { status: 401 }));

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(400);
        const text = await response.text();
        expect(text).not.toContain(KEY);
        expect(parsedJson(text, z.json())).toEqual({
            error: "validation_error",
            message:
                "The endpoint rejected the credential (HTTP 401). Check the x-api-key scheme and that the source mints a valid token for https://api.anthropic.com/v1.",
        });
        expect(starts()).toBe(0);
        expect(held.size).toBe(0);
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("scenario: a rejected credential writes nothing — an error answer with no end gives 400 validation_error with the excerpt of its first bytes and no key, and the read of the ping stops at its bound", async () => {
        const bodies: ReturnType<typeof countedBody>[] = [];
        const { boot, starts } = bootIn("failed");
        const { routes, held } = writeRoutes(boot, () => {
            const body = countedBody([`bad key ${KEY} `], "endless");
            bodies.push(body);
            return new Response(body.stream, { status: 500 });
        });

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toEqual({
            error: "validation_error",
            message: `The endpoint answered the credential test with HTTP 500: ${`bad key <the credential> ${"x".repeat(300)}`.slice(0, 300)}`,
        });
        // The first body is the answer of /models, which the probe does not read. The second is the answer of the ping.
        expect(bodies).toHaveLength(2);
        expect(present(bodies[1]).pulled()).toBeLessThanOrEqual(64 * 1024 + 2 * COUNTED_BODY_CHUNK);
        await present(bodies[1]).cancelled;
        expect(held.size).toBe(0);
        expect(existsSync(env.configPath)).toBe(false);
        expect(starts()).toBe(0);
    }, 5_000);

    test("scenario: the key stays out of each persisted surface and each answer — no answer and no log line holds the key", async () => {
        const log = captureLog();
        const passing = (url: string): Response => (url.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({}));
        const answers: Response[] = [];

        answers.push(await send(writeRoutes(bootIn("failed").boot, passing).routes, "PUT", "/", keyBody()));
        answers.push(await send(writeRoutes(bootIn("failed").boot, () => new Response("upstream down", { status: 500 })).routes, "PUT", "/", keyBody()));
        answers.push(await send(writeRoutes(bootIn("failed").boot, passing, new Error("the Keychain is locked")).routes, "PUT", "/", keyBody()));
        await log.stop();

        expect(answers.map((answer) => answer.status)).toEqual([200, 400, 500]);
        for (const answer of answers) expect(await answer.text()).not.toContain(KEY);
        // The refused store write is a 500, and its cause goes to the log: the log must hold that line, with no key.
        expect(log.lines.some((line) => line.includes("could not write the model connection"))).toBe(true);
        for (const line of log.lines) expect(line).not.toContain(KEY);
        expect(readFileSync(env.configPath, "utf8")).not.toContain(KEY);
    });

    test("a write that the store or the config refuses gives 500 internal_error with generic text, and no boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            write: () => Promise.resolve(err({ type: "write_failed", message: "The credential store refused the key: the Keychain is locked." })),
        });

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(starts()).toBe(0);
    });

    test("the write gets the body as the client sent it, and the lock ends with the write", async () => {
        const { boot } = bootIn("failed");
        const written: DirectConnectionBody[] = [];
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "deepseek", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: (input) => {
                    written.push(input);
                    return Promise.resolve(ok(true));
                },
            },
        );
        const command = { kind: "command", command: "my-helper", scheme: "bearer", format: "exec-credential", ttlMs: 60_000 } as const;
        const body = keyBody({ provider: "deepseek", baseURL: "http://gw.corp:8080/v1", protocol: "openai-compatible", credential: command });

        expect((await send(routes, "PUT", "/", body)).status).toBe(200);
        expect((await send(routes, "PUT", "/", body)).status).toBe(200);

        expect(written).toEqual([body, body]);
    });
});

describe("a change after the boot started, and a second change", () => {
    test.each([
        ["PUT", "/", keyBody()],
        ["POST", "/sign-in", { provider: "claude" }],
    ] as const)("scenario: a change while the boot runs is refused — phase starting, %s %s gives 409 conflict as JSON", async (method, path, body) => {
        const { boot, starts } = bootIn("starting");
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, UNEXPECTED);

        const response = await send(routes, method, path, body);

        expect(response.status).toBe(409);
        expect(response.headers.get("Content-Type")).toStartWith("application/json");
        expect(await errorBody(response)).toEqual({ error: "conflict", message: BOOTING });
        expect(starts()).toBe(0);
    });

    test.each([
        ["PUT", "/", keyBody()],
        ["POST", "/sign-in", { provider: "claude" }],
    ] as const)("a change while an `inflexa setup` run writes the settings is refused — %s %s gives 409 conflict", async (method, path, body) => {
        const { boot, starts } = bootIn("setup_required");
        const routes = setupConnectionRoutes(boot, { ...NO_SETUP, setupRun: () => 4242 }, NO_RESTART, UNEXPECTED);

        const response = await send(routes, method, path, body);

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: SETUP_RUN_CONFLICT });
        expect(starts()).toBe(0);
    });

    test("a write in phase setup_required is accepted: 200, and the boot start is called", async () => {
        const { boot, starts } = bootIn("setup_required");
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: () => Promise.resolve(ok(true)),
            },
        );

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(starts()).toBe(1);
    });

    test("a write in phase ready that changes the models block restarts the server with a drain", async () => {
        const { boot, starts } = bootIn("ready");
        const restarts = restartLog();
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            restarts.lifecycle,
            { ...UNEXPECTED, write: () => Promise.resolve(ok(true)) },
        );

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: true,
        });
        expect(restarts.modes).toEqual(["drain"]);
        expect(starts()).toBe(0);
    });

    test("a write in phase ready that leaves the models block the same restarts nothing", async () => {
        const { boot, starts } = bootIn("ready");
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: () => Promise.resolve(ok(false)),
            },
        );

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            connection: { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null },
            restarting: false,
        });
        expect(starts()).toBe(0);
    });

    test("a write in phase ready whose restart cannot start gives 500 internal_error with generic text, and the log holds the cause", async () => {
        const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, RESTART_FAILS, {
            ...UNEXPECTED,
            write: () => Promise.resolve(ok(true)),
        });
        const log = captureLog();

        const response = await send(routes, "PUT", "/", keyBody());
        await log.stop();

        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(loggedCause(log.lines, "could not start the successor of the server after a connection change")).toMatchObject({
            message: "the successor did not start",
        });
    });

    test("a sign-in in phase ready that changes the models block ends signed_in with restarting", async () => {
        const restarts = restartLog();
        const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, restarts.lifecycle, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: scriptedSignIn(true).signIn,
        });

        const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));

        expect(frames.at(-1)).toEqual({ type: "signed_in", restarting: true });
        expect(restarts.modes).toEqual(["drain"]);
    });

    test("a sign-in in phase ready whose restart cannot start ends with a failed frame, and the log holds the cause", async () => {
        const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, RESTART_FAILS, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: scriptedSignIn(true).signIn,
        });
        const log = captureLog();

        const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));
        await log.stop();

        expect(frames.at(-1)).toEqual({
            type: "failed",
            error: { error: "internal_error", message: "The sign-in is saved, but the server could not restart to apply it." },
        });
        expect(loggedCause(log.lines, "could not start the successor of the server after a sign-in")).toMatchObject({ message: "the successor did not start" });
    });

    test("a sign-in in phase ready is accepted: the stream starts and ends signed_in", async () => {
        const { boot } = bootIn("ready");
        const scripted = scriptedSignIn(false);
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, { ...UNEXPECTED, engine: () => Promise.resolve(ok(ENGINE)), signIn: scripted.signIn });

        const response = await send(routes, "POST", "/sign-in", { provider: "claude" });

        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("text/event-stream");
        expect((await framesOf(response)).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
    });

    test("a write that the state refuses gives 409 conflict with the reason, and no boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            write: () => Promise.resolve(err({ type: "refused", message: BOOTING })),
        });

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: BOOTING });
        expect(starts()).toBe(0);
    });

    test("the refusal that the write gets follows the phase: a boot that starts during the probes refuses the write", async () => {
        const state: { phase: ServerBootState["phase"] } = { phase: "failed" };
        const boot: ServerBoot = { state: () => STATES[state.phase], runtime: () => null, start: () => Promise.resolve() };
        const probing = gate();
        const seen: (string | null)[] = [];
        let called = false;
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            write: async (_input, call) => {
                called = true;
                seen.push(call.refusal());
                await probing.wait;
                const refused = call.refusal();
                seen.push(refused);
                return refused === null ? ok(true) : err({ type: "refused", message: refused });
            },
        });

        const write = send(routes, "PUT", "/", keyBody());
        await until(() => called);
        state.phase = "starting";
        probing.open();
        const response = await write;

        expect(seen).toEqual([null, BOOTING]);
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: BOOTING });
    });

    test("the refusal that a sign-in gets follows the phase", async () => {
        const state: { phase: ServerBootState["phase"] } = { phase: "failed" };
        const boot: ServerBoot = { state: () => STATES[state.phase], runtime: () => null, start: () => Promise.resolve() };
        const seen: (string | null)[] = [];
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: (_rt, _provider, opts) => {
                seen.push(opts.refusal());
                state.phase = "starting";
                seen.push(opts.refusal());
                return Promise.resolve(err({ message: "stopped", changed: false }));
            },
        });

        await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));

        expect(seen).toEqual([null, BOOTING]);
    });

    test("scenario: a sign-in during a boot is refused — a boot that starts during the engine read gives 409 conflict as JSON, no login starts, and a sign-in after the boot starts", async () => {
        const state: { phase: ServerBootState["phase"] } = { phase: "failed" };
        const boot: ServerBoot = { state: () => STATES[state.phase], runtime: () => null, start: () => Promise.resolve() };
        const reading = gate();
        const reads = { count: 0 };
        const scripted = scriptedSignIn(true);
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: async () => {
                reads.count += 1;
                if (reads.count === 1) await reading.wait;
                return ok(ENGINE);
            },
            signIn: scripted.signIn,
        });

        const first = send(routes, "POST", "/sign-in", { provider: "claude" });
        await until(() => reads.count === 1);
        state.phase = "starting";
        reading.open();
        const refused = await first;

        expect(refused.status).toBe(409);
        expect(refused.headers.get("Content-Type")).toStartWith("application/json");
        expect(await errorBody(refused)).toEqual({ error: "conflict", message: BOOTING });
        expect(scripted.calls).toEqual([]);

        // The refusal frees the lock of the sign-in.
        state.phase = "failed";
        expect((await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }))).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
        expect(scripted.calls.map((call) => call.provider)).toEqual(["claude"]);
    });

    test("scenario: a second change waits for no one — a write and a sign-in during a sign-in give 409, and the first sign-in ends", async () => {
        const { boot, starts } = bootIn("failed");
        const login = gate();
        const scripted = scriptedSignIn(true, login.wait);
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, { ...UNEXPECTED, engine: () => Promise.resolve(ok(ENGINE)), signIn: scripted.signIn });

        const first = await send(routes, "POST", "/sign-in", { provider: "claude" });
        const conflict = { error: "conflict", message: "A different change of the model connection runs now. Wait for it to end." } as const;
        expect(await errorBody(send(routes, "PUT", "/", keyBody()))).toEqual(conflict);
        expect(await errorBody(send(routes, "POST", "/sign-in", { provider: "openai" }))).toEqual(conflict);
        login.open();

        expect((await framesOf(first)).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
        expect(scripted.calls.map((call) => call.provider)).toEqual(["claude"]);
        expect(starts()).toBe(1);
    });

    test("the write gets the signal of the request: a client that goes away aborts it, and the lock ends", async () => {
        const { boot, starts } = bootIn("failed");
        const signals: AbortSignal[] = [];
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: async (_input, call) => {
                    const signal = call.signal;
                    signals.push(signal);
                    if (signals.length > 1) return ok(true);
                    const { promise, resolve } = Promise.withResolvers<undefined>();
                    signal.addEventListener("abort", () => resolve(undefined), { once: true });
                    await promise;
                    return err({ type: "rejected", message: "Could not reach the endpoint https://api.anthropic.com/v1/models: The operation was aborted." });
                },
            },
        );
        const client = new AbortController();

        const first = routes.request("/", {
            method: "PUT",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(keyBody()),
            signal: client.signal,
        });
        await until(() => signals.length === 1);
        expect(present(signals[0]).aborted).toBe(false);
        client.abort();
        expect((await first).status).toBe(400);
        expect(present(signals[0]).aborted).toBe(true);

        expect((await send(routes, "PUT", "/", keyBody())).status).toBe(200);
        expect(starts()).toBe(1);
    });

    test("a sign-in during a write gives 409, and a sign-in after the write starts", async () => {
        const { boot } = bootIn("failed");
        const writing = gate();
        let called = false;
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: async () => {
                    called = true;
                    await writing.wait;
                    return ok(true);
                },
                engine: () => Promise.resolve(err("No container engine is selected. Select an engine first.")),
            },
        );

        const write = send(routes, "PUT", "/", keyBody());
        await until(() => called);
        expect((await send(routes, "POST", "/sign-in", { provider: "claude" })).status).toBe(409);
        writing.open();
        expect((await write).status).toBe(200);

        expect((await send(routes, "POST", "/sign-in", { provider: "claude" })).status).toBe(503);
    });
});

describe("a change while the server stops, and a change that did not reach the runtime", () => {
    const STOPPING = "The model connection cannot change while the server stops. Try again after its next start.";
    const CONNECTION = { mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null } as const;

    test.each([
        ["PUT", "/", keyBody()],
        ["POST", "/sign-in", { provider: "claude" }],
    ] as const)(
        "scenario: a change during a boot is refused, and a sign-in during a boot is refused — while the server stops, %s %s gives 409 conflict and calls no change",
        async (method, path, body) => {
            const { boot, starts } = bootIn("ready");
            const server = serverLifecycle();
            server.lifecycle.requestShutdown("drain");
            const routes = setupConnectionRoutes(boot, NO_SETUP, server.lifecycle, UNEXPECTED);

            const response = await send(routes, method, path, body);

            expect(response.status).toBe(409);
            expect(response.headers.get("Content-Type")).toStartWith("application/json");
            expect(await errorBody(response)).toEqual({ error: "conflict", message: STOPPING });
            expect(starts()).toBe(0);
            expect(server.successors).toEqual([]);
        },
    );

    test("a stop that starts during a write in ready leaves the change to the next start: 200 with restarting false, and no successor", async () => {
        const { boot, starts } = bootIn("ready");
        const server = serverLifecycle();
        const routes = setupConnectionRoutes(boot, { connection: () => Promise.resolve(CONNECTION), setupRun: () => null }, server.lifecycle, {
            ...UNEXPECTED,
            write: () => {
                server.lifecycle.requestShutdown("drain");
                return Promise.resolve(ok(true));
            },
        });

        const response = await send(routes, "PUT", "/", keyBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ connection: CONNECTION, restarting: false });
        expect(server.successors).toEqual([]);
        expect(server.lifecycle.stopping()).toBe("drain");
        expect(starts()).toBe(0);
    });

    test.each([
        ["a restart boots a successor on the change: restarting true", false, true],
        ["a restart that a stop then cancelled boots no successor: restarting false", true, false],
    ] as const)(
        "a stop that a different request started during a write in ready — %s, and the route requests no restart of its own",
        async (_name, cancelled, restarting) => {
            const server = serverLifecycle();
            const routeRestarts: ShutdownMode[] = [];
            const lifecycle: RouteLifecycle = {
                ...server.lifecycle,
                requestRestart: (mode) => {
                    routeRestarts.push(mode);
                    return server.lifecycle.requestRestart(mode);
                },
            };
            const routes = setupConnectionRoutes(bootIn("ready").boot, { connection: () => Promise.resolve(CONNECTION), setupRun: () => null }, lifecycle, {
                ...UNEXPECTED,
                write: () => {
                    // The restart of a settings change, which reads the config after this write.
                    server.lifecycle.requestRestart("drain")._unsafeUnwrap();
                    if (cancelled) server.lifecycle.requestShutdown("drain");
                    return Promise.resolve(ok(true));
                },
            });

            const response = await send(routes, "PUT", "/", keyBody());

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toEqual({ connection: CONNECTION, restarting });
            expect(routeRestarts).toEqual([]);
            expect(server.successors).toEqual(["started"]);
            expect(server.lifecycle.restarting()).toBe(restarting);
        },
    );

    test.each(["write", "sign-in"] as const)(
        "the refusal that a %s gets follows the stop: a stop that starts during the change refuses its write",
        async (kind) => {
            const server = serverLifecycle();
            const seen: (string | null)[] = [];
            /** The refusal before and after the stop starts. */
            const observe = (refusal: () => string | null): string | null => {
                seen.push(refusal());
                server.lifecycle.requestShutdown("drain");
                const refused = refusal();
                seen.push(refused);
                return refused;
            };
            const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, server.lifecycle, {
                ...UNEXPECTED,
                engine: () => Promise.resolve(ok(ENGINE)),
                write: (_input, call) => Promise.resolve(err({ type: "refused", message: observe(call.refusal) ?? "not refused" })),
                signIn: (_rt, _provider, opts) => Promise.resolve(err({ message: observe(opts.refusal) ?? "not refused", changed: false })),
            });

            if (kind === "write") {
                const response = await send(routes, "PUT", "/", keyBody());
                expect(await errorBody(response)).toEqual({ error: "conflict", message: STOPPING });
            } else {
                const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));
                expect(frames).toEqual([{ type: "failed", error: { error: "unavailable", message: STOPPING } }]);
            }
            expect(seen).toEqual([null, STOPPING]);
        },
    );

    test("scenario: a sign-in during a boot is refused — a stop that starts during the engine read: the stop hook settles, the sign-in answers 409 conflict as JSON, and no login starts", async () => {
        const hooks: (() => Promise<void>)[] = [];
        const reading = gate();
        const reads = { count: 0 };
        const scripted = scriptedSignIn(true);
        const server = serverLifecycle();
        const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, server.lifecycle, {
            ...UNEXPECTED,
            onShutdown: (hook) => void hooks.push(hook),
            engine: async () => {
                reads.count += 1;
                await reading.wait;
                return ok(ENGINE);
            },
            signIn: scripted.signIn,
        });

        const signIn = send(routes, "POST", "/sign-in", { provider: "claude" });
        await until(() => reads.count === 1);
        // The lifecycle names the stop first, and the exit of the stop runs the shutdown hooks.
        server.lifecycle.requestShutdown("drain");
        expect(await settledAtOnce(present(hooks[0])())).toBe("settled");
        reading.open();
        const response = await signIn;

        expect(response.status).toBe(409);
        expect(response.headers.get("Content-Type")).toStartWith("application/json");
        expect(await errorBody(response)).toEqual({ error: "conflict", message: STOPPING });
        expect(scripted.calls).toEqual([]);
        expect(server.successors).toEqual([]);
    });

    test("a stop hook that runs during the engine read, with no stop of the lifecycle, settles at once, and the login after it gets an aborted signal", async () => {
        const hooks: (() => Promise<void>)[] = [];
        const reading = gate();
        const reads = { count: 0 };
        const signals: AbortSignal[] = [];
        const { boot, starts } = bootIn("failed");
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            onShutdown: (hook) => void hooks.push(hook),
            engine: async () => {
                reads.count += 1;
                await reading.wait;
                return ok(ENGINE);
            },
            // As the login core: a signal that aborted before the start runs no container.
            signIn: (_rt, _provider, opts) => {
                const signal = present(opts.signal);
                signals.push(signal);
                return Promise.resolve(signal.aborted ? err({ message: "The Claude login stopped before it started.", changed: false }) : ok(true));
            },
        });

        const signIn = send(routes, "POST", "/sign-in", { provider: "claude" });
        await until(() => reads.count === 1);
        expect(await settledAtOnce(present(hooks[0])())).toBe("settled");
        reading.open();
        const frames = await framesOf(await signIn);

        expect(signals.map((signal) => signal.aborted)).toEqual([true]);
        expect(frames).toEqual([{ type: "failed", error: { error: "unavailable", message: "The Claude login stopped before it started." } }]);
        expect(starts()).toBe(0);
    });

    test("scenario: a change that did not reach the runtime restarts at the next change — a restart that did not start, then a write with no change", async () => {
        const server = serverLifecycle();
        // The first write changes the models block, and the second write leaves it the same.
        const changes = [true];
        const routes = setupConnectionRoutes(bootIn("ready").boot, { connection: () => Promise.resolve(CONNECTION), setupRun: () => null }, server.lifecycle, {
            ...UNEXPECTED,
            write: () => Promise.resolve(ok(changes.shift() ?? false)),
        });

        server.failSuccessor(true);
        const failed = await send(routes, "PUT", "/", keyBody());
        expect(failed.status).toBe(500);
        expect(await errorBody(failed)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(server.successors).toEqual(["failed"]);
        expect(server.lifecycle.stopping()).toBeNull();

        server.failSuccessor(false);
        const same = await send(routes, "PUT", "/", keyBody());
        expect(same.status).toBe(200);
        expect(await jsonBody(same)).toEqual({ connection: CONNECTION, restarting: true });
        expect(server.successors).toEqual(["failed", "started"]);
        expect(server.lifecycle.stopping()).toBe("drain");
    });

    /** Routes over `boot` whose sign-in fails, after a record that changed the models block when `changed` holds, and whose write changes nothing. */
    function failedSignInAfterRecord(boot: ServerBoot, server: ReturnType<typeof serverLifecycle>, changed: boolean): Hono<ServerEnv> {
        return setupConnectionRoutes(boot, { connection: () => Promise.resolve(CONNECTION), setupRun: () => null }, server.lifecycle, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: () =>
                Promise.resolve(
                    err({
                        message: "The Claude login succeeded, but the proxy did not restart to load it. Sign in again to restart the proxy.",
                        changed,
                    }),
                ),
            write: () => Promise.resolve(ok(false)),
        });
    }

    test("scenario: a change that did not reach the runtime restarts at the next change — a sign-in in ready that failed after its record, then a write with no change", async () => {
        const server = serverLifecycle();
        const routes = failedSignInAfterRecord(bootIn("ready").boot, server, true);

        const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));
        expect(frames.map((frame) => frame.type)).toEqual(["failed"]);
        expect(server.successors).toEqual([]);

        const same = await send(routes, "PUT", "/", keyBody());
        expect(await jsonBody(same)).toEqual({ connection: CONNECTION, restarting: true });
        expect(server.successors).toEqual(["started"]);
    });

    test("a sign-in in ready that failed before its record leaves nothing to apply: a write with no change restarts nothing", async () => {
        const server = serverLifecycle();
        const routes = failedSignInAfterRecord(bootIn("ready").boot, server, false);

        await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));
        const same = await send(routes, "PUT", "/", keyBody());

        expect(await jsonBody(same)).toEqual({ connection: CONNECTION, restarting: false });
        expect(server.successors).toEqual([]);
    });

    test("a sign-in that failed after its record before ready leaves the record to the boot: a write in ready with no change restarts nothing", async () => {
        const state: { phase: ServerBootState["phase"] } = { phase: "failed" };
        const boot: ServerBoot = { state: () => STATES[state.phase], runtime: () => null, start: () => Promise.resolve() };
        const server = serverLifecycle();
        const routes = failedSignInAfterRecord(boot, server, true);

        await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));
        state.phase = "ready";
        const same = await send(routes, "PUT", "/", keyBody());

        expect(await jsonBody(same)).toEqual({ connection: CONNECTION, restarting: false });
        expect(server.successors).toEqual([]);
    });
});

describe("POST /sign-in", () => {
    test("an engine read that throws gives 500 internal_error with generic text, and a new sign-in starts after it", async () => {
        const { boot } = bootIn("failed");
        let reads = 0;
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => {
                reads += 1;
                return reads === 1 ? Promise.reject(new Error("the engine probe crashed at /private/engine.sock")) : Promise.resolve(ok(ENGINE));
            },
            signIn: scriptedSignIn(true).signIn,
        });

        const failed = await send(routes, "POST", "/sign-in", { provider: "claude" });
        expect(failed.status).toBe(500);
        expect(await errorBody(failed)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });

        const second = await send(routes, "POST", "/sign-in", { provider: "claude" });
        expect(second.status).toBe(200);
        expect((await framesOf(second)).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
    });

    test("scenario: no container engine refuses before the stream — 503 unavailable as JSON with the reason, and the lock ends", async () => {
        const { boot, starts } = bootIn("failed");
        const reason = "No container engine is selected. Select an engine first.";
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, { ...UNEXPECTED, engine: () => Promise.resolve(err(reason)) });

        for (let i = 0; i < 2; i++) {
            const response = await send(routes, "POST", "/sign-in", { provider: "claude" });
            expect(response.status).toBe(503);
            expect(response.headers.get("Content-Type")).toStartWith("application/json");
            expect(await errorBody(response)).toEqual({ error: "unavailable", message: reason });
        }
        expect(starts()).toBe(0);
    });

    test("scenario: a sign-in gives the URL, then the outcome — authorize comes before the login ends, then signed_in and a boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const login = gate();
        const scripted = scriptedSignIn(true, login.wait);
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, { ...UNEXPECTED, engine: () => Promise.resolve(ok(ENGINE)), signIn: scripted.signIn });

        const response = await send(routes, "POST", "/sign-in", { provider: "claude" });
        expect(response.status).toBe(200);
        expect(response.headers.get("Content-Type")).toBe("text/event-stream");
        const frames = readSseFrames<ConnectionSignInFrame>(present(response.body), "http://test");
        const next = async (): Promise<ConnectionSignInFrame | null> => {
            const item = await frames.next();
            return item.done === true ? null : item.value._unsafeUnwrap();
        };

        expect(await next()).toEqual({ type: "authorize", url: AUTH_URL, callbackUrl: "http://localhost:54545/" });
        expect(starts()).toBe(0);
        login.open();
        expect(await next()).toEqual({ type: "signed_in", restarting: false });
        expect(await next()).toBeNull();
        expect(starts()).toBe(1);
        expect(scripted.calls.map((call) => call.provider)).toEqual(["claude"]);
    });

    test("scenario: a failed login reports its reason — the stream gives failed with the message, and no boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const message = "Claude login failed (exit code 1).\nerror: token exchange failed: invalid_grant";
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: scriptedSignIn({ message, changed: false }).signIn,
        });

        const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));

        expect(frames).toEqual([
            { type: "authorize", url: AUTH_URL, callbackUrl: "http://localhost:54545/" },
            { type: "failed", error: { error: "unavailable", message } },
        ]);
        expect(starts()).toBe(0);
    });

    test("a login whose engine binary cannot start gives a failed frame with the reason, and no boot attempt", async () => {
        const { boot, starts } = bootIn("failed");
        const message = "The Claude login could not start /usr/local/bin/docker: ENOENT: no such file or directory";
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: () => Promise.resolve(err({ message, changed: false })),
        });

        const frames = await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }));

        expect(frames).toEqual([{ type: "failed", error: { error: "unavailable", message } }]);
        expect(starts()).toBe(0);
    });

    test("scenario: a client that goes away stops the login — the signal of the login aborts, and a new sign-in can start", async () => {
        const { boot } = bootIn("failed");
        const signals: AbortSignal[] = [];
        const logins: Promise<unknown>[] = [];
        /** The first login ends only when its signal aborts. */
        async function login(signal: AbortSignal): ReturnType<SetupConnectionRouteOpts["signIn"]> {
            if (signals.length > 1) return ok(false);
            const { promise, resolve } = Promise.withResolvers<undefined>();
            signal.addEventListener("abort", () => resolve(undefined), { once: true });
            await promise;
            return err({ message: "The Claude login stopped.", changed: false });
        }
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: (_rt, _provider, opts) => {
                const signal = present(opts.signal);
                signals.push(signal);
                const running = login(signal);
                logins.push(running);
                return running;
            },
        });

        const first = await send(routes, "POST", "/sign-in", { provider: "claude" });
        await present(first.body).cancel();
        // The route set its `finally` on the login before this await, thus the lock ends before the next line.
        await present(logins[0]);
        expect(present(signals[0]).aborted).toBe(true);

        const second = await send(routes, "POST", "/sign-in", { provider: "claude" });
        expect(second.status).toBe(200);
        expect((await framesOf(second)).map((frame) => frame.type)).toEqual(["signed_in"]);
    });

    test("the stop of the server stops the sign-in that runs, and its hook settles only after the end of the login", async () => {
        const hooks: (() => Promise<void>)[] = [];
        const signals: AbortSignal[] = [];
        const ended = gate();
        const events: string[] = [];
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            onShutdown: (hook) => void hooks.push(hook),
            engine: () => Promise.resolve(ok(ENGINE)),
            // The login ends only after its signal aborts and the test opens `ended`, as a container that the engine removes.
            signIn: async (_rt, _provider, opts) => {
                const signal = present(opts.signal);
                signals.push(signal);
                const { promise, resolve } = Promise.withResolvers<undefined>();
                signal.addEventListener("abort", () => resolve(undefined), { once: true });
                await promise;
                await ended.wait;
                events.push("the login ended");
                return err({ message: "The Claude login stopped.", changed: false });
            },
        });
        expect(hooks).toHaveLength(1);
        const stream = await send(routes, "POST", "/sign-in", { provider: "claude" });
        await until(() => signals.length === 1);
        expect(present(signals[0]).aborted).toBe(false);

        const stopping = present(hooks[0])().then(() => void events.push("the hook settled"));
        expect(present(signals[0]).aborted).toBe(true);
        // A macrotask runs each pending microtask, thus a hook that does not wait for the login settles here.
        await Promise.sleep(0);
        expect(events).toEqual([]);
        ended.open();
        await stopping;

        expect(events).toEqual(["the login ended", "the hook settled"]);
        expect(await framesOf(stream)).toEqual([{ type: "failed", error: { error: "unavailable", message: "The Claude login stopped." } }]);
    });

    test("a login that throws ends the stream with no frame and frees the lock, and the stop hook that aborted it settles with no error", async () => {
        const hooks: (() => Promise<void>)[] = [];
        const signals: AbortSignal[] = [];
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            onShutdown: (hook) => void hooks.push(hook),
            engine: () => Promise.resolve(ok(ENGINE)),
            // The first login throws after its signal aborts, as a step of the sign-in that fails outside its Result.
            signIn: async (_rt, _provider, opts) => {
                const signal = present(opts.signal);
                signals.push(signal);
                if (signals.length > 1) return ok(false);
                const { promise, resolve } = Promise.withResolvers<undefined>();
                signal.addEventListener("abort", () => resolve(undefined), { once: true });
                await promise;
                throw new Error("the cloak write crashed");
            },
        });
        const stream = await send(routes, "POST", "/sign-in", { provider: "claude" });
        await until(() => signals.length === 1);

        await expect(present(hooks[0])()).resolves.toBeUndefined();

        expect(present(signals[0]).aborted).toBe(true);
        expect(await framesOf(stream)).toEqual([]);
        const second = await send(routes, "POST", "/sign-in", { provider: "claude" });
        expect((await framesOf(second)).map((frame) => frame.type)).toEqual(["signed_in"]);
    });

    test("the stop hook settles at once and aborts nothing when no sign-in runs: before the first sign-in, and after a sign-in that ended", async () => {
        const hooks: (() => Promise<void>)[] = [];
        const scripted = scriptedSignIn(false);
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            onShutdown: (hook) => void hooks.push(hook),
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: scripted.signIn,
        });

        await present(hooks[0])();
        expect((await framesOf(await send(routes, "POST", "/sign-in", { provider: "claude" }))).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
        await present(hooks[0])();

        expect(present(present(scripted.calls[0]).signal).aborted).toBe(false);
    });
});

describe("POST /sign-in/callback", () => {
    test("scenario: a callback with no login is refused — 409 conflict, and no request", async () => {
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, UNEXPECTED);

        const response = await send(routes, "POST", "/sign-in/callback", { url: "http://localhost:54545/callback?code=abc" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: "No sign-in waits for a callback." });
    });

    /** Routes with a sign-in of `provider` that waits until the test opens its gate, and the URLs that `deliver` got. */
    async function waitingSignIn(
        provider: OAuthAccountKind,
        delivered: (url: URL) => ReturnType<SetupConnectionRouteOpts["deliver"]> = () => Promise.resolve(ok(undefined)),
    ): Promise<{ routes: Hono<ServerEnv>; urls: URL[]; login: ReturnType<typeof gate>; stream: Response }> {
        const urls: URL[] = [];
        const login = gate();
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: scriptedSignIn(true, login.wait).signIn,
            deliver: (url) => {
                urls.push(url);
                return delivered(url);
            },
        });
        const stream = await send(routes, "POST", "/sign-in", { provider });
        return { routes, urls, login, stream };
    }

    test.each([
        ["a different port", "claude", "http://localhost:1455/callback?code=abc", "Not sent: the URL names port 1455, but the sign-in waits on port 54545."],
        [
            "the port of a different provider",
            "openai",
            "http://localhost:54545/callback?code=abc",
            "Not sent: the URL names port 54545, but the sign-in waits on port 1455.",
        ],
        [
            "a host that is not loopback",
            "claude",
            "http://evil.example:54545/callback?code=abc",
            "Not sent: the URL does not point at the sign-in callback. Paste the URL that starts with http://localhost:54545/.",
        ],
        ["text that is not a URL", "claude", "code=abc", "Not sent: the text is not a URL. Paste the full URL from the address bar of the browser."],
    ] as const)(
        "scenario: a callback to a different port is refused — %s gives 400 validation_error, and no request",
        async (_name, provider, url, message) => {
            const signIn = await waitingSignIn(provider);

            const response = await send(signIn.routes, "POST", "/sign-in/callback", { url });

            expect(response.status).toBe(400);
            expect(await errorBody(response)).toEqual({ error: "validation_error", message });
            expect(signIn.urls).toEqual([]);
            signIn.login.open();
            await framesOf(signIn.stream);
        },
    );

    test("scenario: a pasted callback completes the login — the URL goes to 127.0.0.1 on the callback port, and the stream gives signed_in", async () => {
        const signIn = await waitingSignIn("claude", () => {
            signIn.login.open();
            return Promise.resolve(ok(undefined));
        });

        const response = await send(signIn.routes, "POST", "/sign-in/callback", { url: " http://localhost:54545/callback?code=abc&state=s1 " });

        expect(response.status).toBe(204);
        expect(signIn.urls.map((url) => url.href)).toEqual(["http://127.0.0.1:54545/callback?code=abc&state=s1"]);
        expect((await framesOf(signIn.stream)).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
    });

    /**
     * Routes with a `claude` sign-in in three steps, each held by its gate: the send of the authorization URL, the login
     * that waits for its callback, and the steps after the login (the record, the proxy check, and the restart).
     * `loginEnded` settles when the login ended and the later steps wait. `urls` holds what `deliver` got.
     */
    async function steppedSignIn(): Promise<{
        routes: Hono<ServerEnv>;
        urls: URL[];
        authorize: ReturnType<typeof gate>;
        login: ReturnType<typeof gate>;
        laterSteps: ReturnType<typeof gate>;
        loginEnded: Promise<undefined>;
        stream: Response;
    }> {
        const urls: URL[] = [];
        const authorize = gate();
        const login = gate();
        const laterSteps = gate();
        const loginEnded = Promise.withResolvers<undefined>();
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            engine: () => Promise.resolve(ok(ENGINE)),
            signIn: async (_rt, _provider, opts) => {
                await authorize.wait;
                await opts.onAuthorize(AUTH_URL, new URL("http://localhost:54545/"));
                await login.wait;
                opts.onLoginEnded();
                loginEnded.resolve(undefined);
                await laterSteps.wait;
                return ok(true);
            },
            deliver: (url) => {
                urls.push(url);
                return Promise.resolve(ok(undefined));
            },
        });
        const stream = await send(routes, "POST", "/sign-in", { provider: "claude" });
        return { routes, urls, authorize, login, laterSteps, loginEnded: loginEnded.promise, stream };
    }

    test("scenario: a callback with no login is refused — a callback before the login sends the authorization URL gives 409 conflict, and no request", async () => {
        const signIn = await steppedSignIn();

        const response = await send(signIn.routes, "POST", "/sign-in/callback", { url: "http://localhost:54545/callback?code=abc&state=s1" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: "No sign-in waits for a callback." });
        expect(signIn.urls).toEqual([]);
        signIn.authorize.open();
        signIn.login.open();
        signIn.laterSteps.open();
        await framesOf(signIn.stream);
    });

    test("scenario: a callback with no login is refused — a callback after the login ended, while the later steps of the sign-in run, gives 409 conflict, and no request", async () => {
        const signIn = await steppedSignIn();
        signIn.authorize.open();
        signIn.login.open();
        await signIn.loginEnded;

        const response = await send(signIn.routes, "POST", "/sign-in/callback", { url: "http://localhost:54545/callback?code=abc&state=s1" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: "No sign-in waits for a callback." });
        expect(signIn.urls).toEqual([]);
        signIn.laterSteps.open();
        expect((await framesOf(signIn.stream)).map((frame) => frame.type)).toEqual(["authorize", "signed_in"]);
    });

    test("scenario: a callback that the login does not take is refused — a good URL whose delivery fails gives 409 conflict with the reason", async () => {
        const reason = "nothing answered on port 54545 (connect ECONNREFUSED). The sign-in can be over already.";
        const signIn = await waitingSignIn("claude", () => Promise.resolve(err(reason)));

        const response = await send(signIn.routes, "POST", "/sign-in/callback", { url: "http://127.0.0.1:54545/callback?code=abc" });

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: `Not sent: ${reason}` });
        signIn.login.open();
        await framesOf(signIn.stream);
    });
});

// The listing runs for real over a local endpoint that records each request, thus the headers, the pages, and the
// answer are the ones that a GUI gets.
describe("POST /models — the models of a direct connection before its write", () => {
    type Seen = { path: string; headers: Record<string, string> };
    let seen: Seen[] = [];
    let answer: (url: URL) => Response = () => Response.json({ data: [] });
    let endpoint: ReturnType<typeof Bun.serve> | null = null;

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
        seen = [];
        endpoint = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                const url = new URL(request.url);
                seen.push({ path: `${url.pathname}${url.search}`, headers: Object.fromEntries(request.headers) });
                return answer(url);
            },
        });
    });
    afterEach(async () => {
        await present(endpoint).stop(true);
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    function root(): string {
        return `http://127.0.0.1:${String(present(endpoint).port)}/v1`;
    }

    function listRoutes(phase: ServerBootState["phase"] = "failed"): Hono<ServerEnv> {
        return setupConnectionRoutes(bootIn(phase).boot, NO_SETUP, NO_RESTART, { ...UNEXPECTED, listModels: listDirectConnectionModels });
    }

    function anthropicBody(over: Partial<ConnectionModelsBody> = {}): ConnectionModelsBody {
        return { provider: "anthropic", baseURL: root(), credential: { kind: "key", key: KEY }, ...over };
    }

    test("scenario: an Anthropic endpoint lists its models — page by page, with x-api-key and anthropic-version, newest first", async () => {
        answer = (url) =>
            url.searchParams.get("after_id") === null
                ? Response.json({ data: [{ id: "claude-sonnet-5", created_at: "2026-03-01T00:00:00Z" }], has_more: true, last_id: "claude-sonnet-5" })
                : Response.json({ data: [{ id: "claude-opus-5", created_at: "2026-06-01T00:00:00Z" }], has_more: false, last_id: "claude-opus-5" });

        const response = await send(listRoutes(), "POST", "/models", anthropicBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            models: [
                { id: "claude-opus-5", efforts: ["low", "medium", "high", "xhigh"], releasedAt: "2026-06-01T00:00:00.000Z" },
                { id: "claude-sonnet-5", efforts: ["low", "medium", "high", "xhigh"], releasedAt: "2026-03-01T00:00:00.000Z" },
            ],
        });
        expect(seen.map((request) => request.path)).toEqual(["/v1/models?limit=1000", "/v1/models?limit=1000&after_id=claude-sonnet-5"]);
        expect(seen.map((request) => [request.headers["x-api-key"], request.headers["anthropic-version"]])).toEqual([
            [KEY, "2023-06-01"],
            [KEY, "2023-06-01"],
        ]);
    });

    test("scenario: an OpenAI-compatible endpoint lists its models — the helper command runs one time, and its token goes as a bearer", async () => {
        answer = () => Response.json({ data: [{ id: "gpt-6", created: 1_780_000_000 }, { id: "local-coder" }] });
        const runs = join(mkdtempSync(join(tmpdir(), "helper-")), "runs");
        onTestFinished(() => rmSync(dirname(runs), { recursive: true, force: true }));

        const response = await send(listRoutes(), "POST", "/models", {
            provider: "openai",
            baseURL: root(),
            credential: { kind: "command", command: `echo run >> '${runs}'; printf 'tok-%s' helper`, scheme: "bearer" },
        });

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            models: [
                { id: "gpt-6", efforts: [], releasedAt: "2026-05-28T20:26:40.000Z" },
                { id: "local-coder", efforts: [], releasedAt: null },
            ],
        });
        expect(seen.map((request) => [request.path, request.headers.authorization])).toEqual([["/v1/models", "Bearer tok-helper"]]);
        expect(readFileSync(runs, "utf8")).toBe("run\n");
    });

    test("an explicit bearer scheme on an Anthropic endpoint sends the key as a bearer", async () => {
        answer = () => Response.json({ data: [{ id: "claude-sonnet-5" }] });

        await send(listRoutes(), "POST", "/models", anthropicBody({ credential: { kind: "key", key: KEY, scheme: "bearer" } }));

        expect(seen.map((request) => [request.headers.authorization, request.headers["x-api-key"]])).toEqual([[`Bearer ${KEY}`, undefined]]);
    });

    test.each([
        ["refuses the credential", () => new Response(`{"error":"invalid key ${KEY}"}`, { status: 401 }), "the model endpoint did not answer (HTTP 401)", 401],
        ["lists no model", () => Response.json({ data: [] }), "the model endpoint listed no models", 200],
        ["answers a body of a different shape", () => Response.json({ models: ["claude-sonnet-5"] }), "the model endpoint listed no models", 200],
    ] as const)(
        "scenario: an endpoint that %s gives models: null, the reason, and the request, with no text of the key (scenario: The endpoint refuses the key)",
        async (_case, endpointAnswer, reason, status) => {
            answer = endpointAnswer;

            const response = await send(listRoutes(), "POST", "/models", anthropicBody());

            expect(response.status).toBe(200);
            const text = await response.text();
            expect(parsedJson(text, z.json())).toEqual({ models: null, reason, request: { method: "GET", path: "/v1/models", status } });
            expect(text).not.toContain(KEY);
        },
    );

    test("scenario: an endpoint that does not answer gives models: null and the reason, with no text of the key", async () => {
        const baseURL = root();
        await present(endpoint).stop(true);

        const response = await send(listRoutes(), "POST", "/models", anthropicBody({ baseURL }));

        expect(response.status).toBe(200);
        const text = await response.text();
        const failed = parsedJson(text, z.object({ models: z.null(), reason: z.string(), request: z.json() }));
        expect(failed.reason).toStartWith("the model endpoint did not answer (");
        // scenario: The endpoint does not answer
        expect(failed.request).toEqual({ method: "GET", path: "/v1/models", status: null });
        expect(text).not.toContain(KEY);
    });

    test("scenario: a failed helper command is refused — 400 validation_error with the reason of the write, and no text that the command printed", async () => {
        const response = await send(listRoutes(), "POST", "/models", {
            provider: "openai",
            baseURL: root(),
            // The text of the command does not hold the text that it prints.
            credential: { kind: "command", command: "printf 'out-%s' secret; exit 3", scheme: "bearer" },
        });

        expect(response.status).toBe(400);
        const text = await response.text();
        const refused = parsedJson(text, z.object({ error: z.string(), message: z.string() }));
        expect(refused.error).toBe("validation_error");
        expect(refused.message).toStartWith("The credential command did not produce a token:");
        expect(text).not.toContain("out-secret");
        expect(seen).toEqual([]);
    });

    test.each([
        ["baseURL", { baseURL: "https://llm-gateway.example.com/v1?tenant=a" }],
        ["baseURL", { baseURL: "https://user:s3cret-pass@llm-gateway.example.com/v1" }],
        ["credential", { credential: { kind: "key", key: "sk ant" } }],
        ["provider", { provider: "Anthropic" }],
    ] as const)("scenario: a bad field is refused by name — %s of %j gives 400 validation_error, and no request", async (field, over) => {
        const response = await send(listRoutes(), "POST", "/models", { ...anthropicBody(), ...over });

        expect(response.status).toBe(400);
        const text = await response.text();
        const refused = parsedJson(text, z.object({ error: z.string(), details: z.object({ fieldErrors: z.record(z.string(), z.array(z.string())) }) }));
        expect(refused.error).toBe("validation_error");
        expect(Object.keys(refused.details.fieldErrors)).toEqual([field]);
        expect(text).not.toContain("s3cret-pass");
        expect(seen).toEqual([]);
    });

    test("one listing runs at a time — a second listing while one runs gives 409 conflict, and a listing after its end runs", async () => {
        const release = gate();
        const reached = gate();
        answer = () => {
            reached.open();
            return new Response(
                new ReadableStream({
                    async start(controller) {
                        await release.wait;
                        controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] })));
                        controller.close();
                    },
                }),
            );
        };
        const routes = listRoutes();

        const first = send(routes, "POST", "/models", anthropicBody());
        await reached.wait;
        const second = await send(routes, "POST", "/models", anthropicBody());
        release.open();

        expect(await errorBody(second)).toEqual({ error: "conflict", message: "A different listing of the models runs now. Wait for it to end." });
        expect((await first).status).toBe(200);
        expect((await send(routes, "POST", "/models", anthropicBody())).status).toBe(200);
        expect(seen).toHaveLength(2);
    });

    test("a stop of the server ends the requests of a listing that runs", async () => {
        const reached = gate();
        answer = () => {
            reached.open();
            // The answer never ends: only the stop ends the listing.
            return new Response(new ReadableStream({ start: () => undefined }));
        };
        const hooks: (() => Promise<void>)[] = [];
        const routes = setupConnectionRoutes(bootIn("ready").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            listModels: listDirectConnectionModels,
            onShutdown: (hook) => hooks.push(hook),
        });

        const listed = send(routes, "POST", "/models", anthropicBody());
        await reached.wait;
        await Promise.all(hooks.map((hook) => hook()));

        expect(await jsonBody(await listed)).toEqual({
            models: null,
            reason: "the model endpoint did not answer (The operation was aborted.)",
            request: { method: "GET", path: "/v1/models", status: null },
        });
    });

    test("a redirect of the endpoint is not followed, and gives its status as the reason", async () => {
        answer = (url) =>
            url.pathname === "/v1/models"
                ? new Response(null, { status: 302, headers: { Location: "/elsewhere/models" } })
                : Response.json({ data: [{ id: "leaked" }] });

        const response = await send(listRoutes(), "POST", "/models", anthropicBody());

        expect(await jsonBody(response)).toEqual({
            models: null,
            reason: "the model endpoint did not answer (HTTP 302)",
            request: { method: "GET", path: "/v1/models", status: 302 },
        });
        expect(seen.map((request) => request.path)).toEqual(["/v1/models?limit=1000"]);
    });

    test("a listing while the server stops gives 409 conflict, and runs no command and no request", async () => {
        const runs = join(mkdtempSync(join(tmpdir(), "helper-")), "runs");
        onTestFinished(() => rmSync(dirname(runs), { recursive: true, force: true }));
        const routes = setupConnectionRoutes(
            bootIn("ready").boot,
            NO_SETUP,
            { ...NO_RESTART, stopping: () => "drain" },
            { ...UNEXPECTED, listModels: listDirectConnectionModels },
        );

        const response = await send(routes, "POST", "/models", {
            provider: "openai",
            baseURL: root(),
            credential: { kind: "command", command: `echo run >> '${runs}'; printf tok`, scheme: "bearer" },
        });

        expect(await errorBody(response)).toEqual({ error: "conflict", message: "The server stops. List the models after its next start." });
        expect(existsSync(runs)).toBe(false);
        expect(seen).toEqual([]);
    });

    test.each([
        [
            "at the bound is read",
            LISTING_BODY_MAX_BYTES,
            { models: [{ id: "claude-sonnet-5", efforts: ["low", "medium", "high", "xhigh"], releasedAt: null }] },
        ],
        [
            "one byte past the bound is refused",
            LISTING_BODY_MAX_BYTES + 1,
            {
                models: null,
                reason: "the answer of the model endpoint was longer than 8.0 MiB",
                request: { method: "GET", path: "/v1/models", status: 200 },
            },
        ],
    ] as const)("a page of the answer %s", async (_case, size, expected) => {
        const head = '{"data":[{"id":"claude-sonnet-5"}],"pad":"';
        const tail = '"}';
        answer = () => new Response(head + "x".repeat(size - head.length - tail.length) + tail);

        const response = await send(listRoutes(), "POST", "/models", anthropicBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(expected);
    });

    test("a listing while the server boots is not refused, because the boot reads nothing that it does", async () => {
        answer = () => Response.json({ data: [{ id: "claude-sonnet-5" }] });

        const response = await send(listRoutes("starting"), "POST", "/models", anthropicBody());

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toMatchObject({ models: [{ id: "claude-sonnet-5" }] });
    });

    test("the base URL goes to the endpoint in its URL form with no trailing slash", async () => {
        answer = () => Response.json({ data: [{ id: "claude-sonnet-5" }] });

        await send(listRoutes(), "POST", "/models", anthropicBody({ baseURL: `${root()}/` }));

        expect(seen.map((request) => request.path)).toEqual(["/v1/models?limit=1000"]);
    });

    test("scenario: the listing writes nothing — config.json does not change, and a write while it runs is not refused", async () => {
        const saved = JSON.stringify({
            telemetry: false,
            models: {
                connection: { mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } },
            },
        });
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, saved);
        const listing = gate();
        const reached = gate();
        answer = () => {
            reached.open();
            return new Response(
                new ReadableStream({
                    async start(controller) {
                        await listing.wait;
                        controller.enqueue(new TextEncoder().encode(JSON.stringify({ data: [{ id: "claude-sonnet-5" }] })));
                        controller.close();
                    },
                }),
                { headers: { "Content-Type": "application/json" } },
            );
        };
        const written: DirectConnectionBody[] = [];
        const routes = setupConnectionRoutes(
            bootIn("failed").boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                listModels: listDirectConnectionModels,
                write: (input) => {
                    written.push(input);
                    return Promise.resolve(ok(true));
                },
            },
        );

        const listed = send(routes, "POST", "/models", anthropicBody({ credential: { kind: "key", key: "sk-ant-other-key-0123456789" } }));
        await reached.wait;
        const write = await send(routes, "PUT", "/", keyBody());
        listing.open();

        expect((await listed).status).toBe(200);
        expect(write.status).toBe(200);
        expect(written).toHaveLength(1);
        expect(readFileSync(env.configPath, "utf8")).toBe(saved);
    });
});

describe("the length limit of a body field", () => {
    const LIMIT = 8192;
    const longKey = `sk-${"k".repeat(LIMIT - 2)}`;

    test("a key of 8193 characters gives 400 validation_error, and the answer holds no key text", async () => {
        const { boot, starts } = bootIn("failed");
        const response = await send(
            setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, UNEXPECTED),
            "PUT",
            "/",
            keyBody({ credential: { kind: "key", key: longKey } }),
        );

        expect(longKey).toHaveLength(LIMIT + 1);
        expect(response.status).toBe(400);
        const text = await response.text();
        expect(parsedJson(text, z.looseObject({ error: z.string() })).error).toBe("validation_error");
        expect(text).not.toContain("kkkkkkkk");
        expect(starts()).toBe(0);
    });

    test("a key of 8192 characters reaches the write", async () => {
        const key = longKey.slice(0, LIMIT);
        const written: DirectConnectionBody[] = [];
        const routes = setupConnectionRoutes(
            bootIn("failed").boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: (input) => {
                    written.push(input);
                    return Promise.resolve(ok(true));
                },
            },
        );

        expect((await send(routes, "PUT", "/", keyBody({ credential: { kind: "key", key } }))).status).toBe(200);
        expect(written.map((input) => input.credential)).toEqual([{ kind: "key", key }]);
    });

    const long = "x".repeat(LIMIT + 1);
    test.each([
        ["provider", "PUT", "/", keyBody({ provider: long })],
        ["baseURL", "PUT", "/", keyBody({ baseURL: `https://gw.corp/${long}` })],
        ["model", "PUT", "/", keyBody({ model: long })],
        ["command", "PUT", "/", keyBody({ credential: { kind: "command", command: long, scheme: "bearer" } })],
        ["callback url", "POST", "/sign-in/callback", { url: `http://localhost:54545/callback?code=${long}` }],
    ] as const)("a %s of more than 8192 characters gives 400 validation_error", async (_field, method, path, body) => {
        const response = await send(setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, UNEXPECTED), method, path, body);

        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error" });
    });
});

describe("a body that is not correct", () => {
    test.each([
        ["PUT", "/", "{not json", "invalid_json"],
        ["PUT", "/", { ...keyBody(), model: "" }, "validation_error"],
        ["PUT", "/", { ...keyBody(), baseURL: "ftp://api.anthropic.com/v1" }, "validation_error"],
        ["PUT", "/", { ...keyBody(), baseURL: "https://user:s3cret-pass@gw.corp/v1" }, "validation_error"],
        ["PUT", "/", { ...keyBody(), baseURL: "https://user@gw.corp/v1" }, "validation_error"],
        ["PUT", "/", { ...keyBody(), protocol: "gemini" }, "validation_error"],
        ["PUT", "/", { ...keyBody(), credential: { kind: "key", key: "" } }, "validation_error"],
        ["PUT", "/", { ...keyBody(), credential: { kind: "key", key: KEY, scheme: "basic" } }, "validation_error"],
        ["PUT", "/", { ...keyBody(), credential: { kind: "command", command: "my-helper" } }, "validation_error"],
        ["PUT", "/", { ...keyBody(), credential: { kind: "command", command: "my-helper", scheme: "bearer", ttlMs: 0 } }, "validation_error"],
        ["PUT", "/", { ...keyBody(), credential: { kind: "token", token: KEY } }, "validation_error"],
        ["POST", "/sign-in", { provider: "gemini" }, "validation_error"],
        ["POST", "/sign-in/callback", { href: "http://localhost:54545/callback?code=abc" }, "validation_error"],
    ] as const)("%s %s with %j gives 400 %s, and the answer holds no key", async (method, path, body, code) => {
        const { boot, starts } = bootIn("failed");
        const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, UNEXPECTED);
        const init: RequestInit = { method, headers: { "Content-Type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) };

        const response = await routes.request(path, init);

        expect(response.status).toBe(400);
        const text = await response.text();
        expect(text).not.toContain(KEY);
        expect(text).not.toContain("s3cret-pass");
        expect(parsedJson(text, z.json())).toMatchObject({ error: code });
        expect(starts()).toBe(0);
    });

    test.each(["Anthropic Inc", "", "-gw"])(
        "a provider %j that is not a vendor slug gives 400 validation_error on the provider field, and calls no write",
        async (provider) => {
            const { boot, starts } = bootIn("failed");
            const written: DirectConnectionBody[] = [];
            const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
                ...UNEXPECTED,
                write: (input) => {
                    written.push(input);
                    return Promise.resolve(ok(true));
                },
            });

            const response = await send(routes, "PUT", "/", keyBody({ provider }));

            expect(written).toEqual([]);
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toMatchObject({
                error: "validation_error",
                details: { fieldErrors: { provider: ["A vendor slug: lowercase letters, digits, `.`, `_`, and `-`"] } },
            });
            expect(starts()).toBe(0);
        },
    );

    // Each probe URL is the base URL with a path after it, thus a `?` or a `#` in the base URL moves that path into the
    // query or the fragment, and the probe reaches the wrong URL. An empty `?` or `#` has an empty `search` or `hash`.
    // The URL parser drops a tab or a line break anywhere, and a space or a C0 control at the ends. It encodes each other
    // character of these rows (a C1 control and a Unicode space also at the end), thus each one parses: only the check of
    // the text refuses it.
    test.each([
        ["a query", "https://gw.corp/v1?api-version=2024-10"],
        ["a fragment", "https://gw.corp/v1#models"],
        ["an empty query", "https://gw.corp/v1?"],
        ["an empty fragment", "https://gw.corp/v1#"],
        ["a trailing space", "https://gw.corp/v1 "],
        ["a leading space", " https://gw.corp/v1"],
        ["a space inside", "https://gw.corp/v 1"],
        ["a tab", "https://gw.corp/v1\t"],
        ["a line break at the end", "https://gw.corp/v1\n"],
        ["a line break inside", "https://gw.co\nrp/v1"],
        ["NUL (U+0000)", "https://gw.corp/v1\u0000"],
        ["DEL (U+007F)", "https://gw.corp/v1\u007f"],
        ["the first C1 control (U+0080)", "https://gw.corp/v1\u0080"],
        ["the C1 control NEL (U+0085) at the end", "https://gw.corp/v1\u0085"],
        ["the C1 control NEL (U+0085) inside", "https://gw.corp/v\u00851"],
        ["the last C1 control (U+009F)", "https://gw.corp/v1\u009f"],
        ["a no-break space (U+00A0) at the end", "https://gw.corp/v1\u00a0"],
        ["a no-break space (U+00A0) inside", "https://gw.corp/v\u00a01"],
        ["a line separator (U+2028) at the end", "https://gw.corp/v1\u2028"],
        ["a line separator (U+2028) inside", "https://gw.corp/v\u20281"],
        ["an ideographic space (U+3000) at the end", "https://gw.corp/v1\u3000"],
        ["an ideographic space (U+3000) inside", "https://gw.corp/v\u30001"],
        ["no scheme, which the URL parser refuses", "gw.corp/v1"],
    ])(
        "scenario: the base URL is saved in its URL form — a base URL with %s gives 400 validation_error on the baseURL field, and calls no write",
        async (_name, baseURL) => {
            const { boot, starts } = bootIn("failed");
            const written: DirectConnectionBody[] = [];
            const routes = setupConnectionRoutes(boot, NO_SETUP, NO_RESTART, {
                ...UNEXPECTED,
                write: (input) => {
                    written.push(input);
                    return Promise.resolve(ok(true));
                },
            });

            const response = await send(routes, "PUT", "/", keyBody({ baseURL }));

            expect(written).toEqual([]);
            expect(response.status).toBe(400);
            expect(await errorBody(response)).toMatchObject({
                error: "validation_error",
                details: { fieldErrors: { baseURL: ["An http or https URL with no white space, no user name, no password, no query, and no fragment"] } },
            });
            expect(starts()).toBe(0);
        },
    );
});

// The real `fetch`: it refuses a header value with a line break, or with a character past U+00FF, in an error that quotes
// the whole value. The endpoint is a local server that counts the requests that reach it.
describe("scenario: a key that a header cannot carry is refused with no text of it", () => {
    let requests = 0;
    /** The origin that the endpoint redirects each request to, or `null` for an endpoint that answers. */
    let redirectTo: string | null = null;
    let endpoint: ReturnType<typeof Bun.serve> | null = null;

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
        requests = 0;
        redirectTo = null;
        endpoint = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                requests += 1;
                const { pathname } = new URL(request.url);
                if (redirectTo !== null) return Response.redirect(`${redirectTo}${pathname}`, 302);
                return pathname.endsWith("/models") ? Response.json({ data: [{ id: "claude-sonnet-5" }] }) : Response.json({});
            },
        });
    });
    afterEach(async () => {
        await present(endpoint).stop(true);
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    /** The production write over the production fetch and a store in memory. */
    function realFetchRoutes(): { routes: Hono<ServerEnv>; held: Map<string, string>; starts: () => number } {
        const held = new Map<string, string>();
        const store: Pick<SecretStore, "read" | "write" | "remove"> = {
            read: (account) => Promise.resolve(held.get(account)),
            write: (account, value) => {
                held.set(account, value);
                return Promise.resolve();
            },
            remove: (account) => {
                held.delete(account);
                return Promise.resolve();
            },
        };
        const { boot, starts } = bootIn("failed");
        const routes = setupConnectionRoutes(
            boot,
            { connection: () => Promise.resolve({ mode: "direct", provider: "anthropic", ready: true, signIn: null, email: null }), setupRun: () => null },
            NO_RESTART,
            {
                ...UNEXPECTED,
                write: (input, call) => writeProbedDirectConnection(input, call, { ...DEFAULT_DIRECT_WRITE_OPTS, store }),
            },
        );
        return { routes, held, starts };
    }

    /** The base URL of the local endpoint. */
    function localBaseURL(): string {
        return `http://127.0.0.1:${String(present(endpoint).port)}/v1`;
    }

    test("a key that a header can carry reaches the local endpoint through the real fetch: the count of requests sees each probe", async () => {
        const { routes, held } = realFetchRoutes();

        const response = await send(routes, "PUT", "/", keyBody({ baseURL: localBaseURL() }));

        expect(response.status).toBe(200);
        expect(requests).toBe(2);
        expect(heldValues(held)).toEqual([[MODEL_KEY_ACCOUNT, { provider: "anthropic", baseURL: localBaseURL(), key: KEY }]]);
    });

    test("scenario: a redirect of the endpoint is not followed — no key reaches the other host, and the write is refused", async () => {
        const keys: (string | null)[] = [];
        const elsewhere = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                keys.push(request.headers.get("x-api-key"));
                return Response.json({ data: [{ id: "claude-sonnet-5" }] });
            },
        });
        onTestFinished(() => elsewhere.stop(true));
        redirectTo = `http://127.0.0.1:${String(elsewhere.port)}`;
        const { routes, held } = realFetchRoutes();

        const response = await send(routes, "PUT", "/", keyBody({ baseURL: localBaseURL() }));

        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toHaveProperty("error", "validation_error");
        expect(requests).toBe(2);
        expect(keys).toEqual([]);
        expect(held.size).toBe(0);
    });

    test.each([
        ["a line break inside the key", "sk-ant-secret-0123\n456789abcdef", ["sk-ant-secret-0123", "456789abcdef"]],
        ["a trailing zero-width space", `${KEY}\u200b`, [KEY.slice(0, 16), KEY.slice(16)]],
    ])("%s gives 400 validation_error before the first request, and the answer holds no part of the key", async (_name, key, parts) => {
        const { routes, held, starts } = realFetchRoutes();

        const response = await send(routes, "PUT", "/", keyBody({ baseURL: localBaseURL(), credential: { kind: "key", key } }));

        expect(response.status).toBe(400);
        const text = await response.text();
        for (const part of parts) expect(text).not.toContain(part);
        expect(requests).toBe(0);
        expect(parsedJson(text, z.json())).toEqual({
            error: "validation_error",
            message: "A field of the body is not correct.",
            details: { formErrors: [], fieldErrors: { credential: ["A key of visible ASCII characters, with no space and no line break"] } },
        });
        expect(held.size).toBe(0);
        expect(existsSync(env.configPath)).toBe(false);
        expect(starts()).toBe(0);
    });

    test("a helper command that prints a warning line before its token gives 400 validation_error before the first request, and the answer holds no part of the output", async () => {
        const { routes, held, starts } = realFetchRoutes();
        // The text of the command holds neither line of its output.
        const command = "printf 'warning: cache %s\\nsk-minted-token-%s' miss 123";

        const response = await send(routes, "PUT", "/", keyBody({ baseURL: localBaseURL(), credential: { kind: "command", command, scheme: "bearer" } }));

        expect(response.status).toBe(400);
        const text = await response.text();
        for (const part of ["cache miss", "sk-minted-token-123"]) expect(text).not.toContain(part);
        expect(requests).toBe(0);
        expect(parsedJson(text, z.json())).toEqual({
            error: "validation_error",
            message:
                "The credential command did not produce a token: the token is empty, or holds a character that is not visible ASCII, for example a space or a line break inside it.",
        });
        expect(held.size).toBe(0);
        expect(existsSync(env.configPath)).toBe(false);
        expect(starts()).toBe(0);
    });
});

describe("the paths of the app", () => {
    test("scenario: the model connection routes are under the setup path", async () => {
        const token = "a".repeat(64);
        const app = buildApp({
            token,
            lifecycle: idleLifecycle(),
            boot: bootIn("starting").boot,
            pageGrants: createPageGrantStore(),
            setup: idleSetup(),
            sessions: createBrowserSessionStore(),
        });
        const init = (body: unknown): RequestInit => ({
            method: "PUT",
            headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });

        expect(await jsonBody(app.request("/api/v1/setup/connection", init(keyBody())))).toMatchObject({ error: "conflict" });
        expect(await jsonBody(app.request("/api/v1/setup/connection/sign-in", { ...init({ provider: "claude" }), method: "POST" }))).toMatchObject({
            error: "conflict",
        });
        expect(
            await jsonBody(
                app.request("/api/v1/setup/connection/models", {
                    ...init({ ...keyBody(), baseURL: "https://llm-gateway.example.com/v1?tenant=a" }),
                    method: "POST",
                }),
            ),
        ).toMatchObject({ error: "validation_error" });
    });
});

// The production engine read and connection step. The engine read runs `docker info` on the binary of the runtime, thus
// the test points that binary at a fake, as credential_state.test.ts does, and puts it back after.
describe("the production engine read and connection step", () => {
    const realBin = runtimes.docker.bin;
    let dir = "";

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        assertTestSandbox(env.cliproxyAuthDir);
        rmSync(env.configPath, { force: true });
        dir = mkdtempSync(join(tmpdir(), "inflexa-setup-engine-"));
    });
    afterEach(() => {
        assertTestSandbox(env.configPath);
        assertTestSandbox(env.cliproxyAuthDir);
        runtimes.docker.bin = realBin;
        rmSync(env.configPath, { force: true });
        rmSync(env.cliproxyAuthDir, { recursive: true, force: true });
        rmSync(dir, { recursive: true, force: true });
    });

    /** Select docker in config.json, with a binary whose `info` exits with `code`. */
    function selectDocker(code: number): void {
        const bin = join(dir, "docker");
        writeFileSync(bin, `#!/bin/sh\n[ "$1" = info ] && exit ${code}\nexit 2\n`);
        chmodSync(bin, 0o755);
        runtimes.docker.bin = bin;
        writeConfig({ ...readConfig(), runtime: "docker" })._unsafeUnwrap();
    }

    test("no selected engine gives the reason to select one", async () => {
        expect((await DEFAULT_SETUP_CONNECTION_ROUTE_OPTS.engine())._unsafeUnwrapErr()).toBe("No container engine is selected. Select an engine first.");
    });

    test("a selected engine that does not answer gives its hint, and one that answers is the engine of the sign-in", async () => {
        selectDocker(1);
        expect((await DEFAULT_SETUP_CONNECTION_ROUTE_OPTS.engine())._unsafeUnwrapErr()).toBe(runtimes.docker.notReadyHint);

        selectDocker(0);
        expect((await DEFAULT_SETUP_CONNECTION_ROUTE_OPTS.engine())._unsafeUnwrap()).toBe(runtimes.docker);
    });

    test("scenario: a sign-in finishes the connection step — a cliproxy connection is ready only with a provider credential, and names its account", async () => {
        writeConfig({ ...readConfig(), models: { connection: { mode: "cliproxy", provider: "anthropic" } } })._unsafeUnwrap();
        expect(await createSetupService().connection()).toEqual({ mode: "cliproxy", provider: "anthropic", ready: false, signIn: "claude", email: null });

        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(join(env.cliproxyAuthDir, "claude-user@example.com.json"), JSON.stringify({ type: "claude", email: "user@example.com" }));
        expect(await createSetupService().connection()).toEqual({
            mode: "cliproxy",
            provider: "anthropic",
            ready: true,
            signIn: "claude",
            email: "user@example.com",
        });
    });
});

describe("the host policy of the connection routes", () => {
    const REFUSAL_TAIL = "The server sends no request to a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address.";
    const LINK_LOCAL_REMEDY = " For a machine on the local network, write its IPv4 address in the base URL.";

    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });

    test("scenario: an IP literal of each refused class is refused — the write answers 400 validation_error that names the address and its class, and writes nothing", async () => {
        const cases: ReadonlyArray<readonly [string, string]> = [
            ["169.254.169.254", "The host 169.254.169.254 is a link-local address."],
            ["[fe80::1]", "The host fe80::1 is a link-local address."],
            ["0.0.0.0", "The host 0.0.0.0 is an unspecified address."],
            ["[::]", "The host :: is an unspecified address."],
            ["224.0.0.1", "The host 224.0.0.1 is a multicast address."],
            ["[ff02::1]", "The host ff02::1 is a multicast address."],
            ["255.255.255.255", "The host 255.255.255.255 is the broadcast address."],
            ["240.0.0.1", "The host 240.0.0.1 is a reserved address."],
            ["100.100.100.200", "The host 100.100.100.200 is a cloud metadata address."],
            ["[fd00:ec2::254]", "The host fd00:ec2::254 is a cloud metadata address."],
            ["[fd20:ce::254]", "The host fd20:ce::254 is a cloud metadata address."],
            ["[::ffff:169.254.169.254]", "The host ::ffff:a9fe:a9fe is a link-local address."],
        ];
        // The write is UNEXPECTED: a call of it, thus a helper command or a probe, fails the request with 500.
        const routes = setupConnectionRoutes(bootIn("setup_required").boot, NO_SETUP, NO_RESTART, UNEXPECTED);
        for (const [host, reason] of cases) {
            const response = await send(routes, "PUT", "/", keyBody({ baseURL: `http://${host}/v1` }));
            const remedy = host.includes("fe80") ? LINK_LOCAL_REMEDY : "";
            expect(await errorBody(response), host).toEqual({
                error: "validation_error",
                message: `${reason} ${REFUSAL_TAIL}${remedy}`,
                details: { formErrors: [], fieldErrors: { baseURL: [`${reason} ${REFUSAL_TAIL}${remedy}`] } },
            });
        }
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("a refused write frees the lock: a write after it runs", async () => {
        const routes = setupConnectionRoutes(bootIn("setup_required").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            write: () => Promise.resolve(err({ type: "rejected", message: "probe" })),
        });
        expect((await send(routes, "PUT", "/", keyBody({ baseURL: "http://169.254.169.254/v1" }))).status).toBe(400);
        expect(await errorBody(send(routes, "PUT", "/", keyBody()))).toEqual({ error: "validation_error", message: "probe" });
    });

    test("scenario: a name that resolves to a refused address is refused — the listing answers 400 validation_error, runs no command, and sends no request", async () => {
        const runs = join(mkdtempSync(join(tmpdir(), "helper-")), "runs");
        onTestFinished(() => rmSync(dirname(runs), { recursive: true, force: true }));
        const resolve: ResolveHost = (name) => Promise.resolve(name === "llm-gateway.example.com" ? ["93.184.215.14", "169.254.169.254"] : []);
        const routes = setupConnectionRoutes(bootIn("failed").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            listModels: listDirectConnectionModels,
            checkHost: (baseURL) => checkEndpointHost(baseURL, resolve),
        });

        const response = await send(routes, "POST", "/models", {
            provider: "openai",
            baseURL: "https://llm-gateway.example.com/v1",
            credential: { kind: "command", command: `echo run >> '${runs}'; printf tok`, scheme: "bearer" },
        });

        expect(await errorBody(response)).toEqual({
            error: "validation_error",
            message: `The host llm-gateway.example.com resolves to 169.254.169.254, which is a link-local address. ${REFUSAL_TAIL}`,
            details: {
                formErrors: [],
                fieldErrors: {
                    baseURL: [`The host llm-gateway.example.com resolves to 169.254.169.254, which is a link-local address. ${REFUSAL_TAIL}`],
                },
            },
        });
        // The refusal frees the lock of the listing: the next listing gets its own refusal, not 409.
        const next = send(routes, "POST", "/models", {
            provider: "openai",
            baseURL: "https://other-gateway.example.com/v1",
            credential: { kind: "key", key: KEY },
        });
        expect(await errorBody(next)).toMatchObject({
            error: "validation_error",
            message: "The host other-gateway.example.com did not resolve: it has no address.",
        });
        expect(existsSync(runs)).toBe(false);
    });

    test("scenario: a stop during the resolution refuses the listing — 409 conflict, no command, and a listing after it runs", async () => {
        const lookup = gate();
        let stopping: ShutdownMode | null = null;
        let asked = false;
        let listed = 0;
        const routes = setupConnectionRoutes(
            bootIn("ready").boot,
            NO_SETUP,
            { ...NO_RESTART, stopping: () => stopping },
            {
                ...UNEXPECTED,
                listModels: () => {
                    listed += 1;
                    return Promise.resolve(ok({ models: [] }));
                },
                checkHost: async () => {
                    asked = true;
                    await lookup.wait;
                    return ok(undefined);
                },
            },
        );

        const pending = send(routes, "POST", "/models", {
            provider: "openai",
            baseURL: "https://llm-gateway.example.com/v1",
            credential: { kind: "key", key: KEY },
        });
        // The stop starts after the check of the stop before the lookup.
        await until(() => asked);
        stopping = "drain";
        lookup.open();

        expect(await errorBody(pending)).toEqual({ error: "conflict", message: "The server stops. List the models after its next start." });
        expect(listed).toBe(0);
        stopping = null;
        expect(
            (
                await send(routes, "POST", "/models", {
                    provider: "openai",
                    baseURL: "https://llm-gateway.example.com/v1",
                    credential: { kind: "key", key: KEY },
                })
            ).status,
        ).toBe(200);
        expect(listed).toBe(1);
    });

    test("a stop that starts during the lookup refuses the write before its helper command: 409 conflict, and no write", async () => {
        const lookup = gate();
        let stopping: ShutdownMode | null = null;
        let asked = false;
        const routes = setupConnectionRoutes(
            bootIn("setup_required").boot,
            NO_SETUP,
            { ...NO_RESTART, stopping: () => stopping },
            {
                ...UNEXPECTED,
                checkHost: async () => {
                    asked = true;
                    await lookup.wait;
                    return ok(undefined);
                },
            },
        );
        const pending = send(routes, "PUT", "/", keyBody());
        await until(() => asked);
        stopping = "drain";
        lookup.open();
        expect(await errorBody(pending)).toEqual({
            error: "conflict",
            message: "The model connection cannot change while the server stops. Try again after its next start.",
        });
    });

    test("a check that throws frees each lock: a write and a listing after it run", async () => {
        let throws = true;
        const routes = setupConnectionRoutes(bootIn("setup_required").boot, NO_SETUP, NO_RESTART, {
            ...UNEXPECTED,
            write: () => Promise.resolve(err({ type: "rejected", message: "probe" })),
            listModels: () => Promise.resolve(ok({ models: [] })),
            checkHost: (baseURL) => (throws ? Promise.reject(new Error("the resolver broke")) : checkEndpointHost(baseURL, PUBLIC_NAMES)),
        });
        const listBody = { provider: "openai", baseURL: "https://llm-gateway.example.com/v1", credential: { kind: "key", key: KEY } };
        expect((await send(routes, "PUT", "/", keyBody())).status).toBe(500);
        expect((await send(routes, "POST", "/models", listBody)).status).toBe(500);
        throws = false;
        expect(await errorBody(send(routes, "PUT", "/", keyBody()))).toEqual({ error: "validation_error", message: "probe" });
        expect((await send(routes, "POST", "/models", listBody)).status).toBe(200);
    });

    test("the production routes check the host with the policy", async () => {
        expect((await DEFAULT_SETUP_CONNECTION_ROUTE_OPTS.checkHost("http://169.254.169.254/v1"))._unsafeUnwrapErr().reason).toContain("link-local");
        expect((await DEFAULT_SETUP_CONNECTION_ROUTE_OPTS.checkHost("http://127.0.0.1:11434/v1")).isOk()).toBe(true);
    });
});
