import { testTurnScope, createInMemoryCatalog, testCatalogServices, TEST_RUN_MODELS } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "bun:test";
import { inProcessSubAgent } from "../../loop/sub-agent.js";
import { z } from "zod";
import { okAsync } from "neverthrow";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Pool } from "pg";

import type { ThreadAgentResolver, UnregisteredThreadType } from "@inflexa-ai/harness";

import { createConversationAgent } from "../../agents/conversation-agent.js";
import { makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";
import { createReportSessionAgent } from "../../agents/report-session-agent.js";
import { createReportSessionRuntime } from "../../app/report-session-runtime.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { Scope } from "../../auth/types.js";
import { unusedCitationResolver } from "../../citations/__fixtures__/resolver.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import type { RunLauncher } from "../../execution/run-launcher.js";
import { conversationDeps, constructionSandbox, constructionWorkflows, refuse, refuseEmbedding, refuseRunLauncher } from "../__fixtures__/construction-core.js";
import { fakeLookBrowser } from "../../lib/__fixtures__/chrome.js";
import { setBrowserConnector, type ChromeConfig } from "../../lib/chrome.js";
import type { AcquireEyes, EyesScope } from "../../lib/eyes.js";
import { createThreadHistory } from "../../memory/thread-history.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { upsertAnalysis } from "../../state/analyses.js";
import { upsertPlan } from "../../state/plans.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createLocalRunAuthorizer } from "../../auth/local-run-authorizer.js";
import type { ReportSessionStateStore } from "../../state/report-session-state.js";
import type { ReportVersionStore } from "../../state/report-versions.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import type { ReportSessionState, ReportSessionStateGateway, SessionStateLoad } from "../../tools/report-authoring/authoring-tools.js";
import type { ExecuteAnalysisInput, ExecuteAnalysisResult } from "../../workflows/execute-analysis.js";
import { assembleCoreRuntime, createThreadAgentResolver, resolveCompositionEyes, type CoreRuntime, type CoreRuntimeDeps } from "../assemble.js";
import type { AgentDefinition } from "../../loop/types.js";
import { fixedTurnAgent, type TurnAgent } from "../../agents/turn-agent.js";
import type { CatalogServices } from "../../catalog/equip.js";
import type { ThreadStore, ThreadType } from "../../memory/thread-store.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";

const SERVICES: CatalogServices = testCatalogServices(createInMemoryCatalog());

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
        (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId, type: "report" }))._unsafeUnwrap();

        // The exposed handle is the runtime's turn-start anchor. The assignment proves
        // that the `CoreRuntime` field type accepts it; a drift fails tsc.
        const handle: CoreRuntime["reportSession"] = createReportSessionRuntime({ pool });

        const ready = await handle.ensureSessionState(threadId);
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

/**
 * The fixtures of the eyes cases.
 *
 * `assembleCoreRuntime` registers the durable workflows with DBOS, thus a case drives the eyes resolution
 * alone, the same as the thread-resolver cases above. Each case resolves the eyes of one composition, builds
 * the report agent over that answer the way the assembly does, and looks at one page through the eyes tool
 * of the roster.
 */
const EYES_ANALYSIS_ID = "analysis-eyes";

/**
 * The endpoint of each case that connects.
 *
 * The connection cache holds one browser for each endpoint over the whole run. Thus each case names its own
 * endpoint, and no case reads the browser that another case left in the cache.
 */
const STATIC_ENDPOINT = "http://assemble-static.test:9222";
const SEAM_ENDPOINT = "http://assemble-seam.test:9222";
const UNUSED_ENDPOINT = "http://assemble-unused.test:9222";

/** Each root that a case made. The cleanup removes them after the suite. */
const eyesRoots: string[] = [];

/** The restore of the connect operation that a case replaced. */
let restoreConnector: (() => void) | undefined;

afterEach(() => {
    restoreConnector?.();
    restoreConnector = undefined;
});

afterAll(async () => {
    for (const root of eyesRoots) {
        await rm(root, { recursive: true, force: true });
    }
});

/** Make a temp workspace root that holds the rendered page of one thread, thus a look finds a page. */
async function makeEyesRoot(threadId: string): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), "assemble-eyes-"));
    eyesRoots.push(root);
    const dir = join(root, "report-sessions", threadId);
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, "index.html"), "<html><body>report</body></html>", "utf8");
    return root;
}

