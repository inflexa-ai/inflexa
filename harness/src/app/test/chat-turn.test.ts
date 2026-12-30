import { randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { fixedTurnAgent } from "../../agents/turn-agent.js";
import { textOf } from "../../lib/unknown-text.js";
import { referencedToolOutput } from "../../lib/test/text-shapes.js";
import { APICallError, type LanguageModelV4CallOptions, type LanguageModelV4Message } from "@ai-sdk/provider";
import type { ModelMessage, ToolResultPart } from "ai";
import { err, errAsync, ok, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withTransaction, type Connectable } from "../../lib/db-result.js";
import type { Querier } from "../../state/db.js";
import { z } from "zod";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { forSubAgent, type Scope } from "../../auth/types.js";
import type { ChatFrame } from "../../contracts/chat-events.js";
import { toChatFrame } from "../../contracts/chat-frame.js";
import { createNoopUsageRecorder } from "../../billing/noop-usage-recorder.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { EMPTY_PROJECT_VIEW, type ProjectView } from "../../workspace/project-view.js";
import type { LlmUsageRecord, UsageRecorder } from "../../billing/usage-recorder.js";
import type { CompactionRules, ObserverModel } from "../../loop/compaction.js";
import { runLoop } from "../../loop/run-loop.js";
import type { AgentDefinition, EmitFn } from "../../loop/types.js";
import {
    compactionMarkerOf,
    contextRecordMessage,
    contextRecordOf,
    isInterruptedMessage,
    turnStartOf,
    withRequestInputTokens,
} from "../../memory/ai-sdk-message-storage.js";
import { storedMessagesToChat } from "../../memory/conversation-display-replay.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { archiveThreadRow } from "../../memory/__fixtures__/archive-thread.js";
import { conversationRecordTurn, createThreadHistory, type StoredMessage } from "../../memory/thread-history.js";
import { STOPPED_TOOL_RESULT } from "../../memory/tool-call-integrity.js";
import { deriveThreadTitle } from "../../memory/derive-thread-title.js";
import { createPostgresMemory } from "../../memory/postgres-memory.js";
import { findQuotedUserTurn } from "../../memory/postgres-store.js";
import { presentAt, presentFind, presentFirst, presentLast } from "../../lib/present.js";
import { ResultError, unwrapOrThrow } from "../../lib/result.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { ChatProvider, ChatUsage } from "../../providers/types.js";
import type { ThreadAgentResolver } from "../../runtime/assemble.js";
import { insertRun, seedStepExecutions, updateRunStatus } from "../../state/index.js";
import { insertRunAgent } from "../../state/agent-instances.js";
import { createToolOutputStore } from "../../state/tool-outputs.js";
import type { ActSession, SessionProvenanceEvent } from "../../provenance/seam.js";
import { callTools, reasoning, reply, scriptedModel, text, toolCall, type ScriptedModel, type ScriptedReply, type ScriptStep } from "../../testing.js";
import { defineTool, type Tool } from "../../tools/define-tool.js";
import { viewCode, viewFields, viewJson, viewText } from "../../tools/tool-view.js";
import { createRememberTool } from "../../tools/memory/remember.js";
import { createReadToolOutputTool } from "../../tools/read-tool-output.js";
import { pauseReasonOf } from "../../workflows/pause.js";
import { OUTPUT_LIMIT_REASON, prepareChatTurn, readTurnContext, type RunChatTurnDeps } from "../chat-turn.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { inProcessChatTurns, openInProcessTurn, runInProcessTurn, type InProcessTurnParams } from "../in-process-turn.js";

/** The tool-result parts of a stored tool message, or a failed test on any other message. */
function toolResultParts(message: ModelMessage): ToolResultPart[] {
    if (message.role !== "tool") throw new Error("expected a tool message");
    return message.content.flatMap((part) => (part.type === "tool-result" ? [part] : []));
}

const ANALYSIS_A = "analysis-a";
/** The person of each turn of a test: the owner of each thread that a test makes. */
const PERSON = {
    identity: { user: "user-001", org: "org-1" },
    scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "project-1" },
    auth: makeLocalAuth(),
} as const;

/** The view of a person who reads no project file and no other analysis. */
const NO_VIEW = (): Promise<ProjectView> => Promise.resolve(EMPTY_PROJECT_VIEW);

/** The turn params of the conversation suites: one analysis-scoped thread, no emit, and an unlatched signal. */
function turnParams(threadId: string, overrides: Partial<InProcessTurnParams> = {}): InProcessTurnParams {
    return {
        analysisId: ANALYSIS_A,
        threadId,
        userInput: "compare the two groups",
        session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId } }),
        emit: () => {},
        signal: new AbortController().signal,
        ...overrides,
    };
}
const ANALYSIS_B = "analysis-b";

/** The pool of the test, whose first insert of a message that `fails` selects does not land. */
function poolFailingOnce(fails: (values: readonly unknown[]) => boolean): { readonly pool: typeof pool; readonly failed: () => boolean } {
    let failed = false;
    const failingOnce = new Proxy(pool, {
        get(target, prop, receiver) {
            if (prop !== "connect") {
                const value: unknown = Reflect.get(target, prop, receiver);
                if (typeof value === "function") {
                    const fn: CallableFunction = value;
                    return fn.bind(target);
                }
                return value;
            }
            return async () => {
                const client = await target.connect();
                return new Proxy(client, {
                    get(inner, key, innerReceiver) {
                        if (key === "query") {
                            return (sql: string, values?: unknown[]) => {
                                if (!failed && sql.includes("INSERT INTO messages") && fails(values ?? [])) {
                                    failed = true;
                                    return Promise.reject(new Error("simulated insert failure"));
                                }
                                return inner.query(sql, values);
                            };
                        }
                        const value: unknown = Reflect.get(inner, key, innerReceiver);
                        if (typeof value === "function") {
                            const fn: CallableFunction = value;
                            return fn.bind(inner);
                        }
                        return value;
                    },
                });
            };
        },
    });
    return { pool: failingOnce, failed: () => failed };
}

/** An observer that the turns of these tests never call: its script has no reply, thus a call fails the turn. */
const NO_OBSERVER: ObserverModel = { provider: scriptedModel([]).provider, model: "small-test" };

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("chat-turn"));
});

afterEach(async () => {
    await drop();
});

type TurnEvent = Parameters<EmitFn>[0];

/** The ids that the `message-start` events of a turn name, by role, in the order of the stream. */
function announcedIds(events: readonly TurnEvent[]): { user: string[]; assistant: string[] } {
    const ids = (role: "user" | "assistant") => events.flatMap((event) => (event.type === "message-start" && event.role === role ? [event.messageId] : []));
    return { user: ids("user"), assistant: ids("assistant") };
}

/** Flatten a message's content to a searchable string. */
function contentText(content: unknown): string {
    if (typeof content === "string") return content;
    if (isUnknownArray(content)) {
        return content.map((b) => textOf(parseUnknownRecord(b)?.text)).join("\n");
    }
    return "";
}

