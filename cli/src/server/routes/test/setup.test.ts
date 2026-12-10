import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { MachineSandboxReadiness } from "../../../api/machine.ts";
import { API_VERSION, type ServerBootError, type ServerBootState } from "../../../api/server.ts";
import { env, reservedPostgresPorts } from "../../../lib/env.ts";
import { EngineNotReadyError, runtimes } from "../../../lib/container.ts";
import { acquireInstanceLock, releaseInstanceLock, SETUP_RUN_LOCK_KEY } from "../../../lib/lock.ts";
import { present } from "../../../lib/present.ts";
import { CONTAINER_ENV_VALUE_ERROR, reservedPortProblem } from "../../../modules/infra/setup_answers.ts";
import { createLicenseGate, type LicenseGate } from "../../../modules/license/gate.ts";
import { fakeHttp, fakeSignIn, json, testGateOpts, type FakeHttp, type FakeSignIn } from "../../../test_support/license.ts";
import { anyOf } from "../../../test_support/matchers.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { heldBoot, idleLifecycle } from "../../../test_support/server.ts";
import { until } from "../../../test_support/until.ts";
import { errorBody, jsonBody } from "../../../test_support/response_body.ts";
import {
    EMBEDDING_LOCAL,
    EMBEDDING_OFF,
    heldEngineSelection,
    heldPostgresStack,
    setupMachine,
    TEST_POSTGRES_SETTINGS,
    type SetupWorld,
} from "../../../test_support/setup.ts";
import { createServerBoot, type BootedRuntime, type ServerBoot } from "../../boot.ts";
import * as sandboxGate from "../../sandbox_gate.ts";
import { DEFAULT_SETUP_SERVICE_OPTS, SETUP_RUN_CONFLICT, watchSetupRun, type SetupService } from "../../setup.ts";
import { DEFAULT_SETUP_CONNECTION_ROUTE_OPTS, setupConnectionRoutes } from "../setup_connection.ts";
import { setupRoutes } from "../setup.ts";

const identity = { version: "0.0.0-test", apiVersion: API_VERSION, startedAt: "2026-12-07T08:00:00.000Z" } as const;
const SETUP_REQUIRED: ServerBootState = { ...identity, phase: "setup_required", missing: ["engine", "postgres", "connection"], postgresJob: null };
const STARTING: ServerBootState = { ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } };
const READY: ServerBootState = { ...identity, phase: "ready", connection: { provider: "anthropic", mode: "cliproxy", model: "claude-test" } };
const FAILED: ServerBootState = {
    ...identity,
    phase: "failed",
    bootError: { code: "infra_unready", message: "start Postgres", detailLines: [] },
    attemptStartedAt: identity.startedAt,
    failedAt: identity.startedAt,
    failedStep: null,
};

const IMAGES: MachineSandboxReadiness = {
    image: { state: "absent", image: "ghcr.io/inflexa-ai/sandbox-base:latest" },
    store: "missing",
    catalogFarmPresent: false,
    downloadBytes: { image: null, store: null },
};

/** A license gate that no route activated, with the fake Nexus and the fake sign-in that it would ask. */
function idleGate(): { gate: LicenseGate; http: FakeHttp; signIn: FakeSignIn } {
    const http = fakeHttp(() => json({ licensed: true }));
    const signIn = fakeSignIn();
    const gate = createLicenseGate({ hasSessions: () => false, endSessions: () => undefined }, testGateOpts({ http, guiDir: env.guiDir, signIn }));
    return { gate, http, signIn };
}

/** The sign-in providers of the setup status, in the order of the setup choice: Claude first. */
const SIGN_IN_PROVIDERS = [
    { id: "claude", label: "Claude", account: "Anthropic account" },
    { id: "openai", label: "OpenAI", account: "ChatGPT account" },
];

/** The setup routes over `boot` and `service`, with an idle license gate. */
function routesWith(boot: ServerBoot<unknown>, service: SetupService): ReturnType<typeof setupRoutes> {
    return setupRoutes(boot, service, idleGate().gate);
}