/**
 * A gateway whose thread holds a rendered hash.
 *
 * The page and the hash both exist, thus the eyes of the composition are the one condition that a case
 * varies. A look that finds no browser stops before this gateway.
 */
function eyesGateway(): ReportSessionStateGateway {
    const state: ReportSessionState = { document: { title: "", sections: [] }, snapshot: { artifacts: {} } };
    return {
        load: (): Promise<SessionStateLoad> =>
            Promise.resolve({ outcome: "found", state, analysisId: EYES_ANALYSIS_ID, token: null, seenDocumentHash: null, derivations: [] }),
        persist: () => Promise.resolve({ outcome: "persisted" }),
        stampRendered: () => Promise.resolve({ outcome: "stamped" }),
        stampSeen: () => Promise.resolve({ outcome: "stamped" }),
    };
}

/**
 * Make a browser that no process backs, and give the screenshot that its one page returns.
 *
 * The capture reads the connected flag, it registers the disconnect listener, it opens one context, it sizes
 * one page, it emulates the media features of that page, it drives the page, and it closes the context. The
 * fake of the fixture carries those members.
 */
function fakeBrowser(screenshot: string) {
    return fakeLookBrowser({ screenshot: () => Promise.resolve(screenshot) });
}

/** A seam no case drives: the first call throws and names the seam. */
function refuseReportVersionStore(): ReportVersionStore {
    return {
        record: () => refuse("reportVersionStore.record"),
        getVersion: () => refuse("reportVersionStore.getVersion"),
        getThreadVersion: () => refuse("reportVersionStore.getThreadVersion"),
    };
}

function refuseThreadTitles(): Pick<ThreadStore, "getThread" | "setAutoTitle"> {
    return { getThread: () => refuse("threads.getThread"), setAutoTitle: () => refuse("threads.setAutoTitle") };
}

function refuseDerivations(): Pick<ReportSessionStateStore, "appendDerivation"> {
    return { appendDerivation: () => refuse("derivations.appendDerivation") };
}

/** The arm one assertion reads off a roster tool outcome. */
const OutcomeArmSchema = z.looseObject({ outcome: z.string() });

/**
 * Build the report agent over the eyes of one composition, the same wiring as the assembly.
 *
 * A case runs the eyes tool alone, and that tool reads the gateway, the workspace root, the chrome config,
 * and the eyes. Each of the four is real here. No factory of the roster reads one of the other deps at
 * construction. Thus an empty stub stands for each of them, and no case reaches the gap between a stub and
 * its interface.
 */
function reportAgentOver(eyes: AcquireEyes | undefined, chrome: ChromeConfig, root: string): Promise<AgentDefinition> {
    return createReportSessionAgent({
        model: "test/model",
        pool: new Pool(),
        embedding: refuseEmbedding(),
        workspaceFs: makeFakeWorkspaceFs(),
        gateway: eyesGateway(),
        resolveWorkspaceRoot: () => Promise.resolve(root),
        store: refuseReportVersionStore(),
        derivations: refuseDerivations(),
        threads: refuseThreadTitles(),
        chrome,
        eyes,
        services: SERVICES,
    }).forTurn(testTurnScope());
}

/** Look at the page of one thread through the eyes tool of a built agent. */
async function look(agent: AgentDefinition, threadId: string): Promise<{ outcome: string }> {
    const found = agent.tools.filter((each) => each.id === "examine_page");
    // The roster holds one eyes tool. A wiring that drops it empties this list, thus the assertion fails
    // here and no line below reads an absent member.
    expect(found).toHaveLength(1);
    const [tool] = found;
    if (tool === undefined) throw new Error("the roster holds no matching tool");
    const { ctx } = makeToolContext();
    const scope: Scope = { kind: "analysis", analysisId: EYES_ANALYSIS_ID, projectId: "p1", threadId };
    const outcome = await tool.execute({}, { ...ctx, session: { ...ctx.session, scope } });
    // The roster types each tool as `Tool<unknown, unknown>`. The id above selects the one factory that
    // makes the eyes tool, thus the ok value is the outcome of that tool and a case reads its arm by name.
    return OutcomeArmSchema.parse(outcome._unsafeUnwrap());
}