describe("prepareChatTurn", () => {
    it("returns not_found when the thread is owned by a different analysis", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t1", analysisId: ANALYSIS_B, title: "Owned by B" }))._unsafeUnwrap();

        const result = await prepareChatTurn({ pool, resolveProjectView: NO_VIEW }, { analysisId: ANALYSIS_A, threadId: "t1", userInput: "hello" }, PERSON);

        expect(result.kind).toBe("not_found");
        // Ownership untouched — the foreign thread still belongs to B.
        const still = (await store.getThread("t1"))._unsafeUnwrap();
        if (still === null) throw new Error("the thread row is absent");
        expect(still.analysisId).toBe(ANALYSIS_B);
    });

    it("creates the thread with a derived title and returns ok with history + new input", async () => {
        const store = createThreadStore(pool);
        const history = createThreadHistory(pool);

        // Seed one prior turn so it must appear in the assembled window.
        (
            await history.appendTurn("t-new", {
                modelMessages: [
                    { role: "user", content: "earlier question about PCA" },
                    { role: "assistant", content: "earlier answer" },
                ],
                displayMessages: [],
            })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            {
                analysisId: ANALYSIS_A,
                threadId: "t-new",
                userInput: "run a differential expression analysis please",
            },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");

        // Thread row created with a derived title.
        const created = (await store.getThread("t-new"))._unsafeUnwrap();
        expect(created).not.toBeNull();
        if (created === null) throw new Error("the thread row is absent");
        expect(created.analysisId).toBe(ANALYSIS_A);
        expect(created.title).toBe(deriveThreadTitle("run a differential expression analysis please"));

        // userMessage carries the new input.
        expect(contentText(result.userMessage.content)).toContain("run a differential expression analysis please");

        // The history holds the prior turn, and the context records follow the new user input.
        expect(result.history.map((m) => contentText(m.content))).toEqual(["earlier question about PCA", "earlier answer"]);
        const records = result.contextRecords.map((m) => contentText(m.content)).join("\n");
        expect(records).not.toContain("[Run Activity]");
        expect(records).toContain("[Analysis memory]");
        expect(result.contextRecords.map((record) => contextRecordOf(record)?.kind)).toEqual(["project-map", "memory-card"]);
    });

    it("tells a new conversation what a person pinned in another analysis of the project, and tells no planner and no report", async () => {
        const memory = createPostgresMemory({ pool });
        const written = (
            await memory.write({
                scope: { kind: "analysis", analysisId: ANALYSIS_B },
                draft: { kind: "entry", type: "finding", text: "MX1 rises 4-fold in treated cells.", verdict: "supported", confidence: "high" },
                author: { kind: "agent", id: "conversation-agent" },
            })
        )._unsafeUnwrap();
        if (!written.accepted) throw new Error(written.reason);
        const findingId = presentFirst(written.entryIds);
        const sibling = { analysisId: ANALYSIS_B, name: "Pilot cohort", output: null, outputsProtected: false };
        const deps = {
            pool,
            resolveProjectView: () => Promise.resolve({ ...EMPTY_PROJECT_VIEW, siblings: [sibling] }),
            listPinnedFindings: () => okAsync([{ analysisId: ANALYSIS_B, findingId }]),
        };

        const result = await prepareChatTurn(deps, { analysisId: ANALYSIS_A, threadId: "t-pins", userInput: "what do we know?" }, PERSON);

        if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
        expect(result.contextRecords.map((record) => contextRecordOf(record)?.kind)).toEqual(["project-map", "pinned-findings", "memory-card"]);
        expect(contentText(presentAt(result.contextRecords, 1).content)).toContain(
            `- analysis /${ANALYSIS_B} "Pilot cohort", finding ${findingId}, supported: MX1 rises 4-fold in treated cells.`,
        );
        for (const threadType of ["planner", "report"] as const) {
            expect((await readTurnContext(deps, PERSON, { threadId: `t-${threadType}`, threadType })).pinnedFindingsContext).toBeUndefined();
        }
    });

    it("loads a stored thread with an analysis-context record, and adds no record of that kind", async () => {
        await pool.query(
            `INSERT INTO cortex_analysis_state (analysis_id, status, context, created_at, updated_at)
             VALUES ($1, 'active', 'Compare tumor and normal.', $2, $2)`,
            [ANALYSIS_A, "2026-01-01T00:00:00.000Z"],
        );
        const stored = contextRecordMessage("analysis-context", "[Analysis Context]\nFind the markers.");
        (
            await createThreadHistory(pool).appendTurn("t-context", {
                modelMessages: [{ role: "user", content: "earlier question" }, stored, { role: "assistant", content: "earlier answer" }],
                displayMessages: [],
            })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-context", userInput: "and now?" },
            PERSON,
        );

        if (result.kind !== "ok") throw new Error(`expected ok, got ${result.kind}`);
        const record = presentAt(result.history, 1);
        expect(contentText(record.content)).toBe("[Analysis Context]\nFind the markers.");
        expect(contextRecordOf(record)).toEqual(contextRecordOf(stored));
        expect(contextRecordOf(record)?.kind).toBe("analysis-context");
        expect(result.contextRecords.map((message) => contextRecordOf(message)?.kind)).toEqual(["project-map", "memory-card"]);
    });

    it("leaves an existing non-empty title unchanged", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t-titled", analysisId: ANALYSIS_A, title: "My Existing Title" }))._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            {
                analysisId: ANALYSIS_A,
                threadId: "t-titled",
                userInput: "a brand new message that would derive a different title",
            },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        const after = (await store.getThread("t-titled"))._unsafeUnwrap();
        if (after === null) throw new Error("the thread row is absent");
        expect(after.title).toBe("My Existing Title");
    });

    it("keeps an empty title that a person set", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t-cleared", analysisId: ANALYSIS_A, title: "Old title" }))._unsafeUnwrap();
        (await store.updateTitle("t-cleared", ""))._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-cleared", userInput: "compare the two batches" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        const cleared = (await store.getThread("t-cleared"))._unsafeUnwrap();
        if (cleared === null) throw new Error("the thread row is absent");
        expect(cleared.title).toBe("");
    });

    it("lists the run agents of the running runs in the roster, with their step counts, and gives no run activity", async () => {
        const runId = "3f9a1c2e-0000-4000-8000-00000000c0de";
        (await insertRun(pool, { runId, analysisId: ANALYSIS_A, threadId: "other-thread", workflowName: "executeAnalysis" }))._unsafeUnwrap();
        (await insertRun(pool, { runId: "4b0a2d3f-0000-4000-8000-00000000dead", analysisId: ANALYSIS_A, workflowName: "executeAnalysis" }))._unsafeUnwrap();
        (await updateRunStatus(pool, "4b0a2d3f-0000-4000-8000-00000000dead", "failed"))._unsafeUnwrap();
        for (const [id, analysisId] of [
            [runId, ANALYSIS_A],
            ["4b0a2d3f-0000-4000-8000-00000000dead", ANALYSIS_A],
        ] as const)
            unwrapOrThrow(await withTransaction(pool, "test.runAgent", (client) => insertRunAgent(client, { runId: id, analysisId, userId: "user-001" })));
        unwrapOrThrow(
            await seedStepExecutions(
                pool,
                ["S1", "S2", "S3"].map((stepId, wave) => ({ runId, stepId, analysisId: ANALYSIS_A, wave, agentId: "analyst" })),
            ),
        );
        await pool.query("UPDATE cortex_step_executions SET status = 'completed' WHERE run_id = $1 AND step_id = 'S1'", [runId]);

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "current-thread", userInput: "status?" },
            PERSON,
        );
        if (result.kind !== "ok") throw new Error("unreachable");

        const joined = result.contextRecords.map((message) => contentText(message.content)).join("\n");
        expect(joined).toContain(`- run-3f9a1c2e: run ${runId}, working, 1 of 3 steps`);
        // A run that ended and that the thread does not follow is not in the roster.
        expect(joined).not.toContain("run-4b0a2d3f");
        expect(joined).not.toContain("[Run Activity]");
        expect(result.contextRecords.map((record) => contextRecordOf(record)?.kind)).toEqual(["project-map", "agent-roster", "memory-card"]);
    });

    it("carries the stored conversation type on an existing thread", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t-conv", analysisId: ANALYSIS_A, title: "A conversation" }))._unsafeUnwrap();

        const result = await prepareChatTurn({ pool, resolveProjectView: NO_VIEW }, { analysisId: ANALYSIS_A, threadId: "t-conv", userInput: "hello" }, PERSON);

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");
        expect(result.threadType).toBe("conversation");
    });

    it("carries the conversation type on a first-turn thread it creates", async () => {
        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-first", userInput: "hello" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");
        expect(result.threadType).toBe("conversation");

        // The created row matches the surfaced type.
        const created = (await createThreadStore(pool).getThread("t-first"))._unsafeUnwrap();
        if (created === null) throw new Error("the thread row is absent");
        expect(created.threadType).toBe("conversation");
    });

    it("carries the stored report type on a report thread", async () => {
        // No production path creates a report thread yet — write one directly.
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: "t-report", analysisId: ANALYSIS_A, title: "A report", type: "report" })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-report", userInput: "hello" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");
        expect(result.threadType).toBe("report");
    });

    it("assembles no memory record on a report thread", async () => {
        (
            await createPostgresMemory({ pool }).write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "constraint", text: "Find the driver genes." },
                author: { kind: "person", id: "user-001" },
            })
        )._unsafeUnwrap();
        (
            await createThreadStore(pool).createThread({
                userId: "user-001",
                threadId: "t-report-tail",
                analysisId: ANALYSIS_A,
                title: "A report",
                type: "report",
            })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-report-tail", userInput: "draft the summary" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");

        const joined = result.contextRecords.map((message) => contentText(message.content)).join("\n");
        expect(joined).not.toContain("[Analysis memory]");
        expect(joined).not.toContain("Find the driver genes.");
        expect(joined).not.toContain("[Run Activity]");
        expect(contentText(result.userMessage.content)).toBe("draft the summary");
    });

    it("emits one create-session event when it writes a new conversation thread", async () => {
        const events: SessionProvenanceEvent[] = [];
        const sessions: ActSession[] = [];

        const result = await prepareChatTurn(
            {
                pool,
                resolveProjectView: NO_VIEW,
                provenance: {
                    emitSessionEvent: (event, session) => {
                        events.push(event);
                        sessions.push(session);
                    },
                },
            },
            { analysisId: ANALYSIS_A, threadId: "t-observed", userInput: "hello" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        expect(events).toEqual([{ type: "create-session", analysisId: ANALYSIS_A, threadId: "t-observed", sessionKind: "conversation" }]);
        expect(sessions).toEqual([PERSON]);
    });

    it("emits nothing when another open makes the thread between its read and its insert", async () => {
        const events: SessionProvenanceEvent[] = [];
        const make = { userId: PERSON.identity.user, threadId: "t-raced", analysisId: ANALYSIS_A, title: "First" };
        const raced: Querier & Connectable = {
            query: async (textOrConfig, values) => {
                const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
                if (text.includes("INSERT INTO cortex_analysis_threads")) (await createThreadStore(pool).createThread(make))._unsafeUnwrap();
                return await pool.query(textOrConfig, values);
            },
            connect: () => pool.connect(),
        };

        const result = await prepareChatTurn(
            { pool: raced, resolveProjectView: NO_VIEW, provenance: { emitSessionEvent: (event) => events.push(event) } },
            { analysisId: ANALYSIS_A, threadId: "t-raced", userInput: "hello" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        expect(events).toEqual([]);
    });

    it("emits nothing on a turn over a thread that the store already holds", async () => {
        const events: SessionProvenanceEvent[] = [];
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: "t-already", analysisId: ANALYSIS_A, title: "Already here" })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW, provenance: { emitSessionEvent: (event) => events.push(event) } },
            { analysisId: ANALYSIS_A, threadId: "t-already", userInput: "hello again" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        expect(events).toEqual([]);
    });

    it("gives not_found for an archived thread of the same analysis, and writes nothing into it", async () => {
        const events: SessionProvenanceEvent[] = [];
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t-archived", analysisId: ANALYSIS_A, title: "A report", type: "report" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "t-archived");

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW, provenance: { emitSessionEvent: (event) => events.push(event) } },
            { analysisId: ANALYSIS_A, threadId: "t-archived", userInput: "hello again" },
            PERSON,
        );

        expect(result).toEqual({ kind: "not_found" });
        expect(events).toEqual([]);
        expect((await store.getThread("t-archived"))._unsafeUnwrap()).toBeNull();
        const { rows } = await pool.query<{ analysis_id: string; deleted_at: Date | null }>(
            "SELECT analysis_id, deleted_at FROM cortex_analysis_threads WHERE thread_id = $1",
            ["t-archived"],
        );
        expect(rows.map((row) => [row.analysis_id, row.deleted_at !== null])).toEqual([[ANALYSIS_A, true]]);
        expect((await createThreadHistory(pool).loadAll("t-archived"))._unsafeUnwrap().flat()).toEqual([]);
    });

    it("gives not_found for an archived thread of a different analysis, and writes nothing into it", async () => {
        const events: SessionProvenanceEvent[] = [];
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: "t-archived-b", analysisId: ANALYSIS_B, title: "Owned by B" }))._unsafeUnwrap();
        await archiveThreadRow(pool, "t-archived-b");

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW, provenance: { emitSessionEvent: (event) => events.push(event) } },
            { analysisId: ANALYSIS_A, threadId: "t-archived-b", userInput: "hello" },
            PERSON,
        );

        expect(result).toEqual({ kind: "not_found" });
        expect(events).toEqual([]);
        const { rows } = await pool.query<{ analysis_id: string; deleted_at: Date | null }>(
            "SELECT analysis_id, deleted_at FROM cortex_analysis_threads WHERE thread_id = $1",
            ["t-archived-b"],
        );
        expect(rows.map((row) => [row.analysis_id, row.deleted_at !== null])).toEqual([[ANALYSIS_B, true]]);
        expect((await createThreadHistory(pool).loadAll("t-archived-b"))._unsafeUnwrap().flat()).toEqual([]);
    });

    it("rejects when the make of an absent thread fails", async () => {
        const insertFailing: Querier & Connectable = {
            query: (textOrConfig, values) => {
                const text = typeof textOrConfig === "string" ? textOrConfig : textOrConfig.text;
                if (text.includes("INSERT INTO cortex_analysis_threads")) return Promise.reject(new Error("insert unavailable"));
                return pool.query(textOrConfig, values);
            },
            connect: () => pool.connect(),
        };

        const rejection = await prepareChatTurn(
            { pool: insertFailing, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-no-insert", userInput: "hello" },
            PERSON,
        ).then(
            () => null,
            (cause: unknown) => cause,
        );

        if (!(rejection instanceof ResultError)) throw new Error("the preparation did not reject with the failure of the make");
        expect(rejection.value).toMatchObject({ type: "mutation_failed", op: "thread-store.createThread.insert" });
        expect((await createThreadStore(pool).getThread("t-no-insert"))._unsafeUnwrap()).toBeNull();
    });

    it("emits nothing for a thread that another analysis owns", async () => {
        const events: SessionProvenanceEvent[] = [];
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: "t-foreign", analysisId: ANALYSIS_B, title: "Owned by B" })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW, provenance: { emitSessionEvent: (event) => events.push(event) } },
            { analysisId: ANALYSIS_A, threadId: "t-foreign", userInput: "hello" },
            PERSON,
        );

        expect(result.kind).toBe("not_found");
        expect(events).toEqual([]);
    });

    it("assembles the memory card on a conversation thread", async () => {
        (
            await createPostgresMemory({ pool }).write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "constraint", text: "Find the driver genes." },
                author: { kind: "person", id: "user-001" },
            })
        )._unsafeUnwrap();
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: "t-conv-tail", analysisId: ANALYSIS_A, title: "A conversation" })
        )._unsafeUnwrap();

        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-conv-tail", userInput: "draft the summary" },
            PERSON,
        );

        expect(result.kind).toBe("ok");
        if (result.kind !== "ok") throw new Error("unreachable");

        const joined = result.contextRecords.map((message) => contentText(message.content)).join("\n");
        expect(joined).toContain("[Analysis memory]");
        expect(joined).toContain("Find the driver genes.");
    });
});