function put(runtime: unknown): RequestInit {
    return { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ runtime }) };
}

function post(body?: unknown): RequestInit {
    return body === undefined ? { method: "POST" } : { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) };
}

/** A machine with Docker selected and answering, and no finished Postgres steps: the Postgres step can run. */
function engineSelected(): { world: SetupWorld; service: SetupService } {
    const machine = setupMachine();
    machine.world.selected = runtimes.docker;
    return machine;
}

let readiness: ReturnType<typeof spyOn<typeof sandboxGate, "readMachineSandboxReadiness">>;

beforeEach(() => {
    // The real read inspects the sandbox image through the container engine. The setup status gives its body whole.
    readiness = spyOn(sandboxGate, "readMachineSandboxReadiness").mockImplementation(() => Promise.resolve(IMAGES));
});

afterEach(() => {
    readiness.mockRestore();
});

describe("GET /api/v1/setup", () => {
    test("the status of a fresh machine: no engine selected, each engine probed, no finished Postgres steps, no connection, and no license (scenario: The status of a fresh machine)", async () => {
        const { world, service } = setupMachine({
            probeEngine: (rt) => Promise.resolve(rt.id === "docker" ? ok(undefined) : err(new EngineNotReadyError(rt.notFoundHint, "not_installed"))),
        });
        const response = await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/");

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            engine: {
                selected: null,
                ready: false,
                engines: [
                    { id: "docker", label: runtimes.docker.label, ready: true, reason: null, message: null },
                    {
                        id: "podman",
                        label: runtimes.podman.label,
                        ready: false,
                        reason: "not_installed",
                        message: runtimes.podman.notFoundHint,
                    },
                ],
            },
            postgres: { provisioned: false, settings: TEST_POSTGRES_SETTINGS, job: null },
            connection: { mode: "cliproxy", provider: "anthropic", ready: false, signIn: "claude", email: null },
            embedding: EMBEDDING_OFF,
            signInProviders: SIGN_IN_PROVIDERS,
            images: IMAGES,
            license: null,
        });
        // The read writes nothing.
        expect(world.selections).toEqual([]);
        expect(world.saves).toEqual([]);
        expect(world.stackCalls).toEqual([]);
    });

    test("scenario: the status names the sign-in providers — each id in the order of the setup choice, and the sign-in route accepts each id", async () => {
        const { service } = setupMachine();
        const status = z
            .object({ signInProviders: z.array(z.object({ id: z.string(), label: z.string(), account: z.string() })) })
            .parse(await jsonBody(routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/")));
        const signIn = setupConnectionRoutes(heldBoot<unknown>(SETUP_REQUIRED).boot, service, idleLifecycle(), {
            ...DEFAULT_SETUP_CONNECTION_ROUTE_OPTS,
            engine: () => Promise.resolve(err("No container engine is selected. Select an engine first.")),
            onShutdown: () => undefined,
        });

        expect(status.signInProviders).toEqual(SIGN_IN_PROVIDERS);
        for (const { id } of status.signInProviders) {
            const response = await signIn.request("/sign-in", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ provider: id }),
            });
            // A 503 of the engine read comes after the check of the body.
            expect(await errorBody(response)).toMatchObject({ error: "unavailable" });
        }
    });

    test.each([
        ["not_installed", `${runtimes.podman.label} is not installed.`],
        ["not_running", `${runtimes.podman.label} is installed but not running.`],
        ["denied", `${runtimes.podman.label} refused the socket.`],
    ] as const)("an engine that does not answer gives the reason `%s` beside its message, and an engine that answers gives `null`", async (reason, message) => {
        const { service } = setupMachine({
            probeEngine: (rt) => Promise.resolve(rt.id === "docker" ? ok(undefined) : err(new EngineNotReadyError(message, reason))),
        });

        const response = await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/");

        expect(await jsonBody(response)).toMatchObject({
            engine: {
                engines: [
                    { id: "docker", label: runtimes.docker.label, ready: true, reason: null, message: null },
                    { id: "podman", label: runtimes.podman.label, ready: false, reason, message },
                ],
            },
        });
    });

    test("the embedding gives the reason `not_configured` for an embedder that does not resolve, and `null` for one that resolves", async () => {
        const { world, service } = setupMachine();
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        expect(await jsonBody(routes.request("/"))).toMatchObject({
            embedding: { mode: "off", ready: false, reason: "not_configured", message: present(EMBEDDING_OFF.message) },
        });
        world.embedding = EMBEDDING_LOCAL;
        expect(await jsonBody(routes.request("/"))).toMatchObject({ embedding: { mode: "local", ready: true, reason: null, message: null } });
    });

    test("the status asks no license: an idle gate gives `null`, stays idle, and makes no call to Nexus", async () => {
        const { gate, http, signIn } = idleGate();
        const response = await setupRoutes(heldBoot<unknown>(SETUP_REQUIRED).boot, setupMachine().service, gate).request("/");

        expect(await jsonBody(response)).toMatchObject({ license: null });
        expect(gate.state()).toEqual({ state: "idle" });
        expect(http.requests).toEqual([]);
        expect(signIn.tokenCalls()).toBe(0);
    });

    test("a gate that left `idle` gives its state", async () => {
        const { gate } = idleGate();
        await awaitOk(gate.signOut());
        const response = await setupRoutes(heldBoot<unknown>(SETUP_REQUIRED).boot, setupMachine().service, gate).request("/");
        expect(await jsonBody(response)).toMatchObject({ license: { state: "signed_out", notice: null } });
    });

    test.each([
        ["starting", STARTING],
        ["ready", READY],
        ["failed", FAILED],
    ] as const)("answers 200 in the phase %s", async (_phase, state) => {
        expect((await routesWith(heldBoot<unknown>(state).boot, setupMachine().service).request("/")).status).toBe(200);
    });
});

