import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { DBOS } from "@dbos-inc/dbos-sdk";
import { err, ok } from "neverthrow";
import { z } from "zod";

import { executionLeft, recoverAtCrashPoint } from "../../__tests__/setup/dbos-crash.js";
import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { registerUnder } from "../../__tests__/setup/registrations.js";
import { SHORT_WAIT_TIMES } from "../../__tests__/setup/wait-times.js";
import { fixedTurnAgent } from "../../agents/turn-agent.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createNoopUsageRecorder } from "../../billing/noop-usage-recorder.js";
import { createTurnFiles, type TurnFiles } from "../../execution/turn-files.js";
import { createSignalListener, type SignalListener } from "../../inbox/signals.js";
import type { AgentDefinition } from "../../loop/types.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { hashOf } from "../../provenance/event-id.js";
import type { ChatProvider } from "../../providers/types.js";
import type { DraftDocument } from "../../report-model/draft.js";
import { createFixtureResolver } from "../../report-model/fixture-resolver.js";
import { createReportSessionStateStore, type ReportSessionState } from "../../state/report-session-state.js";
import { createReportVersionStore } from "../../state/report-versions.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../testing.js";
import { createAskGateway } from "../../tools/approval/gateway.js";
import { defineTool, type Tool } from "../../tools/define-tool.js";
import { createReportAuthoringTools, refuseSecondRunOf } from "../../tools/report-authoring/authoring-tools.js";
import { createRecordVersionTool } from "../../tools/report-session/record-version.js";
import { createReportScriptTools } from "../../tools/report-session/script-tools.js";
import { createScriptScratch } from "../../tools/script/scratch.js";
import { createStartReportSessionTool } from "../../tools/start-report-session.js";
import { diskReads, refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { reportSessionDir } from "../../workspace/paths.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { reportSessionSeeds } from "../__fixtures__/report-session-seeds.js";
import { registerChatTurns } from "../chat-turn-workflow.js";
import { createReportSessionRuntime } from "../report-session-runtime.js";

// DBOS refuses a registration after its launch, thus an engine that an earlier file launched stops first.
if (DBOS.isInitialized()) await DBOS.shutdown();

const ANALYSIS = randomUUID();
const PINNED = "runs/r1/s1/output/de.csv";
const SECTION = { kind: "section" as const, id: "s1", title: "Plan", blocks: [{ kind: "text" as const, id: "t1", content: { prose: "One." } }] };
const DRAFT: DraftDocument = { title: "The report", sections: [SECTION] };

let rig: DbosTestRig;
let root = "";
let provider: ChatProvider = scriptedModel([]).provider;
let signals: SignalListener | undefined;
let conversation: AgentDefinition;
let report: AgentDefinition;
let turnFiles: TurnFiles;

/** The tool that stops the host after its act, and before the turn has the result of the call, and how many of its calls that takes. */
let crashing: { readonly tool: string; calls: number } | undefined;
let parked = false;
/** How many of the next lookups fail. */
let failingLookups = 0;

function thenCrash(tool: Tool): Tool {
    return {
        ...tool,
        execute: async (input, ctx) => {
            const result = await tool.execute(input, ctx);
            if (crashing?.tool !== tool.id || --crashing.calls > 0) return result;
            crashing = undefined;
            failingLookups = 2;
            parked = true;
            if (!ctx.signal.aborted) await new Promise<void>((resolve) => ctx.signal.addEventListener("abort", () => resolve(), { once: true }));
            throw new Error("the host stopped");
        },
    };
}

/** A lookup of a service that is away for two calls after the host stopped. */
const lookup = defineTool({
    id: "lookup",
    description: "A lookup.",
    inputSchema: z.object({}),
    concurrent: true,
    view: "none",
    describeCall: "none",
    execute: () => Promise.resolve(failingLookups-- > 0 ? err({ error: "the service is away", retryable: true }) : ok({})),
});

const turns = registerUnder("report-tool-recovery", () =>
    registerChatTurns({
        // The turns register before the launch of the engine, and the rig has its pool only after it.
        pool: { query: (statement, values) => rig.pool.query(statement, values), connect: () => rig.pool.connect() },
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        readAccess: refusingReadAccess,
        agents: {
            forThread: (threadType) => {
                if (threadType === "conversation") return ok(fixedTurnAgent(conversation));
                return threadType === "report" ? ok(fixedTurnAgent(report)) : err({ type: "unregistered_thread_type", threadType });
            },
        },
        get provider() {
            return provider;
        },
        observer: { provider: scriptedModel([]).provider, model: "small-test" },
        usageRecorder: createNoopUsageRecorder(),
        signals: () => (signals ??= createSignalListener(rig.pool)),
        credentialFor: () => ({ identity: { user: "u-1", org: "org-1" }, auth: makeLocalAuth() }),
        get askGateway() {
            return createAskGateway({ pool: rig.pool });
        },
        get turnFiles() {
            return turnFiles;
        },
        waitTimes: SHORT_WAIT_TIMES,
    }),
);

beforeAll(async () => {
    rig = await setupDbosForTests("report_tool_recovery");
    root = await mkdtemp(join(tmpdir(), "report-tool-recovery-"));
    const { pool } = rig;
    const runtime = createReportSessionRuntime({ pool, readAccess: refusingReadAccess });
    const { gateway, derivations } = runtime;
    const resolveWorkspaceRoot = (): Promise<string> => Promise.resolve(root);
    const reads = diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) });
    const threads = createThreadStore(pool);
    const provRecorder = keepingRecorder(pool);
    turnFiles = createTurnFiles({ provRecorder, readAccess: createReadAccess(reads), pool, logger: silentLogger });
    const { add_block, remove_block, set_title, read_outline, read_block } = createReportAuthoringTools(gateway, { provRecorder });
    const agent = { systemPrompt: "Test.", model: "scripted-model", maxIterations: 4 };
    conversation = {
        ...agent,
        id: "conversation-agent",
        tools: [thenCrash(createStartReportSessionTool({ pool, anchorSession: (threadId, session) => runtime.ensureSessionState(threadId, session) }))],
    };
    report = {
        ...agent,
        id: "report-session",
        tools: [
            // The report agent has the edits in its scripts only. Here the model can also make one with a call of its own.
            thenCrash(add_block),
            thenCrash(remove_block),
            thenCrash(
                createRecordVersionTool({
                    gateway,
                    store: createReportVersionStore({ pool }),
                    threads,
                    pool,
                    resolveWorkspaceRoot,
                    readAccess: createReadAccess(reads),
                    makeResolver: () => Promise.resolve(createFixtureResolver()),
                    provRecorder,
                }),
            ),
        ],
        scriptTools: [
            add_block,
            remove_block,
            set_title,
            read_outline,
            read_block,
            lookup,
            ...createReportScriptTools({ gateway, workspaceFs: createWorkspaceFilesystem(reads), resolveWorkspaceRoot, derivations, provRecorder }),
        ].map(thenCrash),
        scriptScratch: createScriptScratch({ resolveWorkspaceRoot, sessionDir: reportSessionDir, provRecorder }),
        refuseScript: refuseSecondRunOf(gateway),
    };
});

