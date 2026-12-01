import {
    createEffect,
    createMemo,
    createSignal,
    For,
    Match,
    onCleanup,
    Show,
    Switch,
} from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { useRenderer, useTerminalDimensions } from "@opentui/solid";

import { theme } from "../theme.ts";
import { GLYPHS, size, space } from "../../lib/design_system.ts";
import type { ThemeColors } from "../../lib/design_system.ts";
import { Bold, Fg } from "../components/emphasis.tsx";
import { RunBlock } from "../components/run_block.tsx";
import { ScrollPane } from "../components/scroll_pane.tsx";
import {
    activeRunProgress,
    profileSnapshot,
    runsSnapshot,
    absTime,
    absTimeShort,
    relAge,
    runMark,
    idTail,
    shortSessionId,
    pollTicks,
    RUN_STATUS_TERMINAL,
} from "../hooks/sidebar_live.ts";
import type { ActiveRunProgress } from "../hooks/sidebar_live.ts";
import { pausedProfileOf, pausedRunOf, pauseWordOf } from "../hooks/pauses.ts";
import type { PausedWork } from "../../api/paused_work.ts";
import { agentModels, bootState } from "../hooks/boot.ts";
import { chatStatus } from "../hooks/status.ts";
import type { ChatStatus } from "../hooks/status.ts";
import { notify } from "../hooks/notice.ts";
import {
    pendingAddLines,
    storeFlightLines,
    transferLabel,
    transferReports,
    type PendingAddLine,
    type StoreFlightLine,
} from "../hooks/sandbox_gate.tsx";
import type { TransferReportView as TransferReport } from "../../api/store.ts";
import { openThread } from "../hooks/thread.ts";
import { writeClipboard } from "../../lib/clipboard.ts";
import { isPrintableAscii } from "../../lib/text.ts";
import type { AgentEffort, AgentName, AgentSelection } from "../../api/machine.ts";
import type { ServerConnection } from "../../api/server.ts";
import type { UsageTotals } from "../../api/usage.ts";
import { fetchUsage } from "../../client/usage.ts";
import type { ClientOpts } from "../../client/api.ts";
import { formatTokenFigure, tokenFigureDetail } from "../../lib/usage_format.ts";
import type { TokenQuantities } from "../../lib/usage_format.ts";
import { TokenFigure } from "../components/token_figure.tsx";
import { Sep } from "../components/separator.tsx";
import { useWorkspace } from "../contexts/workspace.ts";
import type { AnchorView } from "../../api/analyses.ts";
import type { ThreadAttention, ThreadSummary } from "../../api/conversation.ts";
import { openThreadAttention } from "../hooks/conversation.ts";
import { AGENT_STATE_WORD, agentInstances, railAgents } from "../hooks/agents.ts";
import type { AgentInstance } from "../../api/conversation.ts";
import type { RunSummary, StagingProgress } from "../../api/runs.ts";
import { formatIecBytes } from "../../lib/bytes.ts";

/** Props for {@link Sidebar}. Only the live message count is passed; analysis/session/project come from the workspace store, which repaints the sidebar on an in-place swap. */
export type SidebarProps = {
    /** Live message count (the chat's message-store length). */
    messageCount: Accessor<number>;
    /** Open the data-profile details view (wired to the DATA PROFILE section's click + leader key). */
    onOpenProfile?: () => void;
    /** Open the runs details view (wired to the RUNS section's click + leader key). */
    onOpenRuns?: () => void;
    /**
     * Open the usage breakdown dialog (wired to the USAGE section's click).
     *
     * Click only, deliberately: the section click is the affordance DATA PROFILE and RUNS already
     * teach, so a user who has learned it reaches for it here without being told. No chord is
     * reserved for it — an unused keybinding is a claim on the keymap that has to be paid for
     * whether or not anyone presses it, and one can be added later against the live map.
     */
    onOpenUsage?: () => void;
    /** Open the read-only conversation of one agent instance (wired to the rows of AGENTS). */
    onOpenAgent?: (agent: AgentInstance) => void;
    /** Open the failed-flight detail dialog for one flight id (wired to the failed rows of PACKAGES). */
    onOpenFailedFlight?: (flightId: string) => void;
    /** How each read of the rail reaches the local server. The app passes none; a test points it at a fake server. */
    clientOpts?: ClientOpts;
};

/**
 * The DATA PROFILE / RUNS line descriptor: an optional status-colored glyph (`null` for the muted
 * placeholder states) beside muted meta text, mirroring the RUNS row + `RunBlock` step shape (colored
 * glyph, muted label). Keeping it a value the render maps over keeps the state ladder in one
 * exhaustive place rather than scattered across JSX branches.
 */
type LiveLine = {
    glyph: string | null;
    role: keyof ThemeColors;
    text: string;
    /** A muted sub-line under the row — the newest provisioner progress line of a running flight. */
    detail?: string;
    /** A per-row meter line: the filled and empty bar cells, and the byte figures behind them. */
    meter?: { filled: string; empty: string; tail: string };
    /** A row a click activates — the failed-flight rows open their detail dialog. */
    onActivate?: () => void;
};

/**
 * One rail row of the TRANSFERS or PACKAGES section: the glyph-and-text line,
 * then the meter line and the muted sub-line where the descriptor carries
 * them. A row with `onActivate` answers a click — the failed-flight rows
 * open their detail dialog through it.
 */
function RailLiveLine(props: { line: LiveLine }): JSX.Element {
    return (
        <>
            <text onMouseUp={() => props.line.onActivate?.()}>
                <Show when={props.line.glyph} keyed>
                    {(glyph) => <Fg role={props.line.role}>{`${glyph} `}</Fg>}
                </Show>
                <Fg role="fgMuted">{props.line.text}</Fg>
            </text>
            <Show when={props.line.meter} keyed>
                {(meter: { filled: string; empty: string; tail: string }) => (
                    <text fg={theme().fgMuted}>
                        <Fg role="success">{meter.filled}</Fg>
                        <Fg role="fgSubtle">{meter.empty}</Fg>
                        {meter.tail}
                    </text>
                )}
            </Show>
            <Show when={props.line.detail} keyed>
                {(detail: string) => (
                    <text>
                        <Fg role="fgSubtle">{`  ${detail}`}</Fg>
                    </text>
                )}
            </Show>
        </>
    );
}

/** First non-empty line of an error, clamped to the rail's one-line budget; a sane label when empty. */
function firstLine(error: string | null): string {
    const line = (error ?? "").split("\n", 1)[0]?.trim() ?? "";
    return line.length > 0 ? line : "failed";
}

/** How many meter cells the transfer bar carries, in the notation of the RUNS progress embed. */
const TRANSFER_BAR_CELLS = 16;

