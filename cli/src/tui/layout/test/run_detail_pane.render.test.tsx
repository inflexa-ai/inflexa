import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { errAsync, ok, okAsync, ResultAsync } from "neverthrow";

import type { PausedWork } from "../../../api/paused_work.ts";
import type { RunDetail } from "../../../api/runs.ts";
import type { ClientError } from "../../../client/api.ts";
import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { streamOf } from "../../../test_support/stream.ts";
import { spanFg } from "../../../test_support/tui.ts";
import { setTheme } from "../../theme.ts";
import { useKeymapRoot } from "../../keymap.ts";
import { groupRunSteps, joinRunSteps, runDecisionLines, RunDetailPane, RunsListPane, type RunDetailOpts } from "../run_detail_pane.tsx";
import { __setPollTicksForTest } from "../../hooks/sidebar_live.ts";
import { mockRunDecisions } from "../design_gallery_fixtures.ts";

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
        ...over,
    };
}

function makeOpts(over: Partial<RunDetailOpts> = {}): RunDetailOpts {
    return {
        loadRuns: () => okAsync({ runs: [], total: 0, page: 0, perPage: 20, hasMore: false }),
        loadRun: () => okAsync(sampleRunDetail()),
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
                        role: "step_output",
                        ownerKind: "run",
                        runId: "run-12345678",
                        stepId: "s2",
                        threadId: null,
                        createdAt: "2026-12-17T10:00:30.000Z",
                        template: null,
                    },
                ],
                total: 1,
                page: 0,
                perPage: 20,
                hasMore: false,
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
                    onConfirmCancel={() => undefined}
                    onDiagnoseInChat={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts()}
                />
            ),
            { width: 95, height: 32 },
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

    test("surfaces Resume and Hold when paused, and Diagnose / Retry in chat on failed runs", async () => {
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
                },
            ],
        };
        const setup = await testRender(
            () => (
                <RunDetailPane
                    analysisId="a1"
                    runId="run-12345678"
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
            expect(frame).toContain("[d] Diagnose / Retry in chat");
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
                                return okAsync({ artifacts: [], total: 0, page: 0, perPage: 20, hasMore: false, extensionCounts: [] });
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
            { width: 95, height: 34 },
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
