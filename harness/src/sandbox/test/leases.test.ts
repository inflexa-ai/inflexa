/**
 * The sandbox module inside DBOS (sandbox-leases spec), over a fake backend client.
 *
 * A test-registered consumer workflow runs one case: it binds a lease and acquires, runs, and releases through it.
 * The lease object with its mailbox, the grant, the label gate, and the sweep of the reconciler are the real ones.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { Pool, QueryConfig, QueryResultRow } from "pg";
import { z } from "zod";

import { executionLeft } from "../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { SHORT_WAIT_TIMES } from "../../__tests__/setup/wait-times.js";
import { createWork } from "../../app/work.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import type { SpawnSession } from "../../auth/types.js";
import type { PausePart } from "../../contracts/chat-parts.js";
import { dbosClientFor } from "../../execution/dbos-workflow-purger.js";
import type { Connectable } from "../../lib/db-result.js";
import type { GateFailure } from "../../lib/hooks.js";
import { applyWorkflowSchedules } from "../../runtime/dbos.js";
import type { Querier } from "../../state/db.js";
import { pauseOwnerOf, queryPausesOfWork, type PauseRecord } from "../../state/paused-work.js";
import { activeLease, allLeases, readLease, requestLease, type LeaseRecord } from "../../state/sandbox-leases.js";
import { presentAt } from "../../lib/present.js";
import { errorMessageOf } from "../../lib/thrown.js";
import { tailWritePrefix } from "../../workspace/paths.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../workspace/project-view.js";
import type { SandboxClient } from "../client.js";
import { leaseRecordTail, newLeaseId } from "../lease-names.js";
import { createSandboxLeases, type BoundLease, type LeaseBinding } from "../leases.js";
import { AccessRefused, CredentialRefused } from "../../catalog/sign-in.js";
import { workPause } from "../../workflows/pause.js";
import { runExec, type ExecAccess } from "../exec.js";
import { startRefused } from "../sandbox-error.js";
import type {
    ConfirmAccess,
    ConfirmStart,
    ExecEmit,
    ExecRequest,
    ExecResult,
    ResolveReadVolume,
    SandboxReadVolume,
    SandboxRef,
    SandboxSpec,
} from "../types.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

let rig: DbosTestRig;
let root: string;
/** From this time on, only `sweep` starts a sweep. */
let pausedAt = 0;

function livePool(): Pool {
    return rig.pool;
}

/** How many of the next queries of the module fail. */
let failedQueries = 0;

/** The module is made at import, before the launch, thus its pool reads the pool of the rig at each call. */
const lazyPool: Querier & Connectable = {
    query: <R extends QueryResultRow = Record<string, unknown>>(text: string | QueryConfig, values?: unknown[]) => {
        if (failedQueries === 0) return livePool().query<R>(text, values);
        failedQueries -= 1;
        return Promise.reject(new Error("the database restarts"));
    },
    connect: () => livePool().connect(),
};

// ── The fake backend ──────────────────────────────────────────────

type Backend = {
    readonly spawned: { session: SpawnSession; spec: SandboxSpec; sandboxId: string }[];
    readonly torn: string[];
    /** The machines that the backend had at each spawn. */
    readonly standingAtSpawn: string[][];
    /** The lease of each machine that the backend has, by the name of the machine. */
    readonly machines: Map<string, string>;
    /** An operation of the backend that a test stops: it waits, and then it fails as at a crash of the host. */
    crash: { readonly at: "spawn" | "teardown" | "health"; readonly entered: () => void; readonly left: Promise<void> } | undefined;
    /** What each spawn waits for, after the backend has its machine. */
    spawnHeld: { readonly entered: () => void; readonly left: Promise<void> } | undefined;
    /** What the wait for the end of a machine waits for. */
    machineEnds: (() => Promise<void>) | undefined;
    /** The machines that do not go within the limit of the wait. */
    readonly lingering: Set<string>;
    /** The teardowns that fail. */
    failedTeardowns: number;
    /** The failure of the next spawn. */
    spawnFailure: ((spec: SandboxSpec) => Error) | undefined;
    readonly refusals: GateFailure[];
    readonly execIds: (string | undefined)[];
    exec: (ref: SandboxRef, request: ExecRequest, emit: ExecEmit, access: ExecAccess | undefined) => Promise<ExecResult>;
    /** The running execs that the health answer counts. A count above 0 keeps each machine from the idle removal. */
    runningExecs: number;
};

const backend: Backend = {
    spawned: [],
    standingAtSpawn: [],
    torn: [],
    machines: new Map(),
    crash: undefined,
    spawnHeld: undefined,
    machineEnds: undefined,
    lingering: new Set(),
    spawnFailure: undefined,
    failedTeardowns: 0,
    refusals: [],
    execIds: [],
    exec: (_ref, request) => Promise.resolve({ execId: request.command.join(" "), exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, timedOut: false }),
    runningExecs: 1,
};

async function crashAt(operation: "spawn" | "teardown" | "health"): Promise<void> {
    const { crash } = backend;
    if (crash?.at !== operation) return;
    backend.crash = undefined;
    crash.entered();
    await crash.left;
    throw new Error("the host stopped");
}

async function teardown(sandboxId: string): Promise<void> {
    await crashAt("teardown");
    if (backend.failedTeardowns > 0) {
        backend.failedTeardowns -= 1;
        throw new Error("the backend does not answer");
    }
    // A removal is only a request, and the backend lists a machine until it is gone.
    if (backend.lingering.has(sandboxId)) return;
    // A teardown of a machine that is gone does nothing.
    if (backend.machines.delete(sandboxId)) backend.torn.push(sandboxId);
}

const EXEC_TOKEN = "exec-token-of-the-test";

const client: SandboxClient = {
    toolchainSource: "store",
    resourceLimits: { maxCpu: 4, maxMemoryGb: 8, maxGpuCount: 0 },
    createSandbox: (session, spec, identity) => {
        const refusal = backend.refusals.shift();
        if (refusal !== undefined) {
            const { reason, suspend, transient = false, code } = refusal;
            return errAsync({ type: "start_refused", op: "createSandbox", reason, suspend, transient, code });
        }
        if (backend.spawnFailure !== undefined) {
            return errAsync({ type: "container_create_failed", op: "createSandbox", cause: backend.spawnFailure(spec) });
        }
        backend.standingAtSpawn.push([...backend.machines.keys()]);
        backend.spawned.push({ session, spec, sandboxId: identity.sandboxId });
        backend.machines.set(identity.sandboxId, spec.leaseId);
        const ref: SandboxRef = { sandboxId: identity.sandboxId, host: "127.0.0.1", port: 8765, backend: "docker", execToken: EXEC_TOKEN };
        backend.spawnHeld?.entered();
        return ResultAsync.fromSafePromise(Promise.all([crashAt("spawn"), backend.spawnHeld?.left]))
            .andThen(() => spec.confirmStart?.() ?? okAsync(undefined))
            .map(() => ref)
            .mapErr((refusal) => {
                backend.machines.delete(identity.sandboxId);
                return startRefused("createSandbox", refusal);
            });
    },
    exec: (ref, request, emit, _deadline, execId, access) => {
        backend.execIds.push(execId);
        return backend.exec(ref, request, emit, access);
    },
    isAlive: () => Promise.resolve({ alive: true }),
    isAliveById: () => Promise.resolve({ alive: true }),
    teardown: (ref) => teardown(ref.sandboxId),
    teardownById: teardown,
    waitUntilGone: (sandboxId) =>
        backend.lingering.has(sandboxId) ? Promise.reject(new Error("the machine still ends")) : (backend.machineEnds?.() ?? Promise.resolve()),
    listManagedSandboxes: () => Promise.resolve([...backend.machines].map(([sandboxId, leaseId]) => ({ sandboxId, leaseId, createdAtMs: Date.now() }))),
};

/** The records of the module, thus a test reads what an operator sees. */
const logs = createCapturingLogger();

/** The view that the port gives each machine. A test sets it, and the next machine reads it. */
let projectView: ProjectView = EMPTY_PROJECT_VIEW;

/** The read volume gate of the host. A test sets it, and each other test runs without it. */
let resolveReadVolume: ResolveReadVolume | undefined;

/** The schedule of the timer of an outage. A test sets it, and each other test runs with the default. */
let pauseRetryDelaysMs: readonly number[] | undefined;

/** The access gate of the host. A test sets it, and each other test runs without it. */
let confirmAccess: ConfirmAccess | undefined;

/** The gate of the host for a machine that starts. A test sets it, and each other test runs without it. */
let confirmStart: ConfirmStart | undefined;

/** How far the clock of the confirmations is ahead. */
let clockAheadMs = 0;

/** Whether the suspend notice of the host rejects, which is a defect of the host. */
let suspendRejects = false;
const localAuthorizer = createLocalRunAuthorizer();

const READ_VOLUME: SandboxReadVolume = {
    volume: { csi: { driver: "files.example.com", volumeAttributes: { mount: "m-1" } } },
    mounts: [{ mountPath: "/project/ir-1", subPath: "project/ir-1" }],
    localFolders: ["runs/run-leases/s0"],
};

const leases = createSandboxLeases({
    pool: lazyPool,
    client,
    resourcePolicy: { perStep: { maxCpu: 4, maxMemoryGb: 8, maxGpuCount: 0 }, budget: { cpu: 4, memoryGb: 8 } },
    resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id)),
    resolveProjectView: () =>
        resolveReadVolume === undefined ? Promise.resolve(projectView) : Promise.reject(new Error("a machine with a read volume needs no project view")),
    get resolveReadVolume() {
        return resolveReadVolume;
    },
    get confirmAccess() {
        return confirmAccess;
    },
    get confirmStart() {
        return confirmStart;
    },
    nowMs: () => Date.now() + clockAheadMs,
    runAuthorizer: {
        ...localAuthorizer,
        suspend: (session, reason) =>
            suspendRejects ? new ResultAsync(Promise.reject(new Error("the suspend notice has a defect"))) : localAuthorizer.suspend(session, reason),
    },
    idlePeriodMs: 1_000,
    get pauseRetryDelaysMs() {
        return pauseRetryDelaysMs;
    },
    waitTimes: SHORT_WAIT_TIMES,
    logger: logs,
    dbosClient: () => dbosClientFor(livePool(), silentLogger),
    fetch: async () => {
        await crashAt("health");
        return Response.json({ status: "ok", runningExecs: backend.runningExecs });
    },
});

