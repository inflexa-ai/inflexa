import "../../src/extensions/index.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
    insertRun,
    makeLocalAuth,
    queryRun,
    upsertAnalysis,
    upsertPlan,
    type AnalysisPlan,
    type EmbeddingProvider,
    type SandboxClient,
    type SandboxError,
} from "@inflexa-ai/harness";
import type { ExecResult, SandboxRef } from "@inflexa-ai/harness/sandbox/types.js";
import { withTransaction } from "@inflexa-ai/harness/lib/db-result.js";
import { insertRunAgent } from "@inflexa-ai/harness/state/agent-instances.js";
import { ok, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { db } from "../../src/db/primary.ts";
import { insertAnalysis } from "../../src/db/primary_mutation.ts";
import { getAnalysisIntegrity } from "../../src/db/primary_query.ts";
import { Bus } from "../../src/lib/bus.ts";
import { runtimes } from "../../src/lib/container.ts";
import { asStr256 } from "../../src/lib/types.ts";
import { getOrCreateAnchorForCwd } from "../../src/modules/anchor/anchor.ts";
import { resolveHarnessConfig } from "../../src/modules/harness/config.ts";
import { defaultRunTriggerSeams, runSetupOf, triggerAnalysisRun } from "../../src/modules/harness/dev/run.ts";
import { bootHarnessRuntime, type BootSeams, type ResolvedSandboxEngine } from "../../src/modules/harness/runtime.ts";
import { currentUserActor, flushProvenanceAsync, initProvenanceRecording } from "../../src/modules/prov/prov.ts";
import { verifyAnalysisIntegrity } from "../../src/modules/prov/verify.ts";
import { MOCK_LLM_API_KEY } from "./mock_llm.ts";

const WorkerArgsSchema = z.object({
    mode: z.enum(["launch", "recover"]),
    pgHost: z.string().min(1),
    pgPort: z.number().int().positive(),
    pgDb: z.string().min(1),
    pgUser: z.string().min(1),
    pgPassword: z.string(),
    llmUrl: z.string().min(1),
    workspaceBase: z.string().min(1),
    analysisId: z.string().min(1),
    runId: z.string().min(1),
    skillsDir: z.string().min(1),
    waitMs: z.number().int().positive(),
    awaitStartBlock: z.boolean(),
    holdAfterSuccessMs: z.number().int().nonnegative().default(0),
});

// Read worker config from stdin so Postgres credentials never appear in argv / `ps`.
const rawStdin = (await Bun.stdin.text()).trim();
if (rawStdin.length === 0) {
    console.error("missing JSON worker config on stdin");
    process.exit(2);
}
const parsedArgs = JSON.parseWith(rawStdin, WorkerArgsSchema);
if (parsedArgs === null) {
    console.error("invalid JSON worker config on stdin");
    process.exit(2);
}

const PROJECT_ID = "proj-crash-recovery-1";
const ANALYSIS_SLUG = "crash-recovery-analysis";

function createDeterministicSandbox(analysisRoot: string, analysisId: string, runId: string): SandboxClient {
    return {
        toolchainSource: "image",
        resourceLimits: { maxCpu: 2, maxMemoryGb: 4, maxGpuCount: 0 },
        createSandbox(_session, _spec, identity): ResultAsync<SandboxRef, SandboxError> {
            return okAsync({
                sandboxId: identity.sandboxId,
                host: "127.0.0.1",
                port: 1,
                backend: "docker",
                execToken: "crash-recovery-token",
            });
        },
        exec(_ref, request, _emit, _deadline, execId): Promise<ExecResult> {
            const cmd = request.command.join(" ");
            const writes: { path: string; layers: string[] }[] = [];
            const reads: { path: string; layers: string[] }[] = [];
            if (cmd.includes("scripts/step_a.py")) {
                const outRel = `runs/${runId}/step-a/work/output/a.csv`;
                const outAbs = join(analysisRoot, outRel);
                mkdirSync(dirname(outAbs), { recursive: true });
                writeFileSync(outAbs, "gene,log2fc\nTP53,2.5\nBRCA1,-1.8\n");
                reads.push({ path: `/${analysisId}/runs/${runId}/step-a/work/scripts/step_a.py`, layers: ["python"] });
                writes.push({ path: `/${analysisId}/${outRel}`, layers: ["python"] });
            } else if (cmd.includes("scripts/step_b.py")) {
                const inRel = `runs/${runId}/step-a/work/output/a.csv`;
                const outRel = `runs/${runId}/step-b/work/output/b.csv`;
                const outAbs = join(analysisRoot, outRel);
                mkdirSync(dirname(outAbs), { recursive: true });
                writeFileSync(outAbs, "gene,status\nTP53,up\nBRCA1,down\n");
                reads.push({ path: `/${analysisId}/runs/${runId}/step-b/work/scripts/step_b.py`, layers: ["python"] });
                reads.push({ path: `/${analysisId}/${inRel}`, layers: ["python"] });
                writes.push({ path: `/${analysisId}/${outRel}`, layers: ["python"] });
            }
            return Promise.resolve({
                execId: execId ?? "exec-crash-recovery",
                exitCode: 0,
                stdout: `ran: ${cmd}\n`,
                stderr: "",
                durationMs: 42,
                timedOut: false,
                provenance: { disabled: false, reads, writes, deletes: [] },
            });
        },
        isAlive: () => Promise.resolve({ alive: true, oomKilled: false }),
        isAliveById: () => Promise.resolve({ alive: true, oomKilled: false }),
        teardown: () => Promise.resolve(),
        teardownById: () => Promise.resolve(),
        listManagedSandboxes: () => Promise.resolve([]),
    };
}

const fakeEmbedding: EmbeddingProvider = {
    dimensions: 3,
    embed: (texts) => okAsync(texts.map(() => [0.1, 0.2, 0.3])),
};

const fakeEngine: ResolvedSandboxEngine = {
    runtime: runtimes.docker,
    socketPath: undefined,
    detected: { executor: { kind: "vm", bindOwnership: "host-preserved" }, ociRuntime: undefined, podmanVersion: undefined },
};

const plan: AnalysisPlan = {
    analytical_narrative: "Two-step SIGKILL recovery verification",
    created_at: "2026-01-01T00:00:00Z",
    request: "Run step-a then step-b",
    steps: [
        {
            id: "step-a",
            name: "Step A",
            track: "T1",
            step_type: "analysis",
            question: "Produce a.csv",
            acceptance_criteria: ["output/a.csv written"],
            depends_on: [],
            agent: "analyst",
            status: "pending",
            maxSteps: 10,
        },
        {
            id: "step-b",
            name: "Step B",
            track: "T1",
            step_type: "analysis",
            question: "Read a.csv and produce b.csv",
            acceptance_criteria: ["output/b.csv written"],
            depends_on: ["step-a"],
            agent: "analyst",
            status: "pending",
            maxSteps: 10,
        },
    ],
};

initProvenanceRecording();
db()._unsafeUnwrap();

const anchorRoot = join(parsedArgs.workspaceBase, "anchor");
mkdirSync(anchorRoot, { recursive: true });
const analysisRoot = join(anchorRoot, ".inflexa", "analyses", ANALYSIS_SLUG);
mkdirSync(analysisRoot, { recursive: true });

if (parsedArgs.mode === "launch") {
    const now = Date.now();
    const anchor = (await getOrCreateAnchorForCwd(anchorRoot))._unsafeUnwrap();
    insertAnalysis(
        {
            id: parsedArgs.analysisId,
            createdAt: now,
            updatedAt: now,
            name: asStr256("Crash Recovery Verification"),
            slug: ANALYSIS_SLUG,
            anchorId: anchor.id,
        },
        { type: "folder", newProjectId: PROJECT_ID },
    )._unsafeUnwrap();
    Bus.emit("inflexa", { type: "prov.analysis_created", analysisId: parsedArgs.analysisId, actor: currentUserActor() });
    await flushProvenanceAsync();
}

const bootOverrides: Partial<BootSeams> = {
    resolveSandboxEngine: () => Promise.resolve(ok(fakeEngine)),
    ensurePostgres: () =>
        Promise.resolve(
            ok({
                host: parsedArgs.pgHost,
                port: parsedArgs.pgPort,
                database: parsedArgs.pgDb,
                user: parsedArgs.pgUser,
                password: parsedArgs.pgPassword,
            }),
        ),
    createSandbox: () => createDeterministicSandbox(analysisRoot, parsedArgs.analysisId, parsedArgs.runId),
    readModelApiKey: () => ok(MOCK_LLM_API_KEY),
    probeContextWindow: () => Promise.resolve({ type: "unknown" }),
    resolveEmbedding: () => ok(fakeEmbedding),
    probeEmbedding: () => Promise.resolve(ok(undefined)),
};

const booted = (
    await bootHarnessRuntime({
        seams: bootOverrides,
        config: {
            skillsDir: parsedArgs.skillsDir,
            model: "crash-recovery-model",
            sandboxImage: "crash-recovery:local",
            resourcePolicy: resolveHarnessConfig().resourcePolicy,
        },
        connection: {
            mode: "direct",
            provider: "openai",
            protocol: "openai-compatible",
            baseURL: parsedArgs.llmUrl,
            agents: {
                conversation: "crash-recovery-model",
                sandbox: "crash-recovery-model",
                observer: "crash-recovery-model",
            },
        },
    })
)._unsafeUnwrap();

/** Whether the parent holds its `SHARE` lock on the workflow table, thus no workflow of this process can start. */
async function workflowStartsBlocked(): Promise<boolean> {
    const { rows } = await booted.pool.query(
        "SELECT 1 FROM pg_locks WHERE relation = 'dbos.workflow_status'::regclass AND mode = 'ShareLock' AND granted",
    );
    return rows.length > 0;
}

if (parsedArgs.mode === "launch") {
    (await upsertAnalysis(booted.pool, parsedArgs.analysisId, null))._unsafeUnwrap();
    (await upsertPlan(booted.pool, { planId: "pln-00000001", analysisId: parsedArgs.analysisId, plan }))._unsafeUnwrap();
    const setup = await runSetupOf(booted.runTriggerDeps, parsedArgs.analysisId, plan);
    const baseTriggerOpts = defaultRunTriggerSeams(booted.runTriggerDeps);
    const triggerOpts = {
        ...baseTriggerOpts,
        newRunId: () => parsedArgs.runId,
        insertRun: (input: Parameters<typeof baseTriggerOpts.insertRun>[0]) =>
            withTransaction(booted.pool, "crashRecovery.reserveRun", (client) =>
                insertRun(client, input).andThen(() =>
                    insertRunAgent(client, { runId: input.runId, analysisId: input.analysisId, userId: "local" }).map(() => undefined),
                ),
            ),
        launch: async (...args: Parameters<typeof baseTriggerOpts.launch>) => {
            while (parsedArgs.awaitStartBlock && !(await workflowStartsBlocked())) await Bun.sleep(10);
            return baseTriggerOpts.launch(...args);
        },
    };
    const triggered = (
        await triggerAnalysisRun(triggerOpts, {
            auth: makeLocalAuth(),
            analysisId: parsedArgs.analysisId,
            projectId: PROJECT_ID,
            planId: "pln-00000001",
            planSummary: "Two-step SIGKILL recovery verification",
            plan,
            setup,
        })
    )._unsafeUnwrap();
    console.log(JSON.stringify({ event: "triggered", triggered }));
}

const deadline = Date.now() + parsedArgs.waitMs;
let finalStatus = "running";
let dbosError: string | null = null;
while (Date.now() < deadline) {
    const row = (await queryRun(booted.pool, parsedArgs.runId))._unsafeUnwrap();
    const wf = await booted.pool.query<{ status: string; error: string | null }>(
        "SELECT status, error FROM dbos.workflow_status WHERE workflow_uuid = $1",
        [parsedArgs.runId],
    );
    const wfRow = wf.rows[0];
    if (wfRow && (wfRow.status === "ERROR" || wfRow.status === "CANCELLED" || wfRow.status === "MAX_RECOVERY_ATTEMPTS_EXCEEDED")) {
        finalStatus = `wedged:${wfRow.status}`;
        dbosError = wfRow.error;
        break;
    }
    if (row && row.status !== "running" && (wfRow === undefined || wfRow.status === "SUCCESS")) {
        finalStatus = row.status;
        break;
    }
    if (wfRow?.status === "SUCCESS" && row?.status === "running") {
        // Re-read once so a concurrent persist-final-status commit is not misclassified as wedged.
        const recheck = (await queryRun(booted.pool, parsedArgs.runId))._unsafeUnwrap();
        if (recheck && recheck.status !== "running") {
            finalStatus = recheck.status;
        } else {
            finalStatus = "wedged:SUCCESS";
        }
        break;
    }
    await Bun.sleep(50);
}

if (parsedArgs.holdAfterSuccessMs > 0 && finalStatus !== "running") {
    // Keep launch child alive without an explicit shutdown flush so parent's poll delivers SIGKILL on workflow SUCCESS.
    await Bun.sleep(parsedArgs.holdAfterSuccessMs);
}

await flushProvenanceAsync();
const integrity = getAnalysisIntegrity(parsedArgs.analysisId)._unsafeUnwrap();
const verify = await verifyAnalysisIntegrity(parsedArgs.analysisId);
const integrityDetail = verify !== null && "detail" in verify ? verify.detail : null;

console.log(
    JSON.stringify({
        event: "done",
        mode: parsedArgs.mode,
        runId: parsedArgs.runId,
        finalStatus,
        dbosError,
        integrityStatus: verify?.status ?? "missing",
        integrityDetail,
        integrityValid: verify?.status === "valid",
        provenance: integrity?.provenance ?? null,
    }),
);
process.exit(0);
