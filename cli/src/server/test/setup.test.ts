import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync, writeFileSync } from "node:fs";
import { err, ok, type Result } from "neverthrow";

import { API_VERSION } from "../../api/server.ts";
import { readConfig, writeConfig } from "../../lib/config.ts";
import { EngineNotReadyError, runtimes } from "../../lib/container.ts";
import { env } from "../../lib/env.ts";
import { acquireInstanceLock, instanceLockPath, ownProcessIdentity, releaseInstanceLock, SETUP_RUN_LOCK_KEY } from "../../lib/lock.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { awaitOk } from "../../test_support/result.ts";
import { heldBoot } from "../../test_support/server.ts";
import { until } from "../../test_support/until.ts";
import {
    CLIPROXY_CONNECTION,
    EMBEDDING_LOCAL,
    EMBEDDING_OFF,
    heldEngineSelection,
    heldPostgresStack,
    SETUP_CLOCK_START,
    setupMachine,
    TEST_POSTGRES_CONNECTION,
    TEST_POSTGRES_SETTINGS,
} from "../../test_support/setup.ts";
import { DEFAULT_SETUP_SERVICE_OPTS, SETUP_RUN_CONFLICT, watchSetupRun } from "../setup.ts";

/** The ISO time of the clock of the setup machine, `seconds` after its start. */
function at(seconds: number): string {
    return new Date(Date.parse(SETUP_CLOCK_START) + seconds * 1000).toISOString();
}

describe("the setup gate", () => {
    test("a fresh machine misses each step, in the setup order, and the read probes no engine and runs no step", async () => {
        const { world, service } = setupMachine();

        expect(await service.missing()).toEqual(["engine", "postgres", "connection", "models", "embedding"]);
        expect(world.probes).toEqual([]);
        expect(world.selections).toEqual([]);
        expect(world.saves).toEqual([]);
        expect(world.stackCalls).toEqual([]);
    });

    test("a live `inflexa setup` run is the one missing step, `terminal_setup`, because the run writes the other settings", async () => {
        let holder: number | null = 4242;
        const { service } = setupMachine({ setupRunHolder: () => holder });

        expect(await service.missing()).toEqual(["terminal_setup"]);
        expect(service.setupRun()).toBe(4242);
        holder = null;
        expect(await service.missing()).toEqual(["engine", "postgres", "connection", "models", "embedding"]);
        expect(service.setupRun()).toBeNull();
    });

    test("a configured machine misses nothing", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        expect(await service.missing()).toEqual([]);
    });

    test("a selected engine that does not answer passes the gate, and the gate does not probe it", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.podman;
        world.answering.clear();
        world.postgresFinished = true;
        world.credential = true;
        expect(await service.missing()).toEqual([]);
        expect(world.probes).toEqual([]);
    });

    test("Postgres steps that did not finish miss only `postgres`", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.docker;
        world.credential = true;
        expect(await service.missing()).toEqual(["postgres"]);
    });

    test("a models block that is not valid passes the gate in cliproxy mode with no credential and no model choice", async () => {
        const { world, service } = setupMachine();
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.connection = { ...CLIPROXY_CONNECTION, invalid: true };
        world.modelsChosen = true;
        expect(await service.missing()).toEqual([]);
    });

    test("a direct connection passes the gate with no provider credential", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.connection = { mode: "direct", provider: "anthropic", invalid: false };
        expect(await service.missing()).toEqual([]);
    });

    test("cliproxy mode with no credential misses only `connection`", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        expect(await service.missing()).toEqual(["connection"]);
    });

    test.each([
        ["cliproxy", CLIPROXY_CONNECTION],
        ["direct", { mode: "direct", provider: "anthropic", invalid: false }],
    ] as const)(
        "scenario: the boot waits for the models — a %s connection with an agent that has no choice misses only `models`",
        async (_mode, connection) => {
            const { world, service } = setupMachine();
            world.connection = connection;
            world.selected = runtimes.docker;
            world.postgresFinished = true;
            world.credential = true;
            world.embedding = EMBEDDING_LOCAL;
            expect(await service.missing()).toEqual(["models"]);
            world.modelsChosen = true;
            expect(await service.missing()).toEqual([]);
        },
    );

    test("the gate reads the choices of the config: each agent with a model, Auto, or `harness.model` has one, and Auto under a direct connection is none", () => {
        assertTestSandbox(env.configPath);
        const direct = { mode: "direct", provider: "anthropic", baseURL: "https://gw.example/v1" };
        const chosen = (over: { models?: unknown; harness?: unknown }): boolean => {
            rmSync(env.configPath, { force: true });
            writeConfig({ ...readConfig(), ...over })._unsafeUnwrap();
            return DEFAULT_SETUP_SERVICE_OPTS.modelsChosen();
        };
        try {
            expect(chosen({})).toBe(false);
            expect(chosen({ models: { agents: { conversation: "m" } } })).toBe(false);
            expect(chosen({ models: { agents: { conversation: "m", sandbox: "m" } } })).toBe(true);
            expect(chosen({ models: { agents: { conversation: null, sandbox: null } } })).toBe(true);
            expect(chosen({ harness: { model: "m" } })).toBe(true);
            // Each block that is not valid passes, because the boot names the field.
            expect(chosen({ harness: { model: 1 } })).toBe(true);
            expect(chosen({ models: { agents: { conversation: 1 } } })).toBe(true);
            expect(chosen({ models: { connection: direct, agents: { conversation: "m", sandbox: null } } })).toBe(false);
            expect(chosen({ models: { connection: direct, agents: { conversation: "m", sandbox: "m" } } })).toBe(true);
            // A person writes `harness.model` by hand, thus it also counts for a new endpoint.
            expect(chosen({ models: { connection: direct }, harness: { model: "m" } })).toBe(true);
        } finally {
            rmSync(env.configPath, { force: true });
        }
    });

    test("an embedder that does not resolve misses only `embedding`, with each other step done", async () => {
        const { world, service } = setupMachine();
        world.modelsChosen = true;
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        expect(await service.missing()).toEqual(["embedding"]);
        world.embedding = { mode: "api-key", ready: false, reason: "not_configured", message: "The api-key embedder has no key." };
        expect(await service.missing()).toEqual(["embedding"]);
        world.embedding = EMBEDDING_LOCAL;
        expect(await service.missing()).toEqual([]);
    });
});

