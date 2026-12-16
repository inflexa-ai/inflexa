import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { EMBEDDING_API_KEY_HEADER, type MachineSandboxReadiness } from "../../../api/machine.ts";
import { API_VERSION, type ServerBootState } from "../../../api/server.ts";
import { insertAnalysis, insertAnalysisInput, insertAnchor } from "../../../db/primary_mutation.ts";
import { env } from "../../../lib/env.ts";
import { checkEndpointHost, type HostRefusal, type ResolveHost } from "../../../lib/model_endpoint.ts";
import { unknownRecordSchema } from "../../../lib/json_record.ts";
import { asStr256 } from "../../../lib/types.ts";
import { defaultOutputSubdir } from "../../../modules/analysis/output.ts";
import { CONTAINER_ENV_VALUE_ERROR } from "../../../modules/infra/setup_answers.ts";
import type { OpenExternalError } from "../../../lib/open_external.ts";
import { writeMarker } from "../../../modules/anchor/marker.ts";
import { writeAuthFile } from "../../../test_support/auth0_child.ts";
import { freshDb } from "../../../test_support/db.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { heldBoot, idleLifecycle } from "../../../test_support/server.ts";
import { heldEngineSelection, heldPostgresStack, idleSetup, setupMachine } from "../../../test_support/setup.ts";
import type { ServerLifecycle } from "../../lifecycle.ts";
import { SETUP_RUN_CONFLICT, type SetupService } from "../../setup.ts";
import { runtimes } from "../../../lib/container.ts";
import { awaitOk } from "../../../test_support/result.ts";
import type { ChatProvider } from "@inflexa-ai/harness";
import { clearAgentSwitch, createSwappableProvider, currentAgentModels, installAgentSwitch } from "../../../modules/harness/agent_switch.ts";
import type { ListedModel } from "../../../modules/harness/model_listing.ts";
import { createServerBoot, type BootedRuntime, type ServerBoot } from "../../boot.ts";
import { DEFAULT_MACHINE_ROUTE_OPTS, machineRoutes, type MachineRouteOpts } from "../machine.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { anyOf, stringContaining } from "../../../test_support/matchers.ts";
import { present } from "../../../lib/present.ts";
import { describeCause } from "../../../lib/cause.ts";

// The routes alone, with no app and no bearer check: `app.test.ts` covers those. The connection reads are
// stubs, thus no route here reaches a proxy or an endpoint. A test reads a body as `unknown` and asserts it
// with `toEqual` or `toHaveProperty`.

/** The two path fields that a settings test computes on. */
const settingsPaths = z.looseObject({ dataDir: z.string(), serverLogPath: z.string() });

/** The phase of a machine that waits for its embedder: the settings route starts a boot attempt after each saved change. */
const WAITING: ServerBootState = {
    version: "0.0.0-test",
    apiVersion: API_VERSION,
    startedAt: "2026-12-07T08:00:00.000Z",
    phase: "setup_required",
    missing: ["embedding"],
    postgresJob: null,
};

/** The part of the setup service that the machine routes read. */
type MachineSetup = Pick<SetupService, "busy" | "setupRun" | "startProxy">;

function routesWith(
    over: Partial<MachineRouteOpts> = {},
    boot: Pick<ServerBoot<unknown>, "start" | "state"> = heldBoot<unknown>(WAITING).boot,
    setup: MachineSetup = idleSetup(),
    lifecycle: Pick<ServerLifecycle, "stopping"> = idleLifecycle(),
): ReturnType<typeof machineRoutes> {
    return machineRoutes(boot, setup, lifecycle, { ...DEFAULT_MACHINE_ROUTE_OPTS, checkHost: (baseURL) => checkEndpointHost(baseURL, PUBLIC_NAMES), ...over });
}

/** A resolver of the host check that gives a public address for each name, thus a test does no DNS lookup. */
const PUBLIC_NAMES: ResolveHost = () => Promise.resolve(["93.184.215.14"]);

