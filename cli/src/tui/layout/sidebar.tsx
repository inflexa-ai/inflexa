import { createEffect, createMemo, createSignal, For, Match, onCleanup, Show, Switch } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { useTerminalDimensions } from "@opentui/solid";
import { okAsync } from "neverthrow";

import type { AnchorView } from "../../api/analyses.ts";
import type { AgentInstance, ThreadAttention } from "../../api/conversation.ts";
import type { PausedWork } from "../../api/paused_work.ts";
import type { RunSummary } from "../../api/runs.ts";
import type { TransferReportView as TransferReport } from "../../api/store.ts";
import type { TransferKind } from "../../types/store.ts";
import type { ClientError, ClientOpts } from "../../client/api.ts";
import { fetchItems, fetchSources } from "../../client/sources.ts";
import { formatIecBytes } from "../../lib/bytes.ts";
import { GLYPHS, size, space } from "../../lib/design_system.ts";
import type { ThemeColors } from "../../lib/design_system.ts";
import { isPrintableAscii } from "../../lib/text.ts";
import { Bold, Fg, PrimaryAction } from "../components/emphasis.tsx";
import { ScrollPane } from "../components/scroll_pane.tsx";
import { Sep } from "../components/separator.tsx";
import { useWorkspace } from "../contexts/workspace.ts";
import { AGENT_STATE_WORD, agentInstances, railAgents } from "../hooks/agents.ts";
import { openThreadAttention } from "../hooks/conversation.ts";
import { pausedRunOf, pauseWordOf } from "../hooks/pauses.ts";
import { pendingAddLines, storeFlightLines, transferLabel, transferReports, type PendingAddLine, type StoreFlightLine } from "../hooks/sandbox_gate.tsx";
import {
    absTimeShort,
    activeRunProgress,
    pollTicks,
    relAge,
    runLabelOf,
    runMark,
    runsSnapshot,
    RUN_STATUS_TERMINAL,
    setLocalFilesWork,
    type ActiveRunProgress,
} from "../hooks/sidebar_live.ts";
import { chatStatus, type ChatStatus } from "../hooks/status.ts";
import { openThread } from "../hooks/thread.ts";
import { theme } from "../theme.ts";
import { localFilesChanges, LocalFilesRows, type LocalFilesView } from "./local_files.tsx";

/** Props for {@link Sidebar}. */
export type SidebarProps = {
    /** Live message count (retained for caller symmetry). */
    messageCount: Accessor<number>;
    /** Open the runs list in the common detail pane. */
    onOpenRuns?: () => void;
    /** Open one specific run directly in the common detail pane. */
    onOpenRun?: (runId: string, title?: string) => void;
    /** Answer the open ask of a run agent. */
    onAnswerRun?: (run: RunSummary) => void;
    /** Focus the docked approval or pause prompt for a thread attention item. */
    onFocusAttention?: () => void;
    /** Retry one specific failed package-store transfer from an attention row. */
    onRetryTransfer?: (kind: TransferKind) => void;
    /** Return from a spawned report session to its parent analysis conversation. */
    onOpenParentSession?: () => void;
    /** Open the read-only conversation of one agent instance (wired to the rows of AGENTS). */
    onOpenAgent?: (agent: AgentInstance) => void;
    /** Open the failed-flight detail dialog for one flight id (wired to ATTENTION / PACKAGES). */
    onOpenFailedFlight?: (flightId: string) => void;
    /** How each read of the rail reaches the local server. The app passes none; a test points it at a fake server. */
    clientOpts?: ClientOpts;
};

type LiveLine = {
    glyph: string | null;
    role: keyof ThemeColors;
    text: string;
    detail?: string;
    meter?: { filled: string; empty: string; tail: string };
    onActivate?: () => void;
};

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

const TRANSFER_BAR_CELLS = 16;

