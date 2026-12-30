import { afterEach, beforeEach, describe, expect, onTestFinished, test } from "bun:test";
import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { randomUUIDv7 } from "bun";
import { z } from "zod";
import { ok, okAsync, err, errAsync, type Result, type ResultAsync } from "neverthrow";
import {
    createAskGateway,
    createCitationResolver,
    createNoopUsageRecorder,
    createPostgresMemory,
    createSandboxClient,
    fixedTurnAgent,
    makeLocalAuth,
    REPORT_ASSETS,
    type ChatTurns,
    type CoreRuntimeDeps,
    type CreateSandboxClientConfig,
    type EmbeddingProvider,
    type LlmUsageRecord,
    type MemoryPortError,
    type ThreadAgentResolver,
} from "@inflexa-ai/harness";
import { inProcessChatTurns } from "@inflexa-ai/harness/testing";

import { ContainerRuntimeError, runtimes, type DetectedExecutor } from "../../../lib/container.ts";
import { env } from "../../../lib/env.ts";
import { readConfig, writeConfig } from "../../../lib/config.ts";
import { errorOf } from "../../../lib/cause.ts";
import { createCredentialSource, type Credential, type CredentialError, type CredentialScheme, type CredentialSource } from "../../../lib/credential.ts";
import { instanceLockPath, processIdentity } from "../../../lib/lock.ts";
import { addLogStream, flushLogs } from "../../../lib/log.ts";
import { claimStoreFlight, deleteStoreFlight, insertAnalysis, insertAnchor } from "../../../db/primary_mutation.ts";
import { fakeFetch, respondWith, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import type { ChatSetupError, ModelAccess } from "../../proxy/models.ts";
import { HELPER_SECRET_PARTS, helperSecretFile } from "../../../test_support/helper_secret.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import {
    bootHarnessRuntime,
    buildAuthInjectingFetch,
    cliRunAuthorizer,
    farmIdOf,
    SOURCE_PROFILE_USER,
    describeBootError,
    makeReportAssetLookup,
    resolveChatCredential,
    electAutoModel,
    withPoolMissRemedy,
    __resetHarnessRuntimeForTest,
    type BootSeams,
} from "../runtime.ts";
import { agentProviderInner, currentAgentModels } from "../agent_switch.ts";
import { modelKeyValue } from "../../customization/credentials.ts";
import { resolveModelConnection, type AgentEffort, type AgentName, type ResolvedHarnessConfig, type ResolvedModelConnection } from "../config.ts";
import { Bus } from "../../../lib/bus.ts";
import { present } from "../../../lib/present.ts";
import type { StampedEvent } from "../../../types/events.ts";
import { buildChatSession } from "../turn.ts";
import { freshDb } from "../../../test_support/db.ts";
import { captureLog } from "../../../test_support/log_capture.ts";
import { buildAgentSession } from "../../../test_support/builders.ts";
import { awaitOk } from "../../../test_support/result.ts";

const VM_DOCKER: DetectedExecutor = { executor: { kind: "vm", bindOwnership: "masked" }, ociRuntime: undefined, podmanVersion: undefined };

const observerFallbackRecordSchema = z.looseObject({
    msg: z.string().optional(),
    level: z.number().optional(),
    observerModel: z.string().optional(),
    chatModel: z.string().optional(),
});

const backfillLogRecordSchema = z.looseObject({
    msg: z.string().optional(),
    module: z.string().optional(),
    type: z.string().optional(),
    op: z.string().optional(),
});

/** A direct connection to a provider with no conventional small model, thus each case names its observer model. */
function directConnection(overrides: Partial<Extract<ResolvedModelConnection, { mode: "direct" }>> = {}): ResolvedModelConnection {
    return {
        mode: "direct",
        provider: "deepseek",
        baseURL: "https://api.deepseek.com/v1",
        protocol: "openai-compatible",
        ...overrides,
        agents: { observer: "deepseek-chat", ...overrides.agents },
    };
}

/**
 * Save `connection` as the `models` block of the config.json of the sandbox, until the end of the test. A source of a
 * stored key does not read it: the stored value names its own endpoint.
 */
function saveConnection(connection: Record<string, unknown>): void {
    assertTestSandbox(env.configPath);
    writeConfig({ ...readConfig(), models: { connection } })._unsafeUnwrap();
    onTestFinished(() => rmSync(env.configPath, { force: true }));
}

/** One effort for each role, for a case about which roles share a model: the inner key then turns on the model only. */
const UNIFORM_EFFORTS: Readonly<Record<AgentName, AgentEffort>> = { conversation: "medium", sandbox: "medium", observer: "medium" };

/** A cliproxy connection with the given provider and optional agent overrides — for the boot resolution tests. */
function cliproxyConnection(provider: string, agents: ResolvedModelConnection["agents"] = {}): ResolvedModelConnection {
    return { mode: "cliproxy", provider, agents };
}

/** The skills folder of the last `testConfig()` call. It stays empty in a test that never calls it. */
let skillsDir = "";

/**
 * The `core` bundle the last boot handed to the harness — i.e. exactly what `assembleCoreRuntime`
 * receives. Captured rather than asserted inline so the seam-wiring tests can interrogate it after the
 * fact instead of piling more expectations into the `boot` stub.
 */
let lastCore: CoreRuntimeDeps | null = null;
let lastChatTurns: ChatTurns | null = null;

function testConfig(overrides: Partial<ResolvedHarnessConfig> = {}): ResolvedHarnessConfig {
    skillsDir = join(tmpdir(), `harness-runtime-test-skills-${randomUUIDv7()}`);
    mkdirSync(skillsDir, { recursive: true });
    return {
        model: "claude-test-model",
        sandboxImage: "ghcr.io/inflexa-ai/sandbox-base:latest",
        resourcePolicy: { perStep: { maxCpu: 1, maxMemoryGb: 1, maxGpuCount: 0 }, budget: { cpu: 1, memoryGb: 1 } },
        skillsDir,
        ...overrides,
    };
}

/** A resolved-embedder stand-in with the api-key default width; never actually embeds in these offline tests. */
function fakeEmbedding(): EmbeddingProvider {
    return {
        dimensions: 1536,
        embed: (texts) => okAsync(texts.map(() => new Array<number>(1536).fill(0))),
    };
}

/** A double that records its name in `calls`, then answers with `answer()`. A throw from `answer` rejects. */
function recorded<T>(calls: string[], name: string, answer: () => T): () => Promise<T> {
    return () =>
        Promise.try(() => {
            calls.push(name);
            return answer();
        });
}