function json(method: string, body: unknown): RequestInit {
    return { method, headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** The config file as written, read raw so the assertion names each key that is present. */
function persistedConfig(): Record<string, unknown> {
    return parsedJson(readFileSync(env.configPath, "utf8"), unknownRecordSchema);
}

/** Store a session whose ID token carries `claims`. */
function storeIdToken(claims: Record<string, unknown>): void {
    assertTestSandbox(env.authPath);
    const payload = Buffer.from(JSON.stringify(claims)).toString("base64url");
    writeAuthFile(env.authPath, { accessToken: "a", refreshToken: "r", idToken: `h.${payload}.s`, expiresAt: "2030-01-01T00:00:00.000Z" });
}

beforeEach(() => {
    assertTestSandbox(env.configPath);
    mkdirSync(dirname(env.configPath), { recursive: true });
    writeFileSync(env.configPath, JSON.stringify({ telemetry: false }));
});

afterEach(() => {
    rmSync(env.configPath, { force: true });
    rmSync(env.authPath, { force: true });
});

describe("GET /api/v1/me", () => {
    test("a machine with no stored session is signed out, with the remedy", async () => {
        const me = await jsonBody(routesWith().request("/me"));
        expect(me).toEqual({ signedIn: false, error: "Not logged in — run `inflexa auth login`." });
    });

    test("a stored session gives the claims of its ID token and the expiry", async () => {
        storeIdToken({ sub: "auth0|1", email: "ada@example.com", name: "Ada" });

        const me = await jsonBody(routesWith().request("/me"));
        expect(me).toEqual({
            signedIn: true,
            name: "Ada",
            email: "ada@example.com",
            subject: "auth0|1",
            claimsDecoded: true,
            expiresAt: "2030-01-01T00:00:00.000Z",
        });
    });
});

describe("the picture in GET /api/v1/me", () => {
    test("an ID token with a picture: the answer has the https URL", async () => {
        storeIdToken({ sub: "auth0|1", email: "ada@example.com", name: "Ada", picture: "https://cdn.example/a.png" });
        expect(await jsonBody(routesWith().request("/me"))).toEqual({
            signedIn: true,
            name: "Ada",
            email: "ada@example.com",
            picture: "https://cdn.example/a.png",
            subject: "auth0|1",
            claimsDecoded: true,
            expiresAt: "2030-01-01T00:00:00.000Z",
        });
    });

    test("an ID token with no picture: the answer has no picture, and it has the name and the email", async () => {
        storeIdToken({ sub: "auth0|1", email: "ada@example.com", name: "Ada" });
        const me = await jsonBody(routesWith().request("/me"));
        expect(me).toMatchObject({ signedIn: true, name: "Ada", email: "ada@example.com", claimsDecoded: true });
        expect(me).not.toHaveProperty("picture");
    });

    test("a picture that is not https: the answer has no picture, the other claims stay, and claimsDecoded is true", async () => {
        storeIdToken({ sub: "auth0|1", email: "ada@example.com", name: "Ada", picture: "javascript:alert(1)" });
        const me = await jsonBody(routesWith().request("/me"));
        expect(me).toMatchObject({ signedIn: true, name: "Ada", email: "ada@example.com", subject: "auth0|1", claimsDecoded: true });
        expect(me).not.toHaveProperty("picture");
    });
});

describe("the agents", () => {
    test("scenario: an agent with no choice — no runtime and an empty config give each role with no saved choice, its default effort, and Auto", async () => {
        expect(await jsonBody(routesWith().request("/agents"))).toEqual({
            agents: [
                { role: "conversation", saved: null, effort: "high", current: null, pending: null, auto: true },
                { role: "sandbox", saved: null, effort: "medium", current: null, pending: null, auto: true },
                { role: "observer", saved: { model: null }, effort: "low", current: null, pending: null, auto: true },
            ],
            auto: true,
        });
    });

    test("scenario: a proxy provider with no small model — the observer shows Auto, which runs the chat model", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { connection: { mode: "cliproxy", provider: "qwen" } } }));

        expect(await jsonBody(routesWith().request("/agents"))).toMatchObject({
            agents: [
                { role: "conversation", saved: null, auto: true },
                { role: "sandbox", saved: null, auto: true },
                { role: "observer", saved: { model: null }, auto: true },
            ],
        });
    });

    test("scenario: the saved choice before the boot — a model and Auto show in `saved`, `current` stays null, and a save of Auto asks the proxy nothing", async () => {
        const routes = routesWith({
            validateModel: () => Promise.resolve("served"),
            probeContextWindow: () => Promise.resolve({ type: "not_probed" }),
            electModel: () => {
                throw new Error("electModel must not be called");
            },
        });

        expect((await routes.request("/agents/conversation", json("PUT", { model: "claude-opus-5-5", effort: "high" }))).status).toBe(200);
        const auto = await routes.request("/agents/sandbox", json("PUT", { model: null, effort: "medium" }));

        expect(auto.status).toBe(200);
        expect(await jsonBody(auto)).toEqual({
            agent: { role: "sandbox", saved: { model: null }, effort: "medium", current: null, pending: null, auto: true },
            status: "scheduled",
            contextWarning: null,
        });
        expect(await jsonBody(routes.request("/agents"))).toMatchObject({
            agents: [
                { role: "conversation", saved: { model: "claude-opus-5-5" }, current: null },
                { role: "sandbox", saved: { model: null }, current: null },
                { role: "observer", saved: { model: null }, current: null },
            ],
        });
        expect(persistedConfig()["models"]).toMatchObject({ agents: { conversation: "claude-opus-5-5", sandbox: null } });
    });

    test("`harness.model` is the saved choice of a role with none of its own", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, harness: { model: "claude-old" }, models: { agents: { sandbox: null } } }));
        expect(await jsonBody(routesWith().request("/agents"))).toMatchObject({
            agents: [
                { role: "conversation", saved: { model: "claude-old" } },
                { role: "sandbox", saved: { model: null } },
                { role: "observer", saved: { model: null } },
            ],
        });
    });

    test("scenario: Auto under a direct connection — `auto` is false, the save is 400 on the field `model`, and the config does not change", async () => {
        const connection = { mode: "direct", provider: "anthropic", baseURL: "https://gw.example/v1" };
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { connection, agents: { conversation: "m", sandbox: null } } }));
        const before = readFileSync(env.configPath, "utf8");
        const routes = routesWith();

        expect(await jsonBody(routes.request("/agents"))).toMatchObject({
            auto: false,
            agents: [
                { role: "conversation", saved: { model: "m" } },
                { role: "sandbox", saved: null, auto: false },
                { role: "observer", saved: { model: "m" }, auto: false },
            ],
        });
        const response = await routes.request("/agents/sandbox", json("PUT", { model: null, effort: "medium" }));

        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { model: ["A direct connection has no Auto. Select a model of the endpoint."] } },
        });
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    describe("on a ready runtime", () => {
        const READY: ServerBootState = {
            version: "0.0.0-test",
            apiVersion: API_VERSION,
            startedAt: "2026-12-10T08:00:00.000Z",
            phase: "ready",
            connection: { provider: "anthropic", mode: "cliproxy", model: "claude-sonnet-5-5" },
        };

        /** A chat provider that no test binds: these tests read only the selection of the switch. */
        function unboundProvider(): ChatProvider {
            return {
                capabilities: { toolCalling: true },
                bind: () => {
                    throw new Error("no test binds this provider");
                },
            };
        }

        /** Make the runtime live, as the end of a boot does. */
        function installRuntime(provider = "anthropic"): void {
            const selection = { model: "claude-sonnet-5-5", effort: "medium" } as const;
            installAgentSwitch({
                swappable: {
                    conversation: createSwappableProvider(unboundProvider()),
                    sandbox: createSwappableProvider(unboundProvider()),
                    observer: createSwappableProvider(unboundProvider()),
                },
                rebuildProvider: unboundProvider,
                swapSandboxEmitters: () => undefined,
                connection: { mode: "cliproxy", provider, agents: {} },
                initialSelections: { conversation: selection, sandbox: selection, observer: selection },
            });
        }

        beforeEach(() => {
            // The gauge of the agent work is one for the process: work that a different test file left would hold each switch back.
            clearAgentSwitch();
            installRuntime();
        });
        afterEach(clearAgentSwitch);

        test("scenario: Auto on a ready runtime — the config holds null, and the agent runs the elected model", async () => {
            const routes = routesWith({ electModel: () => Promise.resolve(ok("claude-opus-5-5")) }, heldBoot<unknown>(READY).boot);

            const response = await routes.request("/agents/conversation", json("PUT", { model: null, effort: "high" }));

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toEqual({
                agent: {
                    role: "conversation",
                    saved: { model: null },
                    effort: "high",
                    current: { model: "claude-opus-5-5", effort: "high" },
                    pending: null,
                    auto: true,
                },
                status: "applied",
                contextWarning: null,
            });
            expect(persistedConfig()["models"]).toEqual({ agents: { conversation: null }, efforts: { conversation: "high" } });
        });

        test.each([
            ["a model", "m", "https://gw.example/v1"],
            ["Auto", null, undefined],
        ] as const)(
            "scenario: a runtime that keeps an old connection — %s is saved for the next boot, and the live agent does not change",
            async (_name, model, baseURL) => {
                const connection = baseURL === undefined ? { mode: "cliproxy", provider: "openai" } : { mode: "direct", provider: "anthropic", baseURL };
                writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { connection } }));
                const routes = routesWith(
                    { validateModel: () => Promise.resolve("served"), electModel: () => Promise.resolve(ok("gpt-5")) },
                    heldBoot<unknown>(READY).boot,
                );

                const response = await routes.request("/agents/sandbox", json("PUT", { model, effort: "medium" }));

                expect(await jsonBody(response)).toMatchObject({
                    status: "scheduled",
                    agent: { saved: { model }, current: { model: "claude-sonnet-5-5", effort: "medium" }, pending: null },
                });
                expect(persistedConfig()["models"]).toMatchObject({ connection, agents: { sandbox: model } });
            },
        );

        test("scenario: a boot that ends during the check of the model — the live agent gets the model", async () => {
            clearAgentSwitch();
            const routes = routesWith(
                {
                    validateModel: () => {
                        installRuntime();
                        return Promise.resolve("served");
                    },
                },
                heldBoot<unknown>(READY).boot,
            );

            const response = await routes.request("/agents/sandbox", json("PUT", { model: "claude-opus-5-5", effort: "medium" }));

            expect(await jsonBody(response)).toMatchObject({ status: "applied", agent: { current: { model: "claude-opus-5-5" }, pending: null } });
        });

        test("scenario: a boot that ends during the check of the model — Auto with no elected model is 409, and the config does not change", async () => {
            clearAgentSwitch();
            const before = readFileSync(env.configPath, "utf8");
            const { boot } = heldBoot<unknown>(READY);
            const routes = routesWith(
                {},
                {
                    start: () => boot.start(),
                    state: () => {
                        installRuntime();
                        return boot.state();
                    },
                },
            );

            const response = await routes.request("/agents/sandbox", json("PUT", { model: null, effort: "medium" }));

            expect(response.status).toBe(409);
            expect(await jsonBody(response)).toMatchObject({ error: "conflict", message: "The server became ready during the check. Select Auto again." });
            expect(readFileSync(env.configPath, "utf8")).toBe(before);
        });

        test("scenario: an election that fails — 503 `unavailable`, and the config and the live agent do not change", async () => {
            const before = readFileSync(env.configPath, "utf8");
            const routes = routesWith(
                { electModel: () => Promise.resolve(err({ type: "model_unresolved", cause: { type: "no_models" } })) },
                heldBoot<unknown>(READY).boot,
            );

            const response = await routes.request("/agents/conversation", json("PUT", { model: null, effort: "high" }));

            expect(response.status).toBe(503);
            expect(await jsonBody(response)).toMatchObject({ error: "unavailable", message: stringContaining("The proxy gives no model for Auto.") });
            expect(readFileSync(env.configPath, "utf8")).toBe(before);
            expect(await jsonBody(routes.request("/agents"))).toMatchObject({
                agents: [
                    { role: "conversation", saved: null, current: { model: "claude-sonnet-5-5", effort: "medium" } },
                    { role: "sandbox" },
                    { role: "observer" },
                ],
            });
        });

        test("scenario: Auto of the observer on a ready runtime runs the small model of the provider, and the proxy elects nothing", async () => {
            // A model that the user chose before Auto must not stay the model of the observer.
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { agents: { observer: "claude-haiku-4-5" } } }));
            const routes = routesWith(
                {
                    electModel: () => {
                        throw new Error("electModel must not be called");
                    },
                    validateModel: () => Promise.resolve("served"),
                },
                heldBoot<unknown>(READY).boot,
            );

            const response = await routes.request("/agents/observer", json("PUT", { model: null, effort: "low" }));

            expect(response.status).toBe(200);
            expect(await jsonBody(response)).toMatchObject({
                agent: { role: "observer", saved: { model: null }, current: { model: "claude-haiku-5-5", effort: "low" } },
                status: "applied",
            });
            expect(persistedConfig()["models"]).toEqual({ agents: { observer: null }, efforts: { observer: "low" } });
        });

        test("scenario: Auto of the observer on a ready runtime runs the chat model when the proxy does not serve the small model", async () => {
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { agents: { observer: "claude-haiku-4-5" } } }));
            const checked: string[] = [];
            const routes = routesWith(
                {
                    validateModel: (model) => {
                        checked.push(model);
                        return Promise.resolve("not_found");
                    },
                },
                heldBoot<unknown>(READY).boot,
            );

            const response = await routes.request("/agents/observer", json("PUT", { model: null, effort: "low" }));

            expect(response.status).toBe(200);
            expect(checked).toEqual(["claude-haiku-5-5"]);
            expect(await jsonBody(response)).toMatchObject({
                agent: { role: "observer", saved: { model: null }, current: { model: "claude-sonnet-5-5", effort: "low" } },
                status: "applied",
            });
        });

        test("scenario: Auto of the observer on a ready runtime keeps the small model when the check is inconclusive", async () => {
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { agents: { observer: "claude-haiku-4-5" } } }));
            const routes = routesWith({ validateModel: () => Promise.resolve("inconclusive") }, heldBoot<unknown>(READY).boot);

            const response = await routes.request("/agents/observer", json("PUT", { model: null, effort: "low" }));

            expect(await jsonBody(response)).toMatchObject({ agent: { role: "observer", current: { model: "claude-haiku-5-5" } }, status: "applied" });
        });

        /** A ready runtime of a qwen proxy connection, whose provider has no small model. */
        function qwenRuntime(): void {
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { connection: { mode: "cliproxy", provider: "qwen" } } }));
            clearAgentSwitch();
            installRuntime("qwen");
        }

        test("scenario: Auto of the observer on a ready runtime of a provider with no small model runs the chat model that runs now", async () => {
            qwenRuntime();
            const routes = routesWith(
                {
                    electModel: () => {
                        throw new Error("electModel must not be called");
                    },
                },
                heldBoot<unknown>(READY).boot,
            );

            const response = await routes.request("/agents/observer", json("PUT", { model: null, effort: "low" }));

            expect(await jsonBody(response)).toMatchObject({
                agent: { role: "observer", saved: { model: null }, current: { model: "claude-sonnet-5-5", effort: "low" } },
                status: "applied",
            });
        });

        test("scenario: a live switch of the chat model moves an observer that follows it, and not an observer with its own model", async () => {
            qwenRuntime();
            const routes = routesWith({}, heldBoot<unknown>(READY).boot);

            const switched = await routes.request("/agents/conversation", json("PUT", { model: "qwen3-max", effort: "high" }));

            expect(switched.status).toBe(200);
            expect(currentAgentModels()).toMatchObject({ conversation: "qwen3-max", observer: "qwen3-max" });

            await routes.request("/agents/observer", json("PUT", { model: "qwen3-flash", effort: "low" }));
            await routes.request("/agents/conversation", json("PUT", { model: "qwen3-plus", effort: "high" }));

            expect(currentAgentModels()).toMatchObject({ conversation: "qwen3-plus", observer: "qwen3-flash" });
        });

        test("scenario: a live switch of the chat model to Auto moves an observer that follows it to the elected model", async () => {
            qwenRuntime();
            const routes = routesWith({ electModel: () => Promise.resolve(ok("qwen3-max")) }, heldBoot<unknown>(READY).boot);

            await routes.request("/agents/conversation", json("PUT", { model: null, effort: "high" }));

            expect(currentAgentModels()).toMatchObject({ conversation: "qwen3-max", observer: "qwen3-max" });
        });
    });

    test("scenario: Auto of the observer is saved for a provider with no small model", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { connection: { mode: "cliproxy", provider: "qwen" } } }));

        const response = await routesWith().request("/agents/observer", json("PUT", { model: null, effort: "low" }));

        expect(response.status).toBe(200);
        expect(persistedConfig()["models"]).toMatchObject({ agents: { observer: null } });
    });

    /** The config of a direct connection to `baseURL`. */
    function directConfig(baseURL: string): string {
        return JSON.stringify({ telemetry: false, models: { connection: { mode: "direct", provider: "anthropic", baseURL } } });
    }

    test.each([
        ["the endpoint", directConfig("https://other.example/v1")],
        ["the mode", JSON.stringify({ telemetry: false })],
    ])("scenario: a connection change during the model check — a change of %s answers 409, and the choice is not saved", async (_name, changed) => {
        writeFileSync(env.configPath, directConfig("https://gw.example/v1"));
        const routes = routesWith({
            validateModel: () => {
                writeFileSync(env.configPath, changed);
                return Promise.resolve("served");
            },
        });

        const response = await routes.request("/agents/sandbox", json("PUT", { model: "m", effort: "medium" }));

        expect(response.status).toBe(409);
        expect(await jsonBody(response)).toMatchObject({ error: "conflict" });
        expect(readFileSync(env.configPath, "utf8")).toBe(changed);
    });

    describe("the boot after the last choice", () => {
        const served: Partial<MachineRouteOpts> = {
            validateModel: () => Promise.resolve("served"),
            probeContextWindow: () => Promise.resolve({ type: "not_probed" }),
        };
        const MODELS_MISSING: ServerBootState = { ...WAITING, missing: ["models"] };

        test("scenario: the last choice starts the boot — the first save starts no attempt, and the second save starts one", async () => {
            const boot = heldBoot<unknown>(MODELS_MISSING);
            const routes = routesWith(served, boot.boot);

            expect((await routes.request("/agents/conversation", json("PUT", { model: "claude-opus-5-5", effort: "high" }))).status).toBe(200);
            expect(boot.starts()).toBe(0);
            expect((await routes.request("/agents/sandbox", json("PUT", { model: null, effort: "medium" }))).status).toBe(200);
            expect(boot.starts()).toBe(1);
        });

        test("two saves at the same time: each one is saved, and one attempt starts", async () => {
            const boot = heldBoot<unknown>(MODELS_MISSING);
            const routes = routesWith(served, boot.boot);

            const responses = await Promise.all([
                routes.request("/agents/conversation", json("PUT", { model: "claude-opus-5-5", effort: "high" })),
                routes.request("/agents/sandbox", json("PUT", { model: "claude-sonnet-5-5", effort: "medium" })),
            ]);

            expect(responses.map((response) => response.status)).toEqual([200, 200]);
            expect(persistedConfig()["models"]).toMatchObject({ agents: { conversation: "claude-opus-5-5", sandbox: "claude-sonnet-5-5" } });
            expect(boot.starts()).toBe(1);
        });

        test.each([
            ["`setup_required` with no `models` in `missing`", WAITING],
            [
                "`failed`",
                {
                    version: "0.0.0-test",
                    apiVersion: API_VERSION,
                    startedAt: "2026-12-07T08:00:00.000Z",
                    phase: "failed",
                    bootError: { code: "infra_unready", message: "The engine does not answer.", detailLines: [] },
                    attemptStartedAt: "2026-12-07T08:00:00.000Z",
                    failedAt: "2026-12-07T08:00:00.000Z",
                    failedStep: "container_engine",
                },
            ],
        ] satisfies [string, ServerBootState][])("a save of the last choice in %s starts no attempt", async (_phase, state) => {
            writeFileSync(env.configPath, JSON.stringify({ telemetry: false, models: { agents: { conversation: "m" } } }));
            const boot = heldBoot<unknown>(state);

            expect((await routesWith(served, boot.boot).request("/agents/sandbox", json("PUT", { model: "m", effort: "medium" }))).status).toBe(200);

            expect(boot.starts()).toBe(0);
        });
    });

    test("PUT /api/v1/agents/:role saves the model and the effort in one config write", async () => {
        const checked: string[] = [];
        const routes = routesWith({
            validateModel: (model) => {
                checked.push(model);
                return Promise.resolve("served");
            },
        });

        const response = await routes.request("/agents/sandbox", json("PUT", { model: " claude-haiku-4-5 ", effort: "low" }));

        expect(response.status).toBe(200);
        // With no runtime the switch waits: the next boot reads the config.
        expect(await jsonBody(response)).toHaveProperty("status", "scheduled");
        expect(checked).toEqual(["claude-haiku-4-5"]);
        expect(persistedConfig()["models"]).toEqual({ agents: { sandbox: "claude-haiku-4-5" }, efforts: { sandbox: "low" } });
    });

    test("a model that the account cannot serve is 400 `validation_error` that names it, and nothing is written", async () => {
        const response = await routesWith({
            validateModel: () => Promise.resolve("not_found"),
            probeContextWindow: () => Promise.resolve({ type: "not_probed" }),
        }).request("/agents/conversation", json("PUT", { model: "claude-nope", effort: "high" }));

        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({
            error: "validation_error",
            message: "This account cannot serve claude-nope. Pick another model, or check your credential.",
        });
        expect(persistedConfig()["models"]).toBeUndefined();
    });

    test("an inconclusive check accepts the pick", async () => {
        const response = await routesWith({ validateModel: () => Promise.resolve("inconclusive") }).request(
            "/agents/sandbox",
            json("PUT", { model: "m", effort: "medium" }),
        );
        expect(response.status).toBe(200);
    });

    test("a chat model with a small window saves, and the response carries the warning", async () => {
        const response = await routesWith({
            validateModel: () => Promise.resolve("inconclusive"),
            probeContextWindow: () => Promise.resolve({ type: "known", tokens: 40960 }),
        }).request("/agents/conversation", json("PUT", { model: "qwen3:8b", effort: "medium" }));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toHaveProperty(
            "contextWarning",
            "qwen3:8b has a 40,960-token context window. Inflexa needs at least 200,000 tokens and a model with good tool calling.",
        );
    });

    test("a model for a role other than the chat is not probed", async () => {
        const response = await routesWith({
            validateModel: () => Promise.resolve("inconclusive"),
            probeContextWindow: () => {
                throw new Error("probeContextWindow must not be called");
            },
        }).request("/agents/sandbox", json("PUT", { model: "qwen3:8b", effort: "medium" }));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toHaveProperty("contextWarning", null);
    });

    test("an unknown role is 404, and an effort off the ladder is 400", async () => {
        const routes = routesWith({ validateModel: () => Promise.resolve("served") });
        expect((await routes.request("/agents/planner", json("PUT", { model: "m", effort: "high" }))).status).toBe(404);
        const bad = await routes.request("/agents/sandbox", json("PUT", { model: "m", effort: "max" }));
        expect(bad.status).toBe(400);
        expect(await jsonBody(bad)).toMatchObject({ error: "validation_error" });
    });

    test("a body with no `model` is 400 on the field, because only `null` is Auto", async () => {
        const response = await routesWith().request("/agents/sandbox", json("PUT", { effort: "high" }));
        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({ error: "validation_error", details: { fieldErrors: { model: [anyOf(String)] } } });
    });
});