/**
 * One row per transfer the rail must show (the package-store-transfers spec):
 * a LIVE transfer renders its kind, its state, and a meter when the source
 * declares totals; a terminal FAILURE stays visible with a short hint; a
 * completed transfer renders NOTHING — a "ready" line that everyone has is
 * noise, and the row disappears. `declined` and `canceled` stay visible too,
 * because each names a retry the user still owes a decision on.
 */
function transferLinesOf(reports: readonly TransferReport[]): LiveLine[] {
    const lines: LiveLine[] = [];
    for (const report of reports) {
        const label = transferLabel(report.kind);
        switch (report.state) {
            case null:
            case "installed":
                break;
            case "pending":
                lines.push({
                    glyph: GLYPHS.warning,
                    role: "warning",
                    text: `${label} starting${GLYPHS.ellipsis}`,
                });
                break;
            case "running": {
                const row = report.row;
                // A row with an exact total meters against it. A row with no total
                // still shows motion: the moved bytes, and the age of the last
                // write — a live row must never read as stuck (the
                // package-store-transfers spec).
                if (row !== null && row.totalBytes !== null && row.totalBytes > 0) {
                    const proportional = Math.round(
                        (row.bytesTransferred / row.totalBytes) * TRANSFER_BAR_CELLS,
                    );
                    const partial =
                        row.bytesTransferred > 0 && row.bytesTransferred < row.totalBytes;
                    const filled = partial
                        ? Math.min(TRANSFER_BAR_CELLS - 1, Math.max(1, proportional))
                        : Math.min(TRANSFER_BAR_CELLS, Math.max(0, proportional));
                    // The catalog child unpacks the layers after the last byte, thus
                    // a full bar alone reads as stuck. The row word names the phase,
                    // and the age of the last write is the proof of motion — the
                    // heartbeat of the child moves it.
                    const unpacks = row.phase === "unpacking";
                    const phaseTail = unpacks
                        ? ` ${GLYPHS.middot} active ${Date.relativeAge(Date.parse(row.updatedAt))}`
                        : "";
                    lines.push({
                        glyph: GLYPHS.warning,
                        role: "warning",
                        text: `${label} ${unpacks ? "unpacking" : "downloading"}`,
                        meter: {
                            filled: GLYPHS.bar.repeat(filled),
                            empty: GLYPHS.bar.repeat(TRANSFER_BAR_CELLS - filled),
                            tail: ` ${formatIecBytes(row.bytesTransferred)}/${formatIecBytes(row.totalBytes)}${phaseTail}`,
                        },
                    });
                    break;
                }
                const moved =
                    row !== null && row.bytesTransferred > 0
                        ? `${formatIecBytes(row.bytesTransferred)} moved ${GLYPHS.middot} `
                        : "";
                const age =
                    row === null ? "" : `active ${Date.relativeAge(Date.parse(row.updatedAt))}`;
                const word = row?.phase === "unpacking" ? "unpacking" : "downloading";
                lines.push({
                    glyph: GLYPHS.warning,
                    role: "warning",
                    text: `${label} ${word} ${GLYPHS.middot} ${moved}${age}`,
                });
                break;
            }
            case "failed":
                lines.push({
                    glyph: GLYPHS.cross,
                    role: "error",
                    text: `${label} failed ${GLYPHS.middot} ${retryHint(report.kind)}`,
                });
                break;
            case "declined":
                lines.push({
                    glyph: GLYPHS.circleHollow,
                    role: "fgSubtle",
                    text: `${label} declined ${GLYPHS.middot} ${retryHint(report.kind)}`,
                });
                break;
            case "canceled":
                lines.push({
                    glyph: GLYPHS.circleHollow,
                    role: "fgSubtle",
                    text: `${label} canceled ${GLYPHS.middot} ${retryHint(report.kind)}`,
                });
                break;
            default: {
                const unreachable: never = report.state;
                throw new Error(`unhandled transfer state: ${JSON.stringify(unreachable)}`);
            }
        }
    }
    return lines;
}

/** The rail-budget retry hint of one transfer kind. The full command rides the gate refusal and `sandbox status`. */
function retryHint(kind: TransferReport["kind"]): string {
    return kind === "catalog" ? "store download" : "sandbox pull";
}

/** How much of a flight spec the rail carries. Past this the line wraps and it costs the rail a second row. */
const FLIGHT_SPEC_CHARS = 24;

/** How much of a provisioner progress line the rail carries under a running flight. */
const FLIGHT_PROGRESS_CHARS = 34;

/**
 * The PACKAGES pipeline: a summary of the live counts, the pending adds, the
 * queued and the running flights, and the failed rows (the
 * package-store-management spec). A running flight carries the newest
 * provisioner line as its muted sub-line. A `failed` flight keeps one
 * error-colored line until its row clears, and a click on it opens the detail
 * dialog. The rail is narrow, thus the spec clamps and `inflexa store ls`
 * carries the full record.
 */
function packageLinesOf(
    pending: readonly PendingAddLine[],
    flights: readonly StoreFlightLine[],
    onOpenFailed?: (id: string) => void,
): LiveLine[] {
    const clamp = (spec: string): string =>
        spec.length <= FLIGHT_SPEC_CHARS
            ? spec
            : `${spec.slice(0, FLIGHT_SPEC_CHARS)}${GLYPHS.ellipsis}`;
    const lines: LiveLine[] = [];
    const queued = pending.length + flights.filter((flight) => flight.state === "queued").length;
    const running = flights.filter((flight) => flight.state === "running").length;
    if (queued > 0 || running > 0) {
        lines.push({
            glyph: null,
            role: "fgMuted",
            text: `${queued} queued ${GLYPHS.middot} ${running} running`,
        });
    }
    for (const entry of pending) {
        lines.push({
            glyph: GLYPHS.circleHollow,
            role: "fgSubtle",
            text: `${clamp(entry.spec)} queued`,
        });
    }
    for (const flight of flights) {
        if (flight.state === "failed") {
            lines.push({
                glyph: GLYPHS.cross,
                role: "error",
                text: `${clamp(flight.spec)} failed`,
                onActivate: onOpenFailed === undefined ? undefined : () => onOpenFailed(flight.id),
            });
            continue;
        }
        const progress =
            flight.state === "running" && flight.progress !== null && flight.progress.trim() !== ""
                ? {
                      detail:
                          flight.progress.length <= FLIGHT_PROGRESS_CHARS
                              ? flight.progress
                              : `${flight.progress.slice(0, FLIGHT_PROGRESS_CHARS)}${GLYPHS.ellipsis}`,
                  }
                : {};
        lines.push({
            glyph: GLYPHS.warning,
            role: "warning",
            text: `${clamp(flight.spec)} ${flight.state}${flight.subscribers > 1 ? ` (${flight.subscribers})` : ""}`,
            ...progress,
        });
    }
    return lines;
}

/**
 * The DATA PROFILE line while a drive stages the inputs: a large input set stages for minutes before the profile
 * row moves, and without this line the rail reads "not profiled" or the previous profile for that whole time.
 */
