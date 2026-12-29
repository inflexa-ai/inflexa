import { afterEach, describe, expect, jest, setSystemTime, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { err, errAsync, ok, okAsync, ResultAsync } from "neverthrow";
import { createSignal, type JSX } from "solid-js";

import type { PausedWork } from "../../../api/paused_work.ts";
import type { RetryRunBody, RunDetail, RunSynthesisView } from "../../../api/runs.ts";
import { describeClientError, type ClientError } from "../../../client/api.ts";
import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { present } from "../../../lib/present.ts";
import { streamOf } from "../../../test_support/stream.ts";
import { frameWhenPainted, makeSettle, spanFg } from "../../../test_support/tui.ts";
import { setTheme } from "../../theme.ts";
import { useKeymapRoot } from "../../keymap.ts";
import { groupRunSteps, joinRunSteps, runDecisionLines, RunDetailPane, RunsListPane, type RunDetailOpts } from "../run_detail_pane.tsx";
import { __setPollTicksForTest } from "../../hooks/sidebar_live.ts";
import { mockRunDecisions, mockRunSynthesis } from "../design_gallery_fixtures.ts";

const LIGHT = "github-light";

function sampleRunDetail(over: Partial<RunDetail> = {}): RunDetail {
    return {
        runId: "run-12345678",
        threadId: "t1",
        planId: "plan-1",
        workflowId: "run-12345678",
        workflowName: "executeAnalysis",
        planTitle: "Differential expression",
        status: "running",
        startedAt: "2026-12-17T10:00:00.000Z",
        completedAt: null,
        error: null,
        plan: {
            planId: "plan-1",
            steps: [
                { id: "s1", name: "Quality control", agent: "analyst", level: 0, dependsOn: [] },
                { id: "s2", name: "DESeq2 contrast", agent: "analyst", level: 1, dependsOn: ["s1"] },
                { id: "s3", name: "Pathway enrichment", agent: "analyst", level: 2, dependsOn: ["s2"] },
                { id: "s4", name: "Synthesis report", agent: "analyst", level: 3, dependsOn: ["s3"] },
            ],
        },
        steps: [
            {
                stepId: "s1",
                agentId: "analyst",
                status: "completed",
                startedAt: "2026-12-17T10:00:00.000Z",
                completedAt: "2026-12-17T10:00:20.000Z",
                durationMs: 20_000,
                error: null,
                attempts: 1,
                blockedReason: null,
            },
            {
                stepId: "s2",
                agentId: "analyst",
                status: "running",
                startedAt: "2026-12-17T10:00:21.000Z",
                completedAt: null,
                durationMs: null,
                error: null,
                attempts: 1,
                blockedReason: null,
                usage: { calls: 2, inputTokens: 4000, outputTokens: 800, cacheReadInputTokens: 0, cacheCreationInputTokens: 0, reasoningTokens: 0 },
            },
            {
                stepId: "s3",
                agentId: "analyst",
                status: "blocked",
                startedAt: "2026-12-17T10:00:25.000Z",
                completedAt: null,
                durationMs: null,
                error: null,
                attempts: 2,
                blockedReason: "Missing gene-set file",
            },
        ],
        unattributedUsage: null,
        personMessages: [],
        ...over,
    };
}

function makeOpts(over: Partial<RunDetailOpts> = {}): RunDetailOpts {
    return {
        loadRuns: () => okAsync({ runs: [], total: 0, page: 0, perPage: 20, hasMore: false }),
        loadRun: () => okAsync(sampleRunDetail()),
        loadSynthesis: () => okAsync({ status: "skipped_no_summaries", reason: null, synthesis: null }),
        loadMethods: () =>
            okAsync({
                steps: [
                    {
                        stepId: "s2",
                        methods: {
                            templates: [{ id: "deseq2", version: "1", label: "DESeq2 Wald", script: "tpl-deseq2.R" }],
                            claims: [{ id: "R-28@d560", title: "Use Wald test for pairwise contrasts" }],
                            sources: [],
                        },
                    },
                ],
            }),
        loadDecisions: () => okAsync({ decisions: [] }),
        loadArtifacts: () =>
            okAsync({
                artifacts: [
                    {
                        path: "runs/run-12345678/deseq2_results.csv",
                        absolutePath: "/ws/runs/run-12345678/deseq2_results.csv",
                        size: 2048,
                        fileType: "text/csv",
                        kind: "table",
                        language: "csv",
                        dataset: null,
                        role: "step_output",
                        ownerKind: "run",
                        runId: "run-12345678",
                        stepId: "s2",
                        threadId: null,
                        createdAt: "2026-12-17T10:00:30.000Z",
                        note: null,
                        template: null,
                        linkTarget: null,
                        isResult: true,
                    },
                ],
                total: 1,
                page: 0,
                perPage: 20,
                hasMore: false,
                results: 1,
                extensionCounts: [],
            }),
        streamRun: () => okAsync((async function* () {})()),
        cancelRun: () =>
            okAsync({
                runId: "run-12345678",
                workflowId: "run-12345678",
                outcome: "canceled",
                finalStatus: "canceled",
                converged: { steps: true, charge: true, mandate: true },
            }),
        retryRun: () => okAsync({ runId: "run-new", retriedFromRunId: "run-12345678", planId: "plan-1" }),
        resumePaused: () => okAsync({ workId: "run-12345678", workflows: 1 }),
        holdPaused: () => okAsync({ workId: "run-12345678", workflows: 1 }),
        pausedOf: () => undefined,
        openAskOf: () => undefined,
        refreshPauses: () => Promise.resolve([]),
        openFile: () => undefined,
        notify: () => undefined,
        ...over,
    };
}

describe("joinRunSteps and groupRunSteps", () => {
    test("joins plan step names onto runtime rows and groups into Active, Failed & blocked, Queued, Completed", () => {
        const joined = joinRunSteps(sampleRunDetail());
        expect(joined.map((s) => [s.stepId, s.name, s.status])).toEqual([
            ["s1", "Quality control", "completed"],
            ["s2", "DESeq2 contrast", "running"],
            ["s3", "Pathway enrichment", "blocked"],
            ["s4", "Synthesis report", "pending"],
        ]);

        const groups = groupRunSteps(joined);
        expect(groups.map((g) => [g.key, g.steps.map((s) => s.stepId)])).toEqual([
            ["active", ["s2"]],
            ["attention", ["s3"]],
            ["queued", ["s4"]],
            ["completed", ["s1"]],
        ]);
    });
});

describe("RunDetailPane", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("shows Active and Failed & blocked open, collapses Completed by default, and renders selected step methods and files", async () => {
        setTheme(LIGHT);
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-12345678"
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts()}
                />
            ),
            { width: 95, height: 36 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Differential expression");
            expect(frame).toContain("Active (1)");
            expect(frame).toContain("DESeq2 contrast");
            expect(frame).toContain("Failed & blocked (1)");
            expect(frame).toContain("Pathway enrichment");
            // Completed group is collapsed by default.
            expect(frame).toContain(`${GLYPHS.triangleRight} Completed (1)`);
            expect(frame).not.toContain("Quality control");
            // Selected step methods & files visible; logs & usage collapsed.
            expect(frame).toContain("DESeq2 Wald");
            expect(frame).toContain("runs/run-12345678/deseq2_results.csv");
            expect(frame).toContain(`${GLYPHS.triangleRight} [l] Logs (0)`);
            expect(frame).toContain(`${GLYPHS.triangleRight} [u] Usage`);
            expect(frame).toContain("[c] Cancel");
            const titleFg = spanFg(setup, "Differential expression");
            expect(titleFg && parseColor(themes[LIGHT].colors.fg).equals(titleFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("surfaces Resume and Hold when paused, and Diagnose in chat on failed runs", async () => {
        const pausedWork: PausedWork = {
            kind: "run",
            workId: "run-12345678",
            analysisId: "a1",
            userId: "local",
            waiting: [
                {
                    workflowId: "wf-1",
                    state: "paused",
                    cause: { kind: "outage" },
                    pausedAt: "2026-12-17T10:01:00.000Z",
                    attempt: 1,
                    userId: null,
                },
            ],
        };
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-12345678"
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () => okAsync(sampleRunDetail({ status: "failed", error: "Container OOM killed" })),
                        pausedOf: () => pausedWork,
                    })}
                />
            ),
            { width: 95, height: 28 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Container OOM killed");
            expect(frame).toContain("[r] Resume");
            expect(frame).toContain("[h] Hold");
            expect(frame).toContain("[d] Diagnose in chat");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("renders unavailable state cleanly when the run cannot be read", async () => {
        const err: ClientError = { type: "http", status: 404, body: { error: "not_found", message: "Run not found." } };
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-missing"
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({ loadRun: () => errAsync(err) })}
                />
            ),
            { width: 80, height: 12 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("Run unavailable");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("surfaces Answer from openAskOf, requests step_output role, displays step.error, and sanitizes Diagnose prompt", async () => {
        const artifactQueries: { stepId?: string; role?: string }[] = [];
        const answeredAskIds: string[] = [];
        const diagnosedPrompts: string[] = [];
        const detail = sampleRunDetail({
            status: "failed",
            planTitle: "Untrusted\nModel Title",
            steps: [
                {
                    stepId: "s3",
                    agentId: "pathway",
                    status: "failed",
                    startedAt: "2026-12-17T10:01:00.000Z",
                    completedAt: "2026-12-17T10:01:20.000Z",
                    durationMs: 20_000,
                    error: "DESeq2 crashed: matrix singular",
                    attempts: 1,
                    blockedReason: null,
                },
            ],
        });
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId="run-12345678"
                        initialStepId="s3"
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onAnswerRunAsk={(_runId, ask) => {
                            answeredAskIds.push(ask.askId);
                        }}
                        onDiagnoseInChat={(prompt) => {
                            diagnosedPrompts.push(prompt);
                        }}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(detail),
                            loadArtifacts: (_a, query) => {
                                artifactQueries.push({ stepId: query.stepId, role: query.role });
                                return okAsync({ artifacts: [], total: 0, page: 0, perPage: 20, hasMore: false, results: 0, extensionCounts: [] });
                            },
                            openAskOf: () => ({ askId: "ask-77", handle: "run-1", question: "Pick batch column?", options: [] }),
                        })}
                    />
                );
            },
            { width: 95, height: 34 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("DESeq2 crashed: matrix singular");
            expect(frame).toContain("[a] Answer");
            expect(artifactQueries.some((q) => q.stepId === "s3" && q.role === "step_output")).toBe(true);

            setup.mockInput.pressKey("a");
            setup.mockInput.pressKey("d");
            expect(answeredAskIds).toEqual(["ask-77"]);
            expect(diagnosedPrompts).toEqual(["Diagnose why @run:run-12345678/s3 failed and propose a revised plan or next step."]);
            expect(diagnosedPrompts[0]).not.toContain("Untrusted");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("replays persisted data-activity-entry logs on demand when Logs is expanded on a finished run", async () => {
        let streamOpens = 0;
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId="run-done"
                        initialStepId="s1"
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(sampleRunDetail({ runId: "run-done", status: "completed" })),
                            streamRun: () => {
                                streamOpens += 1;
                                return okAsync(
                                    streamOf([
                                        ok({
                                            type: "data-activity-entry" as const,
                                            id: "ae-1",
                                            runId: "run-done",
                                            stepId: "s1",
                                            phase: "executing" as const,
                                            activity: "Ran FastQC on 12 libraries",
                                            at: "2026-12-17T10:00:10.000Z",
                                        }),
                                    ]),
                                );
                            },
                        })}
                    />
                );
            },
            { width: 95, height: 32 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            // Finished run does not stream while Logs stays collapsed.
            expect(streamOpens).toBe(0);
            setup.mockInput.pressKey("l");
            await Promise.sleep(25);
            await setup.renderOnce();
            expect(streamOpens).toBe(1);
            expect(setup.captureCharFrame()).toContain("Ran FastQC on 12 libraries");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("refreshes methods and decisions as a live run progresses and completes", async () => {
        let phase: "running" | "completed" = "running";
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-live"
                    initialStepId="s2"
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () =>
                            okAsync(
                                sampleRunDetail({
                                    runId: "run-live",
                                    status: phase,
                                    completedAt: phase === "completed" ? "2026-12-17T10:05:00.000Z" : null,
                                }),
                            ),
                        loadMethods: () =>
                            okAsync({
                                steps:
                                    phase === "completed"
                                        ? [
                                              {
                                                  stepId: "s2",
                                                  methods: {
                                                      text: "Ran DESeq2 v1.44 with apeglm shrinkage.",
                                                      templates: [
                                                          {
                                                              id: "de",
                                                              version: "1",
                                                              ref: "custom/de@1",
                                                              label: "DESeq2 apeglm shrinkage",
                                                              method: { id: "deseq2", label: "DESeq2" },
                                                              script: "de.R",
                                                          },
                                                      ],
                                                      claims: [],
                                                      sources: [],
                                                  },
                                              },
                                          ]
                                        : [],
                            }),
                        loadDecisions: () => okAsync(phase === "completed" ? mockRunDecisions : { decisions: [] }),
                    })}
                />
            ),
            { width: 95, height: 39 },
        );
        try {
            __setPollTicksForTest(0);
            await Promise.sleep(20);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).not.toContain("apeglm shrinkage");

            phase = "completed";
            __setPollTicksForTest(1);
            await Promise.sleep(25);
            await setup.renderOnce();
            const after = setup.captureCharFrame();
            expect(after).toContain("apeglm shrinkage");
            expect(after).toContain("decisions of the run agent");
        } finally {
            __setPollTicksForTest(0);
            setup.renderer.destroy();
        }
    });

    test("RunsListPane preserves selection by runId when a new run prepends on refresh", async () => {
        let runsList = [
            {
                runId: "run-b",
                threadId: "t1",
                planId: "plan-1",
                workflowName: "executeAnalysis",
                workflowId: "run-b",
                status: "completed" as const,
                startedAt: "2026-12-17T09:00:00.000Z",
                completedAt: "2026-12-17T09:05:00.000Z",
                error: null,
            },
            {
                runId: "run-a",
                threadId: "t1",
                planId: "plan-1",
                workflowName: "executeAnalysis",
                workflowId: "run-a",
                status: "completed" as const,
                startedAt: "2026-12-17T08:00:00.000Z",
                completedAt: "2026-12-17T08:05:00.000Z",
                error: null,
            },
        ];
        const selected: string[] = [];
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunsListPane
                        analysisId="a1"
                        onSelectRun={(run) => selected.push(run.runId)}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRuns: () => okAsync({ runs: runsList, total: runsList.length, page: 1, perPage: 100, hasMore: false }),
                        })}
                    />
                );
            },
            { width: 90, height: 24 },
        );
        try {
            __setPollTicksForTest(0);
            await Promise.sleep(20);
            await setup.renderOnce();
            // Move selection from run-b (index 0) to run-a (index 1).
            setup.mockInput.pressKey("j");
            await setup.renderOnce();

            // Prepend a brand-new run-c at index 0 and refresh via poll tick.
            runsList = [
                {
                    runId: "run-c",
                    threadId: "t1",
                    planId: "plan-2",
                    workflowName: "executeAnalysis",
                    workflowId: "run-c",
                    status: "completed" as const,
                    startedAt: "2026-12-17T10:00:00.000Z",
                    completedAt: "2026-12-17T10:02:00.000Z",
                    error: null,
                },
                ...runsList,
            ];
            __setPollTicksForTest(1);
            await Promise.sleep(25);
            await setup.renderOnce();

            // Pressing Enter must still open run-a, not run-b which shifted into index 1.
            setup.mockInput.pressEnter();
            expect(selected).toEqual(["run-a"]);
        } finally {
            __setPollTicksForTest(0);
            setup.renderer.destroy();
        }
    });

    test("classifies skipped steps under Completed, fetches methods only for selected step, and rejects out-of-order poll regressions", async () => {
        const grouped = groupRunSteps(
            joinRunSteps(
                sampleRunDetail({
                    steps: [
                        ...sampleRunDetail().steps.slice(0, 3),
                        {
                            stepId: "s4",
                            agentId: "analyst",
                            status: "skipped",
                            startedAt: null,
                            completedAt: "2026-12-17T10:03:00.000Z",
                            durationMs: null,
                            error: null,
                            attempts: 0,
                            blockedReason: null,
                        },
                    ],
                }),
            ),
        );
        const completedGroup = grouped.find((g) => g.key === "completed");
        const queuedGroup = grouped.find((g) => g.key === "queued");
        expect(completedGroup?.steps.map((s) => s.stepId)).toEqual(["s1", "s4"]);
        expect(queuedGroup).toBeUndefined();

        const methodQueries: (readonly string[] | undefined)[] = [];
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-seq"
                    initialStepId="s2"
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadMethods: (_a, _r, stepIds) => {
                            methodQueries.push(stepIds);
                            return okAsync({ steps: [] });
                        },
                    })}
                />
            ),
            { width: 95, height: 30 },
        );
        try {
            await Promise.sleep(25);
            await setup.renderOnce();
            expect(methodQueries).toEqual([["s2"]]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("RunsListPane discloses truncated history when hasMore is true", async () => {
        const setup = await testRender(
            () => (
                <RunsListPane
                    analysisId="a1"
                    onSelectRun={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRuns: () =>
                            okAsync({
                                runs: [
                                    {
                                        runId: "run-1",
                                        threadId: "t1",
                                        planId: "p1",
                                        workflowName: "executeAnalysis",
                                        workflowId: "run-1",
                                        status: "completed" as const,
                                        startedAt: "2026-12-17T09:00:00.000Z",
                                        completedAt: "2026-12-17T09:05:00.000Z",
                                        error: null,
                                    },
                                ],
                                total: 142,
                                page: 1,
                                perPage: 100,
                                hasMore: true,
                            }),
                    })}
                />
            ),
            { width: 95, height: 20 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("Showing newest 1 of 142 runs");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("RunsListPane keeps a slow initial load alive across poll ticks and RunDetailPane deduplicates log entries", async () => {
        let releaseRuns!: () => void;
        const runsGate = new Promise<void>((resolve) => {
            releaseRuns = resolve;
        });
        let loadRunsCalls = 0;
        const setupList = await testRender(
            () => (
                <RunsListPane
                    analysisId="a1"
                    onSelectRun={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRuns: () => {
                            loadRunsCalls += 1;
                            return ResultAsync.fromSafePromise(
                                runsGate.then(() => ({
                                    runs: [
                                        {
                                            runId: "run-slow",
                                            threadId: "t1",
                                            planId: "p1",
                                            workflowName: "executeAnalysis",
                                            workflowId: "run-slow",
                                            planTitle: "Slow run",
                                            status: "completed" as const,
                                            startedAt: "2026-12-17T09:00:00.000Z",
                                            completedAt: "2026-12-17T09:05:00.000Z",
                                            error: null,
                                        },
                                    ],
                                    total: 1,
                                    page: 1,
                                    perPage: 100,
                                    hasMore: false,
                                })),
                            );
                        },
                    })}
                />
            ),
            { width: 90, height: 18 },
        );
        try {
            __setPollTicksForTest(0);
            await Promise.sleep(10);
            __setPollTicksForTest(1);
            await Promise.sleep(10);
            expect(loadRunsCalls).toBe(1);
            releaseRuns();
            await Promise.sleep(25);
            await setupList.renderOnce();
            expect(setupList.captureCharFrame()).toContain("Slow run");
        } finally {
            __setPollTicksForTest(0);
            setupList.renderer.destroy();
        }

        const setupLogs = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId="run-dup-logs"
                        initialStepId="s1"
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(sampleRunDetail({ runId: "run-dup-logs", status: "completed" })),
                            streamRun: () =>
                                okAsync(
                                    streamOf([
                                        ok({
                                            type: "data-activity-entry" as const,
                                            id: "ae-dup",
                                            runId: "run-dup-logs",
                                            stepId: "s1",
                                            phase: "executing" as const,
                                            activity: "Ran FastQC once",
                                            at: "2026-12-17T10:00:10.000Z",
                                        }),
                                        ok({
                                            type: "data-step-activity" as const,
                                            stepId: "s1",
                                            phase: "executing" as const,
                                            activity: "Ran FastQC once",
                                        }),
                                    ]),
                                ),
                        })}
                    />
                );
            },
            { width: 95, height: 32 },
        );
        try {
            await Promise.sleep(20);
            await setupLogs.renderOnce();
            setupLogs.mockInput.pressKey("l");
            await Promise.sleep(25);
            await setupLogs.renderOnce();
            const frame = setupLogs.captureCharFrame();
            expect(frame).toContain("[l] Logs (1)");
            expect(frame.split("Ran FastQC once").length - 1).toBe(1);
        } finally {
            setupLogs.renderer.destroy();
        }
    });
});