describe("GET /api/v1/models", () => {
    const STARTING: ServerBootState = {
        version: "0.0.0-test",
        apiVersion: API_VERSION,
        startedAt: "2026-12-07T08:00:00.000Z",
        phase: "starting",
        boot: { attemptStartedAt: "2026-12-07T08:00:00.000Z", step: null, done: [] },
    };
    const MODEL: ListedModel = { id: "claude-opus-5-5", efforts: ["low"], releasedAt: null };
    const KEY_MISSING = { type: "key_missing" } as const;
    const unexpectedListing = (): never => {
        throw new Error("the route read the wrong listing");
    };

    test("scenario: a proxy that does not run — with only `models` missing, the listing starts the stack and gives the models", async () => {
        const starts: string[] = [];
        const { world, service } = setupMachine({
            startProxy: (rt) => {
                starts.push(rt.id);
                return Promise.resolve(ok(undefined));
            },
        });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        const routes = routesWith(
            {
                listModels: unexpectedListing,
                listSetupModels: (startProxy) => startProxy().then((started) => started.map(() => [MODEL]).mapErr(() => KEY_MISSING)),
            },
            heldBoot<unknown>({ ...WAITING, missing: ["models"] }).boot,
            service,
        );

        expect(await jsonBody(routes.request("/models"))).toEqual({ models: [MODEL] });
        expect(starts).toEqual(["docker"]);
    });

    test.each(["terminal_setup", "engine", "postgres", "connection"] as const)(
        "scenario: an earlier step is missing — with `%s` missing, the route reads the listing that starts no container",
        async (step) => {
            const state: ServerBootState = { ...WAITING, missing: [step, "models"] };
            const routes = routesWith({ listModels: () => Promise.resolve(ok([MODEL])), listSetupModels: unexpectedListing }, heldBoot<unknown>(state).boot);
            expect(await jsonBody(routes.request("/models"))).toEqual({ models: [MODEL] });
        },
    );

    test("scenario: an earlier step is missing — a Postgres job that fails after the last boot attempt starts no container, although `missing` gives only `models`", async () => {
        const starts: string[] = [];
        const { world, service } = setupMachine({
            startProxy: (rt) => {
                starts.push(rt.id);
                return Promise.resolve(ok(undefined));
            },
        });
        world.selected = runtimes.docker;
        world.stack = () => Promise.resolve(err({ step: "containers", message: "port is already allocated", reason: null }));
        expect(await (await service.startPostgres({}))._unsafeUnwrap()).toBe(false);
        const routes = routesWith(
            { listSetupModels: (startProxy) => startProxy().then(() => err(KEY_MISSING)) },
            heldBoot<unknown>({ ...WAITING, missing: ["models"] }).boot,
            service,
        );

        await routes.request("/models");

        expect(starts).toEqual([]);
    });

    test("in the phase `starting`, and while the server stops, the route reads the listing that starts no container", async () => {
        const plain: Partial<MachineRouteOpts> = { listModels: () => Promise.resolve(ok([MODEL])), listSetupModels: unexpectedListing };
        expect(await jsonBody(routesWith(plain, heldBoot<unknown>(STARTING).boot).request("/models"))).toEqual({ models: [MODEL] });
        const stopping = routesWith(plain, heldBoot<unknown>(WAITING).boot, idleSetup(), { stopping: () => "now" });
        expect(await jsonBody(stopping.request("/models"))).toEqual({ models: [MODEL] });
    });

    test("scenario: a state that changes during the start — a stop that comes during the engine reads refuses the write", async () => {
        let stop: "now" | null = null;
        const { world, service } = setupMachine({
            startProxy: (_rt, refusal) => {
                expect(refusal()).toBeNull();
                stop = "now";
                const refused = refusal();
                return Promise.resolve(refused === null ? ok(undefined) : err(refused));
            },
        });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        const reasons: string[] = [];
        const routes = routesWith(
            {
                listSetupModels: (startProxy) =>
                    startProxy().then((started) => {
                        started.match(
                            () => undefined,
                            (reason) => reasons.push(reason),
                        );
                        return err(KEY_MISSING);
                    }),
            },
            heldBoot<unknown>({ ...WAITING, missing: ["models"] }).boot,
            service,
            { stopping: () => stop },
        );

        await routes.request("/models");

        expect(reasons).toEqual(["The setup changed during the listing. List the models again."]);
    });

    test("gives the models of the connection with their efforts and their release date", async () => {
        const routes = routesWith({
            listSetupModels: () =>
                Promise.resolve(
                    ok([
                        { id: "claude-opus-5-5", efforts: ["low", "high"], releasedAt: "2026-09-21T00:00:00.000Z" },
                        { id: "claude-opus-4-8", efforts: ["low"], releasedAt: null },
                    ]),
                ),
        });
        expect(await jsonBody(routes.request("/models"))).toEqual({
            models: [
                { id: "claude-opus-5-5", efforts: ["low", "high"], releasedAt: "2026-09-21T00:00:00.000Z" },
                { id: "claude-opus-4-8", efforts: ["low"], releasedAt: null },
            ],
        });
    });

    test("a listing that failed is `models: null` with the reason for a person, not an error", async () => {
        const request = { method: "GET", path: "/v1/models", status: null } as const;
        const routes = routesWith({ listSetupModels: () => Promise.resolve(err({ type: "timed_out", afterMs: 10_000, request })) });
        const response = await routes.request("/models");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ models: null, reason: "the model endpoint gave no answer within 10 s", request });
    });

    test("scenario: a proxy that cannot start — the answer gives the reason of the start", async () => {
        const routes = routesWith({ listSetupModels: () => Promise.resolve(err({ type: "proxy_not_started", detail: "Docker is not running." })) });
        expect(await jsonBody(routes.request("/models"))).toEqual({
            models: null,
            reason: "the model proxy does not run: Docker is not running.",
            request: null,
        });
    });

    test("scenario: a failure before the request gives request null", async () => {
        const routes = routesWith({ listSetupModels: () => Promise.resolve(err({ type: "key_missing" })) });
        expect(await jsonBody(routes.request("/models"))).toEqual({
            models: null,
            reason: "the server has no credential for the model endpoint",
            request: null,
        });
    });

    // Bun 1.4.0 checks the idle timeout on a tick of about 4 s, thus a 1 s timeout closes a quiet request within
    // about 4 s, and a handler of 5.5 s outlives it. The control routes pin the two sides: a quiet GET closes, and
    // a request with a body stays open, which is why only a route with no body calls `holdConnection`.
    test("over a real listener, a listing slower than the idle timeout of Bun.serve still gets its response", async () => {
        const slowMs = 5_500;
        const app = routesWith({
            listSetupModels: async () => {
                await Promise.sleep(slowMs);
                return ok([{ id: "claude-opus-4-8", efforts: ["low"], releasedAt: null }]);
            },
        });
        app.get("/quiet-control", async (c) => {
            await Promise.sleep(slowMs);
            return c.text("answered");
        });
        app.post("/body-control", async (c) => {
            await c.req.json();
            await Promise.sleep(slowMs);
            return c.text("answered");
        });
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, idleTimeout: 1, fetch: app.fetch });
        const outcome = (path: string, init?: RequestInit): Promise<string> =>
            fetch(`http://127.0.0.1:${present(server.port, "the port of the test server")}${path}`, init).then(
                async (response) => `${response.status} ${await response.text()}`,
                (cause: unknown) => `failed: ${describeCause(cause)}`,
            );
        try {
            const [models, quiet, withBody] = await Promise.all([outcome("/models"), outcome("/quiet-control"), outcome("/body-control", json("POST", {}))]);
            expect(models).toBe(`200 ${JSON.stringify({ models: [{ id: "claude-opus-4-8", efforts: ["low"], releasedAt: null }] })}`);
            expect(quiet).toContain("The socket connection was closed unexpectedly");
            expect(withBody).toBe("200 answered");
        } finally {
            await server.stop(true);
        }
    }, 15_000);
});

