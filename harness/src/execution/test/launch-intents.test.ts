import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { randomUUID } from "node:crypto";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { noopTestWorkflow, setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RunSession } from "../../auth/types.js";
import { claimLaunchIntent, storeLaunchIntent } from "../../state/launch-intents.js";
import { insertRun, ORPHANED_RUN_GRACE_MS, queryRun, reconcileOrphanedRuns, renewDispatchToken, updateRunStatus, upsertAnalysis } from "../../state/index.js";
import { createDbosRunLauncher } from "../dbos-run-launcher.js";
import { LaunchRefusedError, type RunLauncher } from "../run-launcher.js";
import { startIntendedRuns } from "../start-intended-runs.js";

const ANALYSIS_ID = "analysis-intents";

type Input = { readonly marker: string; readonly runSession: RunSession };

const input = (marker = "stored"): Input => ({
    marker,
    runSession: {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p-1" },
        provenance: { agentId: "test", callPath: ["test"] },
        runFrame: { runId: marker },
        auth: makeLocalAuth(),
    },
});

let rig: DbosTestRig;
let pool: Pool;
let launcher: RunLauncher;

beforeEach(async () => {
    rig = await setupDbosForTests("launch_intents");
    pool = rig.pool;
    launcher = createDbosRunLauncher({ pool });
    (await upsertAnalysis(pool, ANALYSIS_ID, null))._unsafeUnwrap();
});

afterEach(async () => {
    await rig.drop();
});

async function reserve(planId: string | null = null): Promise<{ runId: string; dispatchToken: string }> {
    const run = { runId: rig.nextWorkflowId("run-"), dispatchToken: randomUUID() };
    (await insertRun(pool, { ...run, analysisId: ANALYSIS_ID, workflowName: "executeAnalysis", planId }))._unsafeUnwrap();
    return run;
}

/** Leave the state of a process that stopped after the intent and before the start. */
async function interrupted(marker = "stored", executorId = DBOS.executorID): Promise<{ runId: string; dispatchToken: string }> {
    const run = await reserve();
    expect((await storeLaunchIntent(pool, { ...run, executorId, input: input(marker) }))._unsafeUnwrap()).toBe(true);
    return run;
}

async function intents(): Promise<Array<{ run_id: string; dispatch_token: string }>> {
    return (await pool.query<{ run_id: string; dispatch_token: string }>("SELECT run_id, dispatch_token FROM cortex_launch_intents ORDER BY run_id")).rows;
}

const statusOf = async (runId: string): Promise<string | undefined> => (await queryRun(pool, runId))._unsafeUnwrap()?.status;
const workflowOf = (runId: string) => DBOS.getWorkflowStatus(runId);

/** Boot the executor: resolve its intents, and give the sessions that the pass revoked. */
async function boot(runLauncher: RunLauncher = launcher): Promise<unknown[]> {
    const revoked: unknown[] = [];
    await startIntendedRuns<Input>({
        pool,
        runLauncher,
        runAuthorizer: {
            ...createLocalRunAuthorizer(),
            revoke: (session) => {
                revoked.push(session);
                return okAsync(undefined);
            },
        },
        workflow: noopTestWorkflow,
        logger: silentLogger,
    });
    return revoked;
}

describe("a launch with a dispatch token", () => {
    it("starts the workflow and leaves no intent", async () => {
        const { runId, dispatchToken } = await reserve();

        await launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input());

        expect((await workflowOf(runId))?.input).toEqual([input()]);
        expect(await intents()).toEqual([]);
    });

    it("M1: starts no workflow when the store of the intent fails", async () => {
        const { runId, dispatchToken } = await reserve();
        await pool.query("DROP TABLE cortex_launch_intents");

        await expect(launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input())).rejects.toThrow();

        expect(await workflowOf(runId)).toBeNull();
    });

    it("M2: is refused under a replaced token, and the intent of the newer dispatch stays", async () => {
        const { runId, dispatchToken } = await reserve();
        const newer = randomUUID();
        (await renewDispatchToken(pool, { runId, analysisId: ANALYSIS_ID, planId: null, userId: null, dispatchToken: newer }))._unsafeUnwrap();
        (await storeLaunchIntent(pool, { runId, dispatchToken: newer, executorId: DBOS.executorID, input: input() }))._unsafeUnwrap();

        await expect(launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input())).rejects.toBeInstanceOf(LaunchRefusedError);

        expect(await workflowOf(runId)).toBeNull();
        expect(await intents()).toEqual([{ run_id: runId, dispatch_token: newer }]);
    });

    it("M12: is refused under a replaced token also when the newer dispatch started the workflow", async () => {
        const { runId, dispatchToken } = await reserve();
        const newer = randomUUID();
        (await renewDispatchToken(pool, { runId, analysisId: ANALYSIS_ID, planId: null, userId: null, dispatchToken: newer }))._unsafeUnwrap();
        await launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken: newer }, input("newer"));

        await expect(launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input("older"))).rejects.toBeInstanceOf(LaunchRefusedError);

        expect((await workflowOf(runId))?.input).toEqual([input("newer")]);
    });

    it("M1: is refused for a run that the repair failed", async () => {
        const { runId, dispatchToken } = await reserve();
        expect((await reconcileOrphanedRuns(pool, { now: Date.now() + ORPHANED_RUN_GRACE_MS + 1000 }))._unsafeUnwrap()).toEqual([runId]);

        await expect(launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input())).rejects.toBeInstanceOf(LaunchRefusedError);

        expect(await workflowOf(runId)).toBeNull();
        expect(await intents()).toEqual([]);
    });

    it("a launch with no token never touches the intents", async () => {
        const workflowId = rig.nextWorkflowId("profile-");
        await pool.query("DROP TABLE cortex_launch_intents");

        await launcher.launch(noopTestWorkflow, { workflowId }, input());

        expect(await workflowOf(workflowId)).not.toBeNull();
    });
});

