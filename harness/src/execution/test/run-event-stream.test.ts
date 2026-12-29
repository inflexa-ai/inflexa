/**
 * The run-event read seam driven against a real Postgres and a launched DBOS:
 * real workflows write real durable streams, and the assertions are on what a
 * subscriber ends up holding.
 *
 * The emitter workflow is registered ONCE at module top level — DBOS demands
 * `registerWorkflow` before `launch`, and the rig launches lazily — so the test
 * bodies just start it. It optionally parks on a `release` message so a test can
 * hold a run open, publishing a `gated` event first so "the pre-gate parts are
 * durably written" is a fact the test waits on rather than a delay it hopes for.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { errAsync, okAsync } from "neverthrow";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import type { ChatPart } from "../../contracts/chat-parts.js";
import type { DbError } from "../../lib/db-result.js";
import { insertRun, queryRun, updateRunStatus } from "../../state/runs.js";
import type { RunStatus } from "../../state/schema.js";
import { insertStepExecution } from "../../state/step-executions.js";
import { createRunEventStream, type RunEventRunRead, type RunEventStreamDeps } from "../run-event-stream.js";

if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

type EmitInput = {
    readonly before: unknown[];
    readonly after: unknown[];
    /** Park between the two batches until the test sends `release`. */
    readonly gate: boolean;
};

const emitRunEvents = DBOS.registerWorkflow(
    async (input: EmitInput): Promise<number> => {
        for (const part of input.before) await DBOS.writeStream("events", part);
        if (input.gate) {
            await DBOS.setEvent("gated", true);
            await DBOS.recv<string>("release", 60);
        }
        for (const part of input.after) await DBOS.writeStream("events", part);
        return input.before.length + input.after.length;
    },
    { name: "run-event-stream-test-emitter" },
);

let rig: DbosTestRig;

beforeAll(async () => {
    rig = await setupDbosForTests("run_event_stream");
});

afterAll(async () => {
    await rig.drop();
});

// ── Fixtures ─────────────────────────────────────────────────────────

const activity = (runId: string, stepId: string, phase: string, text: string): unknown => ({
    type: "data-step-activity",
    id: `step-activity-${runId}-${stepId}`,
    runId,
    stepId,
    phase,
    activity: text,
});

const summary = (runId: string, stepId: string, markdown: string): unknown => ({
    type: "data-step-summary",
    id: `step-summary-${runId}-${stepId}`,
    runId,
    stepId,
    agentId: "bio",
    markdown,
});

const dagState = (runId: string, statuses: readonly string[]): unknown => ({
    type: "data-dag-state",
    id: `dag-${runId}`,
    runId,
    steps: statuses.map((status, i) => ({ id: `T1S${i + 1}`, name: `step ${i + 1}`, agent: "bio", status, level: 0, dependsOn: [] })),
});

const runCompleted = (runId: string): unknown => ({
    type: "data-run-completed",
    runId,
    status: "completed",
    completedSteps: 1,
    totalSteps: 1,
    artifactCount: 0,
    findings: [],
});

// ── Helpers ──────────────────────────────────────────────────────────

/** Start the emitter under `workflowId` and hand back a handle to its result. */
function startEmitter(workflowId: string, input: EmitInput): Promise<{ getResult: () => Promise<number> }> {
    return DBOS.startWorkflow(emitRunEvents, { workflowID: workflowId })(input);
}

/** Record a step's child workflow id the way a running child workflow does. The run has its row before a step starts. */
async function recordChild(pool: DbosTestRig["pool"], runId: string, stepId: string, childWorkflowId: string): Promise<void> {
    if ((await queryRun(pool, runId))._unsafeUnwrap() === null) {
        (await insertRun(pool, { runId, analysisId: `analysis-${runId}`, workflowName: "executeAnalysis" }))._unsafeUnwrap();
    }
    (
        await insertStepExecution(pool, {
            runId,
            stepId,
            analysisId: `analysis-${runId}`,
            wave: 0,
            agentId: "bio",
            childWorkflowId,
        })
    )._unsafeUnwrap();
}

/** Poll `predicate` until it holds, or fail the test on the deadline. */
async function waitUntil(predicate: () => boolean, label: string, timeoutMs = 15_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (!predicate()) {
        if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
        await sleep(25);
    }
}