describe("the settings", () => {
    test("GET gives the server keys with the Postgres connection resolved and the embedding defaults (scenario: The settings give the model name)", async () => {
        const settings = await jsonBody(routesWith().request("/settings"));
        expect(settings).toMatchObject({
            telemetry: false,
            runtime: null,
            postgres: { host: "localhost", port: env.postgresPort, database: "inflexa", user: "inflexa", passwordSet: false },
            embedding: { mode: "off", apiKeySet: false },
            embeddingDefaults: {
                apiBaseUrl: "https://api.openai.com/v1",
                apiDimensions: 1536,
                localDimensions: 384,
                builtinModelPath: env.embeddingModelPath,
                builtinModelName: "bge-small-en-v1.5",
                builtinModelPublisher: "BAAI",
                builtinModelBytes: null,
            },
        });
    });

    test("scenario: the settings give the size of an installed model — the size of the file, and null with no file", async () => {
        assertTestSandbox(env.embeddingModelPath);
        mkdirSync(dirname(env.embeddingModelPath), { recursive: true });
        writeFileSync(env.embeddingModelPath, new Uint8Array(1234));
        onTestFinished(() => rmSync(env.embeddingModelPath, { force: true }));

        expect(await jsonBody(routesWith().request("/settings"))).toMatchObject({ embeddingDefaults: { builtinModelBytes: 1234 } });
        rmSync(env.embeddingModelPath);
        expect(await jsonBody(routesWith().request("/settings"))).toMatchObject({ embeddingDefaults: { builtinModelBytes: null } });
    });

    test("GET gives the data folder and the server log as absolute paths", async () => {
        const settings = settingsPaths.parse(await jsonBody(routesWith().request("/settings")));
        // The database file sits directly in the data folder, and the server log sits in the log folder.
        expect(settings.dataDir).toBe(dirname(env.dbPath));
        expect(settings.serverLogPath).toBe(env.serverLogPath);
        expect(dirname(settings.serverLogPath)).toBe(env.logDir);
        expect(["server.log", "server.dev.log"]).toContain(basename(settings.serverLogPath));
        expect(isAbsolute(settings.dataDir)).toBe(true);
        expect(isAbsolute(settings.serverLogPath)).toBe(true);
    });

    test("PATCH with a `dataDir` key saves the other keys and keeps the same `dataDir`", async () => {
        const response = await routesWith().request("/settings", json("PATCH", { telemetry: true, dataDir: "/tmp/x", serverLogPath: "/tmp/x/log" }));
        expect(response.status).toBe(200);
        const settings = await jsonBody(response);
        expect(settings).toMatchObject({ telemetry: true, dataDir: env.dataDir, serverLogPath: env.serverLogPath });
        expect(persistedConfig()).toMatchObject({ telemetry: true });
        expect(persistedConfig()).not.toHaveProperty("dataDir");
    });

    test("PATCH writes the keys it names, drops the Postgres fields at their defaults, and keeps the client keys", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, theme: "github-light" }));
        const response = await routesWith().request(
            "/settings",
            json("PATCH", {
                telemetry: true,
                postgres: { host: "localhost", port: 9999, database: "inflexa", user: "me", password: "inflexa" },
                embedding: { mode: "api-key", apiKey: "sk-1" },
            }),
        );

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toHaveProperty("telemetry", true);
        const config = persistedConfig();
        expect(config["theme"]).toBe("github-light");
        expect(config["postgres"]).toEqual({ port: 9999, user: "me" });
        expect(config["embedding"]).toEqual({ mode: "api-key", apiKey: "sk-1" });
    });

    test("PATCH keeps each of `telemetry`, `runtime`, and `embedding` that it does not name, and writes each one that it names", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: true, runtime: "docker", embedding: { mode: "local", modelPath: "/models/m.gguf" } }));

        const unnamed = await routesWith().request("/settings", json("PATCH", {}));
        expect(unnamed.status).toBe(200);
        const kept = persistedConfig();
        expect(Object.hasOwn(kept, "telemetry")).toBe(true);
        expect(kept["telemetry"]).toBe(true);
        expect(Object.hasOwn(kept, "runtime")).toBe(true);
        expect(kept["runtime"]).toBe("docker");
        expect(Object.hasOwn(kept, "embedding")).toBe(true);
        expect(kept["embedding"]).toEqual({ mode: "local", modelPath: "/models/m.gguf" });

        const named = await routesWith().request("/settings", json("PATCH", { telemetry: false, runtime: "podman", embedding: { mode: "off" } }));
        expect(named.status).toBe(200);
        const written = persistedConfig();
        expect(Object.hasOwn(written, "telemetry")).toBe(true);
        expect(written["telemetry"]).toBe(false);
        expect(Object.hasOwn(written, "runtime")).toBe(true);
        expect(written["runtime"]).toBe("podman");
        expect(Object.hasOwn(written, "embedding")).toBe(true);
        expect(written["embedding"]).toEqual({ mode: "off" });
    });

    test("PATCH with `runtime: null` clears the stored runtime and keeps the other keys", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: true, runtime: "docker" }));

        const response = await routesWith().request("/settings", json("PATCH", { runtime: null }));
        expect(response.status).toBe(200);
        const config = persistedConfig();
        expect(Object.hasOwn(config, "runtime")).toBe(false);
        expect(Object.hasOwn(config, "telemetry")).toBe(true);
        expect(config["telemetry"]).toBe(true);
    });

    test("GET sends no secret: the embedding API key and the Postgres password stay on the server", async () => {
        writeFileSync(
            env.configPath,
            JSON.stringify({ telemetry: false, postgres: { password: "pg-secret-1" }, embedding: { mode: "api-key", apiKey: "sk-secret-1" } }),
        );
        const body = await (await routesWith().request("/settings")).text();
        expect(["sk-secret-1", "pg-secret-1"].filter((secret) => body.includes(secret))).toEqual([]);
        expect(parsedJson(body, z.json())).toMatchObject({ postgres: { passwordSet: true }, embedding: { mode: "api-key", apiKeySet: true } });
    });

    test("PATCH with no password and an `api-key` block with no key keeps each stored secret", async () => {
        writeFileSync(
            env.configPath,
            JSON.stringify({ telemetry: false, postgres: { password: "pg-secret-1" }, embedding: { mode: "api-key", apiKey: "sk-secret-1" } }),
        );
        const response = await routesWith().request(
            "/settings",
            json("PATCH", {
                postgres: { host: "db.example", port: 9999, database: "inflexa", user: "inflexa" },
                embedding: { mode: "api-key", model: "text-embedding-3-large" },
            }),
        );

        expect(response.status).toBe(200);
        const config = persistedConfig();
        expect(config["postgres"]).toEqual({ host: "db.example", port: 9999, password: "pg-secret-1" });
        expect(config["embedding"]).toEqual({ mode: "api-key", apiKey: "sk-secret-1", model: "text-embedding-3-large" });
    });

    test("PATCH refuses an `api-key` block with no key when the config holds none, with 400", async () => {
        const response = await routesWith().request("/settings", json("PATCH", { embedding: { mode: "api-key" } }));
        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({ error: "validation_error", details: { fieldErrors: { embedding: [expect.any(String)] } } });
        expect(persistedConfig()["embedding"]).toBeUndefined();
    });

    test("scenario: the settings refuse a refused embedding host — PATCH answers 400 on the field, writes no config, and starts no boot", async () => {
        const held = heldBoot<unknown>(WAITING);
        const response = await routesWith({}, held.boot).request(
            "/settings",
            json("PATCH", { embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "http://169.254.169.254/v1" } }),
        );
        expect(await jsonBody(response)).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { embedding: [expect.stringContaining("link-local")] } },
        });
        expect(persistedConfig()["embedding"]).toBeUndefined();
        expect(held.starts()).toBe(0);
    });

    test("PATCH refuses an `api-key` base URL with no host, also when no name resolves, and writes no config", async () => {
        const unresolved = routesWith({ checkHost: (baseURL) => checkEndpointHost(baseURL, () => Promise.reject(new Error("getaddrinfo ENOTFOUND"))) });
        const response = await unresolved.request(
            "/settings",
            json("PATCH", { embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "localhost:11434/v1" } }),
        );
        expect(await jsonBody(response)).toMatchObject({
            error: "validation_error",
            details: { fieldErrors: { embedding: ["The base URL is not a URL with a host."] } },
        });
        expect(persistedConfig()["embedding"]).toBeUndefined();
    });

    test("PATCH saves an `api-key` base URL whose name does not resolve now, because the save sends no request", async () => {
        const unresolved = routesWith({ checkHost: (baseURL) => checkEndpointHost(baseURL, () => Promise.reject(new Error("getaddrinfo ENOTFOUND"))) });
        const response = await unresolved.request(
            "/settings",
            json("PATCH", { embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "https://embeddings.example.com/v1" } }),
        );
        expect(response.status).toBe(200);
        expect(persistedConfig()["embedding"]).toMatchObject({ mode: "api-key", baseURL: "https://embeddings.example.com/v1" });
    });

    test("PATCH reads the busy state after the lookup: a setup step that starts during it refuses the engine change with 409", async () => {
        let busy = false;
        const setup: MachineSetup = { ...idleSetup(), busy: () => busy, setupRun: () => null };
        const checkHost = (): Promise<Result<void, HostRefusal>> => {
            busy = true;
            return Promise.resolve(ok(undefined));
        };
        const response = await routesWith({ checkHost }, heldBoot<unknown>(WAITING).boot, setup).request(
            "/settings",
            json("PATCH", { runtime: "podman", embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "https://embeddings.example.com/v1" } }),
        );
        expect(response.status).toBe(409);
        expect(persistedConfig()["runtime"]).toBeUndefined();
    });

    test("PATCH accepts the default port of this channel, which the GET gives, and pins no port", async () => {
        const response = await routesWith().request(
            "/settings",
            json("PATCH", { postgres: { host: "localhost", port: env.postgresPort, database: "inflexa", user: "me" } }),
        );
        expect(response.status).toBe(200);
        expect(persistedConfig()["postgres"]).toEqual({ user: "me" });
    });

    test("PATCH refuses a password, a user, or a database with a NUL or a lone surrogate with 400 `validation_error`, and writes no config", async () => {
        const before = readFileSync(env.configPath, "utf8");
        const valid = { host: "localhost", port: env.postgresPort, database: "inflexa", user: "inflexa", password: "inflexa" };
        for (const field of ["password", "user", "database"] as const) {
            for (const value of ["a\u0000b", "\ud800"]) {
                const response = await routesWith().request("/settings", json("PATCH", { postgres: { ...valid, [field]: value } }));
                expect(response.status).toBe(400);
                const body = await errorBody(response);
                expect(body.error).toBe("validation_error");
                expect(JSON.stringify(body.details)).toContain(CONTAINER_ENV_VALUE_ERROR);
            }
        }
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("PATCH refuses a reserved Postgres port with 400", async () => {
        const response = await routesWith().request(
            "/settings",
            json("PATCH", { postgres: { host: "localhost", port: 8432, database: "inflexa", user: "inflexa", password: "inflexa" } }),
        );
        expect(response.status).toBe(400);
        expect(await jsonBody(response)).toMatchObject({ error: "validation_error" });
    });

    test("PATCH refuses the default of the other channel and the former production default with a message that lists each reserved port, and writes no config", async () => {
        const before = readFileSync(env.configPath, "utf8");
        for (const port of [28432, 8432]) {
            const response = await routesWith().request(
                "/settings",
                json("PATCH", { postgres: { host: "localhost", port, database: "inflexa", user: "inflexa", password: "inflexa" } }),
            );
            expect(response.status, String(port)).toBe(400);
            const body = await errorBody(response);
            expect(body.error).toBe("validation_error");
            expect(JSON.stringify(body.details)).toContain("A reserved default port (28432, 8434, 8432) cannot be pinned in config.json.");
        }
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });
});