// Seams that record their call order and succeed. The pool/providers built
// between them are pure construction (pg pools connect lazily), so the boot
// path runs fully offline.
function recordingSeams(calls: string[]): BootSeams {
    return {
        // Default to a docker pin on a VM engine: no socket, and the image user.
        resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () => ok({ runtime: runtimes.docker, socketPath: undefined, detected: VM_DOCKER })),
        ensurePostgresLogin: () => Promise.resolve(ok({ host: "localhost", port: 5, database: "d", user: "u", password: "p" })),
        ensurePostgres: recorded(calls, "postgres", () => ok(undefined)),
        // Real construction (pure, connects lazily) so the offline boot runs unchanged;
        // the engine-wiring tests below swap this for a capturing variant.
        createSandbox: createSandboxClient,
        readKey: recorded(calls, "readKey", () => ok("proxy-key")),
        readModelApiKey: () => {
            calls.push("readModelApiKey");
            return ok("direct-model-key");
        },
        readStoredModelKey: () => {
            calls.push("readStoredModelKey");
            return Promise.resolve(undefined);
        },
        resolveModel: recorded(calls, "resolveModel", () => ok("claude-from-proxy")),
        checkModelAccess: (_apiKey, model) => {
            calls.push(`checkModelAccess ${model}`);
            return Promise.resolve("served");
        },
        readTextOnlyModels: () => Promise.resolve(new Set()),
        probeContextWindow: () => Promise.resolve({ type: "not_probed" }),
        resolveEmbedding: () => {
            calls.push("resolveEmbedding");
            return ok(fakeEmbedding());
        },
        boot: async (deps) => {
            calls.push("boot");
            lastCore = deps.core;
            // The shape assertions that used to live in the `assemble` seam now
            // inspect `deps.core`: the real `bootHarness` calls `assembleCoreRuntime`
            // over it internally (child-before-parent registration is the harness's
            // invariant, proven by the harness's own boot test). So this offline seam
            // asserts the deps arrived shaped correctly, runs the embedder's
            // pre-launch hook, and returns the registered callables + a no-op shutdown.
            const { workflows, conversation } = deps.core;
            // The sandbox-step child carries the static agent deps that the harness builds each step agent
            // over, and the bus-adapter artifact registry (its `register`/`sync` translate a step's
            // artifacts into `prov.*` events).
            expect(workflows.sandboxStep.agentDeps.model).toBe(workflows.sandboxStep.model);
            expect(typeof workflows.sandboxStep.artifactRegistry.register).toBe("function");
            expect(typeof workflows.sandboxStep.artifactRegistry.sync).toBe("function");
            // The parent builder receives the registered child callable and wires the
            // bridge's provenance seam, whose run emit is the optional run-lifecycle observer
            //. Exercise it with a stand-in child callable.
            const child = () => Promise.resolve({ status: "complete" as const, durationMs: 0, finishReason: null, error: null });
            const executeAnalysisDeps = workflows.buildExecuteAnalysis(child);
            expect(executeAnalysisDeps.sandboxStepCallable).toBe(child);
            expect(present(executeAnalysisDeps.provenance).emitRunEvent).toBeInstanceOf(Function);
            // The data-profile bundle carries the workspace-root seam every consumer
            // shares plus the RESOLVED provider instance advertising its
            // index width. The ONE resolver instance built at boot threads to every
            // bundle, so identity (not just shape) is the invariant.
            expect(workflows.dataProfile.resolveWorkspaceRoot).toBeInstanceOf(Function);
            expect(workflows.dataProfile.resolveWorkspaceRoot).toBe(workflows.sandboxStep.resolveWorkspaceRoot);
            expect(workflows.dataProfile.resolveWorkspaceRoot).toBe(conversation.resolveWorkspaceRoot);
            expect(workflows.dataProfile.embedding.dimensions).toBe(1536);
            expect(typeof workflows.dataProfile.embedding.embed).toBe("function");
            // The conversation bundle carries the shared launcher.
            expect(typeof conversation.runLauncher.launchWith).toBe("function");
            // The Logger seam reaches every conversation tool that takes one — the planner of `start_agent`
            // above all, which drives a whole sub-agent loop and writes no ledger row, so its
            // records are the only account of an invocation. `ConversationAgentDeps.logger` is
            // OPTIONAL and falls back to `createNoopLogger()`, so omitting this field is not a
            // type error and not a runtime error: it silently discards every diagnostic. That
            // is how a planner failing for nine minutes produced an empty log, and this
            // assertion is what makes the omission fail loudly instead.
            expect(conversation.logger).toBeDefined();
            expect(typeof conversation.logger?.named).toBe("function");
            // The embedder hands the harness its agent catalog and its own no-op
            // telemetry (the CLI owns OTel); the boot handle owns state init, the
            // connection budget, assemble, and launch itself.
            expect(typeof deps.core.catalogs.for).toBe("function");
            expect(deps.initTelemetry).toBeInstanceOf(Function);
            // Run the embedder's pre-launch hook so its sweep → agent-switch install →
            // crons execute in order, exactly as the real `bootHarness` runs it after
            // registration and before launch.
            await deps.beforeLaunch?.();
            const agents: ThreadAgentResolver = {
                forThread: () => ok(fixedTurnAgent({ id: "conversation-agent", systemPrompt: "", model: "claude-test-model", tools: [], maxIterations: 50 })),
            };
            // The gateway and the chat turns stand in the way `assembleCoreRuntime` builds them: one gateway,
            // shared by the turn, and the recorder and the conversation provider of `core`. The real
            // constructor connects lazily, and the offline boot runs no turn.
            const askGateway = createAskGateway({ pool: conversation.pool });
            const chatTurns = inProcessChatTurns({
                pool: conversation.pool,
                agents,
                provider: conversation.provider,
                observer: conversation.observer,
                usageRecorder: deps.core.usageRecorder ?? createNoopUsageRecorder(),
                askGateway,
                resolveProjectView: deps.core.resolveProjectView,
                readAccess: conversation.workspaceFs.readAccess,
            });
            lastChatTurns = chatTurns;
            return {
                runtime: {
                    agents,
                    askGateway,
                    chatTurns,
                    // The offline boot never pauses work, thus the list is empty and no work resumes.
                    work: {
                        list: () => Promise.resolve([]),
                        listByAnalyses: () => Promise.resolve([]),
                        threadsWaitingForPerson: () => Promise.resolve([]),
                        attention: () => Promise.resolve([]),
                        stop: () => Promise.resolve({ kind: "not_found" }),
                        resume: () => Promise.resolve({ kind: "not_found" }),
                        hold: () => Promise.resolve({ kind: "not_found" }),
                    },
                    runCanceler: { cancel: () => Promise.reject(new Error("the offline boot cancels no run")) },
                    hasLiveSandbox: () => Promise.resolve(false),
                    // The offline boot never drives a report turn, thus this anchor never runs. A
                    // failed arm is the minimal stand-in — a ready arm would build a full durable
                    // session-state row that no assertion here reads.
                    reportSession: { ensureSessionState: () => Promise.resolve({ outcome: "failed", kind: "unavailable", detail: "offline boot stub" }) },
                    workflows: {
                        executeAnalysis: () =>
                            Promise.resolve({
                                runId: "",
                                workflowId: "",
                                status: "completed",
                                completedSteps: [],
                                failedSteps: [],
                                canceledSteps: [],
                            }),
                        sandboxStep: () => Promise.resolve({ status: "complete", durationMs: 0, finishReason: null, error: null }),
                        indexRootProfile: async () => {},
                        extractValues: () => Promise.resolve(ok({})),
                        deriveTableExec: () =>
                            Promise.resolve(
                                ok({
                                    execId: "",
                                    exitCode: 0,
                                    stdout: "",
                                    stderr: "",
                                    durationMs: 0,
                                    timedOut: false,
                                }),
                            ),
                    },
                    // `CoreRuntime` requires the resolver `assembleCoreRuntime` builds; the
                    // real (pure, network-lazy) constructor stands in here, matching how this
                    // seam uses the real `createSandboxClient` above.
                    citationResolver: createCitationResolver(),
                    memory: createPostgresMemory({ pool: conversation.pool }),
                    // The offline boot approves no plan, thus the stand-in refuses every thread.
                    launchPlanRun: () => errAsync({ type: "plan_not_found", planId: "pln-1" }),
                    approvePlan: () => errAsync({ type: "thread_not_found" }),
                    retryRun: () => errAsync({ type: "run_not_found", runId: "" }),
                    // The offline boot profiles no source.
                    refreshIndexRootFacts: () => okAsync({ kind: "empty" }),
                    triggerIndexRootProfile: () =>
                        errAsync({
                            kind: "store_failed",
                            cause: { type: "query_failed", op: "test", cause: new Error("the offline boot profiles no source") },
                        }),
                    removeIndexRootProfiles: () => okAsync(undefined),
                    // The offline boot indexes no file, thus no row moves.
                    moveAnalysisToProject: () => okAsync(false),
                    // The offline boot opens no MCP connection, thus there is nothing to close.
                    closeMcpConnections: () => Promise.resolve(),
                    closeSignals: () => Promise.resolve(),
                    backgroundCalls: { sweep: () => Promise.resolve(0), drain: () => Promise.resolve(), wakeWaiting: () => Promise.resolve(0) },
                    mcpServerFailures: { of: () => new Map(), all: () => new Map() },
                    // The offline boot holds no report.
                    reports: {
                        draftView: () => Promise.resolve(ok(null)),
                        versionView: () => Promise.resolve(ok(null)),
                        html: () => Promise.resolve(ok("")),
                        docx: () => Promise.resolve(ok(new Uint8Array())),
                    },
                    runs: {
                        decisionsOf: () => Promise.resolve([]),
                        personMessagesOf: () => Promise.resolve([]),
                        openAsksOf: () => Promise.resolve([]),
                        openAsksOfRuns: () => Promise.resolve([]),
                        answerAsk: () => Promise.resolve({ kind: "not_found" }),
                    },
                },
                shutdown: async () => {},
            };
        },
        sweepEphemeral: recorded(calls, "sweepEphemeral", () => undefined),
        // The ask-expiry sweep is a seam for the same reason `sweepEphemeral` is:
        // it lets `beforeLaunch` run offline with no live ask ledger to query.
        sweepAsks: recorded(calls, "sweepAsks", () => 0),
        // The backfill reads the live history tables, thus the offline boot stands in for it.
        backfillMessageIds: () => {
            calls.push("backfillMessageIds");
            return okAsync({ rows: 0, ids: 0 });
        },
        registerNotificationSweep: () => {
            calls.push("registerNotificationSweep");
        },
        probeEmbedding: recorded(calls, "probeEmbedding", () => ok(undefined)),
    };
}

// A successful boot's `acquireInstanceLock(RUNTIME_LOCK_KEY)` does a real `mkdirSync`/`writeFileSync`
// under `env.locksDir`. env.ts's import-time backstop only fires under NODE_ENV=test — a shell that
// pre-exported NODE_ENV (e.g. `NODE_ENV=development bun test`) disables it, and bun does not force it —
// so this per-file guard is the belt-and-suspenders that keeps the boot tests off the developer's REAL
// ~/.local/share/inflexa/locks. It throws unless the bunfig preload stamped INFLEXA_TEST_SANDBOX and the
// path lives inside it (see test_support/sandbox.ts).
beforeEach(() => {
    assertTestSandbox(env.locksDir);
});

afterEach(() => {
    __resetHarnessRuntimeForTest();
    lastCore = null;
    if (skillsDir !== "") rmSync(skillsDir, { recursive: true, force: true });
    skillsDir = "";
});

