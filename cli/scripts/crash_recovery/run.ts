import "../../src/extensions/json.ext.ts";
import { existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import { describeCause } from "../../src/lib/cause.ts";
import { stackChildEnv } from "../../src/test_support/stack_child.ts";
import { MOCK_LLM_API_KEY, startMockLlmServer, type MockLlmServer, type MockTrialStats } from "./mock_llm.ts";
import {
    createCleanupRegistry,
    EPHEMERAL_PG_IMAGE,
    killChild,
    openSuitePostgres,
    queryBounded,
    startChildWatchdog,
    type ChildWatchdog,
    type CleanupRegistry,
    type PgConnectionConfig,
    type SuitePostgres,
} from "./pg_lifecycle.ts";
import { compareProvDocuments, validateBaselineProv } from "./prov_compare.ts";
import {
    buildSuiteReport,
    renderMarkdownReport,
    type ApprovalArmResult,
    type BaselineResult,
    type TrialResult,
} from "./report.ts";

const CLI_ROOT = realpathSync(join(import.meta.dir, "..", ".."));
const REPO_ROOT = realpathSync(join(CLI_ROOT, ".."));
const SKILLS_DIR = join(REPO_ROOT, "skills");
const RUN_WORKER_PATH = join(import.meta.dir, "run_worker.ts");
const APPROVAL_WORKER_PATH = join(import.meta.dir, "approval_worker.ts");

const ANALYSIS_ID = "analysis-crash-recovery-fixed";
const RUN_ID = "01950000-0000-7000-8000-000000000001";
const APPROVAL_ANALYSIS_ID = "analysis-approval-recovery-fixed";

const CHILD_WATCHDOG_MS = 120_000;
const WORKER_WAIT_MS = 90_000;
const KILL_POLL_INTERVAL_MS = 5;

const RunDoneEventSchema = z.object({
    event: z.literal("done"),
    mode: z.enum(["launch", "recover"]),
    runId: z.string(),
    finalStatus: z.string(),
    dbosError: z.string().nullable(),
    integrityStatus: z.string(),
    integrityDetail: z.string().nullable(),
    integrityValid: z.boolean(),
    provenance: z.string().nullable(),
});

const ApprovalDoneEventSchema = z.object({
    event: z.literal("approval_done"),
    pendingAskStatus: z.string(),
    remainingPendingAsks: z.number().int().nonnegative(),
    standingGrantCount: z.number().int().nonnegative(),
    standingAskStatus: z.string().nullable(),
    standingAskReply: z.string().nullable(),
    guardedCallsInRecovery: z.number().int().nonnegative(),
    turn2FinalStatus: z.string().nullable(),
});

/** Parsed CLI options for the crash-recovery suite entry point. */
export type CliOpts = {
    readonly pgUrl: string | undefined;
    readonly jsonOut: string | undefined;
    readonly mdOut: string | undefined;
    readonly help: boolean;
};

/** Parse CLI arguments for `bun run test:crash-recovery` without side effects. */
export function parseCliArgs(argv: readonly string[], envPgUrl: string | undefined = process.env["CORTEX_TEST_PG_URL"]): Result<CliOpts, string> {
    const parsed = Result.fromThrowable(
        () =>
            parseArgs({
                args: [...argv],
                strict: true,
                allowPositionals: false,
                options: {
                    "pg-url": { type: "string" },
                    json: { type: "string" },
                    md: { type: "string" },
                    help: { type: "boolean", short: "h" },
                },
            }),
        (cause) => describeCause(cause),
    )();
    if (parsed.isErr()) return err(parsed.error);

    const { values } = parsed.value;
    for (const [flag, val] of [
        ["--pg-url", values["pg-url"]],
        ["--json", values.json],
        ["--md", values.md],
    ] as const) {
        if (val !== undefined && (val.trim().length === 0 || val.startsWith("-"))) {
            return err(`missing value for ${flag}`);
        }
    }

    return ok({
        pgUrl: values["pg-url"] ?? envPgUrl,
        jsonOut: values.json,
        mdOut: values.md,
        help: values.help === true,
    });
}

function printUsage(): void {
    console.log(
        [
            "Usage: bun run test:crash-recovery [--pg-url <url>] [--json <file>] [--md <file>]",
            "",
            "Options:",
            "  --pg-url <url>   External Postgres connection URL (or set CORTEX_TEST_PG_URL).",
            "                   Must use sslmode=disable because bootHarnessRuntime connects without TLS.",
            `                   If omitted, starts and removes an ephemeral ${EPHEMERAL_PG_IMAGE} Docker container.`,
            "  --json <file>    Write machine-readable JSON report to <file>.",
            "  --md <file>      Write Markdown summary table to <file>.",
            "  -h, --help       Show this help text.",
        ].join("\n"),
    );
}

type TrialPool = Awaited<ReturnType<SuitePostgres["createTrialDatabase"]>>["pool"];

type KillTrigger =
    | { readonly kind: "launch-window" }
    | { readonly kind: "mid-llm"; readonly role: string; readonly callNumber: number }
    | { readonly kind: "op"; readonly wfSuffix: string; readonly fnName: string }
    | { readonly kind: "wf-success" };

type BoundarySpec = {
    readonly id: string;
    readonly boundary: string;
    readonly trigger: KillTrigger;
    readonly verifyWindow: (pool: TrialPool, statsAfterKill: MockTrialStats) => Promise<{ ok: boolean; detail: string }>;
};

const PgCodeSchema = z.object({ code: z.string() });
const FnNameRowSchema = z.object({ function_name: z.string() });
const StatusRowSchema = z.object({ status: z.string() });
const RunIdRowSchema = z.object({ run_id: z.string() });
const CountRowSchema = z.object({ count: z.number().int() });
const AskIdWfRowSchema = z.object({ id: z.string(), workflow_id: z.string().nullable() });
const AskStatusWfRowSchema = z.object({ status: z.string(), workflow_id: z.string().nullable() });

function isUndefinedTableError(cause: unknown): boolean {
    const parsed = PgCodeSchema.safeParse(cause);
    return parsed.success && parsed.data.code === "42P01";
}

async function hasOpStrict(pool: TrialPool, wfUuid: string, fnName: string): Promise<boolean> {
    const res = await queryBounded(
        pool,
        "SELECT function_name FROM dbos.operation_outputs WHERE workflow_uuid = $1 AND function_name = $2 LIMIT 1",
        FnNameRowSchema,
        [wfUuid, fnName],
    );
    return res.rows.length > 0;
}

async function hasOpPoll(pool: TrialPool, wfUuid: string, fnName: string): Promise<boolean> {
    try {
        return await hasOpStrict(pool, wfUuid, fnName);
    } catch (cause) {
        if (isUndefinedTableError(cause)) return false;
        throw cause;
    }
}

async function workflowStatusStrict(pool: TrialPool, wfUuid: string): Promise<string | null> {
    const res = await queryBounded(pool, "SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1", StatusRowSchema, [wfUuid]);
    return res.rows[0]?.status ?? null;
}

async function workflowStatusPoll(pool: TrialPool, wfUuid: string): Promise<string | null> {
    try {
        return await workflowStatusStrict(pool, wfUuid);
    } catch (cause) {
        if (isUndefinedTableError(cause)) return null;
        throw cause;
    }
}

async function hasRunRowStrict(pool: TrialPool, runId: string): Promise<boolean> {
    const res = await queryBounded(pool, "SELECT run_id FROM cortex_runs WHERE run_id = $1 LIMIT 1", RunIdRowSchema, [runId]);
    return res.rows.length > 0;
}

async function hasRunRowPoll(pool: TrialPool, runId: string): Promise<boolean> {
    try {
        return await hasRunRowStrict(pool, runId);
    } catch (cause) {
        if (isUndefinedTableError(cause)) return false;
        throw cause;
    }
}

async function hasLaunchIntentStrict(pool: TrialPool, runId: string): Promise<boolean> {
    const res = await queryBounded(pool, "SELECT run_id FROM cortex_launch_intents WHERE run_id = $1", RunIdRowSchema, [runId]);
    return res.rows.length > 0;
}

/** A `SHARE` lock on the workflow table: the engine can read it and cannot insert, thus no workflow starts while the lock is held. */
type StartBlock = {
    /** End each backend that waits on the lock, then release it. A backend of a killed child would else run its insert after the release. */
    release(): Promise<void>;
};

async function blockWorkflowStarts(pool: TrialPool): Promise<StartBlock> {
    const client = await pool.connect();
    await client.query("BEGIN");
    await client.query("LOCK TABLE dbos.workflow_status IN SHARE MODE");
    return {
        async release() {
            try {
                await client.query("SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))");
                await client.query("ROLLBACK");
            } finally {
                client.release();
            }
        },
    };
}

async function countRunRowsStrict(pool: TrialPool): Promise<number> {
    const res = await queryBounded(pool, "SELECT COUNT(*)::int AS count FROM cortex_runs", CountRowSchema);
    return res.rows[0]?.count ?? 0;
}

const STEP_A_WF = `${RUN_ID}-0`;
const STEP_B_WF = `${RUN_ID}-1`;

const BOUNDARY_SPECS: readonly BoundarySpec[] = [
    {
        id: "launch-window",
        boundary: "after the launch intent, before the DBOS workflow row",
        trigger: { kind: "launch-window" },
        async verifyWindow(pool) {
            const intentExists = await hasLaunchIntentStrict(pool, RUN_ID);
            const wfStatus = await workflowStatusStrict(pool, RUN_ID);
            const ok = intentExists && wfStatus === null;
            return { ok, detail: `intent=${String(intentExists)} wf=${String(wfStatus)}` };
        },
    },
    {
        id: "step-a:write_file",
        boundary: "after step-a write_file checkpoints",
        trigger: { kind: "op", wfSuffix: "-0", fnName: "write_file.call_a_write" },
        async verifyWindow(pool) {
            const wrote = await hasOpStrict(pool, STEP_A_WF, "write_file.call_a_write");
            const execed = await hasOpStrict(pool, STEP_A_WF, "execute_command.call_a_exec");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = wrote && !execed && parent === "PENDING";
            return { ok, detail: `wrote=${String(wrote)} execed=${String(execed)} parent=${String(parent)}` };
        },
    },
    {
        id: "step-a:mid-llm",
        boundary: "in-flight HTTP request for step-a LLM turn #3",
        trigger: { kind: "mid-llm", role: "step-a", callNumber: 3 },
        async verifyWindow(pool, statsAfterKill) {
            const acquired = await hasOpStrict(pool, STEP_A_WF, "acquire_sandbox.call_a_acq");
            const execed = await hasOpStrict(pool, STEP_A_WF, "execute_command.call_a_exec");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const killedCall = statsAfterKill.killedCall;
            const roleMatched = statsAfterKill.killHookFired && killedCall?.role === "step-a" && killedCall.roleSeq === 3;
            const ok = roleMatched && acquired && !execed && parent === "PENDING";
            return {
                ok,
                detail: `role=${String(killedCall?.role)}#${String(killedCall?.roleSeq)} acq=${String(acquired)} execed=${String(execed)} parent=${String(parent)}`,
            };
        },
    },
    {
        id: "step-a:execute_command",
        boundary: "after step-a execute_command checkpoints",
        trigger: { kind: "op", wfSuffix: "-0", fnName: "execute_command.call_a_exec" },
        async verifyWindow(pool) {
            const execed = await hasOpStrict(pool, STEP_A_WF, "execute_command.call_a_exec");
            const summarized = await hasOpStrict(pool, STEP_A_WF, "post-step.generate-step-summary");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = execed && !summarized && parent === "PENDING";
            return { ok, detail: `execed=${String(execed)} summarized=${String(summarized)} parent=${String(parent)}` };
        },
    },
    {
        id: "step-a:post-step-summary",
        boundary: "after step-a summary, before mark-complete",
        trigger: { kind: "op", wfSuffix: "-0", fnName: "post-step.generate-step-summary" },
        async verifyWindow(pool) {
            const summarized = await hasOpStrict(pool, STEP_A_WF, "post-step.generate-step-summary");
            const marked = await hasOpStrict(pool, STEP_A_WF, "mark-complete");
            const child = await workflowStatusStrict(pool, STEP_A_WF);
            const ok = summarized && !marked && child === "PENDING";
            return { ok, detail: `summarized=${String(summarized)} marked=${String(marked)} stepA=${String(child)}` };
        },
    },
    {
        id: "step-a:mark-complete",
        boundary: "after step-a mark-complete checkpoints",
        trigger: { kind: "op", wfSuffix: "-0", fnName: "mark-complete" },
        async verifyWindow(pool) {
            const marked = await hasOpStrict(pool, STEP_A_WF, "mark-complete");
            const stepBExec = await hasOpStrict(pool, STEP_B_WF, "execute_command.call_b_exec");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = marked && !stepBExec && parent === "PENDING";
            return { ok, detail: `marked=${String(marked)} stepBExec=${String(stepBExec)} parent=${String(parent)}` };
        },
    },
    {
        id: "parent:getResult",
        boundary: "after parent executeAnalysis DBOS.getResult",
        trigger: { kind: "op", wfSuffix: "", fnName: "DBOS.getResult" },
        async verifyWindow(pool) {
            const got = await hasOpStrict(pool, RUN_ID, "DBOS.getResult");
            const finalized = await hasOpStrict(pool, RUN_ID, "persist-final-status");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = got && !finalized && parent === "PENDING";
            return { ok, detail: `got=${String(got)} finalized=${String(finalized)} parent=${String(parent)}` };
        },
    },
    {
        id: "step-b:execute_command",
        boundary: "after downstream step-b execute_command checkpoints",
        trigger: { kind: "op", wfSuffix: "-1", fnName: "execute_command.call_b_exec" },
        async verifyWindow(pool) {
            const execed = await hasOpStrict(pool, STEP_B_WF, "execute_command.call_b_exec");
            const finalized = await hasOpStrict(pool, RUN_ID, "persist-final-status");
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = execed && !finalized && parent === "PENDING";
            return { ok, detail: `stepBExec=${String(execed)} finalized=${String(finalized)} parent=${String(parent)}` };
        },
    },
    {
        id: "parent:wf-success",
        boundary: "immediately on parent workflow SUCCESS (PROV flush tail)",
        trigger: { kind: "wf-success" },
        async verifyWindow(pool) {
            const parent = await workflowStatusStrict(pool, RUN_ID);
            const ok = parent === "SUCCESS";
            return { ok, detail: `parent=${String(parent)}` };
        },
    },
];

/** Read the last JSON-line event matching `schema` from a worker's stdout log file. */
export function parseDoneLine<T>(stdoutPath: string, schema: z.ZodType<T>): T | null {
    if (!existsSync(stdoutPath)) return null;
    const raw = readFileSync(stdoutPath, "utf8");
    const lines = raw.trim().split("\n");
    for (let i = lines.length - 1; i >= 0; i--) {
        const line = lines[i];
        if (line === undefined || !line.startsWith("{")) continue;
        const parsed = JSON.parseWith(line, schema);
        if (parsed !== null) return parsed;
    }
    return null;
}

/** Write a report artifact to disk, creating parent directories if needed. */
export function writeReportFile(path: string, content: string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, content, "utf8");
}