// --- the run of a turn -------------------------------------------------------

/** A failure of the model endpoint with an HTTP status, as the AI SDK throws it. */
function apiFailure(statusCode: number, message: string): APICallError {
    return new APICallError({ message, url: "https://models.example/v1/messages", requestBodyValues: {}, statusCode });
}

function abortError(): DOMException {
    return new DOMException("The operation was aborted.", "AbortError");
}

/** The system message of a request. */
function systemOf(call: LanguageModelV4CallOptions): Extract<LanguageModelV4Message, { role: "system" }> {
    const system = presentFirst(call.prompt);
    if (system.role !== "system") throw new Error("the request starts with no system message");
    return system;
}

/** The cache directive on the system prompt of a request. */
function systemDirective(call: LanguageModelV4CallOptions): unknown {
    return systemOf(call).providerOptions?.["anthropic"]?.["cacheControl"];
}

/** The messages of a request after its system prompt, with the role, the text, and the options that the marker readers take. */
function sentMessages(call: LanguageModelV4CallOptions): ModelMessage[] {
    return call.prompt.flatMap((message): ModelMessage[] => {
        const { providerOptions } = message;
        switch (message.role) {
            case "system":
                return [];
            case "user":
                return [{ role: "user", content: contentText(message.content), providerOptions }];
            case "assistant":
                return [{ role: "assistant", content: contentText(message.content), providerOptions }];
            case "tool":
                return [{ role: "tool", content: [], providerOptions }];
        }
    });
}

describe("the person of the thread that a turn opens", () => {
    it("gives a thread that the open makes the person of the session", async () => {
        const result = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-person", userInput: "hello" },
            { ...PERSON, identity: { user: "u1", org: "org-1" } },
        );

        expect(result.kind).toBe("ok");
        expect((await createThreadStore(pool).getThread("t-person"))._unsafeUnwrap()?.userId).toBe("u1");
    });

    it("refuses a turn of a second person, and keeps the person of the thread", async () => {
        await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-two", userInput: "hello" },
            { ...PERSON, identity: { user: "u1", org: "org-1" } },
        );

        const second = await prepareChatTurn(
            { pool, resolveProjectView: NO_VIEW },
            { analysisId: ANALYSIS_A, threadId: "t-two", userInput: "and then" },
            { ...PERSON, identity: { user: "u2", org: "org-1" } },
        );

        expect(second.kind).toBe("not_thread_owner");
        expect((await createThreadStore(pool).getThread("t-two"))._unsafeUnwrap()?.userId).toBe("u1");
    });

    it("takes the person of a turn in process from the identity of its session", async () => {
        const agent: AgentDefinition = {
            id: "conversation-agent",
            systemPrompt: "You are the test conversation agent.",
            model: "claude-test",
            tools: [],
            maxIterations: 4,
        };
        const resolver: ThreadAgentResolver = { forThread: () => ok(fixedTurnAgent(agent)) };
        const model = scriptedModel([reply([text("done")], "stop")]);

        await runInProcessTurn(
            {
                pool,
                resolveProjectView: NO_VIEW,
                readAccess: refusingReadAccess,
                agents: resolver,
                provider: model.provider,
                observer: NO_OBSERVER,
                usageRecorder: createNoopUsageRecorder(),
            },
            turnParams("t-in-process", {
                session: makeSession({ user: "u-session", scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: "t-in-process" } }),
            }),
        );

        expect((await createThreadStore(pool).getThread("t-in-process"))._unsafeUnwrap()?.userId).toBe("u-session");
    });
});

