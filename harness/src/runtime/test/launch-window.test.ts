import { afterEach, beforeEach, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";
import { Pool } from "pg";

import { getTestPool } from "../../__tests__/setup/postgres.js";
import { insertRun, ORPHANED_RUN_GRACE_MS, queryRun, upsertAnalysis } from "../../state/index.js";

const HOST = fileURLToPath(new URL("../__fixtures__/launch-window-host.ts", import.meta.url));
const TIMEOUT_MS = 90_000;

let pool: Pool;
let databaseUrl: string;
let dropDatabase: () => Promise<void>;
const hosts: Host[] = [];

// Each host recovers the workflows of its database, thus each test has a database of its own and not a schema.
beforeEach(async () => {
    const admin = await getTestPool();
    const name = `launch_window_${randomUUID().replaceAll("-", "")}`;
    await admin.query(`CREATE DATABASE ${name}`);
    const { connectionString, host = "", port = 5432, user = "", password } = admin.options;
    const url = new URL(connectionString ?? `postgres://${user}:${String(password)}@${host}:${String(port)}/postgres`);
    url.pathname = `/${name}`;
    databaseUrl = url.href;
    pool = new Pool({ connectionString: databaseUrl });
    dropDatabase = async () => {
        await pool.end();
        await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);
    };
}, TIMEOUT_MS);

afterEach(async () => {
    for (const host of hosts.splice(0)) await host.kill();
    await dropDatabase();
});

type Host = { said(line: string): Promise<void>; go(): void; kill(): Promise<void>; output(): string };

function startHost(env: Record<string, string> = {}): Host {
    const child = Bun.spawn(["bun", HOST], {
        env: { ...process.env, LAUNCH_WINDOW_DB_URL: databaseUrl, ...env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
    });
    let output = "";
    void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    const host: Host = {
        output: () => output,
        said: (line) =>
            until(() => {
                if (child.exitCode !== null) throw new Error(`the host exited with ${child.exitCode} before "${line}": ${output}`);
                return output.split("\n").includes(line);
            }),
        go: () => {
            void child.stdin.write("\n");
            void child.stdin.flush();
        },
        kill: async () => {
            child.kill("SIGKILL");
            await child.exited;
        },
    };
    hosts.push(host);
    return host;
}

async function until(condition: () => boolean | Promise<boolean>): Promise<void> {
    while (!(await condition())) await sleep(20);
}

const intentCount = async (): Promise<number> => (await pool.query("SELECT 1 FROM cortex_launch_intents")).rowCount ?? 0;
const statusOf = async (runId: string): Promise<string | undefined> => (await queryRun(pool, runId))._unsafeUnwrap()?.status;
/** The input of each workflow row of the run. DBOS keeps the input in a table of its own. */
const workflowInputs = async (runId: string): Promise<string[]> => {
    const { rows } = await pool.query<{ inputs: string }>(
        "SELECT wi.inputs FROM dbos.workflow_status ws LEFT JOIN dbos.workflow_input wi USING (workflow_uuid) WHERE ws.workflow_uuid = $1",
        [runId],
    );
    return rows.map((row) => row.inputs);
};

/** Stop a host with `SIGKILL` between the stored intent of `runId` and its workflow row. */
async function stopInLaunchWindow(runId: string): Promise<void> {
    const host = startHost({ LAUNCH_WINDOW_RUN_ID: runId });
    await host.said("reserved");
    const block = await pool.connect();
    try {
        // DBOS can read the table and cannot insert, thus the host waits inside the window.
        await block.query("BEGIN");
        await block.query("LOCK TABLE dbos.workflow_status IN SHARE MODE");
        host.go();
        await until(async () => (await intentCount()) === 1);
        await host.kill();
        // The backend of the stopped host still waits for the lock, and it would run its insert after the release.
        await block.query("SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE pg_backend_pid() = ANY(pg_blocking_pids(pid))");
        await block.query("ROLLBACK");
    } finally {
        block.release();
    }
    expect(await statusOf(runId)).toBe("running");
    expect(await workflowInputs(runId)).toEqual([]);
    expect(await intentCount()).toBe(1);
}

it(
    "starts the run at the next boot after a SIGKILL in the launch window",
    async () => {
        const runId = randomUUID();
        await stopInLaunchWindow(runId);
        const stored = (await pool.query<{ input: { dispatchToken: string } }>("SELECT input FROM cortex_launch_intents")).rows[0]?.input;

        await startHost().said("booted");

        const inputs = await workflowInputs(runId);
        expect(inputs).toHaveLength(1);
        expect(inputs[0]).toContain(stored?.dispatchToken ?? "no intent");
        expect(await intentCount()).toBe(0);
    },
    TIMEOUT_MS,
);

it(
    "fails the run and revokes its session when the start fails at the next boot",
    async () => {
        const runId = randomUUID();
        await stopInLaunchWindow(runId);

        const next = startHost({ LAUNCH_WINDOW_START: "fail" });
        await next.said("booted");

        expect(await statusOf(runId)).toBe("failed");
        expect(next.output()).toContain(`revoked ${runId} workflow-start-failed`);
        expect(await workflowInputs(runId)).toEqual([]);
        expect(await intentCount()).toBe(0);
        // The slot of the plan is free.
        const again = await insertRun(pool, {
            runId: randomUUID(),
            analysisId: "analysis-launch-window",
            workflowName: "executeAnalysis",
            planId: "pln-0000000a",
        });
        expect(again.isOk()).toBe(true);
    },
    TIMEOUT_MS,
);

it(
    "M9: fails a run that became an orphan after the boot, with no other boot",
    async () => {
        await startHost().said("booted");
        const runId = randomUUID();
        (await upsertAnalysis(pool, "analysis-launch-window", null))._unsafeUnwrap();
        (await insertRun(pool, { runId, analysisId: "analysis-launch-window", workflowName: "executeAnalysis", dispatchToken: randomUUID() }))._unsafeUnwrap();
        expect(await statusOf(runId)).toBe("running");
        await pool.query("UPDATE cortex_runs SET started_at = $2 WHERE run_id = $1", [
            runId,
            new Date(Date.now() - ORPHANED_RUN_GRACE_MS - 1000).toISOString(),
        ]);

        await until(async () => (await statusOf(runId)) === "failed");
    },
    TIMEOUT_MS,
);