// ── The consumer ──────────────────────────────────────────────────

type Case = (lease: BoundLease) => Promise<unknown>;

/** The source of a case of a source scope, with the root of the profile tree of the source. */
type CaseSource = { readonly indexRootId: string; readonly root: string };

const cases = new Map<
    string,
    {
        readonly run: Case;
        readonly analysisId: string;
        readonly source?: CaseSource;
        readonly parts: PausePart[];
        readonly onSandboxWait?: LeaseBinding["onSandboxWait"];
    }
>();

const RUN_ID = "run-leases";

function sessionOf(analysisId: string): SpawnSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: "p1" },
        provenance: { agentId: "test-agent", callPath: ["test-agent"] },
        runFrame: { runId: RUN_ID, stepId: "s1" },
        auth: makeLocalAuth(),
    };
}

const consumer = DBOS.registerWorkflow(
    async (caseId: string): Promise<unknown> => {
        const current = cases.get(caseId);
        if (current === undefined) throw new Error(`no case ${caseId}`);
        const source = current.source;
        const work = source === undefined ? ({ kind: "run", id: RUN_ID } as const) : ({ kind: "profile", id: caseId } as const);
        const lease = leases.bind({
            pause: workPause({
                pool: lazyPool,
                workId: work.id,
                workKind: work.kind,
                waiter: source === undefined ? { kind: "step", stepId: "s1" } : { kind: "profile" },
                ...pauseOwnerOf(source === undefined ? { analysisId: current.analysisId } : { indexRootId: source.indexRootId }),
                userId: "u-1",
                emit: () => Promise.resolve(),
                showWaitAfterMs: 0,
                waitTimes: SHORT_WAIT_TIMES,
            }),
            leaseKey: caseId,
            session:
                source === undefined
                    ? sessionOf(current.analysisId)
                    : { ...sessionOf(current.analysisId), scope: { kind: "index_root", indexRootId: source.indexRootId } },
            indexRootPath: source?.root,
            work,
            emit: (part) => {
                current.parts.push(part);
                return Promise.resolve();
            },
            onSandboxWait: current.onSandboxWait,
        });
        return current.run(lease);
    },
    { name: "lease-consumer" },
);

function start(
    analysisId: string,
    run: Case,
    onSandboxWait?: LeaseBinding["onSandboxWait"],
    source?: CaseSource,
): { readonly caseId: string; readonly parts: PausePart[]; readonly result: Promise<unknown> } {
    const caseId = rig.nextWorkflowId("lease-consumer-");
    const parts: PausePart[] = [];
    cases.set(caseId, { run, analysisId, source, parts, onSandboxWait });
    const result = DBOS.startWorkflow(consumer, { workflowID: caseId })(caseId).then((handle) => handle.getResult());
    return { caseId, parts, result };
}

async function until<T>(read: () => Promise<T | undefined>, what: string, timeoutMs = 20_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
        const value = await read();
        if (value !== undefined) return value;
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(50);
    }
}

async function leaseOf(caseId: string): Promise<LeaseRecord | undefined> {
    return (await activeLease(livePool(), caseId))._unsafeUnwrap();
}

async function leaseRow(leaseId: string): Promise<LeaseRecord | undefined> {
    return (await readLease(livePool(), leaseId))._unsafeUnwrap();
}

/** Run one sweep now, and not at the next minute. */
async function sweep(): Promise<void> {
    await (await DBOS.triggerSchedule("sandbox-reconciler")).getResult();
}

/** Sweep until the read gives a value. */
function untilSwept<T>(read: () => Promise<T | undefined>, what: string): Promise<T> {
    return until(async () => {
        await sweep();
        return read();
    }, what);
}

/** The methods of a lease in the ledger of the workflows, the oldest first. */
async function methodsOf(leaseId: string): Promise<{ workflowID: string; workflowName: string; status: string }[]> {
    return DBOS.listWorkflows({ workflow_id_prefix: `sandboxlease:${leaseId}:` });
}

/** A gate that a test opens. */
function gate(): { readonly opened: Promise<void>; readonly open: () => void } {
    let open = (): void => {};
    const opened = new Promise<void>((resolve) => {
        open = resolve;
    });
    return { opened, open };
}

const SMALL = { cpu: 1, memoryGb: 2 };
const LARGER = { cpu: 2, memoryGb: 2 };

/** A consumer that waits for its grant looks many times in this time. */
const GRANT_LOOKS_MS = 10 * SHORT_WAIT_TIMES.grantPollMs;

/** Write the next request of the key of a lease, as its consumer does. */
async function requestAgain(lease: LeaseRecord): Promise<void> {
    if (lease.analysisId === undefined) throw new Error("the lease of an index root has no analysis");
    const { analysisId, leaseKey, ownerWorkflowId, workKind, workId, requested } = lease;
    const leaseId = newLeaseId({ analysisId }, leaseKey);
    (await requestLease(livePool(), { analysisId, leaseId, leaseKey, ownerWorkflowId, workKind, workId, requested }))._unsafeUnwrap();
}

/** Each lease row of a source, the released ones too. */
async function leasesOfSource(indexRootId: string): Promise<LeaseRecord[]> {
    return (await allLeases(livePool()))._unsafeUnwrap().filter((lease) => lease.indexRootId === indexRootId);
}

beforeAll(async () => {
    rig = await setupDbosForTests("sandbox_leases");
    root = await mkdtemp(join(tmpdir(), "harness-leases-"));
    await applyWorkflowSchedules();
    // The schedule sweeps each minute, also while a test expects a machine to stay. `sweep` also starts a paused schedule.
    await DBOS.pauseSchedule("sandbox-reconciler");
    // The scheduler drops a paused schedule at its next poll, and a new engine polls each second.
    await sleep(1_500);
    pausedAt = Date.now();
});

afterAll(async () => {
    const sweeps = await DBOS.listWorkflows({ workflow_id_prefix: "sched-sandbox-reconciler-" });
    await rig.drop();
    await rm(root, { recursive: true, force: true });
    const scheduled = sweeps.filter(({ workflowID, createdAt }) => !workflowID.includes("-trigger-") && createdAt > pausedAt);
    expect(scheduled.map(({ workflowID }) => workflowID)).toEqual([]);
});

beforeEach(() => {
    resolveReadVolume = undefined;
    confirmStart = undefined;
    pauseRetryDelaysMs = undefined;
    projectView = EMPTY_PROJECT_VIEW;
    confirmAccess = undefined;
    clockAheadMs = 0;
    failedQueries = 0;
    suspendRejects = false;
    backend.spawned.length = 0;
    backend.standingAtSpawn.length = 0;
    backend.torn.length = 0;
    backend.machines.clear();
    backend.crash = undefined;
    backend.spawnHeld = undefined;
    backend.machineEnds = undefined;
    backend.lingering.clear();
    backend.spawnFailure = undefined;
    backend.failedTeardowns = 0;
    backend.refusals.length = 0;
    backend.execIds.length = 0;
    backend.runningExecs = 1;
    backend.exec = (_ref, request) =>
        Promise.resolve({ execId: request.command.join(" "), exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, timedOut: false });
});