describe("bootHarnessRuntime", () => {
    test("boots in the contract order: prereqs → postgres → bootHarness (which runs the embedder's beforeLaunch: sweep → crons)", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() });

        const runtime = result._unsafeUnwrap();
        // The embedding provider resolves first (local-embeddings boots ahead of the
        // proxy key). This root then resolves Postgres and hands the harness's
        // `bootHarness` the deps; the harness owns skills validation, state init, the
        // connection budget, assemble, and launch (each proven by the harness's own
        // boot test, not re-asserted here). The embedder's `beforeLaunch` hook — which
        // `bootHarness` runs after registration and before launch — cancels stale
        // legacy ephemeral rows, installs the agent switch, then registers the
        // sandbox-hygiene crons.
        expect(calls).toEqual([
            "resolveEmbedding",
            "readKey",
            "probeEmbedding",
            "checkModelAccess claude-haiku-5-5",
            "resolveSandboxEngine",
            "postgres",
            "boot",
            "sweepEphemeral",
            "sweepAsks",
            "backfillMessageIds",
            "registerNotificationSweep",
        ]);
        // No `models.agents` and a single `harness.model` (claude-test-model): all roles resolve to it.
        // Each role carries its own swappable HANDLE (so a later live switch of one agent re-points only
        // that agent). Roles on the same model AND effort share ONE inner. The default efforts
        // differ, thus the roles do not share here.
        expect(runtime.conversation.model).toBe("claude-test-model");
        expect(runtime.sandbox.model).toBe("claude-test-model");
        expect(agentProviderInner(runtime.conversation.provider)).not.toBe(agentProviderInner(runtime.sandbox.provider));
        // The assembled conversation agent + its agent provider are on the handle (the chat turn drives
        // the conversation agent on `conversation.provider`). The agent is reached by thread
        // type through the resolver — `conversation` resolves to the assembled conversation agent.
        expect(runtime.agents.forThread("conversation")._unsafeUnwrap().id).toBe("conversation-agent");
        expect(runtime.conversation.provider).toBeDefined();
        // The approval of a plan is the function that the core runtime bound, not a second binding.
        expect(runtime.approvePlan).toBeInstanceOf(Function);
        expect(runtime.launchPlanRun).toBeInstanceOf(Function);
    });

    test("delegates the boot tail to bootHarness once, and its beforeLaunch hook runs the legacy sweep before registering crons", async () => {
        const calls: string[] = [];
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() }));

        const boot = calls.indexOf("boot");
        const sweep = calls.indexOf("sweepEphemeral");
        // The harness owns the whole boot tail (state init → connection budget →
        // assemble → beforeLaunch → launch), so this root calls `boot` exactly once
        // and never re-drives those steps itself. Schema init / assemble / launch are
        // the harness's job — proven by the harness's own boot test, not observable
        // in this offline seam.
        expect(boot).toBeGreaterThanOrEqual(0);
        expect(calls.filter((c) => c === "boot")).toHaveLength(1);
        // The embedder's `beforeLaunch` hook (which `bootHarness` runs after
        // registration and before launch) sweeps legacy stale rows FIRST, then
        // registers the sandbox-hygiene crons — all after `boot` is entered.
        expect(boot).toBeLessThan(sweep);
        expect(sweep).toBeLessThan(calls.indexOf("registerNotificationSweep"));
    });

    test("its beforeLaunch hook registers the notification sweep", async () => {
        const calls: string[] = [];
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() }));

        // The cron registers inside `beforeLaunch`, which `bootHarness` runs before
        // it launches DBOS — so it records after `boot` is entered. The sandbox
        // reconciler registers with the harness runtime, not here.
        expect(calls.indexOf("registerNotificationSweep")).toBeGreaterThan(calls.indexOf("boot"));
    });

    test("a failed message id backfill logs a warning and the boot completes", async () => {
        const calls: string[] = [];
        const records: { msg?: string; module?: string; type?: string; op?: string }[] = [];
        let open = true;
        addLogStream({
            write(chunk: string): void {
                if (!open) return;
                // The logger writes one JSON object per record, and the test reads only the fields of the backfill warning.
                const record = JSON.parseWith(chunk, backfillLogRecordSchema);
                if (record?.msg?.includes("message id backfill") === true) records.push(record);
            },
        });
        const seams: BootSeams = {
            ...recordingSeams(calls),
            backfillMessageIds: () => {
                calls.push("backfillMessageIds");
                return errAsync({ type: "mutation_failed", op: "backfill-message-ids", cause: new Error("connection reset") });
            },
        };
        try {
            const result = await bootHarnessRuntime({ seams, config: testConfig() });
            await flushLogs();

            expect(result.isOk()).toBe(true);
            expect(calls.indexOf("backfillMessageIds")).toBeGreaterThan(calls.indexOf("sweepAsks"));
            expect(calls.indexOf("registerNotificationSweep")).toBeGreaterThan(calls.indexOf("backfillMessageIds"));
            expect(records).toHaveLength(1);
            expect(records[0]).toMatchObject({ module: "harness", type: "mutation_failed", op: "backfill-message-ids" });
        } finally {
            open = false;
        }
    });

    test("a failed prereq fires no workflow or scheduled registration", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            ensurePostgres: recorded(calls, "postgres", () => err({ type: "ready_timeout", message: "pg_isready timed out" })),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result.isErr()).toBe(true);
        // A failed prereq short-circuits before the harness boot is even entered, so
        // neither `bootHarness` nor anything its `beforeLaunch` hook drives runs.
        for (const name of ["boot", "sweepEphemeral", "backfillMessageIds", "registerNotificationSweep"]) {
            expect(calls).not.toContain(name);
        }
    });

    test("resolves the model from the proxy only when config has none — all roles share the ONE auto-resolve", async () => {
        const calls: string[] = [];
        const runtime = (
            await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig({ model: null }), efforts: UNIFORM_EFFORTS })
        )._unsafeUnwrap();

        // All roles fall through to the proxy default; the auto-resolve is memoized, so `/models` is hit
        // ONCE and, at one effort, all swappable handles delegate to the resulting id's single provider instance.
        expect(runtime.conversation.model).toBe("claude-from-proxy");
        expect(runtime.sandbox.model).toBe("claude-from-proxy");
        expect(agentProviderInner(runtime.sandbox.provider)).toBe(agentProviderInner(runtime.conversation.provider));
        expect(calls.filter((c) => c === "resolveModel")).toHaveLength(1);
    });

    test("second boot reuses the runtime without re-running any seam", async () => {
        const calls: string[] = [];
        const seams = recordingSeams(calls);
        const first = (await bootHarnessRuntime({ seams, config: testConfig() }))._unsafeUnwrap();
        const countAfterFirst = calls.length;

        const second = (await bootHarnessRuntime({ seams, config: testConfig() }))._unsafeUnwrap();
        expect(second).toBe(first);
        expect(calls).toHaveLength(countAfterFirst);
    });

    test("two concurrent boots share one in-flight attempt: seams run once, both callers get the same runtime", async () => {
        const calls: string[] = [];
        const seams = recordingSeams(calls);
        const cfg = testConfig();
        // Both calls are issued BEFORE the first settles. The second must ride the first's memoized
        // in-flight promise rather than start a second registration cohort — which would throw in DBOS
        // re-registration and release the shared runtime lock out from under the first boot's live engine.
        const [r1, r2] = await Promise.all([bootHarnessRuntime({ seams, config: cfg }), bootHarnessRuntime({ seams, config: cfg })]);

        const runtime = r1._unsafeUnwrap();
        expect(r2._unsafeUnwrap()).toBe(runtime); // one runtime, shared by both callers
        // The whole sequence ran exactly once — `boot` (the harness boot tail: assemble
        // + launch) appears a single time, so no second boot registered anything.
        expect(calls.filter((c) => c === "boot")).toHaveLength(1);
    });

    test("unavailable Postgres short-circuits before register/launch", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            ensurePostgres: recorded(calls, "postgres", () => err({ type: "ready_timeout", message: "pg_isready timed out" })),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "postgres_unavailable" });
        expect(calls).toEqual(["resolveEmbedding", "readKey", "probeEmbedding", "checkModelAccess claude-haiku-5-5", "resolveSandboxEngine", "postgres"]);
    });

    test("an unresolved embedder fails before any side effect past resolution", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveEmbedding: () => {
                calls.push("resolveEmbedding");
                return err({ type: "embeddings_not_configured", message: "Embeddings are not configured." });
            },
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "embedding_unresolved", cause: { type: "embeddings_not_configured" } });
        expect(calls).toEqual(["resolveEmbedding"]);
    });

    test("a failing embedder probe blocks before postgres/launch", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            probeEmbedding: recorded(calls, "probeEmbedding", () => err({ kind: "embed_failed", detail: "HTTP 404" })),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "embedding_probe_failed", detail: "HTTP 404" });
        expect(calls).toEqual(["resolveEmbedding", "readKey", "probeEmbedding"]);
    });

    test("a wrong-dimension embedding model blocks before postgres/launch", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            probeEmbedding: recorded(calls, "probeEmbedding", () => err({ kind: "dimension_mismatch", expected: 1536, actual: 768 })),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "embedding_dimension_mismatch", expected: 1536, actual: 768 });
        expect(calls).toEqual(["resolveEmbedding", "readKey", "probeEmbedding"]);
    });

    test("an invalid harness config block fails before any side effect", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ configError: { issues: "harness.skillsDir: expected string" } }),
        });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "harness_config_invalid", issues: "harness.skillsDir: expected string" });
        expect(calls).toEqual([]);
    });

    test("an auto-resolved model whose family mismatches the configured provider is rejected at boot", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveModel: recorded(calls, "resolveModel", () => ok("gemini-2.5-pro")),
        };
        // The default connection is cliproxy/anthropic, so this degenerates to exactly the old
        // Claude-only check: a gemini id does not match the anthropic family.
        const result = await bootHarnessRuntime({
            seams,
            config: testConfig({ model: null }),
            connection: cliproxyConnection("anthropic"),
        });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "model_provider_mismatch", provider: "anthropic", model: "gemini-2.5-pro" });
        expect(calls).not.toContain("postgres");
    });

    test("an auto-resolved model whose family matches the configured provider boots (non-anthropic cliproxy account)", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveModel: recorded(calls, "resolveModel", () => ok("gpt-4o")),
        };
        const result = await bootHarnessRuntime({
            seams,
            config: testConfig({ model: null }),
            connection: cliproxyConnection("openai"),
        });

        expect(result._unsafeUnwrap().sandbox.model).toBe("gpt-4o");
        expect(calls).toContain("boot");
    });

    test("an explicitly-configured off-family model is trusted (the guard only checks the auto path)", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: "gpt-4o" }),
            connection: cliproxyConnection("anthropic"),
        });

        expect(result._unsafeUnwrap().sandbox.model).toBe("gpt-4o");
        expect(calls).toContain("boot");
    });

    test("a malformed models.connection block fails boot before any side effect", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig(),
            connection: { mode: "cliproxy", provider: "anthropic", agents: {}, configError: { issues: "models.connection.baseURL: Required" } },
        });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "model_connection_invalid", issues: "models.connection.baseURL: Required" });
        expect(calls).toEqual([]);
    });

    test("direct mode boots with the explicit model, reads the env key, and never contacts the proxy", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: "some-alias-v2" }),
            connection: directConnection(),
        });

        const runtime = result._unsafeUnwrap();
        expect(runtime.conversation.model).toBe("some-alias-v2");
        expect(runtime.sandbox.model).toBe("some-alias-v2");
        // The direct path reads the env secret, never the proxy client key, and never the proxy /models.
        expect(calls).toContain("readModelApiKey");
        expect(calls).not.toContain("readKey");
        expect(calls).not.toContain("resolveModel");
        expect(calls).toContain("boot");
    });

    test("direct mode with no configured model fails boot with model_required naming every role (no proxy auto-resolve)", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: null }),
            connection: directConnection(),
        });

        // No role has an override or harness.model fallback, so one actionable error names each role.
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "model_required", agents: ["conversation", "sandbox"] });
        expect(calls).not.toContain("resolveModel");
        expect(calls).not.toContain("postgres");
    });

    test("direct mode with a per-role override for only one role names the unresolved role", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: null }),
            connection: directConnection({ agents: { conversation: "deepseek-chat" } }),
        });

        // conversation resolves from its override; sandbox has no fallback.
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "model_required", agents: ["sandbox"] });
        expect(calls).not.toContain("postgres");
    });

    test("direct mode with all roles overridden boots on distinct models with one inner per model", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: null }),
            connection: directConnection({
                agents: { conversation: "deepseek-chat", sandbox: "deepseek-reasoner" },
            }),
        });

        const runtime = result._unsafeUnwrap();
        expect(runtime.conversation.model).toBe("deepseek-chat");
        expect(runtime.sandbox.model).toBe("deepseek-reasoner");
        // Distinct resolved models ⇒ distinct inners over the one connection.
        expect(agentProviderInner(runtime.sandbox.provider)).not.toBe(agentProviderInner(runtime.conversation.provider));
        expect(calls).toContain("boot");
    });

    test("per-role resolution order: one override wins while the other role takes harness.model", async () => {
        const calls: string[] = [];
        // harness.model = claude-test-model is the fallback; only sandbox overrides it. conversation
        // therefore rides the fallback and sandbox rides its own override — the resolution order applied per agent.
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: "claude-test-model" }),
            connection: cliproxyConnection("anthropic", { sandbox: "claude-sonnet-4-5" }),
            efforts: UNIFORM_EFFORTS,
        });

        const runtime = result._unsafeUnwrap();
        expect(runtime.conversation.model).toBe("claude-test-model");
        expect(runtime.sandbox.model).toBe("claude-sonnet-4-5");
        expect(agentProviderInner(runtime.sandbox.provider)).not.toBe(agentProviderInner(runtime.conversation.provider));
        // An agent override is trusted like harness.model — the proxy /models is never consulted.
        expect(calls).not.toContain("resolveModel");
    });

    test("scenario: an observer with no choice runs Haiku, and no Auto election or `harness.model` reaches it", async () => {
        const calls: string[] = [];
        const runtime = (
            await bootHarnessRuntime({
                seams: recordingSeams(calls),
                config: testConfig({ model: "claude-test-model" }),
                connection: cliproxyConnection("anthropic", { conversation: null }),
            })
        )._unsafeUnwrap();

        expect(runtime.conversation.model).toBe("claude-from-proxy");
        expect(lastCore?.conversation.observer.model).toBe("claude-haiku-5-5");
        expect(currentAgentModels().observer).toBe("claude-haiku-5-5");
    });

    async function bootWithAccess(access: ModelAccess, connection: ResolvedModelConnection) {
        const calls: string[] = [];
        const records: z.infer<typeof observerFallbackRecordSchema>[] = [];
        let open = true;
        addLogStream({
            write(chunk: string): void {
                if (!open) return;
                // The logger writes one JSON object per record, and the test reads only the fields of the fallback warning.
                const record = JSON.parseWith(chunk, observerFallbackRecordSchema);
                if (record?.msg?.includes("small model") === true) records.push(record);
            },
        });
        try {
            const seams: BootSeams = {
                ...recordingSeams(calls),
                checkModelAccess: (_apiKey, model) => {
                    calls.push(`checkModelAccess ${model}`);
                    return Promise.resolve(access);
                },
            };
            await awaitOk(bootHarnessRuntime({ seams, config: testConfig({ model: null }), connection }));
            await flushLogs();
        } finally {
            open = false;
        }
        return { calls, records };
    }

    test("scenario: a small model that the proxy does not serve gives the observer the chat model", async () => {
        const { calls, records } = await bootWithAccess(
            "not_found",
            cliproxyConnection("anthropic", { conversation: "claude-opus-5-5", sandbox: "claude-opus-5-5" }),
        );

        expect(calls).toContain("checkModelAccess claude-haiku-5-5");
        expect(lastCore?.conversation.observer.model).toBe("claude-opus-5-5");
        expect(currentAgentModels().observer).toBe("claude-opus-5-5");
        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ level: 40, observerModel: "claude-haiku-5-5", chatModel: "claude-opus-5-5" });
    });

    test("scenario: an inconclusive check keeps the small model", async () => {
        const { records } = await bootWithAccess(
            "inconclusive",
            cliproxyConnection("anthropic", { conversation: "claude-opus-5-5", sandbox: "claude-opus-5-5" }),
        );

        expect(lastCore?.conversation.observer.model).toBe("claude-haiku-5-5");
        expect(records).toHaveLength(0);
    });

    test("scenario: a direct observer with no choice runs the chat model, and the boot checks no small model", async () => {
        const { calls } = await bootWithAccess(
            "not_found",
            directConnection({
                provider: "anthropic",
                protocol: "anthropic",
                agents: { conversation: "claude-sonnet-5", sandbox: "claude-sonnet-5", observer: undefined },
            }),
        );

        expect(lastCore?.conversation.observer.model).toBe("claude-sonnet-5");
        expect(calls.filter((call) => call.startsWith("checkModelAccess"))).toEqual([]);
    });

    test("scenario: the chat and the observer run on two models — the harness gets the observer provider of its own model", async () => {
        const runtime = (
            await bootHarnessRuntime({
                seams: recordingSeams([]),
                config: testConfig({ model: null }),
                connection: cliproxyConnection("anthropic", { conversation: "claude-opus-5-5", sandbox: "claude-opus-5-5", observer: "claude-haiku-4-5" }),
            })
        )._unsafeUnwrap();

        expect(lastCore?.conversation.observer.model).toBe("claude-haiku-4-5");
        expect(lastCore?.conversation.observer.provider).not.toBe(runtime.conversation.provider);
        expect(runtime.conversation.model).toBe("claude-opus-5-5");
    });

    test("scenario: a provider with no small model falls back to the chat model — a direct observer runs the chat model", async () => {
        await awaitOk(
            bootHarnessRuntime({
                seams: recordingSeams([]),
                config: testConfig({ model: null }),
                connection: directConnection({ agents: { conversation: "deepseek-chat", sandbox: "deepseek-chat", observer: undefined } }),
            }),
        );

        expect(lastCore?.conversation.observer.model).toBe("deepseek-chat");
    });

    test("scenario: a provider with no small model falls back to the chat model — a proxy observer runs the elected chat model", async () => {
        const calls: string[] = [];
        const runtime = (
            await bootHarnessRuntime({
                seams: { ...recordingSeams(calls), resolveModel: recorded(calls, "resolveModel", () => ok("qwen3-max")) },
                config: testConfig({ model: null }),
                connection: cliproxyConnection("qwen", {}),
            })
        )._unsafeUnwrap();

        expect(runtime.conversation.model).toBe("qwen3-max");
        expect(lastCore?.conversation.observer.model).toBe("qwen3-max");
        expect(calls.filter((call) => call === "resolveModel")).toHaveLength(1);
    });

    test("scenario: an Auto role runs the elected model — it wins over `harness.model`, which the role with no choice takes", async () => {
        const calls: string[] = [];
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: "claude-test-model" }),
            connection: cliproxyConnection("anthropic", { conversation: null }),
        });

        const runtime = result._unsafeUnwrap();
        expect(runtime.conversation.model).toBe("claude-from-proxy");
        expect(runtime.sandbox.model).toBe("claude-test-model");
        expect(calls.filter((c) => c === "resolveModel")).toHaveLength(1);
    });

    test("scenario: direct mode requires each role — Auto is no choice there, thus `model_required` names the role", async () => {
        const result = await bootHarnessRuntime({
            seams: recordingSeams([]),
            config: testConfig({ model: null }),
            connection: directConnection({ agents: { conversation: "deepseek-chat", sandbox: null } }),
        });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "model_required", agents: ["sandbox"] });
    });

    test("an agent override in cliproxy mode is trusted off-family — the guard only checks the auto-resolved default", async () => {
        const calls: string[] = [];
        // Provider anthropic, but the sandbox agent names a gpt id explicitly; conversation falls to the
        // auto-default (claude-from-proxy, family-guarded). The explicit sandbox override is NOT guarded.
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: null }),
            connection: cliproxyConnection("anthropic", { sandbox: "gpt-4o" }),
        });

        const runtime = result._unsafeUnwrap();
        expect(runtime.conversation.model).toBe("claude-from-proxy");
        expect(runtime.sandbox.model).toBe("gpt-4o");
        expect(calls).toContain("boot");
    });

    test("direct mode with no resolvable key fails boot naming the provider-conventional variable", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            readModelApiKey: () => {
                calls.push("readModelApiKey");
                return ok(undefined);
            },
        };
        // The default direct connection is provider `deepseek` (openai-compatible), so the tried fallback
        // is OPENAI_API_KEY; the error carries it so the message can name both it and INFLEXA_MODEL_API_KEY.
        const result = await bootHarnessRuntime({ seams, config: testConfig({ model: "some-alias-v2" }), connection: directConnection() });

        expect(result._unsafeUnwrapErr()).toEqual({ type: "model_api_key_missing", providerVar: "OPENAI_API_KEY" });
        expect(calls).not.toContain("readKey");
        expect(calls).not.toContain("postgres");
    });

    test("direct mode with an anthropic provider names ANTHROPIC_API_KEY as the tried fallback", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            readModelApiKey: () => ok(undefined),
        };
        const connection = directConnection({ provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" });
        const result = await bootHarnessRuntime({ seams, config: testConfig({ model: "some-alias-v2" }), connection });

        expect(result._unsafeUnwrapErr()).toEqual({ type: "model_api_key_missing", providerVar: "ANTHROPIC_API_KEY" });
    });

    test("direct mode with an env key that a request header cannot carry is refused where it is read: the boot names its variable and the restart", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            readModelApiKey: () => err({ type: "model_api_key_not_header_safe", var: "OPENAI_API_KEY" }),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig({ model: "some-alias-v2" }), connection: directConnection() });

        const e = result._unsafeUnwrapErr();
        expect(e).toEqual({ type: "model_api_key_unusable", cause: { type: "model_api_key_not_header_safe", var: "OPENAI_API_KEY" } });
        const message = describeBootError(e);
        expect(message).toContain("cannot use its API key: the key in OPENAI_API_KEY holds a space");
        expect(message).toContain("Export the key again with no such character.");
        expect(message).toContain("run `inflexa server stop`");
        expect(calls).not.toContain("postgres");
    });

    test("a configured auth source overrides the env key — readModelApiKey is never consulted", async () => {
        const calls: string[] = [];
        // recordingSeams' readModelApiKey returns a key and records the call; the auth block must short-circuit
        // it so the env key is never consulted (spec: a configured source overrides INFLEXA_MODEL_API_KEY).
        const result = await bootHarnessRuntime({
            seams: recordingSeams(calls),
            config: testConfig({ model: "some-model" }),
            connection: directConnection({ auth: { kind: "env", var: "SOME_BEARER_TOKEN", scheme: "bearer" } }),
        });

        result._unsafeUnwrap();
        expect(calls).not.toContain("readModelApiKey");
        // The command/env is resolved lazily at the wire, not at boot, so boot proceeds without a token in hand.
        expect(calls).toContain("boot");
    });

    test("scenario: a stored key needs no environment — the boot succeeds, reads no env key, and each request carries the stored key", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            readModelApiKey: () => {
                calls.push("readModelApiKey");
                return ok(undefined);
            },
            readStoredModelKey: () => Promise.resolve(modelKeyValue({ provider: "anthropic", baseURL: "https://api.anthropic.com/v1" }, "sk-stored-1")),
        };
        const connection = directConnection({
            provider: "anthropic",
            baseURL: "https://api.anthropic.com/v1",
            protocol: "anthropic",
            auth: { kind: "stored", scheme: "x-api-key" },
        });
        saveConnection({ mode: "direct", provider: "anthropic", baseURL: "https://api.anthropic.com/v1", auth: { kind: "stored", scheme: "x-api-key" } });

        await awaitOk(bootHarnessRuntime({ seams, config: testConfig({ model: "claude-sonnet-5" }), connection }));
        expect(calls).toContain("boot");
        expect(calls).not.toContain("readModelApiKey");

        const source = present((await awaitOk(resolveChatCredential(connection, seams))).source);
        expect(await awaitOk(source.get())).toEqual({ token: "sk-stored-1", scheme: "x-api-key" });
        const seen: Headers[] = [];
        const injecting = buildAuthInjectingFetch(source, (_input, init) => {
            seen.push(new Headers(init?.headers));
            return Promise.resolve(new Response(null, { status: 200 }));
        });
        await injecting("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": "placeholder" } });
        expect(present(seen[0]).get("x-api-key")).toBe("sk-stored-1");
        expect(present(seen[0]).get("authorization")).toBeNull();
        expect(calls).not.toContain("readModelApiKey");
    });

    /** The read of the one account of a store in memory: `value` is the text of the account. It counts its reads. */
    function storeReads(store: { value: string | undefined; reads: number }): Pick<BootSeams, "readKey" | "readModelApiKey" | "readStoredModelKey"> {
        return {
            readKey: () => Promise.reject(new Error("the test did not expect a read of the proxy key")),
            readModelApiKey: () => ok(undefined),
            readStoredModelKey: () => {
                store.reads += 1;
                return Promise.resolve(store.value);
            },
        };
    }

    test("scenario: a stored key is read from the credential store — a 401 reads the store again before the one retry", async () => {
        const deepseek = { provider: "deepseek", baseURL: "https://api.deepseek.com/v1" } as const;
        const store = { value: modelKeyValue(deepseek, "sk-old"), reads: 0 };
        const connection = directConnection({ auth: { kind: "stored", scheme: "bearer" } });
        const source = present((await awaitOk(resolveChatCredential(connection, storeReads(store)))).source);
        const seen: Headers[] = [];
        const statuses = [401, 200];
        const injecting = buildAuthInjectingFetch(source, (_input, init) => {
            seen.push(new Headers(init?.headers));
            // A client replaces the key while the first request runs.
            store.value = modelKeyValue(deepseek, "sk-new");
            return Promise.resolve(new Response(null, { status: statuses[seen.length - 1] ?? 200 }));
        });

        expect((await injecting("https://api.deepseek.com/v1/chat/completions", { method: "POST" })).status).toBe(200);

        expect(seen.map((headers) => headers.get("authorization"))).toEqual(["Bearer sk-old", "Bearer sk-new"]);
        expect(store.reads).toBe(2);
    });

    /** Endpoint A of a runtime, with a stored key, in the form that a person writes: no protocol. */
    const ENDPOINT_A = {
        mode: "direct",
        provider: "anthropic",
        baseURL: "https://api.anthropic.com/v1",
        auth: { kind: "stored", scheme: "x-api-key" },
    } as const;
    const ENDPOINT_B = { ...ENDPOINT_A, baseURL: "https://gw.corp/v1" } as const;

    test("scenario: a runtime on the old endpoint reads no key of a new endpoint — a 401 of endpoint A while the write for endpoint B runs, and after it, reads no key, and no request to A carries key B", async () => {
        saveConnection(ENDPOINT_A);
        const store = { value: modelKeyValue(ENDPOINT_A, "sk-ant-key-of-endpoint-a"), reads: 0 };
        const source = present((await awaitOk(resolveChatCredential(resolveModelConnection(), storeReads(store)))).source);
        const sent: (string | null)[] = [];
        const statuses = [200, 401];
        const injecting = buildAuthInjectingFetch(source, (_input, init) => {
            sent.push(new Headers(init?.headers).get("x-api-key"));
            return Promise.resolve(new Response(null, { status: statuses[sent.length - 1] ?? 200 }));
        });
        expect((await injecting("https://api.anthropic.com/v1/messages", { method: "POST" })).status).toBe(200);

        // The write for endpoint B stores key B in the one account. The config still names endpoint A until the write ends.
        store.value = modelKeyValue(ENDPOINT_B, "sk-gw-key-of-endpoint-b");
        const refused = await injecting("https://api.anthropic.com/v1/messages", { method: "POST" });

        expect(sent).toEqual(["sk-ant-key-of-endpoint-a", "sk-ant-key-of-endpoint-a"]);
        expect(refused.status).toBe(401);
        expect(store.reads).toBe(2);

        saveConnection(ENDPOINT_B);
        expect((await source.forceRefresh())._unsafeUnwrapErr()).toEqual({ type: "stored_key_absent" });
        expect(store.reads).toBe(3);
    });

    test.each([
        [
            "a value for a different provider at the same base URL and protocol",
            modelKeyValue({ ...ENDPOINT_A, provider: "anthropic-gw", protocol: "anthropic" }, "sk-new"),
        ],
        ["a value for a different protocol at the same base URL", modelKeyValue({ ...ENDPOINT_A, protocol: "openai-compatible" }, "sk-new")],
        ["a value that is the key alone, with no endpoint", "sk-new"],
        ["a value whose JSON has no key", JSON.stringify({ provider: "anthropic", baseURL: "https://api.anthropic.com/v1" })],
    ])("a refresh reads no key from a stored value that does not name the endpoint of the boot — %s", async (_name, value) => {
        saveConnection(ENDPOINT_A);
        const store = { value, reads: 0 };
        const source = present((await awaitOk(resolveChatCredential(resolveModelConnection(), storeReads(store)))).source);

        expect((await source.forceRefresh())._unsafeUnwrapErr()).toEqual({ type: "stored_key_absent" });
        expect(store.reads).toBe(1);
    });

    test.each([
        ["a base URL with a trailing slash", { ...ENDPOINT_A, baseURL: "https://api.anthropic.com/v1/" }],
        ["the implied protocol written out", { ...ENDPOINT_A, protocol: "anthropic" }],
        ["a host in capitals and the default port written out", { ...ENDPOINT_A, baseURL: "https://API.Anthropic.com:443/v1" }],
    ] as const)(
        "a stored value for the same endpoint in a different written form gives its key — %s: the 401 retry carries the new key",
        async (_name, written) => {
            saveConnection(ENDPOINT_A);
            const store = { value: modelKeyValue(written, "sk-old"), reads: 0 };
            const source = present((await awaitOk(resolveChatCredential(resolveModelConnection(), storeReads(store)))).source);
            const sent: (string | null)[] = [];
            const statuses = [401, 200];
            const injecting = buildAuthInjectingFetch(source, (_input, init) => {
                sent.push(new Headers(init?.headers).get("x-api-key"));
                // A client replaces the key while the first request runs.
                store.value = modelKeyValue(written, "sk-new");
                return Promise.resolve(new Response(null, { status: statuses[sent.length - 1] ?? 200 }));
            });

            expect((await injecting("https://api.anthropic.com/v1/messages", { method: "POST" })).status).toBe(200);

            expect(sent).toEqual(["sk-old", "sk-new"]);
            expect(store.reads).toBe(2);
        },
    );

    // `imageToolResults` is a fact about the endpoint, not about the wire dialect the config names, and
    // the harness reads it as "absent means cannot carry". These tests pin what each arm states, so a
    // silent over-assertion (base64 the model never sees) cannot return through a default.
    test.each([
        { provider: "anthropic", model: "claude-opus-5-5", carries: true },
        { provider: "openai", model: "gpt-6.2-sol", carries: true },
        { provider: "anthropic", model: "claude-text-only", carries: false },
    ])("cliproxy mode carries a picture by the model, not by the account: $model gives $carries", async ({ provider, model, carries }) => {
        const seams = { ...recordingSeams([]), readTextOnlyModels: () => Promise.resolve(new Set(["claude-text-only"])) };
        const connection = cliproxyConnection(provider, { conversation: model, sandbox: model });
        const runtime = (await bootHarnessRuntime({ seams, config: testConfig(), connection }))._unsafeUnwrap();

        expect(runtime.conversation.provider.capabilities.imageToolResults).toBe(carries);
    });

    test("a direct anthropic endpoint states that the Messages wire carries the picture", async () => {
        const calls: string[] = [];
        const connection = directConnection({ provider: "anthropic", baseURL: "https://api.anthropic.com/v1", protocol: "anthropic" });
        const runtime = (await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig(), connection }))._unsafeUnwrap();

        expect(runtime.conversation.provider.capabilities.imageToolResults).toBe(true);
    });

    test("a direct openai-compatible endpoint states that the wire carries no picture", async () => {
        const calls: string[] = [];
        const runtime = (await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig(), connection: directConnection() }))._unsafeUnwrap();

        expect(runtime.conversation.provider.capabilities.imageToolResults).toBeUndefined();
    });

    test("a direct openai-compatible endpoint that takes a tool message of parts carries the picture", async () => {
        const calls: string[] = [];
        const connection = directConnection({ supportsMultiPartToolContent: true });
        const runtime = (await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig(), connection }))._unsafeUnwrap();

        expect(runtime.conversation.provider.capabilities.imageToolResults).toBe(true);
    });

    test("a direct endpoint with the openai protocol states that the Responses wire carries the picture", async () => {
        const calls: string[] = [];
        const connection = directConnection({ provider: "openai", baseURL: "https://api.openai.com/v1", protocol: "openai" });
        const runtime = (await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig(), connection }))._unsafeUnwrap();

        expect(runtime.conversation.provider.capabilities.imageToolResults).toBe(true);
    });

    test("missing skills dir fails before any side effect", async () => {
        const calls: string[] = [];
        const cfg = testConfig();
        rmSync(skillsDir, { recursive: true, force: true });
        const result = await bootHarnessRuntime({ seams: recordingSeams(calls), config: cfg });

        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "skills_dir_missing" });
        expect(calls).toEqual([]);
    });

    test("a throwing bootHarness is bridged to runtime_boot_failed", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            boot: recorded(calls, "boot", () => {
                throw new Error("dbos exploded");
            }),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        // `bootHarness` propagates its boot-step failures as throws (state init,
        // launch), which this root bridges to a Result. The failure path
        // has nothing to tear down but the (in-process-reclaimable) runtime lock.
        expect(result._unsafeUnwrapErr()).toMatchObject({ type: "runtime_boot_failed" });
        expect(calls).toContain("boot");
    });

    test("a runtime lock held by a live foreign process blocks the boot before launch", async () => {
        const calls: string[] = [];
        const lockPath = instanceLockPath("harness-runtime");
        // lockPath is under env.locksDir — the developer's REAL ~/.local/share/inflexa/locks at the
        // monorepo root. Refuse to write/rm it there (data-loss guard — sandbox.ts), before we even
        // spawn the fake holder, so a root run leaves nothing behind.
        assertTestSandbox(lockPath);
        // Fake another live inflexa process holding the machine-wide runtime lock.
        const holder = Bun.spawn(["sleep", "60"]);
        mkdirSync(dirname(lockPath), { recursive: true });
        writeFileSync(lockPath, JSON.stringify(processIdentity(holder.pid)));
        try {
            const result = await bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() });
            expect(result._unsafeUnwrapErr()).toMatchObject({ type: "runtime_already_active", holderPid: holder.pid });
            // The boot must stop before launching DBOS.
            expect(calls).not.toContain("boot");
        } finally {
            rmSync(lockPath, { force: true });
            holder.kill();
            await holder.exited;
        }
    });

    test("a podman pin threads the resolved socket and the executor fact into the sandbox client", async () => {
        const calls: string[] = [];
        // Captured on an object property: a bare `let` assigned only inside the seam
        // closure gets narrowed back to `null` by control-flow analysis across the await.
        const captured: { config: CreateSandboxClientConfig | null } = { config: null };
        const detected: DetectedExecutor = {
            executor: { kind: "rootless-podman", selinux: true, keepId: "user-and-groups" },
            ociRuntime: "crun",
            podmanVersion: "5.8.5",
        };
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () =>
                ok({ runtime: runtimes.podman, socketPath: "/run/user/1234/podman/podman.sock", detected }),
            ),
            createSandbox: (cfg) => {
                captured.config = cfg;
                return createSandboxClient(cfg);
            },
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result.isOk()).toBe(true);
        expect(captured.config).not.toBeNull();
        expect(captured.config?.engineSocketPath).toBe("/run/user/1234/podman/podman.sock");
        expect(captured.config?.executor).toEqual({ kind: "rootless-podman", selinux: true, keepId: "user-and-groups" });
    });

    test("a docker pin dials the default socket and gives the detected executor fact", async () => {
        const calls: string[] = [];
        const captured: { config: CreateSandboxClientConfig | null } = { config: null };
        const detected: DetectedExecutor = {
            executor: { kind: "rootful", user: { uid: 1234, gid: 1234, groups: [1234, 3000] }, selinux: false },
            ociRuntime: undefined,
            podmanVersion: undefined,
        };
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () => ok({ runtime: runtimes.docker, socketPath: undefined, detected })),
            createSandbox: (cfg) => {
                captured.config = cfg;
                return createSandboxClient(cfg);
            },
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        expect(result.isOk()).toBe(true);
        expect(captured.config).not.toBeNull();
        // The key must be ABSENT (not present-and-undefined), so dockerode keeps its default resolution.
        expect(captured.config !== null && "engineSocketPath" in captured.config).toBe(false);
        expect(captured.config?.executor).toEqual(detected.executor);
    });

    /** Boot with `detected`, and give each warning record whose message holds `needle`. */
    async function bootWarnings(detected: DetectedExecutor, needle: string): Promise<{ msg?: string }[]> {
        const calls: string[] = [];
        const records: { msg?: string }[] = [];
        let open = true;
        addLogStream({
            write(chunk: string): void {
                if (!open) return;
                const record = JSON.parseWith(chunk, backfillLogRecordSchema);
                if (record?.msg?.includes(needle) === true) records.push(record);
            },
        });
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () =>
                ok({ runtime: runtimes.podman, socketPath: "/run/user/1234/podman/podman.sock", detected }),
            ),
        };
        try {
            const result = await bootHarnessRuntime({ seams, config: testConfig() });
            await flushLogs();
            expect(result.isOk()).toBe(true);
        } finally {
            open = false;
        }
        return records;
    }

    test("rootless Podman on an OCI runtime other than crun boots with a warning that names the cause and the fix", async () => {
        const records = await bootWarnings(
            { executor: { kind: "rootless-podman", selinux: false, keepId: "user-and-groups" }, ociRuntime: "runc", podmanVersion: "5.8.5" },
            "OCI runtime",
        );
        expect(records).toHaveLength(1);
        expect(records[0]?.msg).toContain("project group");
        expect(records[0]?.msg).toContain("crun");
    });

    test("rootless Podman 4.3 to 5.0 boots with a warning that names the lost project groups and the supported fix", async () => {
        const records = await bootWarnings(
            { executor: { kind: "rootless-podman", selinux: false, keepId: "user" }, ociRuntime: "crun", podmanVersion: "4.9.3" },
            "Podman 4.9.3",
        );
        expect(records).toHaveLength(1);
        expect(records[0]?.msg).toContain("project group");
        expect(records[0]?.msg).toContain("Podman 5.1 or later");
        expect(records[0]?.msg).toContain("rootful Docker");
    });

    test("rootless Podman before 4.3 boots with a warning that names the version and the fallback", async () => {
        const records = await bootWarnings(
            { executor: { kind: "rootless-podman", selinux: false, keepId: "unsupported" }, ociRuntime: "crun", podmanVersion: "4.2.1" },
            "Podman 4.2.1",
        );
        expect(records).toHaveLength(1);
        expect(records[0]?.msg).toContain("4.3");
        expect(records[0]?.msg).toContain("uid 1000");
    });

    test("an engine smaller than the budget clamps the step ceilings of the sandbox client", async () => {
        const calls: string[] = [];
        const captured: { config: CreateSandboxClientConfig | null } = { config: null };
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () =>
                ok({
                    runtime: runtimes.podman,
                    socketPath: "/var/folders/xy/podman-api.sock",
                    capacity: { cpu: 2, memoryGb: 1 },
                    detected: { executor: { kind: "vm", bindOwnership: "host-preserved" }, ociRuntime: undefined, podmanVersion: undefined },
                }),
            ),
            createSandbox: (cfg) => {
                captured.config = cfg;
                return createSandboxClient(cfg);
            },
        };
        const policy = { perStep: { maxCpu: 4, maxMemoryGb: 8, maxGpuCount: 0 }, budget: { cpu: 4, memoryGb: 8 } };
        const result = await bootHarnessRuntime({ seams, config: testConfig({ resourcePolicy: policy }) });

        expect(result.isOk()).toBe(true);
        expect(captured.config?.resourceLimits).toEqual({ maxCpu: 2, maxMemoryGb: 1, maxGpuCount: 0 });
    });

    test("an unresolvable engine socket fails boot with sandbox_engine_unresolved before postgres/lock/launch", async () => {
        const calls: string[] = [];
        const seams: BootSeams = {
            ...recordingSeams(calls),
            resolveSandboxEngine: recorded(calls, "resolveSandboxEngine", () =>
                err(
                    new ContainerRuntimeError(
                        "Could not resolve the Podman sandbox-engine socket — the Podman machine is not running.\n  Start it with `podman machine start`, then re-run.",
                    ),
                ),
            ),
        };
        const result = await bootHarnessRuntime({ seams, config: testConfig() });

        const error = result._unsafeUnwrapErr();
        expect(error.type).toBe("sandbox_engine_unresolved");
        // The resolution's runtime-specific remediation rides through verbatim.
        expect(error.type === "sandbox_engine_unresolved" && error.message).toContain("podman machine start");
        // The gate sits ahead of Postgres, the instance lock, the pool, and the DBOS
        // boot, so a failure there reaches none of them (proven by call order: postgres
        // and boot follow the gate, and the lock/pool sit inside the boot's try block).
        expect(calls).not.toContain("postgres");
        expect(calls).not.toContain("boot");
    });
});

