import { singleCatalog } from "../../catalog/owner.js";
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { poolConnectionEnv } from "../../__tests__/setup/dbos.js";
import { startHostProcess, until, type HostProcess } from "../../__tests__/setup/host-process.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { getTestPool } from "../../__tests__/setup/postgres.js";
import { asKept, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { Pool } from "pg";

import { createInMemoryCatalog } from "../../catalog/memory.js";
import { conversationDeps, constructionSandbox, constructionWorkflows } from "../__fixtures__/construction-core.js";
import type { HostChat } from "../__fixtures__/prov-log-host.js";
import { bootHarness, type BootHarnessDeps } from "../boot.js";

import { putItem } from "../../inbox/items.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { tryMutation, withTransaction } from "../../lib/db-result.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { createThreadStore, type ThreadStore } from "../../memory/thread-store.js";
import { callKeyOf } from "../../provenance/event-id.js";
import type { ProvFact } from "../../provenance/event-map.js";
import { fileOf } from "../../provenance/file-name.js";
import { recordThreadProject } from "../../state/active-turns.js";
import { initCortexState } from "../../state/init.js";
import { upsertAnalysis, upsertPlan } from "../../state/index.js";
import { insertProvEvents } from "../../state/prov-events.js";
import { createReportSessionStateStore } from "../../state/report-session-state.js";
import { createReportVersionStore } from "../../state/report-versions.js";
import { conversationSessionDir, reportSessionDir } from "../../workspace/paths.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { QUIET_LOOK } from "../../tasks/__fixtures__/look-ports.js";

/** A pool that fails loudly if boot reaches it. The driver object carries `options`; nothing dials the server. */
function explodingPool(onUse: () => void): BootHarnessDeps["pool"] {
    const trap = () => {
        onUse();
        throw new Error("exploding pool: boot reached the pool");
    };
    return Object.assign(new Pool(), { query: trap, connect: trap, end: async () => {} });
}

function bootDeps(overrides: Partial<BootHarnessDeps>): BootHarnessDeps {
    return {
        core: {
            ...QUIET_LOOK,
            mcp: { stdio: "allow" },
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            conversation: conversationDeps(),
            workflows: constructionWorkflows(),
            sandbox: constructionSandbox(),
            catalogs: singleCatalog(createInMemoryCatalog()),
        },
        pool: explodingPool(() => {}),
        dbos: {
            dbHost: "",
            dbPort: "",
            dbName: "",
            dbUser: "",
            dbPassword: "",
            dbSslMode: "disable",
            appName: "boot-test",
            executorId: "boot-test",
        },
        connectionBudget: {},
        logger: silentLogger,
        ...overrides,
    };
}

/** The configuration of a DBOS on the database of the test, thus a pool on another database stops the boot. */
async function dbosOfTheTest(): Promise<BootHarnessDeps["dbos"]> {
    const { host, port, user, password, database } = poolConnectionEnv(await getTestPool());
    return { ...bootDeps({}).dbos, dbHost: host, dbPort: port, dbName: database, dbUser: user, dbPassword: password };
}
const OTHER_DATABASE = "The pool of the harness must connect to the system database of DBOS.";

describe("bootHarness", () => {
    it("reaches the pool first, before the beforeLaunch hook", async () => {
        let poolUsed = false;
        let beforeLaunchRan = false;

        await expect(
            bootHarness(
                bootDeps({
                    pool: explodingPool(() => {
                        poolUsed = true;
                    }),
                    beforeLaunch: () => {
                        beforeLaunchRan = true;
                    },
                }),
            ),
        ).rejects.toThrow("boot reached the pool");

        expect(poolUsed).toBe(true);
        expect(beforeLaunchRan).toBe(false);
    });

    it("refuses a pool on a different database than DBOS before it migrates that database", async () => {
        const other = await newDatabase();
        try {
            await expect(bootHarness(bootDeps({ pool: other.pool, dbos: await dbosOfTheTest() }))).rejects.toThrow(OTHER_DATABASE);

            const { rows } = await other.pool.query("SELECT 1 FROM information_schema.tables WHERE table_schema = 'public'");
            expect(rows).toEqual([]);
        } finally {
            await other.drop();
        }
    });

    it("The server ends a session in use of a pool of the host: the act fails, and the process goes on", async () => {
        const own = await newDatabase();
        const { host, port, user, password, database } = poolConnectionEnv(own.pool);
        const pool = new Pool({ host, port: Number(port), user, password, database, max: 1 });
        try {
            const { rows } = await pool.query<{ pid: number }>("SELECT pg_backend_pid() AS pid");
            await expect(bootHarness(bootDeps({ pool, dbos: await dbosOfTheTest() }))).rejects.toThrow(OTHER_DATABASE);

            const act = withTransaction(pool, "act", (client) => tryMutation("act.wait", () => client.query("SELECT pg_sleep(60)")));
            await until("the statement of the act", async () => {
                const { rowCount } = await own.pool.query("SELECT 1 FROM pg_stat_activity WHERE pid = $1 AND query LIKE '%pg_sleep(60)%'", [rows[0]?.pid]);
                return rowCount === 1;
            });
            await own.pool.query("SELECT pg_terminate_backend($1)", [rows[0]?.pid]);
            expect((await act)._unsafeUnwrapErr()).toMatchObject({ op: "act.wait", cause: { code: "57P01" } });
        } finally {
            await pool.end();
            await own.drop();
        }
    });

    it("runs injected telemetry init before it throws at the pool", async () => {
        let telemetryInited = false;

        await expect(
            bootHarness(
                bootDeps({
                    initTelemetry: () => {
                        telemetryInited = true;
                    },
                }),
            ),
        ).rejects.toThrow("boot reached the pool");

        expect(telemetryInited).toBe(true);
    });

    describe("with a host process on a database of its own", () => {
        const HOST = fileURLToPath(new URL("../__fixtures__/prov-log-host.ts", import.meta.url));
        const analysisId = "aaaaaaaa-0000-4000-8000-000000000001";
        const runId = "11111111-0000-4000-8000-000000000001";
        const planId = "pln-0000000a";
        const TIMEOUT_MS = 60_000;
        let db: OwnDatabase;
        let host: HostProcess | undefined;

        beforeEach(async () => {
            db = await newDatabase();
            await initCortexState(db.pool);
            (await insertProvEvents(db.pool, [{ analysisId, eventId: "early", scope: "analysis", delta: "{}", gap: null }]))._unsafeUnwrap();
        }, TIMEOUT_MS);
        afterEach(async () => {
            await host?.kill();
            await db.drop();
        }, TIMEOUT_MS);

        const waiting = async (): Promise<unknown[]> => {
            const { rows } = await db.pool.query<{ event_id: string }>("SELECT event_id FROM cortex_prov_events WHERE appended_at IS NULL ORDER BY seq");
            return rows.map(({ event_id }) => event_id);
        };

        const keepPlan = async (): Promise<void> => {
            const step = {
                id: "qc",
                name: "qc",
                track: "T1",
                step_type: "analysis",
                question: "do it",
                acceptance_criteria: ["completes"],
                depends_on: [],
                agent: "analyst",
                maxSteps: 10,
            };
            const plan = { title: "Plan", analytical_narrative: "n", created_at: "2026-01-01T00:00:00Z", steps: [step] };
            (await upsertAnalysis(db.pool, analysisId))._unsafeUnwrap();
            (await upsertPlan(db.pool, { planId, analysisId, plan }))._unsafeUnwrap();
        };

        it(
            "sends the facts of an earlier process after the boot, and the last facts before the pool ends",
            async () => {
                host = startHostProcess(HOST, db.pool, { PROV_ANALYSIS_ID: analysisId });
                await host.said("booted");
                await host.said("appended 1");
                host.go();
                await host.said("stopped");
                await host.said("appended 2");
                expect(await waiting()).toEqual([]);
            },
            TIMEOUT_MS,
        );

        it.each([
            ["start", "/started", 1],
            // More refusals than one try of the status write.
            ["end", "/end:body", 3],
        ])(
            "continues a run that the stop found while it waited for the store at its %s, and the log gets one start and one end (scenario: The harness stops while the store is away)",
            async (_place, refusedFact, refusals) => {
                await keepPlan();
                const statusOfWorkflow = async (): Promise<unknown> => {
                    const { rows } = await db.pool.query<{ status: string }>("SELECT status FROM dbos.workflow_status WHERE workflow_uuid = $1", [runId]);
                    return rows[0]?.status;
                };

                host = startHostProcess(HOST, db.pool, {
                    PROV_ANALYSIS_ID: analysisId,
                    PROV_PLAN_ID: planId,
                    PROV_RUN_ID: runId,
                    PROV_REFUSED_FACT: refusedFact,
                });
                await host.said(`refused ${String(refusals)}`);
                host.go();
                await host.said("stopped");
                expect(await statusOfWorkflow()).toBe("PENDING");
                await host.kill();
                const first = host.lines();

                const second = startHostProcess(HOST, db.pool, { PROV_ANALYSIS_ID: analysisId });
                host = second;
                await second.said(`entry run:${runId}/end:body`);
                await until("the end of the workflow", async () => (await statusOfWorkflow()) !== "PENDING");
                second.go();
                await second.said("stopped");

                const ofRun = [...first, ...second.lines()].filter((line) => line.startsWith(`entry run:${runId}/`) && !line.includes("/step:"));
                expect(ofRun).toEqual([`entry run:${runId}/started`, `entry run:${runId}/end:body`]);
            },
            TIMEOUT_MS,
        );

        it(
            "continues a step that the stop found while it waited for the store (scenario: The harness stops before the facts of a step are kept)",
            async () => {
                await keepPlan();
                const workspace = await mkdtemp(join(tmpdir(), "prov-log-host-"));
                try {
                    await mkdir(join(workspace, "runs", runId, "qc"), { recursive: true });
                    const env = { PROV_ANALYSIS_ID: analysisId, PROV_WORKSPACE: workspace };
                    host = startHostProcess(HOST, db.pool, { ...env, PROV_PLAN_ID: planId, PROV_RUN_ID: runId, PROV_REFUSED_FACT: "/file:" });
                    await host.said("refused 1");
                    host.go();
                    await host.said("stopped");
                    const { rows } = await db.pool.query("SELECT status FROM cortex_step_executions WHERE run_id = $1 AND step_id = 'qc'", [runId]);
                    expect(rows).toEqual([{ status: "running" }]);
                    await host.kill();
                    const first = host.lines();

                    const second = startHostProcess(HOST, db.pool, env);
                    host = second;
                    const isOfFile = (line: string): boolean => line.startsWith(`entry run:${runId}/step:`) && line.includes("/file:");
                    // The file of the agent, and the summary of the step.
                    await until("the files of the step", () => second.lines().filter(isOfFile).length === 2);
                    expect(first.filter(isOfFile)).toEqual([]);
                } finally {
                    await rm(workspace, { recursive: true, force: true });
                }
            },
            TIMEOUT_MS,
        );

        describe("that runs a chat", () => {
            let workspace: string;
            let store: ThreadStore;
            beforeEach(async () => {
                workspace = await mkdtemp(join(tmpdir(), "prov-log-host-"));
                store = createThreadStore(db.pool);
                (await upsertAnalysis(db.pool, analysisId))._unsafeUnwrap();
            });
            afterEach(async () => {
                await rm(workspace, { recursive: true, force: true });
            });

            const start = (chat: HostChat, env: Record<string, string> = {}): HostProcess =>
                startHostProcess(HOST, db.pool, { PROV_ANALYSIS_ID: analysisId, PROV_WORKSPACE: workspace, PROV_CHAT: JSON.stringify(chat), ...env });
            const writeFile = (path: string, content: string) => ({ tool: "write_file", input: { path, content } });
            const script = (code: string, background: boolean) => ({ tool: "run_script", input: { description: "Write a file.", code, background } });
            /** The turns of the person that the host ended, in their order. */
            const turnsOf = ({ lines }: HostProcess): string[] =>
                lines().flatMap((line) => (line.startsWith("turn ") && line.endsWith(" done") ? [line.split(" ")[1] ?? ""] : []));
            const ofChat = async () =>
                (await keptFacts(db.pool, analysisId)).filter(({ eventId }) => eventId.startsWith("session:") || eventId.startsWith("call:"));

            const callIn = (threadId: string, turnId: string, callId: string) =>
                ({ analysisId, threadId, turnId, runId: null, callId, atMs: 0, userId: "u-42", model: "scripted-model" }) as const;
            function written(threadId: string, turnId: string, callId: string, path: string, content: string): ProvFact {
                const hash = computeSha256(Buffer.from(content));
                const file = fileOf({ analysisId, path }, { kind: "written", hash, size: content.length, isLast: true });
                return { type: "turn_file_written", ...callIn(threadId, turnId, callId), tool: "write_file", file };
            }
            const ranScript = (threadId: string, turnId: string, writes: Extract<ProvFact, { type: "script_run" }>["writes"] = []): ProvFact => ({
                type: "script_run",
                ...callIn(threadId, turnId, "c1"),
                reads: [],
                writes,
                tools: [],
                ok: true,
            });
            const idsOf = (facts: Awaited<ReturnType<typeof ofChat>>) => facts.map(({ eventId, gap }) => ({ eventId, gap }));

            it(
                "has the start of a conversation of the host one time, each file of its turns, and its report session (scenario: A conversation of the host)",
                async () => {
                    const { thread } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap();
                    const { threadId, createdAt } = thread;
                    (await store.createThread({ threadId: "report-1", analysisId, type: "report", userId: "u-42" }))._unsafeUnwrap();
                    const brief = { title: "QC", objective: "Explain it", audience: ["The lab"], findings: [], exclusions: [], openQuestions: [] };

                    host = start(
                        [
                            { threadId, call: writeFile("a.md", "one") },
                            { threadId, call: script('await tools.write_file({ path: "b.md", content: "two" }); return 1;', false) },
                            { threadId, call: { tool: "start_report_session", input: brief } },
                            // The host made this report session before the log, thus nobody knows its model.
                            { threadId: "report-1" },
                            { threadId, call: { tool: "start_agent", input: { role: "planner", brief: "Plan it.", request: "Plan it." } } },
                        ],
                        { PROV_LOG: "away" },
                    );
                    await host.said("booted");

                    const [first = "", second = ""] = turnsOf(host);
                    expect(turnsOf(host)).toHaveLength(5);
                    const { rows: planners } = await db.pool.query("SELECT 1 FROM cortex_analysis_threads WHERE thread_type = 'planner'");
                    expect(planners).toHaveLength(1);
                    const { threads } = (await store.listThreads({ analysisId, type: "report" }))._unsafeUnwrap();
                    const report = threads.find((one) => one.threadId !== "report-1");
                    const started = { type: "session_created", analysisId, userId: "u-42" } as const;
                    const sessions: ProvFact[] = [
                        { ...started, threadId, kind: "conversation", atMs: createdAt.getTime() },
                        {
                            ...started,
                            threadId: report?.threadId ?? "",
                            kind: "report",
                            parentThreadId: threadId,
                            by: { model: "scripted-model" },
                            atMs: report?.createdAt.getTime() ?? 0,
                        },
                    ];
                    const kept = await ofChat();
                    expect(kept.filter(({ eventId }) => eventId.startsWith("session:"))).toEqual(asKept(sessions));
                    const files = kept.filter(({ eventId }) => eventId.startsWith("call:"));
                    // The model gives the id `c1` in each turn.
                    const expected = [
                        written(threadId, first, "c1", "a.md", "one"),
                        written(threadId, second, "c2:1", "b.md", "two"),
                        { ...ranScript(threadId, second), callId: "c2" },
                    ];
                    expect(idsOf(files)).toEqual(idsOf(asKept(expected)));
                    for (const { delta } of files) for (const id of ["agent-user-u-42", "scripted-model"]) expect(JSON.stringify(delta)).toContain(id);
                },
                TIMEOUT_MS,
            );

            it(
                "has the entry of a script in the background and of its write, with the turn of the chat (scenario: A write in each place of a chat)",
                async () => {
                    const { threadId } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap().thread;
                    host = start([{ threadId, call: script('await tools.write_file({ path: "b.md", content: "two" }); return 1;', true) }], {
                        PROV_LOG: "away",
                    });
                    await host.said("booted");

                    const files = async () => (await ofChat()).filter(({ eventId }) => eventId.startsWith("call:"));
                    await until("the entry of the script", async () => (await files()).length > 1);
                    const [turnId = ""] = turnsOf(host);
                    expect(idsOf(await files())).toEqual(idsOf(asKept([written(threadId, turnId, "c1:1", "b.md", "two"), ranScript(threadId, turnId)])));
                },
                TIMEOUT_MS,
            );

            it.each([
                ["conversation", conversationSessionDir],
                ["report", reportSessionDir],
            ] as const)(
                "has a gap for a script of a %s that finds its own file from an earlier run (scenario: A script that runs again)",
                async (type, sessionDir) => {
                    const threadId = "thread-1";
                    (await store.createThread({ threadId, analysisId, type, userId: "u-42" }))._unsafeUnwrap();
                    await Bun.write(join(workspace, sessionDir(threadId), "scripts/c1.js"), "return 1;");

                    host = start([{ threadId, call: script("return 1;", false) }], { PROV_LOG: "away" });
                    await host.said("booted");

                    const calls = (await ofChat()).filter(({ eventId }) => eventId.startsWith("call:"));
                    const [turnId = ""] = turnsOf(host);
                    const gap = { eventId: `call:${callKeyOf({ turnId, callId: "c1" })}/interrupted`, gap: "interrupted" };
                    expect(idsOf(calls)).toEqual([gap, ...idsOf(asKept([ranScript(threadId, turnId)]))]);
                },
                TIMEOUT_MS,
            );

            it(
                "has the read of a chat, a report session, a planner, and a run agent (scenario: Each agent outside a step)",
                async () => {
                    await keepPlan();
                    await mkdir(join(workspace, "runs", runId, "qc"), { recursive: true });
                    await Bun.write(join(workspace, "data/x.csv"), "gene\nTP53\n");
                    const { threadId } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap().thread;
                    (await store.createThread({ threadId: "report-1", analysisId, type: "report", userId: "u-42" }))._unsafeUnwrap();
                    const plan = { tool: "start_agent", input: { role: "planner", brief: "Plan it.", request: "Plan it." } };

                    host = start([{ threadId }, { threadId: "report-1" }, { threadId, call: plan }], {
                        PROV_LOG: "away",
                        PROV_READ: "data/x.csv",
                        PROV_PLAN_ID: planId,
                        PROV_RUN_ID: runId,
                    });
                    await host.said("booted");
                    const readRows = async () => {
                        const { rows } = await db.pool.query<{ scope: string; event_id: string; delta: string }>(
                            "SELECT scope, event_id, delta FROM cortex_prov_events WHERE event_id LIKE 'call:%/read:%'",
                        );
                        return rows.sort((one, other) => (one.scope < other.scope ? -1 : 1));
                    };
                    await until("the read of each agent", async () => (await readRows()).length >= 4);

                    const rows = await readRows();
                    expect(rows.map(({ scope }) => scope)).toEqual(["chat:report-1", `chat:${threadId}`, `chat:${threadId}`, `run:${runId}`].sort());
                    expect(new Set(rows.map(({ event_id }) => event_id)).size).toBe(4);
                    const [ofChatTurn = ""] = turnsOf(host);
                    expect(rows.map(({ event_id }) => event_id.split("/")[0])).toContain(`call:${callKeyOf({ turnId: ofChatTurn, callId: "read" })}`);
                    const digest = computeSha256(Buffer.from("gene\nTP53\n"));
                    for (const { delta } of rows) for (const part of ["data/x.csv", digest]) expect(delta).toContain(part);
                },
                TIMEOUT_MS,
            );

            it(
                "has each act of a report session, and the files behind its preview and its version (scenario: The files behind a version)",
                async () => {
                    const threadId = "report-1";
                    const content = { "data/x.csv": "gene\nTP53\n", "figures/blot.png": "PNG" };
                    const digestOf = (path: keyof typeof content): `sha256:${string}` => computeSha256(Buffer.from(content[path]));
                    for (const [path, bytes] of Object.entries(content)) await Bun.write(join(workspace, path), bytes);
                    (await store.createThread({ threadId, analysisId, type: "report", userId: "u-42" }))._unsafeUnwrap();
                    const artifacts = { "data/x.csv": { hash: digestOf("data/x.csv") }, "figures/blot.png": { hash: digestOf("figures/blot.png") } };
                    (await createReportSessionStateStore({ pool: db.pool }).writeSnapshot({ threadId, analysisId, snapshot: { artifacts } }))._unsafeUnwrap();
                    const code = `
                        await tools.set_title({ title: "QC" });
                        const table = await tools.write_derived({ name: "by_group.csv", rows: [{ n: 1 }], inputs: ["data/x.csv"] });
                        const blocks = [
                            { kind: "table", id: "n", binding: { kind: "artifact-table", path: table.path, hash: table.hash } },
                            { kind: "figure", id: "blot", caption: "A blot", binding: { kind: "artifact-file", path: "figures/blot.png", hash: "${digestOf("figures/blot.png")}" } },
                        ];
                        return await tools.add_block({ block: { kind: "section", id: "s1", title: "Results", blocks } });`;

                    host = start(
                        [
                            { threadId, call: script(code, false) },
                            { threadId, call: { tool: "preview_report", input: {} } },
                            { threadId, call: { tool: "record_report_version", input: {} } },
                        ],
                        { PROV_LOG: "away" },
                    );
                    await host.said("booted");

                    const [inScript = "", inPreview = "", inRecord = ""] = turnsOf(host);
                    const derived = { path: `report-sessions/${threadId}/derived/by_group.csv`, digest: computeSha256(Buffer.from("n\n1\n")) };
                    const block = { type: "report_block", act: "add", ...callIn(threadId, inScript, "c1:3") } as const;
                    const versionId = (await createReportVersionStore({ pool: db.pool }).getThreadVersion(threadId))._unsafeUnwrap()?.versionId ?? "";
                    const acts = asKept([
                        { type: "report_title_set", title: "QC", ...callIn(threadId, inScript, "c1:1") },
                        {
                            type: "report_derivation_run",
                            ...callIn(threadId, inScript, "c1:2"),
                            outputPath: derived.path,
                            outputHash: derived.digest,
                            scriptHash: computeSha256(Buffer.from(code)),
                            sources: [{ path: "data/x.csv", hash: digestOf("data/x.csv") }],
                        },
                        { ...block, blockId: "s1", blockKind: "section" },
                        { ...block, blockId: "n", blockKind: "table" },
                        { ...block, blockId: "blot", blockKind: "figure" },
                        ranScript(threadId, inScript, [{ path: derived.path, hash: derived.digest, size: 4, identity: { analysisId } }]),
                        { type: "report_previewed", documentHash: "", ...callIn(threadId, inPreview, "c2") },
                        { type: "report_version_recorded", versionId, replaced: false, ...callIn(threadId, inRecord, "c3") },
                    ]);
                    const kept = await ofChat();
                    expect(idsOf(kept.filter(({ eventId }) => !eventId.includes("/read:")))).toEqual(idsOf(acts));
                    for (const place of [
                        { turnId: inPreview, callId: "c2" },
                        { turnId: inRecord, callId: "c3" },
                    ]) {
                        const reads = kept.filter(({ eventId }) => eventId.startsWith(`call:${callKeyOf(place)}/read:`));
                        const files = [derived, { path: "figures/blot.png", digest: digestOf("figures/blot.png") }];
                        expect(reads).toHaveLength(files.length);
                        for (const { path, digest } of files) {
                            const texts = reads.map(({ delta }) => JSON.stringify(delta)).filter((text) => text.includes(path));
                            expect(texts.map((text) => text.includes(digest))).toEqual([true]);
                        }
                    }
                },
                TIMEOUT_MS,
            );

            it(
                "has the start of a conversation that only a run wakes",
                async () => {
                    const { threadId } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap().thread;
                    (await recordThreadProject(db.pool, threadId, "p1"))._unsafeUnwrap();
                    const payload = { callId: "x", shortId: "c-x", tool: "lookup", summary: "ended" };
                    (await putItem(db.pool, defaultKindRegistry().itemOf("call.done", { threadId, source: "call:x", payload })))._unsafeUnwrap();

                    host = start([]);

                    await until("the start of the conversation", async () => (await ofChat()).length === 1);
                    expect((await ofChat()).map(({ eventId }) => eventId)).toEqual([`session:${threadId}/created`]);
                },
                TIMEOUT_MS,
            );

            it(
                "keeps no end of a background write whose recorder stopped, and the next start gives its gap (scenario: The recorder stops before the fact)",
                async () => {
                    const { threadId } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap().thread;
                    const code = 'await tools.write_file({ path: "late.md", content: "x" }); return 1;';
                    host = start([{ threadId, call: script(code, true) }], { PROV_REFUSED_FACT: "/file:" });
                    await host.said("booted");
                    await host.said("refused 1");
                    host.go();
                    await host.said("stopped");
                    const stateOfCall = async (): Promise<unknown[]> =>
                        (await db.pool.query<{ state: string }>("SELECT state FROM cortex_background_calls")).rows;
                    expect(await stateOfCall()).toEqual([{ state: "running" }]);
                    const [turnId = ""] = turnsOf(host);
                    await host.kill();

                    host = start([]);
                    await host.said("booted");

                    expect(await stateOfCall()).toEqual([{ state: "interrupted" }]);
                    const [, ...later] = await ofChat();
                    expect(later).toEqual([{ eventId: `call:${callKeyOf({ turnId, callId: "c1" })}/interrupted`, gap: "interrupted", delta: null }]);
                },
                TIMEOUT_MS,
            );

            it(
                "keeps nothing on a host with no log",
                async () => {
                    const { threadId } = (await store.resolveConversationThread(analysisId, "u-42"))._unsafeUnwrap().thread;
                    const read = { tool: "read_file", input: { path: "a.md" } };
                    host = start(
                        [
                            { threadId, call: writeFile("a.md", "one") },
                            { threadId, call: read },
                            { threadId, call: script("return 1;", false) },
                        ],
                        {
                            PROV_LOG: "none",
                        },
                    );
                    await host.said("booted");

                    expect(await readFile(join(workspace, "a.md"), "utf8")).toBe("one");
                    expect(await ofChat()).toEqual([]);
                },
                TIMEOUT_MS,
            );
        });
    });
});