describe("the status reads", () => {
    test("the engines come in the registry order with their state, and a fresh machine selects none", async () => {
        const { world, service } = setupMachine();
        expect(await service.engine()).toEqual({
            selected: null,
            ready: false,
            engines: [
                { id: "docker", label: runtimes.docker.label, ready: true, reason: null, message: null },
                {
                    id: "podman",
                    label: runtimes.podman.label,
                    ready: false,
                    reason: "not_running",
                    message: `${runtimes.podman.label} is installed but not running.`,
                },
            ],
        });
        expect(world.probes.toSorted()).toEqual(["docker", "podman"]);
    });

    test("each engine that does not answer gives the reason of its probe beside its message, and an engine that answers gives none", async () => {
        const faults = { docker: "denied", podman: "not_installed" } as const;
        const { service } = setupMachine({
            probeEngine: (rt) => Promise.resolve(err(new EngineNotReadyError(`${rt.label}: ${faults[rt.id]}`, faults[rt.id]))),
        });
        expect((await service.engine()).engines).toEqual([
            { id: "docker", label: runtimes.docker.label, ready: false, reason: "denied", message: `${runtimes.docker.label}: denied` },
            { id: "podman", label: runtimes.podman.label, ready: false, reason: "not_installed", message: `${runtimes.podman.label}: not_installed` },
        ]);
    });

    test("`ready` is true only when the selected engine answers", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        expect(await service.engine()).toMatchObject({ selected: "docker", ready: true });
        world.selected = runtimes.podman;
        expect(await service.engine()).toMatchObject({ selected: "podman", ready: false });
    });

    test("the Postgres status gives whether the Postgres steps finished, the settings, and no job before the first job", () => {
        const { world, service } = setupMachine();
        expect(service.postgres()).toEqual({ provisioned: false, settings: TEST_POSTGRES_SETTINGS, job: null });
        world.postgresFinished = true;
        expect(service.postgres().provisioned).toBe(true);
        expect(service.postgresJob()).toBeNull();
    });

    test("the embedding status gives the mode, whether the embedder resolves, and why it does not", () => {
        const { world, service } = setupMachine();
        expect(service.embedding()).toEqual(EMBEDDING_OFF);
        world.embedding = EMBEDDING_LOCAL;
        expect(service.embedding()).toEqual({ mode: "local", ready: true, reason: null, message: null });
    });

    test("the connection status: cliproxy is ready with a credential file and names the account kind of its slug, and direct is always ready", async () => {
        const { world, service } = setupMachine();
        expect(await service.connection()).toEqual({ mode: "cliproxy", provider: "anthropic", ready: false, signIn: "claude", email: null });
        world.credential = true;
        expect(await service.connection()).toEqual({ mode: "cliproxy", provider: "anthropic", ready: true, signIn: "claude", email: null });
        world.connection = { mode: "cliproxy", provider: "deepseek", invalid: false };
        expect(await service.connection()).toEqual({ mode: "cliproxy", provider: "deepseek", ready: true, signIn: null, email: null });
        world.credential = false;
        world.connection = { mode: "direct", provider: "openai", invalid: false };
        expect(await service.connection()).toEqual({ mode: "direct", provider: "openai", ready: true, signIn: null, email: null });
    });

    test("scenario: the status names the account of a sign-in — its account kind and the email of its credential, and null for a direct connection", async () => {
        const { world, service } = setupMachine();
        world.credential = true;
        world.emails = { claude: "dana@example.org", openai: "lee@example.org" };
        world.connection = { mode: "cliproxy", provider: "anthropic", invalid: false };
        expect(await service.connection()).toMatchObject({ provider: "anthropic", signIn: "claude", email: "dana@example.org" });
        world.connection = { mode: "cliproxy", provider: "openai", invalid: false };
        expect(await service.connection()).toMatchObject({ provider: "openai", signIn: "openai", email: "lee@example.org" });
        world.emails = {};
        expect(await service.connection()).toMatchObject({ signIn: "openai", email: null });
        world.emails = { openai: "lee@example.org" };
        world.connection = { mode: "direct", provider: "openai", invalid: false };
        expect(await service.connection()).toMatchObject({ mode: "direct", signIn: null, email: null });
    });
});

