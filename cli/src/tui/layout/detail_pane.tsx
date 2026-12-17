import { Match, Show, Switch } from "solid-js";
import type { JSX } from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";

import type { RunAskView, RunSummary } from "../../api/runs.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import { Bold, Fg } from "../components/emphasis.tsx";
import type { DetailTarget } from "../hooks/detail_pane.ts";
import { KEYS, MODE_BASE, useBindings } from "../keymap.ts";
import { theme } from "../theme.ts";
import { PlanDetailPane, type PlanDetailOpts } from "./plan_detail_pane.tsx";
import { RunDetailPane, RunsListPane, type RunDetailOpts } from "./run_detail_pane.tsx";

/** Props for {@link DetailPane}. */
export type DetailPaneProps = {
    readonly analysisId: string;
    readonly threadId: string | null;
    readonly target: DetailTarget;
    readonly depth: number;
    /** True when mounted beside chat (`width >= size.breakpointWide`); false when mounted full-width. */
    readonly wide: boolean;
    readonly onBack: () => void;
    readonly onClose: () => void;
    readonly onOpenRun: (runId: string, title?: string) => void;
    readonly onPushRun: (run: RunSummary) => void;
    readonly onOpenPlan: (planId: string) => void;
    readonly onConfirmCancel: (runName: string, onConfirm: () => void) => void;
    readonly onAnswerRunAsk?: (runId: string, ask: RunAskView) => void;
    readonly onDiagnoseInChat: (promptText: string) => void;
    readonly onReference: (ref: string) => void;
    readonly onPaneRef?: (r: ScrollBoxRenderable | null) => void;
    readonly planOpts?: PlanDetailOpts;
    readonly runOpts?: RunDetailOpts;
};

function targetHeading(target: DetailTarget): string {
    switch (target.kind) {
        case "runs":
            return "RUNS";
        case "run":
            return "RUN";
        case "plan":
            return "PLAN";
        case "template":
            return "TEMPLATE";
        default: {
            const _exhaustive: never = target;
            throw new Error(`unhandled detail target: ${JSON.stringify(_exhaustive)}`);
        }
    }
}

/**
 * Common detail pane host: renders beside chat on wide terminals (`>= 120` cols) and full-width on
 * narrow terminals (`< 120` cols) without unmounting the chat transcript.
 */
export function DetailPane(props: DetailPaneProps): JSX.Element {
    let paneRef: ScrollBoxRenderable | null = null;
    const setRef = (r: ScrollBoxRenderable): void => {
        paneRef = r;
        props.onPaneRef?.(r);
    };

    // Esc pops or closes the detail pane when the pane itself is focused (wide mode) or always when full-width (narrow mode).
    useBindings(() => ({
        mode: MODE_BASE,
        target: props.wide ? paneRef : undefined,
        priority: 35,
        bindings: [{ chord: KEYS.escape, run: () => props.onBack(), desc: props.depth > 1 ? "Back" : "Close detail pane", group: "Detail" }],
    }));

    return (
        <box
            width={props.wide ? "50%" : "100%"}
            height="100%"
            flexShrink={0}
            flexDirection="column"
            minHeight={0}
            border={props.wide ? ["left"] : undefined}
            borderColor={theme().border}
            backgroundColor={theme().bgRaised}
        >
            {/* Header bar */}
            <box
                width="100%"
                flexShrink={0}
                flexDirection="row"
                paddingLeft={space.sm}
                paddingRight={space.sm}
                border={["bottom"]}
                borderColor={theme().border}
                backgroundColor={theme().bgRaised}
            >
                <Show when={props.depth > 1}>
                    <text onMouseDown={() => props.onBack()}>
                        <Fg role="accent">{`${GLYPHS.arrowLeft} Back `}</Fg>
                    </text>
                </Show>
                <text>
                    <Fg role="fgMuted">
                        <Bold>{targetHeading(props.target)}</Bold>
                    </Fg>
                </text>
                <box flexGrow={1} />
                <text onMouseDown={() => props.onClose()}>
                    <Fg role="fgMuted">{`${GLYPHS.cross} close`}</Fg>
                </text>
            </box>

            {/* Body */}
            <box flexDirection="column" flexGrow={1} minHeight={0} width="100%">
                <Switch>
                    <Match when={props.target.kind === "runs"}>
                        <RunsListPane
                            analysisId={props.analysisId}
                            onSelectRun={props.onPushRun}
                            onReference={props.onReference}
                            onPaneRef={setRef}
                            opts={props.runOpts}
                        />
                    </Match>
                    <Match when={props.target.kind === "run" ? props.target : undefined} keyed>
                        {(target) => (
                            <RunDetailPane
                                analysisId={props.analysisId}
                                runId={target.runId}
                                title={target.title}
                                initialStepId={target.selectedStepId}
                                onConfirmCancel={props.onConfirmCancel}
                                onAnswerRunAsk={props.onAnswerRunAsk}
                                onDiagnoseInChat={props.onDiagnoseInChat}
                                onReference={props.onReference}
                                onPaneRef={setRef}
                                opts={props.runOpts}
                            />
                        )}
                    </Match>
                    <Match when={props.target.kind === "plan" ? props.target : undefined} keyed>
                        {(target) => (
                            <PlanDetailPane
                                analysisId={props.analysisId}
                                threadId={props.threadId}
                                planId={target.planId}
                                fallback={target.fallback}
                                initialStepId={target.selectedStepId}
                                onOpenRun={props.onOpenRun}
                                onOpenPlan={props.onOpenPlan}
                                onReference={props.onReference}
                                onPaneRef={setRef}
                                opts={props.planOpts}
                            />
                        )}
                    </Match>
                    <Match when={props.target.kind === "template" ? props.target : undefined} keyed>
                        {(target) => (
                            <box flexDirection="column" paddingLeft={space.sm} paddingRight={space.sm} paddingTop={space.sm}>
                                <text>
                                    <Fg role="tool">{target.templateRef}</Fg>
                                    <Show when={target.templateSource}>{(src) => <Fg role="fgMuted">{` (${src()})`}</Fg>}</Show>
                                </text>
                                <text>
                                    <Fg role="fgMuted">{`Step: ${target.stepName}`}</Fg>
                                </text>
                            </box>
                        )}
                    </Match>
                </Switch>
            </box>

            {/* Fixed footer bar — full-width, flexShrink={0}, opaque bgRaised to absorb the 1-cell scrollbox bleed. */}
            <box
                width="100%"
                flexShrink={0}
                flexDirection="row"
                paddingLeft={space.sm}
                paddingRight={space.sm}
                border={["top"]}
                borderColor={theme().border}
                backgroundColor={theme().bgRaised}
            >
                <text>
                    <Fg role="fgMuted">{`j/k select ${GLYPHS.middot} @ ref ${GLYPHS.middot} ${props.depth > 1 ? "esc back" : "esc close"}`}</Fg>
                </text>
            </box>
        </box>
    );
}