function stagingLineOf(staging: StagingProgress): LiveLine {
    return {
        glyph: GLYPHS.warning,
        role: "warning",
        text: `staging ${staging.done}/${staging.total} files`,
    };
}

/**
 * Map a {@link ProfileSnapshot} to its display line: muted placeholders, warn "profiling…", success count+age, error
 * one-liner. A running profile that waits in a pause reads `paused` or `retrying…` instead, because its row still
 * reads `running` and "profiling…" would claim work that does not go on. The details view gives the cause.
 */
function profileLineOf(
    snap: ReturnType<typeof profileSnapshot>,
    paused: PausedWork | undefined,
): LiveLine {
    switch (snap.kind) {
        case "not_ready":
            return { glyph: null, role: "fgMuted", text: "runtime not ready" };
        case "unavailable":
            return { glyph: null, role: "fgMuted", text: "unavailable" };
        case "absent":
            if (snap.staging !== undefined) return stagingLineOf(snap.staging);
            return { glyph: null, role: "fgMuted", text: "not profiled" };
        case "loaded": {
            if (snap.staging !== undefined) return stagingLineOf(snap.staging);
            const p = snap.profile;
            switch (p.status) {
                case "pending":
                case "running":
                    if (paused !== undefined) {
                        const word = pauseWordOf(paused);
                        return {
                            glyph: GLYPHS.warning,
                            role: "warning",
                            text: word === "paused" ? "paused" : `retrying${GLYPHS.ellipsis}`,
                        };
                    }
                    return {
                        glyph: GLYPHS.warning,
                        role: "warning",
                        text: `profiling${GLYPHS.ellipsis}`,
                    };
                case "completed": {
                    const n = p.result?.partition?.keptFiles ?? p.result?.files?.length ?? 0;
                    // Absolute local completed time (not a compact relative age): a finished profile is a
                    // durable record read long after "8h ago" lost its anchor, so the rail matches the
                    // details dialog. It may soft-wrap on long locales — acceptable in the fixed-width rail.
                    return {
                        glyph: GLYPHS.check,
                        role: "success",
                        text: `${n} file${n === 1 ? "" : "s"} ${GLYPHS.middot} ${absTime(p.completedAt)}`,
                    };
                }
                case "failed":
                    return { glyph: GLYPHS.cross, role: "error", text: firstLine(p.error) };
                default: {
                    const _exhaustive: never = p.status;
                    return { glyph: null, role: "fgMuted", text: String(_exhaustive) };
                }
            }
        }
        default: {
            const _exhaustive: never = snap;
            return { glyph: null, role: "fgMuted", text: String(_exhaustive) };
        }
    }
}

/**
 * One MODELS-section row: an agent's currently-running model and effort (an em dash until the runtime
 * installs the switch), and — when a switch is scheduled behind in-flight agent work — a warn-colored
 * pending line naming the model and effort that will take effect once the work settles. Reads the live
 * `agentModels` store reactively, so a swap or a scheduled selection repaints without any wiring here.
 */
function AgentModelLine(props: { label: string; agent: AgentName }): JSX.Element {
    const current = (): string => agentModels().current[props.agent];
    const effort = (): AgentEffort | undefined => agentModels().efforts?.[props.agent];
    const pending = (): AgentSelection | undefined => agentModels().pending.get(props.agent);
    return (
        <>
            <text>
                <Fg role="fgMuted">{`${props.label} `}</Fg>
                <Fg role="fg">{current() || GLYPHS.emDash}</Fg>
                <Show when={effort()}>
                    {(level) => <Fg role="fgMuted">{` ${GLYPHS.middot} ${level()}`}</Fg>}
                </Show>
            </text>
            <Show when={pending()} keyed>
                {(next: AgentSelection) => (
                    <text>
                        <Fg role="warning">{`  ${GLYPHS.warning} ${GLYPHS.arrowRight} `}</Fg>
                        <Fg role="fgMuted">{`${next.model} ${GLYPHS.middot} ${next.effort} (pending)`}</Fg>
                    </text>
                )}
            </Show>
        </>
    );
}

/**
 * The MODELS-section connection line: the configured provider slug, rendered above the per-agent rows
 * so the user sees which vendor all model roles run on. The connection MODE (`cliproxy`/`direct`) is
 * deliberately NOT here — it is transport plumbing, not a fact the user acts on from the rail, and the
 * fixed-width rail keeps the identity to one word; the full connection detail (mode included) lives in
 * the Status dialog. Reads the immutable boot-ready state, NOT the swap-tracking `agentModels` store,
 * because a live agent-model swap never changes the connection — the connection is shared by both
 * agents, so a swap changes only a model; it is seeded once at the ready edge. Renders nothing before
 * ready, when no identity exists yet.
 */
function ConnectionLine(): JSX.Element {
    const identity = (): Pick<ServerConnection, "provider" | "mode"> | null => {
        const boot = bootState();
        return boot.phase === "ready" ? boot.connection : null;
    };
    return (
        <Show when={identity()} keyed>
            {(c: Pick<ServerConnection, "provider" | "mode">) => (
                <text>
                    <Fg role="fgMuted">{"conn "}</Fg>
                    <Fg role="accent">{c.provider}</Fg>
                </text>
            )}
        </Show>
    );
}

// A single-line left border occupies exactly one terminal column; the rail draws one on its left edge.
/**
 * How many FINISHED runs the rail lists beneath the active ones. Active runs are never capped —
 * they are bounded by real concurrency and each is live work the reader needs to see — so this
 * bounds only the historical tail, which otherwise grows without limit. Three keeps the section
 * scannable; the runs picker carries the full history.
 */
const TERMINAL_RUN_ROWS = 3;

const RAIL_BORDER_COLS = 1;

/**
 * A rail content row's usable width in terminal cells: the rail's fixed width less its left border
 * and its symmetric horizontal padding. opentui lays out on a character grid (one character = one
 * cell), so a header can merge its value onto the label row only when the label, a gap, and the
 * value together measure within this budget. Derived from the same tokens the rail box applies, so
 * the check can never drift from the real geometry.
 */
const RAIL_CONTENT_WIDTH = size.railWidth - RAIL_BORDER_COLS - space.sm * 2;

/**
 * Every character the {@link GLYPHS} registry can print, as single characters. The design system's
 * own contract is that each registry value occupies exactly ONE terminal cell — it bans emoji and
 * Nerd-Font glyphs precisely because the fixed-width TUI layout assumes one cell per glyph — so any
 * character in this set can be trusted as width 1, which a bare `.length` UTF-16 count cannot prove.
 * Built once here (flattening the multi-frame spinner value to its characters) so the fit check can
 * measure a value built from ASCII + registry glyphs (e.g. the SESSION handle `S·2f9a`) exactly.
 */