describe("the eyes of the composition", () => {
    it("gives no eyes when the composition binds no seam and the config names no browser", async () => {
        const threadId = "thread-no-eyes";
        const root = await makeEyesRoot(threadId);
        const chrome: ChromeConfig = {};

        const result = await look(await reportAgentOver(resolveCompositionEyes(undefined, chrome), chrome, root), threadId);

        // The page exists and the row holds a rendered hash, thus the absent browser is the one condition
        // that stops the look.
        expect(result.outcome).toBe("no-browser");
    });

    it("wraps the configured endpoint into the static realization when the composition binds no seam", async () => {
        const threadId = "thread-static";
        const root = await makeEyesRoot(threadId);
        const chrome: ChromeConfig = { browserUrl: STATIC_ENDPOINT };
        const connected: string[] = [];
        restoreConnector = setBrowserConnector((browserUrl) => {
            connected.push(browserUrl);
            return Promise.resolve(fakeBrowser("STATICPNG"));
        });

        const result = await look(await reportAgentOver(resolveCompositionEyes(undefined, chrome), chrome, root), threadId);

        expect(result.outcome).toBe("examined");
        // The static realization gives the configured endpoint, thus the look reaches that browser.
        expect(connected).toEqual([STATIC_ENDPOINT]);
    });

    it("passes the bound seam, and it wraps no config", async () => {
        const threadId = "thread-seam";
        const root = await makeEyesRoot(threadId);
        // The config names a browser too. Thus the case separates the seam of the embedder from the wrap of
        // the config, and only the endpoint of the eyes that answered reaches a connection.
        const chrome: ChromeConfig = { browserUrl: UNUSED_ENDPOINT };
        const acquired: EyesScope[] = [];
        const released: string[] = [];
        const seam: AcquireEyes = (scope) => {
            acquired.push(scope);
            return Promise.resolve({
                browserUrl: SEAM_ENDPOINT,
                release: () => {
                    released.push(SEAM_ENDPOINT);
                    return Promise.resolve();
                },
            });
        };
        const connected: string[] = [];
        restoreConnector = setBrowserConnector((browserUrl) => {
            connected.push(browserUrl);
            return Promise.resolve(fakeBrowser("SEAMPNG"));
        });

        const result = await look(await reportAgentOver(resolveCompositionEyes(seam, chrome), chrome, root), threadId);

        expect(result.outcome).toBe("examined");
        // The seam answered the look, thus the configured endpoint reached no connection at all.
        expect(connected).toEqual([SEAM_ENDPOINT]);
        // The scope carries the analysis and the root of the call, thus a realization mounts the same tree.
        expect(acquired).toEqual([{ analysisId: EYES_ANALYSIS_ID, workspaceRoot: root }]);
        expect(released).toEqual([SEAM_ENDPOINT]);
    });
});

/**
 * The fixtures of the start-tool case.
 *
 * The assembly resolves the eyes one time, and the conversation agent takes that answer. The case builds the
 * agent over one resolution, the same wiring as the assembly. It starts a session through the tool of the
 * roster.
 */
const START_ANALYSIS_ID = "analysis-start";

/** The endpoint of the seam of the start-tool case. The start tool opens no lease, thus nothing connects. */
const START_ENDPOINT = "http://assemble-start.test:9222";

/** The smallest brief that the tool accepts. The empty sections add nothing to the eyes case. */
const START_BRIEF = {
    title: "Sample quality",
    objective: "Explain the sample quality outcome",
    audience: ["The lab lead"],
    findings: [],
    exclusions: [],
    openQuestions: [],
};

/**
 * Build the conversation agent over the eyes of one composition, the same wiring as the assembly.
 *
 * The case runs the start tool alone, and that tool reads the pool, the anchor, the chrome config, and the
 * eyes. Each of the four is real here. No factory of the roster reads one of the other deps at construction,
 * thus an empty stub stands for each of them.
 */
