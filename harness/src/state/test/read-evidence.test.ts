/** The evidence of a read: the output that names a file, and whether its step ended before the reader started. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, setDefaultTimeout, setSystemTime } from "bun:test";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { planRecording, rowsRead, workOf } from "../../__tests__/setup/plan-work.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { presentFirst } from "../../lib/present.js";
import { SYNTHESIS_STEP_ID } from "../../workspace/paths.js";
import { seedDataset, seedSessionItem, seedStepItem } from "../__fixtures__/items.js";
import { ITEM_PAGE_ROWS } from "../file-rows.js";
import { recordStoredFiles, upsertSynthesisOutput } from "../outputs.js";
import { type EvidenceReader, queryReadEvidence, queryReadStart, type ReadEvidence } from "../read-evidence.js";
import { insertRun, queryRun } from "../runs.js";
import { clearIdleMachine, releaseLease, requestLease, tryGrant } from "../sandbox-leases.js";
import { insertStepExecution, seedStepExecutions, updateStepExecution, type UpdateStepExecutionInput } from "../step-executions.js";

// The first schema runs all migrations, which is slow on a machine with other work.
setDefaultTimeout(60_000);

const READER = { runId: "r-now", stepId: "reader" };
const START = "2026-12-20T10:00:00.000Z";
const BEFORE = "2026-12-20T09:59:59.999Z";
const AFTER = "2026-12-20T10:00:00.001Z";
const FILE = "runs/r1/s1/work/de.csv";

let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("read_evidence"));
});

afterEach(async () => {
    await pool.query("TRUNCATE cortex_outputs, cortex_runs, cortex_step_executions, cortex_sandbox_leases CASCADE");
});

afterAll(async () => {
    await drop();
});

async function startRun(runId: string, analysisId = "a1"): Promise<void> {
    if ((await queryRun(pool, runId))._unsafeUnwrap() !== null) return;
    (await insertRun(pool, { runId, analysisId, workflowName: "executeAnalysis" }))._unsafeUnwrap();
}

function setTime(runId: string, stepId: string, column: "started_at" | "completed_at", time: string): Promise<unknown> {
    return pool.query(`UPDATE cortex_step_executions SET ${column} = $3 WHERE run_id = $1 AND step_id = $2`, [runId, stepId, time]);
}

const workflowOf = (runId: string, stepId: string): string => `${runId}-${stepId}`;

async function startStep(runId: string, stepId: string, at = "2026-12-20T09:00:00.000Z"): Promise<void> {
    await startRun(runId);
    const childWorkflowId = stepId === SYNTHESIS_STEP_ID ? null : workflowOf(runId, stepId);
    (await insertStepExecution(pool, { runId, stepId, analysisId: "a1", wave: 0, agentId: "x", childWorkflowId }))._unsafeUnwrap();
    await setTime(runId, stepId, "started_at", at);
}

async function endStep(runId: string, stepId: string, at: string, status: UpdateStepExecutionInput["status"] = "completed"): Promise<void> {
    await startStep(runId, stepId);
    (await updateStepExecution(pool, runId, stepId, { status }))._unsafeUnwrap();
    await setTime(runId, stepId, "completed_at", at);
}

async function openLease(leaseId: string, leaseKey: string): Promise<void> {
    const requested = { cpu: 1, memoryGb: 1 };
    (await requestLease(pool, { leaseId, leaseKey, analysisId: "a1", ownerWorkflowId: leaseKey, workKind: "run", workId: "r1", requested }))._unsafeUnwrap();
}

/** Each write of a lease has the time of the database, and the steps of these tests have fixed times. */
function setLeaseTime(leaseId: string, time: string): Promise<unknown> {
    return pool.query("UPDATE cortex_sandbox_leases SET last_used_at = $2 WHERE lease_id = $1", [leaseId, time]);
}

async function endLease(leaseId: string, at: string): Promise<void> {
    (await releaseLease(pool, leaseId))._unsafeUnwrap();
    await setLeaseTime(leaseId, at);
}

async function seedSynthesis(runId: string): Promise<void> {
    const output = {
        path: `runs/${runId}/synthesis.json`,
        sizeBytes: 64,
        format: null,
        columns: null,
        origin: { by: "run", runId, role: "synthesis" },
    } as const;
    (await upsertSynthesisOutput(pool, { kind: "analysis", analysisId: "a1", projectId: "p1" }, output))._unsafeUnwrap();
}

async function read(places: readonly (readonly [analysisId: string, path: string])[], reader: EvidenceReader = READER): Promise<ReadEvidence[]> {
    return (
        await queryReadEvidence(
            pool,
            reader,
            places.map(([analysisId, path]) => ({ analysisId, path })),
        )
    )._unsafeUnwrap();
}

