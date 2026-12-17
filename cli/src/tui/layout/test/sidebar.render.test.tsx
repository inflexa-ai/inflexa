import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import { testRender } from "@opentui/solid";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";
import { parseColor } from "@opentui/core";

import type { AnchorView } from "../../../api/analyses.ts";
import type { RunDetail, RunStepSummary, RunSummary } from "../../../api/runs.ts";
import type { TransferReportView } from "../../../api/store.ts";
import type { ClientOpts } from "../../../client/api.ts";
import { DEFAULT_THEME_ID, GLYPHS, size, themes } from "../../../lib/design_system.ts";
import { asStr256 } from "../../../lib/types.ts";
import { fakeClient } from "../../../test_support/fake_client.ts";
import { renderFrame, renderUntilPainted, spanFg } from "../../../test_support/tui.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type { TransferPhase } from "../../../types/store.ts";
import { WorkspaceContext, type Workspace } from "../../contexts/workspace.ts";
import { clearAgentInstances, setAgentInstances } from "../../hooks/agents.ts";
import { __setBootStateForTest } from "../../hooks/boot.ts";
import { __resetNoticesForTest } from "../../hooks/notice.ts";
import { __resetSandboxGateForTest, __setTransferReportsForTest } from "../../hooks/sandbox_gate.tsx";
import { __resetSidebarLiveForTest, refreshSidebarData, watchSidebarData, type RefreshOpts } from "../../hooks/sidebar_live.ts";
import { setChatStatus } from "../../hooks/status.ts";
import { setTheme } from "../../theme.ts";
import { buildAttentionItems, Sidebar } from "../sidebar.tsx";

let dirA = "";

function analysisRow(name: string): Analysis {
    return {
        id: `analysis-${name}`,
        createdAt: 0,
        updatedAt: 0,
        name: asStr256(name),
        slug: name,
        anchorId: `anchor-${name}`,
        projectId: "p1",
    };
}

function anchorAt(dir: string): AnchorView {
    return { id: "anchor", path: dir, cachedPath: dir, markerWritten: true };
}

beforeEach(() => {
    dirA = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-sidebar-a-")));
});

afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    __resetSidebarLiveForTest();
    __setBootStateForTest({ phase: "idle" });
    clearAgentInstances();
    setChatStatus("idle");
    __resetNoticesForTest();
    __resetSandboxGateForTest();
    setTheme(DEFAULT_THEME_ID);
});

function wsFor(
    analysis: Analysis | null,
    workingDir: string,
    scope: { anchor?: AnchorView; itemCount?: number; refreshScope?: () => Promise<void> } = {},
): Workspace {
    return {
        analysis,
        sessionId: "thread-1",
        workingDir,
        project: null,
        anchor: scope.anchor ?? null,
        itemCount: scope.itemCount ?? null,
        openDialog: () => {},
        closeDialog: () => {},
        openSession: () => {},
        refreshScope: scope.refreshScope ?? (() => Promise.resolve()),
        quit: async () => {},
    };
}

function sidebarNode(ws: Workspace, props: { onOpenRuns?: () => void; onOpenRun?: (runId: string, title?: string) => void } = {}) {
    return () => (
        <WorkspaceContext.Provider value={ws}>
            <box width="100%" height="100%">
                <Sidebar messageCount={() => 0} onOpenRuns={props.onOpenRuns} onOpenRun={props.onOpenRun} />
            </box>
        </WorkspaceContext.Provider>
    );
}

function detailOf(run: RunSummary, steps: RunStepSummary[]): RunDetail {
    return { ...run, steps, plan: null, unattributedUsage: null };
}

function stepRow(stepId: string, status: RunStepSummary["status"]): RunStepSummary {
    return {
        stepId,
        agentId: "agent-x",
        status,
        startedAt: status === "pending" ? null : "2026-07-08T00:00:01.000Z",
        completedAt: status === "completed" ? "2026-07-08T00:00:02.000Z" : null,
        durationMs: null,
        error: null,
        attempts: 1,
        blockedReason: null,
    };
}

function runRow(over: Partial<RunSummary>): RunSummary {
    const runId = over.runId ?? "run-1";
    return {
        runId,
        threadId: null,
        planId: null,
        workflowName: "executeAnalysis",
        workflowId: runId,
        status: "running",
        startedAt: "2026-07-08T00:00:00.000Z",
        completedAt: null,
        error: null,
        ...over,
    };
}