function conversationAgentOver(eyes: AcquireEyes | undefined, chrome: ChromeConfig, pool: Pool): Promise<AgentDefinition> {
    const reportRuntime = createReportSessionRuntime({ pool });
    return createConversationAgent({
        provider: unusedChatProvider(),
        registerSubAgent: inProcessSubAgent,
        runModels: TEST_RUN_MODELS,
        pool,
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        embedding: refuseEmbedding(),
        workspaceFs: makeFakeWorkspaceFs(),
        model: "test/model",
        executeAnalysisWorkflow: (_input: ExecuteAnalysisInput): Promise<ExecuteAnalysisResult> => {
            try {
                return Promise.resolve(refuse("executeAnalysisWorkflow"));
            } catch (err) {
                // oxlint-disable-next-line typescript/prefer-promise-reject-errors -- the rejection reason is the thrown value itself; the awaiter reads its identity, and a wrapper would erase it.
                return Promise.reject(err);
            }
        },
        anchorReportSession: reportRuntime.ensureSessionState.bind(reportRuntime),
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
        runAuthorizer: createLocalRunAuthorizer(),
        runLauncher: refuseRunLauncher(),
        services: testCatalogServices(createInMemoryCatalog(), { citationResolver: unusedCitationResolver }),
        chrome,
        eyes,
    }).forTurn(testTurnScope());
}

/**
 * Seed the parent conversation of one start-tool case. The parent carries one turn.
 */
async function seedParent(pool: Pool, analysisId: string, parentThreadId: string): Promise<void> {
    (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
    (await createThreadStore(pool).createThread({ userId: "u-1", threadId: parentThreadId, analysisId, title: "Parent" }))._unsafeUnwrap();
    (
        await createThreadHistory(pool).appendTurn(parentThreadId, {
            modelMessages: [
                { role: "user", content: [{ type: "text", text: "hi" }] },
                { role: "assistant", content: [{ type: "text", text: "hello" }] },
            ],
            displayMessages: [],
        })
    )._unsafeUnwrap();
}

/** Start a report session through the start tool of a built agent. */
async function startSession(agent: AgentDefinition, analysisId: string, parentThreadId: string): Promise<{ outcome: string }> {
    const found = agent.tools.filter((each) => each.id === "start_report_session");
    // The roster holds one start tool. A wiring that drops it empties this list, thus the assertion fails
    // here and no line below reads an absent member.
    expect(found).toHaveLength(1);
    const [tool] = found;
    if (tool === undefined) throw new Error("the roster holds no matching tool");
    const { ctx } = makeToolContext();
    const scope: Scope = { kind: "analysis", analysisId, projectId: "p1", threadId: parentThreadId };
    const outcome = await tool.execute(START_BRIEF, { ...ctx, session: { ...ctx.session, scope } });
    // The roster types each tool as `Tool<unknown, unknown>`. The id above selects the one factory that
    // makes the start tool. Thus the ok value is the outcome of that tool.
    return OutcomeArmSchema.parse(outcome._unsafeUnwrap());
}

describe("the eyes of the start tool", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("assemble_start_report_session");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("carries the resolved seam into the start tool of the conversation agent", async () => {
        const parentThreadId = "thread-start-parent";
        await seedParent(pool, START_ANALYSIS_ID, parentThreadId);
        // The config names no browser, thus the bound seam is the one route to a look.
        const chrome: ChromeConfig = {};
        const seam: AcquireEyes = () => Promise.resolve({ browserUrl: START_ENDPOINT, release: () => Promise.resolve() });

        const result = await startSession(await conversationAgentOver(resolveCompositionEyes(seam, chrome), chrome, pool), START_ANALYSIS_ID, parentThreadId);

        // A composition with no route refuses here, thus the started arm says that the seam reached the tool.
        expect(result.outcome).toBe("started");
    });
});

/**
 * The fixtures of the one-answer case.
 *
 * The assembly resolves the eyes one time, and two consumers read that answer. The case builds the agent that
 * looks at a page and the tool that starts a session over one resolved value.
 */
const BOTH_ANALYSIS_ID = "analysis-both";

/** The endpoint of the seam of the one-answer case. Each case names its own endpoint, thus no case shares a browser. */
const BOTH_ENDPOINT = "http://assemble-both.test:9222";