describe("the Postgres job", () => {
    test("a job that succeeds records each step in order with its times, and settles with true", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        world.stack = (stackOpts) => {
            for (const id of ["compose_file", "images", "containers", "database"] as const) stackOpts.onStep(id);
            return Promise.resolve(ok(undefined));
        };

        const job = (await service.startPostgres({ port: 6000 }))._unsafeUnwrap();

        expect(await job).toBe(true);
        // The clock moves one second at each read: the job start, then one read at each step start, then the end.
        expect(service.postgresJob()).toEqual({
            state: "succeeded",
            startedAt: at(0),
            endedAt: at(6),
            done: [
                { id: "settings", startedAt: at(1), endedAt: at(2) },
                { id: "compose_file", startedAt: at(2), endedAt: at(3) },
                { id: "images", startedAt: at(3), endedAt: at(4) },
                { id: "containers", startedAt: at(4), endedAt: at(5) },
                { id: "database", startedAt: at(5), endedAt: at(6) },
            ],
        });
        expect(world.saves).toEqual([{ port: 6000 }]);
        expect(world.stackCalls).toEqual([{ rt: runtimes.docker, mode: "cliproxy", conn: TEST_POSTGRES_CONNECTION, force: false, start: true }]);
    });

    test("a job that succeeds lets the gate pass `postgres`", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;
        world.stack = (stackOpts) => {
            stackOpts.onStep("compose_file");
            world.postgresFinished = true;
            return Promise.resolve(ok(undefined));
        };
        const job = (await service.startPostgres({}))._unsafeUnwrap();
        expect(await job).toBe(true);
        expect(await service.missing()).toEqual([]);
    });

    test("the progress of the job: the step `images` runs, `done` gives `settings` and `compose_file`, and the pull bytes show", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const held = heldPostgresStack();
        world.stack = held.stack;
        const job = (await service.startPostgres({}))._unsafeUnwrap();
        await held.called;
        const stack = held.opts();

        stack.onPullProgress({ doneBytes: 1, totalBytes: 2 });
        stack.onStep("compose_file");
        stack.onPullProgress({ doneBytes: 1, totalBytes: 2 });
        expect(service.postgres().job).not.toHaveProperty("step.progress");
        stack.onStep("images");
        stack.onPullProgress({ doneBytes: 40, totalBytes: 120 });

        expect(service.postgres().job).toEqual({
            state: "running",
            startedAt: at(0),
            step: { id: "images", startedAt: at(3), progress: { doneBytes: 40, totalBytes: 120 } },
            done: [
                { id: "settings", startedAt: at(1), endedAt: at(2) },
                { id: "compose_file", startedAt: at(2), endedAt: at(3) },
            ],
        });
        expect(await service.missing()).toContain("postgres");

        stack.onStep("containers");
        expect(service.postgres().job).toMatchObject({ state: "running", step: { id: "containers" } });
        expect(service.postgres().job).not.toHaveProperty("step.progress");
        held.end(null);
        expect(await job).toBe(true);
    });

    test("scenario: a done step `images` gives the size of the images that it pulled, and no size when the total was not known", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        let total: number | null = 398_458_880;
        world.stack = (stackOpts) => {
            stackOpts.onStep("compose_file");
            stackOpts.onStep("images");
            stackOpts.onPullProgress({ doneBytes: 0, totalBytes: null });
            stackOpts.onPullProgress({ doneBytes: 200, totalBytes: total });
            stackOpts.onStep("containers");
            return Promise.resolve(ok(undefined));
        };

        expect(await (await service.startPostgres({}))._unsafeUnwrap()).toBe(true);
        expect(service.postgresJob()).toMatchObject({
            state: "succeeded",
            done: [
                { id: "settings", startedAt: at(1), endedAt: at(2) },
                { id: "compose_file", startedAt: at(2), endedAt: at(3) },
                { id: "images", startedAt: at(3), endedAt: at(4), bytes: 398_458_880 },
                { id: "containers", startedAt: at(4), endedAt: at(5) },
            ],
        });

        total = null;
        expect(await (await service.startPostgres({}))._unsafeUnwrap()).toBe(true);
        expect(service.postgresJob()).not.toHaveProperty("done.2.bytes");
        expect(service.postgresJob()).toHaveProperty("done.2.id", "images");
    });

    test("a failed step ends the job `failed` with the step and the message, and `done` holds only the steps that ended", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        world.stack = (stackOpts) => {
            for (const id of ["compose_file", "images", "containers"] as const) stackOpts.onStep(id);
            return Promise.resolve(err({ step: "containers", message: "the proxy container exited with code 1", reason: null }));
        };

        const job = (await service.startPostgres({}))._unsafeUnwrap();

        expect(await job).toBe(false);
        expect(service.postgresJob()).toEqual({
            state: "failed",
            startedAt: at(0),
            failedAt: at(5),
            failedStep: "containers",
            message: "the proxy container exited with code 1",
            reason: null,
            done: [
                { id: "settings", startedAt: at(1), endedAt: at(2) },
                { id: "compose_file", startedAt: at(2), endedAt: at(3) },
                { id: "images", startedAt: at(3), endedAt: at(4) },
            ],
        });
    });

    test("scenario: a port that a different program holds — the failed job gives the reason of its step", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        world.stack = (stackOpts) => {
            stackOpts.onStep("containers");
            return Promise.resolve(err({ step: "containers", message: "port is already allocated", reason: { type: "port_in_use", port: 28432 } }));
        };

        expect(await (await service.startPostgres({}))._unsafeUnwrap()).toBe(false);

        expect(service.postgresJob()).toMatchObject({ state: "failed", failedStep: "containers", reason: { type: "port_in_use", port: 28432 } });
    });

    test("a setup run that takes its marker during the engine probe stops the job at the step `settings`, with no save and no stack step (scenario: A server setup step does not write during a setup run)", async () => {
        const machine = setupMachine({
            probeEngine: () => {
                machine.world.setupRun = 4242;
                return Promise.resolve(ok(undefined));
            },
        });
        machine.world.selected = runtimes.docker;

        const job = (await machine.service.startPostgres({ user: "lab" }))._unsafeUnwrap();

        expect(await job).toBe(false);
        expect(machine.service.postgresJob()).toMatchObject({ state: "failed", failedStep: "settings", message: SETUP_RUN_CONFLICT, reason: null, done: [] });
        expect(machine.world.saves).toEqual([]);
        expect(machine.world.stackCalls).toEqual([]);
        expect(machine.service.busy()).toBe(false);
    });

    test("a settings save that fails ends the job at the step `settings`, and runs no stack step", async () => {
        const { world, service } = setupMachine({ savePostgres: () => Promise.resolve(err({ type: "config_write_failed", cause: new Error("EACCES") })) });
        world.selected = runtimes.docker;

        const job = (await service.startPostgres({ user: "lab" }))._unsafeUnwrap();

        expect(await job).toBe(false);
        expect(service.postgresJob()).toMatchObject({
            state: "failed",
            failedStep: "settings",
            message: "Could not save the Postgres settings: config_write_failed.",
            reason: null,
            done: [],
        });
        expect(world.stackCalls).toEqual([]);
    });

    test("a stack that throws ends the job `failed` at the step that ran, and a new job can start", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const held = heldPostgresStack();
        world.stack = held.stack;
        const first = (await service.startPostgres({}))._unsafeUnwrap();
        await held.called;
        held.opts().onStep("compose_file");
        held.opts().onStep("images");
        held.fail(new Error("the engine socket closed"));

        expect(await first).toBe(false);
        const failed = service.postgresJob();
        expect(failed).toMatchObject({ state: "failed", failedStep: "images", done: [{ id: "settings" }, { id: "compose_file" }] });
        expect(failed?.state === "failed" ? failed.message : "").toContain("the engine socket closed");

        world.stack = () => Promise.resolve(ok(undefined));
        const second = (await service.startPostgres({}))._unsafeUnwrap();
        expect(await second).toBe(true);
        expect(service.postgresJob()?.state).toBe("succeeded");
    });

    test("a second start while a job runs is refused, and the first job continues", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const held = heldPostgresStack();
        world.stack = held.stack;
        const first = (await service.startPostgres({}))._unsafeUnwrap();

        expect((await service.startPostgres({ port: 6000 }))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            message: "A Postgres setup job runs. Wait for its end.",
        });
        expect(world.saves).toEqual([{}]);
        expect(service.postgresJob()?.state).toBe("running");

        held.end(null);
        expect(await first).toBe(true);
    });

    test("a second start while the first one probes the engine is refused, and only one job runs", async () => {
        const probe = Promise.withResolvers<undefined>();
        const { world, service } = setupMachine({
            probeEngine: () => probe.promise.then((): Result<void, EngineNotReadyError> => ok(undefined)),
        });
        world.selected = runtimes.docker;

        const first = service.startPostgres({});
        const second = await service.startPostgres({});
        probe.resolve(undefined);

        expect(second._unsafeUnwrapErr()).toEqual({ type: "refused", message: "A Postgres setup job runs. Wait for its end." });
        expect(await (await first)._unsafeUnwrap()).toBe(true);
        expect(world.saves).toEqual([{}]);
    });

    test("no selected engine refuses the job, starts no job, and leaves the next start free", async () => {
        const { world, service } = setupMachine();

        expect((await service.startPostgres({}))._unsafeUnwrapErr()).toEqual({ type: "refused", message: "Select a container engine that answers first." });
        expect(service.postgresJob()).toBeNull();
        expect(world.saves).toEqual([]);

        world.selected = runtimes.docker;
        expect(await (await service.startPostgres({}))._unsafeUnwrap()).toBe(true);
    });

    test("a selected engine that does not answer refuses the job, and the gate keeps the reason it had", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.podman;
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;

        expect((await service.startPostgres({}))._unsafeUnwrapErr()).toEqual({ type: "refused", message: "Select a container engine that answers first." });
        expect(world.probes).toEqual(["podman"]);
        expect(service.postgresJob()).toBeNull();
        expect(await service.missing()).toEqual([]);
    });
});

