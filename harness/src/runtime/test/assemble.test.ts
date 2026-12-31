import { takeRegistrations } from "../../__tests__/setup/registrations.js";
import { testTurnScope, createInMemoryCatalog } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { afterAll, beforeAll, describe, expect, it, spyOn } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";

import type { ConfirmAccess, ResolveReadVolume, ThreadAgentResolver, UnregisteredThreadType } from "@inflexa-ai/harness";

import { makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";
import { createReportSessionRuntime } from "../../app/report-session-runtime.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { recordingRunLauncher } from "../../__tests__/setup/run-launcher.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import { conversationDeps, constructionSandbox, constructionWorkflows, refuseEmbedding } from "../__fixtures__/construction-core.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { upsertPlan } from "../../state/plans.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { assembleCoreRuntime, createThreadAgentResolver, type CoreRuntime, type CoreRuntimeDeps } from "../assemble.js";
import { fixedTurnAgent, type TurnAgent } from "../../agents/turn-agent.js";
import type { ThreadType } from "../../memory/thread-store.js";
import * as leasesModule from "../../sandbox/leases.js";
import * as downloadModule from "../../tools/downloads/download.js";
import * as sandboxStepModule from "../../workflows/sandbox-step.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { QUIET_LOOK } from "../../tasks/__fixtures__/look-ports.js";

// A fixed turn agent over a bare `AgentDefinition` stands in for the assembled conversation agent: the
// resolver only ever hands back the object the registry holds, so its internals
// never matter to resolution.
const conversationAgent: TurnAgent = fixedTurnAgent({
    id: "conversation",
    systemPrompt: "",
    model: "test/model",
    tools: [],
    maxIterations: 1,
});

// A fixed turn agent stands in for the assembled report agent, the same way
// `conversationAgent` stands in for the conversation agent.
const reportAgent: TurnAgent = fixedTurnAgent({
    id: "report-session",
    systemPrompt: "",
    model: "test/model",
    tools: [],
    maxIterations: 1,
});

// A registry that holds `conversation` and omits `report`. It exercises the
// refusal path: a resolver built over a registry with no entry for a type refuses.
function registry(): Partial<Record<ThreadType, TurnAgent>> {
    return { conversation: conversationAgent };
}

describe("createThreadAgentResolver", () => {
    it("resolves the conversation type to the assembled conversation agent", () => {
        const result = createThreadAgentResolver(registry()).forThread("conversation");
        expect(result.isOk()).toBe(true);
        expect(result._unsafeUnwrap()).toBe(conversationAgent);
    });

    it("returns one identity across repeated resolution", () => {
        const resolver = createThreadAgentResolver(registry());
        const first = resolver.forThread("conversation");
        const second = resolver.forThread("conversation");
        // Singleton semantics: both calls surface the same object, so a handle
        // captured at construction stays the one every turn resolves.
        expect(first._unsafeUnwrap()).toBe(second._unsafeUnwrap());
    });

    it("resolves the report type to the same assembled singleton across two calls", () => {
        const resolver = createThreadAgentResolver({ conversation: conversationAgent, report: reportAgent });
        const first = resolver.forThread("report");
        const second = resolver.forThread("report");
        expect(first.isOk()).toBe(true);
        expect(first._unsafeUnwrap()).toBe(reportAgent);
        // Singleton semantics: both calls surface the same report agent, so a
        // handle captured at construction stays the one every report turn resolves.
        expect(first._unsafeUnwrap()).toBe(second._unsafeUnwrap());
    });

    it("refuses an unregistered type with a typed error carrying the type", () => {
        // Reduce the Result to whichever branch fired: a registered type would
        // yield its agent, `report` yields its refusal.
        const reduced = createThreadAgentResolver(registry())
            .forThread("report")
            .match(
                (agent) => agent,
                (refusal) => refusal,
            );
        expect(reduced).toEqual({ type: "unregistered_thread_type", threadType: "report" });
    });
});

describe("the report session handle", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("assemble_report_session");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("anchors a seeded report thread through the exposed handle", async () => {
        const analysisId = "analysis-assemble";
        const threadId = "thread-assemble";
        (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId, type: "report" }))._unsafeUnwrap();

        // The exposed handle is the runtime's turn-start anchor. The assignment proves
        // that the `CoreRuntime` field type accepts it; a drift fails tsc.
        const handle: CoreRuntime["reportSession"] = createReportSessionRuntime({ pool, readAccess: refusingReadAccess });

        const ready = await handle.ensureSessionState(threadId, makeSession({ scope: { kind: "analysis", analysisId, projectId: "p1" } }));
        expect(ready.outcome).toBe("ready");
    });
});