function retryHint(kind: TransferReport["kind"]): string {
    return kind === "catalog" ? "store download" : "sandbox pull";
}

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
                if (row !== null && row.totalBytes !== null && row.totalBytes > 0) {
                    const proportional = Math.round((row.bytesTransferred / row.totalBytes) * TRANSFER_BAR_CELLS);
                    const partial = row.bytesTransferred > 0 && row.bytesTransferred < row.totalBytes;
                    const filled = partial
                        ? Math.min(TRANSFER_BAR_CELLS - 1, Math.max(1, proportional))
                        : Math.min(TRANSFER_BAR_CELLS, Math.max(0, proportional));
                    const unpacks = row.phase === "unpacking";
                    const phaseTail = unpacks ? ` ${GLYPHS.middot} active ${Date.relativeAge(Date.parse(row.updatedAt))}` : "";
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
                const moved = row !== null && row.bytesTransferred > 0 ? `${formatIecBytes(row.bytesTransferred)} moved ${GLYPHS.middot} ` : "";
                const age = row === null ? "" : `active ${Date.relativeAge(Date.parse(row.updatedAt))}`;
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

const FLIGHT_SPEC_CHARS = 24;
const FLIGHT_PROGRESS_CHARS = 34;

function packageLinesOf(pending: readonly PendingAddLine[], flights: readonly StoreFlightLine[], onOpenFailed?: (id: string) => void): LiveLine[] {
    const clamp = (spec: string): string => (spec.length <= FLIGHT_SPEC_CHARS ? spec : `${spec.slice(0, FLIGHT_SPEC_CHARS)}${GLYPHS.ellipsis}`);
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

const TERMINAL_RUN_ROWS = 4;
const RAIL_ITEMS = 8;
const RAIL_BORDER_COLS = 1;
const RAIL_CONTENT_WIDTH = size.railWidth - RAIL_BORDER_COLS - space.sm * 2;

const SINGLE_CELL_GLYPHS: ReadonlySet<string> = new Set(
    Object.values(GLYPHS)
        .flat()
        .flatMap((s) => Array.from(s)),
);

/** One compact item inside the ATTENTION section of the analysis rail. */
export type AttentionItem = {
    readonly glyph: string;
    readonly role: keyof ThemeColors;
    readonly text: string;
    readonly onActivate?: () => void;
};

/** Collect attention-requiring items across thread asks, run asks, paused runs, failed transfers, and failed flights. */
export function buildAttentionItems(input: {
    readonly analysisId: string | null;
    readonly threadAttention: ThreadAttention | null;
    readonly runs: readonly RunSummary[];
    readonly transfers: readonly TransferReport[];
    readonly flights: readonly StoreFlightLine[];
    readonly pausedOf: (analysisId: string | undefined, runId: string) => PausedWork | undefined;
    readonly onAnswerRun?: (run: RunSummary) => void;
    readonly onOpenRun?: (runId: string, title?: string) => void;
    readonly onFocusAttention?: () => void;
    readonly onRetryTransfer?: (kind: TransferKind) => void;
    readonly onOpenFailedFlight?: (flightId: string) => void;
}): AttentionItem[] {
    const items: AttentionItem[] = [];
    if (input.threadAttention !== null && input.threadAttention.reason !== "results") {
        items.push({
            glyph: GLYPHS.warning,
            role: "warning",
            text: input.threadAttention.what,
            onActivate: input.onFocusAttention,
        });
    }
    for (const run of input.runs) {
        if (run.ask !== undefined) {
            items.push({
                glyph: GLYPHS.warning,
                role: "warning",
                text: `${runLabelOf(run)}: ${run.ask.question}`,
                onActivate: input.onAnswerRun === undefined ? undefined : () => input.onAnswerRun?.(run),
            });
        }
        const paused = input.pausedOf(input.analysisId ?? undefined, run.runId);
        if (paused !== undefined) {
            items.push({
                glyph: GLYPHS.warning,
                role: "warning",
                text: `${runLabelOf(run)} ${GLYPHS.middot} ${pauseWordOf(paused)}`,
                onActivate: input.onOpenRun === undefined ? undefined : () => input.onOpenRun?.(run.runId, runLabelOf(run)),
            });
        }
    }
    for (const report of input.transfers) {
        if (report.state === "failed") {
            const kind = report.kind;
            items.push({
                glyph: GLYPHS.cross,
                role: "error",
                text: `${transferLabel(kind)} failed`,
                onActivate: input.onRetryTransfer === undefined ? undefined : () => input.onRetryTransfer?.(kind),
            });
        }
    }
    for (const flight of input.flights) {
        if (flight.state === "failed") {
            items.push({
                glyph: GLYPHS.cross,
                role: "error",
                text: `pkg ${flight.spec} failed`,
                onActivate: input.onOpenFailedFlight === undefined ? undefined : () => input.onOpenFailedFlight?.(flight.id),
            });
        }
    }
    return items;
}

function Section(props: { label: string; value?: string; children: JSX.Element; onActivate?: () => void }): JSX.Element {
    const fitsOnLabelRow = (): boolean => {
        const value = props.value;
        if (value === undefined) return false;
        const chars = Array.from(value);
        for (const ch of chars) {
            if (!isPrintableAscii(ch) && !SINGLE_CELL_GLYPHS.has(ch)) return false;
        }
        return props.label.length + space.sm + chars.length <= RAIL_CONTENT_WIDTH;
    };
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
                            {(value: string) => <text fg={theme().fg}>{value}</text>}
                        </Show>
                    </>
                }
            >
                <box flexDirection="row">
                    <text fg={theme().fgMuted}>
                        <Bold>{props.label}</Bold>
                    </text>
                    <box flexGrow={1} />
                    <text fg={theme().fg}>{props.value}</text>
                </box>
            </Show>
            {props.children}
        </box>
    );
}