describe("the engine choice", () => {
    test("an engine that the step accepts gives the engine status with the new selection", async () => {
        const { world, service } = setupMachine();

        const engine = await awaitOk(service.selectEngine("docker"));

        expect(world.selections).toEqual(["docker"]);
        expect(engine).toMatchObject({ selected: "docker", ready: true });
    });

    test("a refusal of the engine passes through with its reason and its message, with the remedy", async () => {
        const remedy = "Docker is installed but not running.\n  Start Docker Desktop, then try again.";
        for (const reason of ["not_running", "sandbox_unsupported"] as const) {
            const { service } = setupMachine({ selectEngine: () => Promise.resolve(err({ type: "engine_refused", reason, message: remedy })) });
            expect((await service.selectEngine("docker"))._unsafeUnwrapErr()).toEqual({ type: "engine_refused", reason, message: remedy });
        }
    });

    test("a config that cannot be written gives the config error, not a refusal", async () => {
        const cause = new Error("EROFS");
        const { service } = setupMachine({ selectEngine: () => Promise.resolve(err({ type: "config_write_failed", cause })) });
        expect((await service.selectEngine("podman"))._unsafeUnwrapErr()).toEqual({ type: "config_write_failed", cause });
    });

    test("an engine selection that runs counts `engine` missing, and its end lets the gate pass", async () => {
        const held = heldEngineSelection();
        expect(await held.service.missing()).toEqual([]);

        const selection = held.service.selectEngine("podman");
        await held.called;

        expect(await held.service.missing()).toEqual(["engine"]);
        held.end();
        await awaitOk(selection);
        expect(await held.service.missing()).toEqual([]);
        expect(held.world.selected).toBe(runtimes.podman);
    });

    test("a setup run that takes its marker during an engine selection stops the write, and the engine stays (scenario: A server setup step does not write during a setup run)", async () => {
        const held = heldEngineSelection();
        const selection = held.service.selectEngine("podman");
        await held.called;

        held.world.setupRun = 4242;
        held.end();

        expect((await selection)._unsafeUnwrapErr()).toEqual({ type: "refused", message: SETUP_RUN_CONFLICT });
        expect(held.world.selections).toEqual([]);
        expect(held.world.selected).toBe(runtimes.docker);
        expect(held.service.busy()).toBe(false);
    });

    test("a second selection during one is refused, and only the first one selects", async () => {
        const held = heldEngineSelection();
        const first = held.service.selectEngine("podman");
        await held.called;

        expect((await held.service.selectEngine("docker"))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            message: "An engine selection runs. Wait for its end.",
        });

        held.end();
        expect(await awaitOk(first)).toMatchObject({ selected: "podman" });
        expect(held.world.selections).toEqual(["podman"]);
    });

    test("a Postgres job during an engine selection is refused, and starts no job", async () => {
        const held = heldEngineSelection();
        held.world.answering.add("podman");
        const selection = held.service.selectEngine("podman");
        await held.called;

        expect((await held.service.startPostgres({ port: 6000 }))._unsafeUnwrapErr()).toEqual({
            type: "refused",
            message: "An engine selection runs. Wait for its end.",
        });
        expect(held.world.saves).toEqual([]);
        expect(held.world.stackCalls).toEqual([]);
        expect(held.service.postgresJob()).toBeNull();

        held.end();
        await awaitOk(selection);
        expect(await (await held.service.startPostgres({}))._unsafeUnwrap()).toBe(true);
    });

    test("a selection that is refused frees the gate and the next selection", async () => {
        const { world, service } = setupMachine();
        world.answering.clear();
        expect((await service.selectEngine("docker"))._unsafeUnwrapErr()).toMatchObject({ type: "engine_refused", reason: "not_running" });
        expect(await service.missing()).toContain("engine");

        world.answering.add("docker");
        expect(await awaitOk(service.selectEngine("docker"))).toMatchObject({ selected: "docker" });
        expect(await service.missing()).not.toContain("engine");
    });

    test("an engine step that throws frees the gate and the next selection", async () => {
        let throws = true;
        const { world, service } = setupMachine({
            selectEngine: (rt) => {
                if (throws) return Promise.reject(new Error("the engine probe crashed"));
                world.selected = rt;
                return Promise.resolve(ok(undefined));
            },
        });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;

        await expect(service.selectEngine("podman")).rejects.toThrow("the engine probe crashed");
        expect(await service.missing()).toEqual([]);

        throws = false;
        expect(await awaitOk(service.selectEngine("podman"))).toMatchObject({ selected: "podman" });
    });

    test("a choice while a Postgres job runs is refused, and the engine stays", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.docker;
        const held = heldPostgresStack();
        world.stack = held.stack;
        const job = (await service.startPostgres({}))._unsafeUnwrap();

        expect((await service.selectEngine("podman"))._unsafeUnwrapErr()).toEqual({ type: "refused", message: "A Postgres setup job runs. Wait for its end." });
        expect(world.selections).toEqual([]);
        expect(world.selected).toBe(runtimes.docker);

        held.end(null);
        expect(await job).toBe(true);
    });
});