afterAll(async () => {
    await signals?.close();
    await rm(root, { recursive: true, force: true });
    await rig.drop();
});

/** A report thread with a pinned table, and with a draft when the case needs one. */
async function reportThread(draft?: DraftDocument): Promise<string> {
    const parentThreadId = randomUUID();
    const threadId = randomUUID();
    const threads = createThreadStore(rig.pool);
    await reportSessionSeeds(rig.pool, threads).seedConversation(parentThreadId, ANALYSIS, "Chat");
    (await threads.createThread({ userId: "u-1", threadId, analysisId: ANALYSIS, type: "report", parentThreadId, parentSeq: 1 }))._unsafeUnwrap();
    const store = createReportSessionStateStore({ pool: rig.pool });
    const snapshot = { artifacts: { [PINNED]: { hash: `sha256:${"0a".repeat(32)}` } } };
    (await store.writeSnapshot({ threadId, analysisId: ANALYSIS, snapshot }))._unsafeUnwrap();
    if (draft !== undefined) (await store.persistDocument({ threadId, document: draft, expected: null }))._unsafeUnwrap();
    return threadId;
}

async function stateOf(threadId: string): Promise<ReportSessionState | null> {
    return (await createReportSessionStateStore({ pool: rig.pool }).readState(threadId))._unsafeUnwrap();
}

/** The kept facts of a report thread, each one as the last part of its event id. */
async function factsOf(threadId: string): Promise<string[]> {
    const { rows } = await rig.pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events WHERE scope = $1 ORDER BY seq", [`chat:${threadId}`]);
    return rows.map(({ event_id }) => event_id.slice(event_id.indexOf("/") + 1));
}

