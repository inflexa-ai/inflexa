import { err, ok, type Result } from "neverthrow";

import type { PostgresSettings } from "../api/machine.ts";
import type { EmbeddingSetup, SetupPostgresRequest } from "../api/setup.ts";
import type { OAuthAccountKind } from "../modules/infra/oauth_accounts.ts";
import { EngineNotReadyError, runtimes, type ContainerRuntime } from "../lib/container.ts";
import { present } from "../lib/present.ts";
import type { ConnectionMode } from "../modules/infra/compose.ts";
import type { PostgresConnection } from "../modules/infra/postgres_types.ts";
import type { ConfigError } from "../lib/config.ts";
import type { EngineRefusal, PostgresStackOpts, PostgresStepFault, SetupRefusal } from "../modules/infra/setup.ts";
import { createSetupService, type SetupConnection, type SetupService, type SetupServiceOpts } from "../server/setup.ts";

/** The first time of the clock of {@link setupMachine}, as ISO 8601. */
export const SETUP_CLOCK_START = "2026-12-07T08:00:00.000Z";

/** The Postgres settings that {@link fakeSetupOpts} reads. */
export const TEST_POSTGRES_SETTINGS: PostgresSettings = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", passwordSet: false };

/** The Postgres connection that the fake save of {@link fakeSetupOpts} gives. */
export const TEST_POSTGRES_CONNECTION: PostgresConnection = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };

/**
 * The {@link SetupServiceOpts} of a machine that needs no setup: Docker is selected and answers, the Postgres steps
 * finished, the model connection is direct, each agent has a model choice, and the local embedder resolves. Each step succeeds and touches no engine, no file, and no network.
 * `over` replaces the reads and the steps that a test steers.
 */
export function fakeSetupOpts(over: Partial<SetupServiceOpts> = {}): SetupServiceOpts {
    return {
        setupRunHolder: () => null,
        selectedRuntime: () => runtimes.docker,
        probeEngine: () => Promise.resolve(ok(undefined)),
        postgresFinished: () => true,
        connection: () => ({ mode: "direct", provider: "anthropic", invalid: false }),
        providerCredentials: () => Promise.resolve({ present: false, email: null }),
        modelsChosen: () => true,
        embedding: () => EMBEDDING_LOCAL,
        postgresSettings: () => TEST_POSTGRES_SETTINGS,
        selectEngine: () => Promise.resolve(ok(undefined)),
        savePostgres: () => Promise.resolve(ok(TEST_POSTGRES_CONNECTION)),
        provisionStack: () => Promise.resolve(ok(undefined)),
        startProxy: () => Promise.resolve(ok(undefined)),
        now: () => new Date(SETUP_CLOCK_START),
        ...over,
    };
}

/** A setup service whose gate passes, thus a test that does not exercise the setup keeps the boot and the routes as before. */
export function idleSetup(): SetupService {
    return createSetupService(fakeSetupOpts());
}

/** The built-in local embedder, which resolves. */
export const EMBEDDING_LOCAL: EmbeddingSetup = { mode: "local", ready: true, reason: null, message: null };

/** The embedder of a fresh config: the mode `off` does not resolve. */
export const EMBEDDING_OFF: EmbeddingSetup = {
    mode: "off",
    ready: false,
    reason: "not_configured",
    message: "Embeddings are not configured. Run `inflexa setup --embeddings local` to enable local embeddings.",
};

/** A cliproxy connection to the `claude` account kind, with a valid `models` block. */
export const CLIPROXY_CONNECTION: SetupConnection = { mode: "cliproxy", provider: "anthropic", invalid: false };

/** One call of the fake Postgres stack: the arguments that the job gave. */
export type StackCall = { rt: ContainerRuntime; mode: ConnectionMode; conn: PostgresConnection; force: boolean; start: boolean };

/** The machine of {@link setupMachine}: the reads that a test changes, and the calls of each step. */
export type SetupWorld = {
    /** The pid of the live `inflexa setup` run that holds its marker, or `null`. */
    setupRun: number | null;
    selected: ContainerRuntime | null;
    answering: Set<ContainerRuntime["id"]>;
    postgresFinished: boolean;
    connection: SetupConnection;
    credential: boolean;
    /** Whether each agent has a saved model choice. */
    modelsChosen: boolean;
    /** The email of each account kind in the credential files of the proxy. */
    emails: Partial<Record<OAuthAccountKind, string>>;
    embedding: EmbeddingSetup;
    probes: ContainerRuntime["id"][];
    selections: ContainerRuntime["id"][];
    saves: SetupPostgresRequest[];
    stackCalls: StackCall[];
    stack: (opts: PostgresStackOpts) => Promise<Result<void, PostgresStepFault>>;
};