/** A reader with no row, from a database whose clock stands at {@link START}. */
async function readerAtStart(): Promise<EvidenceReader> {
    const stopped = { query: () => pool.query("SELECT $1::text AS start", [START]) };
    return { startedAt: (await queryReadStart(stopped))._unsafeUnwrap() };
}

async function outputOf(path: string, analysisId = "a1"): Promise<ReadEvidence["output"]> {
    return presentFirst(await read([[analysisId, path]])).output;
}

/** `undefined` when no output names the file. */
async function isLastFor(reader: EvidenceReader, path = FILE, analysisId = "a1"): Promise<boolean | undefined> {
    return presentFirst(await read([[analysisId, path]], reader)).output?.isLast;
}

describe.each<readonly [name: string, readerOf: () => EvidenceReader | Promise<EvidenceReader>]>([
    ["a step", () => READER],
    ["a time", readerAtStart],
])("the end of the step that wrote an output, for a reader that is %s,", (_name, readerOf) => {
    let reader: EvidenceReader;
    const isLast = (path?: string, analysisId?: string): Promise<boolean | undefined> => isLastFor(reader, path, analysisId);

    beforeEach(async () => {
        reader = await readerOf();
        if ("stepId" in reader) await startStep(reader.runId, reader.stepId, START);
        await seedStepItem(pool, "a1", FILE);
    });

    it("comes before the start of the reader only when its time is earlier", async () => {
        for (const [at, isEarlier] of [
            [BEFORE, true],
            [START, false],
            [AFTER, false],
        ] as const) {
            await endStep("r1", "s1", at);
            expect([at, await isLast()]).toEqual([at, isEarlier]);
        }
    });

    it.each(["completed", "failed", "blocked", "canceled", "skipped"] as const)(
        "counts when the step is %s, and a file next to the output has no output",
        async (status) => {
            await endStep("r1", "s1", BEFORE, status);

            expect(await isLast()).toBe(true);
            expect(await outputOf("runs/r1/s1/node_modules/a.js")).toBeNull();
        },
    );

    it("does not count for a step that runs", async () => {
        await startStep("r1", "s1");
        expect(await isLast()).toBe(false);
        // No check of the table refuses a time on a step that runs.
        await setTime("r1", "s1", "completed_at", BEFORE);
        expect(await isLast()).toBe(false);
    });

    it("does not count while a lease of the step is open, in each state of the lease", async () => {
        await endStep("r1", "s1", BEFORE);
        await openLease("l-1", workflowOf("r1", "s1"));
        await setLeaseTime("l-1", BEFORE);
        expect(await isLast()).toBe(false);

        (await tryGrant(pool, "l-1", undefined))._unsafeUnwrap();
        await setLeaseTime("l-1", BEFORE);
        expect(await isLast()).toBe(false);

        expect((await clearIdleMachine(pool, "l-1", 0))._unsafeUnwrap()).toBe(true);
        expect(await isLast()).toBe(false);

        await endLease("l-1", BEFORE);
        expect(await isLast()).toBe(true);
    });

    it("counts only when each lease of the step ended before the start of the reader", async () => {
        await endStep("r1", "s1", BEFORE, "canceled");
        await openLease("l-1", workflowOf("r1", "s1"));
        await endLease("l-1", BEFORE);
        await openLease("l-2", workflowOf("r1", "s1"));

        for (const [at, isEarlier] of [
            [BEFORE, true],
            [START, false],
            [AFTER, false],
        ] as const) {
            await endLease("l-2", at);
            expect([at, await isLast()]).toEqual([at, isEarlier]);
        }
    });

    it("counts while a lease of another step of the run is open, also for the synthesis, which has no lease", async () => {
        await endStep("r1", "s1", BEFORE);
        await endStep("r1", SYNTHESIS_STEP_ID, BEFORE);
        await seedSynthesis("r1");
        await openLease("l-1", workflowOf("r1", "s2"));

        expect(await isLast()).toBe(true);
        expect(await isLast("runs/r1/synthesis.json")).toBe(true);
    });

    it("needs the row of the step", async () => {
        expect(await isLast()).toBe(false);

        await endStep("r1", "s1", BEFORE);
        expect(await isLast()).toBe(true);
    });

    it("is the end of the synthesis for a file of the run folder itself", async () => {
        await seedSynthesis("r1");
        await endStep("r1", "s1", BEFORE);
        await startStep("r1", SYNTHESIS_STEP_ID);
        expect(await isLast("runs/r1/synthesis.json")).toBe(false);

        await endStep("r1", SYNTHESIS_STEP_ID, BEFORE);
        await endStep("r1", "s1", AFTER);
        expect(await isLast("runs/r1/synthesis.json")).toBe(true);
        expect(await isLast()).toBe(false);
    });

    it("is of the analysis that ran the step, not of another one with the run in its path", async () => {
        await endStep("r1", "s1", BEFORE);
        await seedStepItem(pool, "a2", FILE);

        expect(await isLast(FILE, "a2")).toBe(false);
    });

    it("is of the run that ran a reused step, whose folder holds the files", async () => {
        await endStep("r1", "s1", BEFORE);
        await startRun("r2");
        const reused = { runId: "r2", stepId: "s1", analysisId: "a1", wave: 0, agentId: "x", reusedFromRunId: "r1" };
        (await seedStepExecutions(pool, [reused]))._unsafeUnwrap();
        await seedStepItem(pool, "a1", "runs/r2/s1/work/de.csv");

        expect(await isLast()).toBe(true);
        expect(await isLast("runs/r2/s1/work/de.csv")).toBe(false);
    });

    it("does not count for a file of a chat, whose folder no step writes", async () => {
        await endStep("r1", "s1", BEFORE);
        await endStep("r1", SYNTHESIS_STEP_ID, BEFORE);

        for (const path of ["conversation-sessions/r1/s1/de.csv", "conversation-sessions/r1/de.csv"]) {
            await seedSessionItem(pool, "a1", path, "r1");
            expect([path, await isLast(path)]).toEqual([path, false]);
        }
    });
});

