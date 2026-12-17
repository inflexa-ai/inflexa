import { For, Show } from "solid-js";
import type { Accessor, JSX } from "solid-js";

import { syntaxStyle, theme } from "../theme.ts";
import { GLYPHS, size, space, stroke, MARKERS } from "../../lib/design_system.ts";
import { Fg } from "./emphasis.tsx";
import { useTerminalSize } from "../contexts/terminal_size.ts";

/**
 * Floor for the measured content width, so a very narrow terminal still yields a usable
 * number rather than zero or a negative one. At the floor every detail simply splits.
 */
const MIN_CONTENT_WIDTH = 24;

/**
 * Terminal columns `text` occupies, which is what a fit test needs — `.length` counts UTF-16 units
 * and is wrong in both directions: an East Asian glyph draws two cells and counts one, a combining
 * mark draws none and counts one. A detail is an opaque harness string that can carry either (a
 * search query is model-authored prose), so a mismeasured line overflows into the gutter it was
 * measured to avoid. `Bun.stringWidth` reports drawn columns — the same reason `refs`' listing
 * pads with it rather than with `.length`.
 */
function cells(text: string): number {
    return Bun.stringWidth(text);
}

/** The most nested calls that a block lists. The earlier calls collapse into one count row. */
export const MAX_NESTED_ROWS = 5;

/** One call that a script or a sub-agent made inside a tool call. */
export type NestedCallView = {
    /** Tool name, e.g. `get_pubmed_articles`. */
    tool: string;
    /** The opaque one-line detail of the call. */
    label?: string;
    status: ToolBlockProps["status"];
    durationMs?: number;
};

/** Props for {@link ToolBlock}. */
export type ToolBlockProps = {
    /** Tool/verb name, e.g. `read_file`. */
    name: string;
    /**
     * One line naming what this call is doing, e.g. `hypothesis retire h3`.
     *
     * OPAQUE display text owned by the harness — rendered, never parsed. It sits on the name line
     * when it fits and drops to its own row when it does not; it is never truncated, because the
     * end of a workspace path is the part that identifies the file.
     */
    detail?: string;
    /** The tool's textual result/output, rendered in a `<code>` panel. Absent for live harness tool events. */
    result?: string;
    /** Source filetype for syntax highlighting of `result` (e.g. `ts`). Absent for live harness tool events. */
    filetype?: string;
    /** Lifecycle of the call. `background`: a message moved the call out of its turn, and {@link ToolBlockProps.background} tells its state. */
    status: "running" | "ok" | "error" | "denied" | "interrupted" | "background";
    /**
     * The state of a call with the status `background`: `running` until the call ends, then its end state. Absent: the
     * call runs. `endedTurn` is the number of the turn that took the end of the call, when the transcript shows it.
     */
    background?: { readonly state: BackgroundCallState; readonly endedTurn?: number };
    /** Wall-clock duration in ms, shown beside a finished outcome; absent while running. */
    durationMs?: number;
    /**
     * What the innermost sub-agent working inside this call is doing right now.
     *
     * Rendered as ONE subordinate line, and only while the call is `running` — a finished call has an
     * outcome, which is a better answer to the same question. Without it a long tool call is
     * indistinguishable from a wedged one; with the sub-agent's own events as blocks instead, they
     * would bury the conversation.
     */
    activity?: string;
    /**
     * The calls made inside this call, in call order: the lookups of a script, or the tools of a sub-agent. Kept
     * after the call ends, because they are what the call did. Only the last {@link MAX_NESTED_ROWS} show.
     */
    nested?: readonly NestedCallView[];
    /** Nested calls that the harness counted but did not list, past its own cap. */
    nestedDropped?: number;
    /**
     * Whether the outcome is folded onto the name line (`▸ name target  ✓ ok · 14ms`) instead of a
     * standalone completion line below the result panel. Defaults to `props.result === undefined`: a
     * live event carries no output, so its status reads best inline, whereas a result-carrying block
     * keeps the outcome under its `<code>` panel — inlining it there would strand the status above the
     * output it summarizes. An explicit value overrides the derivation.
     */
    inlineStatus?: boolean;
};

/** The state of a background call, as the harness descriptor names it. */
export type BackgroundCallState = "running" | "done" | "failed" | "canceled" | "interrupted";

/** The glyph, color role, and label of a call in the background: the work goes on apart from the turn, then it ends. */
function backgroundView(background: ToolBlockProps["background"]): { glyph: string; role: "success" | "warning" | "error"; label: string } {
    const state = background?.state ?? "running";
    if (state === "running") return { glyph: GLYPHS.circleHalf, role: "warning", label: "runs in the background" };
    const see = background?.endedTurn === undefined ? "" : `, see turn ${background.endedTurn}`;
    if (state === "done") return { glyph: GLYPHS.check, role: "success", label: `ended${see}` };
    if (state === "failed") return { glyph: GLYPHS.cross, role: "error", label: `failed${see}` };
    return { glyph: GLYPHS.warning, role: "warning", label: `${state}${see}` };
}