/** Reject rather than hang when a promise that should settle does not. */
async function settlesWithin<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    const gate = new AbortController();
    try {
        return await Promise.race([
            promise,
            sleep(timeoutMs, undefined, { signal: gate.signal }).then(() => {
                throw new Error(`${label} did not settle within ${timeoutMs}ms`);
            }),
        ]);
    } finally {
        // The abort ends the armed wait of a settled race; the race absorbed its
        // rejection when it attached to each arm, so nothing reaches the process.
        gate.abort();
    }
}

const typesOf = (parts: readonly ChatPart[]): string[] => parts.map((p) => p.type);

const activitiesOf = (parts: readonly ChatPart[]) => parts.flatMap((p) => (p.type === "data-step-activity" ? [p] : []));

// ── Single-stream reading ────────────────────────────────────────────

describe("run-event stream — one workflow", () => {
    it("delivers a finished run's parts in write order and settles", async () => {
        const runId = rig.nextWorkflowId("run-order-");
        const handle = await startEmitter(runId, {
            before: [dagState(runId, ["running"]), summary(runId, "T1S1", "first"), summary(runId, "T1S2", "second"), runCompleted(runId)],
            after: [],
            gate: false,
        });
        await handle.getResult();

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription on a terminal run",
        );

        expect(typesOf(seen)).toEqual(["data-dag-state", "data-step-summary", "data-step-summary", "data-run-completed"]);
        const summaries = seen.flatMap((p) => (p.type === "data-step-summary" ? [p] : []));
        expect(summaries[0]?.markdown).toBe("first");
        expect(summaries[1]?.markdown).toBe("second");
    });

    it("drops values that are not chat data parts and keeps reading", async () => {
        const runId = rig.nextWorkflowId("run-junk-");
        const handle = await startEmitter(runId, {
            before: [{ type: "data-loop-event", data: { stepId: "T1S1", event: { kind: "iteration" } } }, summary(runId, "T1S1", "survivor"), "not-an-object"],
            after: [],
            gate: false,
        });
        await handle.getResult();

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription over non-contract values",
        );

        expect(typesOf(seen)).toEqual(["data-step-summary"]);
    });

    it("keeps delivering after the handler throws, and logs the failure", async () => {
        const runId = rig.nextWorkflowId("run-throw-");
        const handle = await startEmitter(runId, {
            before: [summary(runId, "T1S1", "first"), summary(runId, "T1S2", "second"), summary(runId, "T1S3", "third")],
            after: [],
            gate: false,
        });
        await handle.getResult();

        const seen: ChatPart[] = [];
        const logger = createCapturingLogger();
        const stream = createRunEventStream({ pool: rig.pool, logger });
        await settlesWithin(
            stream.subscribe({
                runId,
                onPart: (p) => {
                    seen.push(p);
                    if (seen.length === 1) throw new Error("handler defect");
                },
                signal: new AbortController().signal,
            }),
            20_000,
            "subscription with a throwing handler",
        );

        expect(seen).toHaveLength(3);
        expect(logger.records.some((r) => r.level === "warn" && r.msg.includes("handler threw"))).toBe(true);
    });

    it("settles only after a slow handler has taken the last part", async () => {
        const runId = rig.nextWorkflowId("run-slow-");
        const handle = await startEmitter(runId, {
            before: [summary(runId, "T1S1", "first"), summary(runId, "T1S2", "second"), runCompleted(runId)],
            after: [],
            gate: false,
        });
        await handle.getResult();

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({
                runId,
                onPart: async (p) => {
                    await sleep(200);
                    seen.push(p);
                },
                signal: new AbortController().signal,
            }),
            20_000,
            "subscription with a slow handler",
        );

        expect(typesOf(seen)).toEqual(["data-step-summary", "data-step-summary", "data-run-completed"]);
    });
});

// ── Parent + child fan-in ────────────────────────────────────────────