describe("the start of a reader", () => {
    const start = async (): Promise<EvidenceReader> => ({ startedAt: (await queryReadStart(pool))._unsafeUnwrap() });
    /** The times of the tables have milliseconds, thus two facts of one millisecond have no order. */
    const nextMillisecond = (): Promise<unknown> => pool.query("SELECT pg_sleep(0.002)");

    async function runStep(status: UpdateStepExecutionInput["status"]): Promise<void> {
        await startRun("r1");
        const childWorkflowId = workflowOf("r1", "s1");
        (await insertStepExecution(pool, { runId: "r1", stepId: "s1", analysisId: "a1", wave: 0, agentId: "x", childWorkflowId }))._unsafeUnwrap();
        if (status !== "running") (await updateStepExecution(pool, "r1", "s1", { status }))._unsafeUnwrap();
        await nextMillisecond();
    }

    beforeEach(async () => {
        await seedStepItem(pool, "a1", FILE);
    });

    afterEach(() => {
        setSystemTime();
    });

    it("is of the row of a step that started, else no end comes before it", async () => {
        await endStep("r1", "s1", BEFORE);
        expect(await isLastFor({ runId: READER.runId, stepId: "s1" })).toBe(false);

        await startRun("r-seeded");
        (await seedStepExecutions(pool, [{ runId: "r-seeded", stepId: "reader", analysisId: "a1", wave: 0, agentId: "x" }]))._unsafeUnwrap();
        expect(await isLastFor({ runId: "r-seeded", stepId: "reader" })).toBe(false);
    });

    it.each([
        ["with the time of the database", 0],
        ["ahead of the database", 3_600_000],
        ["behind the database", -3_600_000],
    ])("is before the end of a step that ended after the question, with a clock of the host %s", async (_name, skewMs) => {
        if (skewMs !== 0) setSystemTime(new Date(Date.now() + skewMs));
        await runStep("running");
        const during = await start();
        await nextMillisecond();
        expect(await isLastFor(during)).toBe(false);

        (await updateStepExecution(pool, "r1", "s1", { status: "completed" }))._unsafeUnwrap();
        await nextMillisecond();
        expect(await isLastFor(during)).toBe(false);
        expect(await isLastFor(await start())).toBe(true);
    });

    it("is before the release of the lease of a canceled step, also when the release comes before the question for the evidence", async () => {
        await runStep("canceled");
        await openLease("l-1", workflowOf("r1", "s1"));
        (await tryGrant(pool, "l-1", undefined))._unsafeUnwrap();
        const during = await start();
        expect(await isLastFor(during)).toBe(false);

        await nextMillisecond();
        (await releaseLease(pool, "l-1"))._unsafeUnwrap();
        expect(await isLastFor(during)).toBe(false);
        await nextMillisecond();
        expect(await isLastFor(await start())).toBe(true);
    });

    it("is after the end of a failed step with no lease", async () => {
        await runStep("failed");

        expect(await isLastFor(await start())).toBe(true);
    });

    it("has no part of a millisecond, because the end of a step has none", async () => {
        const { rows } = await pool.query("SELECT $1::timestamptz = date_trunc('milliseconds', $1::timestamptz) AS is_whole", [
            (await queryReadStart(pool))._unsafeUnwrap(),
        ]);

        expect(rows).toEqual([{ is_whole: true }]);
    });

    it("has one form, whatever the settings of the session say", async () => {
        const client = await pool.connect();
        try {
            await client.query("SET DateStyle = 'SQL, DMY'; SET TimeZone = 'Asia/Tokyo'");
            const startedAt = (await queryReadStart(client))._unsafeUnwrap();
            const { rows } = await client.query("SELECT clock_timestamp() - $1::timestamptz BETWEEN interval '0' AND interval '1 minute' AS is_now", [
                startedAt,
            ]);

            expect(new Date(startedAt).toISOString()).toBe(startedAt);
            expect(rows).toEqual([{ is_now: true }]);
        } finally {
            client.release(true);
        }
    });

    it("is no text of the clock of the host", () => {
        // @ts-expect-error -- a start that did not come from the database does not compile.
        const reader: EvidenceReader = { startedAt: START };
        expect(reader).toHaveProperty("startedAt", START);
    });

    it("is an err after a failure of the driver", async () => {
        const broken = { query: () => Promise.reject(new Error("down")) };

        expect((await queryReadStart(broken))._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "readEvidence.start" });
    });
});