function readTail(path: string, maxChars = 800): string {
    if (!existsSync(path)) return "";
    return readFileSync(path, "utf8").slice(-maxChars);
}

/** Handle to one spawned worker with isolated stdout/stderr files and spawn-time watchdog. */
export type SpawnedWorker = {
    readonly child: Bun.Subprocess;
    readonly watchdog: ChildWatchdog;
    readonly stdoutPath: string;
    readonly stderrPath: string;
};

/** Spawn a child script with distinct stdout/stderr log files, stdin payload, and spawn-time watchdog. */
export function spawnWorkerProcess(
    registry: CleanupRegistry,
    workerPath: string,
    home: string,
    logPrefix: string,
    payload: string,
    extraEnv: Record<string, string>,
    watchdogMs: number = CHILD_WATCHDOG_MS,
): SpawnedWorker {
    if (registry.isTornDown()) {
        throw new Error("suite shutdown in progress; refusing to spawn worker");
    }
    const stdoutPath = join(home, `${logPrefix}.stdout.log`);
    const stderrPath = join(home, `${logPrefix}.stderr.log`);
    // Use `cwd: home` (never `cli/`) so Bun never loads `cli/.env`; pass secrets via stdin (never argv)
    // and isolate stdout/stderr into distinct files so stderr writes never overwrite stdout at offset 0.
    const child = Bun.spawn([process.execPath, "--no-install", workerPath], {
        cwd: home,
        env: stackChildEnv(home, extraEnv),
        stdin: Buffer.from(payload, "utf8"),
        stdout: Bun.file(stdoutPath),
        stderr: Bun.file(stderrPath),
    });
    registry.trackChild(child);
    const watchdog = startChildWatchdog(child, watchdogMs, registry);
    return { child, watchdog, stdoutPath, stderrPath };
}

