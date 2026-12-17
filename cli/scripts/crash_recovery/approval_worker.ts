import "../../src/extensions/json.ext.ts";
import {
    createAskGateway,
    createConfiguredAiSdkProvider,
    createLocalRunAuthorizer,
    createPool,
    fixedTurnAgent,
    initCortexState,
    launchDbos,
    makeLocalAuth,
    upsertAnalysis,
    type ThreadAgentResolver,
} from "@inflexa-ai/harness";
import { registerChatTurns } from "@inflexa-ai/harness/app/chat-turn-workflow.js";
import { createNoopLogger } from "@inflexa-ai/harness/lib/console-logger.js";
import { fileIndexScopeMove } from "@inflexa-ai/harness/tasks/file-index-move.js";
import { defineTool } from "@inflexa-ai/harness/tools/define-tool.js";
import { EMPTY_PROJECT_VIEW } from "@inflexa-ai/harness/workspace/project-view.js";
import { err, ok, okAsync } from "neverthrow";
import { z } from "zod";

import { MOCK_LLM_API_KEY } from "./mock_llm.ts";

const ApprovalWorkerArgsSchema = z.object({
    mode: z.enum(["launch", "recover"]),
    pgHost: z.string().min(1),
    pgPort: z.number().int().positive(),
    pgDb: z.string().min(1),
    pgUser: z.string().min(1),
    pgPassword: z.string(),
    pgSslMode: z.literal("disable"),
    llmUrl: z.string().min(1),
    analysisId: z.string().min(1),
    askWaitSeconds: z.number().positive(),
});

// Read worker config from stdin so Postgres credentials never appear in argv / `ps`.
const rawStdin = (await Bun.stdin.text()).trim();
if (rawStdin.length === 0) {
    console.error("missing JSON approval worker config on stdin");
    process.exit(2);
}
const args = JSON.parseWith(rawStdin, ApprovalWorkerArgsSchema);
if (args === null) {
    console.error("invalid JSON approval worker config on stdin");
    process.exit(2);
}

const pool = createPool({
    host: args.pgHost,
    port: String(args.pgPort),
    database: args.pgDb,
    user: args.pgUser,
    password: args.pgPassword,
    sslMode: args.pgSslMode,
});
await initCortexState(pool);

const provider = createConfiguredAiSdkProvider({
    config: {
        kind: "openai-compatible",
        name: "crash-recovery",
        baseURL: args.llmUrl,
        apiKey: MOCK_LLM_API_KEY,
        model: "crash-recovery-model",
    },
});
const askGateway = createAskGateway({ pool });

let guardedCalls = 0;
const guarded = defineTool({
    id: "guarded_action",
    inline: true,
    view: "none",
    describeCall: (input) => `Run ${input.action}`,
    description: "Run an approval-guarded verification action.",
    inputSchema: z.object({ action: z.string(), grantKey: z.string() }),
    approval: (input) => ({
        title: `Approve ${input.action}`,
        command: input.action,
        grantKey: input.grantKey,
        grantScope: "analysis",
    }),
    execute: (input) => {
        guardedCalls += 1;
        return Promise.resolve(ok({ ran: input.action, callNumber: guardedCalls }));
    },
});

const agent = {
    id: "conversation-agent",
    systemPrompt: "Approval recovery verification.",
    model: "crash-recovery-model",
    tools: [guarded],
    maxIterations: 4,
};

const agents: ThreadAgentResolver = {
    forThread: (threadType) =>
        threadType === "conversation"
            ? ok(fixedTurnAgent(agent))
            : err({ type: "unregistered_thread_type", threadType }),
};

const turns = registerChatTurns({
    pool,
    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
    agents,
    provider,
    observer: { provider, model: "crash-recovery-model" },
    usageRecorder: { record: () => okAsync(undefined) },
    askGateway,
    askWaitSeconds: args.askWaitSeconds,
    credentialFor: () => Promise.resolve(makeLocalAuth()),
    moveFileIndexToScope: fileIndexScopeMove({
        pool,
        runAuthorizer: createLocalRunAuthorizer(),
        workflow: () => Promise.reject(new Error("no old file index in approval verification")),
    }),
});

await launchDbos({
    config: {
        dbHost: args.pgHost,
        dbPort: String(args.pgPort),
        dbName: args.pgDb,
        dbUser: args.pgUser,
        dbPassword: args.pgPassword,
        dbSslMode: args.pgSslMode,
        appName: "inflexa-approval-recovery",
        executorId: "local",
        logLevel: "error",
    },
    logger: createNoopLogger(),
});

const session = {
    identity: { user: "local", org: "local" },
    scope: { kind: "analysis" as const, analysisId: args.analysisId, projectId: "proj-crash-recovery-1" },
    auth: makeLocalAuth(),
};