describe("the start of the proxy for the listing of the setup", () => {
    const always = (): boolean => true;
    const CHANGED = "The setup changed during the listing. List the models again.";

    /** A machine that waits only for its models, whose proxy start waits for `end`. `refusal` is the one that the start got. */
    function heldProxyStart() {
        const called = Promise.withResolvers<() => string | null>();
        const release = Promise.withResolvers<undefined>();
        let starts = 0;
        const machine = setupMachine({
            startProxy: (_rt, refusal) => {
                starts += 1;
                called.resolve(refusal);
                return release.promise.then((): Result<void, string> => ok(undefined));
            },
        });
        machine.world.selected = runtimes.docker;
        machine.world.postgresFinished = true;
        machine.world.credential = true;
        machine.world.embedding = EMBEDDING_LOCAL;
        return { ...machine, refusal: called.promise, end: () => release.resolve(undefined), starts: () => starts };
    }

    /** True when `work` did not settle after the pending microtasks and one timer turn. */
    async function waits(work: Promise<unknown>): Promise<boolean> {
        return Promise.race([work.then(() => false), Promise.sleep(5).then(() => true)]);
    }

    test("calls at the same time share one start, the service is busy until its end, and a later call starts again", async () => {
        const held = heldProxyStart();
        const starts = [held.service.startProxy(always), held.service.startProxy(always)];
        await held.refusal;
        expect(held.service.busy()).toBe(true);
        held.end();
        for (const start of starts) await awaitOk(start);
        expect([held.starts(), held.service.busy()]).toEqual([1, false]);
        await awaitOk(held.service.startProxy(always));
        expect(held.starts()).toBe(2);
    });

    test("scenario: a boot attempt during the start — the gate waits for the end of the start, then reads the steps", async () => {
        const held = heldProxyStart();
        const start = held.service.startProxy(always);
        const gate = held.service.missing();
        expect(await waits(gate)).toBe(true);
        held.end();
        await awaitOk(start);
        expect(await gate).toEqual(["models"]);
    });

    test("an engine selection and a Postgres job wait for the end of the start, and the start reads them as a refusal", async () => {
        for (const step of ["engine", "postgres"] as const) {
            const held = heldProxyStart();
            const start = held.service.startProxy(always);
            const refusal = await held.refusal;
            expect(refusal()).toBeNull();

            const work = step === "engine" ? held.service.selectEngine("docker") : held.service.startPostgres({});
            expect(await waits(work)).toBe(true);
            expect([held.world.selections, held.world.saves]).toEqual([[], []]);
            expect(refusal()).toBe(CHANGED);

            held.end();
            await awaitOk(start);
            expect((await work).isOk()).toBe(true);
        }
    });

    test("scenario: a state that changes during the start — a setup run, a direct connection, and a server that does not permit it refuse the write", async () => {
        const held = heldProxyStart();
        let permitted = true;
        const start = held.service.startProxy(() => permitted);
        const refusal = await held.refusal;
        expect(refusal()).toBeNull();

        held.world.setupRun = 4242;
        expect(refusal()).toBe(CHANGED);
        held.world.setupRun = null;
        held.world.connection = { mode: "direct", provider: "anthropic", invalid: false };
        expect(refusal()).toBe(CHANGED);
        held.world.connection = CLIPROXY_CONNECTION;
        permitted = false;
        expect(refusal()).toBe(CHANGED);

        held.end();
        await awaitOk(start);
    });

    test("a refused state starts nothing", async () => {
        const held = heldProxyStart();
        held.world.setupRun = 4242;
        expect((await held.service.startProxy(always))._unsafeUnwrapErr()).toBe(CHANGED);
        held.world.setupRun = null;
        held.world.postgresFinished = false;
        expect((await held.service.startProxy(always))._unsafeUnwrapErr()).toBe("The Postgres step of the setup is not complete.");
        held.world.postgresFinished = true;
        held.world.selected = null;
        expect((await held.service.startProxy(always))._unsafeUnwrapErr()).toBe("No container engine is selected.");
        expect([held.starts(), held.service.busy()]).toEqual([0, false]);
    });

    test("a start that throws gives its reason, and the next gate read passes", async () => {
        const { world, service } = setupMachine({ startProxy: () => Promise.reject(new Error("spawn docker EMFILE")) });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        world.embedding = EMBEDDING_LOCAL;
        expect((await service.startProxy(always))._unsafeUnwrapErr()).toContain("spawn docker EMFILE");
        expect(await service.missing()).toEqual(["models"]);
    });
});

