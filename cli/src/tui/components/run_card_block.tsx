import { createMemo, Show, type Accessor, type JSX } from "solid-js";

import { GLYPHS, space, MARKERS } from "../../lib/design_system.ts";
import type { ThemeColors } from "../../lib/design_system.ts";
import { Fg, PrimaryAction } from "./emphasis.tsx";

/**
 * How a run card resolves against the ledger right now.
 */
export type RunCardState =
    /** No run row could be found for this card's id — the ledger was pruned, or the DB was replaced. */
    | { kind: "unavailable" }
    /** Live active run progress (compact count only, no embedded step list). */
    | { kind: "running"; done: number; total: number }
    /**
     * The run reached a terminal status, and this is the record of how it ended.
     */
    | { kind: "settled"; status: string; done?: number; total?: number; durationMs: number | null; error: string | null };

/** Props for {@link RunCardBlock}. */
export type RunCardBlockProps = {
    /** The launched run's id — the key its ledger state is resolved by. */
    runId: string;
    /** Run title; falls back to the id when the harness card carries none. */
    title: string;
    /** How many steps the launched plan holds, as recorded at launch. */
    stepCount: number;
    /**
     * The run's state as of now, resolved by `runId` against the live ledger.
     */
    state?: RunCardState;
    /** Open this run in the common detail pane. */
    onOpen?: (runId: string) => void;
    /** Insert a `@` reference to this run into the chat composer. */
    onReference?: () => void;
};

/** The glyph and tone for a settled run's terminal status. */
function settledMark(status: string): { glyph: string; role: keyof ThemeColors } {
    switch (status) {
        case "completed":
            return { glyph: GLYPHS.check, role: "success" };
        case "failed":
        case "canceled":
            return { glyph: GLYPHS.cross, role: "error" };
        default:
            return { glyph: GLYPHS.circle, role: "warning" };
    }
}

/** The step count of a settled run, or `undefined` when the run left no total. */
function stepCountText(state: Extract<RunCardState, { kind: "settled" }>): string | undefined {
    const { total } = state;
    return total === undefined ? undefined : `${state.done ?? 0}/${total} steps`;
}

/**
 * The run-card block: the launch record, compact live/settled outcome, and direct actions
 * (`Open run ↗` and `@`) into the common detail pane and composer.
 */
export function RunCardBlock(props: RunCardBlockProps): JSX.Element {
    const heading = (): string => props.title || props.runId;
    const total = createMemo((): number => {
        const s = props.state;
        const resolved = s?.kind === "settled" ? s.total : s?.kind === "running" ? s.total : undefined;
        return resolved !== undefined && resolved > 0 ? resolved : props.stepCount;
    });
    const steps = (): string => `${total()} step${total() === 1 ? "" : "s"}`;

    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text>
                <Fg role={MARKERS.run.role}>{`${MARKERS.run.glyph} `}</Fg>
                <Fg role="fg">{heading()}</Fg>
                <Fg role="fgMuted">{` ${GLYPHS.middot} ${steps()}`}</Fg>
            </text>
            <text paddingLeft={space.md}>
                <Fg role="fgMuted">{props.runId}</Fg>
            </text>

            <Show when={props.state?.kind === "running" ? props.state : undefined}>
                {(live: Accessor<Extract<RunCardState, { kind: "running" }>>) => (
                    <box paddingLeft={space.md}>
                        <text>
                            <Fg role="warning">{`${GLYPHS.circleHalf} running`}</Fg>
                            <Show when={live().total > 0}>
                                <Fg role="fgMuted">{` ${GLYPHS.middot} ${live().done}/${live().total} steps`}</Fg>
                            </Show>
                        </text>
                    </box>
                )}
            </Show>

            <Show when={props.state?.kind === "settled" ? props.state : undefined}>
                {(done: Accessor<Extract<RunCardState, { kind: "settled" }>>) => (
                    <box flexDirection="column" paddingLeft={space.md}>
                        <text>
                            <Fg role={settledMark(done().status).role}>{`${settledMark(done().status).glyph} `}</Fg>
                            <Fg role="fg">{done().status}</Fg>
                            <Show when={stepCountText(done())}>{(count) => <Fg role="fgMuted">{` ${GLYPHS.middot} ${count()}`}</Fg>}</Show>
                            <Show when={done().durationMs !== null}>
                                <Fg role="fgMuted">{` ${GLYPHS.middot} ${Date.formatDuration(done().durationMs ?? 0)}`}</Fg>
                            </Show>
                        </text>
                        <Show when={done().error}>
                            {(reason: Accessor<string>) => (
                                <text>
                                    <Fg role="error">{reason()}</Fg>
                                </text>
                            )}
                        </Show>
                    </box>
                )}
            </Show>

            <Show when={props.state?.kind === "unavailable"}>
                <text paddingLeft={space.md}>
                    <Fg role="fgMuted">{`${GLYPHS.emDash} run unavailable`}</Fg>
                </text>
            </Show>

            <Show when={props.onOpen !== undefined || props.onReference !== undefined}>
                <box flexDirection="row" gap={space.md} paddingLeft={space.md}>
                    <Show when={props.onOpen}>
                        {(onOpen: Accessor<(runId: string) => void>) => (
                            <PrimaryAction
                                role="accent"
                                label={`[Open run ${GLYPHS.arrowUpRight}]`}
                                focusable={true}
                                onActivate={() => onOpen()(props.runId)}
                            />
                        )}
                    </Show>
                    <Show when={props.onReference}>
                        {(onReference: Accessor<() => void>) => (
                            <PrimaryAction role="fgMuted" label="[@]" focusable={true} onActivate={() => onReference()()} />
                        )}
                    </Show>
                </box>
            </Show>
        </box>
    );
}