describe("Run detail findings", () => {
    const finishedRun = sampleRunDetail({ status: "completed", completedAt: "2026-12-17T10:05:00Z" });
    const produced: RunSynthesisView = { status: "produced", reason: null, synthesis: { ...mockRunSynthesis, runId: finishedRun.runId } };
    const noOutcome: RunSynthesisView = { status: null, reason: null, synthesis: null };
    const firstFinding = present(mockRunSynthesis.findings[0]);

    test.each([
        { view: noOutcome, message: "No findings for this run." },
        {
            view: {
                status: "produced",
                reason: null,
                synthesis: { ...mockRunSynthesis, runId: finishedRun.runId, findings: [{ ...firstFinding, confidence: "low" }] },
            } satisfies RunSynthesisView,
            message: "No high-confidence findings for this run.",
        },
        {
            view: { status: "skipped_no_summaries", reason: null, synthesis: null } satisfies RunSynthesisView,
            message: "Synthesis skipped: no step summaries.",
        },
        {
            view: { status: "skipped_blocker", reason: "The comparison group was absent.", synthesis: null } satisfies RunSynthesisView,
            message: "Synthesis skipped: The comparison group was absent.",
        },
        {
            view: { status: "failed", reason: "The synthesis did not complete.", synthesis: null } satisfies RunSynthesisView,
            message: "Synthesis failed: The synthesis did not complete.",
        },
    ])("shows $message", async ({ view, message }) => {
        const frame = await frameWhenPainted(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId={finishedRun.runId}
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({ loadRun: () => okAsync(finishedRun), loadSynthesis: () => okAsync(view) })}
                />
            ),
            { width: 90, height: 24 },
            message,
            2_500,
        );
        expect(frame).toContain(message);
        expect(frame).not.toContain(firstFinding.title);
    });

    test("rechecks a just-finished run when its synthesis outcome arrives after the run status", async () => {
        const terminal = Promise.withResolvers<RunSynthesisView>();
        const rechecked = Promise.withResolvers<undefined>();
        let run = sampleRunDetail();
        let read = false;
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId={run.runId}
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () => okAsync(run),
                        loadSynthesis: () => {
                            if (!read) {
                                read = true;
                                return ResultAsync.fromSafePromise(terminal.promise);
                            }
                            rechecked.resolve(undefined);
                            return okAsync(produced);
                        },
                    })}
                />
            ),
            { width: 90, height: 29 },
        );
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            expect(setup.captureCharFrame()).toContain("Findings pending.");
            run = finishedRun;
            __setPollTicksForTest(1);
            await settle();
            expect(setup.captureCharFrame()).toContain("Loading findings");
            terminal.resolve(noOutcome);
            await settle();
            expect(setup.captureCharFrame()).toContain("Loading findings");
            await rechecked.promise;
            await settle();
            const frame = setup.captureCharFrame();
            expect(frame).toContain(firstFinding.title);
            expect(frame).toContain("Source: fit-de-model");
            expect(frame).not.toContain("[s] Source:");
        } finally {
            __setPollTicksForTest(0);
            setup.renderer.destroy();
        }
    });

    test("keeps reading a missing outcome until the late synthesis arrives", async () => {
        let reads = 0;
        const frame = await frameWhenPainted(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId={finishedRun.runId}
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () => okAsync(finishedRun),
                        loadSynthesis: () => {
                            reads += 1;
                            return okAsync(reads < 3 ? noOutcome : produced);
                        },
                    })}
                />
            ),
            { width: 90, height: 29 },
            firstFinding.title,
            6_000,
        );
        expect(frame).toContain(firstFinding.title);
        expect(reads).toBe(3);
    }, 10_000);

    test("lists a bounded number of limitations on one line each", async () => {
        const limitations = ["The cohort\nhad\tno replication.", ...Array.from({ length: 54 }, (_, index) => `Limitation ${index + 2}.`)];
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId={finishedRun.runId}
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(finishedRun),
                            loadSynthesis: () => okAsync({ ...produced, synthesis: { ...mockRunSynthesis, runId: finishedRun.runId, limitations } }),
                        })}
                    />
                );
            },
            { width: 90, height: 110 },
        );
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            setup.mockInput.pressKey("v");
            await settle();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("The cohort had no replication.");
            expect(frame).toContain("Limitation 50.");
            expect(frame).not.toContain("Limitation 51.");
            expect(frame).toContain("5 more");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("stops reading a missing outcome after its recheck window and offers a retry", async () => {
        let reads = 0;
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId={finishedRun.runId}
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(finishedRun),
                            loadSynthesis: () => {
                                reads += 1;
                                return reads === 3
                                    ? errAsync({ type: "http", status: 503, body: { error: "unavailable", message: "Server offline." } })
                                    : okAsync(noOutcome);
                            },
                        })}
                    />
                );
            },
            { width: 90, height: 29 },
        );
        try {
            const settle = makeSettle(setup, 0);
            const recheck = makeSettle(setup, 1_100);
            await settle();
            await recheck();
            expect(setup.captureCharFrame()).toContain("No findings for this run.");
            await recheck();
            expect(reads).toBe(3);
            expect(setup.captureCharFrame()).toContain("No findings for this run.");
            setSystemTime(new Date(Date.now() + 31_000));
            await recheck();
            const stopped = reads;
            await recheck();
            expect(reads).toBe(stopped);
            expect(setup.captureCharFrame()).toContain("[t] Retry findings");
            setup.mockInput.pressKey("t");
            await settle();
            expect(reads).toBe(stopped + 1);
        } finally {
            setSystemTime();
            setup.renderer.destroy();
        }
    }, 10_000);

    test("stops reading a missing outcome when the pane closes", async () => {
        let reads = 0;
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId={finishedRun.runId}
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () => okAsync(finishedRun),
                        loadSynthesis: () => {
                            reads += 1;
                            return okAsync(noOutcome);
                        },
                    })}
                />
            ),
            { width: 90, height: 29 },
        );
        await makeSettle(setup, 0)();
        setup.renderer.destroy();
        const closedAt = reads;
        expect(closedAt).toBeGreaterThan(0);
        await Promise.sleep(1_500);
        expect(reads).toBe(closedAt);
    });

    test("a read without an answer before the deadline offers a retry", async () => {
        const started = Promise.withResolvers<undefined>();
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId={finishedRun.runId}
                    onOpenRun={() => undefined}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: () => okAsync(finishedRun),
                        loadSynthesis: (_analysisId, _runId, signal) => {
                            // The deadline timer starts with the read, so the fake clock must be on before it.
                            jest.useFakeTimers();
                            started.resolve(undefined);
                            return new ResultAsync<RunSynthesisView, ClientError>(
                                new Promise((resolve) => signal.addEventListener("abort", () => resolve(err({ type: "aborted" })), { once: true })),
                            );
                        },
                    })}
                />
            ),
            { width: 90, height: 29 },
        );
        try {
            await started.promise;
            jest.advanceTimersByTime(10_000);
            jest.useRealTimers();
            await makeSettle(setup, 0)();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Could not read findings: The Inflexa server did not answer in time.");
            expect(frame).toContain("[t] Retry findings");
        } finally {
            jest.useRealTimers();
            setup.renderer.destroy();
        }
    });

    test("lists citations up to the producer cap and counts the rest", async () => {
        const reference = present(firstFinding.references[0]);
        const citations = (count: number): RunSynthesisView => ({
            ...produced,
            synthesis: {
                ...mockRunSynthesis,
                runId: finishedRun.runId,
                findings: [{ ...firstFinding, references: Array.from({ length: count }, (_, index) => ({ ...reference, citation: `Author ${index + 1}` })) }],
            },
        });
        for (const [count, more] of [
            [50, false],
            [51, true],
        ] as const) {
            const frame = await frameWhenPainted(
                () => (
                    <RunDetailPane
                        analysisId="a1"
                        runId={finishedRun.runId}
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({ loadRun: () => okAsync(finishedRun), loadSynthesis: () => okAsync(citations(count)) })}
                    />
                ),
                { width: 90, height: 90 },
                "Author 50 ",
                2_500,
            );
            expect(frame).not.toContain("Author 51 ");
            expect(frame.includes("1 more")).toBe(more);
        }
    });

    test("retries a transport failure and an unreadable record in the selected run", async () => {
        let state: "offline" | "unreadable" | "produced" = "offline";
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <RunDetailPane
                        analysisId="a1"
                        runId={finishedRun.runId}
                        onOpenRun={() => undefined}
                        onConfirmCancel={() => undefined}
                        onDiagnoseInChat={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadRun: () => okAsync(finishedRun),
                            loadSynthesis: (analysisId, runId) => {
                                if (analysisId !== "a1" || runId !== finishedRun.runId) return okAsync(noOutcome);
                                if (state === "offline") {
                                    return errAsync({ type: "http", status: 503, body: { error: "unavailable", message: "Server offline." } });
                                }
                                return okAsync(state === "unreadable" ? { status: "produced", reason: null, synthesis: null } : produced);
                            },
                        })}
                    />
                );
            },
            { width: 90, height: 29 },
        );
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            const focused = setup.renderer.currentFocusedRenderable;
            expect(focused).not.toBeNull();
            expect(setup.captureCharFrame()).toContain("Could not read findings: Server offline. (HTTP 503 unavailable)");
            state = "unreadable";
            setup.mockInput.pressKey("t");
            await settle();
            expect(setup.captureCharFrame()).toContain("The synthesis record for this run could not be read.");
            state = "produced";
            setup.mockInput.pressKey("t");
            await settle();
            expect(setup.captureCharFrame()).toContain(firstFinding.title);
            expect(setup.renderer.currentFocusedRenderable).toBe(focused);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("reads the new selected run while the previous synthesis read is still pending", async () => {
        const firstRead = Promise.withResolvers<RunSynthesisView>();
        const setup = await testRender(
            () => {
                const [runId, setRunId] = createSignal(finishedRun.runId);
                useKeymapRoot();
                return (
                    <box>
                        <text onMouseDown={() => setRunId("run-new")}>Switch run</text>
                        <RunDetailPane
                            analysisId="a1"
                            runId={runId()}
                            onOpenRun={() => undefined}
                            onConfirmCancel={() => undefined}
                            onDiagnoseInChat={() => undefined}
                            onReference={() => undefined}
                            opts={makeOpts({
                                loadRun: (_analysisId, id) => okAsync({ ...finishedRun, runId: id }),
                                loadSynthesis: (analysisId, id) => {
                                    if (analysisId !== "a1") return okAsync(noOutcome);
                                    if (id === finishedRun.runId) return ResultAsync.fromSafePromise(firstRead.promise);
                                    if (id !== "run-new") return okAsync(noOutcome);
                                    return okAsync({
                                        status: "produced",
                                        reason: null,
                                        synthesis: { ...mockRunSynthesis, runId: id, findings: [{ ...firstFinding, title: "Finding of the new run" }] },
                                    });
                                },
                            })}
                        />
                    </box>
                );
            },
            { width: 90, height: 30 },
        );
        try {
            const settle = makeSettle(setup, 0);
            await settle();
            expect(setup.captureCharFrame()).toContain("Loading findings");
            await setup.mockMouse.click(2, 0);
            await settle();
            expect(setup.captureCharFrame()).toContain("Finding of the new run");
            firstRead.resolve(produced);
            await settle();
            expect(setup.captureCharFrame()).toContain("Finding of the new run");
            expect(setup.captureCharFrame()).not.toContain(firstFinding.title);
        } finally {
            setup.renderer.destroy();
        }
    });
});