describe("a settings change starts a boot attempt", () => {
    test("the built-in local embedder finishes the setup: the mode `local` with the `builtinModelPath` of the settings answers 200 and starts a boot attempt", async () => {
        const boot = heldBoot<unknown>(WAITING);
        const routes = routesWith({}, boot.boot);
        const builtinModelPath = z.object({ embeddingDefaults: z.object({ builtinModelPath: z.string() }) }).parse(await jsonBody(routes.request("/settings")))
            .embeddingDefaults.builtinModelPath;

        const response = await routes.request("/settings", json("PATCH", { embedding: { mode: "local", modelPath: builtinModelPath } }));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toMatchObject({ embedding: { mode: "local", modelPath: env.embeddingModelPath } });
        expect(persistedConfig()["embedding"]).toEqual({ mode: "local", modelPath: env.embeddingModelPath });
        expect(boot.starts()).toBe(1);
    });

    test("the mode `local` with no `modelPath` answers 400 `validation_error`, writes nothing, and starts no boot attempt", async () => {
        const boot = heldBoot<unknown>(WAITING);
        const response = await routesWith({}, boot.boot).request("/settings", json("PATCH", { embedding: { mode: "local" } }));

        expect(response.status).toBe(400);
        expect(await errorBody(response)).toMatchObject({ error: "validation_error", details: { fieldErrors: { embedding: [anyOf(String)] } } });
        expect(persistedConfig()["embedding"]).toBeUndefined();
        expect(boot.starts()).toBe(0);
    });

    test("a saved change starts one boot attempt, and the body is the saved settings", async () => {
        const boot = heldBoot<unknown>(WAITING);
        const response = await routesWith({}, boot.boot).request("/settings", json("PATCH", { telemetry: true }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toMatchObject({ telemetry: true });
        expect(boot.starts()).toBe(1);
    });

    test("a settings change after ready: the change is saved, and no boot attempt starts", async () => {
        let boots = 0;
        // The boot holder reads only the connection identity and the conversation model of the handle.
        const runtime: BootedRuntime = { conversation: { model: "m" }, connection: { provider: "anthropic", mode: "cliproxy" } };
        const holder = createServerBoot<BootedRuntime>(new Date(), {
            missingSetup: () => Promise.resolve([]),
            postgresJob: () => null,
            boot: () => {
                boots += 1;
                return Promise.resolve(ok(runtime));
            },
            now: () => new Date(),
            onReady: () => undefined,
            onSettle: () => undefined,
        });
        await holder.start();
        expect(holder.state().phase).toBe("ready");

        const response = await routesWith({}, holder).request("/settings", json("PATCH", { telemetry: true }));
        await holder.start();

        expect(response.status).toBe(200);
        expect(persistedConfig()).toMatchObject({ telemetry: true });
        expect(holder.state().phase).toBe("ready");
        expect(boots).toBe(1);
    });

    test("a refused change (400) starts no boot attempt", async () => {
        const boot = heldBoot<unknown>(WAITING);
        const routes = routesWith({}, boot.boot);
        for (const body of [
            { embedding: { mode: "api-key" } },
            { postgres: { host: "localhost", port: 8432, database: "inflexa", user: "inflexa" } },
            { telemetry: "yes" },
        ]) {
            const response = await routes.request("/settings", json("PATCH", body));
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
        expect(boot.starts()).toBe(0);
    });

    test("a change that the server cannot write (500) starts no boot attempt, and the config stays as it was", async () => {
        writeFileSync(env.configPath, "{ not json");
        const boot = heldBoot<unknown>(WAITING);

        const response = await routesWith({}, boot.boot).request("/settings", json("PATCH", { telemetry: true }));

        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(readFileSync(env.configPath, "utf8")).toBe("{ not json");
        expect(boot.starts()).toBe(0);
    });
});

/** A Postgres connection that a settings change can save: no reserved port, no default port. */
const POSTGRES = { host: "localhost", port: 9999, database: "inflexa", user: "me", password: "inflexa" };

// A setup step that runs uses the engine and the Postgres settings: a change of either one under it would split the step.
describe("a settings change during a setup step", () => {
    const BUSY = { error: "conflict" as const, message: "A setup step runs: an engine selection, a Postgres job, or a start of the proxy. Wait for its end." };

    type RunningStep = { readonly service: SetupService; end(): Promise<void> };

    /** A setup service whose engine selection runs until `end`. */
    async function engineSelection(): Promise<RunningStep> {
        const held = heldEngineSelection();
        const selection = held.service.selectEngine("podman");
        await held.called;
        return {
            service: held.service,
            end: async () => {
                held.end();
                await awaitOk(selection);
            },
        };
    }

    /** A setup service whose Postgres job runs until `end`. */
    async function postgresJob(): Promise<RunningStep> {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const stack = heldPostgresStack();
        world.stack = stack.stack;
        // Not `awaitOk`: the ok value is the promise of the job, and an async return would wait for the end of the job.
        const job = (await service.startPostgres({}))._unsafeUnwrap();
        await stack.called;
        return {
            service,
            end: async () => {
                stack.end(null);
                expect(await job).toBe(true);
            },
        };
    }

    const STEPS = [
        ["an engine selection", engineSelection],
        ["a Postgres job", postgresJob],
    ] as const;

    test.each(STEPS)(
        "during %s, a change of `runtime` or `postgres` answers 409 `conflict`, writes nothing, and starts no boot attempt",
        async (_step, start) => {
            const step = await start();
            expect(step.service.busy()).toBe(true);
            const before = readFileSync(env.configPath, "utf8");
            const boot = heldBoot<unknown>(WAITING);
            const routes = routesWith({}, boot.boot, step.service);

            for (const body of [
                { runtime: "podman" },
                { runtime: null },
                { postgres: POSTGRES },
                { runtime: "podman", telemetry: true, embedding: { mode: "off" } },
            ]) {
                const response = await routes.request("/settings", json("PATCH", body));
                expect(response.status).toBe(409);
                expect(await errorBody(response)).toEqual(BUSY);
            }

            expect(readFileSync(env.configPath, "utf8")).toBe(before);
            expect(boot.starts()).toBe(0);
            await step.end();
        },
    );

    test.each(STEPS)("during %s, a change of only `embedding` or `telemetry` answers 200, is written, and starts a boot attempt", async (_step, start) => {
        const step = await start();
        const boot = heldBoot<unknown>(WAITING);
        const routes = routesWith({}, boot.boot, step.service);

        expect((await routes.request("/settings", json("PATCH", { telemetry: true }))).status).toBe(200);
        expect((await routes.request("/settings", json("PATCH", { embedding: { mode: "off" } }))).status).toBe(200);

        expect(persistedConfig()).toMatchObject({ telemetry: true, embedding: { mode: "off" } });
        expect(boot.starts()).toBe(2);
        await step.end();
    });

    test.each(STEPS)("after the end of %s, a change of `runtime` and `postgres` answers 200", async (_step, start) => {
        const step = await start();
        await step.end();
        expect(step.service.busy()).toBe(false);

        const response = await routesWith({}, heldBoot<unknown>(WAITING).boot, step.service).request(
            "/settings",
            json("PATCH", { runtime: "podman", postgres: POSTGRES }),
        );

        expect(response.status).toBe(200);
        expect(persistedConfig()).toMatchObject({ runtime: "podman", postgres: { port: 9999, user: "me" } });
    });
});

// The boot reads the engine selection, the Postgres settings, the embedding backend, and the model of each agent: a change
// of one of them during the boot would not reach the boot, or would split it.
describe("a settings change while the server boots", () => {
    const IDENTITY = { version: "0.0.0-test", apiVersion: API_VERSION, startedAt: "2026-12-10T08:00:00.000Z" } as const;
    const STARTING: ServerBootState = { ...IDENTITY, phase: "starting", boot: { attemptStartedAt: IDENTITY.startedAt, step: null, done: [] } };
    const FAILED: ServerBootState = {
        ...IDENTITY,
        phase: "failed",
        bootError: { code: "infra_unready", message: "The engine does not answer.", detailLines: [] },
        attemptStartedAt: IDENTITY.startedAt,
        failedAt: IDENTITY.startedAt,
        failedStep: "container_engine",
    };
    const READY: ServerBootState = { ...IDENTITY, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "m" } };
    const BOOTING = {
        error: "conflict" as const,
        message: "The engine, the Postgres, and the embedding settings cannot change while the server boots. Try again when the boot ends.",
    };

    test("scenario: a change of a setting that the boot reads, while the server boots — `runtime`, `postgres`, or `embedding` answers 409 `conflict`, and the config does not change", async () => {
        const before = readFileSync(env.configPath, "utf8");
        const boot = heldBoot<unknown>(STARTING);
        const routes = routesWith({}, boot.boot);

        for (const body of [
            { runtime: "podman" },
            { runtime: null },
            { postgres: POSTGRES },
            { embedding: { mode: "off" } },
            { telemetry: true, embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "https://embeddings.example.com/v1" } },
        ]) {
            const response = await routes.request("/settings", json("PATCH", body));
            expect(response.status).toBe(409);
            expect(await errorBody(response)).toEqual(BOOTING);
        }

        expect(readFileSync(env.configPath, "utf8")).toBe(before);
        expect(boot.starts()).toBe(0);
    });

    test("scenario: a boot that starts during the host lookup refuses the change with 409", async () => {
        let state: ServerBootState = WAITING;
        const boot: Pick<ServerBoot<unknown>, "start" | "state"> = { state: () => state, start: () => Promise.resolve() };
        const checkHost = (): Promise<Result<void, HostRefusal>> => {
            state = STARTING;
            return Promise.resolve(ok(undefined));
        };

        const response = await routesWith({ checkHost }, boot).request(
            "/settings",
            json("PATCH", { embedding: { mode: "api-key", apiKey: "sk-1", baseURL: "https://embeddings.example.com/v1" } }),
        );

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual(BOOTING);
        expect(persistedConfig()["embedding"]).toBeUndefined();
    });

    const AGENTS_BOOTING = {
        error: "conflict" as const,
        message: "The model of an agent cannot change while the server boots. Try again when the boot ends.",
    };

    test("scenario: an agent model change while the server boots — PUT /agents/:role answers 409 `conflict`, and the config does not change", async () => {
        const before = readFileSync(env.configPath, "utf8");
        const response = await routesWith({ validateModel: () => Promise.resolve("served") }, heldBoot<unknown>(STARTING).boot).request(
            "/agents/sandbox",
            json("PUT", { model: "claude-haiku-4-5", effort: "low" }),
        );

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual(AGENTS_BOOTING);
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: a boot that starts during the model check refuses the agent model change with 409", async () => {
        let state: ServerBootState = WAITING;
        const boot: Pick<ServerBoot<unknown>, "start" | "state"> = { state: () => state, start: () => Promise.resolve() };
        const validateModel = (): Promise<"served"> => {
            state = STARTING;
            return Promise.resolve("served");
        };

        const response = await routesWith({ validateModel }, boot).request("/agents/sandbox", json("PUT", { model: "claude-haiku-4-5", effort: "low" }));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual(AGENTS_BOOTING);
        expect(persistedConfig()["models"]).toBeUndefined();
    });

    test("scenario: a change while a setup run writes the settings — PATCH /settings and PUT /agents/:role answer 409 `conflict`, and the config does not change", async () => {
        const before = readFileSync(env.configPath, "utf8");
        const setup: MachineSetup = { ...idleSetup(), busy: () => false, setupRun: () => 4242 };
        const routes = routesWith({ validateModel: () => Promise.resolve("served") }, heldBoot<unknown>(WAITING).boot, setup);

        for (const [path, init] of [
            ["/settings", json("PATCH", { runtime: "podman" })],
            ["/settings", json("PATCH", { embedding: { mode: "off" } })],
            ["/agents/sandbox", json("PUT", { model: "claude-haiku-4-5", effort: "low" })],
        ] as const) {
            const response = await routes.request(path, init);
            expect(response.status).toBe(409);
            expect(await errorBody(response)).toEqual({ error: "conflict", message: SETUP_RUN_CONFLICT });
        }
        expect(readFileSync(env.configPath, "utf8")).toBe(before);
    });

    test("scenario: telemetry while the server boots — `telemetry` answers 200 and is saved", async () => {
        const response = await routesWith({}, heldBoot<unknown>(STARTING).boot).request("/settings", json("PATCH", { telemetry: true }));

        expect(response.status).toBe(200);
        expect(persistedConfig()).toMatchObject({ telemetry: true });
    });

    test.each([
        ["failed", FAILED],
        ["ready", READY],
    ] as const)("scenario: an engine change after the boot ends — in `%s`, `runtime` answers 200 and is saved", async (_phase, state) => {
        const response = await routesWith({}, heldBoot<unknown>(state).boot).request("/settings", json("PATCH", { runtime: "podman" }));

        expect(response.status).toBe(200);
        expect(persistedConfig()["runtime"]).toBe("podman");
    });
});

describe("GET /api/v1/embedding-models", () => {
    test("the production routes check the host with the policy", async () => {
        expect((await DEFAULT_MACHINE_ROUTE_OPTS.checkHost("http://169.254.169.254/v1"))._unsafeUnwrapErr().reason).toContain("link-local");
        expect((await DEFAULT_MACHINE_ROUTE_OPTS.checkHost("http://127.0.0.1:11434/v1")).isOk()).toBe(true);
    });

    test("lists the models of the endpoint with the key of the header", async () => {
        const seen: string[] = [];
        const routes = routesWith({
            listEmbeddingModels: (baseUrl, apiKey) => {
                seen.push(`${baseUrl} ${apiKey}`);
                return Promise.resolve(ok(["text-embedding-3-small"]));
            },
        });
        const response = await routes.request(`/embedding-models?baseUrl=${encodeURIComponent("https://e.example/v1")}`, {
            headers: { [EMBEDDING_API_KEY_HEADER]: "sk-1" },
        });
        expect(await jsonBody(response)).toEqual({ models: ["text-embedding-3-small"] });
        expect(seen).toEqual(["https://e.example/v1 sk-1"]);
    });

    test("a listing failure is `models: null` with the reason, and a request with no key is 400", async () => {
        const routes = routesWith({ listEmbeddingModels: () => Promise.resolve(err({ type: "http_error", status: 401 })) });
        const failed = await routes.request("/embedding-models", { headers: { [EMBEDDING_API_KEY_HEADER]: "sk-1" } });
        expect(await jsonBody(failed)).toEqual({ models: null, reason: "http_error" });
        expect((await routes.request("/embedding-models")).status).toBe(400);
    });

    test("scenario: the embedding listing refuses a refused address — 400 validation_error, and no listing", async () => {
        const routes = routesWith({
            listEmbeddingModels: () => Promise.reject(new Error("the listing must not run")),
            checkHost: (baseURL) => checkEndpointHost(baseURL, () => Promise.resolve(["169.254.169.254"])),
        });
        const response = await routes.request(`/embedding-models?baseUrl=${encodeURIComponent("https://embeddings.example.com/v1")}`, {
            headers: { [EMBEDDING_API_KEY_HEADER]: "sk-1" },
        });
        expect(await errorBody(response)).toEqual({
            error: "validation_error",
            message:
                "The host embeddings.example.com resolves to 169.254.169.254, which is a link-local address. " +
                "The server sends no request to a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address.",
            details: {
                formErrors: [],
                fieldErrors: {
                    baseUrl: [
                        "The host embeddings.example.com resolves to 169.254.169.254, which is a link-local address. " +
                            "The server sends no request to a link-local, unspecified, multicast, broadcast, reserved, or cloud metadata address.",
                    ],
                },
            },
        });
    });

    test("scenario: a redirect of the embedding listing is not followed — the real listing sends no request to the target of the redirect, and answers models: null", async () => {
        const target: string[] = [];
        const other = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: (request) => {
                target.push(request.url);
                return Response.json({ data: [{ id: "embed-1" }] });
            },
        });
        const endpoint = Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch: () => new Response(null, { status: 302, headers: { Location: `http://127.0.0.1:${String(other.port)}/v1/models` } }),
        });
        onTestFinished(async () => {
            await endpoint.stop(true);
            await other.stop(true);
        });
        const response = await routesWith().request(`/embedding-models?baseUrl=${encodeURIComponent(`http://127.0.0.1:${String(endpoint.port)}/v1`)}`, {
            headers: { [EMBEDDING_API_KEY_HEADER]: "sk-1" },
        });
        expect(await jsonBody(response)).toEqual({ models: null, reason: "http_error" });
        expect(target).toEqual([]);
    });
});