describe("a lease", () => {
    it("grants, starts one machine, runs an exec on it, and a release removes the machine and the records", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            const first = await lease.acquire(SMALL);
            const again = await lease.acquire(SMALL);
            const exec = (await lease.exec({ command: ["echo", "hi"] }, () => {}))._unsafeUnwrap();
            await lease.release();
            return { first, again, exec };
        });

        const outcome = await run.result;

        expect(outcome).toMatchObject({
            first: { kind: "granted", size: SMALL },
            again: { kind: "granted", size: SMALL },
            exec: { exitCode: 0, stdout: "ok" },
        });
        expect(run.parts).toEqual([]);
        expect(backend.spawned).toHaveLength(1);
        // The id hides the workflow id and the step, thus a command cannot count up to a later exec id.
        expect(backend.execIds).toHaveLength(1);
        expect(z.hash("sha256").safeParse(backend.execIds[0]).success).toBe(true);
        expect(backend.torn).toEqual([presentAt(backend.spawned, 0).sandboxId]);
        expect(presentAt(backend.spawned, 0).spec.recordTail).toBe(leaseRecordTail(presentAt(backend.spawned, 0).spec.leaseId));
        expect(await leaseOf(run.caseId)).toBeUndefined();
        const records = tailWritePrefix({ workspaceRoot: join(root, analysisId), tail: presentAt(backend.spawned, 0).spec.recordTail });
        expect(
            await stat(records).then(
                () => "present",
                () => "absent",
            ),
        ).toBe("absent");
    }, 60_000);

    it("a release returns after the machine is gone", async () => {
        let isGone = false;
        backend.machineEnds = async () => {
            await sleep(50);
            isGone = true;
        };
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            await lease.release();
            return isGone;
        });

        expect(await run.result).toBe(true);
    }, 60_000);

    it("a release ends when the machine does not go within the limit", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            backend.lingering.add(presentAt(backend.spawned, 0).sandboxId);
            await lease.release();
            return "released";
        });

        expect(await run.result).toBe("released");
        const { sandboxId } = presentAt(backend.spawned, 0);
        expect(logs.records.filter(({ level, fields }) => level === "warn" && fields.sandboxId === sandboxId)).toHaveLength(1);
        // The provenance log asks this, because the release does not say it.
        expect(await leases.hasLiveSandbox({ analysisId, leaseKey: run.caseId })).toBe(true);
    }, 60_000);

    it("writes a lease of a source scope with its source and its root, and a release removes its records from that root", async () => {
        const indexRootId = rig.nextWorkflowId("src-");
        const indexRootPath = join(root, "sources", indexRootId, "profile");
        const otherRoot = join(root, "sources", "other");
        await mkdir(join(root, "sources", indexRootId, "files"), { recursive: true });
        await mkdir(join(otherRoot, "files"), { recursive: true });
        // The port of a profile gives its own source; the harness keeps that source only, and no other analysis.
        projectView = {
            project: {
                indexRoots: [
                    { indexRootId: "other", name: "other", root: { hostPath: otherRoot }, protected: false },
                    { indexRootId, name: indexRootId, root: { hostPath: join(root, "sources", indexRootId) }, protected: false },
                ],
            },
            output: null,
            outputsProtected: false,
            siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
        };
        // The root that the analysis resolver would give for the id: the lease of a source never uses it.
        const decoy = tailWritePrefix({ workspaceRoot: join(root, indexRootId), tail: leaseRecordTail("decoy") });
        await mkdir(decoy, { recursive: true });
        let records = "";
        const run = start(
            "unused",
            async (lease) => {
                const granted = await lease.acquire(SMALL);
                const row = presentAt(await leasesOfSource(indexRootId), 0);
                records = tailWritePrefix({ workspaceRoot: indexRootPath, tail: leaseRecordTail(row.leaseId) });
                await mkdir(records, { recursive: true });
                await lease.release();
                return { granted, row };
            },
            undefined,
            { indexRootId, root: indexRootPath },
        );

        const outcome = await run.result;

        expect(outcome).toMatchObject({
            granted: { kind: "granted", size: SMALL },
            row: { indexRootId, rootPath: indexRootPath, workKind: "profile", workId: run.caseId },
        });
        projectView = EMPTY_PROJECT_VIEW;
        expect(presentAt(backend.spawned, 0).session.scope).toEqual({ kind: "index_root", indexRootId });
        expect(presentAt(backend.spawned, 0).spec.readMounts).toEqual({
            ownRoot: indexRootPath,
            indexRoots: [{ indexRootId, hostPath: join(root, "sources", indexRootId, "files") }],
            siblings: [],
        });
        expect(
            await stat(records).then(
                () => "present",
                () => "absent",
            ),
        ).toBe("absent");
        expect(
            await stat(decoy).then(
                () => "present",
                () => "absent",
            ),
        ).toBe("present");
        const [ended, ...others] = await leasesOfSource(indexRootId);
        expect(others).toEqual([]);
        expect(ended?.state).toBe("released");
        expect(ended?.leaseId.startsWith(`index-root/${indexRootId}:${run.caseId}:`)).toBe(true);
    }, 60_000);

    it("ends the leases of an owner that a host cancels, while the owner still runs", async () => {
        const { opened, open } = gate();
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            await opened;
            return "done";
        });
        await until(async () => ((await leaseOf(run.caseId))?.machine === undefined ? undefined : true), "the machine of the lease");

        await leases.releaseOwnedBy([run.caseId]);

        await until(() => Promise.resolve(backend.torn.length === 1 ? true : undefined), "the teardown of the machine");
        expect(await leaseOf(run.caseId)).toBeUndefined();
        open();
        expect(await run.result).toBe("done");
    }, 60_000);

    it("gives no_lease to an exec before the acquire", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            const result = await lease.exec({ command: ["echo"] }, () => {});
            return result.isErr() ? result.error.kind : "ran";
        });

        expect(await run.result).toBe("no_lease");
        expect(backend.spawned).toHaveLength(0);
    }, 60_000);

    it("replaces the machine at a different size", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            const larger = await lease.acquire({ cpu: 2, memoryGb: 4 });
            await lease.release();
            return larger;
        });

        expect(await run.result).toEqual({ kind: "granted", size: { cpu: 2, memoryGb: 4 } });
        expect(backend.spawned.map((each) => each.spec.resources)).toEqual([SMALL, { cpu: 2, memoryGb: 4 }]);
        expect(backend.torn).toEqual(backend.spawned.map((each) => each.sandboxId));
    }, 60_000);

    it("clamps a request to the per-step ceiling, and the grant gives the clamped size", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            const outcome = await lease.acquire({ cpu: 2, memoryGb: 64 });
            await lease.release();
            return outcome;
        });

        expect(await run.result).toEqual({ kind: "granted", size: { cpu: 2, memoryGb: 8 } });
    }, 60_000);
});

describe("the budget", () => {
    it("holds a request that does not fit until the holder releases", async () => {
        const holder = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire({ cpu: 4, memoryGb: 8 });
            await DBOS.recv<string>("go", 60);
            await lease.release();
            return "released";
        });
        await until(async () => ((await leaseOf(holder.caseId))?.state === "granted" ? true : undefined), "the grant of the holder");

        const waiter = start(rig.nextWorkflowId("an-"), async (lease) => {
            const outcome = await lease.acquire(SMALL);
            await lease.release();
            return outcome;
        });
        const waiting = await until(async () => leaseOf(waiter.caseId), "the request of the waiter");
        await sleep(GRANT_LOOKS_MS);
        expect((await leaseRow(waiting.leaseId))?.state).toBe("requested");

        await DBOS.send(holder.caseId, "go", "go");
        expect(await holder.result).toBe("released");
        expect(await waiter.result).toEqual({ kind: "granted", size: SMALL });
    }, 60_000);
});

/** The pause of the run in an analysis, with the state. */
async function pauseOf(analysisId: string, state: PauseRecord["state"] = "paused"): Promise<PauseRecord | undefined> {
    const rows = (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap();
    return rows.find((row) => row.state === state);
}

function workOf(analysisId: string) {
    const work = createWork({
        pool: livePool(),
        runAuthorizer: createLocalRunAuthorizer(),
        stopTurn: () => Promise.reject(new Error("no turn stops in this file")),
        runCanceler: { cancel: () => Promise.reject(new Error("no run stops in this file")) },
    });
    const session = { identity: { user: "u-1", org: "org-1" }, scope: { kind: "analysis" as const, analysisId, projectId: "p1" }, auth: makeLocalAuth() };
    return { work, session };
}

async function resumeRun(analysisId: string): Promise<void> {
    const { work, session } = workOf(analysisId);
    expect(await work.resume(session, RUN_ID)).toEqual({ kind: "resumed", workflows: 1 });
}

/** An index root with its files on the disk, and the view of its project for the next machine. */
async function indexRootCase(): Promise<CaseSource> {
    const indexRootId = rig.nextWorkflowId("src-");
    await mkdir(join(root, "sources", indexRootId, "files"), { recursive: true });
    projectView = {
        project: { indexRoots: [{ indexRootId, name: indexRootId, root: { hostPath: join(root, "sources", indexRootId) }, protected: false }] },
        output: null,
        outputsProtected: false,
        siblings: [],
    };
    return { indexRootId, root: join(root, "sources", indexRootId, "profile") };
}

const acquireAndRelease: Case = async (lease) => {
    const outcome = await lease.acquire(SMALL);
    await lease.release();
    return outcome;
};

describe("an outage of the host at the start of a machine", () => {
    const OUTAGE: GateFailure = { reason: "the billing service at 10.0.0.7 does not answer", suspend: false, transient: true, code: "billing_unavailable" };

    const gates = [
        { gate: "the label hook", refuse: (failures: GateFailure[]) => backend.refusals.push(...failures) },
        {
            gate: "the read volume gate",
            refuse: (failures: GateFailure[]) => {
                resolveReadVolume = () => {
                    const failure = failures.shift();
                    return failure === undefined ? okAsync(READ_VOLUME) : errAsync(failure);
                };
            },
        },
    ];

    for (const { gate: name, refuse } of gates) {
        it(`waits in retrying at ${name}, and the timer starts the machine with no person`, async () => {
            const analysisId = rig.nextWorkflowId("an-");
            pauseRetryDelaysMs = [1_500];
            refuse([OUTAGE]);
            const run = start(analysisId, acquireAndRelease);

            const pause = await until(() => pauseOf(analysisId, "retrying"), "the wait of the lease");
            expect(pause).toMatchObject({
                workId: RUN_ID,
                waiter: { kind: "step", stepId: "s1" },
                cause: { kind: "host", reason: "billing_unavailable" },
                attempt: 0,
            });
            expect(JSON.stringify(pause)).not.toContain("10.0.0.7");
            expect(backend.spawned).toHaveLength(0);

            expect(await run.result).toEqual({ kind: "granted", size: SMALL });
            expect(backend.spawned).toHaveLength(1);
            expect(await pauseOf(analysisId, "retrying")).toBeUndefined();
        }, 60_000);

        it(`waits at ${name} for the machine of an index root too`, async () => {
            const source = await indexRootCase();
            pauseRetryDelaysMs = [1_000];
            refuse([OUTAGE]);
            const run = start("unused", acquireAndRelease, undefined, source);

            const waiting = await until(
                async () => (await queryPausesOfWork(livePool(), { indexRootId: source.indexRootId }, run.caseId))._unsafeUnwrap()[0],
                "the wait of the lease",
            );
            expect(waiting).toMatchObject({ state: "retrying", waiter: { kind: "profile" }, cause: { kind: "host", reason: "billing_unavailable" } });

            expect(await run.result).toEqual({ kind: "granted", size: SMALL });
            expect(backend.spawned).toHaveLength(1);
        }, 60_000);
    }

    it("shows the wait in the stream of the consumer, with the end of the timer", async () => {
        // The consumer reads the pause after each slice of its wait, thus the wait is much longer than a slice.
        pauseRetryDelaysMs = [2_000];
        backend.refusals.push(OUTAGE);
        const run = start(rig.nextWorkflowId("an-"), acquireAndRelease);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        expect(run.parts.map(({ state, cause, end }) => ({ state, cause, end }))).toEqual([
            { state: "retrying", cause: { kind: "host", reason: "billing_unavailable" }, end: undefined },
            { state: "running", cause: { kind: "host", reason: "billing_unavailable" }, end: "retry" },
        ]);
        expect(JSON.stringify(run.parts)).not.toContain("10.0.0.7");
    }, 60_000);

    it("takes the next delay of the schedule for each outage in a row, writes one error record, and a resume asks at once", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        pauseRetryDelaysMs = [1_000, 600_000];
        backend.refusals.push(OUTAGE, OUTAGE);
        const run = start(analysisId, acquireAndRelease);

        const second = await until(async () => {
            const pause = await pauseOf(analysisId, "retrying");
            return pause?.attempt === 1 ? pause : undefined;
        }, "the second wait of the lease");
        expect(Date.parse(second.retryAt ?? "") - Date.parse(second.pausedAt)).toBe(600_000);
        await until(() => Promise.resolve(run.parts.some((part) => part.attempt === 1) ? true : undefined), "the part of the second wait");
        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        expect(run.parts.at(-1)).toMatchObject({ state: "running", end: "resume" });
        const records = logs.records.filter(({ fields }) => fields.code === "work_outage" && fields.workflowId === second.workflowId);
        expect(records).toHaveLength(1);
    }, 60_000);

    it("shows a hold of the wait as paused, and a resume starts the machine", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        pauseRetryDelaysMs = [600_000];
        backend.refusals.push(OUTAGE);
        const run = start(analysisId, acquireAndRelease);
        await until(() => Promise.resolve(run.parts.some((part) => part.state === "retrying") ? true : undefined), "the mirrored wait");

        const { work, session } = workOf(analysisId);
        expect(await work.hold(session, RUN_ID)).toEqual({ kind: "held", workflows: 1 });
        await until(() => Promise.resolve(run.parts.some((part) => part.state === "paused") ? true : undefined), "the mirrored hold");
        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        expect(run.parts.map(({ state, end }) => ({ state, end }))).toEqual([
            { state: "retrying", end: undefined },
            { state: "paused", end: undefined },
            { state: "running", end: "resume" },
        ]);
    }, 60_000);

    it("ends the wait with a release, and no machine starts", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        pauseRetryDelaysMs = [600_000];
        backend.refusals.push(OUTAGE);
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        await until(() => Promise.resolve(run.parts.some((part) => part.state === "retrying") ? true : undefined), "the mirrored wait");

        await leases.releaseOwnedBy([run.caseId]);

        expect(await run.result).toEqual({ kind: "refused", reason: "released" });
        await until(async () => ((await leaseOf(run.caseId)) === undefined ? true : undefined), "the release of the lease");
        expect(await pauseOf(analysisId, "retrying")).toBeUndefined();
        expect(backend.spawned).toHaveLength(0);
        expect(run.parts.map(({ state, end }) => ({ state, end }))).toEqual([
            { state: "retrying", end: undefined },
            { state: "running", end: "abort" },
        ]);
    }, 60_000);

    it("waits for a person at an outage of an analysis when the schedule is empty", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        pauseRetryDelaysMs = [];
        backend.refusals.push(OUTAGE);
        const run = start(analysisId, acquireAndRelease);
        expect((await until(() => pauseOf(analysisId), "the pause of the lease")).cause).toEqual({ kind: "host", reason: "billing_unavailable" });

        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
    }, 60_000);

    it("ends the lease of an index root with no reason of the host when the schedule is empty", async () => {
        const source = await indexRootCase();
        pauseRetryDelaysMs = [];
        backend.refusals.push(OUTAGE);
        const run = start("unused", (lease) => lease.acquire(SMALL), undefined, source);

        expect(await run.result).toEqual({ kind: "refused", reason: "a service of the host does not answer" });
        expect((await leasesOfSource(source.indexRootId)).map((each) => each.state)).toEqual(["released"]);
    }, 60_000);
});