// The settings route refuses a change of the engine or of the Postgres settings while `busy()` is true.
describe("the busy state of the setup service", () => {
    test("a fresh service is not busy", () => {
        expect(setupMachine().service.busy()).toBe(false);
    });

    test("an engine selection is busy from its start to its end", async () => {
        const held = heldEngineSelection();
        const selection = held.service.selectEngine("podman");
        await held.called;
        expect(held.service.busy()).toBe(true);
        held.end();
        await awaitOk(selection);
        expect(held.service.busy()).toBe(false);
    });

    test("a refused engine selection is not busy after its end", async () => {
        const { world, service } = setupMachine();
        world.answering.clear();
        expect((await service.selectEngine("docker"))._unsafeUnwrapErr()).toMatchObject({ type: "engine_refused", reason: "not_running" });
        expect(service.busy()).toBe(false);
    });

    test("a Postgres job is busy from the probe of its engine to the end of the job, also a job that fails", async () => {
        for (const fault of [null, { step: "containers", message: "the stack did not start", reason: null }] as const) {
            const probe = Promise.withResolvers<undefined>();
            const { world, service } = setupMachine({ probeEngine: () => probe.promise.then((): Result<void, EngineNotReadyError> => ok(undefined)) });
            world.selected = runtimes.docker;
            const held = heldPostgresStack();
            world.stack = held.stack;

            const started = service.startPostgres({});
            expect(service.busy()).toBe(true);
            probe.resolve(undefined);
            const job = (await started)._unsafeUnwrap();
            await held.called;
            expect(service.busy()).toBe(true);

            held.end(fault);
            expect(await job).toBe(fault === null);
            expect(service.busy()).toBe(false);
        }
    });

    test("a Postgres job that the engine refuses is not busy after the refusal", async () => {
        const { world, service } = setupMachine();
        world.selected = runtimes.podman;
        expect((await service.startPostgres({}))._unsafeUnwrapErr()).toMatchObject({ type: "refused" });
        expect(service.busy()).toBe(false);
    });

    // The production probe spawns the engine CLI, and a spawn that fails (EMFILE, a binary that went away) throws.
    test("a probe of the engine that throws leaves the service not busy: the throw reaches the caller, and a later job starts", async () => {
        let throws = true;
        const { world, service } = setupMachine({
            probeEngine: (): Promise<Result<void, EngineNotReadyError>> => {
                if (!throws) return Promise.resolve(ok(undefined));
                throws = false;
                return Promise.reject(new Error("spawn docker EMFILE"));
            },
        });
        world.selected = runtimes.docker;
        world.postgresFinished = true;
        world.credential = true;
        world.modelsChosen = true;
        world.embedding = EMBEDDING_LOCAL;

        await expect(service.startPostgres({})).rejects.toThrow("spawn docker EMFILE");

        expect(service.busy()).toBe(false);
        expect(await service.missing()).toEqual([]);
        const job = await awaitOk(service.startPostgres({}));
        expect(await job).toBe(true);
        expect(world.stackCalls).toHaveLength(1);
    });
});