// The usage-recorder seam. `assembleCoreRuntime` takes the recorder on `core` and stamps it onto the
// conversation agent AND each workflow deps bag itself — which is why `ConversationAssemblyDeps`,
// `sandboxStep`, `buildExecuteAnalysis`, and `dataProfile` all `Omit` the
// field. A bag carrying its own would be the half-wired ledger the harness's `Omit` exists to make
// unrepresentable.
//
// A loop reads the recorder from the OPTIONS it runs with and falls back to the harness's no-op when
// the field is absent — it never reads one off the agent definition. The chat turn reads its options
// from `CoreRuntime.chatTurns`, which `assembleCoreRuntime` stamps with the same recorder, thus the
// handle must carry that bag through unchanged. That is what `HarnessRuntime.chatTurns` exists for
// and what the last tests here pin.
describe("bootHarnessRuntime — the usage-recorder seam", () => {
    /** A record shaped like a chat-path call, used to prove the supplied recorder is inert-but-live rather than merely present. */
    function chatRecord(): LlmUsageRecord {
        return {
            recordKey: `boot-probe-${randomUUIDv7()}`,
            agentId: "tui-chat",
            callPath: ["tui-chat"],
            scope: { kind: "analysis", analysisId: "ana-boot-probe", projectId: "p-test", threadId: "thr-boot-probe" },
            usage: { inputTokens: 1, outputTokens: 1 },
        };
    }

    test("supplies exactly one recorder on core, reaching the conversation, workflow, and data-profile loops through it", async () => {
        const calls: string[] = [];
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() }));

        const core = lastCore;
        expect(typeof core?.usageRecorder?.record).toBe("function");
        // Each bag the cohort registers — the conversation agent's, both run-engine workflows', and the
        // data profile's — arrives WITHOUT a recorder of its own, so the one on `core` is the only thing
        // any of them can be stamped with.
        const child = () => Promise.resolve({ status: "complete" as const, durationMs: 0, finishReason: null, error: null });
        const bags = [core?.conversation, core?.workflows.sandboxStep, core?.workflows.buildExecuteAnalysis(child), core?.workflows.dataProfile];
        for (const bag of bags) {
            expect(bag).toBeDefined();
            expect(Object.hasOwn(bag ?? {}, "usageRecorder")).toBe(false);
        }
    });

    test("the supplied recorder is the ledger realization, and absorbs a record without throwing", async () => {
        const calls: string[] = [];
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams(calls), config: testConfig() }));

        // Not the harness's `createNoopUsageRecorder` fallback: this one writes, and it is total — the
        // loop delivers bare, so a throw here would fail the turn that made the call.
        expect(() => lastCore?.usageRecorder?.record(chatRecord())).not.toThrow();
    });

    test("the handle carries the chat turns that the boot built over the supplied recorder", async () => {
        const runtime = (await bootHarnessRuntime({ seams: recordingSeams([]), config: testConfig() }))._unsafeUnwrap();

        // Identity: a handle that built its own turns would record the turn's calls apart from every
        // workflow's. `usage_ledger.test.ts` proves a row lands.
        expect(lastCore?.usageRecorder).toBeDefined();
        expect(lastChatTurns).not.toBeNull();
        expect(runtime.chatTurns === lastChatTurns).toBe(true);
    });

    test("a turn emits the recorded provider and model directly without checking live workflows", async () => {
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams([]), config: testConfig() }));
        const recorded: unknown[] = [];
        const listen = (event: StampedEvent): void => void (event.type === "prov.report_previewed" && recorded.push(event.model));
        Bus.on("inflexa", listen);
        onTestFinished(() => void Bus.off("inflexa", listen));

        await lastCore?.onTurnStarted?.({ analysisId: "a1", threadId: "t1", turnId: "turn-old", origin: "user" });
        lastCore?.provenance?.emitSessionEvent?.(
            { type: "preview", analysisId: "a1", threadId: "t1", documentHash: "h", by: { provider: "anthropic", model: "m" } },
            { ...buildChatSession("a1", "p1", "t1"), turnId: "turn-old" },
        );
        lastCore?.provenance?.emitSessionEvent?.(
            { type: "preview", analysisId: "a1", threadId: "t1", documentHash: "h", by: { model: "m" } },
            { ...buildChatSession("a1", "p1", "t1"), turnId: "turn-legacy" },
        );

        expect(recorded).toEqual(["anthropic/m", "unknown/m"]);
    });

    test("the booted providers bind the configured connection's provider slug", async () => {
        const runtime = (
            await bootHarnessRuntime({
                seams: recordingSeams([]),
                config: testConfig({ model: null }),
                connection: directConnection({ agents: { conversation: "deepseek-chat", sandbox: "deepseek-chat" } }),
            })
        )._unsafeUnwrap();
        const session = buildAgentSession();

        expect(runtime.conversation.provider.bind({ session, live: false }).providerSlug).toBe("deepseek");
        expect(runtime.sandbox.provider.bind({ session, live: false }).providerSlug).toBe("deepseek");
        expect(lastCore?.conversation.observer.provider.bind({ session, live: false }).providerSlug).toBe("deepseek");
    });

    test("a turn that a recovery runs after a restart gets the local credential", async () => {
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams([]), config: testConfig() }));

        expect(lastCore?.credentialFor?.({ threadId: "thread-after-a-restart", turnId: "turn-after-a-restart" })).toEqual({
            auth: makeLocalAuth(),
            identity: { user: "local", org: "local" },
        });
    });

    /** The analysis `a1` with no name of its own, thus a turn in it waits for the runtime to read its goal. */
    function seedUnnamedAnalysis(): void {
        freshDb();
        insertAnchor({ id: "anc", createdAt: 1, updatedAt: 1, cachedPath: "/work/trial", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        insertAnalysis(
            { id: "a1", createdAt: 1, updatedAt: 1, name: null, slug: "a1", anchorId: "anc" },
            { type: "folder", newProjectId: "p1" },
        )._unsafeUnwrap();
    }

    test("a turn that starts during the boot reads the memory of the booted runtime after its end", async () => {
        seedUnnamedAnalysis();
        const seams = recordingSeams([]);
        const calls: string[] = [];
        const read = Promise.withResolvers<null>();
        await awaitOk(
            bootHarnessRuntime({
                seams: {
                    ...seams,
                    boot: async (deps) => {
                        await deps.core.onTurnStarted?.({ analysisId: "a1", threadId: "t1", turnId: "turn-1", origin: "user" });
                        const booted = await seams.boot(deps);
                        const outcome = (turnId: string): Promise<null> => {
                            calls.push(`outcome ${turnId}`);
                            return Promise.resolve(null);
                        };
                        const readView = (): ResultAsync<never, MemoryPortError> => {
                            calls.push("readView");
                            read.resolve(null);
                            return errAsync({ type: "query_failed", op: "test", cause: "no database" });
                        };
                        return {
                            ...booted,
                            runtime: {
                                ...booted.runtime,
                                chatTurns: { ...booted.runtime.chatTurns, outcome },
                                memory: { ...booted.runtime.memory, readView },
                            },
                        };
                    },
                },
                config: testConfig(),
            }),
        );
        await read.promise;
        expect(calls).toEqual(["outcome turn-1", "readView"]);
    });

    test("a turn that starts during a boot that fails stops its wait for the runtime", async () => {
        seedUnnamedAnalysis();
        const cause = new Error("dbos exploded");
        const boot: BootSeams["boot"] = async (deps) => {
            await deps.core.onTurnStarted?.({ analysisId: "a1", threadId: "t1", turnId: "turn-1", origin: "user" });
            throw cause;
        };

        const log = captureLog();
        onTestFinished(log.stop);
        const booted = await bootHarnessRuntime({ seams: { ...recordingSeams([]), boot }, config: testConfig() });
        expect(booted._unsafeUnwrapErr()).toMatchObject({ type: "runtime_boot_failed", cause });

        // The end of the wait takes only microtasks, thus one turn of the event loop holds it.
        await new Promise((resolve) => setImmediate(resolve));
        const ended = log.lines.filter((line) => line.includes("could not name an analysis from its goal") && line.includes(cause.message));
        expect(ended).toHaveLength(1);
    });

    test("the recorder is built once per runtime, not per boot call", async () => {
        const calls: string[] = [];
        const seams = recordingSeams(calls);
        const cfg = testConfig();
        await awaitOk(bootHarnessRuntime({ seams, config: cfg }));
        const first = lastCore?.usageRecorder;

        // The second call rides the memoized runtime, so `boot` — and with it the recorder
        // construction — never runs again. One runtime reports to one ledger through one instance.
        await awaitOk(bootHarnessRuntime({ seams, config: cfg }));
        expect(lastCore?.usageRecorder).toBe(first);
        expect(calls.filter((c) => c === "boot")).toHaveLength(1);
    });
});