describe("one resolved answer", () => {
    let pool: Pool;
    let drop: () => Promise<void>;

    beforeAll(async () => {
        const ctx = await withSchema("assemble_one_resolved_answer");
        pool = ctx.pool;
        drop = ctx.drop;
    });

    afterAll(async () => {
        await drop();
    });

    it("serves the agent that looks at a page and the tool that starts a session", async () => {
        const parentThreadId = "thread-both-parent";
        const lookThreadId = "thread-both-look";
        const root = await makeEyesRoot(lookThreadId);
        await seedParent(pool, BOTH_ANALYSIS_ID, parentThreadId);

        // The config names no browser, thus the resolved seam is the one route of both consumers.
        const chrome: ChromeConfig = {};
        const seam: AcquireEyes = () => Promise.resolve({ browserUrl: BOTH_ENDPOINT, release: () => Promise.resolve() });
        const connected: string[] = [];
        restoreConnector = setBrowserConnector((browserUrl) => {
            connected.push(browserUrl);
            return Promise.resolve(fakeBrowser("BOTHPNG"));
        });

        // The one resolution. Each consumer below reads this value, thus a second resolution never runs.
        const eyes = resolveCompositionEyes(seam, chrome);
        const looked = await look(await reportAgentOver(eyes, chrome, root), lookThreadId);
        const started = await startSession(await conversationAgentOver(eyes, chrome, pool), BOTH_ANALYSIS_ID, parentThreadId);

        expect(looked.outcome).toBe("examined");
        // The look reached the endpoint of the resolved seam, thus the agent read that answer.
        expect(connected).toEqual([BOTH_ENDPOINT]);
        // The config names no browser, thus the started arm says that the tool read the same answer.
        expect(started.outcome).toBe("started");
    });
});

describe("the tool output store of the composition", () => {
    /** Each dep that the assembly reads at construction. No agent and no workflow runs in this case. */
    function coreDeps(): CoreRuntimeDeps {
        return {
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
    }

    it("gives the conversation agent and the report agent read_tool_output", async () => {
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        // The registry of DBOS is global to the process, and a launched engine refuses a registration.
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown) => workflow);
        try {
            const runtime = assembleCoreRuntime(coreDeps());

            for (const type of ["conversation", "report"] as const) {
                const agent = await runtime.agents.forThread(type)._unsafeUnwrap().forTurn(testTurnScope());
                expect(agent.tools.map((tool) => tool.id)).toContain("read_tool_output");
            }
        } finally {
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
        }
    });
});

describe("the catalogs of the composition", () => {
    it("reads no catalog and no credential at the assembly, thus a host needs no session at the boot", async () => {
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown) => workflow);
        try {
            const runtime = assembleCoreRuntime({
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
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
        }
    });
});

describe("the chat turns of the composition", () => {
    function chatDeps(): CoreRuntimeDeps {
        return {
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
    }

    it("registers the turn workflow and one workflow for each sub-agent kind, and gives the host the turn and pause surfaces", async () => {
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        const registered: string[] = [];
        // The registry of DBOS is global to the process, and a launched engine refuses a registration.
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown, config?: { readonly name?: string }) => {
            if (config?.name !== undefined) registered.push(config.name);
            return workflow;
        });
        try {
            const runtime = assembleCoreRuntime(chatDeps());

            for (const name of ["chat-turn", "sub-agent.planner", "sub-agent.analogical-reasoner", "sub-agent.runner", "run-agent-turn"]) {
                expect(registered).toContain(name);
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
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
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
        (await upsertAnalysis(pool, ANALYSIS_ID, null))._unsafeUnwrap();
        (await createThreadStore(pool).createThread({ userId: "u-1", threadId: THREAD_ID, analysisId: ANALYSIS_ID }))._unsafeUnwrap();
        (await upsertPlan(pool, { planId: PLAN_ID, analysisId: ANALYSIS_ID, plan }))._unsafeUnwrap();
    });

    afterAll(async () => {
        await drop();
    });

    it("starts the run through the run launcher of the conversation deps", async () => {
        const launched: string[] = [];
        const runLauncher: RunLauncher = {
            launch: (_workflow, options) => {
                launched.push(options.workflowId);

                return Promise.resolve();
            },
        };
        const runAuthorizer: RunAuthorizer = {
            authorize: () =>
                okAsync({
                    identity: { user: "u-1", org: "org-1" },
                    scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
                    provenance: { agentId: "executeAnalysis", callPath: ["executeAnalysis"] },
                    runFrame: { runId: "run-assemble" },
                    auth: makeLocalAuth(),
                }),
            revoke: () => okAsync(undefined),
            revokeByMandateId: () => okAsync(undefined),
            suspend: () => okAsync(undefined),
            renew: () => okAsync(undefined),
        };
        const deps: CoreRuntimeDeps = {
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: {
                provider: unusedChatProvider(),
                observer: { provider: unusedChatProvider(), model: "test/small-model" },
                pool,
                embedding: refuseEmbedding(),
                workspaceFs: makeFakeWorkspaceFs(),
                model: "test/model",
                resolveWorkspaceRoot: (id: string) => Promise.resolve(join("/sessions", id)),
                runAuthorizer,
                runLauncher,
                chrome: {},
            },
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        };
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        // The registry of DBOS is global to the process, and a launched engine refuses a registration.
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown) => workflow);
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
            expect(launched).toEqual([approval.runId]);
        } finally {
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
        }
    });
});

