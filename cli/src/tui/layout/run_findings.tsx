import { createEffect, createMemo, createSignal, For, onCleanup, Show, type JSX } from "solid-js";
import type { ScrollBoxRenderable } from "@opentui/core";
import type { SynthesizedFinding } from "@inflexa-ai/harness/contracts/index.js";

import type { RunStatus, RunSynthesisView } from "../../api/runs.ts";
import { describeClientError } from "../../client/api.ts";
import type { fetchRunSynthesis } from "../../client/runs.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import { visibleText } from "../../lib/env.ts";
import { collapseWhitespace } from "../../lib/text.ts";
import { runAfter, sleepUntilAbort } from "../../lib/timer.ts";
import { Bold, Fg, PrimaryAction } from "../components/emphasis.tsx";
import { RUN_STATUS_TERMINAL } from "../hooks/sidebar_live.ts";
import { MODE_BASE, useBindings, type BoundBinding } from "../keymap.ts";

type FindingsState = { kind: "pending" } | { kind: "loading" } | { kind: "read_failed"; reason: string } | { kind: "loaded"; view: RunSynthesisView };

const OUTCOME_RECHECK_MS = 1_000;
const OUTCOME_RECHECK_WINDOW_MS = 30_000;
const READ_DEADLINE_MS = 10_000;
const MAX_LISTED = 50;

/** Agent prose on one terminal line: line breaks and tabs become spaces before the control characters go. */
function proseText(text: string): string {
    return visibleText(collapseWhitespace(text));
}