// The web-search engine hand-off. The CLI owns the compose stack, so the SearXNG
// URL behind the engine is a derived stack constant: the boot builds the
// engine realization over it and injects it into the conversation deps bag for
// the harness to attach `web_search`. No gate and no notice belongs in the
// boot — an engine that is down is a normal `web_search` error result.
describe("bootHarnessRuntime — the web-search engine", () => {
    test("injects an engine built from the loopback URL derived from the channel port", async () => {
        await awaitOk(bootHarnessRuntime({ seams: recordingSeams([]), config: testConfig() }));

        const engine = lastCore?.conversation.webSearch;
        expect(typeof engine?.search).toBe("function");
        // The engine must hold the derived URL, so a wrong constant at the wiring
        // site fails here: the stub answers the request and records where it went.
        const realFetch = globalThis.fetch;
        let requested: string | undefined;
        const answer = respondWith("{}", { status: 200, headers: { "content-type": "application/json" } });
        globalThis.fetch = fakeFetch((url) => {
            requested = fetchInputUrl(url);
            return answer();
        });
        try {
            const page = await engine?.search({ query: "q" });
            expect(page?._unsafeUnwrap()).toEqual({ answers: [], results: [] });
        } finally {
            globalThis.fetch = realFetch;
        }
        expect(requested).toBe(`${env.searxngBaseUrl}/search?q=q&format=json`);
    });
});