const AGENT_STATE_VIEW: Readonly<Record<AgentInstance["state"], { glyph: string; role: keyof ThemeColors }>> = {
    working: { glyph: GLYPHS.circleHalf, role: "warning" },
    asking: { glyph: GLYPHS.warning, role: "warning" },
    idle: { glyph: GLYPHS.circleHollow, role: "fgMuted" },
};

/** One agent instance of the open thread. */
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
 * The streamlined analysis rail:
 * - `ANALYSIS` (active analysis + Local files)
 * - `ATTENTION` (hidden when empty)
 * - `RUNS` (compact clickable rows opening directly in the common detail pane; no embedded step lists)
 * - `TRANSFERS`, `PACKAGES`, `AGENTS` (shown only when non-empty)
 *
 * `SESSION`, `USAGE`, and `MODELS` live off the rail (1:1 conversation per analysis, palette `view.usage`,
 * and `view.status` / `model.switch-*`). Data profile stays hidden.
 */
export function Sidebar(props: SidebarProps): JSX.Element {
    const ws = useWorkspace();
    const dims = useTerminalDimensions();
    const isWide = (): boolean => dims().width >= size.breakpointWide;
    const anchor = (): AnchorView | null => ws.anchor;
    const markerBadge = (): string => {
        const a = anchor();
        return a ? (a.markerWritten ? GLYPHS.check : GLYPHS.warning) : "";
    };

    const [refreshVersion, setRefreshVersion] = createSignal(0);
    let prevStatus: ChatStatus = chatStatus();
    createEffect(() => {
        const status = chatStatus();
        if (prevStatus === "busy" && status !== "busy") {
            setRefreshVersion((v) => v + 1);
            void ws.refreshScope();
        }
        prevStatus = status;
    });

    const itemCount = (): number => ws.itemCount ?? 0;

    const [localFiles, setLocalFiles] = createSignal<LocalFilesView | null>(null);
    let localFilesGen = 0;
    let localFilesInFlight: { readonly projectId: string; readonly startedAt: number; readonly gen: number } | null = null;
    const LOCAL_FILES_BOUND_MS = 15_000;
    const loadLocalFiles = (projectId: string | undefined, fromPoll: boolean): void => {
        if (projectId === undefined) {
            localFilesGen += 1;
            localFilesInFlight = null;
            setLocalFilesWork(false);
            setLocalFiles(null);
            return;
        }
        const now = Date.now();
        if (
            fromPoll &&
            localFilesInFlight !== null &&
            localFilesInFlight.projectId === projectId &&
            now - localFilesInFlight.startedAt < LOCAL_FILES_BOUND_MS
        ) {
            return;
        }
        const gen = (localFilesGen += 1);
        const claim = { projectId, startedAt: now, gen };
        localFilesInFlight = claim;
        const opts = props.clientOpts;
        void fetchSources(projectId, { page: 0, perPage: 1 }, opts)
            .andThen((list) => {
                const source = list.sources[0];
                if (source === undefined) return okAsync<LocalFilesView, ClientError>({ source: null, items: [], total: 0 });
                return fetchItems(projectId, source.id, { page: 0, perPage: RAIL_ITEMS }, opts).map((items) => ({
                    source,
                    items: items.items,
                    total: items.total,
                }));
            })
            .match(
                (view) => {
                    if (localFilesInFlight === claim) localFilesInFlight = null;
                    if (gen !== localFilesGen) return;
                    setLocalFiles(view);
                    setLocalFilesWork(view.source !== null && (view.source.state.kind === "staging" || view.source.workPending));
                },
                () => {
                    if (localFilesInFlight === claim) localFilesInFlight = null;
                },
            );
    };
    createEffect(() => {
        refreshVersion();
        localFilesChanges();
        loadLocalFiles(ws.project?.id, false);
    });
    createEffect(() => {
        const tick = pollTicks();
        if (tick === 0) return;
        loadLocalFiles(ws.project?.id, true);
    });
    onCleanup(() => {
        localFilesGen += 1;
        localFilesInFlight = null;
    });

    const transferLines = createMemo(() => transferLinesOf(transferReports()));
    const packageRows = createMemo(() => packageLinesOf(pendingAddLines(), storeFlightLines(), props.onOpenFailedFlight));

    const recentRuns = createMemo((): RunSummary[] => {
        const s = runsSnapshot();
        if (s.kind !== "loaded") return [];
        const active = s.runs.filter((r) => !RUN_STATUS_TERMINAL[r.status]);
        const terminal = s.runs.filter((r) => RUN_STATUS_TERMINAL[r.status]).slice(0, TERMINAL_RUN_ROWS);
        const keep = new Set([...active, ...terminal]);
        return s.runs.filter((r) => keep.has(r));
    });

    const attentionItems = createMemo((): AttentionItem[] =>
        buildAttentionItems({
            analysisId: ws.analysis?.id ?? null,
            threadAttention: openThreadAttention(),
            runs: recentRuns(),
            transfers: transferReports(),
            flights: storeFlightLines(),
            pausedOf: pausedRunOf,
            onAnswerRun: props.onAnswerRun,
            onOpenRun: props.onOpenRun,
            onFocusAttention: props.onFocusAttention,
            onRetryTransfer: props.onRetryTransfer,
            onOpenFailedFlight: props.onOpenFailedFlight,
        }),
    );

    const reportContext = createMemo((): { readonly title: string; readonly parentTitle: string | null } | null => {
        const snap = openThread();
        if (snap.kind !== "loaded" || snap.thread.threadType !== "report") return null;
        return { title: snap.thread.title ?? "Report session", parentTitle: snap.parent?.title ?? null };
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
            <ScrollPane focusOnMount={false} focusable={false} flexGrow={1} minHeight={0} width="100%">
                <Section label="ANALYSIS" value={ws.analysis?.name}>
                    <Show when={!ws.analysis}>
                        <text fg={theme().fgMuted}>no analysis</text>
                    </Show>
                    <Show when={!isWide() && anchor()} keyed>
                        {(a: AnchorView) => (
                            <text fg={theme().fgMuted}>
                                {a.markerWritten ? GLYPHS.check : GLYPHS.warning} {a.cachedPath}
                            </text>
                        )}
                    </Show>
                    <text fg={theme().fgMuted}>
                        {isWide() && markerBadge() ? `${markerBadge()} ` : ""}
                        {itemCount()} item{itemCount() === 1 ? "" : "s"}
                        {ws.project ? ` ${GLYPHS.middot} proj: ${ws.project.name}` : ""}
                    </text>
                    <Show when={reportContext()}>
                        {(report: Accessor<{ readonly title: string; readonly parentTitle: string | null }>) => (
                            <box flexDirection="column" paddingTop={space.sm}>
                                <text>
                                    <Fg role="accent">{`Report: ${report().title}`}</Fg>
                                </text>
                                <Show when={props.onOpenParentSession}>
                                    <text onMouseUp={() => props.onOpenParentSession?.()}>
                                        <Fg role="fgMuted">{`${GLYPHS.arrowLeft} Back to ${report().parentTitle ?? "analysis"}`}</Fg>
                                    </text>
                                </Show>
                            </box>
                        )}
                    </Show>
                    <Show when={localFiles()} keyed>
                        {(view: LocalFilesView) => <LocalFilesRows view={view} />}
                    </Show>
                </Section>

                <Show when={attentionItems().length > 0}>
                    <Section label="ATTENTION">
                        <For each={attentionItems()}>
                            {(item) => (
                                <Show
                                    when={item.onActivate}
                                    fallback={
                                        <text>
                                            <Fg role={item.role}>{`${item.glyph} `}</Fg>
                                            <Fg role="fg">{item.text}</Fg>
                                        </text>
                                    }
                                >
                                    {(activate: Accessor<() => void>) => (
                                        <PrimaryAction role={item.role} label={`${item.glyph} ${item.text}`} onActivate={() => activate()()} stopPropagation />
                                    )}
                                </Show>
                            )}
                        </For>
                    </Section>
                </Show>

                <Section label="RUNS" onActivate={props.onOpenRuns}>
                    <Switch>
                        <Match when={runsSnapshot().kind === "not_ready"}>
                            <text fg={theme().fgMuted}>runtime not ready</text>
                        </Match>
                        <Match when={runsSnapshot().kind === "unavailable"}>
                            <text fg={theme().fgMuted}>unavailable</text>
                        </Match>
                        <Match when={runsSnapshot().kind === "loaded"}>
                            <Show when={recentRuns().length > 0} fallback={<text fg={theme().fgMuted}>no runs</text>}>
                                <For each={recentRuns()}>
                                    {(run) => {
                                        const m = runMark(run.status);
                                        const when = RUN_STATUS_TERMINAL[run.status] ? absTimeShort(run.completedAt) : relAge(run.startedAt);
                                        const progress = (): ActiveRunProgress | undefined => activeRunProgress().get(run.runId);
                                        const label = (): string => progress()?.name ?? runLabelOf(run);
                                        const paused = (): PausedWork | undefined => pausedRunOf(ws.analysis?.id, run.runId);
                                        const counts = (): string | null => {
                                            const p = progress();
                                            if (p !== undefined && p.total > 0) return `${p.done}/${p.total}`;
                                            if (!RUN_STATUS_TERMINAL[run.status] && run.totalSteps !== undefined && run.totalSteps > 0) {
                                                return `${run.doneSteps ?? 0}/${run.totalSteps}`;
                                            }
                                            return null;
                                        };
                                        return (
                                            <text
                                                onMouseUp={(e: { stopPropagation(): void }) => {
                                                    e.stopPropagation();
                                                    if (props.onOpenRun !== undefined) props.onOpenRun(run.runId, label());
                                                    else props.onOpenRuns?.();
                                                }}
                                            >
                                                <Fg role={m.role}>{`${m.glyph} `}</Fg>
                                                <Fg role="fg">{label()}</Fg>
                                                <Show when={counts()}>
                                                    {(c: Accessor<string>) => (
                                                        <>
                                                            <Sep />
                                                            <Fg role="fgMuted">{c()}</Fg>
                                                        </>
                                                    )}
                                                </Show>
                                                <Show when={paused()}>
                                                    {(p: Accessor<PausedWork>) => (
                                                        <>
                                                            <Sep />
                                                            <Fg role="warning">{pauseWordOf(p())}</Fg>
                                                        </>
                                                    )}
                                                </Show>
                                                <Sep />
                                                <Fg role="fgMuted">{when}</Fg>
                                            </text>
                                        );
                                    }}
                                </For>
                            </Show>
                        </Match>
                    </Switch>
                </Section>

                <Show when={transferLines().length > 0}>
                    <Section label="TRANSFERS">
                        <For each={transferLines()}>{(line) => <RailLiveLine line={line} />}</For>
                    </Section>
                </Show>

                <Show when={packageRows().length > 0}>
                    <Section label="PACKAGES">
                        <For each={packageRows()}>{(line) => <RailLiveLine line={line} />}</For>
                    </Section>
                </Show>

                <Show when={agentInstances().length > 0}>
                    <Section label="AGENTS">
                        <For each={railAgents(agentInstances()).shown}>{(agent) => <AgentRow agent={agent} onOpen={props.onOpenAgent} />}</For>
                        <Show when={railAgents(agentInstances()).earlier > 0}>
                            <text>
                                <Fg role="fgMuted">{`+ ${railAgents(agentInstances()).earlier} earlier`}</Fg>
                            </text>
                        </Show>
                    </Section>
                </Show>
            </ScrollPane>
        </box>
    );
}