/** The glyph, color role, and label for a tool call's lifecycle state. */
function statusView(
    status: ToolBlockProps["status"],
    background?: ToolBlockProps["background"],
): { glyph: string; role: "success" | "warning" | "error"; label: string } {
    if (status === "background") return backgroundView(background);
    if (status === "error") return { glyph: GLYPHS.cross, role: "error", label: "error" };
    // A refused approval takes the soft glyph, not the cross: nothing failed, the user declined.
    // Painting a decision as a fault tells them their own choice went wrong.
    if (status === "denied") return { glyph: GLYPHS.warning, role: "warning", label: "denied" };
    if (status === "interrupted") return { glyph: GLYPHS.warning, role: "warning", label: "interrupted" };
    if (status === "running") return { glyph: GLYPHS.triangleRight, role: "warning", label: "running" };
    return { glyph: GLYPHS.check, role: "success", label: "ok" };
}

/** The status suffix of a row, `✓ ok · 14ms`: the glyph, the label, and the duration when there is one. */
function statusText(status: ToolBlockProps["status"], durationMs: number | undefined): { glyph: string; rest: string } {
    const view = statusView(status);
    const duration = durationMs === undefined ? "" : ` ${GLYPHS.middot} ${Date.formatDuration(durationMs)}`;
    return { glyph: `${view.glyph} ${view.label}`, rest: duration };
}

/**
 * The tool-call block: the `▸` marker with the tool/verb name (in the `tool`
 * role) and its optional call detail, the optional result in a bordered `<code>`
 * panel with syntax highlighting, and a status carrying the outcome and its
 * duration. Live harness tool events carry no result payload, so the result panel
 * appears only for the fixture-rich mock. The verb name is the
 * only thing painted in the `tool` role — everything else stays in text/meta roles.
 * The status folds onto the name line for a result-less live event and drops to its
 * own completion line below the result panel otherwise (see {@link ToolBlockProps.inlineStatus}).
 *
 * A detail that does not fit the name line reflows to its own indented row rather than
 * being cut. Truncation would eat the tail of a workspace path, which is the segment that
 * names the file — and the detail is one opaque harness string, so the block cannot elide
 * its middle intelligently.
 */