describe("run-event stream — parent and child fan-in", () => {
    it("delivers step-level parts from every recorded child alongside run-level parts", async () => {
        const runId = rig.nextWorkflowId("run-fanin-");
        const childA = `${runId}-child-a`;
        const childB = `${runId}-child-b`;

        const parent = await startEmitter(runId, { before: [dagState(runId, ["running", "running"]), runCompleted(runId)], after: [], gate: false });
        const a = await startEmitter(childA, {
            before: [activity(runId, "T1S1", "executing", "Running deseq2.R"), summary(runId, "T1S1", "A")],
            after: [],
            gate: false,
        });
        const b = await startEmitter(childB, { before: [summary(runId, "T1S2", "B")], after: [], gate: false });
        await Promise.all([parent.getResult(), a.getResult(), b.getResult()]);

        await recordChild(rig.pool, runId, "T1S1", childA);
        await recordChild(rig.pool, runId, "T1S2", childB);

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }), 20_000, "fan-in subscription");

        // Ordering holds within a stream, not across them — assert on the set.
        const summaries = seen.flatMap((p) => (p.type === "data-step-summary" ? [p] : [])).map((p) => p.markdown);
        expect(summaries.sort()).toEqual(["A", "B"]);
        expect(typesOf(seen).filter((t) => t === "data-run-completed")).toHaveLength(1);
        expect(typesOf(seen).filter((t) => t === "data-step-activity")).toHaveLength(1);
        // Each workflow is opened once, so nothing is delivered twice.
        expect(seen).toHaveLength(5);
    });

    it("picks up a child that starts after the subscription, without resubscribing", async () => {
        const runId = rig.nextWorkflowId("run-late-");
        const childId = `${runId}-child-late`;

        const parent = await startEmitter(runId, { before: [dagState(runId, ["running"])], after: [runCompleted(runId)], gate: true });
        await DBOS.getEvent<boolean>(runId, "gated", 30);

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        const subscription = stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal });

        await waitUntil(() => seen.some((p) => p.type === "data-dag-state"), "the parent's first part");

        const child = await startEmitter(childId, { before: [summary(runId, "T1S1", "late child")], after: [], gate: false });
        await child.getResult();
        await recordChild(rig.pool, runId, "T1S1", childId);

        await waitUntil(() => seen.some((p) => p.type === "data-step-summary"), "the late child's part");

        await DBOS.send(runId, "go", "release");
        await parent.getResult();
        await settlesWithin(subscription, 20_000, "subscription after the run finished");

        expect(seen.flatMap((p) => (p.type === "data-step-summary" ? [p] : [])).at(0)?.markdown).toBe("late child");
        expect(typesOf(seen)).toContain("data-run-completed");
    });

    it("keeps the parent and the remaining children when one child yields nothing", async () => {
        const runId = rig.nextWorkflowId("run-badchild-");
        const goodChild = `${runId}-child-good`;

        const parent = await startEmitter(runId, { before: [runCompleted(runId)], after: [], gate: false });
        const good = await startEmitter(goodChild, { before: [summary(runId, "T1S2", "good")], after: [], gate: false });
        await Promise.all([parent.getResult(), good.getResult()]);

        // A child workflow id in the ledger that no workflow ever backed — the
        // shape a crashed or never-dispatched step leaves behind.
        await recordChild(rig.pool, runId, "T1S1", `${runId}-child-absent`);
        await recordChild(rig.pool, runId, "T1S2", goodChild);

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription with an unbacked child",
        );

        expect(typesOf(seen).sort()).toEqual(["data-run-completed", "data-step-summary"]);
    });
});

// ── Lifecycle ────────────────────────────────────────────────────────