function spawnRunWorker(
    registry: CleanupRegistry,
    home: string,
    logPrefix: string,
    pg: PgConnectionConfig,
    dbName: string,
    llmUrl: string,
    mode: "launch" | "recover",
    waitMs: number,
    awaitStartBlock: boolean,
    holdAfterSuccessMs = 0,
): SpawnedWorker {
    const payload = JSON.stringify({
        mode,
        pgHost: pg.host,
        pgPort: pg.port,
        pgDb: dbName,
        pgUser: pg.user,
        pgPassword: pg.password,
        llmUrl,
        workspaceBase: home,
        analysisId: ANALYSIS_ID,
        runId: RUN_ID,
        skillsDir: SKILLS_DIR,
        waitMs,
        awaitStartBlock,
        holdAfterSuccessMs,
    });
    return spawnWorkerProcess(registry, RUN_WORKER_PATH, home, logPrefix, payload, { INFLEXA_MODEL_API_KEY: MOCK_LLM_API_KEY });
}

type BaselineOutcome =
    | { readonly ok: true; readonly result: BaselineResult; readonly provenance: string }
    | { readonly ok: false; readonly result: BaselineResult; readonly errors: readonly string[] };

async function runBaseline(
    pg: SuitePostgres,
    mockLlm: MockLlmServer,
    registry: CleanupRegistry,
): Promise<BaselineOutcome> {
    const { dbName, pool } = await pg.createTrialDatabase("baseline");
    await pool.end().catch(() => undefined);
    const home = registry.createTempHome("baseline");
    mockLlm.beginTrial();
    const startedAt = performance.now();
    try {
        const worker = spawnRunWorker(registry, home, "baseline", pg.adminConfig, dbName, mockLlm.baseURL, "launch", WORKER_WAIT_MS, false);
        const waited = await worker.watchdog.awaitExit();
        const wallClockMs = performance.now() - startedAt;
        const stats = mockLlm.readTrialStats();
        const done = parseDoneLine(worker.stdoutPath, RunDoneEventSchema);
        if (waited.timedOut || done === null || done.provenance === null) {
            const detail = `baseline failed (exit=${waited.exitCode}, timedOut=${String(waited.timedOut)}, stderr=${readTail(worker.stderrPath, 300)})`;
            return {
                ok: false,
                errors: [detail],
                result: {
                    analysisId: ANALYSIS_ID,
                    runId: RUN_ID,
                    finalStatus: done?.finalStatus ?? (waited.timedOut ? "timeout" : "crash"),
                    wallClockMs,
                    llmCalls: stats.calls,
                    llmTokens: stats.tokens,
                    qnameCount: 0,
                    integrityValid: done?.integrityValid ?? false,
                    integrityStatus: done?.integrityStatus ?? "unreadable",
                    integrityDetail: done?.integrityDetail ?? null,
                },
            };
        }
        const validated = validateBaselineProv(done.provenance, ANALYSIS_ID, RUN_ID);
        if (validated.isErr()) {
            return {
                ok: false,
                errors: validated.error,
                result: {
                    analysisId: ANALYSIS_ID,
                    runId: RUN_ID,
                    finalStatus: done.finalStatus,
                    wallClockMs,
                    llmCalls: stats.calls,
                    llmTokens: stats.tokens,
                    qnameCount: 0,
                    integrityValid: done.integrityValid,
                    integrityStatus: done.integrityStatus,
                    integrityDetail: done.integrityDetail,
                },
            };
        }
        return {
            ok: true,
            provenance: done.provenance,
            result: {
                analysisId: ANALYSIS_ID,
                runId: RUN_ID,
                finalStatus: done.finalStatus,
                wallClockMs,
                llmCalls: stats.calls,
                llmTokens: stats.tokens,
                qnameCount: validated.value.qnames.length,
                integrityValid: done.integrityValid,
                integrityStatus: done.integrityStatus,
                integrityDetail: done.integrityDetail,
            },
        };
    } finally {
        await pg.dropTrialDatabase(dbName);
        registry.removeTempHome(home);
    }
}

