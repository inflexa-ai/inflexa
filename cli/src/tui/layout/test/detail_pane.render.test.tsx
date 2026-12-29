import { Show } from "solid-js";
import { afterEach, describe, expect, test } from "bun:test";
import { parseColor, type BoxRenderable, type ScrollBoxRenderable } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { okAsync } from "neverthrow";

import type { AnswerRunAskBody } from "../../../api/runs.ts";
import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { present } from "../../../lib/present.ts";
import { makeSettle, spanFg } from "../../../test_support/tui.ts";
import { claimPendingDialogFocus, dialogClear, dialogClose, DialogOverlay, dialogPush } from "../../components/dialog/dialog_host.tsx";
import { DialogPanel } from "../../components/dialog/dialog_panel.tsx";
import { RunAskPrompt } from "../../components/run_ask_prompt.tsx";
import { detailDepth, detailOpen, detailTop, openDetail, popDetail, pushDetail, __resetDetailPaneForTest } from "../../hooks/detail_pane.ts";
import { useKeymapRoot } from "../../keymap.ts";
import { setTheme } from "../../theme.ts";
import { DetailPane } from "../detail_pane.tsx";
import { mockRunArtifacts, mockRunSynthesis } from "../design_gallery_fixtures.ts";
import type { RunDetailOpts } from "../run_detail_pane.tsx";

const LIGHT = "github-light";

const mockRunOpts: RunDetailOpts = {
    loadRuns: () =>
        okAsync({
            runs: [
                {
                    runId: "run-abcd1234",
                    threadId: "t1",
                    planId: "p1",
                    workflowId: "run-abcd1234",
                    workflowName: "executeAnalysis",
                    planTitle: "DE analysis",
                    status: "completed",
                    startedAt: "2026-12-17T09:00:00.000Z",
                    completedAt: "2026-12-17T09:05:00.000Z",
                    error: null,
                },
            ],
            total: 1,
            page: 0,
            perPage: 100,
            hasMore: false,
        }),
    loadRun: () =>
        okAsync({
            runId: "run-abcd1234",
            threadId: "t1",
            planId: "p1",
            workflowId: "run-abcd1234",
            workflowName: "executeAnalysis",
            planTitle: "DE analysis",
            status: "completed",
            startedAt: "2026-12-17T09:00:00.000Z",
            completedAt: "2026-12-17T09:05:00.000Z",
            error: null,
            plan: { planId: "p1", steps: [{ id: "s1", name: "QC", agent: "analyst", level: 0, dependsOn: [] }] },
            steps: [
                {
                    stepId: "s1",
                    agentId: "analyst",
                    status: "completed",
                    startedAt: "2026-12-17T09:00:00.000Z",
                    completedAt: "2026-12-17T09:01:00.000Z",
                    durationMs: 60_000,
                    error: null,
                    attempts: 1,
                    blockedReason: null,
                },
            ],
            unattributedUsage: null,
            personMessages: [],
        }),
    loadSynthesis: () => okAsync({ status: "skipped_no_summaries", reason: null, synthesis: null }),
    loadMethods: () => okAsync({ steps: [] }),
    loadDecisions: () => okAsync({ decisions: [] }),
    loadArtifacts: () => okAsync({ artifacts: [], total: 0, page: 0, perPage: 20, hasMore: false, results: 0, extensionCounts: [] }),
    streamRun: () => okAsync((async function* () {})()),
    retryRun: () => okAsync({ runId: "run-new", retriedFromRunId: "run-1", planId: "plan-1" }),
    cancelRun: () =>
        okAsync({
            runId: "run-abcd1234",
            workflowId: "run-abcd1234",
            outcome: "canceled",
            finalStatus: "canceled",
            converged: { steps: true, charge: true, mandate: true },
        }),
    resumePaused: () => okAsync({ workId: "run-abcd1234", workflows: 1 }),
    holdPaused: () => okAsync({ workId: "run-abcd1234", workflows: 1 }),
    pausedOf: () => undefined,
    openAskOf: () => undefined,
    refreshPauses: () => Promise.resolve([]),
    openFile: () => undefined,
    notify: () => undefined,
};