describe("run-event stream — lifecycle", () => {
    it("settles without hanging when the run is already terminal and emitted nothing", async () => {
        const runId = rig.nextWorkflowId("run-empty-");
        const handle = await startEmitter(runId, { before: [], after: [], gate: false });
        await handle.getResult();

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription on an empty terminal run",
        );

        expect(seen).toEqual([]);
    });

    it("settles for a run id no workflow ever used", async () => {
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        const seen: ChatPart[] = [];
        await settlesWithin(
            stream.subscribe({ runId: "run-that-never-existed", onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription on an unknown run",
        );

        expect(seen).toEqual([]);
    });

    it("stops delivering and settles when the caller aborts mid-run", async () => {
        const runId = rig.nextWorkflowId("run-abort-");
        const parent = await startEmitter(runId, {
            before: [dagState(runId, ["running"])],
            after: [summary(runId, "T1S1", "after-abort"), runCompleted(runId)],
            gate: true,
        });
        await DBOS.getEvent<boolean>(runId, "gated", 30);

        const seen: ChatPart[] = [];
        const controller = new AbortController();
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        const subscription = stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: controller.signal });

        await waitUntil(() => seen.length > 0, "the first part before aborting");
        controller.abort();
        await settlesWithin(subscription, 5_000, "aborted subscription");
        const atAbort = seen.length;

        // Let the run finish; nothing it writes afterwards may reach the handler.
        await DBOS.send(runId, "go", "release");
        await parent.getResult();
        await sleep(500);

        expect(seen).toHaveLength(atAbort);
        expect(typesOf(seen)).not.toContain("data-run-completed");
    });

    it("ends each read of the streams after 20 callers left a run that writes nothing more", async () => {
        const runId = rig.nextWorkflowId("run-left-");
        const childId = `${runId}-child-quiet`;
        const parent = await startEmitter(runId, { before: [dagState(runId, ["running"])], after: [runCompleted(runId)], gate: true });
        const child = await startEmitter(childId, { before: [summary(runId, "T1S1", "child")], after: [], gate: true });
        await Promise.all([DBOS.getEvent<boolean>(runId, "gated", 30), DBOS.getEvent<boolean>(childId, "gated", 30)]);
        await recordChild(rig.pool, runId, "T1S1", childId);

        let readers = 0;
        const readStream = DBOS.readStream.bind(DBOS);
        const counted = spyOn(DBOS, "readStream").mockImplementation(async function* <T>(...args: Parameters<typeof DBOS.readStream>) {
            readers += 1;
            try {
                yield* readStream<T>(...args);
            } finally {
                readers -= 1;
            }
        });
        try {
            const controller = new AbortController();
            const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
            const callers = Array.from({ length: 20 }, () => {
                const seen: ChatPart[] = [];
                return { seen, subscription: stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: controller.signal }) };
            });
            await waitUntil(() => callers.every(({ seen }) => seen.length === 2), "the parts of the run and its child at each caller");
            expect(readers).toBe(40);

            controller.abort();
            await settlesWithin(Promise.all(callers.map(({ subscription }) => subscription)), 1_000, "the aborted subscriptions");
            await waitUntil(() => readers === 0, "the end of each read of the streams", 5_000);

            const reads = counted.mock.calls.length;
            await sleep(1_500);
            expect(counted.mock.calls).toHaveLength(reads);
        } finally {
            counted.mockRestore();
            await Promise.all([DBOS.send(runId, "go", "release"), DBOS.send(childId, "go", "release")]);
            await Promise.all([parent.getResult(), child.getResult()]);
        }
    }, 40_000);

    it("delivers each part one time to a caller that stays while the run is quiet for longer than one read", async () => {
        const runId = rig.nextWorkflowId("run-quiet-");
        const parent = await startEmitter(runId, {
            before: [summary(runId, "T1S1", "before")],
            after: [summary(runId, "T1S2", "after"), runCompleted(runId)],
            gate: true,
        });
        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        const subscription = stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal });
        await waitUntil(() => seen.length === 1, "the part before the quiet time");

        await sleep(6_000);
        await DBOS.send(runId, "go", "release");
        await parent.getResult();
        await settlesWithin(subscription, 20_000, "subscription over a quiet time");

        expect(typesOf(seen)).toEqual(["data-step-summary", "data-step-summary", "data-run-completed"]);
        expect(seen.flatMap((p) => (p.type === "data-step-summary" ? [p.markdown] : []))).toEqual(["before", "after"]);
    }, 40_000);

    it("replays what a mid-run subscriber missed and converges on current state", async () => {
        const runId = rig.nextWorkflowId("run-midrun-");
        const parent = await startEmitter(runId, {
            before: [
                dagState(runId, ["running"]),
                activity(runId, "T1S1", "sandbox-init", "Starting sandbox"),
                activity(runId, "T1S1", "executing", "Running deseq2.R"),
                summary(runId, "T1S1", "early summary"),
            ],
            after: [activity(runId, "T1S1", "complete", "Step complete"), runCompleted(runId)],
            gate: true,
        });
        await DBOS.getEvent<boolean>(runId, "gated", 30);

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        const subscription = stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal });

        await waitUntil(() => seen.some((p) => p.type === "data-step-summary"), "the history written before subscribing");

        await DBOS.send(runId, "go", "release");
        await parent.getResult();
        await settlesWithin(subscription, 20_000, "mid-run subscription");

        // The history the subscriber missed is replayed...
        expect(typesOf(seen)).toContain("data-dag-state");
        expect(seen.flatMap((p) => (p.type === "data-step-summary" ? [p] : [])).at(0)?.markdown).toBe("early summary");
        // ...and the reconciling activity ends on the run's current value.
        const activities = activitiesOf(seen);
        expect(activities.at(-1)?.phase).toBe("complete");
        expect(typesOf(seen)).toContain("data-run-completed");
    });
});