const SINGLE_CELL_GLYPHS: ReadonlySet<string> = new Set(
    Object.values(GLYPHS)
        .flat()
        .flatMap((s) => Array.from(s)),
);

/**
 * What the USAGE section renders: ONE muted message (every absence and every degrade), or the figure.
 *
 * A union rather than a widened row, because the cases carry genuinely different things and the tone
 * rule falls out of the tag: a message is always muted, so "nothing to report" can never read as a
 * measurement, while a figure is always data-toned. There is deliberately no case for "a figure plus a
 * note" — a section that could show both would let a caller pair a reported number with an absence
 * message and leave the reader to work out which one is the answer.
 *
 * ONE figure case: a figure renders on the same row whether or not anything nests under it, so the
 * row count never depends on the data and a second case would have nothing to select.
 */
export type UsageSection =
    | { kind: "message"; text: string }
    | { kind: "figure"; quantities: TokenQuantities };

/**
 * Map the open session's ledger totals to the USAGE section's render input.
 *
 * `calls` is what separates the two absences. No rows at all is a plain muted absence; rows whose
 * providers reported no figures say so instead, because "nothing was spent" is not a fact the ledger
 * holds and a zeroed figure would assert it.
 *
 * The LABELLED form throughout, per the section's own capability spec: consumption is what this
 * section is FOR — the only rail section whose entire subject is a number — so it is read
 * deliberately rather than scanned and can afford the words. The compact arrow form is reserved for
 * the figures DECORATING the DATA PROFILE and RUNS rows, where the subject is the entity and words
 * would crowd the name they annotate.
 *
 * Nothing here adds anything to anything. The cache counts are breakdowns OF input and the reasoning
 * count of output, so the figure NESTS them under the arm they are part of rather than listing them
 * beside it — levelling them is what would invite a reader to add a cached prefix to the total it is
 * already inside.
 *
 * Exported for its unit test: "this is the reported pair, never a sum" and "a call with no reported
 * quantities is not a zero" are claims about this mapping, and a character frame holding two numbers
 * cannot pin WHICH numbers they are.
 */
export function usageSectionOf(totals: UsageTotals): UsageSection {
    if (totals.calls === 0) return { kind: "message", text: "no usage recorded" };
    const detail = tokenFigureDetail(totals);
    if (detail.input === null && detail.output === null) {
        return {
            kind: "message",
            text: `${totals.calls} call${totals.calls === 1 ? "" : "s"} ${GLYPHS.middot} no figures reported`,
        };
    }
    return { kind: "figure", quantities: totals };
}

/**
 * The one-line figure a tracked entity — the data profile, a run row — carries beneath its own line,
 * or `null` when it carries none at all.
 *
 * Three states from two facts. A reported figure is data-toned. Calls recorded whose providers
 * reported no quantity is a muted em dash, the absence vocabulary the rail already uses for a time it
 * does not have — never a zero, which would claim the calls cost nothing. And an entity with no
 * ledger rows at all, or whose usage read failed, gets NOTHING: the RUNS section is not the place to
 * announce that a run predates the ledger, and a failed decoration must never remove the entity it
 * decorates.
 *
 * Exported for its unit test — the ladder is three tones and a character frame carries no color.
 */
export type EntityFigure = { role: keyof ThemeColors; text: string };

/** Map an entity's ledger totals (absent when the read failed) to its figure line — see {@link EntityFigure}. */
export function entityFigureOf(totals: UsageTotals | undefined): EntityFigure | null {
    if (totals === undefined || totals.calls === 0) return null;
    const figure = formatTokenFigure(totals);
    return figure === "" ? { role: "fgMuted", text: GLYPHS.emDash } : { role: "fg", text: figure };
}

/**
 * An entity's figure, joining the facts its own row already carries rather than taking a line of its
 * own. Renders nothing when there is no figure, which keeps an ordinary run row exactly what it was.
 *
 * It had its own line, justified by a measurement that appending ~13 cells to a run row soft-wraps the
 * rail. The row wraps anyway: a plan title is a sentence, so the name alone already spans two or three
 * rail rows and the separate line was adding a further one rather than preventing a wrap. Inline, the
 * spend reads as one of the run's facts beside its age — which is where a reader looks for it — and
 * the section gets a row back.
 *
 * Spans, not a joined string: the figure's tone is the fact (`fg` reported, muted for an em dash) and
 * the separator's own tier is neither, so a single-role line could not paint all three.
 */
function EntityFigureSpan(props: { figure: EntityFigure | null }): JSX.Element {
    return (
        <Show when={props.figure} keyed>
            {(f: EntityFigure) => (
                <>
                    <Sep />
                    <Fg role={f.role}>{f.text}</Fg>
                </>
            )}
        </Show>
    );
}

/**
 * A sidebar section: a bold muted LABEL over its content rows. When a `value` is supplied AND it
 * fits beside the label on one rail row — the label, a one-cell gap, and the value all within
 * {@link RAIL_CONTENT_WIDTH} — the header collapses to a single `LABEL … value` row (label keeps its
 * bold muted style; value right-aligned by a flexGrow spacer in the section's fg color). When it does
 * not fit, it renders exactly the stacked layout: the label row, then the value as its own full-width
 * line below — never truncated or squeezed into a right-hand cell. The remaining children follow in
 * either case, so a section only ever moves its value, never duplicates it.
 *
 * `onValueActivate` makes the VALUE its own click target, wired on both layouts so the affordance does
 * not depend on whether the value happened to fit its label row. It is separate from `onActivate`,
 * which the whole section carries: the two answer different questions ("open what this section is
 * about" against "act on this one value"), and a section can offer either alone.
 */