export function ToolBlock(props: ToolBlockProps): JSX.Element {
    const dims = useTerminalSize();
    const inline = (): boolean => props.inlineStatus ?? props.result === undefined;
    // The leading ` · ` glues the duration onto the outcome label; the value is delegated to
    // Date.formatDuration so this line shares one ms/s/m vocabulary with every other readout.
    const duration = (): string => {
        const ms = props.durationMs;
        if (ms === undefined) return "";
        return ` ${GLYPHS.middot} ${Date.formatDuration(ms)}`;
    };
    // Subtract the sidebar rail unconditionally, as plan_card_block does, even though the rail is
    // toggleable. The two failure directions are not symmetric: over-subtracting costs one extra
    // row, while under-subtracting lets the line soft-wrap to column 0 and collide with the marker
    // gutter. Bias toward the harmless one.
    // Already NET of the marker gutter — the same arithmetic plan_card_block uses, where the trailing
    // `size.gutter` is that gutter. So the fit test below measures only what is painted after it.
    const contentWidth = (): number => Math.max(MIN_CONTENT_WIDTH, dims().width - size.railWidth - space.md - size.gutter);
    const statusWidth = (): number => {
        if (!inline()) return 0;
        const view = statusView(props.status, props.background);
        // space.md lead + single-cell glyph + separating space + label + duration. The glyph counts 1
        // because GLYPHS is curated to single-cell shapes — that is what keeps the gutter aligned.
        return space.md + 1 + 1 + cells(view.label) + cells(duration());
    };
    // The name line's cost with the detail on it — the name, the space before the detail, the detail,
    // and the status that follows. The marker gutter is NOT charged here: `contentWidth` already
    // removed it, and charging it twice would split two cells earlier than the measurement claims.
    const detailFitsNameLine = (): boolean => {
        const detail = props.detail;
        if (detail === undefined) return true;
        return cells(props.name) + 1 + cells(detail) + statusWidth() <= contentWidth();
    };
    const inlineDetail = (): string | undefined => (detailFitsNameLine() ? props.detail : undefined);
    const reflowedDetail = (): string | undefined => (detailFitsNameLine() ? undefined : props.detail);
    const shownNested = (): readonly NestedCallView[] => (props.nested ?? []).slice(-MAX_NESTED_ROWS);
    const hiddenNested = (): number => (props.nested?.length ?? 0) - shownNested().length + (props.nestedDropped ?? 0);
    return (
        <box flexDirection="column" paddingBottom={space.sm}>
            <text>
                <Fg role="fgMuted">{`${MARKERS.tool.glyph} `}</Fg>
                <Fg role="tool">{props.name}</Fg>
                <Show when={inlineDetail()}>{(detail) => <Fg role="fgMuted">{` ${detail()}`}</Fg>}</Show>
                <Show when={inline()}>
                    {/* Flow the status AFTER the name/detail rather than right-aligning it. A right-aligned
                        segment (a row with a flexGrow spacer) that soft-wraps lands its glyphs at column 0,
                        colliding with the 2-cell marker gutter; flowing it inline lets a narrow terminal wrap
                        the whole line while the gutter stays intact. This holds on the reflowed form too —
                        moving the detail off the line shortens it but does not make right-alignment safe.
                        The two-space (space.md) lead sets it off from the preceding detail (or the name). */}
                    <Fg role={statusView(props.status, props.background).role}>
                        {`${" ".repeat(space.md)}${statusView(props.status, props.background).glyph} ${statusView(props.status, props.background).label}`}
                    </Fg>
                    <Fg role="fgMuted">{duration()}</Fg>
                </Show>
            </text>
            {/* The reflowed detail. It precedes the activity row because it describes the call, which is
                fixed for the call's whole life, whereas the activity describes the moment and changes. */}
            <Show when={reflowedDetail()}>
                {(detail: Accessor<string>) => (
                    // The indent lives on a wrapping <box>, not as paddingLeft on the <text>: opentui
                    // ignores padding on a text renderable, so the prop form renders flush against the
                    // gutter and the row stops reading as subordinate to the call above it.
                    <box paddingLeft={space.md}>
                        <text>
                            <Fg role="fgMuted">{detail()}</Fg>
                        </text>
                    </box>
                )}
            </Show>
            {/* The sub-agent activity line: one line, indented under the call it belongs to, and gone
                the moment the call finishes. Gated on `running` here rather than only at the source,
                so a block handed a stale activity with a terminal status still renders honestly. */}
            <Show
                when={(props.status === "running" || (props.status === "background" && (props.background?.state ?? "running") === "running")) && props.activity}
            >
                {(activity: Accessor<string>) => (
                    // Same wrapping <box> as the detail row above, and for the same reason: opentui
                    // ignores padding on a text renderable, so both subordinate rows would otherwise
                    // sit flush against the gutter instead of under the call they belong to.
                    <box paddingLeft={space.md}>
                        <text>
                            <Fg role="fgMuted">{`${GLYPHS.arrowRight} ${activity()}`}</Fg>
                        </text>
                    </box>
                )}
            </Show>
            {/* The nested calls: one muted row each, under the call. A long script would bury the conversation, thus
                only the newest rows show, and one row counts the rest. */}
            <Show when={(props.nested?.length ?? 0) > 0}>
                <box flexDirection="column" paddingLeft={space.md}>
                    <Show when={hiddenNested() > 0}>
                        <text>
                            <Fg role="fgMuted">{`${GLYPHS.ellipsis} ${hiddenNested()} earlier ${hiddenNested() === 1 ? "call" : "calls"}`}</Fg>
                        </text>
                    </Show>
                    <For each={shownNested()}>
                        {(call) => (
                            <text>
                                <Fg role="fgMuted">{`${MARKERS.tool.glyph} ${call.tool}${call.label === undefined ? "" : ` ${call.label}`}  `}</Fg>
                                <Fg role={statusView(call.status).role}>{statusText(call.status, call.durationMs).glyph}</Fg>
                                <Fg role="fgMuted">{statusText(call.status, call.durationMs).rest}</Fg>
                            </text>
                        )}
                    </For>
                </box>
            </Show>
            <Show when={props.result}>
                <box
                    marginTop={space.sm}
                    paddingLeft={space.sm}
                    paddingRight={space.sm}
                    borderStyle={stroke.panel}
                    borderColor={theme().border}
                    backgroundColor={theme().bgRaised}
                >
                    {/* `fg` is NOT redundant with the syntaxStyle "default" scope: when tree-sitter yields
                        zero highlights (filetype "text"), CodeRenderable paints the whole buffer via
                        setText() using the renderable's own default fg — bypassing chunk styling entirely.
                        Unset, that default is opentui's white; pin it to the theme fg so plain results read. */}
                    <code content={props.result ?? ""} filetype={props.filetype ?? "text"} fg={theme().fg} syntaxStyle={syntaxStyle()} />
                </box>
            </Show>
            <Show when={!inline()}>
                <text>
                    <Fg
                        role={statusView(props.status, props.background).role}
                    >{`${statusView(props.status, props.background).glyph} ${statusView(props.status, props.background).label}`}</Fg>
                    <Fg role="fgMuted">{duration()}</Fg>
                </text>
            </Show>
        </box>
    );
}