function synthesisMessage(view: RunSynthesisView): string {
    const reason = view.reason === null ? "" : proseText(view.reason);
    switch (view.status) {
        case null:
            return "No findings for this run.";
        case "produced":
            return "No high-confidence findings for this run.";
        case "skipped_no_summaries":
            return `Synthesis skipped: ${reason || "no step summaries."}`;
        case "skipped_blocker":
            return `Synthesis skipped: ${reason || "a blocker prevented synthesis."}`;
        case "failed":
            return reason ? `Synthesis failed: ${reason}` : "Synthesis failed.";
        default: {
            const exhaustive: never = view.status;
            throw new Error(`Unknown synthesis outcome: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** The count that a list of {@link MAX_LISTED} rows leaves out. */
function MoreLine(props: { readonly total: number }): JSX.Element {
    return (
        <Show when={props.total > MAX_LISTED}>
            <text>
                <Fg role="fgMuted">{`${props.total - MAX_LISTED} more`}</Fg>
            </text>
        </Show>
    );
}

/** Findings and source actions inside the run detail scroll body. */
export function RunFindings(props: {
    readonly analysisId: string;
    readonly runId: string;
    readonly runStatus: RunStatus;
    readonly steps: readonly { readonly stepId: string; readonly name: string }[];
    readonly loadSynthesis: typeof fetchRunSynthesis;
    readonly scrollTarget: () => ScrollBoxRenderable | null;
    readonly onSource: (stepId: string) => void;
}): JSX.Element {
    const [state, setState] = createSignal<FindingsState>({ kind: "pending" });
    const [findingIndex, setFindingIndex] = createSignal(0);
    const [limitationsOpen, setLimitationsOpen] = createSignal(false);
    const [retry, setRetry] = createSignal(0);
    const terminal = createMemo((): boolean => RUN_STATUS_TERMINAL[props.runStatus]);

    createEffect(() => {
        const analysisId = props.analysisId;
        const runId = props.runId;
        const loadSynthesis = props.loadSynthesis;
        retry();
        setFindingIndex(0);
        setLimitationsOpen(false);
        if (!terminal()) {
            setState({ kind: "pending" });
            return;
        }

        setState({ kind: "loading" });
        const controller = new AbortController();
        onCleanup(() => controller.abort());
        // The workflow writes the synthesis outcome after the terminal run status, and a run that ended
        // without a synthesis keeps a null outcome. Thus a missing outcome is read again until this time only.
        const recheckUntil = Date.now() + OUTCOME_RECHECK_WINDOW_MS;

        async function recheck(): Promise<void> {
            if (Date.now() >= recheckUntil) return;
            await sleepUntilAbort(OUTCOME_RECHECK_MS, controller.signal);
            read(false);
        }

        function read(first: boolean): void {
            if (controller.signal.aborted) return;
            const deadline = new AbortController();
            const reading = loadSynthesis(analysisId, runId, AbortSignal.any([controller.signal, deadline.signal]));
            const stopDeadline = runAfter(READ_DEADLINE_MS, () => deadline.abort());
            void reading.match(
                async (view) => {
                    stopDeadline();
                    if (controller.signal.aborted) return;
                    if (view.status === "produced" && view.synthesis === null) {
                        setState({ kind: "read_failed", reason: "The synthesis record for this run could not be read." });
                        return;
                    }
                    // The first missing outcome stays in the loading state, so a late outcome does not show an empty result first.
                    if (view.status !== null || !first) setState({ kind: "loaded", view });
                    if (view.status === null) await recheck();
                },
                async (error) => {
                    stopDeadline();
                    if (controller.signal.aborted) return;
                    // A failed recheck keeps the empty result on display.
                    if (!first) {
                        await recheck();
                        return;
                    }
                    const reason = error.type === "aborted" ? "The Inflexa server did not answer in time." : visibleText(describeClientError(error));
                    setState({ kind: "read_failed", reason });
                },
            );
        }

        read(true);
    });

    const synthesis = createMemo(() => {
        const snapshot = state();
        return snapshot.kind === "loaded" && snapshot.view.status === "produced" ? snapshot.view.synthesis : null;
    });
    const findings = createMemo((): readonly SynthesizedFinding[] => synthesis()?.findings.filter((finding) => finding.confidence === "high") ?? []);
    const finding = createMemo((): SynthesizedFinding | undefined => findings()[findingIndex()]);
    const limitations = createMemo((): readonly string[] => synthesis()?.limitations ?? []);
    const references = createMemo(() => finding()?.references ?? []);
    const canRetry = createMemo((): boolean => {
        const snapshot = state();
        return snapshot.kind === "read_failed" || (snapshot.kind === "loaded" && snapshot.view.status === null);
    });
    const source = createMemo(() => {
        const stepId = finding()?.stepId;
        return stepId === undefined ? undefined : props.steps.find((step) => step.stepId === stepId);
    });

    function nextFinding(): void {
        setFindingIndex((index) => (index + 1) % findings().length);
        props.scrollTarget()?.scrollChildIntoView("run-findings-heading");
    }

    function openSource(): void {
        const step = source();
        if (step !== undefined) props.onSource(step.stepId);
    }

    function toggleLimitations(): void {
        setLimitationsOpen((open) => !open);
        props.scrollTarget()?.scrollChildIntoView("run-findings-limitations");
    }

    function retryRead(): void {
        setRetry((attempt) => attempt + 1);
    }

    useBindings(() => {
        const target = props.scrollTarget();
        const bindings: BoundBinding[] = [];
        if (findings().length > 1) bindings.push({ chord: { key: "f" }, run: nextFinding, desc: "Next finding", group: "Run" });
        if (source() !== undefined) bindings.push({ chord: { key: "s" }, run: openSource, desc: "Open source step", group: "Run" });
        if (limitations().length > 0) bindings.push({ chord: { key: "v" }, run: toggleLimitations, desc: "Toggle limitations", group: "Run" });
        if (canRetry()) bindings.push({ chord: { key: "t" }, run: retryRead, desc: "Retry findings read", group: "Run" });
        return { mode: MODE_BASE, enabled: target !== null, target, priority: 20, bindings };
    });

    const statusMessage = (): string => {
        const snapshot = state();
        switch (snapshot.kind) {
            case "pending":
                return "Findings pending.";
            case "loading":
                return `Loading findings${GLYPHS.ellipsis}`;
            case "read_failed":
                return `Could not read findings: ${snapshot.reason}`;
            case "loaded":
                return synthesisMessage(snapshot.view);
        }
    };

    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text id="run-findings-heading">
                <Fg role="fgMuted">
                    <Bold>Findings</Bold>
                </Fg>
            </text>
            <Show
                when={finding()}
                fallback={
                    <text>
                        <Fg role={state().kind === "read_failed" ? "error" : "fgMuted"}>{statusMessage()}</Fg>
                    </text>
                }
            >
                {(item) => (
                    <box flexDirection="column">
                        <text>
                            <Fg role="fg">
                                <Bold>{proseText(item().title)}</Bold>
                            </Fg>
                            <Fg role="fgMuted">{` ${GLYPHS.middot} ${item().verdict === "supported" ? "Supported" : "Not supported"}`}</Fg>
                        </text>
                        <text>
                            <Fg role="fg">{proseText(item().description)}</Fg>
                        </text>
                        <Show
                            when={source()}
                            fallback={
                                <text>
                                    <Fg role="fgMuted">{`Source: ${visibleText(item().stepId)}`}</Fg>
                                </text>
                            }
                        >
                            {(step) => <PrimaryAction role="accent" label={`[s] Source: ${visibleText(step().name)}`} onActivate={openSource} />}
                        </Show>
                        <For each={references().slice(0, MAX_LISTED)}>
                            {(reference) => (
                                <text>
                                    <Fg role="fgMuted">{`${proseText(reference.citation)} ${GLYPHS.middot} PMID ${proseText(reference.pmid)} ${GLYPHS.middot} ${reference.concordance}`}</Fg>
                                </text>
                            )}
                        </For>
                        <MoreLine total={references().length} />
                        <Show when={findings().length > 1}>
                            <PrimaryAction role="accent" label={`[f] Next finding (${findingIndex() + 1}/${findings().length})`} onActivate={nextFinding} />
                        </Show>
                    </box>
                )}
            </Show>
            <Show when={canRetry()}>
                <PrimaryAction role="accent" label="[t] Retry findings" onActivate={retryRead} />
            </Show>
            <Show when={limitations().length > 0}>
                <box id="run-findings-limitations" flexDirection="column">
                    <PrimaryAction
                        role="fgMuted"
                        label={`${limitationsOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} [v] Limitations`}
                        onActivate={toggleLimitations}
                    />
                    <Show when={limitationsOpen()}>
                        <For each={limitations().slice(0, MAX_LISTED)}>
                            {(limitation) => (
                                <text>
                                    <Fg role="fgMuted">{proseText(limitation)}</Fg>
                                </text>
                            )}
                        </For>
                        <MoreLine total={limitations().length} />
                    </Show>
                </box>
            </Show>
        </box>
    );
}