describe("PUT /api/v1/setup/engine", () => {
    test("a choice of an engine that answers: 200 with the engine status, the config selects it, and a boot attempt starts", async () => {
        const { world, service } = setupMachine();
        world.answering.add("podman");
        const boot = heldBoot<unknown>(SETUP_REQUIRED);

        const response = await routesWith(boot.boot, service).request("/engine", put("podman"));

        expect(response.status).toBe(200);
        expect(await jsonBody(response)).toEqual({
            selected: "podman",
            ready: true,
            engines: [
                { id: "docker", label: runtimes.docker.label, ready: true, reason: null, message: null },
                { id: "podman", label: runtimes.podman.label, ready: true, reason: null, message: null },
            ],
        });
        expect(world.selected).toBe(runtimes.podman);
        expect(boot.starts()).toBe(1);
    });

    test("an engine choice in the phase `failed` is accepted", async () => {
        const boot = heldBoot<unknown>(FAILED);
        expect((await routesWith(boot.boot, setupMachine().service).request("/engine", put("docker"))).status).toBe(200);
        expect(boot.starts()).toBe(1);
    });

    test("an engine that does not answer: 409 `conflict` with the remedy of the engine and `details.reason` `not_running`, the config is not changed, and no boot starts", async () => {
        const { world, service } = setupMachine();
        world.answering.clear();
        const boot = heldBoot<unknown>(SETUP_REQUIRED);

        const response = await routesWith(boot.boot, service).request("/engine", put("docker"));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({
            error: "conflict",
            message: `${runtimes.docker.label} is installed but not running.`,
            details: { reason: "not_running" },
        });
        expect(world.selected).toBeNull();
        expect(boot.starts()).toBe(0);
    });

    test("an engine that answers but cannot run the sandbox: 409 `conflict` with its remedy and `details.reason` `sandbox_unsupported`, and no boot starts", async () => {
        const rootless = "Rootless Docker cannot run the sandbox.\n  Use rootful Docker, Docker Desktop, or Podman, then re-run.";
        const { world, service } = setupMachine({
            selectEngine: () => Promise.resolve(err({ type: "engine_refused", reason: "sandbox_unsupported", message: rootless })),
        });
        const boot = heldBoot<unknown>(SETUP_REQUIRED);

        const response = await routesWith(boot.boot, service).request("/engine", put("docker"));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: rootless, details: { reason: "sandbox_unsupported" } });
        expect(world.selected).toBeNull();
        expect(boot.starts()).toBe(0);
    });

    test.each([
        ["starting", STARTING],
        ["ready", READY],
    ] as const)("no engine change in the phase %s: 409 `conflict`, the config is not changed, and no boot starts", async (phase, state) => {
        const { world, service } = setupMachine();
        const boot = heldBoot<unknown>(state);

        const response = await routesWith(boot.boot, service).request("/engine", put("docker"));

        expect(response.status).toBe(409);
        const body = await errorBody(response);
        expect(body.error).toBe("conflict");
        expect(body.message).toContain(`The server is \`${phase}\``);
        expect(body).not.toHaveProperty("details");
        expect(world.selections).toEqual([]);
        expect(world.selected).toBeNull();
        expect(boot.starts()).toBe(0);
    });

    test("no engine change and no Postgres job while an `inflexa setup` run writes the settings: 409 `conflict`, and no boot starts (scenario: A server route waits for the end of a setup run)", async () => {
        const { world, service } = setupMachine({ setupRunHolder: () => 4242 });
        const boot = heldBoot<unknown>(SETUP_REQUIRED);
        const routes = routesWith(boot.boot, service);

        for (const response of [await routes.request("/engine", put("docker")), await routes.request("/postgres", post({}))]) {
            expect(response.status).toBe(409);
            expect(await errorBody(response)).toEqual({ error: "conflict", message: SETUP_RUN_CONFLICT });
        }
        expect([world.selections, world.saves]).toEqual([[], []]);
        expect(boot.starts()).toBe(0);
    });

    test("an unknown runtime, and a body with no runtime, answer 400 `validation_error`", async () => {
        const { world, service } = setupMachine();
        const boot = heldBoot<unknown>(SETUP_REQUIRED);
        const routes = routesWith(boot.boot, service);
        for (const init of [put("containerd"), put(undefined), { method: "PUT", body: "{}" }]) {
            const response = await routes.request("/engine", init);
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
        expect(world.selections).toEqual([]);
        expect(boot.starts()).toBe(0);
    });

    test("a config that cannot be written: 500 `internal_error`, and no boot starts", async () => {
        const { service } = setupMachine({ selectEngine: () => Promise.resolve(err({ type: "config_write_failed", cause: new Error("EROFS") })) });
        const boot = heldBoot<unknown>(SETUP_REQUIRED);

        const response = await routesWith(boot.boot, service).request("/engine", put("docker"));

        expect(response.status).toBe(500);
        expect(await errorBody(response)).toEqual({ error: "internal_error", message: "The server failed to handle the request." });
        expect(boot.starts()).toBe(0);
    });

    test("a second engine choice while one runs: 409 `conflict`, and only the first one selects and starts a boot attempt", async () => {
        const held = heldEngineSelection();
        const boot = heldBoot<unknown>(SETUP_REQUIRED);
        const routes = routesWith(boot.boot, held.service);
        const first = routes.request("/engine", put("podman"));
        await held.called;

        const second = await routes.request("/engine", put("docker"));

        expect(second.status).toBe(409);
        const busy = await errorBody(second);
        expect(busy).toEqual({ error: "conflict", message: "An engine selection runs. Wait for its end." });
        expect(busy).not.toHaveProperty("details");
        held.end();
        expect((await first).status).toBe(200);
        expect(held.world.selections).toEqual(["podman"]);
        expect(boot.starts()).toBe(1);
    });

    test("an engine choice while a Postgres job runs: 409 `conflict`, and the engine stays", async () => {
        const { world, service } = engineSelected();
        const held = heldPostgresStack();
        world.stack = held.stack;
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        expect((await routes.request("/postgres", post({}))).status).toBe(202);

        const response = await routes.request("/engine", put("podman"));

        expect(response.status).toBe(409);
        expect(await errorBody(response)).toEqual({ error: "conflict", message: "A Postgres setup job runs. Wait for its end." });
        expect(world.selected).toBe(runtimes.docker);
        held.end(null);
    });
});