// The direct-mode auth-injecting fetch (the config.fetch seam): per-request scheme rewrite + one 401
// refresh/retry. Driven with a recording underlying fetch so the OUTGOING headers and retry count are the
// assertions — no real network, no provider boot.
describe("the source scope of the run authorizer and of the farm", () => {
    const provenance = { agentId: "data-profile", callPath: ["data-profile"] };
    const frame = { runId: "data-profile", stepId: "profile" };

    test("a source scope runs as the user of the source profile, and an analysis scope as the local user", async () => {
        const authorizer = cliRunAuthorizer();

        const { runSession: source } = (
            await authorizer.authorize({ auth: makeLocalAuth(), scope: { kind: "index_root", indexRootId: "s1" }, provenance, frame })
        )._unsafeUnwrap();
        const { runSession: analysis } = (
            await authorizer.authorize({ auth: makeLocalAuth(), scope: { kind: "analysis", analysisId: "a1", projectId: "p1" }, provenance, frame })
        )._unsafeUnwrap();

        expect(source.identity).toEqual({ user: SOURCE_PROFILE_USER, org: "local" });
        expect(source.scope).toEqual({ kind: "index_root", indexRootId: "s1" });
        expect(analysis.identity).toEqual({ user: "local", org: "local" });
    });

    test("a source has the farm source-{id} in each channel, and an analysis keeps its id", () => {
        expect(farmIdOf({ resourceType: "index_root", resourceId: "s1" })).toBe("source-s1");
        expect(farmIdOf({ resourceType: "analysis", resourceId: "a1" })).toBe("a1");
    });
});