describe("the watch of a setup run", () => {
    const identity = { version: "0.0.0-test", apiVersion: API_VERSION, startedAt: SETUP_CLOCK_START } as const;

    test("it starts a boot only when a server that waits for a setup run finds no live run", async () => {
        const waiting = heldBoot({ ...identity, phase: "setup_required", missing: ["terminal_setup", "embedding"], postgresJob: null });
        let run: number | null = 4242;
        const stop = watchSetupRun(waiting.boot, { setupRun: () => run }, 5);
        try {
            await Promise.sleep(30);
            expect(waiting.starts()).toBe(0);
            run = null;
            await until(() => waiting.starts() > 0);
            expect(waiting.requests()[0]).toBeUndefined();
        } finally {
            stop();
        }
    });

    test("it starts no boot in a phase that does not wait for a setup run", async () => {
        const otherStep = heldBoot({ ...identity, phase: "setup_required", missing: ["engine"], postgresJob: null });
        const booting = heldBoot({ ...identity, phase: "starting", boot: { attemptStartedAt: identity.startedAt, step: null, done: [] } });
        const stops = [watchSetupRun(otherStep.boot, { setupRun: () => null }, 5), watchSetupRun(booting.boot, { setupRun: () => null }, 5)];
        await Promise.sleep(30);
        for (const stop of stops) stop();
        expect([otherStep.starts(), booting.starts()]).toEqual([0, 0]);
    });
});