async function runBoundaryTrial(
    spec: BoundarySpec,
    baselineProv: string,
    pg: SuitePostgres,
    mockLlm: MockLlmServer,
    registry: CleanupRegistry,
): Promise<TrialResult> {
    const { dbName, pool } = await pg.createTrialDatabase(spec.id);
    const home = registry.createTempHome(spec.id);

    let killed = false;
    let startBlock: StartBlock | null = null;
    const holdAfterSuccessMs = spec.trigger.kind === "wf-success" ? 2_000 : 0;
    const startedAt = performance.now();

    try {
        let p1Handle: Bun.Subprocess | null = null;
        if (spec.trigger.kind === "mid-llm") {
            mockLlm.beginTrial({
                killOnRole: spec.trigger.role,
                killOnCallNumber: spec.trigger.callNumber,
                onKillHit: () => {
                    if (p1Handle !== null && killChild(p1Handle)) {
                        killed = true;
                    }
                },
            });
        } else {
            mockLlm.beginTrial();
        }

        const p1 = spawnRunWorker(
            registry,
            home,
            "p1",
            pg.adminConfig,
            dbName,
            mockLlm.baseURL,
            "launch",
            WORKER_WAIT_MS,
            spec.trigger.kind === "launch-window",
            holdAfterSuccessMs,
        );
        p1Handle = p1.child;

        let pollError: string | null = null;
        if (spec.trigger.kind !== "mid-llm") {
            const pollDeadline = Date.now() + WORKER_WAIT_MS;
            while (Date.now() < pollDeadline && p1.child.exitCode === null && !registry.isTornDown()) {
                try {
                    let hit = false;
                    if (spec.trigger.kind === "launch-window") {
                        if (startBlock === null && (await hasRunRowPoll(pool, RUN_ID))) startBlock = await blockWorkflowStarts(pool);
                        hit = startBlock !== null && (await hasLaunchIntentStrict(pool, RUN_ID));
                    } else if (spec.trigger.kind === "op") {
                        hit = await hasOpPoll(pool, `${RUN_ID}${spec.trigger.wfSuffix}`, spec.trigger.fnName);
                    } else {
                        hit = (await workflowStatusPoll(pool, RUN_ID)) === "SUCCESS";
                    }
                    if (hit) {
                        killed = killChild(p1.child);
                        break;
                    }
                } catch (cause) {
                    pollError = describeCause(cause);
                    break;
                }
                await Bun.sleep(KILL_POLL_INTERVAL_MS);
            }
            // If the trigger never fired before poll timeout/error, kill p1 immediately without claiming a valid SIGKILL.
            if (!killed && p1.child.exitCode === null) {
                killChild(p1.child);
            }
        }
        const waited1 = await p1.watchdog.awaitExit();
        const statsAfterKill = mockLlm.readTrialStats();
        if (startBlock !== null) {
            const block: StartBlock = startBlock;
            startBlock = null;
            await block.release();
        }

        // If p1 crashed or timed out before hitting the kill boundary, report p1 diagnostics directly
        // without running post-kill Postgres inspection against potentially uninitialized tables.
        if (!killed || registry.isTornDown()) {
            const wallClockMs = performance.now() - startedAt;
            const stderrTail = readTail(p1.stderrPath, 300);
            const launchDiag =
                pollError ??
                `launch child exited before target boundary (exit=${waited1.exitCode}, timedOut=${String(waited1.timedOut)}${stderrTail ? `, stderr=${stderrTail}` : ""})`;
            return {
                id: spec.id,
                boundary: spec.boundary,
                killed,
                killSignal: waited1.signalCode,
                windowVerified: false,
                windowDetail: launchDiag,
                inLaunchWindow: false,
                finalStatus: "not-recovered",
                resumedToTerminal: false,
                wallClockMs,
                llmCalls: statsAfterKill.calls,
                llmTokens: statsAfterKill.tokens,
                repeatedLlmCalls: statsAfterKill.repeatedCalls,
                repeatedLlmTokens: statsAfterKill.repeatedTokens,
                integrityValid: false,
                integrityStatus: "skipped",
                integrityDetail: null,
                dbosError: null,
                inspectionError: pollError,
                runRowCount: null,
                recoveredRunIdMatches: false,
                prov: null,
                provError: `recovery skipped: ${launchDiag}`,
            };
        }

        let inLaunchWindow = false;
        let windowCheck = { ok: false, detail: "post-kill inspection did not run" };
        let inspectionError: string | null = null;
        try {
            // Classify uncheckpointed launch window strictly from post-kill Postgres truth (rule R7).
            const runExistsAfterKill = await hasRunRowStrict(pool, RUN_ID);
            const wfStatusAfterKill = await workflowStatusStrict(pool, RUN_ID);
            inLaunchWindow = runExistsAfterKill && wfStatusAfterKill === null;
            windowCheck = await spec.verifyWindow(pool, statsAfterKill);
        } catch (cause) {
            inspectionError = describeCause(cause);
            windowCheck = { ok: false, detail: `inspection query failed: ${inspectionError}` };
        }

        const p2 = spawnRunWorker(registry, home, "p2", pg.adminConfig, dbName, mockLlm.baseURL, "recover", WORKER_WAIT_MS, false);
        const waited2 = await p2.watchdog.awaitExit();
        const wallClockMs = performance.now() - startedAt;
        const statsFinal = mockLlm.readTrialStats();

        let runRowCount: number | null = null;
        try {
            runRowCount = await countRunRowsStrict(pool);
        } catch (cause) {
            inspectionError = inspectionError ?? describeCause(cause);
        }

        const done = parseDoneLine(p2.stdoutPath, RunDoneEventSchema);
        if (waited2.timedOut || done === null) {
            return {
                id: spec.id,
                boundary: spec.boundary,
                killed,
                killSignal: waited1.signalCode,
                windowVerified: windowCheck.ok,
                windowDetail: windowCheck.detail,
                inLaunchWindow,
                finalStatus: waited2.timedOut ? "timeout" : "crash",
                resumedToTerminal: false,
                wallClockMs,
                llmCalls: statsFinal.calls,
                llmTokens: statsFinal.tokens,
                repeatedLlmCalls: statsFinal.repeatedCalls,
                repeatedLlmTokens: statsFinal.repeatedTokens,
                integrityValid: false,
                integrityStatus: "unreadable",
                integrityDetail: null,
                dbosError: null,
                inspectionError,
                runRowCount,
                recoveredRunIdMatches: false,
                prov: null,
                provError: `recovery process did not emit done event (exit=${waited2.exitCode}, timedOut=${String(waited2.timedOut)}, stderr=${readTail(p2.stderrPath, 300)})`,
            };
        }

        let prov = null;
        let provError: string | null = null;
        if (done.provenance === null) {
            provError = "stored SQLite provenance document was null";
        } else {
            const cmp = compareProvDocuments(baselineProv, done.provenance);
            if (cmp.isOk()) prov = cmp.value;
            else provError = `${cmp.error.type}: ${cmp.error.message}`;
        }

        const resumedToTerminal = done.finalStatus !== "running" && !done.finalStatus.startsWith("wedged:");

        return {
            id: spec.id,
            boundary: spec.boundary,
            killed,
            killSignal: waited1.signalCode,
            windowVerified: windowCheck.ok,
            windowDetail: windowCheck.detail,
            inLaunchWindow,
            finalStatus: done.finalStatus,
            resumedToTerminal,
            wallClockMs,
            llmCalls: statsFinal.calls,
            llmTokens: statsFinal.tokens,
            repeatedLlmCalls: statsFinal.repeatedCalls,
            repeatedLlmTokens: statsFinal.repeatedTokens,
            integrityValid: done.integrityValid,
            integrityStatus: done.integrityStatus,
            integrityDetail: done.integrityDetail,
            dbosError: done.dbosError,
            inspectionError,
            runRowCount,
            recoveredRunIdMatches: done.runId === RUN_ID,
            prov,
            provError,
        };
    } finally {
        if (startBlock !== null) await startBlock.release().catch(() => undefined);
        await pool.end().catch(() => undefined);
        await pg.dropTrialDatabase(dbName);
        registry.removeTempHome(home);
    }
}