describe("GET /api/v1/sandbox", () => {
    test("gives the replaced read of the machine as it is", async () => {
        const machine: MachineSandboxReadiness = {
            image: { state: "absent", image: "ghcr.io/inflexa-ai/sandbox-base:latest" },
            store: "installed",
            catalogFarmPresent: false,
            downloadBytes: { image: null, store: null },
        };
        const response = await routesWith({ sandboxReadiness: () => Promise.resolve(machine) }).request("/sandbox");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual(machine);
    });

    test("an engine that does not answer is a 200 body with `image.state` `engine_error`", async () => {
        const machine: MachineSandboxReadiness = {
            image: { state: "engine_error", image: "sandbox:dev", message: "The container engine is not reachable (boom)." },
            store: "missing",
            catalogFarmPresent: false,
            downloadBytes: { image: null, store: null },
        };
        const response = await routesWith({ sandboxReadiness: () => Promise.resolve(machine) }).request("/sandbox");
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toHaveProperty("image", machine.image);
    });
});

describe("POST /api/v1/open-directory", () => {
    const homes: string[] = [];

    /** The routes with an opener that records each target, so no test starts a real opener. */
    function opener(failure: OpenExternalError | null = null): { routes: ReturnType<typeof machineRoutes>; opened: string[] } {
        const opened: string[] = [];
        const routes = routesWith({
            openExternal: (target) => {
                opened.push(target);
                return failure === null ? ok(undefined) : err(failure);
            },
        });
        return { routes, opened };
    }

    async function seedAnalysis(): Promise<{ id: string; home: string }> {
        const home = mkdtempSync(join(tmpdir(), "inflexa-open-"));
        homes.push(home);
        const anchorId = randomUUIDv7();
        (await writeMarker(home, anchorId))._unsafeUnwrap();
        insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        const analysis = insertAnalysis({
            id: randomUUIDv7(),
            createdAt: 1,
            updatedAt: 1,
            name: asStr256("Alpha"),
            slug: "alpha",
            anchorId,
            projectId: null,
        })._unsafeUnwrap();
        return { id: analysis.id, home };
    }

    /** A second tracked folder, so an anchored input reference has a live anchor outside the analysis home. */
    async function seedInputAnchor(): Promise<{ anchorId: string; home: string }> {
        const home = mkdtempSync(join(tmpdir(), "inflexa-open-input-"));
        homes.push(home);
        const anchorId = randomUUIDv7();
        (await writeMarker(home, anchorId))._unsafeUnwrap();
        insertAnchor({ id: anchorId, createdAt: 1, updatedAt: 1, cachedPath: home, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
        return { anchorId, home };
    }

    beforeEach(() => {
        freshDb();
    });

    afterEach(() => {
        for (const home of homes) rmSync(home, { recursive: true, force: true });
        homes.length = 0;
        assertTestSandbox(env.refsDir);
        assertTestSandbox(env.packageStoreDir);
        assertTestSandbox(env.logDir);
        rmSync(env.refsDir, { recursive: true, force: true });
        rmSync(env.packageStoreDir, { recursive: true, force: true });
        rmSync(env.logDir, { recursive: true, force: true });
        mkdirSync(env.logDir, { recursive: true });
    });

    test("`data_dir` opens the data folder and answers `opened: true`", async () => {
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "data_dir" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([env.dataDir]);
    });

    test("`output_dir` for an analysis with no output folder makes the folder, opens it, and answers `opened: true`", async () => {
        const { id, home } = await seedAnalysis();
        const folder = join(home, defaultOutputSubdir("alpha"));
        expect(existsSync(folder)).toBe(false);

        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: id }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(existsSync(folder)).toBe(true);
        expect(opened).toEqual([folder]);
    });

    test("a file at the output folder is 409 `conflict`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        // `locateOrEnsureOutputDir` hands back a file at the path, thus only the directories-only guard refuses it.
        const folder = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(dirname(folder), { recursive: true });
        writeFileSync(folder, "not a folder");
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: id }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("`output_dir` with no `analysisId` is 400 `validation_error`, and opens nothing", async () => {
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir" }));
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toHaveProperty("error", "validation_error");
        expect(opened).toEqual([]);
    });

    test("a path in place of a target is 400 `validation_error`, and opens nothing", async () => {
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "/etc" }));
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toHaveProperty("error", "validation_error");
        expect(opened).toEqual([]);
    });

    test("an unknown `analysisId` is 404 `not_found`, and opens nothing", async () => {
        await seedAnalysis();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: "nope" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a name of an analysis in place of its id is 404 `not_found`, and opens nothing", async () => {
        await seedAnalysis();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: "Alpha" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("an analysis whose anchor folder was deleted is 409 `conflict`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        rmSync(home, { recursive: true, force: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: id }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a make of the output folder that fails is 500 `internal_error`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        // A file where the `analyses` folder belongs makes the `mkdir -p` of the output folder fail.
        writeFileSync(join(home, ".inflexa", "analyses"), "not a folder");
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "output_dir", analysisId: id }));
        expect(response.status).toBe(500);
        expect(await errorBody(response)).toHaveProperty("error", "internal_error");
        expect(opened).toEqual([]);
    });

    test("a path or a URL in the body is never read: the opener gets only the data folder", async () => {
        const { routes, opened } = opener();
        for (const extra of [{ path: "/etc" }, { url: "https://example.com" }]) {
            const response = await routes.request("/open-directory", json("POST", { target: "data_dir", ...extra }));
            expect(response.status).toBe(200);
        }
        expect(opened).toEqual([env.dataDir, env.dataDir]);
    });

    test("an opener that fails is 200 `opened: false`", async () => {
        const { routes, opened } = opener({ type: "open_failed", code: "ENOENT", cause: new Error("no opener") });
        const response = await routes.request("/open-directory", json("POST", { target: "data_dir" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: false });
        expect(opened).toEqual([env.dataDir]);
    });

    test("a body that is not JSON is 400 `invalid_json`, and opens nothing", async () => {
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{" });
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toHaveProperty("error", "invalid_json");
        expect(opened).toEqual([]);
    });

    test("`workspace` opens the folder of a run and answers `opened: true`", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(join(wsRoot, "runs", "r1"), { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "runs/r1" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([join(wsRoot, "runs", "r1")]);
    });

    test("a `workspace` path of `.` names the workspace root", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(wsRoot, { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "." }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([wsRoot]);
    });

    test("a nested `workspace` path to the output folder of a step opens and answers `opened: true`", async () => {
        const { id, home } = await seedAnalysis();
        const stepOutput = join(home, defaultOutputSubdir("alpha"), "runs", "r1", "s1", "output");
        mkdirSync(stepOutput, { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "runs/r1/s1/output" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([stepOutput]);
    });

    test("a `workspace` path with a `..` segment is 400 `validation_error`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "../elsewhere" }));
        expect(response.status).toBe(400);
        expect(await errorBody(response)).toHaveProperty("error", "validation_error");
        expect(opened).toEqual([]);
    });

    test("a `workspace` path that escapes through a symbolic link is 404 `not_found`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(wsRoot, { recursive: true });
        symlinkSync(tmpdir(), join(wsRoot, "escape"));
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "escape" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a `workspace` path that bottoms out in a symbolic-link loop is 404 `not_found`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(wsRoot, { recursive: true });
        symlinkSync("loop", join(wsRoot, "loop"));
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "loop" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a `workspace` path that names nothing on disk is 404 `not_found`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(join(wsRoot, "runs"), { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "runs/r9" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a `workspace` path that names a file is 409 `conflict`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        const wsRoot = join(home, defaultOutputSubdir("alpha"));
        mkdirSync(join(wsRoot, "runs", "r1"), { recursive: true });
        writeFileSync(join(wsRoot, "runs", "r1", "synthesis.json"), "{}");
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "runs/r1/synthesis.json" }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a `workspace` whose anchor folder is gone is 409 `conflict`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        mkdirSync(join(home, "runs", "r1"), { recursive: true });
        rmSync(home, { recursive: true, force: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: id, path: "runs/r1" }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a `workspace` target with a name of an analysis in place of its id is 404 `not_found`", async () => {
        const { home } = await seedAnalysis();
        mkdirSync(join(home, defaultOutputSubdir("alpha"), "runs", "r1"), { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "workspace", analysisId: "Alpha", path: "runs/r1" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a well-formed `analysisId` of no analysis is 404 `not_found` for `workspace` and for `input`, and opens nothing", async () => {
        await seedAnalysis();
        const unknownId = randomUUIDv7();
        const { routes, opened } = opener();
        for (const body of [
            { target: "workspace", analysisId: unknownId, path: "runs/r1" },
            { target: "input", analysisId: unknownId, path: "/datasets", anchorId: null },
        ]) {
            const response = await routes.request("/open-directory", json("POST", body));
            expect(response.status).toBe(404);
            expect(await errorBody(response)).toHaveProperty("error", "not_found");
        }
        expect(opened).toEqual([]);
    });

    test("`input` opens the folder of a registered input and answers `opened: true`", async () => {
        const { id } = await seedAnalysis();
        const input = await seedInputAnchor();
        mkdirSync(join(input.home, "data"));
        insertAnalysisInput({ path: "data", isDir: true, analysisId: id, anchorId: input.anchorId })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "data", anchorId: input.anchorId }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([join(input.home, "data")]);
    });

    test("an unanchored registered directory input opens its absolute path and answers `opened: true`", async () => {
        const { id, home } = await seedAnalysis();
        const dataset = join(home, "datasets");
        mkdirSync(dataset, { recursive: true });
        insertAnalysisInput({ path: dataset, isDir: true, analysisId: id, anchorId: null })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: dataset, anchorId: null }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([dataset]);
    });

    test("a registered input whose reference is a file is 409 `conflict` without a disk probe, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        // The reference names nothing on disk: a disk probe would answer 404, the record alone answers 409.
        const ref = join(home, "never-on-disk");
        insertAnalysisInput({ path: ref, isDir: false, analysisId: id, anchorId: null })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: ref, anchorId: null }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a registered folder input whose path holds a file now is 409 `conflict`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const input = await seedInputAnchor();
        writeFileSync(join(input.home, "data"), "was a folder");
        insertAnalysisInput({ path: "data", isDir: true, analysisId: id, anchorId: input.anchorId })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "data", anchorId: input.anchorId }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("an input reference with a wrong anchor is 404 `not_found`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const input = await seedInputAnchor();
        mkdirSync(join(input.home, "data"));
        insertAnalysisInput({ path: "data", isDir: true, analysisId: id, anchorId: input.anchorId })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "data", anchorId: randomUUIDv7() }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("an input reference that matches no registered input is 404 `not_found`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "/not/registered", anchorId: null }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a registered input whose anchor folder is gone is 409 `conflict`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const input = await seedInputAnchor();
        mkdirSync(join(input.home, "data"));
        insertAnalysisInput({ path: "data", isDir: true, analysisId: id, anchorId: input.anchorId })._unsafeUnwrap();
        rmSync(input.home, { recursive: true, force: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "data", anchorId: input.anchorId }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a registered input whose folder is missing on disk is 404 `not_found`, and opens nothing", async () => {
        const { id } = await seedAnalysis();
        const input = await seedInputAnchor();
        insertAnalysisInput({ path: "data", isDir: true, analysisId: id, anchorId: input.anchorId })._unsafeUnwrap();
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "input", analysisId: id, path: "data", anchorId: input.anchorId }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("`logs_dir` opens the log folder and answers `opened: true`", async () => {
        mkdirSync(env.logDir, { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "logs_dir" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([env.logDir]);
    });

    test("an absent log folder is 404 `not_found`, and opens nothing", async () => {
        rmSync(env.logDir, { recursive: true, force: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "logs_dir" }));
        expect(response.status).toBe(404);
        expect(await errorBody(response)).toHaveProperty("error", "not_found");
        expect(opened).toEqual([]);
    });

    test("a file where the log folder belongs is 409 `conflict`, and opens nothing", async () => {
        rmSync(env.logDir, { recursive: true, force: true });
        writeFileSync(env.logDir, "not a folder");
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "logs_dir" }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("`reference_store` makes the absent folder, opens it, and answers `opened: true`", async () => {
        rmSync(env.refsDir, { recursive: true, force: true });
        expect(existsSync(env.refsDir)).toBe(false);
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "reference_store" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(existsSync(env.refsDir)).toBe(true);
        expect(opened).toEqual([env.refsDir]);
    });

    test("`reference_store` opens the folder of `refs.dir`", async () => {
        const store = mkdtempSync(join(tmpdir(), "inflexa-refs-"));
        homes.push(store);
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, refs: { dir: store } }));
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "reference_store" }));
        expect(response.status).toBe(200);
        expect(opened).toEqual([store]);
        expect(existsSync(env.refsDir)).toBe(false);
    });

    test("a relative `refs.dir` is 409 `conflict` that names the key, and opens nothing", async () => {
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, refs: { dir: "refs" } }));
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "reference_store" }));
        expect(response.status).toBe(409);
        const body = await errorBody(response);
        expect(body).toHaveProperty("error", "conflict");
        expect(body).toHaveProperty("message", expect.stringContaining("`refs.dir`"));
        expect(opened).toEqual([]);
    });

    test("`package_store` opens the store folder and answers `opened: true`", async () => {
        mkdirSync(env.packageStoreDir, { recursive: true });
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "package_store" }));
        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({ opened: true });
        expect(opened).toEqual([env.packageStoreDir]);
    });

    test("a file where the package store belongs is 409 `conflict`, and opens nothing", async () => {
        writeFileSync(env.packageStoreDir, "not a folder");
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "package_store" }));
        expect(response.status).toBe(409);
        expect(await errorBody(response)).toHaveProperty("error", "conflict");
        expect(opened).toEqual([]);
    });

    test("a make of the reference store that fails is 500 `internal_error`, and opens nothing", async () => {
        // A dangling symlink where the folder belongs: `pathExists` reads it as absent, and the make fails.
        symlinkSync(join(env.dataDir, "nowhere"), env.refsDir);
        const { routes, opened } = opener();
        const response = await routes.request("/open-directory", json("POST", { target: "reference_store" }));
        expect(response.status).toBe(500);
        expect(await errorBody(response)).toHaveProperty("error", "internal_error");
        expect(opened).toEqual([]);
    });

    test("a stat of the folder that fails for a reason other than absence is 500 `internal_error`, and opens nothing", async () => {
        const { id, home } = await seedAnalysis();
        const sealed = join(home, "sealed");
        mkdirSync(join(sealed, "dataset"), { recursive: true });
        insertAnalysisInput({ path: join(sealed, "dataset"), isDir: true, analysisId: id, anchorId: null })._unsafeUnwrap();
        // No search permission on the parent: the `stat` of the folder fails with EACCES, not an absent code.
        chmodSync(sealed, 0o000);
        const { routes, opened } = opener();
        try {
            const response = await routes.request(
                "/open-directory",
                json("POST", { target: "input", analysisId: id, path: join(sealed, "dataset"), anchorId: null }),
            );
            expect(response.status).toBe(500);
            expect(await errorBody(response)).toHaveProperty("error", "internal_error");
        } finally {
            chmodSync(sealed, 0o755);
        }
        expect(opened).toEqual([]);
    });
});