// ── Runs that end with no terminal part ──────────────────────────────

const row = (status: RunStatus, error: string | null = null): RunEventRunRead => ({ status, error });

/** A row read that answers each value in turn, and then the last one again. */
function rowReads(reads: readonly (RunEventRunRead | null)[]): NonNullable<RunEventStreamDeps["readRun"]> & { readonly count: () => number } {
    let index = 0;
    const read = () => okAsync(reads[Math.min(index++, reads.length - 1)] ?? null);
    return Object.assign(read, { count: () => index });
}

const noWait = async (): Promise<void> => {};

const canceledPart = (runId: string): ChatPart => ({ type: "data-run-failed", runId, error: "Run canceled", reason: "canceled" });

/** Subscribe to a run whose streams carry no terminal part, and return what the subscriber held. */
async function subscribeToEndedRun(
    runId: string,
    deps: Pick<RunEventStreamDeps, "readRun" | "readWorkflowStatus">,
    logger = createCapturingLogger(),
): Promise<ChatPart[]> {
    const seen: ChatPart[] = [];
    const stream = createRunEventStream({ pool: rig.pool, logger, sleep: noWait, ...deps });
    await settlesWithin(
        stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
        20_000,
        "subscription on a run that ended with no terminal part",
    );
    return seen;
}

/** Start an emitter that writes one non-terminal part and ends. */
async function endedRunWithNoTerminalPart(prefix: string): Promise<string> {
    const runId = rig.nextWorkflowId(prefix);
    const handle = await startEmitter(runId, { before: [dagState(runId, ["running"])], after: [], gate: false });
    await handle.getResult();
    return runId;
}