describe("the run of a chat turn", () => {
    const THREAD = "t-turn";

    function echoTool(): Tool {
        return defineTool({
            id: "echo",
            description: "Echo the label back.",
            inputSchema: z.object({ label: z.string() }),
            view: { input: (input) => input, result: (_input, result) => result, error: true },
            describeCall: "none",
            execute: ({ label }) => Promise.resolve(ok({ label })),
        });
    }

    function agentWith(tools: Tool[], systemPrompt = "You are the test conversation agent."): AgentDefinition {
        return { id: "conversation-agent", systemPrompt, model: "claude-test", tools, maxIterations: 8 };
    }

    function resolverFor(agent: AgentDefinition): ThreadAgentResolver {
        return { forThread: (type) => (type === "conversation" ? ok(fixedTurnAgent(agent)) : err({ type: "unregistered_thread_type", threadType: type })) };
    }

    /** The runtime values of a turn over `model`: the values that `CoreRuntime.chatTurns` gives a host. */
    function depsFor(agents: ThreadAgentResolver, model: ScriptedModel, overrides: Partial<RunChatTurnDeps> = {}): RunChatTurnDeps {
        return {
            pool,
            resolveProjectView: NO_VIEW,
            readAccess: refusingReadAccess,
            agents,
            provider: model.provider,
            observer: NO_OBSERVER,
            usageRecorder: createNoopUsageRecorder(),
            ...overrides,
        };
    }

    function params(overrides: Partial<InProcessTurnParams> = {}): InProcessTurnParams {
        return turnParams(THREAD, overrides);
    }

    const echoCall = (id: string, usage?: ChatUsage): ScriptedReply => reply([toolCall(id, "echo", { label: id })], "tool-calls", usage);

    function recordingUsage(): { readonly usageRecorder: UsageRecorder; readonly records: LlmUsageRecord[] } {
        const records: LlmUsageRecord[] = [];
        return {
            records,
            usageRecorder: {
                record: (record) => {
                    records.push(record);
                    return okAsync(undefined);
                },
            },
        };
    }

    /** A host emit that aborts the turn at the first text delta of the reply. */
    function abortingAtText(controller: AbortController): EmitFn {
        return (event) => {
            if (event.type === "text-delta") controller.abort();
        };
    }

    async function storedRows(threadId = THREAD): Promise<StoredMessage[]> {
        return (await createThreadHistory(pool).loadAll(threadId))._unsafeUnwrap().flat();
    }

    async function turnRecords(threadId = THREAD): Promise<{ status: string; reason: string | null }[]> {
        const { rows } = await pool.query<{ status: string; reason: string | null }>(
            "SELECT status, reason FROM cortex_thread_turns WHERE thread_id = $1 ORDER BY start_seq",
            [threadId],
        );
        return rows;
    }

    it("stores the opening, each round, and a done record with the rollup and the duration", async () => {
        const model = scriptedModel([
            echoCall("tu-1", { inputTokens: 100, outputTokens: 10 }),
            reply([text("the groups differ")], "stop", { inputTokens: 120, outputTokens: 20 }),
        ]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params({ startedAtMs: Date.now() - 1_000 }));

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done" }, opened: true, turnUsage: { inputTokens: 220, outputTokens: 30 } });
        expect("storeError" in result).toBe(false);
        const rows = await storedRows();
        expect(rows.map((row) => row.message.role)).toEqual(["user", "user", "user", "assistant", "tool", "assistant"]);
        expect(rows.slice(1, 3).map((row) => contextRecordOf(row.message)?.kind)).toEqual(["project-map", "memory-card"]);
        const storedTurn = presentFirst(rows).turn;
        expect(storedTurn).toMatchObject({ status: "done", usage: { inputTokens: 220, outputTokens: 30 } });
        expect(storedTurn?.durationMs).toBeGreaterThanOrEqual(1_000);
    });

    it("gives the chat turns of the test kit: the frames of the turn with its end frame, a second read, and the end", async () => {
        const model = scriptedModel([echoCall("tu-1"), reply([text("the groups differ")], "stop", { inputTokens: 120, outputTokens: 20 })]);
        const chatTurns = inProcessChatTurns(depsFor(resolverFor(agentWith([echoTool()])), model));
        const { session } = params();

        const started = await chatTurns.open(session, {
            analysisId: ANALYSIS_A,
            messageId: randomUUID(),
            threadId: THREAD,
            userInput: "compare the two groups",
        });
        if (started.kind !== "started") throw new Error(`expected a started turn, got ${started.kind}`);
        const read = async (): Promise<string[]> => {
            const types: string[] = [];
            for await (const frame of chatTurns.read(started.turnId)) types.push(frame.type);
            return types;
        };
        const first = await read();

        expect(first).toContain("tool-finished");
        expect(first.at(-1)).toBe("finish");
        expect(await read()).toEqual(first);
        expect(await chatTurns.outcome(started.turnId)).toMatchObject({ status: "done", opened: true, fallbackText: "the groups differ" });
    });

    it("refuses the open of a scope that is not an analysis scope of the request, or that holds a refused id, before any write", async () => {
        const chatTurns = inProcessChatTurns(depsFor(resolverFor(agentWith([echoTool()])), scriptedModel([])));
        const { session } = params();
        const open = (scope: Scope) =>
            chatTurns.open({ ...session, scope }, { analysisId: ANALYSIS_A, messageId: randomUUID(), threadId: THREAD, userInput: "hi" });

        expect(await open({ kind: "analysis", analysisId: "project", projectId: "p1" })).toEqual({
            kind: "scope_refused",
            reason: "the scope of the session names another analysis than the open",
        });
        expect(await open({ kind: "index_root", indexRootId: "src1" })).toEqual({
            kind: "scope_refused",
            reason: "a chat turn runs only in an analysis scope",
        });
        expect(await open({ kind: "analysis", analysisId: ANALYSIS_A, projectId: "../p2" })).toEqual({
            kind: "scope_refused",
            reason: "the projectId of the scope is not a safe id",
        });
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
    });

    it("refuses an analysis named project, because /project is the root of the project files", async () => {
        const chatTurns = inProcessChatTurns(depsFor(resolverFor(agentWith([echoTool()])), scriptedModel([])));
        const { session } = params();
        const opened = await chatTurns.open(
            { ...session, scope: { kind: "analysis", analysisId: "project", projectId: "p1" } },
            { analysisId: "project", messageId: randomUUID(), threadId: THREAD, userInput: "hi" },
        );
        expect(opened).toEqual({ kind: "scope_refused", reason: "the id project is reserved for the project files" });
        expect(await storedRows()).toEqual([]);
    });

    /** The frames of one turn of the test kit over `model`, from its open to its end. */
    async function kitFrames(model: ScriptedModel): Promise<ChatFrame[]> {
        const chatTurns = inProcessChatTurns(depsFor(resolverFor(agentWith([echoTool()])), model));
        const started = await chatTurns.open(params().session, {
            analysisId: ANALYSIS_A,
            messageId: randomUUID(),
            threadId: THREAD,
            userInput: "compare the two groups",
        });
        if (started.kind !== "started") throw new Error(`expected a started turn, got ${started.kind}`);
        const frames: ChatFrame[] = [];
        for await (const frame of chatTurns.read(started.turnId)) frames.push(frame);
        return frames;
    }

    it("ends the stream with the stop reason of the turn", async () => {
        const answered = await kitFrames(scriptedModel([reply([text("the groups differ")])]));
        const declined = await kitFrames(scriptedModel([reply([], "content-filter")]));

        expect(answered.at(-1)).toMatchObject({ type: "finish", finishReason: "stop" });
        expect(declined.at(-1)).toMatchObject({ type: "finish", finishReason: "content-filter" });
    });

    it("stores the refusal of a turn that the content filter stopped, thus a reload shows it", async () => {
        const model = scriptedModel([{ ...reply([], "content-filter"), responseId: "msg_declined" }]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        const replay = storedMessagesToChat(await storedRows());
        expect(replay.map((message) => message.role)).toEqual(["user", "assistant"]);
        expect(presentAt(replay, 1).parts).toEqual([{ type: "data-model-refusal", id: "msg_declined", outcome: "stopped" }]);
    });

    it("marks the first row of each turn with the turn start and the origin user, and no other row", async () => {
        const model = scriptedModel([echoCall("tu-1"), reply([text("first")]), reply([text("second")])]);
        const deps = depsFor(resolverFor(agentWith([echoTool()])), model);
        await runInProcessTurn(deps, params());
        await runInProcessTurn(deps, params({ userInput: "and the batch effect?" }));

        const rows = await storedRows();
        const marks = rows.map((row) => turnStartOf(row.message) ?? null);
        expect(marks.filter((mark) => mark !== null)).toEqual(["user", "user"]);
        const { rows: columns } = await pool.query<{ seq: string; turn_origin: string | null }>(
            "SELECT seq::text AS seq, turn_origin FROM messages WHERE thread_id = $1 ORDER BY seq",
            [THREAD],
        );
        expect(columns.map((row) => row.turn_origin)).toEqual(marks);
        const starts = (await turnRecords()).length;
        expect(starts).toBe(2);
        expect(presentFirst(rows).message).toMatchObject({ role: "user", providerOptions: { cortex: { turnStart: "user" } } });
    });

    it("stores the model that answered after a fallback hop, beside the reply", async () => {
        const hop = {
            anthropic: {
                iterations: [
                    { type: "message", model: "claude-opus-5-5" },
                    { type: "fallback_message", model: "claude-opus-5" },
                ],
            },
        };
        const model = scriptedModel([{ ...reply([text("the groups differ")]), providerMetadata: hop, responseId: "msg_served" }]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        const replay = storedMessagesToChat(await storedRows());
        expect(presentAt(replay, 1).parts).toEqual([
            { type: "text", text: "the groups differ" },
            { type: "data-model-refusal", id: "msg_served", outcome: "fallback", model: "claude-opus-5" },
        ]);
    });

    describe("the model of the thread", () => {
        const PRIMARY = "claude-opus-5-5";
        const FALLBACK = "claude-opus-5";
        const HOP = {
            anthropic: {
                iterations: [
                    { type: "message", model: PRIMARY },
                    { type: "fallback_message", model: FALLBACK },
                ],
            },
        };

        /** A provider for each scripted model, each one able to give the others, as the configured provider does. */
        function familyOf(models: Readonly<Record<string, ScriptedModel>>): (modelId: string) => ChatProvider {
            const family = new Map<string, ChatProvider>();
            const providerOf = (modelId: string): ChatProvider => {
                const known = family.get(modelId);
                if (known !== undefined) return known;
                const model = models[modelId];
                if (model === undefined) throw new Error(`the family has no model ${modelId}`);
                const made: ChatProvider = { ...model.provider, withModel: providerOf };
                family.set(modelId, made);
                return made;
            };
            return providerOf;
        }

        async function threadModel(): Promise<string | null | undefined> {
            return (await createThreadStore(pool).getThread(THREAD))._unsafeUnwrap()?.model;
        }

        it("starts a turn on the model of its thread", async () => {
            (await createThreadStore(pool).createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A }))._unsafeUnwrap();
            (await createThreadStore(pool).setModel(THREAD, FALLBACK))._unsafeUnwrap();
            const primary = scriptedModel([], { modelId: PRIMARY });
            const fallback = scriptedModel([reply([text("the groups differ")])], { modelId: FALLBACK });
            const providerOf = familyOf({ [PRIMARY]: primary, [FALLBACK]: fallback });

            await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), primary, { provider: providerOf(PRIMARY) }), params());

            expect(primary.calls).toHaveLength(0);
            expect(fallback.calls).toHaveLength(1);
        });

        it("pins the thread to the model that answered a fallback", async () => {
            const primary = scriptedModel([{ ...echoCall("tu-1"), providerMetadata: HOP }], { modelId: PRIMARY });
            const fallback = scriptedModel([reply([text("the groups differ")])], { modelId: FALLBACK });
            const providerOf = familyOf({ [PRIMARY]: primary, [FALLBACK]: fallback });

            await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), primary, { provider: providerOf(PRIMARY) }), params());

            expect(fallback.calls).toHaveLength(1);
            expect(await threadModel()).toBe(FALLBACK);
        });

        it("keeps the pin of a turn that fails after the move", async () => {
            const primary = scriptedModel([{ ...echoCall("tu-1"), providerMetadata: HOP }], { modelId: PRIMARY });
            const fallback = scriptedModel([{ fail: apiFailure(400, "Bad Request") }], { modelId: FALLBACK });
            const providerOf = familyOf({ [PRIMARY]: primary, [FALLBACK]: fallback });

            await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), primary, { provider: providerOf(PRIMARY) }), params());

            expect((await turnRecords()).map((record) => record.status)).toEqual(["failed"]);
            expect(await threadModel()).toBe(FALLBACK);
        });
    });

    it("reads a stored turn back as one user message and one assistant message", async () => {
        const model = scriptedModel([echoCall("tu-1"), reply([text("the groups differ")])]);
        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        const replay = storedMessagesToChat(await storedRows());

        expect(replay.map((message) => message.role)).toEqual(["user", "assistant"]);
        expect(presentAt(replay, 1).parts).toHaveLength(2);
        const [toolCallPart, textPart] = presentAt(replay, 1).parts;
        if (toolCallPart?.type !== "tool-call") throw new Error("the reply did not store the tool call");
        const { durationMs, ...call } = toolCallPart;
        const shown = { kind: "json", text: '{"label":"tu-1"}', cut: false } as const;
        expect(call).toEqual({ type: "tool-call", toolCallId: "tu-1", toolName: "echo", outcome: "ok", input: shown, result: shown });
        expect(durationMs).toBeTypeOf("number");
        expect(textPart).toEqual({ type: "text", text: "the groups differ" });
    });

    it("stores the text before a tool call ahead of its part, in the order of the stream", async () => {
        const model = scriptedModel([callTools(text("Let me look."), toolCall("tu-1", "echo", { label: "a" })), reply([text("Found it.")])]);
        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        const replay = storedMessagesToChat(await storedRows());

        expect(replay.map((message) => message.role)).toEqual(["user", "assistant"]);
        expect(presentAt(replay, 1).parts.map((part) => (part.type === "text" ? part.text : part.type))).toEqual(["Let me look.", "tool-call", "Found it."]);
    });

    it("stores no secret of the input or of the result of a call, and the stream carries none", async () => {
        const token = "ghp_0123456789abcdefghij0123456789abcdef";
        const leaky = defineTool({
            id: "leaky",
            description: "Takes an environment and gives a login.",
            inputSchema: z.object({ env: z.record(z.string(), z.string()) }),
            view: { input: (input) => input, result: (_input, result) => result },
            describeCall: "none",
            execute: () => Promise.resolve(ok({ user: "ana", password: "hunter2" })),
        });
        const model = scriptedModel([callTools(toolCall("tu-1", "leaky", { env: { GITHUB_TOKEN: token, REGION: "eu" } })), reply([text("the groups differ")])]);
        const root = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
        const frames: ChatFrame[] = [];
        await runInProcessTurn(
            depsFor(resolverFor(agentWith([leaky])), model),
            params({
                emit: (event) => {
                    const frame = toChatFrame(event, root);
                    if (frame !== null) frames.push(frame);
                },
            }),
        );

        const [call] = presentAt(storedMessagesToChat(await storedRows()), 1).parts;
        expect(call).toMatchObject({
            type: "tool-call",
            input: { kind: "json", text: '{"env":{"GITHUB_TOKEN":"[REDACTED: Secret Field]","REGION":"eu"}}', cut: false },
            result: { kind: "json", text: '{"user":"ana","password":"[REDACTED: Secret Field]"}', cut: false },
        });
        for (const secret of [token, "hunter2"]) {
            expect(JSON.stringify(call)).not.toContain(secret);
            expect(JSON.stringify(frames)).not.toContain(secret);
        }
        expect(frames.find((frame) => frame.type === "tool-finished")).toMatchObject({ input: { cut: false }, result: { cut: false } });
    });

    it("stores no part of a quoted secret with an escaped quote, and the stream carries none", async () => {
        const runner = defineTool({
            id: "runner",
            description: "Runs a command.",
            inputSchema: z.object({ cmd: z.string() }),
            view: { input: (input) => input },
            describeCall: "none",
            execute: () => Promise.resolve(ok({ done: true })),
        });
        // The parts of the secret hold no hex digit, thus no random id of a frame can hold them.
        const cmd = 'export API_KEY="pqr\\" stu" && run';
        const model = scriptedModel([callTools(toolCall("tu-1", "runner", { cmd })), reply([text("the groups differ")])]);
        const root = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
        const frames: ChatFrame[] = [];
        await runInProcessTurn(
            depsFor(resolverFor(agentWith([runner])), model),
            params({
                emit: (event) => {
                    const frame = toChatFrame(event, root);
                    if (frame !== null) frames.push(frame);
                },
            }),
        );

        const [call] = presentAt(storedMessagesToChat(await storedRows()), 1).parts;
        expect(call).toMatchObject({
            type: "tool-call",
            input: { kind: "json", text: '{"cmd":"export API_KEY=[REDACTED: Secret Assignment] && run"}', cut: false },
        });
        for (const secret of ["pqr", "stu"]) {
            expect(JSON.stringify(call)).not.toContain(secret);
            expect(JSON.stringify(frames)).not.toContain(secret);
        }
    });

    it("gives the same kinded input, result, and error from the stream and from the reloaded transcript, and a cut value", async () => {
        const long = "TP53 7 ".repeat(3_334).slice(0, 20_000);
        const probe = defineTool({
            id: "probe",
            description: "Gives a long result, or fails.",
            inputSchema: z.object({ fail: z.boolean() }),
            view: {
                input: (input) => viewCode("javascript", `probe(${String(input.fail)})`),
                result: (_input, result: string) => viewFields({ output: viewText(result), value: viewJson({ length: result.length }) }),
                error: true,
            },
            describeCall: "none",
            execute: ({ fail }) => Promise.resolve(fail ? err({ error: "the probe failed", retryable: false }) : ok(long)),
        });
        const model = scriptedModel([callTools(toolCall("tu-1", "probe", { fail: false }), toolCall("tu-2", "probe", { fail: true })), reply([text("done")])]);
        const root = { agentId: "conversation-agent", callPath: ["conversation-agent"] };
        const frames: ChatFrame[] = [];
        await runInProcessTurn(
            depsFor(resolverFor(agentWith([probe])), model),
            params({
                emit: (event) => {
                    const frame = toChatFrame(event, root);
                    if (frame !== null) frames.push(frame);
                },
            }),
        );

        const cutOutput = {
            name: "output",
            kind: "text",
            text: `${long.slice(0, 3072)}\n[... 11808 characters not shown ...]\n${long.slice(-5120)}`,
            cut: true,
        };
        const okResult = { kind: "fields", fields: [cutOutput, { name: "value", kind: "json", text: '{"length":20000}', cut: false }] };
        const okInput = { kind: "code", language: "javascript", text: "probe(false)", cut: false };
        const failInput = { kind: "code", language: "javascript", text: "probe(true)", cut: false };
        const failError = { kind: "text", text: "the probe failed", cut: false };

        const finished = frames.filter((frame) => frame.type === "tool-finished");
        expect(finished.find((frame) => frame.toolUseId === "tu-1")).toMatchObject({ outcome: "ok", input: okInput, result: okResult });
        expect(finished.find((frame) => frame.toolUseId === "tu-2")).toMatchObject({ outcome: "error", input: failInput, error: failError });

        const calls = presentAt(storedMessagesToChat(await storedRows()), 1).parts.filter((part) => part.type === "tool-call");
        expect(calls.find((part) => part.toolCallId === "tu-1")).toMatchObject({ outcome: "ok", input: okInput, result: okResult });
        expect(calls.find((part) => part.toolCallId === "tu-2")).toMatchObject({ outcome: "error", input: failInput, error: failError });
    });

    it("announces the id of the user message and of the assistant message, and stores the turn under those ids", async () => {
        const forwarded: TurnEvent[] = [];
        const model = scriptedModel([echoCall("tu-1"), reply([text("the groups differ")])]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params({ emit: (event) => void forwarded.push(event) }));

        const announced = announcedIds(forwarded);
        expect(forwarded.slice(0, 2).map((event) => event.type)).toEqual(["message-start", "message-start"]);
        expect(forwarded.filter((event) => event.type === "message-start")).toHaveLength(2);
        expect(storedMessagesToChat(await storedRows()).map((message) => [message.role, message.id])).toEqual([
            ["user", announced.user[0] ?? ""],
            ["assistant", announced.assistant[0] ?? ""],
        ]);
    });

    it("streams the text of the root reply to the emit of the host as text deltas", async () => {
        const deltas: string[] = [];
        const model = scriptedModel([echoCall("tu-1"), reply([text("the groups differ")])]);

        await runInProcessTurn(
            depsFor(resolverFor(agentWith([echoTool()])), model),
            params({
                emit: (event) => {
                    if (event.type === "text-delta") deltas.push(event.text);
                },
            }),
        );

        expect(deltas.join("")).toBe("the groups differ");
    });

    it("keeps two rounds, adds the note, and closes failed when the third request fails on the credential", async () => {
        const model = scriptedModel([
            echoCall("tu-1"),
            echoCall("tu-2"),
            { fail: apiFailure(401, "401 Unauthorized at https://models.example/v1 with key sk-secret-123") },
        ]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: "The model endpoint refused the credential." } });
        const rows = await storedRows();
        expect(rows.map((row) => row.message.role)).toEqual(["user", "user", "user", "assistant", "tool", "assistant", "tool", "user"]);
        expect(presentLast(rows).message.content).toBe(
            "[Turn Failed]\nThe turn stopped before it finished. Reason: The model endpoint refused the credential.\nThe rounds above this note ran, and their results are stored.",
        );
        expect(JSON.stringify(rows.map((row) => row.message))).not.toContain("sk-secret-123");
        expect(await turnRecords()).toEqual([{ status: "failed", reason: "The model endpoint refused the credential." }]);
    });

    it("starts the next turn with the failed request of the failed turn as its prefix, byte-identical, then the note", async () => {
        const failing = scriptedModel([echoCall("tu-1"), echoCall("tu-2"), { fail: apiFailure(401, "401 Unauthorized") }]);
        const agents = resolverFor(agentWith([echoTool()]));
        await runInProcessTurn(depsFor(agents, failing), params({ promptCache: "off" }));
        const next = scriptedModel([reply([text("continuing")])]);

        await runInProcessTurn(depsFor(agents, next), params({ userInput: "try again", promptCache: "off" }));

        const failedRequest = presentLast(failing.calls).prompt;
        const sent = presentFirst(next.calls).prompt;
        expect(JSON.stringify(sent.slice(0, failedRequest.length))).toBe(JSON.stringify(failedRequest));
        expect(contentText(sent[failedRequest.length]?.content)).toStartWith("[Turn Failed]");
    });

    it("closes a turn with no workflow as failed with the reason of the host on a suspend error, because it cannot pause", async () => {
        const model = scriptedModel([{ fail: apiFailure(402, "Payment Required") }]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: "payment_required", code: "payment_required" } });
        if (result.kind !== "ran" || result.outcome.status !== "failed") throw new Error("unreachable");
        expect(pauseReasonOf(result.outcome.cause)?.cause).toEqual({ kind: "host", reason: "payment_required" });
        expect(await turnRecords()).toEqual([{ status: "failed", reason: "payment_required" }]);
    });

    it("closes failed with a reason that holds no text of the provider error on another refused request", async () => {
        const model = scriptedModel([{ fail: apiFailure(400, "prompt is too long for the key sk-secret-123") }]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: "The model request failed.", code: "provider" } });
        expect(JSON.stringify((await storedRows()).map((row) => row.message))).not.toContain("sk-secret-123");
        expect(await turnRecords()).toEqual([{ status: "failed", reason: "The model request failed." }]);
    });

    it("closes failed with its own text when the host refuses the request, and keeps the reason of the host out", async () => {
        const model = scriptedModel([reply([text("never")])], {
            resolveRequestHeaders: () => errAsync({ reason: "the account of u-1 is closed", suspend: false }),
        });

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: "The model request was not permitted.", code: "provider" } });
        expect(model.calls).toHaveLength(0);
        expect(JSON.stringify((await storedRows()).map((row) => row.message))).not.toContain("the account of u-1 is closed");
        expect(await turnRecords()).toEqual([{ status: "failed", reason: "The model request was not permitted." }]);
    });

    it("closes failed with a reason that the person reads when the reply stops at the output limit two times", async () => {
        const model = scriptedModel([reply([reasoning("one")], "length"), reply([reasoning("two")], "length")]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: OUTPUT_LIMIT_REASON, code: "output_limit" } });
        expect(presentLast(await storedRows()).message.content).toContain(OUTPUT_LIMIT_REASON);
        expect(await turnRecords()).toEqual([{ status: "failed", reason: OUTPUT_LIMIT_REASON }]);
    });

    it("stores the opening and closes aborted on an abort before any output", async () => {
        const controller = new AbortController();
        const model = scriptedModel([
            () => {
                controller.abort();
                return { fail: abortError() };
            },
        ]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params({ signal: controller.signal }));

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "aborted" }, opened: true });
        expect((await storedRows()).map((row) => row.message.role)).toEqual(["user", "user", "user", "user"]);
        expect(await turnRecords()).toEqual([{ status: "aborted", reason: null }]);
    });

    it("stores the partial text of a reply that an abort cut, marked interrupted, and closes aborted with the note", async () => {
        const controller = new AbortController();
        const model = scriptedModel([{ breakAfter: [text("The two groups")], error: abortError() }]);

        const result = await runInProcessTurn(
            depsFor(resolverFor(agentWith([echoTool()])), model),
            params({ emit: abortingAtText(controller), signal: controller.signal }),
        );

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "aborted" }, opened: true, fallbackText: "The two groups" });
        const rows = await storedRows();
        expect(rows.map((row) => row.message.role)).toEqual(["user", "user", "user", "assistant", "user"]);
        const partial = presentAt(rows, 3).message;
        expect(contentText(partial.content)).toBe("The two groups");
        expect(isInterruptedMessage(partial)).toBe(true);
        expect(presentLast(rows).message.content).toBe("[The user interrupted the request above. Do not continue it unless the user asks you to.]");
        expect(await turnRecords()).toEqual([{ status: "aborted", reason: null }]);
    });

    it("sends the next turn a note that the user interrupted the request, and the replay does not show the note", async () => {
        const controller = new AbortController();
        const agents = resolverFor(agentWith([echoTool()]));
        const aborting = scriptedModel([{ breakAfter: [text("The two groups")], error: abortError() }]);
        await runInProcessTurn(depsFor(agents, aborting), params({ emit: abortingAtText(controller), signal: controller.signal }));
        const next = scriptedModel([reply([text("hello")])]);

        await runInProcessTurn(depsFor(agents, next), params({ userInput: "say hello", promptCache: "off" }));

        const sent = presentFirst(next.calls).prompt;
        const opening = sent.findIndex((message) => contentText(message.content) === "say hello");
        expect(sent[opening - 1]).toMatchObject({
            role: "user",
            content: [{ type: "text", text: "[The user interrupted the request above. Do not continue it unless the user asks you to.]" }],
        });
        expect(JSON.stringify(storedMessagesToChat(await storedRows()))).not.toContain("The user interrupted");
    });

    it("closes failed on an AbortError of a tool under a live signal, and the model reads that the call started", async () => {
        const stall = defineTool({
            id: "stall",
            description: "Throws an AbortError that no abort of the turn caused.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => {
                return Promise.reject(new DOMException("The operation was aborted", "AbortError"));
            },
        });
        const model = scriptedModel([callTools(toolCall("tu-1", "stall", {}))]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([stall])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "failed", reason: "The turn stopped on an internal error." } });
        const rows = await storedRows();
        expect(rows.map((row) => row.message.role)).toEqual(["user", "user", "user", "assistant", "tool", "user"]);
        const answer = toolResultParts(presentAt(rows, 4).message);
        expect(answer.map((part) => [part.toolCallId, part.output])).toEqual([["tu-1", { type: "error-text", value: STOPPED_TOOL_RESULT }]]);
    });

    it("writes no row and no record when the resolver refuses the thread type", async () => {
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "A report", type: "report" })
        )._unsafeUnwrap();
        const model = scriptedModel([]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toEqual({ kind: "agent_unresolved", threadType: "report" });
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
        expect(model.calls).toEqual([]);
    });

    it("gives prepare_failed with the cause, and writes no row, when the preparation throws", async () => {
        const unreachable: Querier & Connectable = {
            query: () => Promise.reject(new Error("the database is unreachable")),
            connect: () => Promise.reject(new Error("the database is unreachable")),
        };
        const model = scriptedModel([]);

        const result = await runInProcessTurn({ ...depsFor(resolverFor(agentWith([echoTool()])), model), pool: unreachable }, params());

        if (result.kind !== "prepare_failed") throw new Error(`expected prepare_failed, got ${result.kind}`);
        if (!(result.cause instanceof ResultError)) throw new Error("the cause is not the failure of the thread read");
        expect(result.cause.value).toMatchObject({ type: "query_failed", op: "thread-store.getThread" });
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
        expect(model.calls).toEqual([]);
    });

    it("adds no context record on a second turn with no change", async () => {
        const agents = resolverFor(agentWith([echoTool()]));
        await runInProcessTurn(depsFor(agents, scriptedModel([reply([text("first answer")])])), params());

        await runInProcessTurn(depsFor(agents, scriptedModel([reply([text("second answer")])])), params({ userInput: "and now?" }));

        const rows = await storedRows();
        expect(rows.map((row) => row.message.role)).toEqual(["user", "user", "user", "assistant", "user", "assistant"]);
        expect(contextRecordOf(presentAt(rows, 4).message)).toBeUndefined();
    });

    it("opens a report thread with the report agent, and runs it under the provenance of that agent", async () => {
        (
            await createThreadStore(pool).createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "A report", type: "report" })
        )._unsafeUnwrap();
        const { usageRecorder, records } = recordingUsage();
        const report: AgentDefinition = { ...agentWith([echoTool()]), id: "report-session-agent" };
        const agents: ThreadAgentResolver = { forThread: (type) => ok(fixedTurnAgent(type === "report" ? report : agentWith([echoTool()]))) };
        const { provenance: _hostProvenance, ...session } = makeSession({
            scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: THREAD },
        });
        const model = scriptedModel([reply([text("drafted")], "stop", { inputTokens: 5, outputTokens: 1 })]);
        const { analysisId, threadId, userInput, ...run } = params({ session });

        const opened = await openInProcessTurn(depsFor(agents, model, { usageRecorder }), { analysisId, threadId, userInput }, session);
        if (opened.kind !== "ready") throw new Error(`expected an open turn, got ${opened.kind}`);
        const result = await opened.run(run);

        expect(opened.agent.id).toBe("report-session-agent");
        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done" } });
        expect(records.map((record) => [record.agentId, record.callPath])).toEqual([["report-session-agent", ["report-session-agent"]]]);
    });

    it("refuses a thread of a different analysis at the open, before any row of the turn", async () => {
        (await createThreadStore(pool).createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_B, title: "Owned by B" }))._unsafeUnwrap();

        const { provenance: _provenance, ...session } = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: THREAD } });
        const opened = await openInProcessTurn(
            depsFor(resolverFor(agentWith([echoTool()])), scriptedModel([])),
            {
                analysisId: ANALYSIS_A,
                threadId: THREAD,
                userInput: "hi",
            },
            session,
        );

        expect(opened).toEqual({ kind: "not_found" });
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
    });

    it("refuses a turn of a person who is not the owner of the thread, before any write", async () => {
        (await createThreadStore(pool).createThread({ threadId: THREAD, analysisId: ANALYSIS_A, title: "Of u-owner", userId: "u-owner" }))._unsafeUnwrap();

        const { provenance: _provenance, ...session } = makeSession({
            user: "u-other",
            scope: { kind: "analysis", analysisId: ANALYSIS_A, projectId: "p1", threadId: THREAD },
        });
        const opened = await openInProcessTurn(
            depsFor(resolverFor(agentWith([echoTool()])), scriptedModel([])),
            { analysisId: ANALYSIS_A, threadId: THREAD, userInput: "hi" },
            session,
        );

        expect(opened).toEqual({ kind: "not_thread_owner" });
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
        expect((await createThreadStore(pool).getThread(THREAD))._unsafeUnwrap()?.userId).toBe("u-owner");
    });

    it("gives not_found for a turn on a thread of a different analysis, and the thread does not change", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_B, title: "Owned by B" }))._unsafeUnwrap();
        const before = (await store.getThread(THREAD))._unsafeUnwrap();
        const model = scriptedModel([]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toEqual({ kind: "not_found" });
        expect((await store.getThread(THREAD))._unsafeUnwrap()).toEqual(before);
        expect(await storedRows()).toEqual([]);
        expect(model.calls).toEqual([]);
    });

    it("gives not_found for a turn on an archived thread, sends no model request, and leaves the thread archived", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "Archived" }))._unsafeUnwrap();
        await archiveThreadRow(pool, THREAD);
        const model = scriptedModel([]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        expect(result).toEqual({ kind: "not_found" });
        expect((await store.getThread(THREAD))._unsafeUnwrap()).toBeNull();
        expect(await storedRows()).toEqual([]);
        expect(await turnRecords()).toEqual([]);
        expect(model.calls).toEqual([]);
    });

    it("stores the display of the user message with the secrets redacted", async () => {
        const secret = "sk-proj-abcdefghijklmnopqrstuvwxyz0123";
        const model = scriptedModel([reply([text("noted")])]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params({ userInput: `use the key ${secret}` }));

        const replay = storedMessagesToChat(await storedRows());
        expect(presentFirst(replay).parts).toEqual([{ type: "text", text: "use the key [REDACTED: OpenAI API Key]" }]);
        expect(JSON.stringify(replay)).not.toContain(secret);
    });

    it("records each model call of the turn with the usage recorder of the runtime values, with no usage wiring of the host", async () => {
        const { usageRecorder, records } = recordingUsage();
        const model = scriptedModel([
            echoCall("tu-1", { inputTokens: 10, outputTokens: 2 }),
            reply([text("hi")], "stop", { inputTokens: 12, outputTokens: 3 }),
        ]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model, { usageRecorder }), params());

        expect(records.map((record) => [record.agentId, record.callPath, record.usage])).toEqual([
            ["conversation-agent", ["conversation-agent"], { inputTokens: 10, outputTokens: 2 }],
            ["conversation-agent", ["conversation-agent"], { inputTokens: 12, outputTokens: 3 }],
        ]);
    });

    it("stores the excerpt of a long tool result in its round, and keeps the whole text under the reference of the excerpt", async () => {
        // Words, not one long run of a character: the write-time token count is slow on a long unbroken word.
        const value = "TP53 7 ".repeat(7_143).slice(0, 50_000);
        const long = defineTool({
            id: "long",
            description: "Give a long text.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: () => Promise.resolve(ok(value)),
        });
        const model = scriptedModel([callTools(toolCall("tu-1", "long", {})), reply([text("read it")])]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([long, createReadToolOutputTool(createToolOutputStore(pool))])), model), params());

        const round = presentFind(await storedRows(), (row) => row.message.role === "tool");
        const output = presentFirst(toolResultParts(round.message)).output;
        if (output.type !== "text") throw new Error("expected the cut text output");
        const excerpt = output.value;
        expect(excerpt.startsWith("[Tool result cut: 50002 characters")).toBe(true);
        expect(excerpt.length).toBeLessThan(value.length);
        const ref = referencedToolOutput(excerpt);
        if (ref === undefined) throw new Error("the excerpt names no stored tool output");
        const { rows } = await pool.query<{ thread_id: string | null; content: string; total_length: number }>(
            "SELECT thread_id, content, total_length FROM cortex_tool_outputs WHERE analysis_id = $1 AND ref = $2",
            [ANALYSIS_A, ref],
        );
        expect(rows).toEqual([{ thread_id: THREAD, content: JSON.stringify(value), total_length: 50_002 }]);
    });

    it("sends the 1-hour cache directive from the root loop", async () => {
        const model = scriptedModel([reply([text("hi")])]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params());

        const request = presentFirst(model.calls);
        expect(systemDirective(request)).toEqual({ type: "ephemeral", ttl: "1h" });
        expect(presentLast(request.prompt).providerOptions?.["anthropic"]?.["cacheControl"]).toEqual({ type: "ephemeral", ttl: "1h" });
    });

    it("sends the cache directive of a host policy", async () => {
        const model = scriptedModel([reply([text("hi")])]);

        await runInProcessTurn(depsFor(resolverFor(agentWith([echoTool()])), model), params({ promptCache: { ttl: "5m" } }));

        expect(systemDirective(presentFirst(model.calls))).toEqual({ type: "ephemeral", ttl: "5m" });
    });

    it("sends the 5-minute cache directive from a sub-agent loop of the turn", async () => {
        const SUB_PROMPT = "You are the test sub-agent.";
        const model = scriptedModel([callTools(toolCall("tu-1", "delegate", {})), reply([text("sub answer")]), reply([text("done")])]);
        const delegate = defineTool({
            id: "delegate",
            description: "Run a sub-agent.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async (_input, ctx) => {
                const sub = await runLoop(agentWith([], SUB_PROMPT), [{ role: "user", content: "brief" }], forSubAgent(ctx.session, "sub-agent"), {
                    provider: model.provider,
                    signal: ctx.signal,
                    emit: ctx.emit,
                    turnUsage: ctx.turnUsage,
                });
                return ok({ answer: sub.finish.reason });
            },
        });

        await runInProcessTurn(depsFor(resolverFor(agentWith([delegate])), model), params());

        expect(model.calls.map((call) => [systemOf(call).content === SUB_PROMPT, systemDirective(call)])).toEqual([
            [false, { type: "ephemeral", ttl: "1h" }],
            [true, { type: "ephemeral", ttl: "5m" }],
            [false, { type: "ephemeral", ttl: "1h" }],
        ]);
    });

    it("stores a round that failed to land with the next round, in order", async () => {
        // The first row of the first round takes seq 3, after the three rows of the opening.
        const failingOnce = poolFailingOnce((values) => values[1] === 3);
        const model = scriptedModel([echoCall("tu-1"), echoCall("tu-2"), reply([text("done")])]);

        const result = await runInProcessTurn({ ...depsFor(resolverFor(agentWith([echoTool()])), model), pool: failingOnce.pool }, params());

        expect(failingOnce.failed()).toBe(true);
        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done" }, opened: true });
        expect("storeError" in result).toBe(false);
        const rows = await storedRows();
        expect(rows.map((row) => row.seq)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
        expect(rows.filter((row) => row.message.role === "tool").map((row) => presentFirst(toolResultParts(row.message)).toolCallId)).toEqual(["tu-1", "tu-2"]);
    });

    function approvalTool(): Tool {
        return defineTool({
            id: "run_script",
            description: "Run a script after the user approves it.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            approval: () => ({ title: "Run a script", command: "Rscript de.R" }),
            execute: () => Promise.resolve(ok({ ran: "Rscript de.R" })),
        });
    }

    it("denies a call that asks for an approval when the turn has no approver, and the turn ends on the denial", async () => {
        const model = scriptedModel([callTools(toolCall("tu-1", "run_script", {}))]);

        const result = await runInProcessTurn(depsFor(resolverFor(agentWith([approvalTool()])), model), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done", finish: { reason: "denied" } } });
        const answer = toolResultParts(presentFind(await storedRows(), (row) => row.message.role === "tool").message);
        expect(presentFirst(answer).output).toMatchObject({ type: "execution-denied" });
        expect(model.calls).toHaveLength(1);
    });
});