/** The facts of a report thread that are an act on the report. */
const actsOf = async (threadId: string): Promise<string[]> => (await factsOf(threadId)).filter((fact) => fact !== "interrupted" && !fact.startsWith("script:"));

const blockIdsOf = async (threadId: string): Promise<string[]> =>
    ((await stateOf(threadId))?.document?.sections ?? []).flatMap((section) => [section.id, ...section.blocks.map(({ id }) => id)]);

async function startTurn(threadId: string): Promise<string> {
    const session = {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis" as const, analysisId: ANALYSIS, projectId: "p1" },
        auth: makeLocalAuth(),
    };
    const started = await turns.open(session, { analysisId: ANALYSIS, messageId: randomUUID(), threadId, userInput: "go" });
    if (started.kind !== "started") throw new Error(`the turn did not start: ${started.kind}`);
    return started.turnId;
}

/** Runs one call in a turn that stops after the act of the `calls`-th call of `tool`, recovers the turn, and gives what the model reads as the result of the call. */
async function crashAfter(tool: string, threadId: string, call: ReturnType<typeof toolCall>, calls = 1): Promise<string> {
    crashing = { tool, calls };
    failingLookups = 0;
    parked = false;
    const scripted = scriptedModel([callTools(call), reply([text("Done.")])]);
    provider = scripted.provider;
    const turnId = await startTurn(threadId);
    const handle = await recoverAtCrashPoint(turnId, () => parked, { ended: executionLeft(turnId, 15_000), timeoutMs: 15_000 });
    await handle.getResult();
    return JSON.stringify(scripted.calls[1]?.prompt.filter(({ role }) => role === "tool"));
}

const script = (code: string, id = "c1"): ReturnType<typeof toolCall> => toolCall(id, "run_script", { description: "A script.", code });
const derive = (name: string): string => `return await tools.write_derived({ name: "${name}", rows: [{ n: 1 }], inputs: ["${PINNED}"] });`;

/** What the agent reads when an earlier run of its script changed the report. */
const NOT_AGAIN = "Thus the script did not run again";