async function renderFindingsPath(width: number, height: number): Promise<{ setup: Awaited<ReturnType<typeof testRender>>; opener: () => BoxRenderable }> {
    const runId = "run-abcd1234";
    const firstFinding = present(mockRunSynthesis.findings[0]);
    const sourceFile = present(mockRunArtifacts.artifacts[0]);
    const opts: RunDetailOpts = {
        ...mockRunOpts,
        loadRun: (analysisId, selectedRunId) =>
            mockRunOpts.loadRun(analysisId, selectedRunId).map((run) => ({
                ...run,
                plan: {
                    planId: "p1",
                    steps: [{ id: "prep", name: "Prepare counts", agent: "analyst", level: 0, dependsOn: [] }, ...(run.plan?.steps ?? [])],
                },
            })),
        loadSynthesis: () =>
            okAsync({
                status: "produced",
                reason: null,
                synthesis: {
                    ...mockRunSynthesis,
                    runId,
                    findings: [
                        { ...firstFinding, stepId: "prep" },
                        { ...firstFinding, confidence: "low", title: "Hidden low-confidence result" },
                        { ...firstFinding, confidence: "medium", title: "Hidden medium-confidence result" },
                        { ...firstFinding, stepId: "s1", title: "Marker B stayed stable", verdict: "not_supported" },
                    ],
                },
            }),
        loadArtifacts: (_analysisId, query) => {
            const artifacts =
                query.stepId === "s1"
                    ? ["qc.csv", ...Array.from({ length: 12 }, (_, index) => `table-${index}.csv`)].map((name) => ({
                          ...sourceFile,
                          path: `runs/run-abcd1234/${name}`,
                          runId,
                          stepId: "s1",
                      }))
                    : [];
            return okAsync({ ...mockRunArtifacts, artifacts, total: artifacts.length });
        },
    };
    const openerRef: { current: BoxRenderable | null } = { current: null };
    const setup = await testRender(
        () => {
            useKeymapRoot();
            return (
                <box width="100%" height="100%" flexDirection="row">
                    <box
                        focusable
                        visible={width >= 120 || !detailOpen()}
                        flexGrow={1}
                        ref={(r: BoxRenderable) => {
                            openerRef.current = r;
                        }}
                    >
                        <text fg={themes[LIGHT].colors.fg}>CHAT COMPOSER</text>
                    </box>
                    <Show when={detailTop()}>
                        {(target) => (
                            <DetailPane
                                analysisId="a1"
                                threadId="t1"
                                target={target()}
                                depth={detailDepth()}
                                wide={width >= 120}
                                onBack={popDetail}
                                onClose={popDetail}
                                onOpenRun={() => undefined}
                                onPushRun={(run) => pushDetail({ kind: "run", runId: run.runId })}
                                onOpenPlan={() => undefined}
                                onConfirmCancel={() => undefined}
                                onDiagnoseInChat={() => undefined}
                                onReference={() => undefined}
                                runOpts={opts}
                            />
                        )}
                    </Show>
                </box>
            );
        },
        { width, height },
    );
    return { setup, opener: () => present(openerRef.current) };
}

