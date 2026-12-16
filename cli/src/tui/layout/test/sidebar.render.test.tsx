import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, ok, okAsync } from "neverthrow";
import { testRender } from "@opentui/solid";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";
import { parseColor, rgbToHex, type RGBA, type TextareaRenderable } from "@opentui/core";
import { createMockMouse } from "@opentui/core/testing";

import { respondWith } from "../../../test_support/fake_fetch.ts";
import { renderFrame, renderUntilPainted, spanFg } from "../../../test_support/tui.ts";
import { fakeClient } from "../../../test_support/fake_client.ts";
import { clearAgentInstances, setAgentInstances } from "../../hooks/agents.ts";
import { asStr256 } from "../../../lib/types.ts";
import { DEFAULT_THEME_ID, GLYPHS, size, space, themes } from "../../../lib/design_system.ts";
import type { AnchorView } from "../../../api/analyses.ts";
import { setTheme } from "../../theme.ts";
import type { ClientError, ClientOpts } from "../../../client/api.ts";
import type { UsageTotals, UsageView } from "../../../api/usage.ts";
import { WorkspaceContext, type Workspace } from "../../contexts/workspace.ts";
import { DialogOverlay, dialogClear, dialogIsOpen, dialogPush } from "../../components/dialog/dialog_host.tsx";
import { useKeymapRoot } from "../../keymap.ts";
import {
    __resetSidebarLiveForTest,
    absTime,
    absTimeShort,
    idTail,
    refreshSidebarData,
    relAge,
    shortSessionId,
    watchSidebarData,
    type RefreshOpts,
} from "../../hooks/sidebar_live.ts";
import type { RunDetail, RunStepSummary, RunSummary } from "../../../api/runs.ts";
import { __setClipboardWriterForTest } from "../../../lib/clipboard.ts";
import { __resetNoticesForTest, currentNotice } from "../../hooks/notice.ts";
import { __resetOpenThreadForTest, refreshOpenThread, type ThreadOpts } from "../../hooks/thread.ts";
import { openThreadStream, resetHotState } from "../../hooks/conversation.ts";
import { channelOf } from "../../../test_support/stream.ts";
import { __setAgentModelsForTest, __setBootStateForTest } from "../../hooks/boot.ts";
import { __resetSandboxGateForTest, __setTransferReportsForTest } from "../../hooks/sandbox_gate.tsx";
import type { TransferReportView } from "../../../api/store.ts";
import type { TransferPhase } from "../../../types/store.ts";
import { setChatStatus } from "../../hooks/status.ts";
import { entityFigureOf, Sidebar, usageSectionOf } from "../sidebar.tsx";
import { tokenFigureDetail } from "../../../lib/usage_format.ts";
import type { Analysis } from "../../../types/analysis.ts";
import type { ThreadAttention, ThreadStreamEvent, ThreadSummary } from "../../../api/conversation.ts";
import { present } from "../../../lib/present.ts";
import { hasNumberBefore } from "../../../test_support/text_shapes.ts";

// The sidebar reads the anchor and the source count of the workspace store, which reads `GET {A}` of the
// server. Each case seeds the store directly: a plain analysis row and the scope that the read would give.

let dirA = "";
let dirB = "";

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- Strips the rail chrome after a figure: the border and the scroll thumb are symbols, and the text before them ends in a letter or a number of any script. A letter or a number is a Unicode property (`\p{L}`, `\p{N}`), and no string method or builtin tests one.
const TRAILING_NON_ALPHANUMERIC = /[^\p{L}\p{N}]+$/u;

/** A plain analysis row: the sidebar reads its fields, and the server keeps the rest. */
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

/** The anchor that `GET {A}` gives for a live folder that holds its marker. */
function anchorAt(dir: string): AnchorView {
    return { id: "anchor", path: dir, cachedPath: dir, markerWritten: true };
}

beforeEach(() => {
    // realpath so the anchor/marker paths the analyses mint match macOS's canonical /private/var.
    dirA = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-sidebar-a-")));
    dirB = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-sidebar-b-")));
});

afterEach(() => {
    rmSync(dirA, { recursive: true, force: true });
    rmSync(dirB, { recursive: true, force: true });
    __resetSidebarLiveForTest();
    // The MODELS section reads the boot store's agentModels cell + the ready-state connection; reset both
    // so one test's seed never bleeds into the next (mirrors __resetSidebarLiveForTest for the live sections).
    __setAgentModelsForTest({
        current: { conversation: "", sandbox: "", observer: "" },
        efforts: null,
        pending: new Map(),
    });
    __setBootStateForTest({ phase: "idle" });
    // The SESSION section reads the open-thread snapshot (another module singleton) and the loaded-state
    // case repaints on a light theme; drop both so one case's seed never bleeds into the next.
    __resetOpenThreadForTest();
    // The USAGE section refreshes on the chat status leaving `busy`; the store is a module singleton,
    // so a case that drove it must not leave the next one mid-turn.
    setChatStatus("idle");
    // The chip's copy raises a toast into another module singleton, whose dismiss timer would otherwise
    // outlive the case that armed it.
    __resetNoticesForTest();
    // The TRANSFERS rows read the sandbox-gate store, one more module singleton, so a seeded transfer
    // must not survive into the next case and add a section it never asked for.
    __resetSandboxGateForTest();
    setTheme(DEFAULT_THEME_ID);
});