describe("run-event stream — a run with a run row", () => {
    it("ends an externally canceled run with a terminal part from the run row", async () => {
        const runId = rig.nextWorkflowId("run-cancel-");
        (await insertRun(rig.pool, { runId, analysisId: `analysis-${runId}`, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        await startEmitter(runId, { before: [dagState(runId, ["running"])], after: [runCompleted(runId)], gate: true });
        await DBOS.getEvent<boolean>(runId, "gated", 30);
        await DBOS.cancelWorkflow(runId);
        (await updateRunStatus(rig.pool, runId, "canceled", "external_cancel"))._unsafeUnwrap();

        const seen: ChatPart[] = [];
        const stream = createRunEventStream({ pool: rig.pool, logger: createCapturingLogger() });
        await settlesWithin(
            stream.subscribe({ runId, onPart: (p) => void seen.push(p), signal: new AbortController().signal }),
            20_000,
            "subscription on a canceled run",
        );

        expect(typesOf(seen)).toEqual(["data-dag-state", "data-run-failed"]);
        expect(seen.at(-1)).toEqual(canceledPart(runId));
    });

    it("reads no run row and adds no part to a run that wrote its own terminal part", async () => {
        const runId = rig.nextWorkflowId("run-normal-");
        const handle = await startEmitter(runId, { before: [summary(runId, "T1S1", "only"), runCompleted(runId)], after: [], gate: false });
        await handle.getResult();

        const readRun = rowReads([row("canceled")]);
        const seen = await subscribeToEndedRun(runId, { readRun });

        expect(typesOf(seen)).toEqual(["data-step-summary", "data-run-completed"]);
        expect(readRun.count()).toBe(0);
    });

    it("ends the stream when the row becomes canceled only on a later read", async () => {
        const runId = await endedRunWithNoTerminalPart("run-late-cancel-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running"), row("running"), row("canceled")]) });

        expect(seen.at(-1)).toEqual(canceledPart(runId));
    });

    it("reads the row again after a failed read, and logs a warning", async () => {
        const runId = await endedRunWithNoTerminalPart("run-row-read-fails-");
        const logger = createCapturingLogger();
        let reads = 0;
        const failure: DbError = { type: "query_failed", op: "runs.queryRun", cause: new Error("db down") };
        const readRun: NonNullable<RunEventStreamDeps["readRun"]> = () => {
            reads += 1;
            return reads === 1 ? errAsync(failure) : okAsync(row("canceled"));
        };

        const seen = await subscribeToEndedRun(runId, { readRun }, logger);

        expect(reads).toBe(2);
        expect(seen.at(-1)).toEqual(canceledPart(runId));
        expect(logger.records.some((r) => r.level === "warn" && r.msg.includes("run row read failed"))).toBe(true);
    });

    it("gives a failed row with the reason of a host its error and no reason, with no workflow read", async () => {
        const runId = await endedRunWithNoTerminalPart("run-host-reason-");
        const readWorkflowStatus = (): Promise<string | null> => {
            return Promise.reject(new Error("a settled row must not read the workflow"));
        };

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("failed", "budget_exceeded")]), readWorkflowStatus });

        expect(seen.at(-1)).toEqual({ type: "data-run-failed", runId, error: "budget_exceeded" });
    });

    it("gives a failed row its error and no reason", async () => {
        const runId = await endedRunWithNoTerminalPart("run-failed-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("failed", "workflow start failed")]) });

        expect(seen.at(-1)).toEqual({ type: "data-run-failed", runId, error: "workflow start failed" });
    });

    it("gives a failed row with no error a generic error", async () => {
        const runId = await endedRunWithNoTerminalPart("run-failed-bare-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("failed")]) });

        expect(seen.at(-1)).toEqual({ type: "data-run-failed", runId, error: "Run failed" });
    });

    it("adds no part for a completed or partial row", async () => {
        for (const status of ["completed", "partial"] as const) {
            const runId = await endedRunWithNoTerminalPart(`run-${status}-no-part-`);

            const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row(status)]) });

            expect(typesOf(seen)).toEqual(["data-dag-state"]);
        }
    });

    it("adds no part when no run row exists", async () => {
        const runId = await endedRunWithNoTerminalPart("run-no-row-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([null]) });

        expect(typesOf(seen)).toEqual(["data-dag-state"]);
    });

    it("gives a wedged run a failed part when the workflow ended in ERROR", async () => {
        const runId = await endedRunWithNoTerminalPart("run-wedged-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus: () => Promise.resolve("ERROR") });

        expect(seen.at(-1)).toEqual({ type: "data-run-failed", runId, error: "Run ended without a terminal status" });
    });

    it("gives a failed part for a row that stays running under a finished or exhausted workflow", async () => {
        for (const workflowStatus of ["SUCCESS", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]) {
            const runId = await endedRunWithNoTerminalPart("run-wedged-other-");

            const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus: () => Promise.resolve(workflowStatus) });

            expect(seen.at(-1)).toEqual({ type: "data-run-failed", runId, error: "Run ended without a terminal status" });
        }
    });

    it("gives a canceled part when the row never leaves running and the workflow is CANCELLED", async () => {
        const runId = await endedRunWithNoTerminalPart("run-late-canceler-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus: () => Promise.resolve("CANCELLED") });

        expect(seen.at(-1)).toEqual(canceledPart(runId));
    });

    it("reads the row at most four times, then asks for the workflow status", async () => {
        const runId = await endedRunWithNoTerminalPart("run-read-count-");
        const readRun = rowReads([row("running"), row("running"), row("running"), row("running"), row("canceled")]);

        const seen = await subscribeToEndedRun(runId, { readRun, readWorkflowStatus: () => Promise.resolve(null) });

        expect(readRun.count()).toBe(4);
        expect(typesOf(seen)).toEqual(["data-dag-state"]);
    });

    it("adds no part and logs a warning when the workflow is still active", async () => {
        const runId = await endedRunWithNoTerminalPart("run-active-");
        const logger = createCapturingLogger();

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus: () => Promise.resolve("PENDING") }, logger);

        expect(typesOf(seen)).toEqual(["data-dag-state"]);
        expect(logger.records.some((r) => r.level === "warn" && r.fields.workflowStatus === "PENDING")).toBe(true);
    });

    it("adds no part when the row stays running and no workflow exists", async () => {
        const runId = await endedRunWithNoTerminalPart("run-no-workflow-");

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus: () => Promise.resolve(null) });

        expect(typesOf(seen)).toEqual(["data-dag-state"]);
    });

    it("adds no part and logs when the workflow status read fails", async () => {
        const runId = await endedRunWithNoTerminalPart("run-status-read-fails-");
        const logger = createCapturingLogger();
        const readWorkflowStatus = (): Promise<string | null> => {
            return Promise.reject(new Error("engine unreachable"));
        };

        const seen = await subscribeToEndedRun(runId, { readRun: rowReads([row("running")]), readWorkflowStatus }, logger);

        expect(typesOf(seen)).toEqual(["data-dag-state"]);
        expect(logger.records.some((r) => r.level === "warn" && r.msg.includes("workflow status read failed"))).toBe(true);
    });
});
