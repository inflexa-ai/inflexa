import { createMemo, createSignal, For, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";

import { GLYPHS, space } from "../../lib/design_system.ts";
import { Fg } from "./emphasis.tsx";
import { ToolBlock, type BackgroundCallState, type NestedCallView, type ToolBlockProps } from "./tool_block.tsx";

/** One non-agent tool call rendered inside {@link ToolStatusBlock}. */
export type ToolCallSummary = {
    readonly toolCallId: string;
    readonly name: string;
    readonly detail?: string;
    readonly status: ToolBlockProps["status"];
    readonly background?: { readonly state: BackgroundCallState; readonly endedTurn?: number };
    readonly durationMs?: number;
    readonly activity?: string;
    readonly nested?: readonly NestedCallView[];
    readonly nestedDropped?: number;
};

/** Partitioned summary of a turn's consecutive non-agent tool calls. */
export type ToolGroupSummary = {
    /** Calls currently in flight (`status === "running"`). */
    readonly running: readonly ToolCallSummary[];
    /** Calls that must stay visible even while completed calls are collapsed (error, denied, background). */
    readonly visible: readonly ToolCallSummary[];
    /** Completed successful calls folded into the disclosure when idle. */
    readonly completed: readonly ToolCallSummary[];
    /** Sum of reported durations across `completed`, or `undefined` when no completed call reported a duration. */
    readonly totalDurationMs: number | undefined;
};

/** Partition consecutive non-agent tool calls into running, always-visible, and foldable completed calls. */
export function summarizeToolGroup(calls: readonly ToolCallSummary[]): ToolGroupSummary {
    const running: ToolCallSummary[] = [];
    const visible: ToolCallSummary[] = [];
    const completed: ToolCallSummary[] = [];
    let durationSum = 0;
    let hasDuration = false;
    for (const call of calls) {
        if (call.status === "running") {
            running.push(call);
        } else if (call.status === "error" || call.status === "denied" || call.status === "interrupted" || call.status === "background") {
            visible.push(call);
        } else {
            completed.push(call);
            if (call.durationMs !== undefined) {
                durationSum += call.durationMs;
                hasDuration = true;
            }
        }
    }
    return {
        running,
        visible,
        completed,
        totalDurationMs: hasDuration ? durationSum : undefined,
    };
}

/** Props for {@link ToolStatusBlock}. */
export type ToolStatusBlockProps = {
    /** Consecutive non-agent tool calls in one turn. */
    readonly calls: readonly ToolCallSummary[];
    /** Initial disclosure state for completed calls; defaults to collapsed (`false`). */
    readonly defaultExpanded?: boolean;
};

function renderTool(call: ToolCallSummary): JSX.Element {
    return (
        <ToolBlock
            name={call.name}
            detail={call.detail}
            status={call.status}
            background={call.background}
            durationMs={call.durationMs}
            activity={call.activity}
            nested={call.nested}
            nestedDropped={call.nestedDropped}
        />
    );
}

/**
 * Compact tool-call status for a turn:
 * - While any call is running, renders ONE live status line for the active call (plus its sub-agent
 *   activity when present) rather than a full stack of completed rows.
 * - Once calls finish, renders ONE collapsed disclosure (`▸ Ran N tool(s) · duration`) that expands
 *   into individual {@link ToolBlock} rows on click.
 * - Error, denied, and background calls always stay visibly rendered even when collapsed.
 */
export function ToolStatusBlock(props: ToolStatusBlockProps): JSX.Element {
    const [expanded, setExpanded] = createSignal(props.defaultExpanded ?? false);
    const summary = createMemo(() => summarizeToolGroup(props.calls));
    const activeCall = (): ToolCallSummary | undefined => summary().running.at(-1);
    const completedLabel = (): string => {
        const count = summary().completed.length;
        const dur = summary().totalDurationMs;
        const durText = dur === undefined ? "" : ` ${GLYPHS.middot} ${Date.formatDuration(dur)}`;
        return `Ran ${count} ${count === 1 ? "tool" : "tools"}${durText}`;
    };

    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <Show when={activeCall()}>
                {(active: Accessor<ToolCallSummary>) => (
                    <box flexDirection="column">
                        <text>
                            <Fg role="warning">{`${GLYPHS.circleHalf} `}</Fg>
                            <Fg role="fgMuted">Running: </Fg>
                            <Fg role="tool">{active().name}</Fg>
                            <Show when={active().detail}>{(detail: Accessor<string>) => <Fg role="fgMuted">{` ${detail()}`}</Fg>}</Show>
                            <Show when={props.calls.length > 1}>
                                <Fg role="fgMuted">{` ${GLYPHS.middot} ${props.calls.length} tools`}</Fg>
                            </Show>
                        </text>
                        <Show when={active().activity}>
                            {(activity: Accessor<string>) => (
                                <box paddingLeft={space.md}>
                                    <text>
                                        <Fg role="fgMuted">{`${GLYPHS.arrowRight} ${activity()}`}</Fg>
                                    </text>
                                </box>
                            )}
                        </Show>
                    </box>
                )}
            </Show>

            <Show when={activeCall() === undefined && summary().completed.length > 0}>
                <box flexDirection="column">
                    <text onMouseDown={() => setExpanded((open) => !open)}>
                        <Fg role="fgMuted">{`${expanded() ? GLYPHS.triangleDown : GLYPHS.triangleRight} `}</Fg>
                        <Fg role="fgMuted">{completedLabel()}</Fg>
                    </text>
                    <Show when={expanded()}>
                        <box flexDirection="column" paddingLeft={space.md}>
                            <For each={summary().completed}>{(call) => renderTool(call)}</For>
                        </box>
                    </Show>
                </box>
            </Show>

            <Show when={summary().visible.length > 0}>
                <box flexDirection="column">
                    <For each={summary().visible}>{(call) => renderTool(call)}</For>
                </box>
            </Show>
        </box>
    );
}
