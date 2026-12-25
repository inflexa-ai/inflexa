import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";
import { errAsync, okAsync, ResultAsync } from "neverthrow";

import type { PlanView } from "../../../api/runs.ts";
import type { ClientError } from "../../../client/api.ts";
import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { spanFg } from "../../../test_support/tui.ts";
import { setTheme } from "../../theme.ts";
import { useKeymapRoot } from "../../keymap.ts";
import { describePlanApprovalConflict, parseCustomTemplateLookup, PlanDetailPane, planLifecycleState, type PlanDetailOpts } from "../plan_detail_pane.tsx";

const LIGHT = "github-light";

function samplePlanView(over: Partial<PlanView> = {}): PlanView {
    return {
        plan: {
            type: "data-plan",
            id: "plan-part-1",
            planId: "plan-1",
            title: "Differential expression",
            claims: [{ id: "R-10", snapshot: "sha256:71ac", strength: "recommended", title: "Inspect PCA", statement: "Check PCA", evidence: [] }],
            steps: [
                {
                    id: "s1",
                    name: "Quality control",
                    agent: "analyst",
                    question: "Verify sample library sizes and PCA clustering.",
                    acceptance_criteria: ["No outlier samples missed"],
                    constraints: ["Use log2 CPM"],
                    caveats: ["Low sequencing depth in replicate 3"],
                    depends_on: [],
                    track: "qc",
                    step_type: "analysis",
                    maxSteps: 10,
                    grounding: {
                        status: "grounded",
                        snapshot: "sha256:71ac",
                        template: "custom/qc-pca@1",
                        reason: "Matches RNA-seq QC rule",
                        claims: ["R-10"],
                        settings: [{ step: "s1", name: "min_counts", value: 10, source: "rule" }],
                        departures: [],
                    },
                },
                {
                    id: "s2",
                    name: "DESeq2 contrast",
                    agent: "analyst",
                    question: "Estimate fold changes between treated and control.",
                    acceptance_criteria: ["FDR < 0.05 reported"],
                    constraints: [],
                    caveats: [],
                    depends_on: ["s1"],
                    track: "de",
                    step_type: "analysis",
                    maxSteps: 10,
                },
            ],
        },
        parentPlanId: null,
        supersededBy: null,
        runIds: [],
        hasMoreRuns: false,
        ...over,
    };
}

function makeOpts(over: Partial<PlanDetailOpts> = {}): PlanDetailOpts {
    return {
        loadPlan: () => okAsync(samplePlanView()),
        approvePlan: () => okAsync({ planId: "plan-1", runId: "run-99", started: true, message: null }),
        loadTemplate: () =>
            okAsync({
                id: "qc-pca",
                version: 1,
                ref: "custom:qc-pca@1",
                label: "QC PCA",
                description: "PCA check",
                language: "R",
                realizes: [],
                packages: [],
                entrypoint: "qc.R",
                invalid: false,
                pinned: false,
                versions: [],
                directory: "/tpl",
                gaps: [],
                body: "# TEMPLATE.md documentation only",
                files: ["qc.R"],
            }),
        loadTemplateFile: () =>
            okAsync({
                id: "qc-pca",
                version: 1,
                path: "qc.R",
                content: "pca <- prcomp(counts)",
                digest: "0f3a",
            }),
        renderTemplate: () =>
            okAsync({
                ok: true as const,
                ref: "custom/qc-pca@1",
                language: "R" as const,
                entrypoint: "qc.R",
                script: "pca <- prcomp(counts)",
                files: [{ path: "qc.R", content: "pca <- prcomp(counts)" }],
                slots: [{ name: "min_counts", value: "10", source: "plan", adaptable: false, lines: [1] }],
            }),
        notify: () => undefined,
        ...over,
    };
}