describe("the label gate", () => {
    it("pauses the start of the machine under the work of the consumer, mirrors the pause, and a resume of the work spawns", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        backend.refusals.push({ reason: "account_frozen", suspend: true });
        const run = start(analysisId, async (lease) => {
            const outcome = await lease.acquire(SMALL);
            await lease.release();
            return outcome;
        });

        const pause = await until(() => pauseOf(analysisId), "the pause of the lease");
        expect(pause.workflowId.startsWith(`sandboxlease:${analysisId}:${run.caseId}:`)).toBe(true);
        expect(pause).toMatchObject({
            workId: RUN_ID,
            workKind: "run",
            waiter: { kind: "step", stepId: "s1" },
            userId: "u-1",
            cause: { kind: "host", reason: "account_frozen" },
        });
        expect(backend.spawned).toHaveLength(0);
        await until(() => Promise.resolve(run.parts.some((part) => part.state === "paused") ? true : undefined), "the mirrored pause part");

        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        expect(backend.spawned).toHaveLength(1);
        expect(run.parts.map((part) => part.state)).toEqual(["paused", "running"]);
        expect(run.parts.every((part) => part.id === pause.workflowId && part.workId === RUN_ID)).toBe(true);
        expect(run.parts.every((part) => part.waiter?.kind === "step" && part.waiter.stepId === "s1")).toBe(true);
        const [paused, ended] = run.parts;
        expect(paused).toMatchObject({ state: "paused", cause: { kind: "host", reason: "account_frozen" }, pausedAt: pause.pausedAt, attempt: 0 });
        expect(ended).toMatchObject({ state: "running", cause: { kind: "host", reason: "account_frozen" }, pausedAt: pause.pausedAt, end: "resume" });
        expect(Date.parse(ended?.endedAt ?? "")).toBeGreaterThanOrEqual(Date.parse(pause.pausedAt));
    }, 60_000);

    it("pauses at a refusal of the read volume with the suspend flag, and a resume asks again", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const answers: ResolveReadVolume[] = [() => errAsync({ reason: "no_mandate", suspend: true }), () => okAsync(READ_VOLUME)];
        const asked: { leaseKey: string; sandboxId: string }[] = [];
        resolveReadVolume = (machine) => {
            asked.push({ leaseKey: machine.leaseKey, sandboxId: machine.sandboxId });
            return presentAt(answers.splice(0, 1), 0)(machine);
        };
        const run = start(analysisId, async (lease) => {
            const outcome = await lease.acquire(SMALL);
            await lease.release();
            return outcome;
        });

        expect((await until(() => pauseOf(analysisId), "the pause of the lease")).cause).toEqual({ kind: "host", reason: "no_mandate" });
        expect(backend.spawned).toHaveLength(0);
        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        expect(backend.spawned.map(({ spec }) => spec.readMounts.volume)).toEqual([READ_VOLUME]);
        const machine = { leaseKey: run.caseId, sandboxId: presentAt(backend.spawned, 0).sandboxId };
        expect(asked).toEqual([machine, machine]);
    }, 60_000);

    it("ends the lease at a refusal of the read volume with no suspend flag", async () => {
        resolveReadVolume = () => errAsync({ reason: "closed", suspend: false });
        const run = start(rig.nextWorkflowId("an-"), (lease) => lease.acquire(SMALL));

        expect(await run.result).toEqual({ kind: "refused", reason: "closed" });
        expect(backend.spawned).toHaveLength(0);
        expect(await leaseOf(run.caseId)).toBeUndefined();
    }, 60_000);

    it("ends the lease when the host refuses a machine that starts, and acquire gives the reason", async () => {
        const asked: { leaseKey: string; sandboxId: string }[] = [];
        confirmStart = ({ leaseKey, sandboxId }) => {
            asked.push({ leaseKey, sandboxId });
            return errAsync({ reason: "the drive Lab A cannot be read", suspend: false });
        };
        const run = start(rig.nextWorkflowId("an-"), (lease) => lease.acquire(SMALL));

        expect(await run.result).toEqual({ kind: "refused", reason: "the drive Lab A cannot be read" });
        expect(asked).toEqual([{ leaseKey: run.caseId, sandboxId: presentAt(backend.spawned, 0).sandboxId }]);
        expect([...backend.machines.keys()]).toEqual([]);
        expect(await leaseOf(run.caseId)).toBeUndefined();
    }, 60_000);

    it("starts the machine again after an outage of a start", async () => {
        pauseRetryDelaysMs = [10];
        const answers: ConfirmStart[] = [() => errAsync({ reason: "the storage does not answer", suspend: false, transient: true }), () => okAsync(undefined)];
        confirmStart = (machine) => presentAt(answers.splice(0, 1), 0)(machine);
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            const outcome = await lease.acquire(SMALL);
            await lease.release();
            return outcome;
        });

        expect(await run.result).toEqual({ kind: "granted", size: SMALL });
        const { sandboxId } = presentAt(backend.spawned, 0);
        expect(backend.spawned.map((machine) => machine.sandboxId)).toEqual([sandboxId, sandboxId]);
        expect(backend.standingAtSpawn).toEqual([[], []]);
    }, 60_000);

    it("ends the lease when the start of its machine throws, thus the lease holds no capacity", async () => {
        resolveReadVolume = () => new ResultAsync(Promise.reject(new Error("the gate has a defect")));
        // The owner still runs at the read of the lease, thus no sweep released it.
        const run = start(rig.nextWorkflowId("an-"), async (lease) => ({ outcome: await lease.acquire(SMALL), lease: await leaseOf(DBOS.workflowID ?? "") }));

        expect(await run.result).toEqual({ outcome: { kind: "failed", detail: "the gate has a defect" }, lease: undefined });
        expect(backend.spawned).toHaveLength(0);
    }, 60_000);

    it("ends the lease and its pause when the pause of the start throws", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        backend.refusals.push({ reason: "account_frozen", suspend: true });
        suspendRejects = true;
        const run = start(analysisId, async (lease) => ({ outcome: await lease.acquire(SMALL), lease: await leaseOf(DBOS.workflowID ?? "") }));

        expect(await run.result).toEqual({ outcome: { kind: "failed", detail: "the suspend notice has a defect" }, lease: undefined });
        expect((await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    it("ends the mirrored pause when the start throws after the resume", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const answers: ResolveReadVolume[] = [
            () => errAsync({ reason: "no_mandate", suspend: true }),
            () => new ResultAsync(Promise.reject(new Error("the gate has a defect"))),
        ];
        resolveReadVolume = (machine) => presentAt(answers.splice(0, 1), 0)(machine);
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        await until(() => Promise.resolve(run.parts.some((part) => part.state === "paused") ? true : undefined), "the mirrored pause part");
        await resumeRun(analysisId);

        expect(await run.result).toEqual({ kind: "failed", detail: "the gate has a defect" });
        expect(run.parts.map((part) => part.state)).toEqual(["paused", "running"]);
    }, 60_000);

    it("ends the lease at a refusal with no suspend flag, and acquire gives the reason", async () => {
        backend.refusals.push({ reason: "no_quota", suspend: false });
        const run = start(rig.nextWorkflowId("an-"), (lease) => lease.acquire(SMALL));

        expect(await run.result).toEqual({ kind: "refused", reason: "no_quota" });
        expect(backend.spawned).toHaveLength(0);
        expect(await leaseOf(run.caseId)).toBeUndefined();
        expect(run.parts).toEqual([]);
    }, 60_000);

    it("ends the lease of a source at a refusal with the suspend flag, because no person resumes the profile of a source", async () => {
        const source = await indexRootCase();
        const { indexRootId } = source;
        backend.refusals.push({ reason: "account_frozen", suspend: true });
        const run = start("unused", (lease) => lease.acquire(SMALL), undefined, source);

        expect(await run.result).toEqual({ kind: "refused", reason: "account_frozen" });
        expect(backend.spawned).toHaveLength(0);
        expect((await queryPausesOfWork(livePool(), { indexRootId }, run.caseId))._unsafeUnwrap()).toEqual([]);
        expect((await leasesOfSource(indexRootId)).map((each) => each.state)).toEqual(["released"]);
    }, 60_000);
});