describe("POST /api/v1/setup/postgres", () => {
    test("the defaults: `{}` answers 202 with a running job, saves no field, and the job that succeeds starts a boot attempt", async () => {
        const { world, service } = engineSelected();
        const held = heldPostgresStack();
        world.stack = held.stack;
        const boot = heldBoot<unknown>(SETUP_REQUIRED);

        const response = await routesWith(boot.boot, service).request("/postgres", post({}));

        expect(response.status).toBe(202);
        expect(await jsonBody(response)).toEqual({
            provisioned: false,
            settings: TEST_POSTGRES_SETTINGS,
            job: { state: "running", startedAt: anyOf(String), step: { id: "settings", startedAt: anyOf(String) }, done: [] },
        });
        expect(world.saves).toEqual([{}]);
        expect(boot.starts()).toBe(0);

        await held.called;
        held.end(null);
        await settled(service);
        expect(service.postgresJob()?.state).toBe("succeeded");
        expect(boot.starts()).toBe(1);
    });

    test("a request with no body keeps each current value, the same as `{}`", async () => {
        const { world, service } = engineSelected();
        const response = await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/postgres", post());
        expect(response.status).toBe(202);
        expect(world.saves).toEqual([{}]);
    });

    test("the answered fields go to the save of the settings", async () => {
        const { world, service } = engineSelected();
        const body = { host: "db.lab", port: 6000, database: "lab", user: "lab", password: "s3cret" };
        expect((await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/postgres", post(body))).status).toBe(202);
        expect(world.saves).toEqual([body]);
    });

    test("the progress of the job: GET /setup gives the step `images`, and `done` gives `settings` and `compose_file`", async () => {
        const { world, service } = engineSelected();
        const held = heldPostgresStack();
        world.stack = held.stack;
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        expect((await routes.request("/postgres", post({}))).status).toBe(202);
        await held.called;
        held.opts().onStep("compose_file");
        held.opts().onStep("images");
        held.opts().onPullProgress({ doneBytes: 40, totalBytes: 120 });

        const status = await routes.request("/");

        expect(await jsonBody(status)).toMatchObject({
            postgres: {
                job: {
                    state: "running",
                    step: { id: "images", progress: { doneBytes: 40, totalBytes: 120 } },
                    done: [{ id: "settings" }, { id: "compose_file" }],
                },
            },
        });
        held.end(null);
    });

    test("a failed job gives the failed step and the message, and starts no boot attempt", async () => {
        const { world, service } = engineSelected();
        world.stack = (stackOpts) => {
            for (const id of ["compose_file", "images", "containers"] as const) stackOpts.onStep(id);
            return Promise.resolve(err({ step: "containers", message: "the postgres container exited with code 1", reason: null }));
        };
        const boot = heldBoot<unknown>(SETUP_REQUIRED);
        const routes = routesWith(boot.boot, service);

        expect((await routes.request("/postgres", post({}))).status).toBe(202);
        await settled(service);

        expect(await jsonBody(await routes.request("/"))).toMatchObject({
            postgres: { job: { state: "failed", failedStep: "containers", message: "the postgres container exited with code 1" } },
        });
        expect(boot.starts()).toBe(0);
    });

    test("a second job: 409 `conflict` while a job runs, and the running job stays", async () => {
        const { world, service } = engineSelected();
        const held = heldPostgresStack();
        world.stack = held.stack;
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        expect((await routes.request("/postgres", post({}))).status).toBe(202);

        const second = await routes.request("/postgres", post({ port: 6000 }));

        expect(second.status).toBe(409);
        expect(await errorBody(second)).toEqual({ error: "conflict", message: "A Postgres setup job runs. Wait for its end." });
        expect(world.saves).toEqual([{}]);
        held.end(null);
    });

    test.each([
        ["starting", STARTING],
        ["ready", READY],
    ] as const)("in the phase %s: 409 `conflict`, and no job starts", async (phase, state) => {
        const { world, service } = engineSelected();
        const response = await routesWith(heldBoot<unknown>(state).boot, service).request("/postgres", post({}));
        expect(response.status).toBe(409);
        const body = await errorBody(response);
        expect(body.error).toBe("conflict");
        expect(body.message).toContain(`The server is \`${phase}\``);
        expect(world.saves).toEqual([]);
        expect(service.postgresJob()).toBeNull();
    });

    test("a job can start in the phase `failed`", async () => {
        const { service } = engineSelected();
        expect((await routesWith(heldBoot<unknown>(FAILED).boot, service).request("/postgres", post({}))).status).toBe(202);
    });

    test("no selected engine that answers: 409 `conflict`, and no job starts", async () => {
        for (const machine of [setupMachine(), engineSelected()]) {
            if (machine.world.selected !== null) machine.world.answering.clear();
            const response = await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, machine.service).request("/postgres", post({}));
            expect(response.status).toBe(409);
            expect(await errorBody(response)).toEqual({ error: "conflict", message: "Select a container engine that answers first." });
            expect(machine.world.saves).toEqual([]);
            expect(machine.service.postgresJob()).toBeNull();
        }
    });

    test("a reserved port: each channel default answers 400 `validation_error` with the message of batch setup, and the config is not changed", async () => {
        expect(reservedPostgresPorts.length).toBeGreaterThan(0);
        for (const port of reservedPostgresPorts) {
            const { world, service } = engineSelected();
            const response = await routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service).request("/postgres", post({ port }));
            expect(response.status).toBe(400);
            const body = await errorBody(response);
            expect(body.error).toBe("validation_error");
            const reason = present(reservedPortProblem(port));
            expect(reason).toStartWith(`${port} is a reserved default port (${reservedPostgresPorts.join(", ")})`);
            // The field of the request names the port: the route has no flag, thus the message names none.
            expect(body.details).toMatchObject({ fieldErrors: { port: [`The port ${reason}`] } });
            expect(JSON.stringify(body)).not.toContain("--postgres-port");
            expect(world.saves).toEqual([]);
        }
    });

    test("a bad field answers 400 `validation_error`, and no job starts", async () => {
        const { world, service } = engineSelected();
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        for (const body of [{ port: 0 }, { port: 65536 }, { port: "6000" }, { user: "" }, { password: "" }, { schema: "public" }]) {
            const response = await routes.request("/postgres", post(body));
            expect(response.status).toBe(400);
            expect((await errorBody(response)).error).toBe("validation_error");
        }
        expect(world.saves).toEqual([]);
        expect(service.postgresJob()).toBeNull();
    });

    test("a password, a user, or a database with a NUL or a lone surrogate answers 400 `validation_error` that names the field, and saves nothing (scenario: A password that no container can hold)", async () => {
        const { world, service } = engineSelected();
        const routes = routesWith(heldBoot<unknown>(SETUP_REQUIRED).boot, service);
        for (const field of ["password", "user", "database"] as const) {
            for (const value of ["a\u0000b", "\ud800"]) {
                const response = await routes.request("/postgres", post({ [field]: value }));
                expect(response.status).toBe(400);
                const body = await errorBody(response);
                expect(body.error).toBe("validation_error");
                expect(body.details).toEqual({ formErrors: [], fieldErrors: { [field]: [CONTAINER_ENV_VALUE_ERROR] } });
            }
        }
        expect(world.saves).toEqual([]);
        expect(service.postgresJob()).toBeNull();
    });
});