describe("the ledger of the session files of the composition", () => {
    /** The embedder of the file index of the session files. */
    const sameVector: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };

    it("writes the ledger row of a derived table of the assembled report agent with no host notice, owned by the report thread", async () => {
        const { pool, drop } = await withSchema("assemble-report-ledger");
        const root = await mkdtemp(join(tmpdir(), "assemble-report-ledger-"));
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown) => workflow);
        try {
            const analysisId = "analysis-report-ledger";
            const threadId = "thread-report-ledger";
            (await upsertAnalysis(pool, analysisId, null))._unsafeUnwrap();
            (await createThreadStore(pool).createThread({ userId: "u-1", threadId, analysisId, type: "report" }))._unsafeUnwrap();
            expect((await createReportSessionRuntime({ pool }).ensureSessionState(threadId)).outcome).toBe("ready");
            const runtime = assembleCoreRuntime({
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: { ...conversationDeps(), pool, embedding: sameVector, resolveWorkspaceRoot: () => Promise.resolve(root) },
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
                { ...ctx, session, script: { code: "derive()" } },
            );

            expect(written.isOk()).toBe(true);
            const { rows } = await pool.query<{ path: string; role: string; owner_kind: string; owner_id: string | null }>(
                "SELECT path, role, owner_kind, owner_id FROM cortex_artifacts WHERE analysis_id = $1",
                [analysisId],
            );
            expect(rows).toEqual([{ path: `report-sessions/${threadId}/derived/by_group.csv`, role: "step_output", owner_kind: "thread", owner_id: threadId }]);
        } finally {
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
            await rm(root, { recursive: true, force: true });
            await drop();
        }
    });

    it("writes the ledger row of a write_file write of the assembled conversation agent, and the host notice gets the file", async () => {
        const { pool, drop } = await withSchema("assemble-session-ledger");
        const root = await mkdtemp(join(tmpdir(), "assemble-ledger-"));
        const dbos = await import("@dbos-inc/dbos-sdk");
        const register = dbos.DBOS.registerWorkflow.bind(dbos.DBOS);
        Reflect.set(dbos.DBOS, "registerWorkflow", (workflow: unknown) => workflow);
        try {
            const synced: string[] = [];
            const runtime = assembleCoreRuntime({
                mcp: { stdio: "allow" },
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                conversation: { ...conversationDeps(), pool, embedding: sameVector, resolveWorkspaceRoot: () => Promise.resolve(root) },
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
            const { rows } = await pool.query<{ path: string; role: string; owner_kind: string; owner_id: string | null }>(
                "SELECT path, role, owner_kind, owner_id FROM cortex_artifacts WHERE analysis_id = 'analysis-ledger'",
            );
            expect(rows).toEqual([{ path: "notes/summary.md", role: "step_output", owner_kind: "analysis", owner_id: null }]);
            const indexed = await pool.query<{ entry: string; project_id: string; owner_kind: string }>(
                `SELECT f.entry, p.project_id, f.owner_kind
                 FROM cortex_file_index f JOIN cortex_file_index_projects p ON p.analysis_id = f.analysis_id WHERE f.analysis_id = 'analysis-ledger'`,
            );
            expect(indexed.rows).toEqual([{ entry: "notes/summary.md", project_id: "p1", owner_kind: "analysis" }]);
        } finally {
            Reflect.set(dbos.DBOS, "registerWorkflow", register);
            await rm(root, { recursive: true, force: true });
            await drop();
        }
    });
});