if (args.mode === "launch") {
    (await upsertAnalysis(pool, args.analysisId, null))._unsafeUnwrap();

    // Turn 1: establish a standing `always` grant in `cortex_ask_grants`.
    const t1 = await turns.open(session, {
        analysisId: args.analysisId,
        messageId: "01950000-0000-7000-8000-000000000101",
        threadId: "thread-standing",
        userInput: "standing-setup",
    });
    if (t1.kind !== "started") {
        console.error(`standing-grant setup turn failed to start: ${t1.kind}`);
        process.exit(1);
    }

    let ask1Id: string | null = null;
    const ask1Deadline = Date.now() + 15_000;
    while (Date.now() < ask1Deadline) {
        const pending = await askGateway.pending();
        const found = pending.find((p) => p.threadId === "thread-standing");
        if (found !== undefined) {
            ask1Id = found.id;
            break;
        }
        await Bun.sleep(20);
    }
    if (ask1Id === null) {
        console.error("standing-grant ask never appeared");
        process.exit(1);
    }

    const answerOutcome = await turns.answer(ask1Id, { kind: "always" });
    if (answerOutcome !== "applied") {
        console.error(`standing-grant answer failed: ${answerOutcome}`);
        process.exit(1);
    }
    for await (const _frame of turns.read(t1.turnId)) {
        // Drain turn 1 to completion so the standing grant is fully settled before turn 2.
    }
    console.log(JSON.stringify({ event: "standing_ready", ask1Id, turn1Id: t1.turnId, guardedCalls }));

    // Turn 2: raise a pending approval ask and stay suspended until the parent sends SIGKILL.
    const t2 = await turns.open(session, {
        analysisId: args.analysisId,
        messageId: "01950000-0000-7000-8000-000000000102",
        threadId: "thread-pending",
        userInput: "pending-pause",
    });
    if (t2.kind !== "started") {
        console.error(`pending-pause turn failed to start: ${t2.kind}`);
        process.exit(1);
    }
    console.log(JSON.stringify({ event: "turn2_started", turn2Id: t2.turnId }));
    await Bun.sleep(60_000);
    process.exit(1);
}

// Recovery process: wait for DBOS to recover Turn 2, expire its pending ask, and settle Turn 2,
// then verify Turn 3 reuses the standing grant without pausing.
const expireDeadline = Date.now() + Math.max(15_000, Math.round(args.askWaitSeconds * 1000 * 6));
let pendingAskStatus = "missing";
let turn2WorkflowId: string | null = null;
while (Date.now() < expireDeadline) {
    const { rows } = await pool.query<{ status: string; workflow_id: string | null }>(
        "SELECT status, workflow_id FROM cortex_asks WHERE thread_id = 'thread-pending' LIMIT 1",
    );
    const row = rows[0];
    if (row !== undefined) {
        pendingAskStatus = row.status;
        if (row.workflow_id !== null) turn2WorkflowId = row.workflow_id;
        if (row.status !== "pending") break;
    }
    await Bun.sleep(50);
}

const TERMINAL_DBOS_STATUSES = new Set(["SUCCESS", "ERROR", "CANCELLED", "MAX_RECOVERY_ATTEMPTS_EXCEEDED"]);

let turn2FinalStatus: string | null = null;
if (turn2WorkflowId !== null) {
    const settleDeadline = Date.now() + 15_000;
    while (Date.now() < settleDeadline) {
        const { rows } = await pool.query<{ status: string }>(
            "SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1",
            [turn2WorkflowId],
        );
        const status = rows[0]?.status ?? null;
        turn2FinalStatus = status;
        if (status !== null && TERMINAL_DBOS_STATUSES.has(status)) break;
        await Bun.sleep(50);
    }
}

const remainingPendingAsks = (await askGateway.pending()).filter((p) => p.threadId === "thread-pending").length;

const t3 = await turns.open(session, {
    analysisId: args.analysisId,
    messageId: "01950000-0000-7000-8000-000000000103",
    threadId: "thread-standing-after",
    userInput: "standing-reuse",
});
if (t3.kind !== "started") {
    console.error(`post-restart standing-grant turn failed to start: ${t3.kind}`);
    process.exit(1);
}
for await (const _frame of turns.read(t3.turnId)) {
    // Drain turn 3 to completion.
}

const { rows: t3Asks } = await pool.query<{ status: string; reply: unknown }>(
    "SELECT status, reply FROM cortex_asks WHERE thread_id = 'thread-standing-after'",
);
const { rows: grants } = await pool.query<{ grant_key: string }>(
    "SELECT grant_key FROM cortex_ask_grants WHERE analysis_id = $1 AND grant_key = 'grant:standing' AND user_id = 'local'",
    [args.analysisId],
);

const ReplySchema = z.object({ kind: z.string() });
const parsedReply = ReplySchema.safeParse(t3Asks[0]?.reply);

console.log(
    JSON.stringify({
        event: "approval_done",
        pendingAskStatus,
        remainingPendingAsks,
        standingGrantCount: grants.length,
        standingAskStatus: t3Asks[0]?.status ?? null,
        standingAskReply: parsedReply.success ? parsedReply.data.kind : null,
        guardedCallsInRecovery: guardedCalls,
        turn2FinalStatus,
    }),
);
process.exit(0);