describe("DetailPane", () => {
    afterEach(() => {
        dialogClear();
        __resetDetailPaneForTest();
        setTheme(DEFAULT_THEME_ID);
    });

    test("renders beside chat on wide terminals and shows Back when stacked (depth > 1)", async () => {
        setTheme(LIGHT);
        const setup = await testRender(
            () => (
                <box flexDirection="row" width="100%" height="100%">
                    <box flexGrow={1}>
                        <text fg={themes[LIGHT].colors.fg}>CHAT STREAM</text>
                    </box>
                    <DetailPane
                        analysisId="a1"
                        threadId="t1"
                        target={{ kind: "runs" }}
                        depth={2}
                        wide={true}
                        onBack={() => undefined}
                        onClose={() => undefined}
                        onOpenRun={() => undefined}
                        onPushRun={() => undefined}
                        onOpenPlan={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        runOpts={mockRunOpts}
                    />
                </box>
            ),
            { width: 130, height: 18 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("CHAT STREAM");
            expect(frame).toContain("RUNS");
            expect(frame).toContain(`${GLYPHS.arrowLeft} Back`);
            expect(frame).toContain("DE analysis");
            const backFg = spanFg(setup, `${GLYPHS.arrowLeft} Back`);
            expect(backFg && parseColor(themes[LIGHT].colors.accent).equals(backFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("renders full-width on narrow terminals without Back at depth 1", async () => {
        const setup = await testRender(
            () => (
                <DetailPane
                    analysisId="a1"
                    threadId="t1"
                    target={{ kind: "runs" }}
                    depth={1}
                    wide={false}
                    onBack={() => undefined}
                    onClose={() => undefined}
                    onOpenRun={() => undefined}
                    onPushRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    runOpts={mockRunOpts}
                />
            ),
            { width: 90, height: 16 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("RUNS");
            expect(frame).toContain("DE analysis");
            expect(frame).not.toContain(`${GLYPHS.arrowLeft} Back`);
            expect(frame).toContain("esc close");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("opening DetailPane from a dialog command keeps focus in the pane and restores opener focus on Esc", async () => {
        const openerRef: { current: BoxRenderable | null } = { current: null };
        const paneRef: { current: ScrollBoxRenderable | null } = { current: null };
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <box width="100%" height="100%" flexDirection="row">
                        <box
                            focusable
                            flexGrow={1}
                            ref={(r: BoxRenderable) => {
                                openerRef.current = r;
                            }}
                        >
                            <text fg={themes[LIGHT].colors.fg}>OPENER</text>
                        </box>
                        <Show when={detailTop()}>
                            {(target) => (
                                <DetailPane
                                    analysisId="a1"
                                    threadId="t1"
                                    target={target()}
                                    depth={1}
                                    wide={true}
                                    onBack={() => popDetail()}
                                    onClose={() => popDetail()}
                                    onOpenRun={() => undefined}
                                    onPushRun={() => undefined}
                                    onOpenPlan={() => undefined}
                                    onConfirmCancel={() => undefined}
                                    onDiagnoseInChat={() => undefined}
                                    onReference={() => undefined}
                                    onPaneRef={(r) => {
                                        paneRef.current = r;
                                    }}
                                    runOpts={mockRunOpts}
                                />
                            )}
                        </Show>
                        <DialogOverlay />
                    </box>
                );
            },
            { width: 130, height: 20 },
        );
        try {
            await setup.renderOnce();
            openerRef.current?.focus();
            expect(setup.renderer.currentFocusedRenderable).toBe(openerRef.current);

            // Simulate opening a palette dialog, closing it, and immediately opening DetailPane.
            dialogPush(() => (
                <DialogPanel title="Palette" size="md">
                    <text fg={themes[LIGHT].colors.fg}>Open runs</text>
                </DialogPanel>
            ));
            await setup.renderOnce();
            dialogClose("commit");
            openDetail({ kind: "runs" }, claimPendingDialogFocus());
            await Promise.sleep(25);
            await setup.renderOnce();

            // DialogOverlay's deferred restore must NOT steal focus back to openerRef.
            expect(detailOpen()).toBe(true);
            expect(setup.renderer.currentFocusedRenderable).toBe(paneRef.current);

            // Pressing Esc closes the detail pane and restores focus to the original pre-palette opener.
            setup.mockInput.pressEscape();
            await Promise.sleep(45);
            await setup.renderOnce();
            expect(detailOpen()).toBe(false);
            expect(setup.renderer.currentFocusedRenderable).toBe(openerRef.current);
        } finally {
            setup.renderer.destroy();
        }
    });

    test.each([90, 130])("reads findings, opens their source, and restores keyboard focus at %d columns", async (width) => {
        const firstFinding = present(mockRunSynthesis.findings[0]);
        const { setup, opener: openerOf } = await renderFindingsPath(width, 24);
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            const opener = openerOf();
            opener.focus();
            openDetail({ kind: "runs" }, opener);
            await settle();
            expect(setup.captureCharFrame()).toContain("DE analysis");
            setup.mockInput.pressEnter();
            await settle();
            const runFocus = setup.renderer.currentFocusedRenderable;
            const first = setup.captureCharFrame();
            expect(runFocus).not.toBe(opener);
            expect(first).toContain(firstFinding.title);
            expect(first).toContain("Example et al., 2024");
            expect(first).toContain("PMID 99999999");
            expect(first).not.toContain("The cohort had no independent replication.");
            expect(first.includes("CHAT COMPOSER")).toBe(width >= 120);

            setup.mockInput.pressKey("f");
            await settle();
            const second = setup.captureCharFrame();
            expect(second).toContain("Marker B stayed stable");
            expect(second).toContain("Not supported");
            expect(second).toContain("[s] Source: QC");
            setup.mockInput.pressKey("f");
            await settle();
            expect(setup.captureCharFrame()).toContain(firstFinding.title);
            setup.mockInput.pressKey("f");
            await settle();

            setup.mockInput.pressKey("v");
            await settle();
            expect(setup.captureCharFrame()).toContain("The cohort had no independent replication.");
            setup.mockInput.pressKey("v");
            await settle();
            expect(setup.captureCharFrame()).not.toContain("The cohort had no independent replication.");

            setup.mockInput.pressKey("s");
            await settle();
            expect(setup.captureCharFrame()).toContain("QC · completed");
            expect(setup.captureCharFrame()).toContain("runs/run-abcd1234/qc.csv");
            expect(setup.renderer.currentFocusedRenderable).toBe(runFocus);

            const settleEscape = makeSettle(setup, 45);
            setup.mockInput.pressEscape();
            await settleEscape();
            expect(setup.captureCharFrame()).toContain("RUNS");
            expect(setup.renderer.currentFocusedRenderable).not.toBe(runFocus);
            setup.mockInput.pressEscape();
            await settleEscape();
            expect(detailOpen()).toBe(false);
            expect(setup.renderer.currentFocusedRenderable).toBe(opener);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("opens a source step below the viewport into view on a short terminal", async () => {
        const { setup, opener: openerOf } = await renderFindingsPath(65, 16);
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            const opener = openerOf();
            opener.focus();
            openDetail({ kind: "runs" }, opener);
            await settle();
            setup.mockInput.pressEnter();
            await settle();
            setup.mockInput.pressKey("f");
            await settle();
            expect(setup.captureCharFrame()).toContain("[s] Source: QC");
            setup.mockInput.pressKey("s");
            await settle();
            expect(setup.captureCharFrame()).toContain("QC · completed");
            for (let wheel = 0; wheel < 20; wheel++) await setup.mockMouse.scroll(10, 6, "up");
            await settle();
            expect(setup.captureCharFrame()).not.toContain("QC · completed");
            setup.mockInput.pressKey("s");
            await settle();
            expect(setup.captureCharFrame()).toContain("QC · completed");

            for (let wheel = 0; wheel < 4; wheel++) await setup.mockMouse.scroll(10, 6, "down");
            await settle();
            const insideInspector = setup.captureCharFrame();
            expect(insideInspector).toContain("table-");
            expect(insideInspector).not.toContain("QC · completed");
            setup.mockInput.pressKey("s");
            await settle();
            expect(setup.captureCharFrame()).toContain("QC · completed");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("modal RunAskPrompt accepts keyboard option selection and write-mode Esc without closing the dialog", async () => {
        const answers: AnswerRunAskBody[] = [];
        const ask = {
            askId: "ask-modal-1",
            handle: "run-abcd1234",
            question: "Which column is batch?",
            options: [
                { id: "opt-a", label: "batch_id" },
                { id: "opt-b", label: "run_date" },
            ],
            fallback: "Use run_date",
        };
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <box width="100%" height="100%">
                        <DialogOverlay />
                    </box>
                );
            },
            { width: 95, height: 24 },
        );
        try {
            dialogPush(() => (
                <DialogPanel title="Answer run-abcd1234" size="lg">
                    <RunAskPrompt
                        ask={ask}
                        queuedCount={0}
                        onAnswer={(reply) => {
                            answers.push(reply);
                            dialogClose("commit");
                        }}
                        onAskChat={() => undefined}
                    />
                </DialogPanel>
            ));
            await Promise.sleep(20);
            await setup.renderOnce();

            // Enter write mode with `w`, then press Esc to return to choice mode (dialog stays open).
            setup.mockInput.pressKey("w");
            await Promise.sleep(15);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("esc back");

            setup.mockInput.pressEscape();
            await Promise.sleep(45);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("Which column is batch?");
            expect(setup.captureCharFrame()).not.toContain("esc back");

            // Now press `1` to pick the first option inside the modal.
            setup.mockInput.pressKey("1");
            await Promise.sleep(25);
            expect(answers).toEqual([{ kind: "option", id: "opt-a" }]);
        } finally {
            setup.renderer.destroy();
        }
    });
});