describe("the machine of a lease", () => {
    it("gives the cause and the memory limit of a death during an exec, and the next exec runs on a new machine", async () => {
        let execs = 0;
        backend.exec = (_ref, request) => {
            execs += 1;
            if (execs === 1) {
                return Promise.resolve({
                    execId: "e1",
                    exitCode: null,
                    stdout: "",
                    stderr: "",
                    durationMs: null,
                    timedOut: false,
                    syntheticFailure: { reason: "sandbox-oom-killed" },
                });
            }
            return Promise.resolve({ execId: request.command.join(" "), exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, timedOut: false });
        };
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            const dead = (await lease.exec({ command: ["python", "big.py"] }, () => {}))._unsafeUnwrap();
            const next = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
            await lease.release();
            return { dead, next };
        });

        const outcome = await run.result;

        expect(outcome).toMatchObject({ dead: { syntheticFailure: { reason: "sandbox-oom-killed", memoryLimitGb: 2 } }, next: { exitCode: 0 } });
        const lost = logs.records.filter((record) => record.fields.execId === "e1");
        expect(lost).toMatchObject([
            {
                level: "warn",
                msg: "[sandbox-leases] the machine of a lease was lost during an exec",
                fields: { sandboxId: presentAt(backend.spawned, 0).sandboxId, cause: "sandbox-oom-killed" },
            },
        ]);
        expect(lost[0]?.fields).toHaveProperty("leaseKey");
        expect(lost[0]?.fields).toHaveProperty("leaseId");
        expect(execs).toBe(2);
        expect(backend.spawned).toHaveLength(2);
        expect(backend.torn).toContain(presentAt(backend.spawned, 0).sandboxId);
    }, 60_000);

    it("replaces a machine with no exec token: the exec gives the reason, and the next exec runs on a new machine", async () => {
        let execs = 0;
        backend.exec = (_ref, request) => {
            execs += 1;
            if (execs === 1) {
                return Promise.resolve({
                    execId: "e1",
                    exitCode: null,
                    stdout: "",
                    stderr: "",
                    durationMs: null,
                    timedOut: false,
                    syntheticFailure: { reason: "sandbox-no-exec-token" },
                });
            }
            return Promise.resolve({ execId: request.command.join(" "), exitCode: 0, stdout: "ok", stderr: "", durationMs: 1, timedOut: false });
        };
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            const refused = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
            const next = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
            await lease.release();
            return { refused, next };
        });

        const outcome = await run.result;

        expect(outcome).toMatchObject({ refused: { syntheticFailure: { reason: "sandbox-no-exec-token" } }, next: { exitCode: 0 } });
        expect(backend.spawned).toHaveLength(2);
        expect(backend.torn).toContain(presentAt(backend.spawned, 0).sandboxId);
    }, 60_000);

    it("moves an idle lease to idle, and the next exec waits for the grant and a new machine", async () => {
        backend.runningExecs = 0;
        const waits: string[] = [];
        const run = start(
            rig.nextWorkflowId("an-"),
            async (lease) => {
                await lease.acquire(SMALL);
                await DBOS.recv<string>("go", 60);
                const exec = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
                await lease.release();
                return exec;
            },
            (wait) => {
                waits.push(wait.state === "waiting" ? `waiting ${wait.size.cpu}/${wait.size.memoryGb}` : "ready");
                return Promise.resolve();
            },
        );
        const lease = await until(async () => {
            const row = await leaseOf(run.caseId);
            return row?.state === "granted" && row.machine !== undefined ? row : undefined;
        }, "the first machine");

        await untilSwept(async () => ((await leaseRow(lease.leaseId))?.state === "idle" ? true : undefined), "the idle removal");
        expect((await leaseRow(lease.leaseId))?.machine).toBeUndefined();
        expect(backend.torn).toEqual([presentAt(backend.spawned, 0).sandboxId]);

        backend.runningExecs = 1;
        await DBOS.send(run.caseId, "go", "go");
        expect(await run.result).toMatchObject({ exitCode: 0 });
        expect(backend.spawned).toHaveLength(2);
        expect(waits).toEqual(["waiting 1/2", "ready"]);
    }, 60_000);

    it("gives the capacity of an idle lease to the next request, and the idle lease gets it back first", async () => {
        backend.runningExecs = 0;
        const FULL = { cpu: 4, memoryGb: 8 };
        const idle = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(FULL);
            await DBOS.recv<string>("go", 60);
            const exec = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
            await lease.release();
            return exec;
        });
        const idleLease = await untilSwept(async () => {
            const row = await leaseOf(idle.caseId);
            return row?.state === "idle" ? row : undefined;
        }, "the idle removal of the first lease");
        // A busy machine stays, thus the second lease holds its grant.
        backend.runningExecs = 1;

        const holder = start(rig.nextWorkflowId("an-"), async (lease) => {
            const outcome = await lease.acquire(FULL);
            await DBOS.recv<string>("go", 60);
            await lease.release();
            return outcome;
        });
        await until(async () => ((await leaseOf(holder.caseId))?.state === "granted" ? true : undefined), "the grant of the second lease");

        // The exec of the idle lease waits: the second lease holds the whole budget.
        await DBOS.send(idle.caseId, "go", "go");
        await until(async () => ((await leaseRow(idleLease.leaseId))?.state === "requested" ? true : undefined), "the wake of the idle lease");
        const third = start(rig.nextWorkflowId("an-"), async (lease) => {
            const outcome = await lease.acquire(SMALL);
            await lease.release();
            return outcome;
        });
        await until(async () => leaseOf(third.caseId), "the request of the third lease");
        await sleep(GRANT_LOOKS_MS);
        expect((await leaseRow(idleLease.leaseId))?.state).toBe("requested");

        await DBOS.send(holder.caseId, "go", "go");
        expect(await holder.result).toEqual({ kind: "granted", size: FULL });
        expect(await idle.result).toMatchObject({ exitCode: 0 });
        expect(await third.result).toEqual({ kind: "granted", size: SMALL });
        // The idle lease kept its place at the front: its new machine starts before the machine of the later request.
        const owners = backend.spawned.map((entry) => entry.spec.leaseId);
        const thirdLease = presentAt(owners, owners.length - 1);
        expect(owners.lastIndexOf(idleLease.leaseId)).toBeLessThan(owners.indexOf(thirdLease));
    }, 60_000);

    it("moves a lease whose machine died to idle after the idle period, thus a paused step holds no grant", async () => {
        backend.exec = () =>
            Promise.resolve({
                execId: "x",
                exitCode: null,
                stdout: "",
                stderr: "",
                durationMs: null,
                timedOut: false,
                syntheticFailure: { reason: "sandbox-dead" },
            });
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            const dead = (await lease.exec({ command: ["ls"] }, () => {}))._unsafeUnwrap();
            await DBOS.recv<string>("go", 60);
            await lease.release();
            return dead;
        });
        const lease = await until(async () => leaseOf(run.caseId), "the lease");

        await untilSwept(async () => ((await leaseRow(lease.leaseId))?.state === "idle" ? true : undefined), "the idle removal of the dead lease");

        await DBOS.send(run.caseId, "go", "go");
        expect(await run.result).toMatchObject({ syntheticFailure: { reason: "sandbox-dead" } });
    }, 60_000);

    it("releases an idle lease", async () => {
        backend.runningExecs = 0;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            await DBOS.recv<string>("go", 60);
            await lease.release();
            return "released";
        });
        const lease = await untilSwept(async () => {
            const row = await leaseOf(run.caseId);
            return row?.state === "idle" ? row : undefined;
        }, "the idle removal");

        await DBOS.send(run.caseId, "go", "go");
        expect(await run.result).toBe("released");
        expect((await leaseRow(lease.leaseId))?.state).toBe("released");
    }, 60_000);

    it("releases the lease of an owner that ended without a release", async () => {
        const run = start(rig.nextWorkflowId("an-"), (lease) => lease.acquire(SMALL));
        await run.result;
        expect((await leaseOf(run.caseId))?.state).toBe("granted");

        await sweep();

        await until(async () => ((await leaseOf(run.caseId)) === undefined ? true : undefined), "the release at the owner end");
        expect(backend.torn).toEqual([presentAt(backend.spawned, 0).sandboxId]);
    }, 60_000);
});