describe("the report host-read cap dep", () => {
    it("carries an optional host-read cap, thus an embedder can tune the report resolver", () => {
        // The assignment proves that the deps surface accepts the cap. `assembleCoreRuntime` builds the
        // report resolver factory over it, thus a drift or a dropped field fails this at the type level and
        // takes the one wiring point with it.
        const withCap: Pick<CoreRuntimeDeps, "reportHostReadCapBytes"> = { reportHostReadCapBytes: 8 * 1024 * 1024 };
        expect(withCap.reportHostReadCapBytes).toBeDefined();
        // The cap is optional, thus the OSS default omits it and the resolver uses its 16 MiB default.
        const without: Pick<CoreRuntimeDeps, "reportHostReadCapBytes"> = {};
        expect(without.reportHostReadCapBytes).toBeUndefined();
    });
});

describe("the tool output store of the composition", () => {
    /** Each dep that the assembly reads at construction. No agent and no workflow runs in this case. */
    function coreDeps(): CoreRuntimeDeps {
        return {
            ...QUIET_LOOK,
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
    }

    it("gives the read volume gate of the host to the sandbox module", () => {
        const registrations = takeRegistrations();
        const module = spyOn(leasesModule, "createSandboxLeases");
        try {
            const resolveReadVolume: ResolveReadVolume = () => errAsync({ reason: "no machine starts in this case", suspend: false });
            const deps = coreDeps();
            assembleCoreRuntime({ ...deps, sandbox: { ...deps.sandbox, resolveReadVolume } });

            expect(module.mock.calls.map(([config]) => config.resolveReadVolume)).toEqual([resolveReadVolume]);
        } finally {
            module.mockRestore();
            registrations.restore();
        }
    });

    it("gives the access gate of the host to the sandbox module", () => {
        const registrations = takeRegistrations();
        const module = spyOn(leasesModule, "createSandboxLeases");
        try {
            const confirmAccess: ConfirmAccess = () => okAsync(undefined);
            const deps = coreDeps();
            assembleCoreRuntime({ ...deps, sandbox: { ...deps.sandbox, confirmAccess } });

            expect(module.mock.calls.map(([config]) => config.confirmAccess)).toEqual([confirmAccess]);
        } finally {
            module.mockRestore();
            registrations.restore();
        }
    });

    it("gives the recorder of the boot to the download tool of a chat and of a step", async () => {
        const registrations = takeRegistrations();
        const downloads = spyOn(downloadModule, "createDownloadTool");
        const steps = spyOn(sandboxStepModule, "registerSandboxStep");
        try {
            const notHere = (): never => {
                throw new Error("no fact comes in this case");
            };
            const recorder = { record: notHere, recordIn: notHere, recordOnce: notHere };
            const projectDownloads = { port: { folderOf: notHere, filesComplete: notHere } };
            const runtime = assembleCoreRuntime({ ...coreDeps(), projectDownloads }, recorder);
            await runtime.agents.forThread("conversation")._unsafeUnwrap().forTurn(testTurnScope());

            expect(downloads.mock.calls.map(([deps]) => deps.provRecorder)).toEqual([recorder]);
            expect(steps.mock.calls.map(([deps]) => deps.agentDeps.downloads?.provRecorder)).toEqual([recorder]);
        } finally {
            downloads.mockRestore();
            steps.mockRestore();
            registrations.restore();
        }
    });

    it("gives the conversation agent and the report agent read_tool_output", async () => {
        const registrations = takeRegistrations();
        try {
            const runtime = assembleCoreRuntime(coreDeps());

            for (const type of ["conversation", "report"] as const) {
                const agent = await runtime.agents.forThread(type)._unsafeUnwrap().forTurn(testTurnScope());
                expect(agent.tools.map((tool) => tool.id)).toContain("read_tool_output");
            }
        } finally {
            registrations.restore();
        }
    });
});

describe("the catalogs of the composition", () => {
    it("reads no catalog and no credential at the assembly, thus a host needs no session at the boot", () => {
        const registrations = takeRegistrations();
        try {
            const runtime = assembleCoreRuntime({
                ...QUIET_LOOK,
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: conversationDeps(),
                workflows: constructionWorkflows(),
                sandbox: constructionSandbox(),
                catalogs: {
                    for: () => {
                        throw new Error("the assembly read a catalog");
                    },
                },
            });
            expect(runtime.agents.forThread("conversation").isOk()).toBe(true);
        } finally {
            registrations.restore();
        }
    });
});

describe("the chat turns of the composition", () => {
    function chatDeps(): CoreRuntimeDeps {
        return {
            ...QUIET_LOOK,
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
    }

    it("registers the turn workflow and one workflow for each sub-agent kind, and gives the host the turn and pause surfaces", () => {
        const registrations = takeRegistrations();
        try {
            const runtime = assembleCoreRuntime(chatDeps());

            for (const name of ["chat-turn", "sub-agent.planner", "sub-agent.analogical-reasoner", "sub-agent.runner", "run-agent-turn"]) {
                expect(registrations.names).toContain(name);
            }
            // A host open of a run or a step thread gives agent_unresolved: only a wake turn or a call runs those agents.
            expect(runtime.agents.forThread("run").isErr()).toBe(true);
            expect(runtime.agents.forThread("step").isErr()).toBe(true);
            expect(Object.keys(runtime.chatTurns).sort()).toEqual([
                "answer",
                "attentionOf",
                "backgroundOf",
                "instancesOf",
                "interrupt",
                "open",
                "outcome",
                "read",
                "readCall",
                "readThread",
                "stop",
                "stopCall",
                "threadCursor",
                "withdraw",
            ]);
            expect(Object.keys(runtime.work).sort()).toEqual(["attention", "hold", "list", "listByAnalyses", "resume", "stop", "threadsWaitingForPerson"]);
        } finally {
            registrations.restore();
        }
    });
});

describe("the barrel resolution surface", () => {
    it("exports the resolver type, thus an embedder needs no deep path", () => {
        // The assignment proves that the barrel type accepts the built resolver. A
        // drift or a dropped export fails it at the type level.
        const resolver: ThreadAgentResolver = createThreadAgentResolver(registry());
        const outcome = resolver.forThread("report");
        expect(outcome.isErr()).toBe(true);
        // The barrel error type is the refusal type. Thus the error branch assigns to it.
        const refusal: UnregisteredThreadType | undefined = outcome.isErr() ? outcome.error : undefined;
        expect(refusal).toEqual({ type: "unregistered_thread_type", threadType: "report" });
    });
});

describe("the approval of the composition", () => {
    const ANALYSIS_ID = "analysis-approve";
    const THREAD_ID = "thread-approve";
    const PLAN_ID = "pln-0000000a";
    const plan = {
        analytical_narrative: "test plan",
        created_at: "2026-01-01T00:00:00Z",
        steps: [
            {
                id: "step-a",
                name: "Step a",
                track: "test",
                step_type: "analysis",
                question: "do a",
                acceptance_criteria: ["completes"],
                depends_on: [],
                agent: "analyst",
                maxSteps: 30,
            },
        ],
    };
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("assemble_approval"));
        (await upsertAnalysis(pool, ANALYSIS_ID))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ userId: "u-1", threadId: THREAD_ID, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
        (await upsertPlan(pool, { planId: PLAN_ID, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
    });

    afterAll(async () => {
        await drop();
    });

    it("starts the run through the run launcher of the conversation deps", async () => {
        const { runLauncher, launches } = recordingRunLauncher(pool);
        const runAuthorizer: RunAuthorizer = {
            authorize: () =>
                okAsync({
                    runSession: {
                        identity: { user: "u-1", org: "org-1" },
                        scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
                        provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                        runFrame: { runId: "run-assemble" },
                        auth: makeLocalAuth(),
                    },
                    mandateId: null,
                }),
            revoke: () => okAsync(undefined),
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        };
        const deps: CoreRuntimeDeps = {
            ...QUIET_LOOK,
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: {
                provider: unusedChatProvider(),
                observer: { provider: unusedChatProvider(), model: "test/small-model" },
                pool,
                embedding: refuseEmbedding(),
                workspaceFs: makeFakeWorkspaceFs(),
                canMakeRegion: () => okAsync(true),
                model: "test/model",
                resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
                runAuthorizer,
                runLauncher,
            },
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
        const registrations = takeRegistrations();
        try {
            const runtime = assembleCoreRuntime(deps);

            const approval = (
                await runtime.approvePlan({
                    analysisId: ANALYSIS_ID,
                    projectId: "p1",
                    threadId: THREAD_ID,
                    planId: PLAN_ID,
                    newestRunId: null,
                    identity: { user: "person-1", org: "org-1" },
                    auth: makeLocalAuth(),
                })
            )._unsafeUnwrap();

            expect(approval.started).toBe(true);
            expect(launches.map((launch) => launch.workflowId)).toEqual([approval.runId]);
        } finally {
            registrations.restore();
        }
    });
});

describe("the items of the session files of the composition", () => {
    it("writes the item of a derived table of the assembled report agent with no host notice, owned by the report thread", async () => {
        const { pool, drop } = await withSchema("assemble-report-ledger");
        const root = await mkdtemp(join(tmpdir(), "assemble-report-ledger-"));
        const registrations = takeRegistrations();
        try {
            const analysisId = "analysis-report-ledger";
            const threadId = "thread-report-ledger";
            (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
            (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId, type: "report" }))._unsafeUnwrap();
            expect(
                (
                    await createReportSessionRuntime({ pool, readAccess: refusingReadAccess }).ensureSessionState(
                        threadId,
                        makeSession({ scope: { kind: "analysis", analysisId, projectId: "p1" } }),
                    )
                ).outcome,
            ).toBe("ready");
            const runtime = assembleCoreRuntime({
                ...QUIET_LOOK,
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: { ...conversationDeps(), pool, resolveWorkspaceRoot: () => Promise.resolve(root) },
                workflows: constructionWorkflows(),
                sandbox: constructionSandbox(),
                catalogs: singleCatalog(createInMemoryCatalog()),
            });
            const agent = await runtime.agents.forThread("report")._unsafeUnwrap().forTurn(testTurnScope(analysisId));
            const writeDerived = agent.scriptTools?.find((tool) => tool.id === "write_derived");
            if (writeDerived === undefined) throw new Error("the report agent has no write_derived");
            const { ctx } = makeToolContext();
            const session = { ...ctx.session, scope: { kind: "analysis" as const, analysisId, projectId: "p1", threadId } };

            const written = await writeDerived.execute(
                { name: "by_group.csv", rows: [{ group: "a", n: 1 }], inputs: [] },
                { ...ctx, session, script: { code: "derive()", callId: ctx.invocationId, run: "run-1" } },
            );

            expect(written.isOk()).toBe(true);
            const { rows } = await pool.query("SELECT path, origin, thread_id FROM cortex_outputs WHERE analysis_id = $1", [analysisId]);
            expect(rows).toEqual([{ path: `report-sessions/${threadId}/derived/by_group.csv`, origin: "thread", thread_id: threadId }]);
        } finally {
            registrations.restore();
            await rm(root, { recursive: true, force: true });
            await drop();
        }
    });

    it("writes the item of a write_file write of the assembled conversation agent, and the host notice gets the file", async () => {
        const { pool, drop } = await withSchema("assemble-session-ledger");
        const root = await mkdtemp(join(tmpdir(), "assemble-ledger-"));
        const registrations = takeRegistrations();
        try {
            const synced: string[] = [];
            const runtime = assembleCoreRuntime({
                ...QUIET_LOOK,
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: { ...conversationDeps(), pool, resolveWorkspaceRoot: () => Promise.resolve(root) },
                workflows: constructionWorkflows(),
                sandbox: constructionSandbox(),
                catalogs: singleCatalog(createInMemoryCatalog()),
                syncSessionFile: (write) => {
                    synced.push(write.path);
                    return okAsync(undefined);
                },
            });
            const agent = await runtime.agents.forThread("conversation")._unsafeUnwrap().forTurn(testTurnScope());
            const writeFile = agent.tools.find((tool) => tool.id === "write_file");
            if (writeFile === undefined) throw new Error("the conversation agent has no write_file");
            const { ctx } = makeToolContext();
            const session = { ...ctx.session, scope: { kind: "analysis" as const, analysisId: "analysis-ledger", projectId: "p1", threadId: "thread-ledger" } };

            const written = await writeFile.execute({ path: "notes/summary.md", content: "# notes\n" }, { ...ctx, session });

            expect(written.isOk()).toBe(true);
            expect(synced).toEqual(["notes/summary.md"]);
            const { rows } = await pool.query("SELECT path, origin, thread_id FROM cortex_outputs WHERE analysis_id = 'analysis-ledger'");
            expect(rows).toEqual([{ path: "notes/summary.md", origin: "thread", thread_id: "thread-ledger" }]);
        } finally {
            registrations.restore();
            await rm(root, { recursive: true, force: true });
            await drop();
        }
    });

    it("passes the host resolveReportAsset through chat, report, and read paths", async () => {
        const { pool, drop } = await withSchema("assemble-resolve-asset");
        const root = await mkdtemp(join(tmpdir(), "assemble-asset-"));
        const registrations = takeRegistrations();
        try {
            const analysisId = "analysis-asset";
            const threadId = "thread-asset";
            const seen: string[] = [];
            const sentinel = "host-asset-resolver-called";
            const resolveReportAsset = (specifier: string): string => {
                seen.push(specifier);
                throw new Error(sentinel);
            };
            const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect width="10" height="10"/></svg>';
            const svgHash = `sha256:${createHash("sha256").update(svg).digest("hex")}`;
            await Bun.write(join(root, "de.csv"), "x,y\n1,2\n");
            await Bun.write(join(root, "scheme.svg"), svg);
            (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
            (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId, type: "report" }))._unsafeUnwrap();
            const store = createReportSessionStateStore({ pool });
            (await store.writeSnapshot({ threadId, analysisId, snapshot: { artifacts: { "scheme.svg": { hash: svgHash } } } }))._unsafeUnwrap();
            expect(
                (
                    await store.persistDocument({
                        threadId,
                        document: {
                            title: "Report",
                            sections: [
                                {
                                    kind: "section",
                                    id: "s1",
                                    title: "Intro",
                                    blocks: [
                                        {
                                            kind: "figure",
                                            id: "svg",
                                            binding: { kind: "artifact-file", path: "scheme.svg", hash: svgHash },
                                        },
                                    ],
                                },
                            ],
                        },
                        expected: null,
                    })
                )._unsafeUnwrap(),
            ).toBe("persisted");

            const workspaceFs = createWorkspaceFilesystem(
                diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
            );
            const runtime = assembleCoreRuntime({
                ...QUIET_LOOK,
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveReportAsset,
                conversation: { ...conversationDeps(), pool, workspaceFs, resolveWorkspaceRoot: () => Promise.resolve(root) },
                workflows: constructionWorkflows(),
                sandbox: constructionSandbox(),
                catalogs: singleCatalog(createInMemoryCatalog()),
            });
            const { ctx } = makeToolContext();
            const session = { ...ctx.session, scope: { kind: "analysis" as const, analysisId, projectId: "p1", threadId } };

            const convAgent = await runtime.agents.forThread("conversation")._unsafeUnwrap().forTurn(testTurnScope(analysisId));
            const showTool = convAgent.tools.find((tool) => tool.id === "show");
            if (showTool === undefined) throw new Error("the conversation agent has no show tool");
            const shown = await showTool.execute(
                { views: [{ view: { kind: "table", path: "de.csv", chart: { type: "scatter", x: "x", y: "y" } } }] },
                { ...ctx, session },
            );
            const shownOut = parseUnknownRecord(shown._unsafeUnwrap());
            expect(shownOut?.shown).toBe(false);
            expect(typeof shownOut?.reason === "string" ? shownOut.reason : "").toContain(sentinel);
            const afterChat = seen.length;
            expect(afterChat).toBeGreaterThan(0);

            const emptyView = { version: 1 as const, document: { title: "T", sections: [] }, values: {}, citations: {}, sources: [], markers: {} };
            await expect(runtime.reports.html(emptyView)).rejects.toThrow(sentinel);
            const afterHtml = seen.length;
            expect(afterHtml).toBeGreaterThan(afterChat);

            await expect(runtime.reports.docx(emptyView)).rejects.toThrow(sentinel);
            const afterDocx = seen.length;
            expect(afterDocx).toBeGreaterThan(afterHtml);

            const reportAgent = await runtime.agents.forThread("report")._unsafeUnwrap().forTurn(testTurnScope(analysisId));
            const lookTool = reportAgent.tools.find((tool) => tool.id === "look_at_block");
            if (lookTool === undefined) throw new Error("the report agent has no look_at_block tool");
            const looked = await lookTool.execute({ blockIds: ["svg"] }, { ...ctx, session });
            expect(looked.isOk()).toBe(true);
            expect(seen.length).toBeGreaterThan(afterDocx);
        } finally {
            registrations.restore();
            await rm(root, { recursive: true, force: true });
            await drop();
        }
    });
});