function refreshOpts(runs: RunSummary[], steps: RunStepSummary[] = [], over: Partial<RefreshOpts> = {}): RefreshOpts {
    return {
        ready: () => true,
        loadRuns: () => okAsync(runs),
        loadActiveRuns: () => okAsync(runs),
        loadRun: (_analysisId, runId) => {
            const run = runs.find((r) => r.runId === runId) ?? runRow({ runId });
            return okAsync(detailOf(run, steps));
        },
        ...over,
    };
}

describe("Sidebar streamlined sections", () => {
    test("omits SESSION, USAGE, MODELS, and hides ATTENTION when nothing needs attention", async () => {
        const frame = await renderFrame(sidebarNode(wsFor(analysisRow("alpha"), dirA, { anchor: anchorAt(dirA), itemCount: 2 })), {
            width: 44,
            height: 24,
        });
        expect(frame).toContain("ANALYSIS");
        expect(frame).toContain("RUNS");
        expect(frame).not.toContain("SESSION");
        expect(frame).not.toContain("USAGE");
        expect(frame).not.toContain("MODELS");
        expect(frame).not.toContain("ATTENTION");
    });

    test("renders source count and refreshes scope when a turn completes", async () => {
        let refreshes = 0;
        const [ws, setWs] = createStore<Workspace>(
            wsFor(analysisRow("alpha"), dirA, {
                anchor: anchorAt(dirA),
                itemCount: 1,
                refreshScope: () => {
                    refreshes += 1;
                    return Promise.resolve();
                },
            }),
        );
        const setup = await testRender(sidebarNode(ws), { width: 44, height: 24 });
        try {
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("1 item");

            setWs("itemCount", 2);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("2 items");

            setChatStatus("busy");
            await setup.renderOnce();
            expect(refreshes).toBe(0);
            setChatStatus("idle");
            await setup.renderOnce();
            expect(refreshes).toBe(1);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("responsive ANALYSIS path shows below breakpointWide and hides above it", async () => {
        const shortDir = "/data/my-study";
        const ws = wsFor(analysisRow("alpha"), shortDir, { anchor: anchorAt(shortDir), itemCount: 1 });
        const narrow = await renderFrame(sidebarNode(ws), { width: size.breakpointWide - 10, height: 20 });
        const wide = await renderFrame(sidebarNode(ws), { width: size.breakpointWide + 10, height: 20 });
        expect(narrow).toContain(shortDir);
        expect(wide).not.toContain(shortDir);
    });
});

describe("Sidebar ATTENTION section", () => {
    test("collects thread asks, run asks, paused runs, failed transfers, and failed flights", () => {
        const items = buildAttentionItems({
            analysisId: "a1",
            threadAttention: { reason: "approval", since: "2026-12-17T00:00:00.000Z", what: "Approve Rscript command" },
            runs: [
                runRow({
                    runId: "r1",
                    planTitle: "DE run",
                    ask: { askId: "ask-1", handle: "run-1", question: "Use batch column?", options: [] },
                }),
            ],
            transfers: [{ kind: "catalog", state: "failed", row: null, live: false, holderPid: null }],
            flights: [
                {
                    id: "f1",
                    spec: "DESeq2",
                    state: "failed",
                    subscribers: 1,
                    progress: null,
                    message: "boom",
                    failure: "boom",
                    updatedAt: "2026-12-17T00:00:00.000Z",
                },
            ],
            pausedOf: () => ({
                kind: "run",
                workId: "r1",
                analysisId: "a1",
                userId: "local",
                waiting: [{ workflowId: "wf-1", state: "paused", cause: { kind: "outage" }, pausedAt: "2026-12-17T00:00:00.000Z", attempt: 1 }],
            }),
        });
        expect(items.map((i) => i.text)).toEqual([
            "Approve Rscript command",
            "DE run: Use batch column?",
            `DE run ${GLYPHS.middot} paused`,
            "catalog failed",
            "pkg DESeq2 failed",
        ]);
    });

    test("wires thread-attention and specific failed-transfer callbacks onto attention items", () => {
        let focused = 0;
        const retriedKinds: string[] = [];
        const items = buildAttentionItems({
            analysisId: "a1",
            threadAttention: { reason: "approval", since: "2026-12-17T00:00:00.000Z", what: "Approve Rscript command" },
            runs: [],
            transfers: [{ kind: "catalog", state: "failed", row: null, live: false, holderPid: null }],
            flights: [],
            pausedOf: () => undefined,
            onFocusAttention: () => {
                focused += 1;
            },
            onRetryTransfer: (kind) => {
                retriedKinds.push(kind);
            },
        });
        expect(items).toHaveLength(2);
        items[0]?.onActivate?.();
        items[1]?.onActivate?.();
        expect(focused).toBe(1);
        expect(retriedKinds).toEqual(["catalog"]);
    });

    test("renders ATTENTION section when a run has an open ask", async () => {
        await refreshSidebarData(
            "a1",
            refreshOpts([
                runRow({
                    runId: "r1",
                    planTitle: "QC run",
                    ask: { askId: "ask-1", handle: "run-1", question: "Drop sample 3?", options: [] },
                }),
            ]),
        );
        const frame = await renderFrame(sidebarNode(wsFor(analysisRow("alpha"), dirA)), { width: 44, height: 24 });
        expect(frame).toContain("ATTENTION");
        expect(frame).toContain("Drop sample 3?");
    });
});

describe("Sidebar RUNS compact rows", () => {
    test("renders compact semantic rows with done/total counts and NO embedded RunBlock step list", async () => {
        await refreshSidebarData(
            "a1",
            refreshOpts(
                [runRow({ runId: "run-abc12345", planTitle: "Differential expression", status: "running" })],
                [stepRow("qc-step", "completed"), stepRow("deseq-step", "running"), stepRow("pathway-step", "pending")],
            ),
        );
        const frame = await renderFrame(sidebarNode(wsFor(null, "/x")), { width: 44, height: 24 });
        expect(frame).toContain("Differential expression");
        expect(frame).toContain("1/3");
        // No embedded step rows or progress bar meter from RunBlock.
        expect(frame).not.toContain("qc-step");
        expect(frame).not.toContain("deseq-step");
        expect(frame).not.toContain(GLYPHS.bar);
    });
});

describe("Sidebar conditional TRANSFERS and AGENTS sections", () => {
    test("shows TRANSFERS only when a transfer is active or failed", async () => {
        const phase: TransferPhase = "unpacking";
        const report: TransferReportView = {
            kind: "catalog",
            state: "running",
            live: true,
            holderPid: 1234,
            row: {
                createdAt: new Date().toISOString(),
                updatedAt: new Date().toISOString(),
                state: "running",
                bytesTransferred: 500,
                totalBytes: 1000,
                layersCompleted: 0,
                totalLayers: null,
                digest: null,
                message: null,
                phase,
            },
        };
        __setTransferReportsForTest([report]);
        const frame = await renderFrame(sidebarNode(wsFor(null, "/x")), { width: 44, height: 24 });
        expect(frame).toContain("TRANSFERS");
        expect(frame).toContain("unpacking");
    });

    test("shows AGENTS only when agent instances exist", async () => {
        setAgentInstances([
            {
                handle: "planner-1",
                kind: "planner",
                threadId: "t-p1",
                state: "working",
                generation: 1,
                lastActiveAt: "2026-12-17T00:00:00.000Z",
            },
        ]);
        const frame = await renderFrame(sidebarNode(wsFor(null, "/x")), { width: 44, height: 24 });
        expect(frame).toContain("AGENTS");
        expect(frame).toContain("planner-1");
    });
});

describe("Sidebar shows the Local files of the project", () => {
    test("reads the source and the first page of its items, and shows each item with its state", async () => {
        const client = fakeClient((req) => {
            if (req.path.startsWith("/api/v1/projects/p1/sources/s1/items")) {
                const items = [{ id: "i1", entry: "counts", path: "/data/counts", isDir: true, state: { kind: "unreachable", reason: "absent" } }];
                return { status: 200, body: { items, total: 1, page: 0, perPage: 8, hasMore: false } };
            }
            if (req.path.startsWith("/api/v1/projects/p1/sources")) {
                const source = {
                    id: "s1",
                    kind: "local",
                    name: "Local files",
                    state: { kind: "ready" },
                    itemCount: 1,
                    stagedFiles: 3,
                    stagedBytes: 10,
                    sizeAlert: false,
                    copyWarning: null,
                    lastPassCounts: null,
                    workPending: false,
                };
                return { status: 200, body: { sources: [source], total: 1, page: 0, perPage: 1, hasMore: false } };
            }
            return { status: 404, body: { error: "not_found", message: "none" } };
        });
        const project = { id: "p1", createdAt: "", updatedAt: "", name: "trial", description: null, tags: [], anchorId: null };
        const ws: Workspace = { ...wsFor(analysisRow("alpha"), dirA, { anchor: anchorAt(dirA), itemCount: 1 }), project };
        const node = () => (
            <WorkspaceContext.Provider value={ws}>
                <box width="100%" height="100%">
                    <Sidebar messageCount={() => 0} clientOpts={client.opts} />
                </box>
            </WorkspaceContext.Provider>
        );
        const { setup, rendered } = await renderUntilPainted(node, "counts/", { width: 60, height: 40 }, 2000);
        try {
            const frame = setup.captureCharFrame();
            expect(rendered).toBe(true);
            expect(frame).toContain("Local files");
            expect(frame).toContain(`${GLYPHS.warning} counts/ absent`);
            expect(frame).toContain("proj: trial");
            setTheme("github-light");
            await setup.renderOnce();
            expect(spanFg(setup, "proj: trial")?.equals(parseColor(themes["github-light"].colors.fgMuted))).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("poll tick during a slow Local files fetch does not cancel the in-flight read", async () => {
        let releaseFetch!: () => void;
        const gate = new Promise<void>((r) => {
            releaseFetch = r;
        });
        let sourceFetches = 0;
        const base = fakeClient((req) => {
            if (req.path.startsWith("/api/v1/projects/p1/sources/s1/items")) {
                const items = [
                    {
                        id: "i1",
                        entry: "counts",
                        path: "/data/counts",
                        isDir: true,
                        state: { kind: "ready", stagedFiles: 2, stagedBytes: 10, skippedFiles: 0, refusedFiles: 0 },
                    },
                ];
                return { status: 200, body: { items, total: 1, page: 0, perPage: 8, hasMore: false } };
            }
            if (req.path.startsWith("/api/v1/projects/p1/sources")) {
                const source = {
                    id: "s1",
                    kind: "local",
                    name: "Local files",
                    state: { kind: "ready" },
                    itemCount: 1,
                    stagedFiles: 2,
                    stagedBytes: 10,
                    sizeAlert: false,
                    copyWarning: null,
                    lastPassCounts: null,
                    workPending: false,
                };
                return { status: 200, body: { sources: [source], total: 1, page: 0, perPage: 1, hasMore: false } };
            }
            return { status: 404, body: { error: "not_found", message: "none" } };
        });
        const slowOpts: ClientOpts = {
            ...base.opts,
            fetch: async (url, init) => {
                if (url.includes("/api/v1/projects/p1/sources?")) {
                    sourceFetches += 1;
                    await gate;
                }
                return base.opts.fetch(url, init);
            },
        };
        const project = { id: "p1", createdAt: "", updatedAt: "", name: "trial", description: null, tags: [], anchorId: null };
        const ws: Workspace = { ...wsFor(analysisRow("alpha"), dirA, { anchor: anchorAt(dirA), itemCount: 1 }), project };
        const node = () => (
            <WorkspaceContext.Provider value={ws}>
                <box width="100%" height="100%">
                    <Sidebar messageCount={() => 0} clientOpts={slowOpts} />
                </box>
            </WorkspaceContext.Provider>
        );
        const setup = await testRender(node, { width: 60, height: 40 });
        try {
            await setup.renderOnce();
            await Promise.sleep(10);
            expect(sourceFetches).toBe(1);

            const ticks: (() => void)[] = [];
            const dispose = createRoot((d) => {
                watchSidebarData(ws, {
                    refresh: async () => {},
                    checkServer: () => Promise.resolve(true),
                    pollThread: async () => {},
                    pollPaused: async () => {},
                    pollAsks: async () => {},
                    arm: (fn) => {
                        ticks.push(fn);
                        return () => {};
                    },
                });
                return d;
            });
            try {
                for (const tick of ticks) tick();
                await Promise.sleep(10);
                expect(sourceFetches).toBe(1);

                releaseFetch();
                const deadline = Date.now() + 2000;
                while (Date.now() < deadline && !setup.captureCharFrame().includes("counts/")) {
                    await setup.renderOnce();
                    await Promise.sleep(10);
                }
                expect(setup.captureCharFrame()).toContain("counts/");
            } finally {
                dispose();
            }
        } finally {
            setup.renderer.destroy();
        }
    });
});