describe("the mailbox of a lease", () => {
    it("starts one machine for concurrent acquires of one key", async () => {
        const run = start(rig.nextWorkflowId("an-"), (lease) =>
            DBOS.runStep(async () => {
                await Promise.all([lease.acquire(SMALL), lease.acquire(SMALL), lease.acquire(SMALL)]);
                const spawnedOnce = backend.spawned.length;
                await Promise.all([lease.release(), lease.release()]);
                return spawnedOnce;
            }),
        );

        expect(await run.result).toBe(1);
        expect(backend.machines.size).toBe(0);
        const rows = (await allLeases(livePool()))._unsafeUnwrap().filter((lease) => lease.leaseKey === run.caseId);
        expect(rows).toHaveLength(1);
    }, 60_000);

    it("leaves no machine after concurrent acquires and releases of one key and a last release", async () => {
        let failed = 0;
        const run = start(rig.nextWorkflowId("an-"), (lease) =>
            DBOS.runStep(async () => {
                const outcomes = await Promise.all([lease.acquire(SMALL), lease.release(), lease.acquire(SMALL), lease.release(), lease.acquire(SMALL)]);
                await lease.release();
                failed = outcomes.filter((outcome) => outcome?.kind === "failed").length;
            }),
        );

        await run.result;
        expect(failed).toBe(0);
        expect(await leaseOf(run.caseId)).toBeUndefined();
        expect(backend.machines.size).toBe(0);
    }, 60_000);

    it("releases a lease that waits for capacity, and the release does not wait", async () => {
        const holder = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire({ cpu: 4, memoryGb: 8 });
            await DBOS.recv<string>("go", 60);
            await lease.release();
        });
        await until(async () => ((await leaseOf(holder.caseId))?.state === "granted" ? true : undefined), "the grant of the holder");
        const waiter = start(rig.nextWorkflowId("an-"), (lease) => lease.acquire(SMALL));
        await until(async () => leaseOf(waiter.caseId), "the request of the waiter");

        await leases.release(waiter.caseId);

        expect(await waiter.result).toEqual({ kind: "refused", reason: "released" });
        expect((await leaseOf(holder.caseId))?.state).toBe("granted");
        await DBOS.send(holder.caseId, "go", "go");
        await holder.result;
    }, 60_000);

    it("ends a pause at the label gate with a release, and no row of the pause stays", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        backend.refusals.push({ reason: "account_frozen", suspend: true });
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        const pauses = async (): Promise<PauseRecord[]> => (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap();
        await until(async () => ((await pauses()).length === 1 ? true : undefined), "the pause of the lease");

        await leases.releaseOwnedBy([run.caseId]);

        expect(await run.result).toEqual({ kind: "refused", reason: "released" });
        await until(async () => ((await leaseOf(run.caseId)) === undefined ? true : undefined), "the release of the lease");
        expect(await pauses()).toEqual([]);
        expect(backend.spawned).toHaveLength(0);
    }, 60_000);

    it("ends the paused starts of two owners with one call", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        backend.refusals.push({ reason: "account_frozen", suspend: true }, { reason: "account_frozen", suspend: true });
        const runs = [start(analysisId, (lease) => lease.acquire(SMALL)), start(analysisId, (lease) => lease.acquire(SMALL))];
        const pauses = async (): Promise<PauseRecord[]> => (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap();
        await until(async () => ((await pauses()).length === 2 ? true : undefined), "the pauses of the leases");

        await leases.releaseOwnedBy(runs.map((run) => run.caseId));

        const refused = { kind: "refused", reason: "released" };
        expect(await Promise.all(runs.map((run) => run.result))).toEqual([refused, refused]);
        expect(await pauses()).toEqual([]);
    }, 60_000);

    it("ends a start that waits at the label gate when a cancel already deleted the row of its pause", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        backend.refusals.push({ reason: "account_frozen", suspend: true });
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        const pauses = async (): Promise<PauseRecord[]> => (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap();
        await until(async () => ((await pauses()).length === 1 ? true : undefined), "the pause of the lease");
        await livePool().query("DELETE FROM cortex_paused_work WHERE analysis_id = $1", [analysisId]);

        await leases.releaseOwnedBy([run.caseId]);

        await until(async () => ((await leaseOf(run.caseId)) === undefined ? true : undefined), "the release of the lease", 8_000);
        expect(await run.result).toEqual({ kind: "refused", reason: "released" });
    }, 60_000);

    it("refuses an acquire whose lease a purge released during the spawn, and the new machine goes", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const entered = gate();
        const left = gate();
        backend.spawnHeld = { entered: entered.open, left: left.opened };
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        await entered.opened;
        await livePool().query("UPDATE cortex_sandbox_leases SET state = 'released', machine = NULL WHERE analysis_id = $1", [analysisId]);
        left.open();

        expect(await run.result).toEqual({ kind: "refused", reason: "released" });
        expect(backend.machines.size).toBe(0);
    }, 60_000);

    it("removes the machine of an earlier request before the next one starts, when its first teardown failed", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            backend.failedTeardowns = 1;
            return lease.acquire(LARGER);
        });

        expect(await run.result).toEqual({ kind: "granted", size: LARGER });
        expect(backend.standingAtSpawn).toEqual([[], []]);
        expect([...backend.machines.keys()]).toEqual([presentAt(backend.spawned, 1).sandboxId]);
        await leases.release(run.caseId);
    }, 60_000);

    it("fails an acquire while the machine of an earlier request cannot be removed, and starts no second machine", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            backend.failedTeardowns = 2;
            return lease.acquire(LARGER);
        });

        const outcome = await run.result;

        const { sandboxId } = presentAt(backend.spawned, 0);
        expect(outcome).toEqual({
            kind: "failed",
            detail: `the earlier sandbox ${sandboxId} could not be removed, and two sandboxes must not share the same files`,
        });
        expect(backend.spawned).toHaveLength(1);
        expect([...backend.machines.keys()]).toEqual([sandboxId]);
        expect(await leaseOf(run.caseId)).toBeUndefined();
    }, 60_000);

    it("fails an acquire while the machine of an earlier request still ends, and starts no second machine", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            backend.lingering.add(presentAt(backend.spawned, 0).sandboxId);
            return lease.acquire(LARGER);
        });

        const outcome = z.object({ kind: z.literal("failed"), detail: z.string() }).parse(await run.result);
        expect(outcome.detail).toContain(presentAt(backend.spawned, 0).sandboxId);
        expect(backend.spawned).toHaveLength(1);
    }, 60_000);

    it("gives no lease id in the detail of a failed acquire, because an agent reads it", async () => {
        const run = start(rig.nextWorkflowId("an-"), (lease) => {
            backend.spawnFailure = (spec) => new Error(`the engine refused ${spec.leaseId} twice: ${spec.leaseId}`);
            return lease.acquire(SMALL);
        });

        const outcome = z.object({ kind: z.literal("failed"), detail: z.string() }).parse(await run.result);

        const [method] = await methodsOf(`${presentAt([...cases.values()].slice(-1), 0).analysisId}:${run.caseId}`);
        const secret = method?.workflowID.split(":")[3] ?? "";
        expect(z.uuid().safeParse(secret).success).toBe(true);
        expect(outcome.detail).toContain("the engine refused");
        expect(outcome.detail).not.toContain(secret);
    }, 60_000);

    it("does not change the next request when a spawn that a cancel left behind ends late", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const entered = gate();
        const left = gate();
        backend.spawnHeld = { entered: entered.open, left: left.opened };
        const done = gate();
        const run = start(analysisId, async (lease) => {
            const outcomes = [await lease.acquire(SMALL), await lease.acquire(LARGER)];
            await done.opened;
            return outcomes;
        });
        await entered.opened;
        backend.spawnHeld = undefined;
        const first = presentAt(await methodsOf(`${analysisId}:${run.caseId}`), 0).workflowID;
        await leases.release(run.caseId);
        const next = await until(async () => {
            const lease = await leaseOf(run.caseId);
            return lease?.machine === undefined ? undefined : lease;
        }, "the machine of the next request");
        expect(backend.machines.size).toBe(1);

        backend.machines.set(presentAt(backend.spawned, 0).sandboxId, presentAt(backend.spawned, 0).spec.leaseId);
        left.open();
        await executionLeft(first, 15_000);

        expect(await leaseOf(run.caseId)).toEqual(next);
        expect([...backend.machines.keys()]).toEqual([next.sandboxId ?? ""]);
        done.open();
        expect(await run.result).toEqual([
            { kind: "refused", reason: "released" },
            { kind: "granted", size: LARGER },
        ]);
        await leases.release(run.caseId);
    }, 60_000);

    it("gives no_lease to an exec while the next request of the key has no machine", async () => {
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            const ended = presentAt(
                [await leaseOf(DBOS.workflowID ?? "")].flatMap((row) => row ?? []),
                0,
            );
            await lease.release();
            await requestAgain(ended);
            const result = await lease.exec({ command: ["ls"], cwd: "/" }, () => Promise.resolve());
            return result.isErr() ? result.error : "ran";
        });

        expect(await run.result).toEqual({ kind: "no_lease" });
        await leases.release(run.caseId);
    }, 60_000);

    it("keeps each change of the lease when a host cancels the consumer with its children", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const { opened, open } = gate();
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            await opened;
        });
        run.result.catch(() => {});
        await until(async () => ((await leaseOf(run.caseId))?.machine === undefined ? undefined : true), "the machine of the lease");

        await DBOS.cancelWorkflow(run.caseId, { cancelChildren: true });
        await leases.releaseOwnedBy([run.caseId]);
        open();

        await until(async () => ((await leaseOf(run.caseId)) === undefined ? true : undefined), "the release of the lease");
        // The release deletes the row before DBOS records the end of its workflow.
        const methods = await until(async () => {
            const found = await methodsOf(`${analysisId}:${run.caseId}`);
            return found.some((method) => method.status === "PENDING") ? undefined : found;
        }, "the end of each method");
        expect(methods.map((method) => [method.workflowName, method.status]).sort()).toEqual([
            ["release", "SUCCESS"],
            ["start", "SUCCESS"],
        ]);
    }, 60_000);

    it("writes nothing to the ledger for a quiet lease, and no exec token at all", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            await DBOS.recv<string>("go", 60);
            await lease.release();
        });
        const lease = await until(async () => ((await leaseOf(run.caseId))?.machine === undefined ? undefined : leaseOf(run.caseId)), "the machine");
        await livePool().query("UPDATE cortex_sandbox_leases SET last_used_at = now() + interval '1 hour' WHERE lease_id = $1", [lease.leaseId]);

        await sweep();
        await sweep();

        expect((await methodsOf(lease.leaseId)).map((method) => method.workflowName)).toEqual(["start"]);
        await DBOS.send(run.caseId, "go", "go");
        await run.result;
        const methods = await methodsOf(lease.leaseId);
        const steps = await Promise.all([...methods.map((method) => method.workflowID), run.caseId].map((id) => DBOS.listWorkflowSteps(id)));
        expect(JSON.stringify([methods, steps])).not.toContain(EXEC_TOKEN);
    }, 60_000);
});