// The production reads of the gate, over the sandboxed config file. Each one only reads: the gate writes nothing.
describe("the production reads of the setup gate", () => {
    beforeEach(() => {
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
    });
    afterEach(() => {
        rmSync(env.configPath, { force: true });
    });

    test("a fresh config: no runtime, the cliproxy default with a valid models block, and an embedder that does not resolve", () => {
        expect(DEFAULT_SETUP_SERVICE_OPTS.selectedRuntime()).toBeNull();
        expect(DEFAULT_SETUP_SERVICE_OPTS.connection()).toMatchObject({ mode: "cliproxy", invalid: false });
        expect(DEFAULT_SETUP_SERVICE_OPTS.embedding()).toEqual({
            mode: "off",
            ready: false,
            reason: "not_configured",
            message: "Embeddings are not configured. Run `inflexa setup --embeddings local` to enable local embeddings.",
        });
        expect(existsSync(env.configPath)).toBe(false);
    });

    test("a configured config: the runtime, a direct connection, and an embedder that resolves", () => {
        writeConfig({
            telemetry: false,
            theme: "tokyo-night",
            leaderTimeout: 2000,
            runtime: "podman",
            embedding: { mode: "api-key", apiKey: "sk-test" },
            models: { connection: { mode: "direct", provider: "openai", baseURL: "https://gw.corp/v1" } },
        })._unsafeUnwrap();

        expect(DEFAULT_SETUP_SERVICE_OPTS.selectedRuntime()).toBe(runtimes.podman);
        expect(DEFAULT_SETUP_SERVICE_OPTS.connection()).toEqual({ mode: "direct", provider: "openai", invalid: false });
        expect(DEFAULT_SETUP_SERVICE_OPTS.embedding()).toEqual({ mode: "api-key", ready: true, reason: null, message: null });
    });

    test("the marker of a setup run: a live holder gives its pid, and a dead pid or a reused pid gives no holder (scenario: A marker of a run that is gone does not hold the boot)", () => {
        const marker = instanceLockPath(SETUP_RUN_LOCK_KEY);
        assertTestSandbox(marker);
        try {
            expect(DEFAULT_SETUP_SERVICE_OPTS.setupRunHolder()).toBeNull();

            expect(acquireInstanceLock(SETUP_RUN_LOCK_KEY).acquired).toBe(true);
            expect(DEFAULT_SETUP_SERVICE_OPTS.setupRunHolder()).toBe(process.pid);
            releaseInstanceLock(SETUP_RUN_LOCK_KEY);

            const exited = Bun.spawnSync([process.execPath, "-e", ""]);
            writeFileSync(marker, JSON.stringify({ ...ownProcessIdentity(), pid: exited.pid }));
            expect(DEFAULT_SETUP_SERVICE_OPTS.setupRunHolder()).toBeNull();

            // The pid of this live process with a different start: the pid of a run that is gone, given to a new process.
            writeFileSync(marker, JSON.stringify({ ...ownProcessIdentity(), start: "the start of a process that is gone" }));
            expect(DEFAULT_SETUP_SERVICE_OPTS.setupRunHolder()).toBeNull();
        } finally {
            rmSync(marker, { force: true });
        }
    });

    test("a models block that is not valid reads as `invalid`, and the gate passes its connection", () => {
        writeConfig({
            telemetry: false,
            theme: "tokyo-night",
            leaderTimeout: 2000,
            embedding: { mode: "off" },
            models: { connection: { mode: "cliproxy", provider: "anthropic" }, agents: { conversation: 123 } },
        })._unsafeUnwrap();
        expect(DEFAULT_SETUP_SERVICE_OPTS.connection()).toMatchObject({ mode: "cliproxy", provider: "anthropic", invalid: true });
    });
});