async function runApprovalPauseArm(
    pg: SuitePostgres,
    mockLlm: MockLlmServer,
    registry: CleanupRegistry,
): Promise<ApprovalArmResult> {
    const { dbName, pool } = await pg.createTrialDatabase("approval_pause");
    const home = registry.createTempHome("approval_pause");
    mockLlm.beginTrial();
    const startedAt = performance.now();

    const makePayload = (mode: "launch" | "recover"): string =>
        JSON.stringify({
            mode,
            pgHost: pg.adminConfig.host,
            pgPort: pg.adminConfig.port,
            pgDb: dbName,
            pgUser: pg.adminConfig.user,
            pgPassword: pg.adminConfig.password,
            pgSslMode: pg.adminConfig.sslMode,
            llmUrl: mockLlm.baseURL,
            analysisId: APPROVAL_ANALYSIS_ID,
            askWaitSeconds: 2,
        });

    try {
        const p1 = spawnWorkerProcess(registry, APPROVAL_WORKER_PATH, home, "p1", makePayload("launch"), {});

        let killed = false;
        let pendingWfId: string | null = null;
        let pollError: string | null = null;
        const pollDeadline = Date.now() + 30_000;
        while (Date.now() < pollDeadline && p1.child.exitCode === null && !registry.isTornDown()) {
            try {
                const res = await queryBounded(
                    pool,
                    "SELECT id, workflow_id FROM cortex_asks WHERE thread_id = 'thread-pending' AND status = 'pending' LIMIT 1",
                    AskIdWfRowSchema,
                );
                const row = res.rows[0];
                if (row !== undefined) {
                    pendingWfId = row.workflow_id;
                    killed = killChild(p1.child);
                    break;
                }
            } catch (cause) {
                if (!isUndefinedTableError(cause)) {
                    pollError = describeCause(cause);
                    break;
                }
            }
            await Bun.sleep(10);
        }

        if (!killed && p1.child.exitCode === null) {
            killChild(p1.child);
        }
        const waited1 = await p1.watchdog.awaitExit();

        if (!killed || registry.isTornDown()) {
            const stderrTail = readTail(p1.stderrPath, 300);
            const launchDiag =
                pollError ??
                `approval launch child exited before pending ask (exit=${waited1.exitCode}, timedOut=${String(waited1.timedOut)}${stderrTail ? `, stderr=${stderrTail}` : ""})`;
            return {
                killed,
                killSignal: waited1.signalCode,
                windowVerified: false,
                windowDetail: launchDiag,
                pendingAskStatus: "not-recovered",
                remainingPendingAsks: -1,
                standingGrantCount: 0,
                standingAskStatus: null,
                standingAskReply: null,
                guardedCallsInRecovery: 0,
                turn2FinalStatus: null,
                wallClockMs: performance.now() - startedAt,
            };
        }

        let windowVerified = false;
        let windowDetail = "post-kill inspection did not run";
        try {
            // Verify post-kill window: ask is still `pending` AND its waiting workflow is `PENDING`.
            const postAsk = await queryBounded(
                pool,
                "SELECT status, workflow_id FROM cortex_asks WHERE thread_id = 'thread-pending' LIMIT 1",
                AskStatusWfRowSchema,
            );
            const askStatusAfterKill = postAsk.rows[0]?.status ?? "missing";
            const wfId = postAsk.rows[0]?.workflow_id ?? pendingWfId;
            const wfStatusAfterKill = wfId !== null ? await workflowStatusStrict(pool, wfId) : null;
            windowVerified = askStatusAfterKill === "pending" && wfStatusAfterKill === "PENDING";
            windowDetail = `ask=${askStatusAfterKill} wf=${String(wfStatusAfterKill)}`;
        } catch (cause) {
            windowDetail = `inspection error: ${describeCause(cause)}`;
        }

        const p2 = spawnWorkerProcess(registry, APPROVAL_WORKER_PATH, home, "p2", makePayload("recover"), {});
        const waited2 = await p2.watchdog.awaitExit();
        const wallClockMs = performance.now() - startedAt;

        const done = parseDoneLine(p2.stdoutPath, ApprovalDoneEventSchema);
        if (waited2.timedOut || done === null) {
            return {
                killed,
                killSignal: waited1.signalCode,
                windowVerified,
                windowDetail,
                pendingAskStatus: waited2.timedOut ? "timeout" : "unreadable",
                remainingPendingAsks: -1,
                standingGrantCount: 0,
                standingAskStatus: null,
                standingAskReply: null,
                guardedCallsInRecovery: 0,
                turn2FinalStatus: null,
                wallClockMs,
            };
        }

        return {
            killed,
            killSignal: waited1.signalCode,
            windowVerified,
            windowDetail,
            pendingAskStatus: done.pendingAskStatus,
            remainingPendingAsks: done.remainingPendingAsks,
            standingGrantCount: done.standingGrantCount,
            standingAskStatus: done.standingAskStatus,
            standingAskReply: done.standingAskReply,
            guardedCallsInRecovery: done.guardedCallsInRecovery,
            turn2FinalStatus: done.turn2FinalStatus,
            wallClockMs,
        };
    } finally {
        await pool.end().catch(() => undefined);
        await pg.dropTrialDatabase(dbName);
        registry.removeTempHome(home);
    }
}