describe("the boot holder and the setup service together", () => {
    // The boot reads only the connection identity and the conversation model of the handle, thus a stand-in with
    // those two fields is sound here.
    const RUNTIME: BootedRuntime = { conversation: { model: "claude-test" }, connection: { provider: "anthropic", mode: "cliproxy" } };

    /** A boot holder whose gate is `service`, and whose boot gives `outcome` and counts its calls. */
    function holder(service: SetupService, outcome: () => Result<BootedRuntime, ServerBootError> = () => ok(RUNTIME)) {
        let boots = 0;
        const boot = createServerBoot<BootedRuntime>(new Date(identity.startedAt), {
            missingSetup: () => service.missing(),
            postgresJob: () => service.postgresJob(),
            boot: () => {
                boots += 1;
                return Promise.resolve(outcome());
            },
            now: () => new Date(identity.startedAt),
            onReady: () => undefined,
            onSettle: () => undefined,
        });
        return { boot, boots: () => boots };
    }

    test("a fresh machine needs setup: the attempt ends in `setup_required` with each step missing, and no boot step runs", async () => {
        const { world, service } = setupMachine();
        const { boot, boots } = holder(service);

        await boot.start();

        expect(boot.state()).toMatchObject({
            phase: "setup_required",
            missing: ["engine", "postgres", "connection", "models", "embedding"],
            postgresJob: null,
        });
        expect(boots()).toBe(0);
        expect(world.selections).toEqual([]);
        expect(world.stackCalls).toEqual([]);
    });

    test("a configured machine boots, and the phase is never `setup_required`", async () => {
        const { world, service } = engineSelected();
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        const { boot, boots } = holder(service);

        await boot.start();

        expect(boot.state().phase).toBe("ready");
        expect(boots()).toBe(1);
    });

    test("a configured engine that does not answer passes the gate, and the boot runs", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.podman;
        world.answering.clear();
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        const { boot, boots } = holder(service, () =>
            err({
                code: "engine_not_running",
                engine: "podman",
                app: null,
                version: null,
                waitedMs: null,
                message: "Podman is installed but not running.",
                detailLines: [],
            }),
        );

        await boot.start();

        expect(boots()).toBe(1);
        expect(world.probes).toEqual([]);
        expect(boot.state().phase).not.toBe("setup_required");
    });

    test("a models block that is not valid in cliproxy mode with no credential passes the gate, and the boot runs", async () => {
        const { world, service } = engineSelected();
        world.postgresFinished = true;
        world.connection = { mode: "cliproxy", provider: "claude", invalid: true };
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        const { boot, boots } = holder(service, () => err({ code: "model_connection_invalid", message: "models: not valid", detailLines: [] }));

        await boot.start();

        expect(boots()).toBe(1);
        expect(boot.state().phase).not.toBe("setup_required");
    });

    test("a direct connection passes the gate: `connection` is not missing", async () => {
        const { world, service } = setupMachine();
        world.connection = { mode: "direct", provider: "anthropic", invalid: false };
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        const { boot } = holder(service);

        await boot.start();

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["engine", "postgres"] });
    });

    test("a failed job keeps `postgres` missing, and a later boot request ends in `setup_required` and runs no boot (scenario: A failed job)", async () => {
        const { world, service } = engineSelected();
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.stack = (stackOpts) => {
            stackOpts.onStep("compose_file");
            stackOpts.onStep("images");
            stackOpts.onStep("containers");
            return Promise.resolve(err({ step: "containers", message: "the postgres container exited with code 1", reason: null }));
        };
        const { boot, boots } = holder(service);
        await boot.start();
        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"] });

        const routes = setupRoutes(boot, service, idleGate().gate);
        expect((await routes.request("/postgres", post({}))).status).toBe(202);
        await settled(service);
        expect(boot.state()).toMatchObject({ phase: "setup_required", postgresJob: { state: "failed", failedStep: "containers" } });
        expect(service.postgres().provisioned).toBe(false);

        await boot.start();

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres"] });
        expect(boots()).toBe(0);
    });

    test("a boot request during an engine selection ends in `setup_required` with `engine` missing, and runs no boot", async () => {
        const held = heldEngineSelection();
        let outcome: Result<BootedRuntime, ServerBootError> = err({
            code: "engine_not_running",
            engine: "docker",
            app: null,
            version: null,
            waitedMs: null,
            message: "Docker is installed but not running.",
            detailLines: [],
        });
        const { boot, boots } = holder(held.service, () => outcome);
        await boot.start();
        expect(boot.state().phase).toBe("failed");
        const routes = setupRoutes(boot, held.service, idleGate().gate);
        const selection = routes.request("/engine", put("podman"));
        await held.called;

        await boot.start();

        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["engine"] });
        expect(boots()).toBe(1);
        outcome = ok(RUNTIME);
        held.end();
        expect((await selection).status).toBe(200);
        await settledBoot(boot);
        expect(boot.state().phase).toBe("ready");
        expect(boots()).toBe(2);
    });

    test("the steps of a fresh machine: the engine route, the Postgres route, an embedder, then a credential, the models, and a boot, reach `ready` with no restart", async () => {
        const { world, service } = setupMachine();
        world.stack = (stackOpts) => {
            stackOpts.onStep("compose_file");
            world.postgresFinished = true;
            return Promise.resolve(ok(undefined));
        };
        const { boot, boots } = holder(service);
        await boot.start();
        const routes = setupRoutes(boot, service, idleGate().gate);

        expect((await routes.request("/engine", put("docker"))).status).toBe(200);
        await settledBoot(boot);
        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["postgres", "connection", "models", "embedding"] });

        expect((await routes.request("/postgres", post({}))).status).toBe(202);
        await settled(service);
        await settledBoot(boot);
        expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["connection", "models", "embedding"], postgresJob: { state: "succeeded" } });
        expect(boots()).toBe(0);

        // A boot again after the setup: a provider credential file and the model choices appear, and `POST /api/v1/server/boot` starts an attempt.
        world.embedding = EMBEDDING_LOCAL;
        world.credential = true;
        world.modelsChosen = true;
        const attempt = boot.start();
        expect(boot.state().phase).toBe("starting");
        await attempt;
        expect(boot.state()).toMatchObject({ phase: "ready", connection: { model: "claude-test" } });
        expect(boots()).toBe(1);

        // No second boot after ready, and no setup step changes the engine or the stack.
        await boot.start();
        expect(boots()).toBe(1);
        expect((await routes.request("/engine", put("podman"))).status).toBe(409);
        expect((await routes.request("/postgres", post({}))).status).toBe(409);
    });

    test("a boot that starts while an `inflexa setup` run holds its marker ends in `setup_required` with `terminal_setup`, and the server boots when the run ends (scenario: A boot during a setup run waits for its end)", async () => {
        const { world, service } = setupMachine({ setupRunHolder: DEFAULT_SETUP_SERVICE_OPTS.setupRunHolder });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        const { boot, boots } = holder(service);
        expect(acquireInstanceLock(SETUP_RUN_LOCK_KEY).acquired).toBe(true);
        const stopWatch = watchSetupRun(boot, service, 5);
        try {
            await boot.start();
            expect(boot.state()).toMatchObject({ phase: "setup_required", missing: ["terminal_setup"] });
            await Promise.sleep(30);
            expect(boot.state().phase).toBe("setup_required");
            expect(boots()).toBe(0);

            releaseInstanceLock(SETUP_RUN_LOCK_KEY);
            await until(() => boot.state().phase === "ready");

            expect(boot.state().phase).toBe("ready");
            expect(boots()).toBe(1);
        } finally {
            stopWatch();
            releaseInstanceLock(SETUP_RUN_LOCK_KEY);
        }
    });

    test("a boot reads the marker of a setup run in the step that sets `starting`, before any await", async () => {
        const phases: ServerBootState["phase"][] = [];
        let phaseOf = (): ServerBootState["phase"] => "failed";
        const { service } = setupMachine({
            setupRunHolder: () => {
                phases.push(phaseOf());
                return null;
            },
        });
        const { boot } = holder(service);
        phaseOf = () => boot.state().phase;

        const attempt = boot.start();

        expect(phases).toEqual(["starting"]);
        await attempt;
    });
});

/** Wait until the Postgres job of `service` ended, and the reactions to its end ran. */
async function settled(service: SetupService): Promise<void> {
    while (service.postgresJob()?.state === "running") await Promise.sleep(0);
    await Promise.sleep(0);
}

/** Wait until the attempt that a route started settled. `start` joins an attempt that runs. */
async function settledBoot(boot: ServerBoot<unknown>): Promise<void> {
    await Promise.sleep(0);
    if (boot.state().phase === "starting") await boot.start();
}