// --- the compaction of a turn -------------------------------------------------

describe("the compaction of a chat turn", () => {
    const THREAD = "t-compact";
    const LOG = "- [high] The user compares two groups of samples.";
    /** The input tokens of a request past the hard cap of the test agents. */
    const OVER = 5_000;
    const HARD_CAP = 1_000;
    const CONVERSATION_RULES: CompactionRules = { hardCap: HARD_CAP };
    const REPORT_RULES: CompactionRules = { hardCap: HARD_CAP };

    function echoTool(): Tool {
        return defineTool({
            id: "echo",
            description: "Echo the label back.",
            inputSchema: z.object({ label: z.string() }),
            view: { input: (input) => input, result: (_input, result) => result, error: true },
            describeCall: "none",
            execute: ({ label }) => Promise.resolve(ok({ label })),
        });
    }

    function conversationAgent(): AgentDefinition {
        return {
            id: "conversation-agent",
            systemPrompt: "You are the test conversation agent.",
            model: "claude-test",
            tools: [
                echoTool(),
                createRememberTool({
                    memory: createPostgresMemory({ pool }),
                    findQuotedUserTurn: (args) => findQuotedUserTurn(pool, args),
                }),
            ],
            maxIterations: 8,
            compaction: CONVERSATION_RULES,
        };
    }

    function reportAgent(): AgentDefinition {
        return {
            id: "report-session-agent",
            systemPrompt: "You are the test report agent.",
            model: "claude-test",
            tools: [echoTool()],
            maxIterations: 8,
            compaction: REPORT_RULES,
        };
    }

    const agents: () => ThreadAgentResolver = () => ({
        forThread: (type) => ok(fixedTurnAgent(type === "report" ? reportAgent() : conversationAgent())),
    });

    /** A tool call whose request reported input tokens past the hard cap. */
    const overCall = (id: string): ScriptedReply => reply([toolCall(id, "echo", { label: id })], "tool-calls", { inputTokens: OVER });
    const answer = (value: string): ScriptedReply => reply([text(value)]);

    /** A request that the user aborts before the model answers. */
    function abortedBy(controller: AbortController): ScriptStep {
        return () => {
            controller.abort();
            return { fail: abortError() };
        };
    }

    function depsFor(chat: ScriptedModel, observer: ScriptedModel, resolver: ThreadAgentResolver = agents()): RunChatTurnDeps {
        return {
            pool,
            resolveProjectView: NO_VIEW,
            readAccess: refusingReadAccess,
            agents: resolver,
            provider: chat.provider,
            observer: { provider: observer.provider, model: "small-test" },
            usageRecorder: createNoopUsageRecorder(),
        };
    }

    const EMPTY_EXTRACTION = '{"preferences":[],"entries":[]}';
    const observing = (...logs: readonly string[]): ScriptedModel => scriptedModel(logs.flatMap((log) => [answer(log), answer(EMPTY_EXTRACTION)]));

    function params(overrides: Partial<InProcessTurnParams> = {}): InProcessTurnParams {
        return turnParams(THREAD, overrides);
    }

    async function storedRows(threadId = THREAD): Promise<StoredMessage[]> {
        return (await createThreadHistory(pool).loadAll(threadId))._unsafeUnwrap().flat();
    }

    const STORED_USER = { id: "<id>", createdAt: "<createdAt>", role: "user", parts: [{ type: "text", text: "compare the two groups" }] };
    const STORED_REPLY = { id: "<id>", createdAt: "<createdAt>", durationMs: "<durationMs>", role: "assistant", parts: [{ type: "text", text: "done" }] };
    const storedDivider = (trigger: string) => ({
        id: "<id>",
        createdAt: "<createdAt>",
        role: "system",
        parts: [{ type: "data-compaction", id: "<id>", status: "done", tokensBefore: OVER, durationMs: "<durationMs>", trigger }],
    });
    /** The stored display of a mid-turn compaction turn. The `data-compaction` frames are transient, thus their order on the stream cannot change it. */
    const MID_TURN_DISPLAY = [
        STORED_USER,
        {
            id: "<id>",
            createdAt: "<createdAt>",
            role: "assistant",
            parts: [
                {
                    type: "tool-call",
                    toolCallId: "tu-1",
                    toolName: "echo",
                    outcome: "ok",
                    durationMs: "<durationMs>",
                    input: { kind: "json", text: '{"label":"tu-1"}', cut: false },
                    result: { kind: "json", text: '{"label":"tu-1"}', cut: false },
                },
            ],
        },
        storedDivider("mid-turn"),
        { ...STORED_REPLY, usage: { inputTokens: OVER } },
    ];
    /** The stored display of a turn-start compaction turn, with the same reason as {@link MID_TURN_DISPLAY}. */
    const TURN_START_DISPLAY = [storedDivider("turn-start"), STORED_USER, STORED_REPLY];

    function kindOf(message: ModelMessage): string {
        const marker = compactionMarkerOf(message);
        if (marker !== undefined) return `${marker.kind}-marker`;
        return contextRecordOf(message)?.kind ?? message.role;
    }

    /** Store an earlier turn: a question of about `questionTokens` tokens, and a reply that reported `inputTokens` for its request. */
    async function storeMeasuredTurn(inputTokens: number, questionTokens = 0): Promise<void> {
        const earlier = withRequestInputTokens({ role: "assistant", content: [{ type: "text", text: "an earlier answer" }] }, inputTokens);
        (
            await createThreadHistory(pool).appendTurn(THREAD, {
                modelMessages: [{ role: "user", content: `an earlier question ${"word ".repeat(questionTokens)}` }, earlier],
                displayMessages: [],
            })
        )._unsafeUnwrap();
    }

    it("stores the opening, a round, the marker, the records, and the later rounds", async () => {
        const result = await runInProcessTurn(depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing(LOG)), params());

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done" }, opened: true });
        expect((await storedRows()).map((row) => kindOf(row.message))).toEqual([
            "user",
            "project-map",
            "memory-card",
            "assistant",
            "tool",
            "observation-marker",
            "project-map",
            "memory-card",
            "assistant",
        ]);
    });

    it("sends the observer request to the observer model, and the chat requests to the chat model", async () => {
        const chat = scriptedModel([overCall("tu-1"), answer("done")]);
        const observer = observing(LOG);

        await runInProcessTurn(depsFor(chat, observer), params());

        expect(observer.calls).toHaveLength(2);
        expect(contentText(presentLast(presentFirst(observer.calls).prompt).content)).toContain('"text":"compare the two groups"');
        expect(chat.calls).toHaveLength(2);
        expect(contentText(presentFirst(sentMessages(presentAt(chat.calls, 1))).content)).toContain(LOG);
    });

    it("replays the divider between the two assistant messages of the turn, with two ids, and never the log", async () => {
        await runInProcessTurn(depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing(LOG)), params());

        const replay = storedMessagesToChat(await storedRows());

        expect(replay.map((message) => message.role)).toEqual(["user", "assistant", "system", "assistant"]);
        expect(presentAt(replay, 1).id).not.toBe(presentAt(replay, 3).id);
        const [compactionPart] = presentAt(replay, 2).parts;
        if (compactionPart?.type !== "data-compaction") throw new Error("the turn did not store the compaction part");
        const { durationMs, ...storedPart } = compactionPart;
        expect(storedPart).toEqual({ type: "data-compaction", id: presentAt(replay, 2).id, status: "done", tokensBefore: OVER, trigger: "mid-turn" });
        expect(durationMs).toBeTypeOf("number");
        expect(JSON.stringify(replay)).not.toContain(LOG);
    });

    it("starts the next turn with the observation marker and its records, then the later rounds, then the new opening", async () => {
        await runInProcessTurn(depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing(LOG)), params());
        const next = scriptedModel([answer("next answer")]);

        await runInProcessTurn(depsFor(next, observing()), params({ userInput: "and now?" }));

        const sent = sentMessages(presentFirst(next.calls));
        expect(sent.map(kindOf)).toEqual(["observation-marker", "project-map", "memory-card", "assistant", "user"]);
        expect(contentText(presentFirst(sent).content)).toEndWith(LOG);
        expect(contentText(presentLast(sent).content)).toBe("and now?");
    });

    it("sends no text delta of the pass to the emit of the host", async () => {
        const deltas: string[] = [];

        await runInProcessTurn(
            depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing(LOG)),
            params({
                emit: (event) => {
                    if (event.type === "text-delta") deltas.push(event.text);
                },
            }),
        );

        expect(deltas).toEqual(["done"]);
    });

    it("puts the memory card into the record after the marker", async () => {
        (
            await createPostgresMemory({ pool }).write({
                scope: { kind: "analysis", analysisId: ANALYSIS_A },
                draft: { kind: "entry", type: "constraint", text: "Use an FDR of 0.01." },
                author: { kind: "person", id: "user-001" },
            })
        )._unsafeUnwrap();
        const chat = scriptedModel([overCall("tu-1"), answer("done")]);

        await runInProcessTurn(depsFor(chat, observing(LOG)), params());

        const after = sentMessages(presentLast(chat.calls));
        expect(after.map(kindOf)).toEqual(["observation-marker", "project-map", "memory-card"]);
        expect(contentText(presentAt(after, 2).content)).toContain("Use an FDR of 0.01.");
    });

    it("keeps the seed and the observation marker first on a report turn, and adds no working-memory record", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "A report", type: "report" }))._unsafeUnwrap();
        (await createThreadHistory(pool).appendTurn(THREAD, conversationRecordTurn("[Report Brief]\nDraft the methods section.")))._unsafeUnwrap();
        const chat = scriptedModel([overCall("tu-1"), answer("done")]);
        const observer = observing(LOG);

        await runInProcessTurn(depsFor(chat, observer), params());

        expect(contentText(presentLast(presentFirst(observer.calls).prompt).content)).not.toContain("Draft the methods section.");
        const after = sentMessages(presentLast(chat.calls));
        expect(after.map(kindOf)).toEqual(["user", "observation-marker", "project-map"]);
        expect(contentText(presentFirst(after).content)).toBe("[Report Brief]\nDraft the methods section.");
    });

    it("removes the marker of the last turn at a retract, and the next turn starts from the earlier marker", async () => {
        await runInProcessTurn(depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing("- [high] FIRST")), params());
        await runInProcessTurn(
            depsFor(scriptedModel([overCall("tu-2"), answer("done again")]), observing("- [high] SECOND")),
            params({ userInput: "once more" }),
        );
        expect((await storedRows()).map((row) => compactionMarkerOf(row.message)?.kind).filter((kind) => kind !== undefined)).toEqual([
            "observation",
            "observation",
        ]);

        (await createThreadHistory(pool).retractLastTurn(THREAD))._unsafeUnwrap();

        expect((await storedRows()).map((row) => kindOf(row.message)).filter((kind) => kind.endsWith("marker"))).toEqual(["observation-marker"]);
        const view = (await createThreadHistory(pool).loadRecent(THREAD))._unsafeUnwrap();
        expect(contentText(presentFirst(view).content)).toEndWith("- [high] FIRST");
    });

    it("runs a pass before the user message at a cold start with a large tail, and sends the user message after the marker", async () => {
        await storeMeasuredTurn(500, 31_000);
        const storedAtRequest: string[][] = [];
        const chat = scriptedModel([
            async () => {
                storedAtRequest.push((await storedRows()).map((row) => kindOf(row.message)));
                return answer("done");
            },
        ]);
        const observer = observing(LOG);

        // A cache policy of "off" makes each start of a thread with rows cold.
        await runInProcessTurn(depsFor(chat, observer), params({ promptCache: "off" }));

        expect(observer.calls).toHaveLength(2);
        expect(contentText(presentLast(presentFirst(observer.calls).prompt).content)).toContain('"text":"an earlier question');
        expect(storedAtRequest).toEqual([["user", "assistant", "observation-marker", "project-map", "memory-card", "user"]]);
        const task = presentFirst(chat.calls);
        expect(sentMessages(task).map(kindOf)).toEqual(["observation-marker", "project-map", "memory-card", "user"]);
        expect(contentText(presentLast(task.prompt).content)).toBe("compare the two groups");
        const marker = (await storedRows()).map((row) => compactionMarkerOf(row.message)).find((found) => found !== undefined);
        expect(marker).toMatchObject({ kind: "observation", tokensBefore: 500, trigger: "turn-start" });
    });

    it("runs no pass at a warm start with a large tail under the hard cap", async () => {
        await storeMeasuredTurn(500, 31_000);
        const observer = observing();

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params());

        expect(observer.calls).toHaveLength(0);
    });

    it("scenario: a return after the TTL is cold — a start 2 hours after the last row runs a pass with the 1-hour cache", async () => {
        await storeMeasuredTurn(500, 31_000);
        const observer = observing(LOG);

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params({ startedAtMs: Date.now() + 2 * 3_600_000 }));

        expect(observer.calls).toHaveLength(2);
    });

    it("scenario: a return inside the TTL is warm — a start 10 minutes after the last row runs no pass with the 1-hour cache", async () => {
        await storeMeasuredTurn(500, 31_000);
        const observer = observing();

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params({ startedAtMs: Date.now() + 10 * 60_000 }));

        expect(observer.calls).toHaveLength(0);
    });

    it("scenario: a thread model does not move the observer — the pass goes to the observer, and the chat to the model of the thread", async () => {
        (await createThreadStore(pool).createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "A chat" }))._unsafeUnwrap();
        (await createThreadStore(pool).setModel(THREAD, "large-2"))._unsafeUnwrap();
        await storeMeasuredTurn(OVER);
        const host = scriptedModel([]);
        const pinned = scriptedModel([answer("done")], { modelId: "large-2" });
        const observer = observing(LOG);
        const deps = depsFor({ ...host, provider: { ...host.provider, withModel: () => pinned.provider } }, observer);

        await runInProcessTurn(deps, params());

        expect(observer.calls).toHaveLength(2);
        expect(pinned.calls).toHaveLength(1);
        expect(host.calls).toHaveLength(0);
    });

    it("runs no pass at a cold start with a small tail", async () => {
        await storeMeasuredTurn(500);
        const observer = observing();

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params({ promptCache: "off" }));

        expect(observer.calls).toHaveLength(0);
    });

    it("opens the turn record on the user message after a turn-start pass, and stores the author on that row", async () => {
        await storeMeasuredTurn(OVER);

        const result = await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observing(LOG)), params({ author: "dr.chen@lab.example" }));

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "done" }, opened: true });
        const rows = await storedRows();
        expect(rows.map((row) => kindOf(row.message))).toEqual(["user", "assistant", "observation-marker", "project-map", "memory-card", "user", "assistant"]);
        expect(rows.flatMap((row) => (row.turn === undefined ? [] : [row.seq]))).toEqual([presentAt(rows, 5).seq]);
        expect(presentAt(rows, 5).turn).toMatchObject({ status: "done" });
        expect(presentAt(rows, 5).message.content).toBe("compare the two groups");
        expect(rows.flatMap((row) => (row.author === undefined ? [] : [[row.seq, row.author]]))).toEqual([[presentAt(rows, 5).seq, "dr.chen@lab.example"]]);
        const replay = storedMessagesToChat(rows);
        expect(replay.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
    });

    it("shows a turn-start compaction as failed when its marker does not land, and stores the turn", async () => {
        await storeMeasuredTurn(OVER);
        const forwarded: TurnEvent[] = [];
        const failing = poolFailingOnce((values) => JSON.stringify(values).includes("[Observation Log]"));

        await runInProcessTurn(
            { ...depsFor(scriptedModel([answer("done")]), observing(LOG)), pool: failing.pool },
            params({ emit: (event) => void forwarded.push(event) }),
        );

        const statuses = forwarded.flatMap((event) => (event.type === "data-compaction" ? [parseUnknownRecord(event.data)?.status] : []));
        expect(statuses).toEqual(["running", "done", "failed"]);
        expect(storedMessagesToChat(await storedRows()).map((message) => message.role)).toEqual(["user", "assistant"]);
    });

    it("keeps the marker of a turn-start pass at a retract of that turn, and the next turn starts from it", async () => {
        await storeMeasuredTurn(OVER);
        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observing(LOG)), params());

        (await createThreadHistory(pool).retractLastTurn(THREAD))._unsafeUnwrap();

        expect((await storedRows()).map((row) => kindOf(row.message))).toEqual(["user", "assistant", "observation-marker", "project-map", "memory-card"]);
        const view = (await createThreadHistory(pool).loadRecent(THREAD))._unsafeUnwrap();
        expect(kindOf(presentFirst(view))).toBe("observation-marker");
    });

    /** The frames of the compaction before and after the `message-start` of `messageId`. */
    function compactionAround(forwarded: readonly TurnEvent[], messageId: string | undefined): { before: TurnEvent[]; after: TurnEvent[] } {
        const start = forwarded.findIndex((event) => event.type === "message-start" && event.messageId === messageId);
        if (start === -1) throw new Error(`the stream announced no id ${String(messageId)}`);
        const compaction = (events: readonly TurnEvent[]) => events.filter((event) => event.type === "data-compaction");
        return { before: compaction(forwarded.slice(0, start)), after: compaction(forwarded.slice(start)) };
    }

    /** The stored display of the thread with no random id, no time, and no measured duration, thus two runs of one script compare equal. */
    async function storedDisplay(): Promise<unknown> {
        const varying = new Set(["id", "createdAt", "durationMs"]);
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the replacer masks the fields that vary between runs, and the schema-parse helper takes no replacer.
        return JSON.parse(JSON.stringify(storedMessagesToChat(await storedRows()), (key, value: unknown) => (varying.has(key) ? `<${key}>` : value)));
    }

    it("announces the user id and each assistant id of a mid-turn compaction, and the stored messages carry exactly those ids", async () => {
        const forwarded: TurnEvent[] = [];

        await runInProcessTurn(
            depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observing(LOG)),
            params({ emit: (event) => void forwarded.push(event) }),
        );

        const replay = storedMessagesToChat(await storedRows());
        const announced = announcedIds(forwarded);
        expect(replay.map((message) => message.role)).toEqual(["user", "assistant", "system", "assistant"]);
        expect(announced.assistant).toHaveLength(2);
        expect(replay.filter((message) => message.role !== "system").map((message) => message.id)).toEqual([...announced.user, ...announced.assistant]);
        // The two parts of the compaction stream under the first assistant id, before the second id.
        expect(compactionAround(forwarded, announced.assistant[1])).toMatchObject({
            before: [{ data: { status: "running", trigger: "mid-turn" } }, { data: { status: "done", trigger: "mid-turn" } }],
            after: [],
        });
        expect(await storedDisplay()).toEqual(MID_TURN_DISPLAY);
    });

    it("announces each id that a turn-start compaction turn stores, and the stream names one assistant id with no stored message", async () => {
        await storeMeasuredTurn(OVER);
        const forwarded: TurnEvent[] = [];

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observing(LOG)), params({ emit: (event) => void forwarded.push(event) }));

        const announced = announcedIds(forwarded);
        // The stream announces the user id and a first assistant id before the `running` part of the compaction, thus before
        // the turn opens. The two parts of the compaction stream under that id. The marker round gives a second assistant
        // id, and the stream announces it after the `done` part.
        expect(forwarded.slice(0, 3)).toMatchObject([
            { type: "message-start", role: "user" },
            { type: "message-start", role: "assistant" },
            { type: "data-compaction", data: { status: "running", trigger: "turn-start" } },
        ]);
        expect(announced.assistant).toHaveLength(2);
        expect(compactionAround(forwarded, announced.assistant[1])).toMatchObject({
            before: [{ data: { status: "running", trigger: "turn-start" } }, { data: { status: "done", trigger: "turn-start" } }],
            after: [],
        });
        const replay = storedMessagesToChat(await storedRows());
        expect(replay.map((message) => message.role)).toEqual(["system", "user", "assistant"]);
        expect(replay[1]?.id).toBe(announced.user[0]);
        expect(replay[2]?.id).toBe(announced.assistant[1]);
        const donePart = forwarded.find((event) => {
            if (event.type !== "data-compaction") return false;
            const record = parseUnknownRecord(event.data);
            return record !== undefined && record.status === "done" && record.id === replay[0]?.id;
        });
        expect(donePart).toBeDefined();
        expect(await storedDisplay()).toEqual(TURN_START_DISPLAY);
    });

    it("stores no marker, no user message, and no turn record when an abort ends the turn-start pass", async () => {
        await storeMeasuredTurn(OVER);
        const controller = new AbortController();

        const result = await runInProcessTurn(depsFor(scriptedModel([]), scriptedModel([abortedBy(controller)])), params({ signal: controller.signal }));

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "aborted" }, opened: false });
        if (result.kind !== "ran") throw new Error("unreachable");
        expect(result.fallbackText ?? "").toBe("");
        const rows = await storedRows();
        expect(rows.map((row) => kindOf(row.message))).toEqual(["user", "assistant"]);
        expect(rows.some((row) => row.turn !== undefined)).toBe(false);
    });

    it("runs no turn-start pass at the hard cap of the agent", async () => {
        await storeMeasuredTurn(HARD_CAP);
        const observer = observing();

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params());

        expect(observer.calls).toHaveLength(0);
    });

    it("runs a pass at 90% of a context window that the provider reports below the hard cap", async () => {
        await storeMeasuredTurn(HARD_CAP);
        const observer = observing(LOG);

        await runInProcessTurn(depsFor(scriptedModel([answer("done")], { capabilities: { contextWindow: 1_000 } }), observer), params());

        expect(observer.calls).toHaveLength(2);
    });

    it("runs a turn-start pass on a report thread past the hard cap, and the observer reads no seed", async () => {
        const store = createThreadStore(pool);
        (await store.createThread({ userId: "user-001", threadId: THREAD, analysisId: ANALYSIS_A, title: "A report", type: "report" }))._unsafeUnwrap();
        (await createThreadHistory(pool).appendTurn(THREAD, conversationRecordTurn("[Report Brief]\nDraft the methods section.")))._unsafeUnwrap();
        await storeMeasuredTurn(OVER);
        const observer = observing(LOG);

        await runInProcessTurn(depsFor(scriptedModel([answer("done")]), observer), params());

        expect(contentText(presentLast(presentFirst(observer.calls).prompt).content)).not.toContain("Draft the methods section.");
        const marker = (await storedRows()).map((row) => compactionMarkerOf(row.message)).find((found) => found !== undefined);
        expect(marker).toMatchObject({ kind: "observation", trigger: "turn-start" });
    });

    it("closes the turn aborted with no marker when an abort ends a mid-turn pass", async () => {
        const controller = new AbortController();

        const result = await runInProcessTurn(
            depsFor(scriptedModel([overCall("tu-1")]), scriptedModel([abortedBy(controller)])),
            params({ signal: controller.signal }),
        );

        expect(result).toMatchObject({ kind: "ran", outcome: { status: "aborted" } });
        if (result.kind !== "ran") throw new Error("unreachable");
        expect(result.fallbackText ?? "").toBe("");
        const rows = await storedRows();
        expect(rows.map((row) => kindOf(row.message))).toEqual(["user", "project-map", "memory-card", "assistant", "tool", "user"]);
        expect(presentFirst(rows).turn?.status).toBe("aborted");
    });

    it("runs no pass on a thread whose agent declares no compaction rules", async () => {
        await storeMeasuredTurn(OVER);
        const observer = observing();
        const { compaction: _compaction, ...noRules } = conversationAgent();

        await runInProcessTurn(
            depsFor(scriptedModel([overCall("tu-1"), answer("done")]), observer, { forThread: () => ok(fixedTurnAgent(noRules)) }),
            params(),
        );

        expect(observer.calls).toHaveLength(0);
        expect((await storedRows()).some((row) => compactionMarkerOf(row.message) !== undefined)).toBe(false);
    });

    it("gives no policy to a sub-agent loop of the turn", async () => {
        const SUB_PROMPT = "You are the test sub-agent.";
        const model = scriptedModel([callTools(toolCall("tu-1", "delegate", {})), answer("sub answer"), answer("done")]);
        const observer = observing();
        const delegate = defineTool({
            id: "delegate",
            description: "Run a sub-agent over a brief whose last request passed the hard cap.",
            inputSchema: z.object({}),
            view: "none",
            describeCall: "none",
            execute: async (_input, ctx) => {
                const sub = await runLoop(
                    { id: "sub-agent", systemPrompt: SUB_PROMPT, model: "claude-test", tools: [], maxIterations: 2 },
                    [
                        { role: "user", content: "brief" },
                        withRequestInputTokens({ role: "assistant", content: [{ type: "text", text: "noted" }] }, OVER),
                        { role: "user", content: "go on" },
                    ],
                    forSubAgent(ctx.session, "sub-agent"),
                    { provider: model.provider, signal: ctx.signal, emit: ctx.emit },
                );
                return ok({ answer: sub.finish.reason });
            },
        });
        const resolver: ThreadAgentResolver = { forThread: () => ok(fixedTurnAgent({ ...conversationAgent(), tools: [delegate] })) };

        await runInProcessTurn(depsFor(model, observer, resolver), params());

        expect(model.calls.map((call) => systemOf(call).content === SUB_PROMPT)).toEqual([false, true, false]);
        expect(observer.calls).toHaveLength(0);
    });
});