async function main(): Promise<void> {
    const parsedArgs = parseCliArgs(process.argv.slice(2));
    if (parsedArgs.isErr()) {
        console.error(parsedArgs.error);
        process.exit(2);
    }
    const cliOpts = parsedArgs.value;
    if (cliOpts.help) {
        printUsage();
        process.exit(0);
    }

    const registry = createCleanupRegistry();
    const mockLlm = startMockLlmServer();
    let pgHandle: SuitePostgres | null = null;

    const handleSignal = (code: number): void => {
        registry.killAllChildren();
        mockLlm.stop();
        const finalize = pgHandle !== null ? pgHandle.close() : registry.teardown();
        void finalize.finally(() => {
            registry.killAllChildren();
            process.exit(code);
        });
    };
    process.once("SIGINT", () => handleSignal(130));
    process.once("SIGTERM", () => handleSignal(143));

    try {
        const opened = await openSuitePostgres(cliOpts.pgUrl, registry);
        if (opened.isErr()) {
            console.error(`Postgres setup failed (${opened.error.type}): ${opened.error.message}`);
            process.exitCode = 1;
            return;
        }
        pgHandle = opened.value;

        console.error("[crash-recovery] Running uninterrupted baseline...");
        const baseline = await runBaseline(pgHandle, mockLlm, registry);
        if (!baseline.ok) {
            mockLlm.stop();
            await pgHandle.close();
            pgHandle = null;
            const failedReport = buildSuiteReport(
                baseline.result,
                [],
                null,
                undefined,
                undefined,
                registry.getCleanupFailures(),
                baseline.errors,
            );
            const markdown = renderMarkdownReport(failedReport);
            process.stdout.write(markdown);
            if (cliOpts.mdOut !== undefined) writeReportFile(cliOpts.mdOut, markdown);
            if (cliOpts.jsonOut !== undefined) writeReportFile(cliOpts.jsonOut, `${JSON.stringify(failedReport, null, 2)}\n`);
            process.exitCode = 1;
            return;
        }
        console.error(
            `[crash-recovery] Baseline done: status=${baseline.result.finalStatus} calls=${baseline.result.llmCalls} qnames=${baseline.result.qnameCount} wall=${Math.round(baseline.result.wallClockMs)}ms`,
        );

        const trials: TrialResult[] = [];
        for (const spec of BOUNDARY_SPECS) {
            if (registry.isTornDown()) return;
            console.error(`[crash-recovery] Running trial ${spec.id} (${spec.boundary})...`);
            const result = await runBoundaryTrial(spec, baseline.provenance, pgHandle, mockLlm, registry);
            console.error(
                `[crash-recovery] Trial ${spec.id}: killed=${String(result.killed)}(${String(result.killSignal)}) window=${String(result.windowVerified)} status=${result.finalStatus} qnameEq=${String(result.prov?.qnameEqual)} canonicalEq=${String(result.prov?.canonicalBytesEqual)} calls=${result.llmCalls}`,
            );
            trials.push(result);
        }

        if (registry.isTornDown()) return;
        console.error("[crash-recovery] Running approval-pause SIGKILL arm...");
        const approvalArm = await runApprovalPauseArm(pgHandle, mockLlm, registry);
        console.error(
            `[crash-recovery] Approval arm: killed=${String(approvalArm.killed)} pending=${approvalArm.pendingAskStatus} turn2=${String(approvalArm.turn2FinalStatus)} grants=${approvalArm.standingGrantCount} postAsk=${String(approvalArm.standingAskStatus)}/${String(approvalArm.standingAskReply)}`,
        );

        // Tear down Postgres/container before building the final report so cleanup failures are reported and exit non-zero.
        mockLlm.stop();
        await pgHandle.close();
        pgHandle = null;

        const report = buildSuiteReport(baseline.result, trials, approvalArm, undefined, undefined, registry.getCleanupFailures());
        const markdown = renderMarkdownReport(report);

        process.stdout.write(markdown);
        if (cliOpts.mdOut !== undefined) writeReportFile(cliOpts.mdOut, markdown);
        if (cliOpts.jsonOut !== undefined) writeReportFile(cliOpts.jsonOut, `${JSON.stringify(report, null, 2)}\n`);

        process.exitCode = report.exitCode;
    } finally {
        mockLlm.stop();
        if (pgHandle !== null) {
            await pgHandle.close();
        } else {
            await registry.teardown();
        }
        if (registry.getCleanupFailures().length > 0 && (process.exitCode === undefined || process.exitCode === 0)) {
            process.exitCode = 1;
        }
    }
}

if (import.meta.main) {
    await main();
}