describe("the output that names a file", () => {
    beforeEach(async () => {
        await startStep(READER.runId, READER.stepId, START);
        await endStep("r1", "s1", BEFORE);
    });

    it("is its own row, with the version of the stored copy", async () => {
        await seedStepItem(pool, "a1", FILE);
        const written = { path: FILE, isFile: true, hash: "sha256:aaa", sizeBytes: 128, storedVersion: null, isLast: true };
        expect(await outputOf(FILE)).toEqual(written);
        expect(await outputOf(FILE, "a2")).toBeNull();

        const place = { analysisId: "a1", indexRootId: "d1", folder: "" };
        (await recordStoredFiles(pool, place, [{ path: FILE, version: "v7", sizeBytes: 128, fileKey: null }]))._unsafeUnwrap();
        expect(await outputOf(FILE)).toEqual({ ...written, storedVersion: "v7" });
    });

    it("has no hash and no size where the row has none", async () => {
        await seedSessionItem(pool, "a1", "conversation-sessions/t1/a.csv", "t1", "");
        await seedSynthesis("r1");
        await pool.query("UPDATE cortex_outputs SET size_bytes = NULL WHERE role = 'synthesis'");

        expect(await outputOf("conversation-sessions/t1/a.csv")).toMatchObject({ hash: null, sizeBytes: 1 });
        expect(await outputOf("runs/r1/synthesis.json")).toMatchObject({ hash: null, sizeBytes: null });
    });

    it("is the folder dataset for the folder and for a member, and not for a file next to them", async () => {
        const zarr = "runs/r1/s1/work/cells.zarr";
        const tenx = "runs/r1/s1/work/sc";
        await seedDataset(pool, "a1", zarr, { dataset: "zarr" });
        await seedDataset(pool, "a1", tenx, { dataset: "10x" });
        const store = { path: zarr, isFile: false, hash: "sha256:d", sizeBytes: 30, storedVersion: null, isLast: true };

        expect(await outputOf(zarr)).toEqual(store);
        expect(await outputOf(`${zarr}/X/c/0/0`)).toEqual(store);
        expect(await outputOf(`${zarr}-old/a`)).toBeNull();
        expect(await outputOf(`${tenx}/matrix.mtx.gz`)).toEqual({ ...store, path: tenx });
        expect(await outputOf(`${tenx}/README.md`)).toBeNull();

        // A row stays when its path is a folder now, and it hides no dataset above it.
        await seedStepItem(pool, "a1", `${zarr}/X`);
        expect(await outputOf(`${zarr}/X/c/0/0`)).toEqual(store);

        await seedStepItem(pool, "a1", `${tenx}/README.md`);
        expect(await outputOf(`${tenx}/README.md`)).toMatchObject({ path: `${tenx}/README.md`, isFile: true });
    });
});