describe("buildAuthInjectingFetch", () => {
    /** A recording underlying fetch: captures each request's headers and returns the queued statuses in order. */
    function recordingFetch(statuses: number[]): { fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>; seen: Headers[] } {
        const seen: Headers[] = [];
        let i = 0;
        return {
            seen,
            fetch: (_input, init) => {
                seen.push(new Headers(init?.headers));
                return Promise.resolve(new Response(null, { status: statuses[i++] ?? 200 }));
            },
        };
    }

    /** A fixed, expiry-less credential source for the header-rewrite cases (get and forceRefresh yield the same token). */
    function fixedSource(token: string, scheme: CredentialScheme): CredentialSource {
        const cred = ok<Credential, CredentialError>({ token, scheme });
        return { get: () => Promise.resolve(cred), forceRefresh: () => Promise.resolve(cred) };
    }

    test("bearer scheme sets Authorization: Bearer and strips the SDK's x-api-key", async () => {
        const { fetch: underlying, seen } = recordingFetch([200]);
        const f = buildAuthInjectingFetch(fixedSource("btok", "bearer"), underlying);
        // The AI SDK's anthropic provider sets x-api-key from the placeholder apiKey — the bearer path must remove it.
        await f("https://api.anthropic.com/v1/messages", { method: "POST", headers: { "x-api-key": "placeholder" } });
        expect(present(seen[0]).get("authorization")).toBe("Bearer btok");
        expect(present(seen[0]).get("x-api-key")).toBeNull();
    });

    test("x-api-key scheme sets x-api-key and strips the SDK's placeholder Authorization", async () => {
        const { fetch: underlying, seen } = recordingFetch([200]);
        const f = buildAuthInjectingFetch(fixedSource("xtok", "x-api-key"), underlying);
        // An openai-compatible endpoint derives `Authorization: Bearer <placeholder>` from the placeholder
        // apiKey; the x-api-key branch must remove it so the stale placeholder never rides along.
        await f("https://gw.corp/v1/messages", { method: "POST", headers: { authorization: "Bearer placeholder" } });
        expect(present(seen[0]).get("x-api-key")).toBe("xtok");
        expect(present(seen[0]).get("authorization")).toBeNull();
    });

    test("an HTTP 401 forces exactly one refresh + retry with the new token", async () => {
        const { fetch: underlying, seen } = recordingFetch([401, 200]);
        let refreshCount = 0;
        let token = "tok-1";
        const source: CredentialSource = {
            get: () => Promise.resolve(ok<Credential, CredentialError>({ token, scheme: "bearer" })),
            forceRefresh: () => {
                refreshCount++;
                token = "tok-2";
                return Promise.resolve(ok<Credential, CredentialError>({ token, scheme: "bearer" }));
            },
        };
        const response = await buildAuthInjectingFetch(source, underlying)("https://api.anthropic.com/v1/messages", { method: "POST" });

        expect(response.status).toBe(200);
        expect(refreshCount).toBe(1); // exactly one forced refresh
        expect(seen).toHaveLength(2); // one retry only
        expect(present(seen[0]).get("authorization")).toBe("Bearer tok-1");
        expect(present(seen[1]).get("authorization")).toBe("Bearer tok-2");
    });

    test("a persistent 401 retries only once, then surfaces the 401", async () => {
        const { fetch: underlying, seen } = recordingFetch([401, 401]);
        let refreshCount = 0;
        const source: CredentialSource = {
            get: () => Promise.resolve(ok<Credential, CredentialError>({ token: "t", scheme: "bearer" })),
            forceRefresh: () => {
                refreshCount++;
                return Promise.resolve(ok<Credential, CredentialError>({ token: "t2", scheme: "bearer" }));
            },
        };
        const response = await buildAuthInjectingFetch(source, underlying)("https://api.anthropic.com/v1/messages", {});

        expect(response.status).toBe(401);
        expect(refreshCount).toBe(1);
        expect(seen).toHaveLength(2); // original + exactly one retry, never a third attempt
    });

    test("a credential-resolution failure rejects the fetch (its throwing contract) with an actionable message", async () => {
        const { fetch: underlying } = recordingFetch([200]);
        const source: CredentialSource = {
            get: () => Promise.resolve(err<Credential, CredentialError>({ type: "env_var_unset", var: "MISSING" })),
            forceRefresh: () => Promise.resolve(err<Credential, CredentialError>({ type: "env_var_unset", var: "MISSING" })),
        };
        await expect(buildAuthInjectingFetch(source, underlying)("https://x/messages", {})).rejects.toThrow("MISSING");
    });

    test.each([
        [
            "a helper command that prints its token on its stderr and exits 1",
            (file: string) => ({ kind: "command", command: `cat '${file}' >&2; exit 1`, scheme: "bearer" }) as const,
            (command: string) => `credential command exited 1 (${command})`,
        ],
        [
            "an ExecCredential helper command that prints a raw token",
            (file: string) => ({ kind: "command", command: `cat '${file}'`, scheme: "bearer", format: "exec-credential" }) as const,
            (command: string) => `credential command output is not valid ExecCredential JSON (${command})`,
        ],
    ])(
        "scenario: a failed helper command puts no output into a log — %s rejects the fetch with the exit code or the kind of the failure, and no text of the token",
        async (_name, configOf, reason) => {
            const config = configOf(helperSecretFile());
            const { fetch: underlying, seen } = recordingFetch([200]);
            const source = createCredentialSource(config, { readStored: () => Promise.resolve(undefined), forHeader: true });

            const rejected = await buildAuthInjectingFetch(source, underlying)("https://x/messages", {}).then(
                () => undefined,
                (cause: unknown) => cause,
            );

            // The harness logs the error of a failed request as it is, thus its message is the text that reaches the log.
            expect(rejected).toBeInstanceOf(Error);
            const message = errorOf(rejected)?.message ?? "";
            expect(message).toBe(`model credential unavailable: ${reason(config.command)}`);
            for (const part of HELPER_SECRET_PARTS) expect(message).not.toContain(part);
            expect(seen).toEqual([]);
        },
    );
});