describe("planLifecycleState & conflict text", () => {
    test("classifies proposed, launched, and superseded plan views", () => {
        expect(planLifecycleState(samplePlanView())).toEqual({ kind: "proposed" });
        expect(planLifecycleState(samplePlanView({ runIds: ["run-2", "run-1"] }))).toEqual({
            kind: "launched",
            latestRunId: "run-2",
            runCount: 2,
        });
        expect(planLifecycleState(samplePlanView({ supersededBy: "plan-2", runIds: ["run-1"] }))).toEqual({
            kind: "superseded",
            supersededBy: "plan-2",
        });
    });

    test("formats every PlanApprovalConflict reason clearly", () => {
        expect(describePlanApprovalConflict({ reason: "superseded", supersededBy: "plan-2" })).toContain("plan-2");
        expect(describePlanApprovalConflict({ reason: "packages_missing", missing: ["DESeq2"], collisions: [] })).toContain("DESeq2");
        expect(describePlanApprovalConflict({ reason: "suspended" })).toContain("suspended");
    });
});

describe("PlanDetailPane", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("renders layered L1/L2 steps, template slots/script, and keeps grounding and caveats collapsed by default", async () => {
        setTheme(LIGHT);
        const setup = await testRender(
            () => (
                <PlanDetailPane
                    analysisId="a1"
                    threadId="t1"
                    planId="plan-1"
                    onOpenRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts()}
                />
            ),
            { width: 90, height: 42 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Differential expression");
            expect(frame).toContain("L1");
            expect(frame).toContain("L2");
            expect(frame).toContain("Quality control");
            expect(frame).toContain("DESeq2 contrast");
            expect(frame).toContain("custom/qc-pca@1");
            expect(frame).toContain("min_counts = 10");
            expect(frame).toContain("pca <- prcomp(counts)");
            expect(frame).not.toContain("TEMPLATE.md documentation only");
            expect(frame).toContain("[r] Run plan");
            // Grounding and caveats disclosures stay closed by default.
            expect(frame).toContain(`${GLYPHS.triangleRight} [g] Grounding`);
            expect(frame).toContain(`${GLYPHS.triangleRight} [c] Caveats (1)`);
            expect(frame).not.toContain("Matches RNA-seq QC rule");
            expect(frame).not.toContain("Low sequencing depth in replicate 3");
            const titleFg = spanFg(setup, "Differential expression");
            expect(titleFg && parseColor(themes[LIGHT].colors.fg).equals(titleFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("renders superseded state with newer-plan action and hides Run plan", async () => {
        const setup = await testRender(
            () => (
                <PlanDetailPane
                    analysisId="a1"
                    threadId="t1"
                    planId="plan-1"
                    onOpenRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({ loadPlan: () => okAsync(samplePlanView({ supersededBy: "plan-2" })) })}
                />
            ),
            { width: 90, height: 24 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("superseded by plan-2");
            expect(frame).toContain("[s] Open newer plan");
            expect(frame).not.toContain("[r] Run plan");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("renders unavailable state cleanly when the plan fetch fails", async () => {
        const err: ClientError = { type: "http", status: 404, body: { error: "not_found", message: "Plan not found." } };
        const setup = await testRender(
            () => (
                <PlanDetailPane
                    analysisId="a1"
                    threadId="t1"
                    planId="plan-missing"
                    onOpenRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({ loadPlan: () => errAsync(err) })}
                />
            ),
            { width: 90, height: 14 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Plan unavailable from server");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("parseCustomTemplateLookup preserves pinned integer versions and rejects knowledge refs", () => {
        const baseStep = {
            id: "s1",
            name: "Step",
            agent: "analyst",
            question: "q",
            acceptance_criteria: [],
            constraints: [],
            caveats: [],
            depends_on: [],
            track: "t",
            step_type: "analysis",
        };
        expect(parseCustomTemplateLookup({ ...baseStep, template: "tpl-deseq2@1.0.0", templateSource: "knowledge" })).toBeNull();
        expect(parseCustomTemplateLookup({ ...baseStep, template: "custom/my-de", templateSource: "custom" })).toBeNull();
        expect(parseCustomTemplateLookup({ ...baseStep, template: "custom/my-de@2", templateSource: "custom" })).toEqual({
            key: "custom/my-de@2",
            id: "my-de",
            version: 2,
        });
        expect(parseCustomTemplateLookup({ ...baseStep, template: "custom/my-de@notanumber", templateSource: "custom" })).toBeNull();
    });

    test("disables Run plan and refuses rerun when a plan already launched a run", async () => {
        let approveCalls = 0;
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <PlanDetailPane
                        analysisId="a1"
                        threadId="t1"
                        planId="plan-1"
                        onOpenRun={() => undefined}
                        onOpenPlan={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadPlan: () => okAsync(samplePlanView({ runIds: ["run-completed-1"] })),
                            approvePlan: () => {
                                approveCalls += 1;
                                return okAsync({ planId: "plan-1", runId: "run-new", started: true, message: null });
                            },
                        })}
                    />
                );
            },
            { width: 90, height: 24 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("[o] Open run");
            expect(frame).not.toContain("[r] Run plan");
            setup.mockInput.pressKey("r");
            await Promise.sleep(10);
            expect(approveCalls).toBe(0);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("ignores late approval completion after unmount", async () => {
        let resolveApproval!: () => void;
        let approvalStarted = false;
        let openedRun = false;
        const pendingApproval = new Promise<void>((resolve) => {
            resolveApproval = resolve;
        });
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <PlanDetailPane
                        analysisId="a1"
                        threadId="t1"
                        planId="plan-1"
                        onOpenRun={() => {
                            openedRun = true;
                        }}
                        onOpenPlan={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            approvePlan: () => {
                                approvalStarted = true;
                                return ResultAsync.fromSafePromise(
                                    pendingApproval.then(() => ({ planId: "plan-1", runId: "run-99", started: true, message: null })),
                                );
                            },
                        })}
                    />
                );
            },
            { width: 90, height: 30 },
        );
        await Promise.sleep(20);
        await setup.renderOnce();
        setup.mockInput.pressKey("r");
        await Promise.sleep(10);
        expect(approvalStarted).toBe(true);
        setup.renderer.destroy();
        resolveApproval();
        await Promise.sleep(20);
        expect(openedRun).toBe(false);
    });

    test("shows missing slots and pinned entrypoint file when template render reports unresolved slots", async () => {
        const setup = await testRender(
            () => (
                <PlanDetailPane
                    analysisId="a1"
                    threadId="t1"
                    planId="plan-1"
                    onOpenRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        renderTemplate: () =>
                            okAsync({
                                ok: false as const,
                                message: "Missing required slot",
                                issues: [{ slot: "counts_path", reason: "required", message: "counts_path is required" }],
                            }),
                    })}
                />
            ),
            { width: 95, height: 42 },
        );
        try {
            await Promise.sleep(25);
            await setup.renderOnce();
            const frame = setup.captureCharFrame();
            expect(frame).toContain("Missing slot: counts_path: counts_path is required");
            expect(frame).toContain("pca <- prcomp(counts)");
            expect(frame).not.toContain("TEMPLATE.md documentation only");
        } finally {
            setup.renderer.destroy();
        }
    });

    test("updates lifecycle to superseded and opens successor on o when approval returns 409 superseded", async () => {
        const openedPlans: string[] = [];
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <PlanDetailPane
                        analysisId="a1"
                        threadId="t1"
                        planId="plan-1"
                        onOpenRun={() => undefined}
                        onOpenPlan={(id) => openedPlans.push(id)}
                        onReference={() => undefined}
                        opts={makeOpts({
                            approvePlan: () =>
                                errAsync({
                                    type: "http" as const,
                                    status: 409,
                                    body: {
                                        error: "conflict",
                                        message: "Plan superseded",
                                        details: { reason: "superseded", supersededBy: "plan-next" },
                                    },
                                }),
                        })}
                    />
                );
            },
            { width: 95, height: 34 },
        );
        try {
            await Promise.sleep(20);
            await setup.renderOnce();
            expect(setup.captureCharFrame()).toContain("[r] Run plan");
            setup.mockInput.pressKey("r");
            await Promise.sleep(25);
            await setup.renderOnce();
            const after = setup.captureCharFrame();
            expect(after).toContain("Superseded by plan plan-next");
            expect(after).toContain("[s] Open newer plan");
            expect(after).not.toContain("[r] Run plan");
            setup.mockInput.pressKey("o");
            expect(openedPlans).toEqual(["plan-next"]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("forwards typed numeric slots with storedOnly=true and emits returned approval message to chat", async () => {
        const seenRenderRequests: { target: string; storedOnly?: boolean; slots: Record<string, unknown> }[] = [];
        const mergedMessages: string[] = [];
        expect(
            parseCustomTemplateLookup({
                id: "s0",
                name: "Bad",
                agent: "analyst",
                question: "",
                acceptance_criteria: [],
                constraints: [],
                caveats: [],
                depends_on: [],
                track: "",
                step_type: "",
                template: "custom/qc-pca@01",
                templateSource: "custom",
            }),
        ).toBeNull();
        const setup = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <PlanDetailPane
                        analysisId="a1"
                        threadId="t1"
                        planId="plan-1"
                        onOpenRun={() => undefined}
                        onApprovalMessage={(msg) => mergedMessages.push(msg.id)}
                        onOpenPlan={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            renderTemplate: (body) => {
                                seenRenderRequests.push({ target: body.target, storedOnly: body.storedOnly, slots: body.slots });
                                return okAsync({
                                    ok: true as const,
                                    ref: body.target,
                                    language: "R" as const,
                                    entrypoint: "qc.R",
                                    script: "pca <- prcomp(counts)",
                                    files: [],
                                    slots: [{ name: "min_counts", value: body.slots.min_counts, source: "plan", adaptable: false, lines: [1] }],
                                });
                            },
                            approvePlan: () =>
                                okAsync({
                                    planId: "plan-1",
                                    runId: "run-99",
                                    started: true,
                                    message: {
                                        id: "msg-approval-1",
                                        role: "system",
                                        parts: [{ type: "data-plan-approval", id: "ap-1", planId: "plan-1", runId: "run-99" }],
                                    },
                                }),
                        })}
                    />
                );
            },
            { width: 95, height: 34 },
        );
        try {
            await Promise.sleep(25);
            await setup.renderOnce();
            expect(seenRenderRequests).toEqual([{ target: "custom/qc-pca@1", storedOnly: true, slots: { min_counts: 10 } }]);
            setup.mockInput.pressKey("r");
            await Promise.sleep(25);
            expect(mergedMessages).toEqual(["msg-approval-1"]);
        } finally {
            setup.renderer.destroy();
        }
    });

    test("disables approval when stored plan body is null and keeps first setting value on duplicates", async () => {
        const approveCalls: string[] = [];
        const setupNull = await testRender(
            () => {
                useKeymapRoot();
                return (
                    <PlanDetailPane
                        analysisId="a1"
                        threadId="t1"
                        planId="plan-null"
                        fallback={{ title: "Chat fallback", steps: [] }}
                        onOpenRun={() => undefined}
                        onOpenPlan={() => undefined}
                        onReference={() => undefined}
                        opts={makeOpts({
                            loadPlan: () => okAsync(samplePlanView({ plan: null })),
                            approvePlan: () => {
                                approveCalls.push("called");
                                return okAsync({ planId: "plan-null", runId: "run-x", started: true, message: null });
                            },
                        })}
                    />
                );
            },
            { width: 95, height: 24 },
        );
        try {
            await Promise.sleep(20);
            await setupNull.renderOnce();
            expect(setupNull.captureCharFrame()).not.toContain("[r] Run plan");
            setupNull.mockInput.pressKey("r");
            await Promise.sleep(15);
            expect(approveCalls).toEqual([]);
        } finally {
            setupNull.renderer.destroy();
        }

        const seenSlots: Record<string, unknown>[] = [];
        const dupPlan = samplePlanView();
        const firstStep = dupPlan.plan?.steps?.[0];
        if (firstStep?.grounding?.settings) {
            firstStep.grounding.settings.push({ step: "s1", name: "min_counts", value: 99, source: "later" });
        }
        const setupDup = await testRender(
            () => (
                <PlanDetailPane
                    analysisId="a1"
                    threadId="t1"
                    planId="plan-dup"
                    onOpenRun={() => undefined}
                    onOpenPlan={() => undefined}
                    onReference={() => undefined}
                    opts={makeOpts({
                        loadPlan: () => okAsync(dupPlan),
                        renderTemplate: (body) => {
                            seenSlots.push(body.slots);
                            return okAsync({
                                ok: true as const,
                                ref: body.target,
                                language: "R" as const,
                                entrypoint: "qc.R",
                                script: "pca <- prcomp(counts)",
                                files: [],
                                slots: [],
                            });
                        },
                    })}
                />
            ),
            { width: 95, height: 30 },
        );
        try {
            await Promise.sleep(25);
            expect(seenSlots).toEqual([{ min_counts: 10 }]);
        } finally {
            setupDup.renderer.destroy();
        }
    });
});