function Section(props: {
    label: string;
    value?: string;
    children: JSX.Element;
    onActivate?: () => void;
    onValueActivate?: () => void;
}): JSX.Element {
    // Read reactively so a later value change (session swap, analysis rename) re-decides the fit. The
    // one-cell gap is space.sm — the minimum separation so label and value never abut on a full row.
    const fitsOnLabelRow = (): boolean => {
        const value = props.value;
        if (value === undefined) return false;
        // `.length` counts UTF-16 units, which equal terminal cells only for characters we can vouch
        // are single-cell: printable ASCII, and the design-system GLYPHS (single-cell by the registry's
        // contract — see SINGLE_CELL_GLYPHS). So the SESSION handle `S·2f9a`, whose `·` is GLYPHS.middot,
        // measures reliably and may merge. Any OTHER non-ASCII character (a CJK glyph is one unit but two
        // cells, an emoji several units for one-or-two) has a cell width we cannot cheaply trust — rather
        // than embed a wcwidth table, take the safe path and stack the whole value on its own full line,
        // where the width is never guessed wrong. The label is always an ASCII section name.
        const chars = Array.from(value);
        for (const ch of chars) {
            if (!isPrintableAscii(ch) && !SINGLE_CELL_GLYPHS.has(ch)) return false;
        }
        return props.label.length + space.sm + chars.length <= RAIL_CONTENT_WIDTH;
    };
    // The arrow reads `props.onActivate` at click time (reactive-safe, and the section activation is
    // inert on the sections that pass none — only DATA PROFILE / RUNS / USAGE supply a callback).
    return (
        <box flexDirection="column" paddingTop={1} onMouseUp={() => props.onActivate?.()}>
            <Show
                when={fitsOnLabelRow()}
                fallback={
                    <>
                        <text fg={theme().fgMuted}>
                            <Bold>{props.label}</Bold>
                        </text>
                        <Show when={props.value} keyed>
                            {(value: string) => (
                                <text fg={theme().fg} onMouseUp={() => props.onValueActivate?.()}>
                                    {value}
                                </text>
                            )}
                        </Show>
                    </>
                }
            >
                <box flexDirection="row">
                    <text fg={theme().fgMuted}>
                        <Bold>{props.label}</Bold>
                    </text>
                    {/* Spacer pushes the value to the rail's right edge — the StatusBar/ChatBar idiom. */}
                    <box flexGrow={1} />
                    <text fg={theme().fg} onMouseUp={() => props.onValueActivate?.()}>
                        {props.value}
                    </text>
                </box>
            </Show>
            {props.children}
        </box>
    );
}

/** The glyph and the role of each state of an agent instance. */
const AGENT_STATE_VIEW: Readonly<
    Record<AgentInstance["state"], { glyph: string; role: keyof ThemeColors }>
> = {
    working: { glyph: GLYPHS.circleHalf, role: "warning" },
    asking: { glyph: GLYPHS.warning, role: "warning" },
    idle: { glyph: GLYPHS.circleHollow, role: "fgMuted" },
};

/**
 * One agent instance of the open thread: its state, its handle, and its generation, the count of its reports. A run
 * agent gives the ended steps of its run against the total instead.
 */
export function AgentRow(props: { agent: AgentInstance; onOpen?: (agent: AgentInstance) => void }): JSX.Element {
    const view = (): { glyph: string; role: keyof ThemeColors } => AGENT_STATE_VIEW[props.agent.state];
    return (
        <text onMouseUp={() => props.onOpen?.(props.agent)}>
            <Fg role={view().role}>{`${view().glyph} `}</Fg>
            <Fg role="fg">{props.agent.handle}</Fg>
            <Sep />
            <Fg role="fgMuted">{AGENT_STATE_WORD[props.agent.state]}</Fg>
            <Sep />
            <Show when={props.agent.steps} fallback={<Fg role="fgMuted">{`gen ${props.agent.generation}`}</Fg>}>
                {(steps: Accessor<{ readonly ended: number; readonly total: number }>) => <Fg role="fgMuted">{`${steps().ended}/${steps().total} steps`}</Fg>}
            </Show>
        </text>
    );
}

/**
 * The toggleable sidebar (full-height; spans the main row beside both the stream and the input).
 * Fixed width (`size.railWidth`), NOT mouse-resizable. Six sections in fixed order — SESSION,
 * ANALYSIS, DATA PROFILE, RUNS, USAGE, MODELS. The first four follow the pipeline (the analysis's
 * inputs feed the DATA PROFILE, and the profile feeds the RUNS); USAGE then reports what all of that
 * work consumed, and MODELS closes with the models it ran on — the accounting reads after the work it
 * accounts for, and the configuration footer stays last.
 *
 * ANALYSIS and USAGE render live SQLite-backed data; SESSION, DATA PROFILE and RUNS render live
 * Postgres data from the `thread` / `sidebar_live` stores, and MODELS the boot store (each snapshot
 * degrades gracefully before boot / on a read failure). Nothing here is mock.
 *
 * Every section reports the entity it names, scoped to what is open: USAGE is the open SESSION's
 * consumption INCLUDING the runs that session launched — a chat turn that starts a run may itself
 * spend a few thousand tokens while the run spends hundreds of thousands, so a headline reporting the
 * former alone understates by orders of magnitude. That is a different reading from the session grain
 * `inflexa usage sessions` reports, which excludes runs so the grains still partition the analysis
 * total; the containment is visible rather than concealed because each run's own figure sits directly
 * above. The data profile is in NEITHER: its calls carry no thread, so its figures have exactly one
 * home, which is the DATA PROFILE section.
 *
 * USAGE reads the usage ledger of the server (`GET {A}/usage`), which is SQLite and needs nothing
 * behind the booted runtime, so it neither gates on boot state nor arms a timer of its own: the figures
 * are readable while the engine is cold. It refreshes on the edges this component already observes —
 * the chat status leaving `busy` (a turn actually completing), and each tick of `sidebar_live`'s bounded
 * poll ({@link pollTicks}), thus a run that progresses, or a turn of a different client, shows on the next
 * tick. It deliberately does NOT depend on the conversation's message count: the assistant
 * message is pushed when a turn STARTS, so a memo keyed on it reads the ledger before any of that
 * turn's calls were recorded, and past the store's message cap the push-and-shift leaves the length
 * unchanged and the memo never fires again.
 *
 * The anchor and the input count come from the workspace store, which reads `GET {A}` at each swap, after
 * an input change of this client, and at the end of each turn (the agent can change the inputs).
 */