// A minimal static Workspace: the test never swaps sessions, so a plain object (not the reactive
// store) is sufficient — the sidebar reads it like any props object.
function wsFor(
    analysis: Analysis | null,
    workingDir: string,
    scope: { anchor?: AnchorView; itemCount?: number; refreshScope?: () => Promise<void> } = {},
): Workspace {
    return {
        analysis,
        sessionId: "no-such-session", // no thread snapshot is seeded, so the SESSION detail row stays a placeholder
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

// A full-height sidebar mounted under a given workspace — the shared shape the responsive cases render.
function sidebarNode(ws: Workspace, props: { onOpenRuns?: () => void } = {}) {
    return () => (
        <WorkspaceContext.Provider value={ws}>
            <box width="100%" height="100%">
                <Sidebar messageCount={() => 0} onOpenRuns={props.onOpenRuns} />
            </box>
        </WorkspaceContext.Provider>
    );
}

/** The first captured frame line containing `needle` (or ""), so a test can assert what shares a row. */
function lineContaining(frame: string, needle: string): string {
    return frame.split("\n").find((l) => l.includes(needle)) ?? "";
}

describe("Sidebar source count follows the workspace store", () => {
    test("renders the count of the store, and reads the scope again when a turn ends", async () => {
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

            // The agent of a turn can attach a source, and the server pushes nothing: the end of the turn
            // is the read edge.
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
});

// The RUNS section renders the `sidebar_live` store's snapshots. These
// drive the store through `refreshSidebarData`'s injectable reads (no server) and assert the rendered
// rail text — the truthfulness the change exists for. A null-analysis workspace keeps the fixture
// minimal (no thread snapshot, no anchor/source reads), so only the live section varies between
// cases. The figures ride the wire data: a run or a step with no `usage` carries no figure.

/** The run detail of `run`, as `GET {A}/run/:runId` gives it: the row, its steps, and no step-less calls. */
function detailOf(run: RunSummary, steps: RunStepSummary[]): RunDetail {
    return { ...run, steps, plan: null, unattributedUsage: null };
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

function liveNode() {
    return sidebarNode(wsFor(null, "/x"));
}

describe("Sidebar RUNS live section", () => {
    test("pre-ready: the live section shows a muted placeholder and no ledger read runs", async () => {
        // The store starts not_ready (afterEach reset), so a render before any refresh degrades.
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).not.toContain("DATA PROFILE");
        expect(frame).toContain("RUNS");
        expect(frame).toContain("runtime not ready");
    });

    test("no runs shows 'no runs'", async () => {
        await refreshSidebarData("A", refreshOpts([]));
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("no runs");
    });

    test("runs render newest by run-id tail (not the constant workflow name) with a relative age", async () => {
        await refreshSidebarData("A", refreshOpts([runRow({ runId: "run-aabbccddeeff", status: "running" })]));
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        // The row is keyed by the run's id tail — the per-run distinguisher — NOT "executeAnalysis",
        // which is the identical workflow name on every run.
        expect(frame).toContain(idTail("run-aabbccddeeff"));
        expect(frame).not.toContain("executeAnalysis");
        // A LIVE run stays in the compact relative-age vocabulary (only finished runs pin an
        // absolute time). Assert the same relative token the row computes, and that no full
        // local timestamp leaks onto a still-running run's row.
        expect(frame).toContain(relAge("2026-07-08T00:00:00.000Z"));
        expect(frame).not.toContain(new Date("2026-07-08T00:00:00.000Z").toLocaleString());
    });
});

describe("Sidebar RUNS ask of a run agent", () => {
    test("a run whose run agent asks with no chat shows the question, and a click answers it in a new chat, not in the runs view", async () => {
        await refreshSidebarData(
            "A",
            refreshOpts([
                runRow({ runId: "run-aabbccddeeff", ask: { askId: "ask-1", handle: "run-aabbccdd", question: "Which column is the batch?", options: [] } }),
            ]),
        );
        const answered: string[] = [];
        const opened: string[] = [];
        const setup = await testRender(
            () => (
                <WorkspaceContext.Provider value={wsFor(null, "/x")}>
                    <box width="100%" height="100%">
                        <Sidebar messageCount={() => 0} onAnswerRun={(run) => answered.push(run.runId)} onOpenRuns={() => opened.push("runs")} />
                    </box>
                </WorkspaceContext.Provider>
            ),
            { width: 60, height: 40 },
        );
        try {
            await setup.renderOnce();
            await Promise.sleep(20);
            await setup.renderOnce();
            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes("needs you: Which column"));
            // The rail wraps a long question. Its first row holds the mark and the start of the question.
            expect(lines[y]).toContain(`${GLYPHS.warning} needs you: Which column`);
            await setup.mockMouse.click(present(lines[y]).indexOf("needs you"), y);
            await setup.renderOnce();
            expect(answered).toEqual(["run-aabbccddeeff"]);
            expect(opened).toEqual([]);
        } finally {
            setup.renderer.destroy();
        }
    });
});

// The SESSION section renders the `hooks/thread.ts` snapshot: a placeholder ladder for every degraded
// kind, and the pg-owned title + relative age once a row loads. Each case drives the REAL store through
// `refreshOpenThread`'s injectable reads (no server) and asserts the rail text.
// The placeholder strings are shared with RUNS ("runtime not ready", "unavailable"), so
// every assertion is scoped to the lines the SESSION section owns rather than the whole frame.
describe("Sidebar SESSION section", () => {
    // A UUIDv7-shaped thread id, as `resolveThreadId` mints. Its handle head (`0198`) is deliberately
    // absent from every other fixture string below, so a frame assertion can never confuse the two.
    const THREAD_ID = "01988cdd-7f00-7abc-8def-0123456789ab";
    const TITLE = "Ribosome occupancy sweep";
    // Old enough that the readout sits in the days bucket, and offset half an hour off the boundary so
    // the rendered `Nd..h` token cannot flip between the render and the assertion.
    const CREATED_AT = new Date(Date.now() - (3 * 24 + 4) * 3_600_000 - 30 * 60_000);
    const SESSION_ANALYSIS_ID = "a1";
    const serverGone: ClientError = {
        type: "unreachable",
        reason: "connection_failed",
        baseUrl: "http://test",
        cause: new Error("boom"),
    };

    function threadRow(over: Partial<ThreadSummary> = {}): ThreadSummary {
        return {
            id: THREAD_ID,
            title: TITLE,
            resourceId: SESSION_ANALYSIS_ID,
            threadType: "conversation",
            createdAt: CREATED_AT.toISOString(),
            updatedAt: CREATED_AT.toISOString(),
            runningTurnId: null,
            pendingAsks: 0,
            attention: null,
            ...over,
        };
    }

    /**
     * Thread options whose row read resolves through `read`. It takes the `(analysisId, threadId)` shape
     * of the client read, so a case about a report child can answer the child's read and its parent's
     * differently — the refresh reads both through this one read.
     */
    function threadOpts(read: ThreadOpts["getThread"]): ThreadOpts {
        return {
            ready: () => true,
            listThreads: () => okAsync({ threads: [], total: 0, page: 0, perPage: 20, hasMore: false }),
            getThread: read,
            notify: () => {},
        };
    }

    // A workspace with a BOUND thread and a distinct message count, so the loaded line's three fields
    // (title, age, count) are each distinguishable from one another in the frame.
    function sessionNode(messageCount: number) {
        const ws: Workspace = {
            analysis: null,
            sessionId: THREAD_ID,
            workingDir: "/x",
            project: null,
            anchor: null,
            itemCount: null,
            openDialog: () => {},
            closeDialog: () => {},
            openSession: () => {},
            refreshScope: () => Promise.resolve(),
            quit: async () => {},
        };
        return () => (
            <WorkspaceContext.Provider value={ws}>
                <box width="100%" height="100%">
                    <Sidebar messageCount={() => messageCount} />
                </box>
            </WorkspaceContext.Provider>
        );
    }

    /**
     * Whether `needle` renders on a line the SESSION section owns — the rows between its label row and
     * the next section's. Line-scoped rather than frame-scoped because the rail's placeholder strings
     * are shared with RUNS, and each captured row also carries the rail border + scrollbar.
     *
     * The `ANALYSIS` terminator ENCODES the rail's fixed section order: a section inserted between
     * SESSION and ANALYSIS would silently widen this slice and let a foreign row satisfy an assertion
     * here. Any reordering has to revisit this helper (and `usageHas` below) rather than trusting a
     * green suite.
     */
    function sessionHas(frame: string, needle: string): boolean {
        const lines = frame.split("\n");
        const start = lines.findIndex((l) => l.includes("SESSION"));
        if (start < 0) return false;
        const after = lines.slice(start + 1);
        const end = after.findIndex((l) => l.includes("ANALYSIS"));
        return (end < 0 ? after : after.slice(0, end)).some((l) => l.includes(needle));
    }

    /** Open the stream of the thread over a channel, and send it one attention event. */
    async function attentionOf(attention: ThreadAttention): Promise<void> {
        const channel = channelOf<ThreadStreamEvent>();
        void openThreadStream(SESSION_ANALYSIS_ID, THREAD_ID, {
            streamThread: () => okAsync(channel.frames),
            fetchBackground: () => okAsync({ items: [], total: 0, page: 0, perPage: 0, hasMore: false }),
            fetchAgents: () => okAsync({ agents: [], total: 0, page: 0, perPage: 0, hasMore: false }),
            fetchTurn: () => errAsync(serverGone),
            sleep: (_ms, signal) => new Promise((resolve) => signal.addEventListener("abort", () => resolve(), { once: true })),
        });
        await channel.send({ type: "attention", attention, cursor: "c1" });
    }

    test("new results of the thread read as a quiet line, and an approval carries the attention glyph and its title", async () => {
        try {
            await refreshOpenThread(
                SESSION_ANALYSIS_ID,
                THREAD_ID,
                threadOpts(() => okAsync(threadRow())),
            );
            await attentionOf({
                reason: "results",
                since: "2026-11-30T10:00:00.000Z",
                what: "execute_command ended",
            });
            const quiet = await renderFrame(sessionNode(0), { width: 44, height: 24 });
            expect(sessionHas(quiet, "new results")).toBe(true);
            expect(sessionHas(quiet, GLYPHS.warning)).toBe(false);

            await attentionOf({
                reason: "approval",
                since: "2026-11-30T10:00:00.000Z",
                what: "Run a command",
            });
            const loud = await renderFrame(sessionNode(0), { width: 44, height: 24 });
            expect(sessionHas(loud, `${GLYPHS.warning} Run a command`)).toBe(true);
        } finally {
            resetHotState();
        }
    });

    test("no thread bound yet (pre-ready) shows the runtime placeholder", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            null,
            threadOpts(() => okAsync(threadRow())),
        );
        const frame = await renderFrame(sessionNode(0), { width: 44, height: 24 });
        expect(sessionHas(frame, "runtime not ready")).toBe(true);
        expect(frame).not.toContain(TITLE);
    });

    test("a failed row read degrades to 'unavailable', never a crash or a blank rail", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => errAsync(serverGone)),
        );
        const frame = await renderFrame(sessionNode(0), { width: 44, height: 24 });
        expect(sessionHas(frame, "unavailable")).toBe(true);
        expect(frame).not.toContain(TITLE);
    });

    test("a bound id with no row reads 'new conversation' — the first turn has yet to create it", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(null)),
        );
        const frame = await renderFrame(sessionNode(0), { width: 44, height: 24 });
        expect(sessionHas(frame, "new conversation")).toBe(true);
        // The handle still rides the label row: an identity exists, only its row does not.
        expect(lineContaining(frame, "SESSION")).toContain("0198");
    });

    test("a loaded row renders the pg title, its absolute created time, and the live message count", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(threadRow())),
        );
        const frame = await renderFrame(sessionNode(7), { width: 44, height: 24 });

        expect(sessionHas(frame, TITLE)).toBe(true);
        // A session is a durable record the user comes back to, so the rail pins the absolute local
        // time rather than a compact age.
        // Asserted through the same formatter the row computes, never a hardcoded token.
        expect(sessionHas(frame, absTime(CREATED_AT.toISOString()))).toBe(true);
        expect(sessionHas(frame, Date.relativeAge(CREATED_AT.getTime()))).toBe(false);
        expect(sessionHas(frame, "7 msgs")).toBe(true);
        // The degraded ladder is fully replaced — no placeholder survives beside a real title.
        expect(sessionHas(frame, "new conversation")).toBe(false);
        expect(sessionHas(frame, "runtime not ready")).toBe(false);
    });

    test("the live message count rides the loaded row only — every degraded kind suppresses it", async () => {
        // The count is a chat-store fact, not a thread-row one, so it would happily render beside a
        // placeholder that says the conversation is unreadable. A distinctive count (no other rail
        // number can produce `93 msgs`) keeps the assertion from matching an age or a source tally.
        const COUNT = 93;
        const token = `${COUNT} msgs`;

        // unresolved — nothing bound yet
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            null,
            threadOpts(() => okAsync(threadRow())),
        );
        expect(sessionHas(await renderFrame(sessionNode(COUNT), { width: 44, height: 24 }), token)).toBe(false);

        // unavailable — the row read failed
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => errAsync(serverGone)),
        );
        expect(sessionHas(await renderFrame(sessionNode(COUNT), { width: 44, height: 24 }), token)).toBe(false);

        // absent — a bound identity whose row the first turn has yet to create
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(null)),
        );
        expect(sessionHas(await renderFrame(sessionNode(COUNT), { width: 44, height: 24 }), token)).toBe(false);

        // loaded — the count joins the age on the row's meta line
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(threadRow())),
        );
        expect(sessionHas(await renderFrame(sessionNode(COUNT), { width: 44, height: 24 }), token)).toBe(true);
    });

    test("a row whose title the first message has not seeded yet reads 'untitled', not a blank line", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => {
                // A row the first message has not titled carries no `title` key on the wire.
                const { title: _untitled, ...row } = threadRow();
                return okAsync(row);
            }),
        );
        const frame = await renderFrame(sessionNode(1), { width: 44, height: 24 });
        expect(sessionHas(frame, "untitled")).toBe(true);
    });

    // The report context line and the copy affordance on the chip. A report session renders exactly as
    // the conversation that spawned it, so these are what tell the two apart in the rail.
    const PARENT_ID = "0198aaaa-7f00-7abc-8def-0123456789ab";
    const PARENT_TITLE = "Cohort survival questions";

    /** The open row as a report child of {@link PARENT_ID}, and the conversation it was spawned from. */
    function reportRow(): ThreadSummary {
        return threadRow({ threadType: "report", parentThreadId: PARENT_ID, parentSeq: 4 });
    }
    function parentRow(): ThreadSummary {
        return threadRow({ id: PARENT_ID, title: PARENT_TITLE });
    }

    test("a report child names the kind and the conversation it reports on", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts((_analysisId, id) => okAsync(id === PARENT_ID ? parentRow() : reportRow())),
        );
        const frame = await renderFrame(sessionNode(2), { width: 44, height: 24 });

        expect(sessionHas(frame, "report")).toBe(true);
        expect(sessionHas(frame, PARENT_TITLE)).toBe(true);
        // The row's own title still leads the section — the context line is added, never substituted.
        expect(sessionHas(frame, TITLE)).toBe(true);
    });

    test("the kind paints the accent role — the same mark the footer and the header carry", async () => {
        // A character frame carries no colour, so `toContain("report")` passes on a kind word that fell
        // through to opentui's opaque white — invisible on this theme's pure-white rail. The role is the
        // signal here: the three surfaces mark one scope, and they have to mark it the same way.
        setTheme("github-light");
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts((_analysisId, id) => okAsync(id === PARENT_ID ? parentRow() : reportRow())),
        );
        const setup = await testRender(sessionNode(2), { width: 44, height: 24 });
        try {
            await setup.renderOnce();
            let kindFg: RGBA | undefined;
            for (const line of setup.captureSpans().lines) {
                for (const span of line.spans) {
                    if (span.text.includes("report")) kindFg = span.fg;
                }
            }
            expect(kindFg).toBeDefined();
            expect(kindFg && rgbToHex(kindFg)).not.toBe("#ffffff");
            expect(kindFg && parseColor(themes["github-light"].colors.accent).equals(kindFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("an unreadable parent keeps the kind, and nothing else changes", async () => {
        // Which session is open stays true whether or not its parent resolved, so the degrade costs the
        // title beside the kind and not the line, nor the row above it.
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts((_analysisId, id) => (id === PARENT_ID ? errAsync(serverGone) : okAsync(reportRow()))),
        );
        const frame = await renderFrame(sessionNode(2), { width: 44, height: 24 });

        expect(sessionHas(frame, "report")).toBe(true);
        expect(sessionHas(frame, PARENT_TITLE)).toBe(false);
        expect(sessionHas(frame, TITLE)).toBe(true);
        expect(sessionHas(frame, "unavailable")).toBe(false);
    });

    test("a conversation carries no context line at all", async () => {
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(threadRow())),
        );
        const frame = await renderFrame(sessionNode(2), { width: 44, height: 24 });

        expect(sessionHas(frame, TITLE)).toBe(true);
        expect(sessionHas(frame, "report")).toBe(false);
    });

    test("a click on the SESSION chip copies the FULL thread id and confirms it", async () => {
        // The chip prints four hex digits because 36 characters do not fit the rail; the id is what a
        // user pastes into a command, so the click has to hand over the whole thing.
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(threadRow())),
        );
        const copied: string[] = [];
        const restore = __setClipboardWriterForTest((text) => {
            copied.push(text);
            return Promise.resolve(ok(undefined));
        });
        const setup = await testRender(sessionNode(1), { width: 44, height: 24 });
        try {
            // The rail's first frame reserves a scrollbar column its second gives back, which moves the
            // chip one cell. A coordinate read off the first frame therefore misses the chip by one and
            // lands on the spacer beside it — settle the layout, then measure what the user would click.
            await setup.renderOnce();
            await Promise.sleep(20);
            await setup.renderOnce();

            const handle = shortSessionId(THREAD_ID);
            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes(handle));
            expect(y).toBeGreaterThanOrEqual(0);

            await setup.mockMouse.click(present(lines[y]).indexOf(handle), y);
            await setup.renderOnce();

            expect(copied).toEqual([THREAD_ID]);
            expect(currentNotice()?.text).toBe("Copied to clipboard");
        } finally {
            restore();
            setup.renderer.destroy();
        }
    });

    // A character frame carries no color, so it cannot tell a correctly-painted title from one that fell
    // through to opentui's opaque-white default — on `github-light` (bg pure #ffffff) that default is
    // 1.00:1, fully invisible, and `toContain(TITLE)` passes identically either way. Assert the resolved
    // span fg instead, which is the only mechanism that can see this defect class.
    test("the loaded title paints the theme foreground on a light theme, not the white default", async () => {
        setTheme("github-light");
        await refreshOpenThread(
            SESSION_ANALYSIS_ID,
            THREAD_ID,
            threadOpts(() => okAsync(threadRow())),
        );
        const setup = await testRender(sessionNode(7), { width: 44, height: 24 });
        try {
            await setup.renderOnce();
            let titleFg: RGBA | undefined;
            for (const line of setup.captureSpans().lines) {
                for (const span of line.spans) {
                    if (span.text.includes(TITLE)) titleFg = span.fg;
                }
            }
            expect(titleFg).toBeDefined();
            expect(titleFg && rgbToHex(titleFg)).not.toBe("#ffffff");
            expect(titleFg && parseColor(themes["github-light"].colors.fg).equals(titleFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("Sidebar RUNS progress embed", () => {
    test("an active newest run renders its bar and step window under the run row, without repeating the id", async () => {
        const steps = [stepRow("s1_cohort_summary", "completed"), stepRow("s2_mutation_assoc", "running"), stepRow("s3_clinical_assoc", "pending")];
        await refreshSidebarData("A", refreshOpts([runRow({ runId: "run-aabbccddeeff", status: "running" })], steps));
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });

        expect(frame).toContain("1/3");
        expect(frame).toContain("s1_cohort_summary");
        expect(frame).toContain("s2_mutation_assoc");
        expect(frame).toContain("s3_clinical_assoc");
        // The seeded `pending` row renders through the queued (hollow) glyph on the same line.
        expect(lineContaining(frame, "s3_clinical_assoc")).toContain(GLYPHS.circleHollow);
        expect(lineContaining(frame, "s1_cohort_summary")).toContain(GLYPHS.check);
        // heading={false}: the run row above is the only place the id tail appears (the embed carries
        // it as a `tag`, but the run row's copy is the sole textual occurrence at this width).
        expect(frame.split(idTail("run-aabbccddeeff")).length - 1).toBe(1);
    });

    test("a terminal newest run renders plain rows — no bar, no step window", async () => {
        await refreshSidebarData(
            "A",
            refreshOpts([
                runRow({
                    runId: "run-aabbccddeeff",
                    status: "completed",
                    completedAt: "2026-07-08T00:01:00.000Z",
                }),
            ]),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain(idTail("run-aabbccddeeff"));
        // A finished run pins its absolute completion time — a durable record read long after a
        // relative age lost its anchor — in the rail's compact form, which shares one fixed-width
        // row with the workflow name (the long absTime form would soft-wrap mid-token).
        expect(frame).toContain(absTimeShort("2026-07-08T00:01:00.000Z"));
        expect(frame).not.toContain(relAge("2026-07-08T00:00:00.000Z"));
        // The meter's segmented bar is the embed's signature (a "/" would also match the absolute
        // date's slashes, so the glyph is the honest absence check).
        expect(frame).not.toContain(GLYPHS.bar);
    });

    test("the rail lists at most the newest 3 runs", async () => {
        // Distinct run ids (the row's distinguisher now the workflow name is dropped) so the cap is
        // asserted on what actually varies row to row. Assert through idTail — it strips dashes and
        // takes the last 6, so a literal would drift from what the row prints.
        const runIds = ["run-000001", "run-000002", "run-000003", "run-000004"];
        const runs = runIds.map((runId) => runRow({ runId, status: "completed", completedAt: "2026-07-08T00:01:00.000Z" }));
        await refreshSidebarData("A", refreshOpts(runs));
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain(idTail("run-000001"));
        expect(frame).toContain(idTail("run-000002"));
        expect(frame).toContain(idTail("run-000003"));
        expect(frame).not.toContain(idTail("run-000004"));
    });

    test("short terminals keep the top of the rail intact (the pane scrolls; sections are not squeezed away)", async () => {
        const steps = [stepRow("s1_cohort_summary", "completed"), stepRow("s2_mutation_assoc", "running"), stepRow("s3_clinical_assoc", "pending")];
        await refreshSidebarData("A", refreshOpts([runRow({ status: "running" })], steps));
        // Size-dependent layout bugs hide at any single size — sweep several short heights.
        for (const height of [10, 14, 18]) {
            const frame = await renderFrame(liveNode(), { width: 44, height });
            expect(frame).toContain("SESSION");
            expect(frame).toContain("ANALYSIS");
        }
    });
});

/**
 * A live `catalog` transfer whose bytes are complete, at one phase. Complete bytes are the whole
 * point: the bar is already full, so only the tail can tell a working child from a dead one.
 */
function unpackedCatalogReport(phase: TransferPhase | null, updatedAt: number): TransferReportView {
    return {
        kind: "catalog",
        row: {
            createdAt: new Date(updatedAt).toISOString(),
            updatedAt: new Date(updatedAt).toISOString(),
            state: "running",
            bytesTransferred: 512,
            totalBytes: 512,
            layersCompleted: 1,
            totalLayers: 1,
            digest: null,
            message: null,
            phase,
        },
        state: "running",
        live: true,
        holderPid: 4242,
    };
}

/** How many cells the rail's transfer bar carries — the row is full when every one of them paints `success`. */
const FULL_BAR_CELLS = 16;

/** The pinned wall clock of the age assertion below. Any instant does, because only the difference renders. */
const NOW_MS = 1_700_000_000_000;

describe("Sidebar TRANSFERS unpacking phase", () => {
    test("a full bar carries the unpacking tail with the age of the last write", async () => {
        // Pin the clock: the age is a live readout, and a real clock that crosses a second between the
        // render and the assertion makes the expected token wrong for no reason the code owns.
        const now = spyOn(Date, "now").mockReturnValue(NOW_MS);
        const updatedAt = NOW_MS - 2_000;
        __setTransferReportsForTest([unpackedCatalogReport("unpacking", updatedAt)]);
        const setup = await testRender(liveNode(), { width: 44, height: 24 });
        try {
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("TRANSFERS");
            // The row word names the phase, and the tail carries the age. The rail is 40 columns, so the
            // meter line soft-wraps and the halves land on different rows — assert the words, not one line.
            expect(frame).toContain("catalog unpacking");
            expect(frame).not.toContain("downloading");
            expect(frame).toContain("active 2s");
            // The bar and the empty remainder paint the SAME glyph, so a character frame cannot tell a
            // full bar from a half one. The `success` role is the only honest fullness signal.
            let filled = 0;
            for (const line of setup.captureSpans().lines) {
                for (const span of line.spans) {
                    if (parseColor(themes[DEFAULT_THEME_ID].colors.success).equals(span.fg)) filled += span.text.length;
                }
            }
            expect(filled).toBe(FULL_BAR_CELLS);
        } finally {
            setup.renderer.destroy();
            now.mockRestore();
        }
    });

    test("a running row with no phase keeps the byte meter alone", async () => {
        __setTransferReportsForTest([unpackedCatalogReport(null, Date.now() - 2_000)]);
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("TRANSFERS");
        expect(frame).toContain("512 B/512 B");
        expect(frame).not.toContain("unpacking");
        expect(frame).not.toContain("active");
    });
});

describe("Sidebar AGENTS section", () => {
    afterEach(() => clearAgentInstances());

    test("a thread with no agent instance has no AGENTS section", async () => {
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).not.toContain("AGENTS");
    });

    test("each instance shows its state and its generation, and the handle paints the foreground on a light theme", async () => {
        setTheme("github-light");
        setAgentInstances([
            {
                handle: "analogy",
                kind: "analogy",
                threadId: "analogy-1",
                state: "idle",
                generation: 2,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
            {
                handle: "planner",
                kind: "planner",
                threadId: "planner-1",
                state: "asking",
                generation: 1,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
        ]);
        const setup = await testRender(liveNode(), { width: 44, height: 30 });
        try {
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("AGENTS");
            expect(lineContaining(frame, "analogy")).toContain(`${GLYPHS.circleHollow} analogy ${GLYPHS.middot} idle ${GLYPHS.middot} gen 2`);
            expect(lineContaining(frame, "planner")).toContain(`${GLYPHS.warning} planner ${GLYPHS.middot} waits for answer ${GLYPHS.middot} gen 1`);
            const fg = spanFg(setup, "planner");
            expect(fg && parseColor(themes["github-light"].colors.fg).equals(fg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
    test("the rail folds an idle agent a day older than the newest activity, and keeps an older agent that works", async () => {
        setAgentInstances([
            {
                handle: "planner-1",
                kind: "planner",
                threadId: "p-1",
                state: "idle",
                generation: 1,
                lastActiveAt: "2026-11-28T09:00:00.000Z",
            },
            {
                handle: "planner-2",
                kind: "planner",
                threadId: "p-2",
                state: "working",
                generation: 0,
                lastActiveAt: "2026-11-28T09:00:00.000Z",
            },
            {
                handle: "planner-3",
                kind: "planner",
                threadId: "p-3",
                state: "idle",
                generation: 1,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
            },
        ]);
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });
        expect(frame).not.toContain("planner-1");
        expect(frame).toContain("planner-2");
        expect(frame).toContain("planner-3");
        expect(frame).toContain("+ 1 earlier");
    });

    test("a run agent shows the ended steps of its run against the total", async () => {
        setAgentInstances([
            {
                handle: "run-3f9a1c2e",
                kind: "run",
                threadId: "run-thread-1",
                state: "working",
                generation: 0,
                lastActiveAt: "2026-12-01T09:00:00.000Z",
                runId: "3f9a1c2e-0000",
                steps: { ended: 3, total: 7 },
            },
        ]);
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });
        expect(lineContaining(frame, "run-3f9a1c2e")).toContain(`${GLYPHS.circleHalf} run-3f9a1c2e ${GLYPHS.middot} works ${GLYPHS.middot} 3/7 steps`);
    });

    test("a click on an agent row opens that agent", async () => {
        const planner = {
            handle: "planner",
            kind: "planner" as const,
            threadId: "planner-1",
            state: "working" as const,
            generation: 0,
            lastActiveAt: "2026-12-01T09:00:00.000Z",
        };
        setAgentInstances([planner]);
        const opened: string[] = [];
        const setup = await testRender(
            () => (
                <WorkspaceContext.Provider value={wsFor(null, "/x")}>
                    <box width="100%" height="100%">
                        <Sidebar messageCount={() => 0} onOpenAgent={(agent) => opened.push(agent.threadId)} />
                    </box>
                </WorkspaceContext.Provider>
            ),
            { width: 44, height: 30 },
        );
        try {
            // The first frame reserves a scrollbar column that the second gives back. Measure the settled layout.
            await setup.renderOnce();
            await Promise.sleep(20);
            await setup.renderOnce();
            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes(`${GLYPHS.circleHalf} planner`));
            expect(y).toBeGreaterThanOrEqual(0);
            await setup.mockMouse.click(present(lines[y]).indexOf("planner"), y);
            await setup.renderOnce();
            expect(opened).toEqual(["planner-1"]);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("Sidebar MODELS section", () => {
    test("before the switch installs (empty models) the section reads 'runtime not ready'", async () => {
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("MODELS");
        // Two 'runtime not ready' lines can appear (RUNS + MODELS); assert MODELS is present and
        // shows no model id.
        expect(frame).toContain("runtime not ready");
        expect(frame).not.toContain("chat claude");
    });

    test("renders each agent's active model and effort", async () => {
        __setAgentModelsForTest({
            current: {
                conversation: "claude-opus-4-8",
                sandbox: "claude-sonnet-4-5",
                observer: "claude-haiku-5-5",
            },
            efforts: { conversation: "xhigh", sandbox: "medium", observer: "low" },
            pending: new Map(),
        });
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("MODELS");
        expect(frame).toContain("chat");
        expect(frame).toContain(`claude-opus-4-8 ${GLYPHS.middot} xhigh`);
        expect(frame).toContain("sandbox");
        expect(frame).toContain("claude-sonnet-4-5");
    });

    test("a scheduled switch shows the pending model on its own indicator line", async () => {
        __setAgentModelsForTest({
            current: {
                conversation: "claude-opus-4-8",
                sandbox: "claude-sonnet-4-5",
                observer: "claude-haiku-5-5",
            },
            efforts: null,
            pending: new Map([["sandbox", { model: "claude-haiku-4-5", effort: "low" }]]),
        });
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("claude-sonnet-4-5"); // still the active sandbox model
        expect(frame).toContain(`claude-haiku-4-5 ${GLYPHS.middot} low`); // the pending selection
        expect(frame).toContain("pending");
    });
});

// The connection line rides the immutable boot-ready state, so each case
// seeds a `ready` boot with the connection identity AND a non-empty agentModels (the section body is
// gated on the switch's authority). It renders above the agent rows in both connection modes, and
// carries ONLY the provider slug — the mode is deliberately absent from the rail (the Status dialog
// owns the full connection detail).
describe("Sidebar MODELS connection line", () => {
    test("cliproxy: shows the provider slug above the agent rows, never the mode", async () => {
        __setBootStateForTest({
            phase: "ready",
            model: "claude-opus-4-8",
            connection: { provider: "anthropic", mode: "cliproxy" },
        });
        __setAgentModelsForTest({
            current: {
                conversation: "claude-opus-4-8",
                sandbox: "claude-sonnet-4-5",
                observer: "claude-haiku-5-5",
            },
            efforts: null,
            pending: new Map(),
        });
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("MODELS");
        expect(frame).toContain("conn");
        expect(frame).toContain("anthropic"); // the configured provider slug
        expect(frame).not.toContain("cliproxy"); // the mode belongs to the Status dialog, not the rail
    });

    test("direct: shows the configured provider slug, never the mode", async () => {
        __setBootStateForTest({
            phase: "ready",
            model: "deepseek-chat",
            connection: { provider: "deepseek", mode: "direct" },
        });
        __setAgentModelsForTest({
            current: {
                conversation: "deepseek-chat",
                sandbox: "deepseek-reasoner",
                observer: "claude-haiku-5-5",
            },
            efforts: null,
            pending: new Map(),
        });
        const frame = await renderFrame(liveNode(), { width: 44, height: 24 });
        expect(frame).toContain("conn");
        expect(frame).toContain("deepseek"); // the configured provider slug
        expect(frame).not.toContain("direct"); // the mode belongs to the Status dialog, not the rail
    });
});

// The ANALYSIS anchor-marker badge is shown in exactly one place, chosen by terminal width: its own
// path line below the breakpoint, or prefixed to the meta line at/above it (where the path is dropped).
// 119/121 straddle `size.breakpointWide` (120); the rail itself stays a fixed width, so only this
// terminal-width flip changes here. The store carries a live anchor with its marker.
describe("Sidebar responsive ANALYSIS badge + path", () => {
    test("narrow: the badge + path own their line; the meta line carries no badge", async () => {
        const a = analysisRow("alpha");
        // The head of the resolved path is short enough to land on the first wrapped rail line.
        const pathHead = dirA.slice(0, 20);

        const frame = await renderFrame(sidebarNode(wsFor(a, dirA, { anchor: anchorAt(dirA), itemCount: 1 })), { width: 119, height: 24 });
        expect(frame).toContain(pathHead); // the path renders below the breakpoint
        expect(lineContaining(frame, pathHead)).toContain(GLYPHS.check); // badge leads the path line
        expect(lineContaining(frame, "item")).not.toContain(GLYPHS.check); // meta line has no badge
    });

    test("wide: the path line disappears and the badge joins the meta line", async () => {
        const a = analysisRow("alpha");
        const pathHead = dirA.slice(0, 20);

        const frame = await renderFrame(sidebarNode(wsFor(a, dirA, { anchor: anchorAt(dirA), itemCount: 1 })), { width: 121, height: 24 });
        expect(frame).not.toContain(pathHead); // no path line at/above the breakpoint
        const meta = lineContaining(frame, "item");
        expect(meta).toContain(`${GLYPHS.check} `); // the badge now prefixes the meta line
        expect(meta).toContain("1 item");
    });
});

// A Section merges its value onto the label row when it fits the rail's usable width, else stacks it
// on the line below — the rail is a fixed width, so this depends on value length, not terminal width.
describe("Sidebar Section header merge vs stacked fallback", () => {
    test("a short ASCII value shares its section's label row; a middot-bearing handle merges too", async () => {
        const a = analysisRow("alpha");
        const frame = await renderFrame(sidebarNode(wsFor(a, dirA, { anchor: anchorAt(dirA), itemCount: 1 })), { width: 44, height: 24 });
        expect(lineContaining(frame, "ANALYSIS")).toContain("alpha"); // pure-ASCII name is cell-accurate → merges up
        // The SESSION handle is `S·nosu` — its `·` is GLYPHS.middot, a single-cell registry glyph the fit
        // check trusts as width 1, so the whole handle (well within the rail) merges onto the label row.
        expect(lineContaining(frame, "SESSION")).toContain("nosu");
    });

    test("a value too long to fit stacks below the label, rendered in full (never truncated)", async () => {
        const longName = "long-analysis-name-that-will-not-fit";
        const a = analysisRow(longName);
        const frame = await renderFrame(sidebarNode(wsFor(a, dirA, { anchor: anchorAt(dirA), itemCount: 1 })), { width: 44, height: 24 });
        expect(lineContaining(frame, "ANALYSIS")).not.toContain(longName); // label row holds only the label
        expect(frame).toContain(longName); // the name renders in full on its own line
    });

    test("a non-ASCII (CJK) name stacks even when its .length would fit, since cells ≠ UTF-16 units", async () => {
        // `分析proj`: .length is 6, so the old unit-count check would MERGE it onto the label row — but the
        // two CJK glyphs are two cells each, so that fit is measured wrong. The conservative guard stacks
        // any non-ASCII value instead. The ASCII `proj` tail is the reliable capture probe (wide-glyph
        // capture is not); the workspace has no linked project, so `proj` appears only in the name.
        const a = analysisRow("分析proj");
        const frame = await renderFrame(sidebarNode(wsFor(a, dirA, { anchor: anchorAt(dirA), itemCount: 1 })), { width: 44, height: 24 });
        expect(lineContaining(frame, "ANALYSIS")).not.toContain("proj"); // did not merge onto the label row
        expect(frame).toContain("proj"); // stacked on its own full line below the label
    });
});

// The embed's elision markers are click targets that scroll its step window, and they sit INSIDE the
// RUNS Section — whose own mouse-up opens the runs picker. opentui propagates mouse events, so without
// containment every scroll click would also pop a dialog over the rail. These pin both halves: the
// marker click is swallowed, and an ordinary click elsewhere in the section still opens the picker.
describe("Sidebar RUNS progress embed — window scroll containment", () => {
    // Twelve steps with the frontier at s8: past the rail window's break-even point, and hiding steps on
    // BOTH sides, so each marker renders and can be clicked.
    function longRunSteps(): RunStepSummary[] {
        return [
            ...["s1", "s2", "s3", "s4", "s5", "s6", "s7"].map((id) => stepRow(id, "completed" as const)),
            stepRow("s8", "running"),
            ...["s9", "s10", "s11", "s12"].map((id) => stepRow(id, "pending" as const)),
        ];
    }

    function runsNode(onOpenRuns: () => void) {
        return sidebarNode(wsFor(null, "/x"), { onOpenRuns });
    }

    test("clicking an elision marker scrolls the window and does NOT open the runs picker", async () => {
        let opened = 0;
        await refreshSidebarData("A", refreshOpts([runRow({ status: "running" })], longRunSteps()));
        const setup = await testRender(
            runsNode(() => opened++),
            { width: 44, height: 34 },
        );
        try {
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("4 earlier steps");

            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes(GLYPHS.arrowUp));
            expect(y).toBeGreaterThanOrEqual(0);
            await setup.mockMouse.click(present(lines[y]).indexOf(GLYPHS.arrowUp), y);
            await setup.renderOnce();

            // The window moved one step earlier...
            expect(setup.captureCharFrame()).toContain("3 earlier steps");
            // ...and the section's activation never fired, so no picker covered the rail.
            expect(opened).toBe(0);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("containment is narrow — a click elsewhere in the RUNS section still opens the picker", async () => {
        let opened = 0;
        await refreshSidebarData("A", refreshOpts([runRow({ status: "running" })], longRunSteps()));
        const setup = await testRender(
            runsNode(() => opened++),
            { width: 44, height: 34 },
        );
        try {
            await setup.renderOnce();
            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes("RUNS"));
            expect(y).toBeGreaterThanOrEqual(0);
            await setup.mockMouse.click(present(lines[y]).indexOf("RUNS"), y);
            await setup.renderOnce();
            expect(opened).toBe(1);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("Sidebar RUNS — concurrent runs", () => {
    /** Refresh options whose run read answers per run id, so two runs can differ. */
    function perRunOpts(runs: RunSummary[], stepsByRunId: Record<string, RunStepSummary[]>): RefreshOpts {
        return refreshOpts(runs, [], {
            loadRun: (_analysisId, runId) => {
                const run = runs.find((r) => r.runId === runId) ?? runRow({ runId });
                return okAsync(detailOf(run, stepsByRunId[runId] ?? []));
            },
        });
    }

    test("two active runs each render their own block — neither is invisible", async () => {
        const runs = [runRow({ runId: "run-aaaaaaaaaaaa", status: "running" }), runRow({ runId: "run-bbbbbbbbbbbb", status: "running" })];
        await refreshSidebarData(
            "A",
            perRunOpts(runs, {
                "run-aaaaaaaaaaaa": [stepRow("alpha_step", "completed"), stepRow("alpha_next", "running")],
                "run-bbbbbbbbbbbb": [stepRow("beta_step", "running"), stepRow("beta_next", "pending")],
            }),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 40 });

        // Both runs' step lists are present: the old single-slot store showed only the newest.
        expect(frame).toContain("alpha_step");
        expect(frame).toContain("beta_step");
        // And each carries its own meter, so the counts belong to their own run.
        expect(frame).toContain("1/2");
        expect(frame).toContain("0/2");
    });

    test("a terminal run collapses to a plain row while an active sibling keeps its block", async () => {
        const runs = [
            runRow({ runId: "run-aaaaaaaaaaaa", status: "running" }),
            runRow({
                runId: "run-bbbbbbbbbbbb",
                status: "completed",
                completedAt: "2026-07-08T00:01:00.000Z",
            }),
        ];
        await refreshSidebarData("A", perRunOpts(runs, { "run-aaaaaaaaaaaa": [stepRow("alpha_step", "running")] }));
        const frame = await renderFrame(liveNode(), { width: 44, height: 40 });

        expect(frame).toContain("alpha_step");
        // The finished run is a row only — its id tail and absolute finish time, no step list.
        expect(frame).toContain(idTail("run-bbbbbbbbbbbb"));
        expect(frame).toContain(absTimeShort("2026-07-08T00:01:00.000Z"));
    });

    test("a plan title labels the run row and plan names label its steps", async () => {
        // The server resolves the plan: the title rides the run, and each step carries its plan name.
        await refreshSidebarData(
            "A",
            perRunOpts(
                [
                    runRow({
                        runId: "run-aaaaaaaaaaaa",
                        status: "running",
                        planTitle: "GSEA cross-species comparison",
                    }),
                ],
                {
                    "run-aaaaaaaaaaaa": [{ ...stepRow("qc_gate", "running"), name: "quality control" }],
                },
            ),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 40 });

        // The row stops showing an opaque id tail once the plan resolves...
        expect(frame).toContain("GSEA");
        // ...and the step shows its human name rather than its slug.
        expect(frame).toContain("quality control");
        expect(frame).not.toContain("qc_gate");
    });

    test("a blocked step shows its reason and a retried step its attempt count", async () => {
        await refreshSidebarData(
            "A",
            perRunOpts([runRow({ runId: "run-aaaaaaaaaaaa", status: "running" })], {
                "run-aaaaaaaaaaaa": [
                    {
                        ...stepRow("blocked_step", "blocked"),
                        blockedReason: "reference panel unavailable",
                    },
                    { ...stepRow("retried_step", "running"), attempts: 3 },
                ],
            }),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 40 });

        // Without the reason a blocker is a bare ✗, indistinguishable from a crash.
        expect(frame).toContain("reference panel");
        // And a retried step reads as failing repeatedly rather than merely slow.
        expect(frame).toContain(`${GLYPHS.multiply}3`);
        // The agent stays out of the rail: at ~37 usable cells it would push the age and the retry
        // count off the row. The run-detail dialog carries it.
        expect(frame).not.toContain("[agent-x]");
    });

    test("a skipped step is visually distinct from a pending one", async () => {
        await refreshSidebarData(
            "A",
            perRunOpts([runRow({ runId: "run-aaaaaaaaaaaa", status: "running" })], {
                "run-aaaaaaaaaaaa": [stepRow("doomed_step", "skipped"), stepRow("waiting_step", "pending")],
            }),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 40 });

        // A skipped step never will run; a pending one still might. Same glyph would say otherwise.
        expect(lineContaining(frame, "doomed_step")).toContain(GLYPHS.emDash);
        expect(lineContaining(frame, "waiting_step")).toContain(GLYPHS.circleHollow);
    });

    test("the rail absorbs several runs across a sweep of terminal heights without throwing", async () => {
        // These layout defects are size-dependent — a single height hides them — and the rail now
        // grows with the number of active runs rather than being a fixed three rows.
        const runs = [
            runRow({ runId: "run-aaaaaaaaaaaa", status: "running" }),
            runRow({ runId: "run-bbbbbbbbbbbb", status: "running" }),
            runRow({ runId: "run-cccccccccccc", status: "running" }),
        ];
        await refreshSidebarData(
            "A",
            perRunOpts(runs, {
                "run-aaaaaaaaaaaa": [stepRow("a1", "running"), stepRow("a2", "pending")],
                "run-bbbbbbbbbbbb": [stepRow("b1", "running"), stepRow("b2", "pending")],
                "run-cccccccccccc": [stepRow("c1", "running"), stepRow("c2", "pending")],
            }),
        );
        for (const height of [10, 14, 18, 24, 30, 40, 50]) {
            const frame = await renderFrame(liveNode(), { width: 44, height });
            // The rail renders at every height — it scrolls rather than clipping or throwing. The
            // sections above RUNS are always in view; RUNS itself is legitimately below the fold on
            // a short terminal, which is what the scroll container is for.
            expect(frame).toContain("SESSION");
        }
        // Once there is room, every active run's steps are reachable.
        const tall = await renderFrame(liveNode(), { width: 44, height: 50 });
        expect(tall).toContain("RUNS");
        expect(tall).toContain("a1");
        expect(tall).toContain("b1");
        expect(tall).toContain("c1");
    });
});

// The USAGE section reads `GET {A}/usage?threadId=` of the local server, so every case here answers that
// read from a fake server and asserts what the rail rows say. WHICH ledger rows a session holds is the
// route's claim (`server/routes/test/usage.test.ts`). The arithmetic claims ("this pair, never its sum") are
// asserted on `usageSectionOf` instead: a character frame containing two numbers cannot pin WHICH numbers
// they are.
describe("Sidebar USAGE section", () => {
    // The thread the workspace binds. The section reports a SESSION, so the read must name it.
    const THREAD = "thr-1";
    const REPORTED: UsageTotals = { calls: 1, inputTokens: 12_400, outputTokens: 3_100 };

    /**
     * Whether `needle` renders on a line the USAGE section owns — the rows between its label row and
     * MODELS's. Frame-scoped assertions would be wrong here: "unavailable" is shared with SESSION /
     * RUNS, so a whole-frame `toContain` passes on another section's degraded row.
     * Like {@link sessionHas}, the MODELS terminator encodes the rail's fixed section order.
     */
    function usageHas(frame: string, needle: string): boolean {
        const lines = frame.split("\n");
        const start = lines.findIndex((l) => l.includes("USAGE"));
        if (start < 0) return false;
        const after = lines.slice(start + 1);
        const end = after.findIndex((l) => l.includes("MODELS"));
        return (end < 0 ? after : after.slice(0, end)).some((l) => l.includes(needle));
    }

    /** A plain analysis row that the fake server answers for. */
    function analysisIn(_dir: string, name: string): Promise<Analysis> {
        return Promise.resolve(analysisRow(name));
    }

    /**
     * A fake `GET {A}/usage`: each read gets the current `totals`, or a 500 while `totals` is `null`. It
     * records each requested URL, thus a case can count the reads.
     */
    function usageServer(initial: UsageTotals | null) {
        let totals = initial;
        const urls: string[] = [];
        const opts: ClientOpts = {
            discover: () => ok({ baseUrl: "http://server.test", token: "t" }),
            fetch: (url) =>
                Promise.try(() => {
                    urls.push(url);
                    if (totals === null) return new Response(JSON.stringify({ error: "internal_error", message: "boom" }), { status: 500 });
                    const view: UsageView = { scope: { kind: "thread", threadId: THREAD }, totals };
                    return new Response(JSON.stringify(view), {
                        headers: { "Content-Type": "application/json" },
                    });
                }),
        };
        return {
            opts,
            urls,
            set(next: UsageTotals | null): void {
                totals = next;
            },
        };
    }

    /**
     * The sidebar under a live analysis whose session is {@link THREAD}.
     *
     * `messageCount` is a caller-driven CONSTANT in every case below, and that is the point: the
     * section must never move because of it. A case that wants the figure to advance drives the chat
     * status instead.
     */
    function usageNode(analysis: Analysis, dir: string, messageCount: () => number, opts: ClientOpts) {
        const ws = { ...wsFor(analysis, dir), sessionId: THREAD };
        return () => (
            <WorkspaceContext.Provider value={ws}>
                <box width="100%" height="100%">
                    <Sidebar messageCount={messageCount} clientOpts={opts} />
                </box>
            </WorkspaceContext.Provider>
        );
    }

    /** Let the reads in flight answer, then paint: a read resolves after the macrotask that the fake fetch ends in. */
    async function settle(setup: Awaited<ReturnType<typeof testRender>>): Promise<void> {
        await Bun.sleep(0);
        await setup.renderOnce();
        await Bun.sleep(0);
        await setup.renderOnce();
    }

    /** One settled frame of `node`, with the renderer destroyed after the capture. */
    async function settledFrame(node: Parameters<typeof testRender>[0], area: { width: number; height: number }): Promise<string> {
        const setup = await testRender(node, area);
        try {
            await setup.renderOnce();
            await settle(setup);
            return setup.captureCharFrame();
        } finally {
            setup.renderer.destroy();
        }
    }

    /** Drive one turn to completion: the calls are recorded inside the loop, so they land before the edge. */
    async function completeTurn(setup: Awaited<ReturnType<typeof testRender>>, record: () => void): Promise<void> {
        setChatStatus("busy");
        await setup.renderOnce();
        record();
        setChatStatus("idle");
        await settle(setup);
    }

    /** The fg of the first captured span whose text contains `needle`, or undefined if none rendered. */
    function spanFg(setup: Awaited<ReturnType<typeof testRender>>, needle: string): RGBA | undefined {
        for (const line of setup.captureSpans().lines) {
            for (const span of line.spans) {
                if (span.text.includes(needle)) return span.fg;
            }
        }
        return undefined;
    }

    test("the cache and reasoning counts nest under the arm they are part of, and no sum is rendered", () => {
        // Summing the input side would give 21.4k, the output side 3.8k, and all five 25.2k. None of
        // those is a number any provider reported, which is the whole reason the parts hang UNDER their
        // arm rather than beside it.
        const quantities = {
            calls: 4,
            inputTokens: 12_400,
            outputTokens: 3_100,
            cacheReadInputTokens: 9_000,
            reasoningTokens: 700,
        };
        expect(usageSectionOf(quantities)).toEqual({ kind: "figure", quantities });
        // The section hands its quantities to the shared figure component unchanged, so what the rail
        // actually paints is what the notation writes for them: two arms, each carrying its own parts.
        expect(tokenFigureDetail(quantities)).toEqual({
            // The LONG writing is what this section renders — its whole subject is the number, so it is
            // read rather than scanned. The compact writing rides along on the same arm, which is what
            // stops the rail and a run row disagreeing about a value.
            input: {
                compact: `${GLYPHS.arrowUp}12.4k`,
                labelled: "12.4k in",
                breakdown: [{ label: "cache read", value: "9.0k" }],
            },
            output: {
                compact: `${GLYPHS.arrowDown}3.1k`,
                labelled: "3.1k out",
                breakdown: [{ label: "reasoning", value: "700" }],
            },
        });
    });

    test("a figure with nothing nested under either arm is the same section case as one that nests", () => {
        // The two arms share a row whether or not anything hangs under them, so the row count no longer
        // depends on the data and there is nothing left for a second case to select. This used to be
        // two kinds (`line` / `detail`), which is exactly the branch the shared component removed.
        const flat = { calls: 4, inputTokens: 12_400, outputTokens: 3_100 };
        const nested = { ...flat, cacheReadInputTokens: 9_000 };
        expect(usageSectionOf(flat)).toEqual({ kind: "figure", quantities: flat });
        expect(usageSectionOf(nested)).toEqual({ kind: "figure", quantities: nested });
    });

    test("no rows at all is a muted absence; rows whose providers reported nothing say so instead", () => {
        // `calls` is the only thing that separates the two — the token sums are absent in both cases,
        // and rendering them identically would claim a session had made no calls when it had.
        expect(usageSectionOf({ calls: 0 })).toEqual({
            kind: "message",
            text: "no usage recorded",
        });
        expect(usageSectionOf({ calls: 1 })).toEqual({
            kind: "message",
            text: `1 call ${GLYPHS.middot} no figures reported`,
        });
        expect(usageSectionOf({ calls: 7 })).toEqual({
            kind: "message",
            text: `7 calls ${GLYPHS.middot} no figures reported`,
        });
    });

    test("a quantity the providers never reported contributes no arm rather than a zero", () => {
        // A half figure is a normal reading here. The arm the provider never reported is `null` — never
        // a zeroed one, which would assert a measurement nobody made — and the component renders the
        // absent WORD in the column it would have occupied, so the reader finds the absence where the
        // figure would have been rather than having to notice a missing edge.
        expect(tokenFigureDetail({ inputTokens: 900 }).output).toBeNull();
        expect(tokenFigureDetail({ outputTokens: 1_500 }).input).toBeNull();
        // ...and the surviving arm still carries its own parts rather than losing them with its peer.
        expect(tokenFigureDetail({ inputTokens: 900, cacheReadInputTokens: 400 })).toEqual({
            input: {
                compact: `${GLYPHS.arrowUp}900`,
                labelled: "900 in",
                breakdown: [{ label: "cache read", value: "400" }],
            },
            output: null,
        });
    });

    test("the section asks for the open session, and paints the totals that the server gives for it", async () => {
        const a = await analysisIn(dirA, "alpha");
        // The session with the run it launched: the server folds the run in (the route pins which rows).
        const server = usageServer({ calls: 2, inputTokens: 820_300, outputTokens: 43_300 });

        const frame = await settledFrame(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );

        expect(server.urls[0]).toBe(`http://server.test/api/v1/analyses/${a.id}/usage?threadId=${THREAD}`);
        expect(usageHas(frame, "820.3k in")).toBe(true);
        expect(usageHas(frame, "43.3k out")).toBe(true);
        expect(usageHas(frame, "863.6k")).toBe(false);
    });

    test("the cache counts render beneath the input arm they are part of, never on its line", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({
            ...REPORTED,
            cacheCreationInputTokens: 2_000,
            cacheReadInputTokens: 9_000,
        });

        const frame = await settledFrame(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );

        const lines = frame.split("\n");
        const inputRow = lines.findIndex((l) => l.includes("12.4k in"));
        const cacheWriteRow = lines.findIndex((l) => l.includes("cache write"));
        const cacheReadRow = lines.findIndex((l) => l.includes("cache read"));
        expect(inputRow).toBeGreaterThanOrEqual(0);
        // The two arms are PEERS and share a row, input at the leading edge and output pushed flush
        // against the trailing one — each at an edge it can be found at without scanning.
        expect(lines[inputRow]).toContain("3.1k out");
        // Trailing rail chrome (the border and the scroll thumb) stripped, so the assertion is about
        // where the FIGURE lands rather than about what the rail paints around it.
        expect(present(lines[inputRow]).replace(TRAILING_NON_ALPHANUMERIC, "").endsWith("3.1k out")).toBe(true);
        // Both cache quantities sit BELOW that row, indented — the nesting is the only thing that says
        // they are parts of input rather than a third and fourth headline...
        expect(cacheWriteRow).toBe(inputRow + 1);
        expect(cacheReadRow).toBe(inputRow + 2);
        // Indented relative to the arm they hang under — the indent is what carries "part of", so a
        // part starting in the arm's own column would read as a third headline.
        expect(present(lines[cacheWriteRow]).indexOf("cache write")).toBeGreaterThan(present(lines[inputRow]).indexOf("12.4k in"));
        // ...and never beside the arm, which is the layout that invites adding a cached prefix to the
        // total it is already inside.
        expect(lines[inputRow]).not.toContain("cache");
        expect(usageHas(frame, "9.0k")).toBe(true);
    });

    test("the figures render before the runtime is ready — the ledger needs no boot", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ ...REPORTED, cacheReadInputTokens: 9_000 });

        const frame = await settledFrame(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );

        // The Postgres-backed sections are still degraded (nothing has booted)...
        expect(frame).toContain("runtime not ready");
        // ...and the ledger reports anyway, as two arms.
        expect(usageHas(frame, "12.4k in")).toBe(true);
        expect(usageHas(frame, "3.1k out")).toBe(true);
        // Neither a sum of the headline pair (15.5k) nor of everything reported (24.5k) appears.
        expect(usageHas(frame, "15.5k")).toBe(false);
        expect(usageHas(frame, "24.5k")).toBe(false);
    });

    test("an analysis with no rows reads as a muted absence, not a zero — and the tone is the distinction", async () => {
        // A character frame carries no color, so "muted absence rather than a zero figure" is only
        // provable on the resolved span fg. github-light is the sharpest case: its pure-#ffffff bg makes
        // an unresolved foreground invisible rather than merely off-palette.
        setTheme("github-light");
        const a = await analysisIn(dirA, "alpha");
        const setup = await testRender(
            usageNode(a, dirA, () => 0, usageServer({ calls: 0 }).opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);
            // No zero figure anywhere, in either written form: "nothing recorded" and "zero spent" are
            // different facts, and the absence rule has to hold identically across both.
            expect(usageHas(setup.captureCharFrame(), `${GLYPHS.arrowUp}0`)).toBe(false);
            expect(usageHas(setup.captureCharFrame(), "0 in")).toBe(false);

            const absent = spanFg(setup, "no usage recorded");
            expect(absent).toBeDefined();
            expect(absent && rgbToHex(absent)).not.toBe("#ffffff");
            expect(absent && parseColor(themes["github-light"].colors.fgMuted).equals(absent)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("an analysis with no bound session says so rather than widening to the analysis total", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer(REPORTED);
        // No thread is resolvable before boot, and the section reports a SESSION — reporting the
        // analysis's total under this label would answer a different question in the same words.
        const ws = { ...wsFor(a, dirA), sessionId: null };
        const frame = await settledFrame(
            () => (
                <WorkspaceContext.Provider value={ws}>
                    <box width="100%" height="100%">
                        <Sidebar messageCount={() => 0} clientOpts={server.opts} />
                    </box>
                </WorkspaceContext.Provider>
            ),
            { width: 44, height: 40 },
        );
        expect(usageHas(frame, "no open session")).toBe(true);
        expect(usageHas(frame, "12.4k")).toBe(false);
        expect(server.urls).toEqual([]);
    });

    test("reported arms paint the section foreground, so data and absence never read alike", async () => {
        setTheme("github-light");
        const a = await analysisIn(dirA, "alpha");
        const setup = await testRender(
            usageNode(a, dirA, () => 0, usageServer({ ...REPORTED, cacheReadInputTokens: 9_000 }).opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            const figures = spanFg(setup, "12.4k in");
            expect(figures).toBeDefined();
            expect(figures && rgbToHex(figures)).not.toBe("#ffffff");
            expect(figures && parseColor(themes["github-light"].colors.fg).equals(figures)).toBe(true);
            // A breakdown is a part, not the answer — muted, and just as explicitly resolved. On a pure
            // white bg an unresolved foreground would be invisible rather than merely off-palette.
            const nested = spanFg(setup, "cache read");
            expect(nested).toBeDefined();
            expect(nested && rgbToHex(nested)).not.toBe("#ffffff");
            expect(nested && parseColor(themes["github-light"].colors.fgMuted).equals(nested)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a failed usage read degrades to 'unavailable' and every other section still renders", async () => {
        const a = await analysisIn(dirA, "alpha");

        const frame = await settledFrame(
            usageNode(a, dirA, () => 0, usageServer(null).opts),
            { width: 44, height: 40 },
        );

        expect(usageHas(frame, "unavailable")).toBe(true);
        for (const label of ["SESSION", "ANALYSIS", "RUNS", "USAGE", "MODELS"]) {
            expect(frame).toContain(label);
        }
        // The rail still carries the sections' own content, not just their labels.
        expect(hasNumberBefore(frame, " item")).toBe(true);
    });

    test("a completed turn advances the figures with no timer elapsing", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ calls: 0 });
        const setup = await testRender(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);

            // The turn's calls land in the ledger while it is still busy — the order the real path
            // takes, since the recorder writes inside the loop — and the status edge is the completion.
            await completeTurn(setup, () => server.set(REPORTED));

            const frame = setup.captureCharFrame();
            expect(usageHas(frame, "12.4k in")).toBe(true);
            expect(usageHas(frame, "3.1k out")).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("a turn that ends in error still advances the figures — it spent what it spent", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ calls: 0 });
        const setup = await testRender(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            setChatStatus("busy");
            await setup.renderOnce();
            server.set(REPORTED);
            setChatStatus("error");
            await settle(setup);
            // The edge is "out of busy", not "busy → idle": a failed turn is exactly when a user goes
            // looking at what it cost, and its calls were recorded before it failed.
            expect(usageHas(setup.captureCharFrame(), "12.4k in")).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("the figures keep advancing once the message count has frozen at the store's cap", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ calls: 0 });
        // MESSAGE_CAP (200) reached: past it the store's push-and-shift leaves the length unchanged, so
        // a memo keyed on the count never fires again. This is the defect the trigger change exists to
        // remove — the count is a CONSTANT here for the whole test and the figures still move twice.
        const setup = await testRender(
            usageNode(a, dirA, () => 200, server.opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);

            await completeTurn(setup, () => server.set(REPORTED));
            expect(usageHas(setup.captureCharFrame(), "12.4k in")).toBe(true);

            await completeTurn(setup, () => server.set({ calls: 2, inputTokens: 13_000, outputTokens: 3_200 }));
            expect(usageHas(setup.captureCharFrame(), "13.0k in")).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("an idle rail issues no usage read — nothing repaints without one of the three triggers", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ calls: 0 });
        const setup = await testRender(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);
            const reads = server.urls.length;

            // A row lands with no run active and no turn in flight. There is no
            // timer of this section's own, so nothing re-reads — which is observable as no request and
            // as the figure NOT moving. The re-read below is the counter-case that keeps this from
            // passing on a section that is simply broken.
            server.set(REPORTED);
            for (let i = 0; i < 5; i++) await settle(setup);
            expect(server.urls.length).toBe(reads);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);
            expect(usageHas(setup.captureCharFrame(), "12.4k")).toBe(false);

            // ...and the same unread row appears the instant a trigger does fire, proving the absence
            // above was the trigger's doing and not a broken read.
            setChatStatus("busy");
            await setup.renderOnce();
            setChatStatus("idle");
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "12.4k in")).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("each tick of the poll reads the usage one time, also a tick whose ledger read writes nothing", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({ calls: 0 });
        // The ledger read of the first tick writes the snapshots. The second one writes nothing, as a
        // read that a newer refresh superseded does. The usage of the session is part of the tick
        // itself, thus the two ticks read it the same.
        let ledgerWrites = true;
        const ticks: { fn: () => void; live: boolean }[] = [];
        let disposeWatch!: () => void;
        createRoot((dispose) => {
            disposeWatch = dispose;
            watchSidebarData(
                { ...wsFor(a, dirA), sessionId: THREAD },
                {
                    refresh: async (id) => {
                        if (ledgerWrites) await refreshSidebarData(id, refreshOpts([runRow({ status: "running" })]));
                    },
                    arm: (fn) => {
                        const tick = { fn, live: true };
                        ticks.push(tick);
                        return () => {
                            tick.live = false;
                        };
                    },
                    checkServer: () => Promise.resolve(true),
                    pollThread: async () => {},
                    pollPaused: async () => {},
                    pollAsks: async () => {},
                },
            );
        });
        const tick = (): void => {
            for (const t of ticks.filter((t) => t.live)) t.fn();
        };
        const setup = await testRender(
            usageNode(a, dirA, () => 0, server.opts),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            expect(usageHas(setup.captureCharFrame(), "no usage recorded")).toBe(true);

            server.set(REPORTED);
            let reads = server.urls.length;
            tick();
            await settle(setup);
            expect(server.urls.length - reads).toBe(1);
            expect(usageHas(setup.captureCharFrame(), "12.4k in")).toBe(true);

            ledgerWrites = false;
            server.set({ calls: 2, inputTokens: 13_000, outputTokens: 3_200 });
            reads = server.urls.length;
            tick();
            await settle(setup);
            expect(server.urls.length - reads).toBe(1);
            expect(usageHas(setup.captureCharFrame(), "13.0k in")).toBe(true);
        } finally {
            setup.renderer.destroy();
            disposeWatch();
        }
    });

    test("clicking the section activates it, with the runtime cold", async () => {
        const a = await analysisIn(dirA, "alpha");
        // `idle`, never `ready`: the whole point of the USAGE section is that it answers from the
        // ledger with the durable engine, its Postgres, and the model proxy all cold. Booting one here
        // would make this test unable to fail for the reason it exists.
        __setBootStateForTest({ phase: "idle" });

        let opened = 0;
        const ws = { ...wsFor(a, dirA), sessionId: THREAD };
        const setup = await testRender(
            () => (
                <WorkspaceContext.Provider value={ws}>
                    <box width="100%" height="100%">
                        <Sidebar messageCount={() => 0} onOpenUsage={() => opened++} clientOpts={usageServer(REPORTED).opts} />
                    </box>
                </WorkspaceContext.Provider>
            ),
            { width: 44, height: 40 },
        );
        try {
            await setup.renderOnce();
            await settle(setup);
            const lines = setup.captureCharFrame().split("\n");
            const y = lines.findIndex((l) => l.includes("USAGE"));
            expect(y).toBeGreaterThanOrEqual(0);

            await setup.mockMouse.click(present(lines[y]).indexOf("USAGE"), y);
            await setup.renderOnce();
            expect(opened).toBe(1);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("the section survives the short-terminal sweep — it scrolls out of view, never breaks the rail", async () => {
        const a = await analysisIn(dirA, "alpha");
        // Every quantity reported, so the section is at its TALLEST (two arms + three nested parts) —
        // the shape most likely to push the rail past a short terminal. Size-dependent layout defects
        // hide at any single height (CLAUDE.md → Layout).
        const server = usageServer({
            ...REPORTED,
            cacheCreationInputTokens: 2_000,
            cacheReadInputTokens: 9_000,
            reasoningTokens: 700,
        });
        for (const height of [10, 14, 18, 24, 34, 40]) {
            const frame = await settledFrame(
                usageNode(a, dirA, () => 0, server.opts),
                { width: 44, height },
            );
            expect(frame).toContain("SESSION");
            expect(frame).toContain("ANALYSIS");
        }
    });

    test("every row fits the rail's usable width — no figure or nested part wraps", async () => {
        const a = await analysisIn(dirA, "alpha");
        const server = usageServer({
            calls: 1,
            inputTokens: 820_300,
            outputTokens: 43_300,
            cacheCreationInputTokens: 120_400,
            cacheReadInputTokens: 700_100,
            reasoningTokens: 12_800,
        });
        const frame = await settledFrame(
            usageNode(a, dirA, () => 0, server.opts),
            { width: size.railWidth, height: 40 },
        );
        // The rail's usable content width: its fixed width less the left border and both paddings.
        const usable = size.railWidth - 1 - space.sm * 2;
        for (const needle of ["820.3k in", "43.3k out", "cache write", "cache read", "reasoning"]) {
            expect(usageHas(frame, needle)).toBe(true);
        }
        // A wrapped row would put the tail of a figure on a line of its own; every one of these rows
        // measures well inside the budget, so none can — the labelled arms included, which are the
        // widest rows this section prints now that it names each quantity in words.
        for (const row of ["820.3k in", `  cache write 120.4k`, `  cache read 700.1k`, "43.3k out", `  reasoning 12.8k`]) {
            expect(row.length).toBeLessThanOrEqual(usable);
        }
    });
});

// RUNS carry the figures of the run they name, because the session headline folds them in and the
// containment has to be visible rather than concealed. The rows come from `sidebar_live`'s snapshots,
// so these drive the store through its injectable ledger reads.
describe("Sidebar per-entity figures", () => {
    /** The rows a section owns — everything between its label row and the next section's label. */
    function sectionRows(frame: string, label: string, nextLabel: string): string[] {
        const lines = frame.split("\n");
        const start = lines.findIndex((l) => l.includes(label));
        if (start < 0) return [];
        const after = lines.slice(start + 1);
        const end = after.findIndex((l) => l.includes(nextLabel));
        return end < 0 ? after : after.slice(0, end);
    }

    test("each run row carries its OWN run's figures", async () => {
        await refreshSidebarData(
            "A",
            refreshOpts([
                runRow({
                    runId: "run-aaaaaa",
                    status: "completed",
                    usage: { calls: 3, inputTokens: 809_200, outputTokens: 40_400 },
                }),
                runRow({
                    runId: "run-bbbbbb",
                    status: "completed",
                    usage: { calls: 1, inputTokens: 1_200, outputTokens: 90 },
                }),
            ]),
        );
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });
        const rows = sectionRows(frame, "RUNS", "USAGE");
        const aRow = rows.findIndex((l) => l.includes(idTail("run-aaaaaa")));
        const bRow = rows.findIndex((l) => l.includes(idTail("run-bbbbbb")));
        expect(aRow).toBeGreaterThanOrEqual(0);
        expect(bRow).toBeGreaterThan(aRow);
        // Each figure sits ON its own row, beside that run's age — the association is what makes two
        // runs of differing consumption readable at all, and a row of its own was costing the section a
        // line without buying anything a middot does not.
        expect(rows[aRow]).toContain(`${GLYPHS.middot} ${GLYPHS.arrowUp}809.2k`);
        expect(rows[bRow]).toContain(`${GLYPHS.middot} ${GLYPHS.arrowUp}1.2k`);
    });

    test("a run with no usage on the wire renders without its figure", async () => {
        // The server leaves `usage` off an entity whose usage read failed: the wire form of a failed read.
        await refreshSidebarData("A", refreshOpts([runRow({ runId: "run-aaaaaa", status: "running" })]));
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });
        // The run survives with everything else it carries — a missing decoration must never take
        // the thing it decorates with it.
        expect(frame).toContain(idTail("run-aaaaaa"));
        expect(frame).not.toContain(GLYPHS.arrowUp);
    });

    test("calls whose providers reported nothing render a muted em dash, never a zero", () => {
        // The three-state ladder is tone, and a character frame carries no color — so it is pinned on
        // the mapping itself.
        expect(entityFigureOf(undefined)).toBeNull();
        expect(entityFigureOf({ calls: 0 })).toBeNull();
        expect(entityFigureOf({ calls: 3 })).toEqual({ role: "fgMuted", text: GLYPHS.emDash });
        expect(entityFigureOf({ calls: 3, inputTokens: 900 })).toEqual({
            role: "fg",
            text: `${GLYPHS.arrowUp}900`,
        });
    });

    test("an entity with no ledger rows carries no figure line at all", async () => {
        // `calls: 0` is not "reported nothing" — it is "made no calls", and the RUNS section is not the
        // place to announce that a run predates the ledger.
        await refreshSidebarData("A", refreshOpts([runRow({ runId: "run-aaaaaa", status: "completed" })]));
        const frame = await renderFrame(liveNode(), { width: 44, height: 30 });
        expect(frame).toContain(idTail("run-aaaaaa"));
        expect(frame).not.toContain(GLYPHS.arrowUp);
        // The row AFTER the run's own is blank, not an indented em dash. Scoped to that row
        // rather than the frame: the em dash is also the rail's absent-timestamp glyph, and this run
        // has no completion stamp, so a frame-wide assertion would pass or fail for the wrong reason.
        const runRows = sectionRows(frame, "RUNS", "USAGE");
        const runIdx = runRows.findIndex((l) => l.includes(idTail("run-aaaaaa")));
        expect(runIdx).toBeGreaterThanOrEqual(0);
        expect(runRows[runIdx + 1] ?? "").not.toContain(GLYPHS.emDash);
    });

    test("a run's figure paints the section foreground on a light theme", async () => {
        setTheme("github-light");
        await refreshSidebarData(
            "A",
            refreshOpts([
                runRow({
                    runId: "run-aaaaaa",
                    status: "completed",
                    usage: { calls: 3, inputTokens: 809_200, outputTokens: 40_400 },
                }),
            ]),
        );
        const setup = await testRender(liveNode(), { width: 44, height: 30 });
        try {
            await setup.renderOnce();
            let fg: RGBA | undefined;
            for (const line of setup.captureSpans().lines) {
                for (const span of line.spans) {
                    if (span.text.includes(`${GLYPHS.arrowUp}809.2k`)) fg = span.fg;
                }
            }
            expect(fg).toBeDefined();
            // github-light's bg is pure #ffffff, so an unresolved foreground is invisible rather than
            // merely off-palette — the one theme where this assertion can fail for the right reason.
            expect(fg && rgbToHex(fg)).not.toBe("#ffffff");
            expect(fg && parseColor(themes["github-light"].colors.fg).equals(fg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});

// The rail is a mouse surface beside the chat, and the keys belong to the chat. A click that opens a
// dialog from a rail section must leave the keys with the composer when the dialog closes: the chat binds
// its keys (typing, `i`, esc) to the composer and to the stream pane, and to nothing on the rail.
describe("a click on a rail section that opens a dialog", () => {
    afterEach(() => dialogClear());

    test("esc closes the dialog and gives the keys back to the composer", async () => {
        const a = analysisRow("alpha");
        const ws = { ...wsFor(a, dirA), sessionId: "thr-1" };
        // The section reads its figure from the server. A failed read paints "unavailable", which is enough here.
        const failing: ClientOpts = {
            discover: () => ok({ baseUrl: "http://server.test", token: "t" }),
            fetch: respondWith(JSON.stringify({ error: "internal_error", message: "boom" }), {
                status: 500,
            }),
        };
        let composer!: TextareaRenderable;
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <WorkspaceContext.Provider value={ws}>
                        <box flexDirection="row" width="100%" height="100%">
                            <box flexGrow={1}>
                                <textarea
                                    ref={(r: TextareaRenderable) => {
                                        composer = r;
                                        queueMicrotask(() => r.focus());
                                    }}
                                />
                            </box>
                            <Sidebar
                                messageCount={() => 0}
                                clientOpts={failing}
                                onOpenUsage={() =>
                                    dialogPush(() => (
                                        <box>
                                            <text>usage breakdown</text>
                                        </box>
                                    ))
                                }
                            />
                            <DialogOverlay />
                        </box>
                    </WorkspaceContext.Provider>
                );
            },
            { width: 100, height: 40 },
        );
        // A lone ESC byte waits 20 ms in the stdin parser before it is a key, thus the settle waits on a real clock.
        const settle = async (): Promise<void> => {
            await Promise.sleep(35);
            await setup.renderOnce();
            await setup.renderOnce();
        };
        try {
            await settle();
            expect(composer.focused).toBe(true);

            const rows = setup.captureCharFrame().split("\n");
            const y = rows.findIndex((row) => row.includes("USAGE"));
            const x = present(rows[y]).indexOf("USAGE");
            const mouse = createMockMouse(setup.renderer);
            await mouse.pressDown(x, y);
            await mouse.release(x, y);
            await settle();
            expect(dialogIsOpen()).toBe(true);

            setup.mockInput.pressEscape();
            await settle();
            // The restore of the focus waits one tick past the unmount of the dialog.
            await Promise.sleep(10);
            await setup.renderOnce();

            expect(dialogIsOpen()).toBe(false);
            expect(composer.focused).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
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
            expect(client.requests.map((r) => r.path)).toContain("/api/v1/projects/p1/sources/s1/items?page=0&perPage=8");
            // The ANALYSIS section names the project of the analysis, also on a light theme.
            expect(frame).toContain("proj: trial");
            setTheme("github-light");
            await setup.renderOnce();
            expect(spanFg(setup, "proj: trial")?.equals(parseColor(themes["github-light"].colors.fgMuted))).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("R6: a poll tick during a slow Local files fetch does not cancel the in-flight read", async () => {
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

            // Simulate a poll tick firing while the first fetch is still pending.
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
                // The poll tick skipped because the first fetch is still in flight.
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