describe("scenario: a script whose first run changed the report", () => {
    const TWO_TEXTS: DraftDocument = {
        ...DRAFT,
        sections: [{ ...SECTION, blocks: [...SECTION.blocks, { kind: "text", id: "t2", content: { prose: "Two." } }] }],
    };
    const addNew = `await tools.add_block({ block: { kind: "text", id: "t9", content: { prose: "New." } }, parentId: "s1" });`;
    const removeOld = `await tools.remove_block({ targetId: "t1" });`;
    const removeTexts = `const { outline } = await tools.read_outline({});
        for (const { id, kind } of outline) if (kind === "text") await tools.remove_block({ targetId: id });`;
    const guarded = `const { outline } = await tools.read_outline({});
        if (outline.some(({ id }) => id === "t9")) return "nothing to do";
        ${addNew}
        ${removeOld}`;

    type Case = { name: string; draft: DraftDocument | undefined; code: string; stop: string; calls?: number; blocks: string[]; edits: string[] };

    it.each<Case>([
        {
            name: "adds a section",
            draft: undefined,
            code: `await tools.add_block({ block: ${JSON.stringify(SECTION)} });`,
            stop: "add_block",
            blocks: ["s1", "t1"],
            edits: ["add s1", "add t1"],
        },
        { name: "removes a text", draft: DRAFT, code: removeOld, stop: "remove_block", blocks: ["s1"], edits: ["remove t1"] },
        {
            name: "removes each text that the outline has",
            draft: TWO_TEXTS,
            code: removeTexts,
            stop: "remove_block",
            blocks: ["s1", "t2"],
            edits: ["remove t1"],
        },
        { name: "replaces each text", draft: DRAFT, code: `${removeTexts} ${addNew}`, stop: "add_block", blocks: ["s1", "t9"], edits: ["remove t1", "add t9"] },
        {
            name: "removes a text that is not there and then adds it",
            draft: DRAFT,
            code: `await tools.remove_block({ targetId: "t9" }); ${addNew}`,
            stop: "add_block",
            blocks: ["s1", "t1", "t9"],
            edits: ["add t9"],
        },
        {
            name: "makes two edits only when the outline does not have the first one",
            draft: DRAFT,
            code: guarded,
            stop: "add_block",
            blocks: ["s1", "t1", "t9"],
            edits: ["add t9"],
        },
        {
            name: "makes two edits only when the first block is not there",
            draft: DRAFT,
            code: `if ((await tools.read_block({ targetId: "t9" })).found) return "nothing to do"; ${addNew} ${removeOld}`,
            stop: "add_block",
            blocks: ["s1", "t1", "t9"],
            edits: ["add t9"],
        },
        {
            name: "tries a lookup again before it reads the outline",
            draft: DRAFT,
            code: `for (let n = 0; n < 3; n += 1) try { await tools.lookup({}); break; } catch {} ${guarded}`,
            stop: "add_block",
            blocks: ["s1", "t1", "t9"],
            edits: ["add t9"],
        },
        {
            name: "makes its refused edit possible with a table",
            draft: DRAFT,
            code: `const add = () => tools.add_block({ block: { kind: "table", id: "t9", binding: { kind: "artifact-table", path: "DERIVED/a.csv" } }, parentId: "s1" });
                if (!(await add()).applied) { await tools.write_derived({ name: "a.csv", rows: [{ n: 1 }], inputs: ["${PINNED}"] }); await add(); ${removeOld} }`,
            stop: "add_block",
            calls: 2,
            blocks: ["s1", "t1", "t9"],
            edits: ["add t9"],
        },
    ])("a script that $name: the report keeps each landed edit, and the agent reads what landed", async ({ draft, code, stop, calls, blocks, edits }) => {
        const threadId = await reportThread(draft);

        const answered = await crashAfter(stop, threadId, script(code.replaceAll("DERIVED", `report-sessions/${threadId}/derived`)), calls);

        expect(await blockIdsOf(threadId)).toEqual(blocks);
        expect((await actsOf(threadId)).filter((act) => !act.startsWith("table:"))).toEqual(
            edits.map((edit) => edit.split(" ")).map(([act = "", id = ""]) => `${act}:${hashOf(id)}`),
        );
        expect(answered).toContain(NOT_AGAIN);
        expect(answered).toContain(edits.map((edit) => edit.replace(" ", "-block ")).join(", "));
        expect(await factsOf(threadId)).toContain("interrupted");
    });

    it.each([
        [
            "derives a table with another name in each run",
            "return await tools.write_derived({ name: `${Math.random()}.csv`, rows: [{ n: 1 }], inputs: [PINNED] });",
        ],
        [
            "makes its refused edit possible with a table, and stops before the edit",
            `const add = () => tools.add_block({ block: { kind: "table", id: "t9", binding: { kind: "artifact-table", path: "DERIVED/a.csv" } }, parentId: "s1" });
                if (!(await add()).applied) { await tools.write_derived({ name: "a.csv", rows: [{ n: 1 }], inputs: [PINNED] }); await add(); ${removeOld} }`,
        ],
    ])("a script that %s: the session and the log have the one table, and the agent reads its path", async (_name, code) => {
        const threadId = await reportThread(DRAFT);

        const answered = await crashAfter(
            "write_derived",
            threadId,
            script(`const PINNED = "${PINNED}"; ${code.replaceAll("DERIVED", `report-sessions/${threadId}/derived`)}`),
        );

        const paths = ((await stateOf(threadId))?.derivations ?? []).map(({ outputPath }) => outputPath);
        expect(paths).toHaveLength(1);
        expect(await blockIdsOf(threadId)).toEqual(["s1", "t1"]);
        expect(answered).toContain(NOT_AGAIN);
        expect(answered).toContain(`The changes of that run: derive ${paths[0] ?? "no table"}`);
        expect((await actsOf(threadId)).map((act) => act.split(":")[0])).toEqual(["table"]);
        expect(await factsOf(threadId)).toContain("interrupted");
    });

    it("keeps the first title in the report and in the log", async () => {
        const threadId = await reportThread(DRAFT);

        const answered = await crashAfter("set_title", threadId, script("return await tools.set_title({ title: `Title ${Math.random()}` });"));

        expect(answered).toContain(NOT_AGAIN);
        expect(answered).toContain("set-title");
        const titles = (await keptFacts(rig.pool, ANALYSIS))
            .filter(({ eventId }) => eventId.endsWith("/title"))
            .map(({ delta }) => JSON.stringify(delta))
            .filter((delta) => delta.includes(threadId));
        expect(titles).toHaveLength(1);
        expect(titles[0]).toContain((await stateOf(threadId))?.document?.title ?? "no title");
    });
});