export function Sidebar(props: SidebarProps): JSX.Element {
    const ws = useWorkspace();
    const renderer = useRenderer();
    // The wide-layout flip: at/above the breakpoint the ANALYSIS path line yields to the badge moving
    // onto the meta line. Reads the SAME `size.breakpointWide` token the status bar gates its path on,
    // so both surfaces flip together and the working-directory path shows on exactly one of them.
    const dims = useTerminalDimensions();
    const isWide = (): boolean => dims().width >= size.breakpointWide;
    // The SESSION chip, or undefined while no thread is bound — the Section then renders its label
    // alone rather than a handle over an id that does not exist yet.
    const sessionHandle = (): string | undefined => {
        const id = ws.sessionId;
        return id === null ? undefined : shortSessionId(id);
    };
    // The chip is a handle, not the id: 36 characters do not fit the rail, and the id is what a user
    // pastes into a command or a report. So the chip copies the WHOLE id, and the palette command
    // covers the same act from the keyboard with the same words.
    //
    // A release that ends a text-selection drag belongs to that drag: the root's copy-on-select
    // handler writes the selected text on the same release, and two writers on one gesture leave the
    // clipboard holding whichever landed last. Standing down here is the guard the section
    // activations already apply on this gesture — and it is why no containment is needed: the two
    // handlers act on disjoint states.
    function copySessionId(): void {
        const id = ws.sessionId;
        if (id === null || renderer.getSelection()?.getSelectedText()) return;
        void writeClipboard(id).then((copied) => {
            if (copied.isOk()) notify({ kind: "info", text: "Copied to clipboard" });
        });
    }
    // The conversation a report child was spawned from, once its row lands on the snapshot. Read off
    // the snapshot rather than the keyed row below, so the title appearing on the refresh's second
    // write repaints this line without remounting the section.
    const reportParentTitle = (): string | null => {
        const snap = openThread();
        if (snap.kind !== "loaded" || snap.thread.threadType !== "report") return null;
        return snap.parent?.title ?? null;
    };
    // The bound thread's row, or null in every degraded kind — the SESSION section renders those as
    // muted placeholders rather than a title it does not have. The store (`hooks/thread.ts`) owns the
    // read; the rail only reads its snapshot, the same split as DATA PROFILE / RUNS.
    const thread = createMemo((): ThreadSummary | null => {
        const snap = openThread();
        return snap.kind === "loaded" ? snap.thread : null;
    });
    // The anchor, the input count, and the linked project live in the workspace store (read from the
    // server per openSession swap and per refresh edge), so the sidebar no longer derives them here.
    const anchor = (): AnchorView | null => ws.anchor;
    // The anchor-marker health badge (marker written vs missing), or "" when no anchor exists. Muted
    // to match the surrounding meta text — it flags marker health quietly, without a status color.
    // Below the breakpoint it prefixes the path line; at/above it, the path line is dropped and this
    // prefixes the meta line instead, so the signal stays visible in exactly one spot at any width.
    const markerBadge = (): string => {
        const a = anchor();
        return a ? (a.markerWritten ? GLYPHS.check : GLYPHS.warning) : "";
    };
    // The usage total is a server read with no reactive dependency of its own, so the turn edge below
    // ticks a version signal the read effect reads. A run that moves, or a turn of a different client,
    // shows through the tick count of the poll, which the read effect also reads.
    const [usageVersion, setUsageVersion] = createSignal(0);

    // Turn completion, stated directly rather than inferred from a store's length: a turn's calls are
    // recorded inside the loop, so the moment the chat stops being busy the ledger already holds them.
    // The edge is "out of busy", not "busy → idle" — a turn that ends in `error` spent whatever it
    // spent before failing, and a figure that skipped those tokens would be wrong in exactly the
    // situation a user is most likely to go looking at it.
    //
    // `prev` is closure-local to this mount and seeded from the current status, so the effect's
    // initial synchronous run never fires a false edge. Mirrors `watchSidebarData`'s own trigger 2.
    let prevStatus: ChatStatus = chatStatus();
    createEffect(() => {
        const status = chatStatus();
        if (prevStatus === "busy" && status !== "busy") {
            setUsageVersion((v) => v + 1);
            // The agent of the turn can change the inputs (`manage_inputs`), and the server pushes nothing.
            void ws.refreshScope();
        }
        prevStatus = status;
    });

    const inputCount = (): number => ws.inputCount ?? 0;

    // The open session's cumulative spend — the conversation's own calls AND every run it launched —
    // read from the usage ledger of the server (`GET {A}/usage?threadId=`), which needs no poll of its own.
    //
    // Three triggers, none of them a clock this section owns: the version signal above, the open
    // session, and the tick count of the poll read below. A failed read is a degraded row, never
    // a thrown render: the rail keeps every other section. The section keeps its last answer while a new
    // read is in flight, thus a refresh does not blink; before the first answer it reads "unavailable".
    const [usageSection, setUsageSection] = createSignal<UsageSection>({
        kind: "message",
        text: "unavailable",
    });
    createEffect(() => {
        usageVersion();
        // Read for the SUBSCRIPTION, not the value: one read for each tick of the poll. The snapshots of
        // the ledger are not the edge, because a tick writes them two times, and a tick whose ledger read
        // a newer refresh superseded writes them zero times. A second interval would be a second thing to
        // keep armed and disarmed in step with the first.
        pollTicks();
        const a = ws.analysis;
        if (!a) return setUsageSection({ kind: "message", text: "no analysis" });
        // A session identity cannot be resolved before boot, and the figure is a session's — so say
        // there is no session rather than silently widening to the analysis, which would report a
        // different question's answer under this section's label.
        const threadId = ws.sessionId;
        if (threadId === null) return setUsageSection({ kind: "message", text: "no open session" });
        // Only the newest read may paint: an answer that a later trigger outran describes an older
        // session or an older ledger.
        let current = true;
        onCleanup(() => {
            current = false;
        });
        void fetchUsage(a.id, { threadId }, props.clientOpts).match(
            (view) => {
                if (current) setUsageSection(usageSectionOf(view.totals));
            },
            () => {
                if (current) setUsageSection({ kind: "message", text: "unavailable" });
            },
        );
    });
    const usageQuantities = createMemo((): TokenQuantities | null => {
        const section = usageSection();
        return section.kind === "figure" ? section.quantities : null;
    });
    const usageMessage = createMemo((): string | null => {
        const section = usageSection();
        return section.kind === "message" ? section.text : null;
    });

    // The data profile's own figures, taken from the snapshot the live store already publishes rather
    // than read again here: the same totals feed the details dialog, whose composer is a pure
    // snapshot→lines function, so one read behind one generation guard serves both.
    const profileFigure = createMemo((): EntityFigure | null => {
        const snap = profileSnapshot();
        return entityFigureOf(snap.kind === "loaded" ? snap.usage : undefined);
    });

    // The transfer rows and the package rows ride the gate store's poll: memos,
    // not bare accessors, because a row and its meter must describe the SAME
    // read — two independent calls could straddle a poll tick and disagree.
    const transferLines = createMemo(() => transferLinesOf(transferReports()));
    const packageRows = createMemo(() =>
        packageLinesOf(pendingAddLines(), storeFlightLines(), props.onOpenFailedFlight),
    );

    // DATA PROFILE / RUNS live data comes from the module store (see `hooks/sidebar_live.ts`), which
    // `App` refreshes on lifecycle edges + a bounded poll. The sidebar only reads the snapshots.
    const profileLine = createMemo(() =>
        profileLineOf(profileSnapshot(), pausedProfileOf(ws.analysis?.id)),
    );
    const recentRuns = createMemo((): RunSummary[] => {
        const s = runsSnapshot();
        if (s.kind !== "loaded") return [];
        // EVERY active run renders (each carries its own progress block), plus the newest few
        // terminal ones as plain rows. The cap applies only to the terminal tail: active runs are
        // bounded by real concurrency — one to three in practice — while finished runs accumulate
        // without limit, and capping the whole list would let a burst of completions push a running
        // run off the rail entirely.
        //
        // Order is the snapshot's own, which groups active runs above terminal ones and is
        // newest-first only WITHIN each group — a run started an hour ago and still going sits above
        // one that finished a minute ago. That is the useful reading for a rail (live work first, and
        // it is the work that changes), not an accident to correct; the runs picker carries the full
        // history in true chronological order.
        const active = s.runs.filter((r) => !RUN_STATUS_TERMINAL[r.status]);
        const terminal = s.runs
            .filter((r) => RUN_STATUS_TERMINAL[r.status])
            .slice(0, TERMINAL_RUN_ROWS);
        const keep = new Set([...active, ...terminal]);
        return s.runs.filter((r) => keep.has(r));
    });

    // The role models are present exactly once the runtime installs the live switch at boot (all roles
    // seed together), so an empty pair reads as "not ready" — decoupled from the boot phase so the
    // section reflects the switch's own authority, not a second boot-phase read.
    const modelsReady = createMemo((): boolean => {
        const c = agentModels().current;
        return c.conversation !== "" || c.sandbox !== "" || c.utility !== "";
    });

    return (
        <box
            width={size.railWidth}
            flexShrink={0}
            flexDirection="column"
            paddingLeft={space.sm}
            paddingRight={space.sm}
            border={["left"]}
            borderColor={theme().border}
            backgroundColor={theme().bgRaised}
        >
            {/* The section stack scrolls when it outgrows the rail (the RUNS progress embed makes
                its height variable) instead of clipping or squeezing sections. Never focused, not
                even by a click — mouse-wheel only, so the pane's key layer stays disengaged and the
                rail steals no keys from the chat. Nothing sits below the pane, so the scrollbox 1-cell
                bleed (see cli/CLAUDE.md Layout) has no chrome row to bleed into. */}
            <ScrollPane
                focusOnMount={false}
                focusable={false}
                flexGrow={1}
                minHeight={0}
                width="100%"
            >
                <Section label="SESSION" value={sessionHandle()} onValueActivate={copySessionId}>
                    <Switch>
                        <Match when={openThread().kind === "unresolved"}>
                            <text fg={theme().fgMuted}>runtime not ready</text>
                        </Match>
                        <Match when={openThread().kind === "unavailable"}>
                            <text fg={theme().fgMuted}>unavailable</text>
                        </Match>
                        {/* A bound id with no row: the identity was minted at open and the first turn
                        creates the row, so there is no title or age to show yet. */}
                        <Match when={openThread().kind === "absent"}>
                            <text fg={theme().fgMuted}>new conversation</text>
                        </Match>
                        <Match when={thread()} keyed>
                            {(t: ThreadSummary) => (
                                <>
                                    {/* The title is pg-owned and seeded from the first user message, so a
                                    row can legitimately predate one; say so rather than render a blank line. */}
                                    <text fg={theme().fg}>{t.title ?? "untitled"}</text>
                                    {/* A report session renders exactly as the conversation that spawned it,
                                    so the rail names the kind — in the accent role the footer and the header
                                    mark the same scope with — and the conversation it reports on beside it.
                                    A parent the refresh could not read leaves the kind standing alone: which
                                    session this is stays true whether or not its parent resolved. */}
                                    <Show when={t.threadType === "report"}>
                                        <text>
                                            <Fg role="accent">report</Fg>
                                            <Show when={reportParentTitle() !== null}>
                                                <Sep />
                                                <Fg role="fgMuted">{reportParentTitle()}</Fg>
                                            </Show>
                                        </text>
                                    </Show>
                                    {/* The absolute created time, not a compact age: a session is a durable
                                    record the user comes back to, and the rail matches the vocabulary the
                                    completed-profile line already uses. It may soft-wrap on long locales —
                                    accepted in the fixed-width rail, as it is there. */}
                                    <text fg={theme().fgMuted}>
                                        {absTime(t.createdAt)} {GLYPHS.middot}{" "}
                                        {props.messageCount()} msgs
                                    </text>
                                </>
                            )}
                        </Match>
                    </Switch>
                    {/* Why the thread waits for the person, from the stream of the thread. New results ask for
                    nothing, thus they stay quiet. An approval and an ask wait for an answer, thus the glyph. */}
                    <Show when={openThreadAttention()} keyed>
                        {(attention: ThreadAttention) => (
                            <Show
                                when={attention.reason !== "results"}
                                fallback={
                                    <text fg={theme().fgMuted}>
                                        new results, continue the conversation
                                    </text>
                                }
                            >
                                <text>
                                    <Fg role="warning">{`${GLYPHS.warning} `}</Fg>
                                    <Fg role="fg">{attention.what}</Fg>
                                </text>
                            </Show>
                        )}
                    </Show>
                </Section>

                {/* AGENTS: the agent instances of the open thread, each a child thread of the conversation, and the
                    run agents of the runs that the thread follows. The section disappears while the thread has none. */}
                <Show when={agentInstances().length > 0}>
                    <Section label="AGENTS">
                        <For each={railAgents(agentInstances()).shown}>
                            {(agent) => <AgentRow agent={agent} onOpen={props.onOpenAgent} />}
                        </For>
                        <Show when={railAgents(agentInstances()).earlier > 0}>
                            <text>
                                <Fg role="fgMuted">{`+ ${railAgents(agentInstances()).earlier} earlier`}</Fg>
                            </text>
                        </Show>
                    </Section>
                </Show>

                <Section label="ANALYSIS" value={ws.analysis?.name}>
                    {/* The name rides the label row (or stacks under it, both via Section); only the
                    no-analysis fallback needs its own line here, since Section renders nothing when
                    the value is undefined. */}
                    <Show when={!ws.analysis}>
                        <text fg={theme().fgMuted}>no analysis</text>
                    </Show>
                    {/* Below the breakpoint the marker badge sits on its own line beside the resolved path. */}
                    <Show when={!isWide() && anchor()} keyed>
                        {(a: AnchorView) => (
                            <text fg={theme().fgMuted}>
                                {a.markerWritten ? GLYPHS.check : GLYPHS.warning} {a.cachedPath}
                            </text>
                        )}
                    </Show>
                    {/* At/above the breakpoint the path line is dropped and the badge joins this meta line
                    (badge first, then the inputs/project text). */}
                    <text fg={theme().fgMuted}>
                        {isWide() && markerBadge() ? `${markerBadge()} ` : ""}
                        {inputCount()} input{inputCount() === 1 ? "" : "s"}
                        {ws.project ? ` ${GLYPHS.middot} proj: ${ws.project.name}` : ""}
                    </text>
                </Section>

                {/* TRANSFERS: one row per live or terminal machine download, each
                    with its OWN meter or motion line. The whole section disappears
                    when nothing moves and nothing failed — a completed transfer
                    leaves no row behind (the package-store-transfers spec). The
                    retry rides `<leader>t` and the command palette, never the
                    gate. */}
                <Show when={transferLines().length > 0}>
                    <Section label="TRANSFERS">
                        <For each={transferLines()}>{(line) => <RailLiveLine line={line} />}</For>
                    </Section>
                </Show>

                {/* PACKAGES: the per-analysis pipeline — the pending adds, the
                    queued and running flights with their progress, and the failed
                    rows, which a click opens (the package-store-management spec).
                    A transfer is machine state and a flight is analysis work, thus
                    the two never share a section. */}
                <Show when={packageRows().length > 0}>
                    <Section label="PACKAGES">
                        <For each={packageRows()}>{(line) => <RailLiveLine line={line} />}</For>
                    </Section>
                </Show>

                <Section label="DATA PROFILE" onActivate={props.onOpenProfile}>
                    {/* The profile's spend belongs HERE and nowhere else in the rail: its calls carry no
                        thread, so they belong to no session and appear in no session figure. Without it
                        the work would be invisible in the rail while still counting toward the analysis. */}
                    <text>
                        <Show when={profileLine().glyph}>
                            {(glyph) => <Fg role={profileLine().role}>{`${glyph()} `}</Fg>}
                        </Show>
                        <Fg role="fgMuted">{profileLine().text}</Fg>
                        <EntityFigureSpan figure={profileFigure()} />
                    </text>
                </Section>

                <Section label="RUNS" onActivate={props.onOpenRuns}>
                    <Switch>
                        <Match when={runsSnapshot().kind === "not_ready"}>
                            <text fg={theme().fgMuted}>runtime not ready</text>
                        </Match>
                        <Match when={runsSnapshot().kind === "unavailable"}>
                            <text fg={theme().fgMuted}>unavailable</text>
                        </Match>
                        <Match when={runsSnapshot().kind === "loaded"}>
                            <Show
                                when={recentRuns().length > 0}
                                fallback={<text fg={theme().fgMuted}>no runs</text>}
                            >
                                <For each={recentRuns()}>
                                    {(run) => {
                                        const m = runMark(run.status);
                                        // A finished run is a durable record, read long after "20h" meant anything —
                                        // pin its absolute finish time (terminal paths always stamp completedAt), in
                                        // the rail's compact form so name + anchor share the fixed-width row. Only a
                                        // still-live run keeps the relative age.
                                        const when = RUN_STATUS_TERMINAL[run.status]
                                            ? absTimeShort(run.completedAt)
                                            : relAge(run.startedAt);
                                        // This run's own progress, or undefined when it is terminal. Looking it up by
                                        // run id is what lets EVERY active run carry a block: the old store held one
                                        // newest-run slot, so a second concurrent run had no live surface at all.
                                        const progress = (): ActiveRunProgress | undefined =>
                                            activeRunProgress().get(run.runId);
                                        // The plan's human title while the run is active; the id tail once it is not.
                                        // `shortRunName` is useless as a label — it resolves to "executeAnalysis" on
                                        // every row — and a terminal run has no progress entry to carry a title, so its
                                        // row keeps the id tail that at least distinguishes it.
                                        const label = (): string =>
                                            progress()?.name ?? idTail(run.runId);
                                        // A run whose step waits in a pause keeps the status `running`, thus the row
                                        // carries the word of the pause. The run detail gives the cause.
                                        const paused = (): PausedWork | undefined =>
                                            pausedRunOf(ws.analysis?.id, run.runId);
                                        return (
                                            <>
                                                {/* Name, age, spend — one middot-separated sequence. The spend is the
                                                containment the USAGE section's session figure folds in, shown
                                                here so the reader can see what that headline is made of. */}
                                                <text>
                                                    <Fg role={m.role}>{`${m.glyph} `}</Fg>
                                                    <Fg role="fgMuted">{label()}</Fg>
                                                    <Show when={paused()}>
                                                        {(p: Accessor<PausedWork>) => (
                                                            <>
                                                                <Sep />
                                                                <Fg role="warning">
                                                                    {pauseWordOf(p())}
                                                                </Fg>
                                                            </>
                                                        )}
                                                    </Show>
                                                    <Sep />
                                                    <Fg role="fgMuted">{when}</Fg>
                                                    {/* The figure rides the row itself, from the same read, so the two can never disagree. */}
                                                    <EntityFigureSpan
                                                        figure={entityFigureOf(run.usage)}
                                                    />
                                                </text>
                                                {/* This run's live progress, directly under its own row. NON-keyed Show:
                                                each poll mints a fresh snapshot object, and keyed would tear down and
                                                remount the RunBlock every tick — non-keyed updates props in place.
                                                heading off: the run row above IS the heading. */}
                                                <Show when={progress()}>
                                                    {(p: Accessor<ActiveRunProgress>) => (
                                                        <RunBlock
                                                            name={p().name}
                                                            tag={p().tag}
                                                            done={p().done}
                                                            total={p().total}
                                                            steps={p().steps}
                                                            maxSteps={size.railStepRows}
                                                            heading={false}
                                                        />
                                                    )}
                                                </Show>
                                            </>
                                        );
                                    }}
                                </For>
                            </Show>
                        </Match>
                    </Switch>
                </Section>

                {/* Content rows, never the Section's label-row `value` slot: that slot always paints
                    the section foreground while every absence state here is deliberately muted, and a
                    value that changed rows with its tone would make the rail jump between renders.

                    The LONG form (`820.3k in`), not the compact arrows the DATA PROFILE and RUNS rows
                    carry: this section's entire subject is the number, so it is read rather than
                    scanned and the words cost it nothing — while a labelled figure on a row whose
                    subject is a run would crowd the name it annotates. Both come from the same arm, so
                    the rail and a run row can never disagree about a value, only about its writing.

                    The two arms share ONE row, input at the leading edge and output at the trailing
                    one, with each arm's parts indented beneath it. Two arms are peers the reader is
                    comparing, so each belongs at an edge it can be found at without scanning; the
                    indented parts are what state "these are inside that", which is the one thing the
                    layout must not level. Stacking the arms instead spent a rail row on a relationship
                    that is not there — the rail's rows are its scarcest resource and this section
                    shares them with five others. Same shape as the usage dialog's headline, from the
                    same component, so the two readings of one figure look like one notation. */}
                <Section label="USAGE" onActivate={props.onOpenUsage}>
                    <Show when={usageMessage()} keyed>
                        {(text: string) => (
                            <text>
                                <Fg role="fgMuted">{text}</Fg>
                            </text>
                        )}
                    </Show>
                    <Show when={usageQuantities()} keyed>
                        {(quantities: TokenQuantities) => (
                            <TokenFigure quantities={quantities} variant="long" />
                        )}
                    </Show>
                </Section>

                <Section label="MODELS">
                    <Show
                        when={modelsReady()}
                        fallback={<text fg={theme().fgMuted}>runtime not ready</text>}
                    >
                        <ConnectionLine />
                        <AgentModelLine label="chat" agent="conversation" />
                        <AgentModelLine label="sandbox" agent="sandbox" />
                        <AgentModelLine label="utility" agent="utility" />
                    </Show>
                </Section>
            </ScrollPane>
        </box>
    );
}
