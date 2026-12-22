/** A host that gets SIGKILL in the transaction of a launch (run-launch spec), with a real host process and a real Postgres. */

import { randomUUID } from "node:crypto";
import { fileURLToPath } from "node:url";
import { setTimeout as sleep } from "node:timers/promises";

import { afterEach, beforeEach, expect, it } from "bun:test";

import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { initCortexState, upsertAnalysis, upsertPlan } from "../../state/index.js";

const HOST = fileURLToPath(new URL("../__fixtures__/launch-host.ts", import.meta.url));
const TIMEOUT_MS = 60_000;
const ANALYSIS_ID = "analysis-killed-host";
const PLAN_ID = "pln-0000000a";

type Host = { readonly said: (line: string) => Promise<void>; readonly go: () => void; readonly kill: () => Promise<void> };

let db: OwnDatabase;
const hosts: Host[] = [];

beforeEach(async () => {
    db = await newDatabase();
    await initCortexState(db.pool);
    (await upsertAnalysis(db.pool, ANALYSIS_ID, null))._unsafeUnwrap();
    const step = {
        id: "step-a",
        name: "A",
        track: "T1",
        step_type: "analysis",
        question: "do it",
        acceptance_criteria: ["completes"],
        depends_on: [],
        agent: "analyst",
        maxSteps: 10,
    };
    const plan = { title: "Plan", analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: [step] };
    (await upsertPlan(db.pool, { planId: PLAN_ID, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
}, TIMEOUT_MS);

afterEach(async () => {
    for (const host of hosts.splice(0)) await host.kill();
    await db.drop();
}, TIMEOUT_MS);

async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + 25_000;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await sleep(20);
    }
}

function startHost(runId: string): Host {
    const { host, port, user, password, database } = poolConnectionEnv(db.pool);
    const child = Bun.spawn(["bun", HOST], {
        env: {
            ...process.env,
            DB_PG_HOST: host,
            DB_PG_PORT: port,
            DB_PG_USER: user,
            DB_PG_PASSWORD: password,
            DB_PG_NAME: database,
            LAUNCH_RUN_ID: runId,
            LAUNCH_ANALYSIS_ID: ANALYSIS_ID,
            LAUNCH_PLAN_ID: PLAN_ID,
        },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
    });
    let output = "";
    void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    const started: Host = {
        said: (line) =>
            until(`"${line}" of the host`, () => {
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
    hosts.push(started);
    return started;
}

async function stored(runId: string): Promise<{ runs: number; workflows: number }> {
    const { rows } = await db.pool.query<{ runs: number; workflows: number }>(
        `SELECT (SELECT count(*)::int FROM cortex_runs WHERE run_id = $1) AS runs,
                (SELECT count(*)::int FROM dbos.workflow_status WHERE workflow_uuid = $1) AS workflows`,
        [runId],
    );
    return rows[0] ?? { runs: -1, workflows: -1 };
}

it(
    "leaves no run and no workflow when the host dies before the commit, and the same run id starts one run after it",
    async () => {
        const runId = randomUUID();
        const killed = startHost(runId);
        await killed.said("ready");
        const block = await db.pool.connect();
        try {
            // DBOS can read the table and cannot insert, thus the host waits inside its transaction, after the row of the run.
            await block.query("BEGIN");
            await block.query("LOCK TABLE dbos.workflow_status IN SHARE MODE");
            killed.go();
            const waiting = `SELECT pid FROM pg_stat_activity
                              WHERE datname = current_database() AND wait_event_type = 'Lock' AND query ILIKE 'INSERT INTO%workflow_status%'`;
            await until("the insert of the workflow that waits for the lock", async () => (await db.pool.query(waiting)).rows.length === 1);
            await killed.kill();
            // The backend of the dead host still waits for the lock, and it would run its insert after the release.
            await block.query(
                "SELECT pg_terminate_backend(pid, 5000) FROM pg_stat_activity WHERE datname = current_database() AND pg_backend_pid() = ANY(pg_blocking_pids(pid))",
            );
            await block.query("ROLLBACK");
        } finally {
            block.release();
        }
        expect(await stored(runId)).toEqual({ runs: 0, workflows: 0 });

        const next = startHost(runId);
        await next.said("ready");
        next.go();
        await next.said("launched");

        expect(await stored(runId)).toEqual({ runs: 1, workflows: 1 });
        const active = await db.pool.query("SELECT run_id FROM cortex_runs WHERE plan_id = $1 AND status = 'running'", [PLAN_ID]);
        expect(active.rows).toEqual([{ run_id: runId }]);
    },
    TIMEOUT_MS,
);