// The report-asset lookup that a release boot binds over the materialized assets directory. A compiled
// binary carries no node_modules tree, thus this map is the whole answer to a specifier of the manifest.
// The manifest of the harness is the single source of each pair, thus these cases restate no file name.
describe("makeReportAssetLookup", () => {
    // A path alone: the lookup joins a path, and it reads no file. Thus the directory can be absent.
    const assetsDir = join(tmpdir(), "harness-runtime-test-assets");

    test("gives the path of the staged file of a manifest specifier, under the bound assets directory", () => {
        // The manifest is a non-empty constant of the harness, thus the first entry is present.
        const asset = present(REPORT_ASSETS[0]);

        expect(makeReportAssetLookup(assetsDir)(asset.specifier)).toBe(join(assetsDir, asset.file));
    });

    test("resolves every entry of the manifest", () => {
        const lookup = makeReportAssetLookup(assetsDir);

        // The extract stages each entry of the manifest, and the harness can ask for any one of them.
        // Thus a gap in this map is a report with no font or no picture.
        expect(REPORT_ASSETS.map((asset) => lookup(asset.specifier))).toEqual(REPORT_ASSETS.map((asset) => join(assetsDir, asset.file)));
    });

    test("throws for a specifier that the manifest does not carry, and names it", () => {
        // The message names the specifier, thus the build defect
        // is legible.
        expect(() => makeReportAssetLookup(assetsDir)("not-a-package/not-a-file.woff2")).toThrow("not-a-package/not-a-file.woff2");
    });
});

// The sandbox_engine_unresolved arm carries a message already built against the
// pinned runtime AND host platform at resolution time, so it must be surfaced
// verbatim rather than re-wrapped.
describe("describeBootError", () => {
    test("sandbox_engine_unresolved surfaces the resolution message verbatim", () => {
        const message =
            "Could not resolve the Podman sandbox-engine socket — the Podman machine is not running.\n  Start it with `podman machine start`, then re-run.";
        expect(describeBootError({ type: "sandbox_engine_unresolved", message })).toBe(message);
    });

    // A `cooling_down` cause must read as the self-recovering all-credential block it is, NOT as the
    // generic "proxy is unreachable" the other `model_unresolved` causes render — otherwise the user
    // chases a container that is fine.
    test("model_unresolved cooling_down explains the proxy recovers on its own", () => {
        expect(describeBootError({ type: "model_unresolved", cause: { type: "cooling_down" } })).toContain("recovers on its own");
    });

    // The holder is often the local server, which only `inflexa server stop` stops.
    // The detached server keeps the environment of its spawn, thus an export reaches only a new server.
    test("model_api_key_missing tells the person to stop the server after the export", () => {
        const message = describeBootError({ type: "model_api_key_missing", providerVar: "OPENAI_API_KEY" });
        expect(message).toContain("export OPENAI_API_KEY=");
        expect(message).toContain("run `inflexa server stop`");
    });

    test("runtime_already_active of a different host names the host, the stop there, and the lock file", () => {
        const message = describeBootError({ type: "runtime_already_active", holderPid: 4821, holderHost: "node-a" });
        expect(message).toContain("Inflexa on the host node-a (pid 4821)");
        expect(message).toContain("Stop Inflexa on node-a");
        expect(message).toContain(`If that host is gone, remove the lock file ${instanceLockPath("harness-runtime")}`);
    });

    test("runtime_already_active names the holder, `inflexa server stop`, and the lock file", () => {
        const message = describeBootError({ type: "runtime_already_active", holderPid: 4821 });
        expect(message).toContain("pid 4821");
        expect(message).toContain("inflexa server stop");
        expect(message).toContain(instanceLockPath("harness-runtime"));
    });
});

// The launch refusal renders what this wrapper writes, because the harness names
// no remedy by design (the package-store-management spec).
describe("withPoolMissRemedy", () => {
    test("a folded R spelling names its suggestion before the store-add ask", () => {
        // The seam resolved `seurat` against a pool that holds `Seurat`, thus
        // its detail carries the spelling that links. An acquisition of a held
        // package is wasted work, so the suggestion leads the remedy.
        const remedied = withPoolMissRemedy(
            {
                kind: "absent",
                spelling: "seurat",
                acquisitionPossible: true,
                detail: 'the pool holds "Seurat" (r:Seurat) — an R package name is case-sensitive, thus the two spellings are two names',
            },
            { spelling: "seurat" },
        );

        expect(remedied.kind).toBe("absent");
        const detail = remedied.kind === "absent" ? (remedied.detail ?? "") : "";
        expect(detail).toContain('"Seurat"');
        expect(detail).toContain("inflexa store add seurat");
        expect(detail.indexOf('"Seurat"')).toBeLessThan(detail.indexOf("inflexa store add seurat"));
    });

    test("a miss with no suggestion carries the store-add ask alone, and another outcome rides through", () => {
        const bare = withPoolMissRemedy({ kind: "absent", spelling: "nosuchpkg", acquisitionPossible: true }, { spelling: "nosuchpkg" });
        expect(bare.kind === "absent" ? bare.detail : "").toContain("inflexa store add nosuchpkg");

        const collision = withPoolMissRemedy(
            { kind: "collision", spelling: "igraph", storeDirs: ["igraph-0.11-py", "igraph-2.0-r"], detail: "two tracks" },
            { spelling: "igraph" },
        );
        expect(collision).toEqual({ kind: "collision", spelling: "igraph", storeDirs: ["igraph-0.11-py", "igraph-2.0-r"], detail: "two tracks" });
    });

    test("a Python flight does not answer an R miss", () => {
        // A live Python flight for `seurat` and an R query for `Seurat` are two
        // identities. A match here would defer the launch for ever on a package
        // that nothing acquires, thus the remedy stays the store-add ask.
        claimStoreFlight({ id: "python::seurat::", ecosystem: "python", spelling: "seurat", specifier: "", holderPid: process.pid })._unsafeUnwrap();
        try {
            const remedied = withPoolMissRemedy({ kind: "absent", spelling: "Seurat", acquisitionPossible: true }, { spelling: "Seurat", track: "r" });

            const detail = remedied.kind === "absent" ? (remedied.detail ?? "") : "";
            expect(detail).toContain("inflexa store add Seurat");
            expect(detail).not.toContain("in flight");
        } finally {
            deleteStoreFlight("python::seurat::").unwrapOr(0);
        }
    });
});

// The switch of a live agent to Auto: the id comes from the proxy, also when the config pins each agent.
describe("electAutoModel", () => {
    const readKey = (): Promise<Result<string, ChatSetupError>> => Promise.resolve(ok("proxy-key"));
    function seedModels(models: unknown): void {
        assertTestSandbox(env.configPath);
        mkdirSync(dirname(env.configPath), { recursive: true });
        writeFileSync(env.configPath, JSON.stringify({ telemetry: false, harness: { model: "claude-old" }, models }));
    }
    afterEach(() => rmSync(env.configPath, { force: true }));

    test("gives the model that the proxy elects, and no choice of the config takes its place", async () => {
        seedModels({ agents: { conversation: "claude-pinned", sandbox: null } });
        const keys: string[] = [];
        const elected = await electAutoModel({
            readKey,
            resolveModel: (apiKey) => {
                keys.push(apiKey);
                return Promise.resolve(ok("claude-opus-5-5"));
            },
        });
        expect(elected._unsafeUnwrap()).toBe("claude-opus-5-5");
        expect(keys).toEqual(["proxy-key"]);
    });

    test("a model of a different family than the provider of the connection is an err", async () => {
        seedModels({ connection: { mode: "cliproxy", provider: "openai" } });
        const elected = await electAutoModel({ readKey, resolveModel: () => Promise.resolve(ok("claude-opus-5-5")) });
        expect(elected._unsafeUnwrapErr()).toEqual({ type: "model_provider_mismatch", provider: "openai", model: "claude-opus-5-5" });
    });

    test("a proxy with no client key, and a proxy that lists no model, give their reason", async () => {
        const noKey = await electAutoModel({
            readKey: () => Promise.resolve(err({ type: "proxy_key_missing" })),
            resolveModel: () => {
                throw new Error("no key, no request");
            },
        });
        expect(noKey._unsafeUnwrapErr()).toEqual({ type: "proxy_key_missing", cause: { type: "proxy_key_missing" } });
        const noModels = await electAutoModel({ readKey, resolveModel: () => Promise.resolve(err({ type: "no_models" })) });
        expect(noModels._unsafeUnwrapErr()).toEqual({ type: "model_unresolved", cause: { type: "no_models" } });
    });
});
