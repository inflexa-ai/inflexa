import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { okAsync } from "neverthrow";

import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { spanFg } from "../../../test_support/tui.ts";
import { setTheme } from "../../theme.ts";
import { DetailPane } from "../detail_pane.tsx";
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
        }),
    loadMethods: () => okAsync({ steps: [] }),
    loadDecisions: () => okAsync({ decisions: [] }),
    loadArtifacts: () => okAsync({ artifacts: [], total: 0, page: 0, perPage: 20, hasMore: false, extensionCounts: [] }),
    streamRun: () => okAsync((async function* () {})()),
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
    answerAsk: () => okAsync({ kind: "applied", text: "ok" }),
    pausedOf: () => undefined,
    openAskOf: () => undefined,
    refreshPauses: () => Promise.resolve([]),
    openFile: () => undefined,
    notify: () => undefined,
};

describe("DetailPane", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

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
});