describe("runDecisionLines", () => {
    test("gives the departures and the fallbacks that applied, under one heading, and no ask", () => {
        expect(runDecisionLines(mockRunDecisions.decisions)).toEqual([
            "decisions of the run agent",
            "  fallback deseq2, nobody answered: Use the column run_date.",
            "  departure pathway: minimum gene set size = 10 (The brief permits a smaller set for a small cohort.)",
        ]);
    });

    test("a run with no departure and no applied fallback gives no line", () => {
        expect(runDecisionLines([])).toEqual([]);
        expect(runDecisionLines(mockRunDecisions.decisions.slice(0, 1))).toEqual([]);
    });
});

describe("the retry of a run", () => {
    const refused: ClientError = {
        type: "http",
        status: 409,
        body: { error: "conflict", message: "A run of plan plan-1 is active.", details: { reason: "plan_already_running", activeRunId: "run-other" } },
    };
    const lost: ClientError = { type: "aborted" };

    type Outcome = { readonly newRunId: string } | { readonly error: ClientError };
    type Retry = { readonly runId: string; readonly body: RetryRunBody; readonly answer: (outcome: Outcome) => void };

    /** The pane of one run, with each retry held until the test answers it. */
    async function openPane(over: Partial<RunDetail>, opts: Partial<RunDetailOpts> = {}) {
        const retries: Retry[] = [];
        const opened: { readonly runId: string; readonly title?: string }[] = [];
        const notices: string[] = [];
        const [runId, setRunId] = createSignal("run-12345678");
        const Host = (): JSX.Element => {
            useKeymapRoot();
            return (
                <RunDetailPane
                    analysisId="a1"
                    runId={runId()}
                    focusOnMount={true}
                    onOpenRun={(id, title) => void opened.push({ runId: id, title })}
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadRun: (_analysisId, id) => okAsync(sampleRunDetail({ runId: id, planTitle: `Plan of ${id}`, ...over })),
                        retryRun: (_analysisId, id, body) =>
                            new ResultAsync(
                                new Promise((resolve) => {
                                    const answer = (outcome: Outcome): void =>
                                        resolve(
                                            "error" in outcome ? err(outcome.error) : ok({ runId: outcome.newRunId, retriedFromRunId: id, planId: "plan-1" }),
                                        );
                                    retries.push({ runId: id, body, answer });
                                }),
                            ),
                        notify: (notice) => void notices.push(notice.text),
                        ...opts,
                    })}
                />
            );
        };
        const setup = await testRender(() => <Host />, { width: 110, height: 30 });
        const frame = async (): Promise<string> => {
            await Promise.sleep(20);
            await setup.renderOnce();
            return setup.captureCharFrame();
        };
        const press = async (key: string): Promise<string> => {
            setup.mockInput.pressKey(key);
            return await frame();
        };
        await frame();
        return { setup, retries, opened, notices, setRunId, frame, press };
    }

    test.each(["failed", "partial", "canceled"] as const)("scenario: Retry a failed run: a %s run", async (status) => {
        const pane = await openPane({ status });
        try {
            expect(await pane.frame()).toContain("[r] Retry");
            await pane.press("r");
            expect(pane.retries.map((retry) => retry.runId)).toEqual(["run-12345678"]);
            expect(pane.opened).toEqual([]);
            pane.retries[0]?.answer({ newRunId: "run-new" });
            await pane.frame();
            expect(pane.opened).toEqual([{ runId: "run-new", title: "Plan of run-12345678" }]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("scenario: Retry a failed run: a click, with an attempt id and no thread", async () => {
        const pane = await openPane({ status: "failed" });
        try {
            const rows = (await pane.frame()).split("\n");
            const y = rows.findIndex((row) => row.includes("[r] Retry"));
            await pane.setup.mockMouse.click((rows[y] ?? "").indexOf("[r] Retry"), y);
            await pane.frame();
            expect(pane.retries.map((retry) => Object.keys(retry.body))).toEqual([["attemptId"]]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("a control character of a plan title does not reach the terminal", async () => {
        const pane = await openPane({ status: "failed", planTitle: "Mel\u001b[31manoma" });
        try {
            const frame = await pane.press("r");
            expect(frame).toContain("Mel[31manoma");
            expect(frame).not.toContain("\u001b");
            pane.retries[0]?.answer({ newRunId: "run-new" });
            await pane.frame();
            expect(pane.notices).toEqual(["Started Mel[31manoma again."]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test.each([
        ["a running run", { status: "running" }],
        ["a completed run", { status: "completed" }],
        ["a failed run with no plan", { status: "failed", planId: null, plan: null }],
    ] satisfies [string, Partial<RunDetail>][])("scenario: A run that gives no retry: %s", async (_name, over) => {
        const pane = await openPane(over);
        try {
            expect(await pane.press("r")).not.toContain("[r] Retry");
            expect(pane.retries).toEqual([]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("scenario: A paused run", async () => {
        const resumed: string[] = [];
        const pane = await openPane(
            { status: "failed" },
            {
                pausedOf: () => ({ kind: "run", workId: "run-12345678", analysisId: "a1", userId: "local", waiting: [] }),
                resumePaused: (_analysisId, workId) => {
                    resumed.push(workId);
                    return okAsync({ workId, workflows: 1 });
                },
            },
        );
        try {
            const frame = await pane.press("r");
            expect(frame).toContain("[r] Resume");
            expect(frame).not.toContain("[r] Retry");
            expect(resumed).toEqual(["run-12345678"]);
            expect(pane.retries).toEqual([]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("scenario: The server refuses the retry", async () => {
        const pane = await openPane({ status: "failed" });
        try {
            await pane.press("r");
            pane.retries[0]?.answer({ error: refused });
            const frame = await pane.frame();
            expect(frame).toContain("A run of plan plan-1 is active.");
            expect(frame).toContain("[r] Retry");
            expect(pane.opened).toEqual([]);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("scenario: The answer is lost: the second request has the attempt id of the first, and a run that opens again has a new one", async () => {
        const pane = await openPane({ status: "failed" });
        try {
            await pane.press("r");
            pane.retries[0]?.answer({ error: lost });
            const frame = await pane.frame();
            expect(frame).toContain(describeClientError(lost));
            expect(frame).toContain("[r] Retry");
            expect(pane.opened).toEqual([]);
            await pane.press("r");
            expect(pane.retries).toHaveLength(2);
            expect(pane.retries[1]?.body.attemptId).toBe(pane.retries[0]?.body.attemptId ?? "none");

            pane.setRunId("run-other");
            await pane.frame();
            pane.setRunId("run-12345678");
            await pane.frame();
            await pane.press("r");
            expect(pane.retries).toHaveLength(3);
            expect(pane.retries[2]?.body.attemptId).not.toBe(pane.retries[0]?.body.attemptId ?? "none");
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test("scenario: Two presses", async () => {
        const pane = await openPane({ status: "failed" });
        try {
            pane.setup.mockInput.pressKey("r");
            pane.setup.mockInput.pressKey("r");
            await pane.frame();
            expect(pane.retries).toHaveLength(1);
        } finally {
            pane.setup.renderer.destroy();
        }
    });

    test.each([
        ["a new run", { newRunId: "run-new" }, "Started"],
        ["a refusal", { error: refused }, "A run of plan plan-1 is active."],
        ["a lost answer", { error: lost }, describeClientError(lost)],
    ] as const)("scenario: Another run opens before the answer: %s", async (_name, answer, notice) => {
        const pane = await openPane({ status: "failed" });
        try {
            await pane.press("r");
            pane.setRunId("run-other");
            await pane.frame();
            pane.retries[0]?.answer(answer);
            const frame = await pane.frame();
            expect(pane.opened).toEqual([]);
            expect(frame).toContain("Plan of run-other");
            expect(frame).not.toContain("Could not retry");
            expect(frame).toContain("[r] Retry");
            expect(pane.notices).toHaveLength(1);
            expect(pane.notices[0]).toContain(notice);
        } finally {
            pane.setup.renderer.destroy();
        }
    });
});
