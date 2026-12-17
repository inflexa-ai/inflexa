import { afterEach, describe, expect, test } from "bun:test";
import { parseColor } from "@opentui/core";
import { testRender } from "@opentui/solid";

import { DEFAULT_THEME_ID, GLYPHS, themes } from "../../../lib/design_system.ts";
import { setTheme } from "../../theme.ts";
import { renderFrame, spanFg } from "../../../test_support/tui.ts";
import { PlanCardBlock, planGroundingLine } from "../plan_card_block.tsx";
import type { PlanCardGroundingView, PlanCardStepView } from "../../../types/session.ts";

function step(id: string, depends_on: string[] = [], name = id): PlanCardStepView {
    return {
        id,
        name,
        agent: "analyst",
        question: "question",
        acceptance_criteria: [],
        constraints: [],
        caveats: [],
        depends_on,
        track: "track",
        step_type: "analysis",
    };
}

function grounding(status: string, template = "", snapshot = "sha256:71ac"): PlanCardGroundingView {
    return {
        status,
        snapshot,
        template,
        reason: "r",
        rules: [],
        settings: [],
        departures: [],
        sources: [],
    };
}

describe("PlanCardBlock", () => {
    afterEach(() => setTheme(DEFAULT_THEME_ID));

    test("renders a compact card without any ASCII graph box-drawing at every width", async () => {
        for (const width of [72, 100, 120]) {
            const frame = await renderFrame(
                () => (
                    <PlanCardBlock
                        planId="plan-1"
                        title="Differential expression"
                        steps={[{ ...step("A"), grounding: grounding("grounded", "deseq2-qc") }, step("B", ["A"]), step("C", ["A"])]}
                        onView={() => undefined}
                        onRun={() => undefined}
                        onReference={() => undefined}
                    />
                ),
                { width, height: 8 },
            );
            expect(frame).toContain("Differential expression");
            expect(frame).toContain("3 steps");
            expect(frame).toContain("2 open, 1 template");
            expect(frame).toContain("[View plan]");
            expect(frame).toContain("[Run plan]");
            expect(frame).toContain("[@]");
            expect(frame).not.toContain("┌");
            expect(frame).not.toContain("┴");
        }
    });

    test("shows Open run instead of Run plan when a runId is present", async () => {
        const frame = await renderFrame(
            () => (
                <PlanCardBlock
                    planId="plan-1"
                    title="Differential expression"
                    steps={[step("A")]}
                    runId="run-42"
                    onView={() => undefined}
                    onRun={() => undefined}
                    onOpenRun={() => undefined}
                />
            ),
            { width: 80, height: 6 },
        );
        expect(frame).toContain("[View plan]");
        expect(frame).toContain(`[Open run ${GLYPHS.arrowUpRight}]`);
        expect(frame).not.toContain("[Run plan]");
    });

    test("surfaces a grounding cue only when steps are flagged", async () => {
        const clean = await renderFrame(
            () => <PlanCardBlock planId="plan-1" title="Clean plan" steps={[{ ...step("A"), grounding: grounding("grounded") }]} />,
            { width: 80, height: 6 },
        );
        expect(clean).not.toContain("flagged");
        expect(clean).not.toContain("grounding:");

        const flagged = await renderFrame(
            () => (
                <PlanCardBlock
                    planId="plan-1"
                    title="Flagged plan"
                    steps={[
                        { ...step("A"), grounding: grounding("grounded") },
                        { ...step("B", ["A"]), grounding: grounding("flagged") },
                    ]}
                />
            ),
            { width: 80, height: 6 },
        );
        expect(flagged).toContain(`${GLYPHS.warning} 1 step flagged`);
    });

    test("planGroundingLine summarizes grounded counts and knowledge releases for detail disclosures", () => {
        expect(planGroundingLine([step("A"), step("B")])).toBeNull();
        expect(
            planGroundingLine([
                { ...step("A"), grounding: grounding("grounded", "", "sha256:71ac") },
                { ...step("B"), grounding: grounding("grounded", "", "sha256:ffff") },
            ]),
        ).toBe("grounding: 2 of 2 steps grounded · 2 knowledge releases");
    });

    test("paints explicit light-theme foreground colors on card title and actions", async () => {
        setTheme("github-light");
        const setup = await testRender(
            () => <PlanCardBlock planId="plan-1" title="Light plan" steps={[step("A")]} onView={() => undefined} onRun={() => undefined} />,
            { width: 80, height: 6 },
        );
        try {
            await setup.renderOnce();
            const titleFg = spanFg(setup, "Light plan");
            const actionFg = spanFg(setup, "[View plan]");
            expect(titleFg && parseColor(themes["github-light"].colors.fg).equals(titleFg)).toBe(true);
            expect(actionFg && parseColor(themes["github-light"].colors.accent).equals(actionFg)).toBe(true);
        } finally {
            setup.renderer.destroy();
        }
    });
});