/**
 * A machine for the setup service: each read is a field that the test changes, each step records its calls, and the
 * clock moves one second at each read from {@link SETUP_CLOCK_START}. An engine answers when `answering` holds it, and
 * the engine step refuses each other engine with the message of its probe. `stack` runs the Postgres steps after the
 * settings, and a test replaces it.
 */
export function setupMachine(over: Partial<SetupServiceOpts> = {}): { world: SetupWorld; service: SetupService } {
    let clock = Date.parse(SETUP_CLOCK_START);
    const world: SetupWorld = {
        setupRun: null,
        selected: null,
        answering: new Set(["docker"]),
        postgresFinished: false,
        connection: CLIPROXY_CONNECTION,
        credential: false,
        modelsChosen: false,
        emails: {},
        embedding: EMBEDDING_OFF,
        probes: [],
        selections: [],
        saves: [],
        stackCalls: [],
        stack: () => Promise.resolve(ok(undefined)),
    };
    const opts = fakeSetupOpts({
        setupRunHolder: () => world.setupRun,
        selectedRuntime: () => world.selected,
        probeEngine: (rt) => {
            world.probes.push(rt.id);
            return Promise.resolve(
                world.answering.has(rt.id) ? ok(undefined) : err(new EngineNotReadyError(`${rt.label} is installed but not running.`, "not_running")),
            );
        },
        postgresFinished: () => world.postgresFinished,
        connection: () => world.connection,
        providerCredentials: (kind) => Promise.resolve({ present: world.credential, email: kind === undefined ? null : (world.emails[kind] ?? null) }),
        modelsChosen: () => world.modelsChosen,
        embedding: () => world.embedding,
        selectEngine: (rt, refusal) => {
            if (!world.answering.has(rt.id)) {
                return Promise.resolve(err({ type: "engine_refused", reason: "not_running", message: `${rt.label} is installed but not running.` }));
            }
            const refused = refusal();
            if (refused !== null) return Promise.resolve(err({ type: "refused", message: refused }));
            world.selections.push(rt.id);
            world.selected = rt;
            return Promise.resolve(ok(undefined));
        },
        savePostgres: (answered) => {
            world.saves.push(answered);
            return Promise.resolve(ok(TEST_POSTGRES_CONNECTION));
        },
        provisionStack: (rt, mode, conn, stackOpts) => {
            world.stackCalls.push({ rt, mode, conn, force: stackOpts.force, start: stackOpts.start });
            return world.stack(stackOpts);
        },
        now: () => {
            const now = new Date(clock);
            clock += 1000;
            return now;
        },
        ...over,
    });
    return { world, service: createSetupService(opts) };
}

/** A Postgres stack whose steps the test runs one at a time, and whose end the test decides. `called` settles when the job calls it. */
export function heldPostgresStack(): {
    readonly stack: (opts: PostgresStackOpts) => Promise<Result<void, PostgresStepFault>>;
    readonly called: Promise<void>;
    readonly opts: () => PostgresStackOpts;
    end(fault: PostgresStepFault | null): void;
    fail(cause: unknown): void;
} {
    let given: PostgresStackOpts | null = null;
    const outcome = Promise.withResolvers<PostgresStepFault | null>();
    const called = Promise.withResolvers<undefined>();
    return {
        called: called.promise,
        stack: (stackOpts) => {
            given = stackOpts;
            called.resolve(undefined);
            // `ok`/`err` stay in return position, where the must-use rule sees the Result consumed.
            return outcome.promise.then((fault): Result<void, PostgresStepFault> => (fault === null ? ok(undefined) : err(fault)));
        },
        opts: () => present(given),
        end: (fault) => outcome.resolve(fault),
        fail: (cause) => outcome.reject(cause),
    };
}

/**
 * A machine of {@link setupMachine} with Docker selected and each other step done, whose engine step waits until the
 * test calls `end`. `called` settles when the step starts. The step then selects the engine that it got.
 */
export function heldEngineSelection(): { world: SetupWorld; service: SetupService; called: Promise<void>; end(): void } {
    const called = Promise.withResolvers<undefined>();
    const release = Promise.withResolvers<undefined>();
    const machine = setupMachine({
        selectEngine: (rt, refusal) => {
            called.resolve(undefined);
            return release.promise.then((): Result<void, SetupRefusal | EngineRefusal | ConfigError> => {
                const refused = refusal();
                if (refused !== null) return err({ type: "refused", message: refused });
                machine.world.selections.push(rt.id);
                machine.world.selected = rt;
                return ok(undefined);
            });
        },
    });
    machine.world.selected = runtimes.docker;
    machine.world.postgresFinished = true;
    machine.world.credential = true;
    machine.world.modelsChosen = true;
    machine.world.embedding = EMBEDDING_LOCAL;
    return { ...machine, called: called.promise, end: () => release.resolve(undefined) };
}