it("scenario: a script whose first run changed nothing runs again", async () => {
    const threadId = await reportThread(DRAFT);
    const code = `await tools.read_outline({}); return await tools.add_block({ block: { kind: "text", id: "t9", content: { prose: "New." } }, parentId: "s1" });`;

    const answered = await crashAfter("read_outline", threadId, script(code));

    expect(await blockIdsOf(threadId)).toEqual(["s1", "t1", "t9"]);
    expect(answered).toContain("applied");
    expect(answered).not.toContain(NOT_AGAIN);
});

it("scenario: one call id two times in one turn, and each script does its edit", async () => {
    const threadId = await reportThread();
    const add = (id: string) => script(`return await tools.add_block({ block: { kind: "section", id: "${id}", title: "${id}", blocks: [] } });`, "call_0");
    provider = scriptedModel([callTools(add("s1")), callTools(add("s2")), reply([text("Done.")])]).provider;

    await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();

    expect(await blockIdsOf(threadId)).toEqual(["s1", "s2"]);
    expect(await actsOf(threadId)).toEqual([`add:${hashOf("s1")}`, `add:${hashOf("s2")}`]);
});

it("scenario: one call id for a version, an edit, and a second version, and the log has each of them", async () => {
    const threadId = await reportThread(DRAFT);
    const record = toolCall("call_0", "record_report_version", {});
    const edit = script(`return await tools.add_block({ block: { kind: "text", id: "t9", content: { prose: "Two." } }, parentId: "s1" });`, "call_0");
    provider = scriptedModel([callTools(record), callTools(edit), callTools(record), reply([text("Done.")])]).provider;

    await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();

    expect(await actsOf(threadId)).toEqual(["version", `add:${hashOf("t9")}`, "version"]);
    const version = (await createReportVersionStore({ pool: rig.pool }).getThreadVersion(threadId))._unsafeUnwrap();
    expect(version?.document.sections[0]?.blocks.map(({ id }) => id)).toContain("t9");
});

describe("scenario: a rerun in a chat turn", () => {
    it("start_report_session: one report session, and the call says that it started", async () => {
        const threadId = randomUUID();
        await reportSessionSeeds(rig.pool, createThreadStore(rig.pool)).seedConversation(threadId, ANALYSIS, "Chat");
        const brief = { title: "The report", objective: "Tell the plan", audience: ["The lab"], findings: [], exclusions: [], openQuestions: [] };

        const answered = await crashAfter("start_report_session", threadId, toolCall("c1", "start_report_session", brief));

        const { threads } = (
            await createThreadStore(rig.pool).listThreads({ analysisId: ANALYSIS, type: "report", parentThreadId: threadId, page: 0, perPage: 10 })
        )._unsafeUnwrap();
        expect(threads).toHaveLength(1);
        expect(answered).toContain("started");
        expect(answered).not.toContain("existing-session");
    });

    it("add_block: one block, and the call gets the landing", async () => {
        const threadId = await reportThread();

        const answered = await crashAfter("add_block", threadId, toolCall("c1", "add_block", { block: SECTION }));

        expect((await stateOf(threadId))?.document?.sections).toEqual([SECTION]);
        expect(answered).toContain('"applied":true');
    });

    it("remove_block: the call gets the landing", async () => {
        const threadId = await reportThread(DRAFT);

        const answered = await crashAfter("remove_block", threadId, toolCall("c1", "remove_block", { targetId: "t1" }));

        expect((await stateOf(threadId))?.document?.sections).toEqual([{ ...SECTION, blocks: [] }]);
        expect(answered).toContain('"applied":true');
    });

    it("record_report_version: one version, and it replaced none", async () => {
        const threadId = await reportThread(DRAFT);

        const answered = await crashAfter("record_report_version", threadId, toolCall("c1", "record_report_version", {}));

        const version = (await createReportVersionStore({ pool: rig.pool }).getThreadVersion(threadId))._unsafeUnwrap();
        expect(answered).toContain(version?.versionId ?? "no version");
        expect(answered).toContain('"replaced":false');
    });
});

it("scenario: one call id in two turns, and each turn derives its table", async () => {
    const threadId = await reportThread();
    for (const name of ["a.csv", "b.csv"]) {
        provider = scriptedModel([callTools(script(derive(name), "call_0")), reply([text("Done.")])]).provider;
        await DBOS.retrieveWorkflow(await startTurn(threadId)).getResult();
    }

    expect((await stateOf(threadId))?.derivations.map(({ outputPath }) => outputPath)).toEqual([
        `report-sessions/${threadId}/derived/a.csv`,
        `report-sessions/${threadId}/derived/b.csv`,
    ]);
});