describe("a crash in a method", () => {
    /** Stop the host in an operation of the backend, and recover the method that ran it. */
    async function crashIn(
        at: "spawn" | "teardown" | "health",
        method: string,
        leaseIdOfCase: string,
        trigger: () => Promise<unknown>,
        beforeRecovery: () => Promise<unknown> = () => Promise.resolve(),
    ): Promise<void> {
        const entered = gate();
        const left = gate();
        backend.crash = { at, entered: entered.open, left: left.opened };
        await trigger();
        await entered.opened;
        const running = presentAt(
            (await methodsOf(leaseIdOfCase)).filter((each) => each.workflowName === method && each.status === "PENDING"),
            0,
        );
        await DBOS.cancelWorkflow(running.workflowID);
        left.open();
        await executionLeft(running.workflowID, 15_000);
        await beforeRecovery();
        await (await DBOS.resumeWorkflow(running.workflowID)).getResult();
    }

    it("continues a start with the machine that the row named before the spawn", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const done = gate();
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            await done.opened;
        });
        const { caseId } = run;

        await crashIn("spawn", "start", `${analysisId}:${caseId}`, () => Promise.resolve());

        expect(backend.spawned.map((each) => each.sandboxId)).toEqual([presentAt(backend.spawned, 0).sandboxId, presentAt(backend.spawned, 0).sandboxId]);
        expect((await leaseOf(caseId))?.machine?.sandboxId).toBe(presentAt(backend.spawned, 0).sandboxId);
        done.open();
        await run.result;
        await leases.release(caseId);
        expect(backend.machines.size).toBe(0);
    }, 60_000);

    it("asks for the read volume again with the same key and the same machine when a start continues", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const asked: { user: string; leaseKey: string; sandboxId: string }[] = [];
        resolveReadVolume = ({ session, leaseKey, sandboxId }) => {
            asked.push({ user: session.identity.user, leaseKey, sandboxId });
            return okAsync(READ_VOLUME);
        };
        const run = start(analysisId, (lease) => lease.acquire(SMALL));

        await crashIn("spawn", "start", `${analysisId}:${run.caseId}`, () => Promise.resolve());

        const { sandboxId } = presentAt(backend.spawned, 0);
        const machine = { user: "u-1", leaseKey: run.caseId, sandboxId };
        expect(asked).toEqual([machine, machine]);
        await run.result;
        await leases.release(run.caseId);
    }, 60_000);

    it("continues a release, and the machine goes", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        await run.result;

        await crashIn("teardown", "release", `${analysisId}:${run.caseId}`, () => leases.releaseOwnedBy([run.caseId]));

        expect(await leaseOf(run.caseId)).toBeUndefined();
        expect(backend.machines.size).toBe(0);
    }, 60_000);

    it("continues a release, and does not end the lease that the consumer requested in the meantime", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        // A sweep releases each lease of an ended owner, thus the consumer stays until the last assertion.
        const done = gate();
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            await done.opened;
        });
        try {
            const first = await until(async () => {
                const lease = await leaseOf(run.caseId);
                return lease?.machine === undefined ? undefined : lease;
            }, "the machine");

            await crashIn(
                "teardown",
                "release",
                first.leaseId,
                () => leases.releaseOwnedBy([run.caseId]),
                () => requestAgain(first),
            );

            expect((await leaseOf(run.caseId))?.state).toBe("requested");
            expect(backend.machines.size).toBe(0);
        } finally {
            done.open();
            await run.result;
            await leases.release(run.caseId);
        }
    }, 60_000);

    it("continues a tick, and the idle machine goes", async () => {
        backend.runningExecs = 0;
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            await DBOS.recv<string>("go", 60);
            await lease.release();
        });
        await until(async () => ((await leaseOf(run.caseId))?.machine === undefined ? undefined : true), "the machine of the lease");
        // The server measures the idle period, thus no clock of the test can pass it.
        await sleep(1_100);

        await crashIn("health", "tick", `${analysisId}:${run.caseId}`, sweep);

        expect((await leaseOf(run.caseId))?.state).toBe("idle");
        expect(backend.machines.size).toBe(0);
        await DBOS.send(run.caseId, "go", "go");
        await run.result;
    }, 60_000);
});

describe("the read volume of the host", () => {
    it("takes the place of the sources and the other analyses of the view", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        await mkdir(join(root, "sources", "ir-1", "files"), { recursive: true });
        await mkdir(join(root, "an-sibling"), { recursive: true });
        projectView = {
            project: { indexRoots: [{ indexRootId: "ir-1", name: "ir-1", root: { hostPath: join(root, "sources", "ir-1") }, protected: false }] },
            output: null,
            outputsProtected: false,
            siblings: [{ analysisId: "an-sibling", name: "sibling", output: null, outputsProtected: false }],
        };
        resolveReadVolume = () => okAsync(READ_VOLUME);
        const run = start(analysisId, (lease) => lease.acquire(SMALL));

        const outcome = await run.result;
        projectView = EMPTY_PROJECT_VIEW;

        expect(outcome).toEqual({ kind: "granted", size: SMALL });
        expect(backend.spawned.map(({ spec }) => spec.readMounts)).toEqual([
            { ownRoot: join(root, analysisId), indexRoots: [], siblings: [], volume: READ_VOLUME },
        ]);
        await leases.release(run.caseId);
    }, 60_000);
});

describe("the answer whether a sandbox still lives", () => {
    it("answers for an index root, and not for another one", async () => {
        const indexRootId = rig.nextWorkflowId("src-");
        const run = start("unused", (lease) => lease.acquire(SMALL), undefined, { indexRootId, root: join(root, "sources", indexRootId, "profile") });
        await run.result;

        expect(await leases.hasLiveSandbox({ indexRootId })).toBe(true);
        expect(await leases.hasLiveSandbox({ indexRootId, leaseKey: run.caseId })).toBe(true);
        expect(await leases.hasLiveSandbox({ indexRootId, leaseKey: "another-profile" })).toBe(false);
        expect(await leases.hasLiveSandbox({ indexRootId: "another-source" })).toBe(false);
        expect(await leases.hasLiveSandbox({ analysisId: indexRootId })).toBe(false);

        backend.failedTeardowns = 1;
        await leases.release(run.caseId);
        expect(await leases.hasLiveSandbox({ indexRootId })).toBe(true);

        await sweep();
        expect(await leases.hasLiveSandbox({ indexRootId })).toBe(false);
    }, 60_000);

    it("is true for a machine that runs and for one whose teardown failed, and false after the sweep removed it", async () => {
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, (lease) => lease.acquire(SMALL));
        await run.result;
        expect(await leases.hasLiveSandbox({ analysisId })).toBe(true);
        expect(await leases.hasLiveSandbox({ analysisId, leaseKey: run.caseId })).toBe(true);
        expect(await leases.hasLiveSandbox({ analysisId, leaseKey: "another-step" })).toBe(false);
        expect(await leases.hasLiveSandbox({ analysisId: "another-analysis" })).toBe(false);

        backend.failedTeardowns = 1;
        await leases.release(run.caseId);
        expect(await leaseOf(run.caseId)).toBeUndefined();
        expect(await leases.hasLiveSandbox({ analysisId })).toBe(true);
        await livePool().query("DELETE FROM cortex_sandbox_leases WHERE analysis_id = $1", [analysisId]);
        expect(await leases.hasLiveSandbox({ analysisId })).toBe(true);
        expect(await leases.hasLiveSandbox({ analysisId, leaseKey: run.caseId })).toBe(true);
        expect(await leases.hasLiveSandbox({ analysisId, leaseKey: "another-step" })).toBe(false);
        backend.machines.clear();

        await sweep();
        expect(await leases.hasLiveSandbox({ analysisId })).toBe(false);
        expect(backend.machines.size).toBe(0);
    }, 60_000);
});

