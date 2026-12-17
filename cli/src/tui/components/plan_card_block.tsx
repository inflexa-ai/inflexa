import { createMemo, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";

import { GLYPHS, space } from "../../lib/design_system.ts";
import { Fg } from "./emphasis.tsx";
import type { PlanCardStepView } from "../../types/session.ts";

/**
 * The one-line grounding summary of a plan: the count of the grounded steps, the count of the flagged
 * steps, and the knowledge release when the steps name one. Null when no step has a grounding.
 * Used inside the Plan detail pane's Grounding disclosure.
 */
export function planGroundingLine(steps: readonly PlanCardStepView[]): string | null {
    const groundings = steps.flatMap((step) => (step.grounding === undefined ? [] : [step.grounding]));
    if (groundings.length === 0) return null;
    const grounded = groundings.filter((grounding) => grounding.status === "grounded").length;
    const flagged = groundings.filter((grounding) => grounding.status === "flagged").length;
    const releases = [...new Set(groundings.map((grounding) => grounding.snapshot).filter((snapshot) => snapshot !== "none"))];
    let line = `grounding: ${grounded} of ${steps.length} steps grounded`;
    if (flagged > 0) line += ` ${GLYPHS.middot} ${flagged} flagged`;
    const [release, ...more] = releases;
    if (release !== undefined && more.length === 0) line += ` ${GLYPHS.middot} knowledge release ${release}`;
    else if (more.length > 0) line += ` ${GLYPHS.middot} ${releases.length} knowledge releases`;
    return line;
}

/** Count of steps whose grounding status is `flagged`. */
export function planFlaggedCount(steps: readonly PlanCardStepView[]): number {
    return steps.filter((step) => step.grounding?.status === "flagged").length;
}

/** Props for {@link PlanCardBlock}. */
export type PlanCardBlockProps = {
    /** The stored plan's id — shown as the heading when the title is empty. */
    planId: string;
    /** Plan title; falls back to the id when the harness card carries none. */
    title: string;
    /** Ordered plan steps. */
    steps: PlanCardStepView[];
    /** When this plan already launched a run, its id so the card offers `Open run`. */
    runId?: string;
    /** Open the plan in the common detail pane. */
    onView?: (planId: string) => void;
    /** Approve and launch this plan directly from the card. */
    onRun?: (planId: string) => void;
    /** Open the already-launched run in the common detail pane. */
    onOpenRun?: (runId: string) => void;
    /** Insert a `@` reference to this plan into the chat composer. */
    onReference?: () => void;
};

/**
 * Compact plan card in chat: semantic title, step count, flagged-only grounding cue, and direct
 * actions (`View plan`, `Run plan` or `Open run`, and `@`). No ASCII DAG renders in chat —
 * inspecting the full layered plan opens the common detail pane.
 */
export function PlanCardBlock(props: PlanCardBlockProps): JSX.Element {
    const heading = (): string => props.title || props.planId;
    const summaryMeta = createMemo((): string => {
        const total = props.steps.length;
        const stepWord = `${total} ${total === 1 ? "step" : "steps"}`;
        const templates = props.steps.filter((step) => (step.grounding?.template ?? "").trim() !== "").length;
        if (templates === 0) return stepWord;
        const open = total - templates;
        return open === 0 ? `${stepWord} ${GLYPHS.middot} ${templates} template` : `${stepWord} ${GLYPHS.middot} ${open} open, ${templates} template`;
    });
    const flagged = createMemo((): number => planFlaggedCount(props.steps));
    const hasActions = (): boolean =>
        props.onView !== undefined ||
        (props.runId !== undefined && props.onOpenRun !== undefined) ||
        (props.runId === undefined && props.onRun !== undefined) ||
        props.onReference !== undefined;

    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text>
                <Fg role="accent">{`${GLYPHS.circle} `}</Fg>
                <Fg role="fg">{heading()}</Fg>
                <Fg role="fgMuted">{` ${GLYPHS.middot} ${summaryMeta()}`}</Fg>
            </text>
            <Show when={flagged() > 0}>
                <box paddingLeft={space.md}>
                    <text>
                        <Fg role="warning">{`${GLYPHS.warning} ${flagged()} ${flagged() === 1 ? "step" : "steps"} flagged`}</Fg>
                    </text>
                </box>
            </Show>
            <Show when={hasActions()}>
                <box flexDirection="row" gap={space.md} paddingLeft={space.md}>
                    <Show when={props.onView}>
                        {(onView: Accessor<(planId: string) => void>) => (
                            <text onMouseDown={() => onView()(props.planId)}>
                                <Fg role="accent">{`[View plan]`}</Fg>
                            </text>
                        )}
                    </Show>
                    <Show when={props.runId !== undefined && props.onOpenRun !== undefined}>
                        <text onMouseDown={() => props.runId !== undefined && props.onOpenRun?.(props.runId)}>
                            <Fg role="accent">{`[Open run ${GLYPHS.arrowUpRight}]`}</Fg>
                        </text>
                    </Show>
                    <Show when={props.runId === undefined && props.onRun !== undefined}>
                        <text onMouseDown={() => props.onRun?.(props.planId)}>
                            <Fg role="success">{`[Run plan]`}</Fg>
                        </text>
                    </Show>
                    <Show when={props.onReference}>
                        {(onReference: Accessor<() => void>) => (
                            <text onMouseDown={() => onReference()()}>
                                <Fg role="fgMuted">{`[@]`}</Fg>
                            </text>
                        )}
                    </Show>
                </box>
            </Show>
        </box>
    );
}