describe("the statements of the evidence", () => {
    it("are one for each page, and each place of each page gets its answer", async () => {
        const places = Array.from({ length: 2 * ITEM_PAGE_ROWS + 1 }, (_, n) => ({ analysisId: "a1", path: `runs/r1/s1/work/f${String(n)}.csv` }));
        const last = `runs/r1/s1/work/f${String(2 * ITEM_PAGE_ROWS)}.csv`;
        await seedStepItem(pool, "a1", last);
        const { querier, calls } = countingQuerier(pool);

        const answers = (await queryReadEvidence(querier, READER, places))._unsafeUnwrap();

        expect(calls()).toBe(3);
        expect(answers.map(({ path }) => path).sort()).toEqual(places.map(({ path }) => path).sort());
        expect(answers.filter(({ output }) => output !== null).map(({ path }) => path)).toEqual([last]);
    });

    it("are none for an empty list, and a path that no text of the database holds costs only its own answer", async () => {
        const { querier, calls } = countingQuerier(pool);
        const bad = ["a\u0000b", "a\ud800b"].map((path) => ({ analysisId: "a1", path }));
        expect((await queryReadEvidence(querier, READER, []))._unsafeUnwrap()).toEqual([]);
        expect((await queryReadEvidence(querier, READER, bad))._unsafeUnwrap()).toEqual([]);
        expect(calls()).toBe(0);

        const answers = (await queryReadEvidence(querier, READER, [...bad, { analysisId: "a1", path: FILE }]))._unsafeUnwrap();
        expect(answers).toEqual([{ analysisId: "a1", path: FILE, output: null }]);
    });

    it("read the rows of the places and no other ones, with statistics and without", async () => {
        const outputs = 5 * ITEM_PAGE_ROWS;
        await pool.query({
            text: `INSERT INTO cortex_step_executions (run_id, step_id, analysis_id, wave, agent_id, status, started_at, completed_at, child_workflow_id, models)
                   SELECT 'r' || n, 's1', 'a1', 0, 'x', 'completed', $2, $2, 'r' || n || '-s1', '[]' FROM generate_series(0, $1::int / 10 - 1) n`,
            values: [outputs, BEFORE],
        });
        await pool.query({
            text: `INSERT INTO cortex_sandbox_leases (lease_id, lease_key, analysis_id, owner_workflow_id, work_kind, work_id, requested, state, last_used_at)
                   SELECT 'l' || n, 'r' || n || '-s1', 'a1', 'r' || n || '-s1', 'run', 'r' || n, '{}', 'released', $2::timestamptz FROM generate_series(1, $1::int) n`,
            values: [ITEM_PAGE_ROWS, BEFORE],
        });
        await pool.query({
            text: `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title, role, artifact_type)
                   SELECT 'a1', 'runs/r' || n / 10 || '/s1/work/' || n || '.csv', 'step', 'file', 1, 'h', 'r' || n / 10, 's1', 't', 'output', 'output'
                   FROM generate_series(0, $1::int - 1) n`,
            values: [outputs],
        });
        await startStep(READER.runId, READER.stepId, START);
        const places = Array.from({ length: ITEM_PAGE_ROWS }, (_, n) => ({
            analysisId: "a1",
            path: `runs/r${String(Math.floor(n / 10))}/s1/work/${String(n)}.csv`,
        }));

        for (const statistics of ["none", "all"]) {
            if (statistics === "all") await pool.query("ANALYZE cortex_step_executions, cortex_outputs, cortex_sandbox_leases");
            for (const [name, reader, rowsOfReader] of [
                ["a step", READER, 1],
                ["a time", await readerAtStart(), 0],
            ] as const) {
                const { querier, statements } = planRecording(pool);
                const answers = (await queryReadEvidence(querier, reader, places))._unsafeUnwrap();
                const { plan } = presentFirst(statements);

                expect(answers.filter(({ output }) => output?.isLast === true)).toHaveLength(ITEM_PAGE_ROWS);
                expect([statistics, name, rowsRead(plan, "cortex_step_executions")]).toEqual([statistics, name, ITEM_PAGE_ROWS + rowsOfReader]);
                expect([statistics, name, rowsRead(plan, "cortex_outputs")]).toEqual([statistics, name, ITEM_PAGE_ROWS]);
                expect([statistics, name, rowsRead(plan, "cortex_sandbox_leases")]).toEqual([statistics, name, ITEM_PAGE_ROWS]);
                // A read of the key takes at most 4 buffers, and a file with an output of its own needs no read of its folders.
                expect(workOf(statements).buffers).toBeLessThan(12 * ITEM_PAGE_ROWS);
            }
        }
    });

    it("give a failure of the driver as an err", async () => {
        const broken = { query: () => Promise.reject(new Error("down")) };

        expect((await queryReadEvidence(broken, READER, [{ analysisId: "a1", path: FILE }]))._unsafeUnwrapErr()).toMatchObject({
            type: "query_failed",
            op: "readEvidence.query",
        });
    });
});