describe("the access of a command", () => {
    const REFUSED: GateFailure = { reason: "the account is closed", suspend: false };
    const OUTAGE: GateFailure = { reason: "the service restarts", suspend: false, transient: true, code: "access_unavailable" };

    /** A gate that gives each answer one time, and then confirms. */
    const answers = (...given: (GateFailure | undefined)[]): ConfirmAccess => {
        const left = [...given];
        return () => {
            const failure = left.shift();
            return failure === undefined ? okAsync(undefined) : errAsync(failure);
        };
    };

    const command: ExecRequest = { command: ["run"] };

    /** The cases share the budget of the module, thus the lease of a case that ended must go before the next one. */
    afterEach(async () => {
        confirmAccess = undefined;
        await untilSwept(
            async () => ((await allLeases(livePool()))._unsafeUnwrap().every(({ state }) => state === "released") ? true : undefined),
            "the end of the leases",
        );
    }, 30_000);

    /** The error of an exec, thus a case can run the next command. */
    const errorOf = (ran: Promise<unknown>): Promise<unknown> =>
        ran.then(
            () => undefined,
            (error: unknown) => error,
        );

    /** Each part of a refusal that the work reads, and no reason of the host in the message. */
    const expectRefusal = (error: unknown, failure: GateFailure): void => {
        if (failure.credential === true) expect(error).toBeInstanceOf(CredentialRefused);
        else {
            expect(error).toBeInstanceOf(AccessRefused);
            expect(error).toMatchObject({ reason: failure.reason, suspend: failure.suspend });
        }
        expect(errorMessageOf(error)).not.toContain(failure.reason);
    };

    /** The backend has no machine, and the first machine of the case was removed. */
    const machineGone = (): void => {
        expect([...backend.machines.keys()]).toEqual([]);
        expect(backend.torn).toContain(presentAt(backend.spawned, 0).sandboxId);
    };

    it("asks with the session of the lease, and the command runs", async () => {
        const sessions: SpawnSession[] = [];
        confirmAccess = (session) => {
            sessions.push(session);
            return okAsync(undefined);
        };
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            return (await lease.exec(command, () => {}))._unsafeUnwrap();
        });
        expect(await run.result).toMatchObject({ exitCode: 0 });
        expect(sessions.map(({ scope }) => scope)).toEqual([{ kind: "analysis", analysisId, projectId: "p1" }]);
    }, 60_000);

    for (const { name, failure } of [
        { name: "a refusal", failure: REFUSED },
        { name: "a refusal with the suspend flag", failure: { ...REFUSED, suspend: true } },
        { name: "a refused credential", failure: { ...REFUSED, credential: true } },
    ]) {
        it(`runs no command after ${name}, ends the lease, and the next acquire gives a new machine`, async () => {
            confirmAccess = answers(failure);
            let error: unknown;
            const run = start(rig.nextWorkflowId("an-"), async (lease) => {
                await lease.acquire(SMALL);
                error = await errorOf(lease.exec(command, () => {}));
                const { execIds, torn } = { execIds: [...backend.execIds], torn: [...backend.torn] };
                const held = (await lease.exec(command, () => {})).isOk();
                await lease.acquire(SMALL);
                const next = (await lease.exec(command, () => {}))._unsafeUnwrap();
                return { execIds, torn, held, next };
            });

            const outcome = await run.result;

            expectRefusal(error, failure);
            expect(outcome).toMatchObject({ execIds: [], torn: [presentAt(backend.spawned, 0).sandboxId], held: false, next: { exitCode: 0 } });
            expect(backend.spawned).toHaveLength(2);
        }, 60_000);
    }

    it("waits out an outage before the submit, shows the wait, and the command runs one time", async () => {
        let down = true;
        confirmAccess = () => (down ? errAsync(OUTAGE) : okAsync(undefined));
        const analysisId = rig.nextWorkflowId("an-");
        const run = start(analysisId, async (lease) => {
            await lease.acquire(SMALL);
            return (await lease.exec(command, () => {}))._unsafeUnwrap();
        });
        const row = await until(
            async () => (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap().find((pause) => pause.workflowId === run.caseId),
            "the wait for the host",
        );
        expect(row).toMatchObject({ state: "retrying", cause: { kind: "host", reason: "access_unavailable" } });
        expect(backend.execIds).toEqual([]);

        down = false;
        expect(await run.result).toMatchObject({ exitCode: 0 });
        expect(backend.execIds).toHaveLength(1);
        expect((await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap()).toEqual([]);
    }, 60_000);

    /** The exec of the product on a clock that jumps, over a sandbox that ends the command after `runsMs`. */
    function runsFor(runsMs: number): void {
        backend.exec = (ref, request, emit, access) => {
            const startedAt = Date.now();
            let elapsed = 0;
            const answer = (_input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
                if (init?.method === "POST") return Promise.resolve(new Response("{}", { status: 202 }));
                const ended = elapsed >= runsMs;
                const events = [30_000, 60_000].filter((atMs) => elapsed >= atMs).map((_, i) => ({ seq: i + 1, payload: { n: i + 1 } }));
                const result = ended ? { execId: "x", exitCode: 0, stdout: "secret output", stderr: "", durationMs: runsMs, timedOut: false } : undefined;
                return Promise.resolve(Response.json({ status: ended ? "completed" : "running", events, cursor: events.length, result }));
            };
            return runExec(
                ref,
                "x",
                request,
                emit,
                startedAt + 3_600_000,
                {
                    fetch: Object.assign(answer, { preconnect: fetch.preconnect }),
                    clock: {
                        now: () => startedAt + elapsed,
                        wait: (ms) => {
                            elapsed += ms;
                            return Promise.resolve();
                        },
                    },
                    isCancelled: () => Promise.resolve(false),
                },
                access,
            );
        };
    }

    it("removes the machine of a command that runs when the host begins to refuse", async () => {
        confirmAccess = answers(undefined, undefined, REFUSED);
        runsFor(3_000_000);
        const emitted: unknown[] = [];
        let error: unknown;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            error = await errorOf(lease.exec(command, (event) => void emitted.push(event)));
            machineGone();
        });
        await run.result;
        expectRefusal(error, REFUSED);
        // The poll that the host refused brought the second event.
        expect(emitted).toEqual([{ n: 1 }]);
        expect(logs.records.some(({ fields }) => fields.reason === REFUSED.reason)).toBe(true);
    }, 60_000);

    for (const { name, answer, seen } of [
        { name: "gives its output after the host confirms", answer: undefined, seen: { stdout: "secret output", emitted: [{ n: 1 }, { n: 2 }] } },
        { name: "gives nothing after the host refuses", answer: REFUSED, seen: { stdout: undefined, emitted: [] } },
        { name: "gives nothing after the host refuses the credential", answer: { ...REFUSED, credential: true }, seen: { stdout: undefined, emitted: [] } },
    ]) {
        it(`a command that ends during an outage ${name}`, async () => {
            let state: "up" | "down" | "answers" = "up";
            confirmAccess = () => {
                if (state === "up") {
                    state = "down";
                    return okAsync(undefined);
                }
                if (state === "down") return errAsync(OUTAGE);
                return answer === undefined ? okAsync(undefined) : errAsync(answer);
            };
            runsFor(60_000);
            const emitted: unknown[] = [];
            let stdout: string | undefined;
            let error: unknown;
            const analysisId = rig.nextWorkflowId("an-");
            const run = start(analysisId, async (lease) => {
                await lease.acquire(SMALL);
                error = await errorOf(
                    lease
                        .exec(command, (event) => void emitted.push(event))
                        .then((ran) => {
                            stdout = ran._unsafeUnwrap().stdout;
                        }),
                );
                if (answer !== undefined) machineGone();
            });
            await until(
                async () => (await queryPausesOfWork(livePool(), { analysisId }, RUN_ID))._unsafeUnwrap().find((pause) => pause.workflowId === run.caseId),
                "the wait for the host",
            );
            expect({ stdout, emitted }).toEqual({ stdout: undefined, emitted: [] });

            state = "answers";
            await run.result;
            expect({ stdout, emitted }).toEqual(seen);
            if (answer === undefined) expect(error).toBeUndefined();
            else expectRefusal(error, answer);
        }, 60_000);
    }

    it("ends the lease of an exec that fails with no answer of the machine, because its command can still run", async () => {
        confirmAccess = answers();
        backend.exec = () => Promise.reject(new Error("the answer to the submit was lost"));
        let error: unknown;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            error = await errorOf(lease.exec(command, () => {}));
            machineGone();
        });
        await run.result;
        expect(errorMessageOf(error)).toBe("the answer to the submit was lost");
    }, 60_000);

    for (const { name, result } of [
        { name: "exits with an error", result: { exitCode: 1, timedOut: false } },
        { name: "passes its time limit", result: { exitCode: 124, timedOut: true } },
    ]) {
        it(`keeps the lease and the machine of a command that ${name}`, async () => {
            confirmAccess = answers();
            backend.exec = () => Promise.resolve({ execId: "x", stdout: "", stderr: "the script failed", durationMs: 1, ...result });
            const run = start(rig.nextWorkflowId("an-"), async (lease) => {
                await lease.acquire(SMALL);
                const first = (await lease.exec(command, () => {}))._unsafeUnwrap();
                const second = (await lease.exec(command, () => {}))._unsafeUnwrap();
                const machines = [...backend.machines.keys()];
                await lease.release();
                return { first, second, machines };
            });
            expect(await run.result).toMatchObject({ first: result, second: result, machines: [presentAt(backend.spawned, 0).sandboxId] });
            expect(backend.spawned).toHaveLength(1);
        }, 60_000);
    }

    it("keeps the lease of an exec that fails when the host gives no gate", async () => {
        backend.exec = () => Promise.reject(new Error("the answer to the submit was lost"));
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            await errorOf(lease.exec(command, () => {}));
            const machines = [...backend.machines.keys()];
            await lease.release();
            return machines;
        });
        expect(await run.result).toEqual([presentAt(backend.spawned, 0).sandboxId]);
    }, 60_000);

    it("releases the lease of a refused command after the database answers again", async () => {
        confirmAccess = answers();
        backend.exec = () => {
            failedQueries = 1;
            return Promise.reject(new AccessRefused(REFUSED.reason, false));
        };
        let error: unknown;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            error = await errorOf(lease.exec(command, () => {}));
            machineGone();
        });
        await run.result;
        expect(failedQueries).toBe(0);
        expectRefusal(error, REFUSED);
    }, 60_000);

    it("gives the refusal also when the machine does not go, and the sweep removes the machine", async () => {
        confirmAccess = answers(REFUSED);
        backend.failedTeardowns = 1;
        let error: unknown;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            error = await errorOf(lease.exec(command, () => {}));
            return [...backend.machines.keys()];
        });
        expect(await run.result).toEqual([presentAt(backend.spawned, 0).sandboxId]);
        expectRefusal(error, REFUSED);
        await untilSwept(() => Promise.resolve(backend.machines.size === 0 ? true : undefined), "the end of the machine");
    }, 60_000);

    it("asks again when the wait for a machine outlasts the confirmation", async () => {
        confirmAccess = answers(undefined, REFUSED);
        let error: unknown;
        const run = start(rig.nextWorkflowId("an-"), async (lease) => {
            await lease.acquire(SMALL);
            // The exec finds no machine, and the start of the new one takes 31 s.
            const machine = presentAt([...backend.machines.keys()], 0);
            await livePool().query("UPDATE cortex_sandbox_leases SET machine = NULL WHERE sandbox_id = $1", [machine]);
            backend.spawnHeld = {
                entered: () => {
                    clockAheadMs = 31_000;
                },
                left: Promise.resolve(),
            };
            error = await errorOf(lease.exec(command, () => {}));
            machineGone();
        });
        await run.result;
        expect(clockAheadMs).toBe(31_000);
        expectRefusal(error, REFUSED);
        expect(backend.execIds).toEqual([]);
    }, 60_000);
});