describe("startIntendedRuns", () => {
    it("M4: starts an interrupted run one time under its own id with the stored input", async () => {
        const { runId } = await interrupted();

        expect(await boot()).toEqual([]);
        await boot();

        expect((await workflowOf(runId))?.input).toEqual([input()]);
        expect(await intents()).toEqual([]);
        expect(await statusOf(runId)).toBe("running");
    });

    it("M3: only deletes the intent of a run whose workflow exists", async () => {
        const run = await interrupted();
        await launcher.launch(noopTestWorkflow, { workflowId: run.runId }, input("first"));

        expect(await boot()).toEqual([]);

        expect((await workflowOf(run.runId))?.input).toEqual([input("first")]);
        const { rows } = await pool.query("SELECT status, claimed_token FROM cortex_runs WHERE run_id = $1", [run.runId]);
        expect(rows).toEqual([{ status: "running", claimed_token: null }]);
        expect(await intents()).toEqual([]);
    });

    it("M3: starts nothing for a canceled run", async () => {
        const { runId } = await interrupted();
        (await updateRunStatus(pool, runId, "canceled", "a person canceled the run"))._unsafeUnwrap();

        await boot();

        expect(await statusOf(runId)).toBe("canceled");
        expect(await workflowOf(runId)).toBeNull();
        expect(await intents()).toEqual([]);
    });

    it("M5: a rerun of the launch call after the claim is refused, and the boot starts the run", async () => {
        const { runId } = await interrupted();
        const renewals: unknown[] = [];

        await boot({
            launch: async (workflow, opts, value) => {
                const rerun = { runId, analysisId: ANALYSIS_ID, planId: null, userId: null, dispatchToken: randomUUID() };
                renewals.push((await renewDispatchToken(pool, rerun))._unsafeUnwrap());
                await launcher.launch(workflow, opts, value);
            },
        });

        expect(renewals).toEqual([{ renewed: false }]);
        expect((await workflowOf(runId))?.input).toEqual([input()]);
    });

    it("M5: a rerun of the launch call before the claim keeps the run, and the boot starts nothing", async () => {
        const { runId } = await interrupted();
        const dispatchToken = randomUUID();
        (await renewDispatchToken(pool, { runId, analysisId: ANALYSIS_ID, planId: null, userId: null, dispatchToken }))._unsafeUnwrap();

        expect(await boot()).toEqual([]);
        expect(await workflowOf(runId)).toBeNull();
        expect(await intents()).toEqual([]);

        await launcher.launch(noopTestWorkflow, { workflowId: runId, dispatchToken }, input("rerun"));
        expect((await workflowOf(runId))?.input).toEqual([input("rerun")]);
    });

    it("M6: starts a run that an earlier boot claimed and did not start", async () => {
        const run = await interrupted();
        expect((await claimLaunchIntent(pool, { ...run, executorId: DBOS.executorID }))._unsafeUnwrap()).toEqual(input());

        await boot();

        expect(await workflowOf(run.runId)).not.toBeNull();
        expect(await intents()).toEqual([]);
    });

    it("M7: fails a run that does not start and revokes its session", async () => {
        const { runId } = await interrupted();

        expect(await boot({ launch: () => Promise.reject(new Error("the engine refused")) })).toEqual([input().runSession]);

        expect(await statusOf(runId)).toBe("failed");
        expect(await intents()).toEqual([]);
    });

    it("M7: keeps a run whose start committed before the fault", async () => {
        const { runId } = await interrupted();

        const revoked = await boot({
            launch: async (workflow, opts, value) => {
                await launcher.launch(workflow, opts, value);
                throw new Error("connection reset");
            },
        });

        expect(revoked).toEqual([]);
        expect(await statusOf(runId)).toBe("running");
        expect(await intents()).toEqual([]);
    });

    it("M8: leaves the intent of a different executor, and the repair spares its run", async () => {
        const run = await interrupted("stored", "executor-other");

        await boot();
        const failed = (await reconcileOrphanedRuns(pool, { now: Date.now() + ORPHANED_RUN_GRACE_MS + 1000 }))._unsafeUnwrap();

        expect(failed).toEqual([]);
        expect(await statusOf(run.runId)).toBe("running");
        expect(await workflowOf(run.runId)).toBeNull();
        expect(await intents()).toEqual([{ run_id: run.runId, dispatch_token: run.dispatchToken }]);
    });

    it("M10: keeps an intent whose claim fails, and starts the other runs", async () => {
        const broken = await interrupted("broken");
        const healthy = await interrupted("healthy");
        await pool.query(`CREATE FUNCTION refuse_claim() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'the store does not answer'; END $$`);
        await pool.query(
            `CREATE TRIGGER refuse_claim BEFORE UPDATE ON cortex_runs FOR EACH ROW WHEN (OLD.run_id = '${broken.runId}') EXECUTE FUNCTION refuse_claim()`,
        );

        await boot();
        expect(await workflowOf(healthy.runId)).not.toBeNull();
        expect(await workflowOf(broken.runId)).toBeNull();
        expect(await intents()).toEqual([{ run_id: broken.runId, dispatch_token: broken.dispatchToken }]);

        await pool.query("DROP TRIGGER refuse_claim ON cortex_runs");
        await boot();
        expect(await workflowOf(broken.runId)).not.toBeNull();
        expect(await intents()).toEqual([]);
    });
});
