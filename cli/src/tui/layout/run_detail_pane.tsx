import { randomUUIDv7 } from "bun";
import { createEffect, createMemo, createSignal, For, onCleanup, Show, untrack } from "solid-js";
import type { Accessor, JSX } from "solid-js";
import { LayoutEvents, type ScrollBoxRenderable } from "@opentui/core";
import { useRenderer } from "@opentui/solid";
import type { Result, ResultAsync } from "neverthrow";
import type { ChatPart } from "@inflexa-ai/harness/contracts/index.js";

import type { ArtifactEntry, ArtifactList } from "../../api/artifacts.ts";
import type { PausedWork, ResumedWork } from "../../api/paused_work.ts";
import type {
    CancelRunResult,
    RetryRunBody,
    RetryRunResult,
    RunAskView,
    RunDecisionList,
    RunDetail,
    RunList,
    RunMethodsView,
    RunSummary,
} from "../../api/runs.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchArtifacts, type ArtifactListQuery } from "../../client/artifacts.ts";
import { holdPausedWork, resumePausedWork } from "../../client/paused_work.ts";
import { cancelRun, fetchRun, fetchRunDecisions, fetchRunMethods, fetchRunSynthesis, fetchRuns, retryRun, streamRun } from "../../client/runs.ts";
import { visibleRow } from "../../lib/env.ts";
import { GLYPHS, space } from "../../lib/design_system.ts";
import type { ThemeColors } from "../../lib/design_system.ts";
import { isKnownPart } from "../../modules/harness/chat_printer.ts";
import { describePausedWait } from "../../lib/pause_words.ts";
import { formatTokenFigureLabelled, NOT_REPORTED } from "../../lib/usage_format.ts";
import { Bold, Fg, PrimaryAction } from "../components/emphasis.tsx";
import { DetailScrollBody } from "../components/scroll_pane.tsx";
import { TextInput } from "../components/text_input.tsx";
import { openArtifact } from "../hooks/artifacts.ts";
import { formatScopedReference } from "../hooks/detail_pane.ts";
import { notify } from "../hooks/notice.ts";
import { pausedRunOf, pauseWordOf, refreshPausedWork } from "../hooks/pauses.ts";
import { absTimeShort, idTail, pollTicks, relAge, runLabelOf, runMark, runsSnapshot, RUN_STATUS_TERMINAL, shortRunName } from "../hooks/sidebar_live.ts";
import { KEYS, MODE_BASE, useBindings } from "../keymap.ts";
import { theme, type Notice } from "../theme.ts";
import { RunFindings } from "./run_findings.tsx";

type StepMethods = RunMethodsView["steps"][number]["methods"];
type RunDecision = RunDecisionList["decisions"][number];

const decisionTextOf = (value: RunDecision["detail"][string] | undefined): string | undefined => (typeof value === "string" ? value : undefined);

function departureText(detail: RunDecision["detail"]): string {
    return `${decisionTextOf(detail.setting) ?? "a setting"} = ${decisionTextOf(detail.value) ?? "?"} (${decisionTextOf(detail.reason) ?? "no reason"})`;
}

/**
 * The lines of the decisions that changed what the plan says: each departure of the run agent from the plan, and each
 * fallback that applied because nobody answered an ask.
 */
export function runDecisionLines(decisions: readonly RunDecision[]): string[] {
    const lines = decisions.flatMap((decision): string[] => {
        const step = decision.stepId === null ? "" : ` ${decision.stepId}`;
        switch (decision.kind) {
            case "departure":
                return [`departure${step}: ${departureText(decision.detail)}`];
            case "fallback_applied":
                return [
                    `fallback${step}, nobody answered: ${decisionTextOf(decision.detail.kind) === "answer" ? (decisionTextOf(decision.detail.text) ?? "?") : "accept the blocker"}`,
                ];
            default:
                return [];
        }
    });
    return lines.length === 0 ? [] : ["decisions of the run agent", ...lines.map((line) => `  ${line}`)];
}

/** Injectable server/UI operations for {@link RunsListPane} and {@link RunDetailPane}. */
export type RunDetailOpts = {
    readonly loadRuns: (analysisId: string) => ResultAsync<RunList, ClientError>;
    readonly loadRun: (analysisId: string, runId: string) => ResultAsync<RunDetail, ClientError>;
    readonly loadSynthesis: typeof fetchRunSynthesis;
    readonly loadMethods: (analysisId: string, runId: string, stepIds?: readonly string[]) => ResultAsync<RunMethodsView, ClientError>;
    readonly loadDecisions: (analysisId: string, runId: string) => ResultAsync<RunDecisionList, ClientError>;
    readonly loadArtifacts: (analysisId: string, query: ArtifactListQuery) => ResultAsync<ArtifactList, ClientError>;
    readonly streamRun: (analysisId: string, runId: string, signal: AbortSignal) => ResultAsync<AsyncGenerator<Result<ChatPart, ClientError>>, ClientError>;
    readonly cancelRun: (analysisId: string, runId: string) => ResultAsync<CancelRunResult, ClientError>;
    readonly retryRun: (analysisId: string, runId: string, body: RetryRunBody) => ResultAsync<RetryRunResult, ClientError>;
    readonly resumePaused: (analysisId: string, workId: string) => ResultAsync<ResumedWork, ClientError>;
    readonly holdPaused: (analysisId: string, workId: string) => ResultAsync<ResumedWork, ClientError>;
    readonly pausedOf: (analysisId: string, runId: string) => PausedWork | undefined;
    readonly openAskOf: (analysisId: string, runId: string) => RunAskView | undefined;
    readonly refreshPauses: (analysisId: string) => Promise<readonly PausedWork[] | null>;
    readonly openFile: (analysisId: string, entry: ArtifactEntry) => void;
    readonly notify: (notice: Notice) => void;
};

/** Default production {@link RunDetailOpts}. */
export const DEFAULT_RUN_DETAIL_OPTS: RunDetailOpts = {
    loadRuns: (analysisId) => fetchRuns(analysisId, { perPage: 100 }),
    loadRun: (analysisId, runId) => fetchRun(analysisId, runId),
    loadSynthesis: fetchRunSynthesis,
    loadMethods: (analysisId, runId, stepIds) => fetchRunMethods(analysisId, runId, stepIds),
    loadDecisions: (analysisId, runId) => fetchRunDecisions(analysisId, runId),
    loadArtifacts: (analysisId, query) => fetchArtifacts(analysisId, query),
    streamRun: (analysisId, runId, signal) => streamRun(analysisId, runId, signal),
    cancelRun: (analysisId, runId) => cancelRun(analysisId, runId),
    retryRun: (analysisId, runId, body) => retryRun(analysisId, runId, body),
    resumePaused: (analysisId, workId) => resumePausedWork(analysisId, workId),
    holdPaused: (analysisId, workId) => holdPausedWork(analysisId, workId),
    pausedOf: (analysisId, runId) => pausedRunOf(analysisId, runId),
    openAskOf: (_analysisId, runId) => {
        const snap = runsSnapshot();
        return snap.kind === "loaded" ? snap.runs.find((r) => r.runId === runId)?.ask : undefined;
    },
    refreshPauses: (analysisId) => refreshPausedWork(analysisId),
    openFile: (analysisId, entry) => openArtifact(analysisId, { name: entry.path, target: { kind: "workspace-file", path: entry.path } }),
    notify,
};

/** One step of a run joined from `detail.plan.steps` and `detail.steps` by `stepId`. */
export type JoinedRunStep = {
    readonly stepId: string;
    readonly name: string;
    readonly status: string;
    readonly attempts: number;
    readonly error: string | null;
    readonly blockedReason: string | null;
    readonly startedAt: string | null;
    readonly completedAt: string | null;
    readonly usage?: RunDetail["steps"][number]["usage"];
    readonly dependsOn: readonly string[];
};

/** Group key for the Run detail step list. */
export type RunStepGroupKey = "active" | "attention" | "queued" | "completed";

/** One semantic group of steps in the Run detail pane. */
export type RunStepGroup = {
    readonly key: RunStepGroupKey;
    readonly label: string;
    readonly steps: readonly JoinedRunStep[];
};

/** Join `detail.plan.steps` with runtime `detail.steps` by `stepId`, preserving plan order and never dropping runtime steps. */
export function joinRunSteps(detail: RunDetail): JoinedRunStep[] {
    const runtimeById = new Map(detail.steps.map((s) => [s.stepId, s]));
    const joined: JoinedRunStep[] = [];
    const seen = new Set<string>();

    for (const planStep of detail.plan?.steps ?? []) {
        seen.add(planStep.id);
        const runtime = runtimeById.get(planStep.id);
        joined.push({
            stepId: planStep.id,
            name: planStep.name || planStep.id,
            status: runtime?.status ?? "pending",
            attempts: runtime?.attempts ?? 0,
            error: runtime?.error ?? null,
            blockedReason: runtime?.blockedReason ?? null,
            startedAt: runtime?.startedAt ?? null,
            completedAt: runtime?.completedAt ?? null,
            usage: runtime?.usage,
            dependsOn: planStep.dependsOn,
        });
    }

    for (const runtime of detail.steps) {
        if (seen.has(runtime.stepId)) continue;
        joined.push({
            stepId: runtime.stepId,
            name: runtime.stepId,
            status: runtime.status,
            attempts: runtime.attempts,
            error: runtime.error ?? null,
            blockedReason: runtime.blockedReason,
            startedAt: runtime.startedAt,
            completedAt: runtime.completedAt,
            usage: runtime.usage,
            dependsOn: [],
        });
    }

    return joined;
}

/** Partition joined run steps into Active, Failed & blocked, Queued, and Completed groups. */
export function groupRunSteps(steps: readonly JoinedRunStep[]): RunStepGroup[] {
    const active: JoinedRunStep[] = [];
    const attention: JoinedRunStep[] = [];
    const queued: JoinedRunStep[] = [];
    const completed: JoinedRunStep[] = [];

    for (const step of steps) {
        switch (step.status) {
            case "running":
                active.push(step);
                break;
            case "failed":
            case "blocked":
            case "canceled":
                attention.push(step);
                break;
            case "completed":
            case "skipped":
                completed.push(step);
                break;
            case "pending":
            case "queued":
                queued.push(step);
                break;
            default:
                queued.push(step);
                break;
        }
    }

    const groups: RunStepGroup[] = [];
    if (active.length > 0) groups.push({ key: "active", label: "Active", steps: active });
    if (attention.length > 0) groups.push({ key: "attention", label: "Failed & blocked", steps: attention });
    if (queued.length > 0) groups.push({ key: "queued", label: "Queued", steps: queued });
    if (completed.length > 0) groups.push({ key: "completed", label: "Completed", steps: completed });
    return groups;
}

function stepStatusMark(status: string): { glyph: string; role: keyof ThemeColors } {
    switch (status) {
        case "running":
            return { glyph: GLYPHS.circleHalf, role: "warning" };
        case "completed":
            return { glyph: GLYPHS.check, role: "success" };
        case "skipped":
            return { glyph: GLYPHS.emDash, role: "fgMuted" };
        case "failed":
        case "canceled":
            return { glyph: GLYPHS.cross, role: "error" };
        case "blocked":
            return { glyph: GLYPHS.warning, role: "warning" };
        default:
            return { glyph: GLYPHS.circleHollow, role: "fgMuted" };
    }
}

function stepDurationLabel(step: JoinedRunStep): string | null {
    if (step.startedAt === null) return null;
    const start = Date.parse(step.startedAt);
    if (Number.isNaN(start)) return null;
    if (step.completedAt !== null) {
        const end = Date.parse(step.completedAt);
        if (!Number.isNaN(end)) return Date.formatDuration(Math.max(0, end - start));
    }
    return relAge(step.startedAt);
}

function runDurationLabel(run: RunSummary): string {
    const start = run.startedAt ? Date.parse(run.startedAt) : NaN;
    const end = run.completedAt ? Date.parse(run.completedAt) : NaN;
    if (!Number.isNaN(start) && !Number.isNaN(end)) return Date.formatDuration(Math.max(0, end - start));
    if (!Number.isNaN(start)) return relAge(run.startedAt);
    return GLYPHS.emDash;
}

type StepLogEntry = { readonly id: string; readonly stepId: string; readonly line: string };

/** Extract a safe, deduplicatable live log line from a run stream part (never returning step summaries per deviations.md #4). */
function stepLogFromPart(part: ChatPart): StepLogEntry | null {
    if (!isKnownPart(part)) return null;
    if (part.type === "data-activity-entry") {
        const line = `${part.phase}: ${part.activity}`;
        return { id: part.id, stepId: part.stepId, line };
    }
    if (part.type === "data-step-activity") {
        const line = `${part.phase}: ${part.activity}`;
        return { id: `activity:${part.stepId}:${line}`, stepId: part.stepId, line };
    }
    if (part.type === "data-step-output") {
        const line = `produced ${part.artifactCount} artifact(s) in ${Date.formatDuration(part.durationMs)}`;
        return { id: `output:${part.stepId}:${line}`, stepId: part.stepId, line };
    }
    if (part.type === "data-step-blocked") {
        const line = `blocked: ${part.reason}`;
        return { id: `blocked:${part.stepId}:${line}`, stepId: part.stepId, line };
    }
    return null;
}

/** Props for {@link RunsListPane}. */
export type RunsListPaneProps = {
    readonly analysisId: string;
    readonly onSelectRun: (run: RunSummary) => void;
    readonly onReference: (ref: string) => void;
    readonly onPaneRef?: (r: ScrollBoxRenderable) => void;
    readonly focusOnMount?: boolean;
    readonly opts?: Partial<RunDetailOpts>;
};

/** Searchable/selectable list of runs inside the common detail pane (`{ kind: "runs" }`). */
export function RunsListPane(props: RunsListPaneProps): JSX.Element {
    const resolvedOpts = (): RunDetailOpts => (props.opts ? { ...DEFAULT_RUN_DETAIL_OPTS, ...props.opts } : DEFAULT_RUN_DETAIL_OPTS);
    const [state, setState] = createSignal<
        { kind: "loading" } | { kind: "loaded"; runs: readonly RunSummary[]; total: number; hasMore: boolean } | { kind: "unavailable"; reason: string }
    >({
        kind: "loading",
    });
    const [selectedRunId, setSelectedRunId] = createSignal<string | null>(null);
    const [filterOpen, setFilterOpen] = createSignal(false);
    const [filterQuery, setFilterQuery] = createSignal("");
    let scrollRef: ScrollBoxRenderable | null = null;
    const listGuard = { mounted: true };
    const isListMounted = (): boolean => listGuard.mounted;
    onCleanup(() => {
        listGuard.mounted = false;
    });
    let listScopeGeneration = 0;
    let listRequestSeq = 0;
    let latestAppliedListSeq = 0;
    let listInFlight: { readonly analysisId: string; readonly startedAt: number } | null = null;
    const LIST_POLL_BOUND_MS = 15_000;

    function fetchRunsPage(analysisId: string, scopeChanged: boolean): void {
        const now = Date.now();
        if (!scopeChanged && listInFlight !== null && listInFlight.analysisId === analysisId && now - listInFlight.startedAt < LIST_POLL_BOUND_MS) {
            return;
        }
        const gen = listScopeGeneration;
        const reqSeq = ++listRequestSeq;
        const claim = { analysisId, startedAt: now };
        listInFlight = claim;
        void resolvedOpts()
            .loadRuns(analysisId)
            .match(
                (list) => {
                    if (listInFlight === claim) listInFlight = null;
                    if (!isListMounted() || gen !== listScopeGeneration || reqSeq < latestAppliedListSeq) return;
                    latestAppliedListSeq = reqSeq;
                    setState({ kind: "loaded", runs: list.runs, total: list.total, hasMore: list.hasMore });
                    setSelectedRunId((cur) => {
                        if (cur !== null && list.runs.some((run) => run.runId === cur)) return cur;
                        return list.runs[0]?.runId ?? null;
                    });
                },
                (error) => {
                    if (listInFlight === claim) listInFlight = null;
                    if (!isListMounted() || gen !== listScopeGeneration || reqSeq < latestAppliedListSeq) return;
                    latestAppliedListSeq = reqSeq;
                    if (scopeChanged || untrack(state).kind !== "loaded") {
                        setState({ kind: "unavailable", reason: describeClientError(error) });
                    }
                },
            );
    }

    // Initial load & reset only when analysisId changes.
    createEffect(() => {
        const analysisId = props.analysisId;
        listScopeGeneration += 1;
        listRequestSeq += 1;
        latestAppliedListSeq = listRequestSeq;
        listInFlight = null;
        setState({ kind: "loading" });
        fetchRunsPage(analysisId, true);
    });

    // Bounded poll refresh that never cancels an in-flight slow response.
    createEffect(() => {
        const tick = pollTicks();
        if (tick === 0) return;
        fetchRunsPage(props.analysisId, false);
    });

    const unavailableList = (): { kind: "unavailable"; reason: string } | undefined => {
        const s = state();
        return s.kind === "unavailable" ? s : undefined;
    };
    const loadedList = (): { kind: "loaded"; runs: readonly RunSummary[]; total: number; hasMore: boolean } | undefined => {
        const s = state();
        return s.kind === "loaded" ? s : undefined;
    };
    const runs = createMemo((): readonly RunSummary[] => {
        const loaded = loadedList();
        if (loaded === undefined) return [];
        const needle = filterQuery().trim().toLowerCase();
        if (needle === "") return loaded.runs;
        return loaded.runs.filter(
            (run) => runLabelOf(run).toLowerCase().includes(needle) || run.runId.toLowerCase().includes(needle) || run.status.toLowerCase().includes(needle),
        );
    });
    const selectedRun = (): RunSummary | undefined => {
        const list = runs();
        const id = selectedRunId();
        return (id === null ? undefined : list.find((run) => run.runId === id)) ?? list[0];
    };

    function move(delta: -1 | 1): void {
        const list = runs();
        if (list.length === 0) return;
        const cur = selectedRun();
        const curIdx = cur === undefined ? 0 : list.findIndex((run) => run.runId === cur.runId);
        const nextIdx = Math.max(0, Math.min(list.length - 1, curIdx + delta));
        const nextRun = list[nextIdx];
        if (nextRun !== undefined) {
            setSelectedRunId(nextRun.runId);
            scrollRef?.scrollChildIntoView(`run-row-${nextRun.runId}`);
        }
    }

    useBindings(() => ({
        mode: MODE_BASE,
        target: filterOpen() ? undefined : scrollRef,
        priority: filterOpen() ? 40 : 20,
        bindings: filterOpen()
            ? [
                  {
                      chord: KEYS.escape,
                      run: () => {
                          setFilterQuery("");
                          setFilterOpen(false);
                          queueMicrotask(() => scrollRef?.focus());
                      },
                      desc: "Clear filter",
                      group: "Runs",
                  },
              ]
            : [
                  { chord: KEYS.down, run: () => move(1), desc: "Next run", group: "Runs" },
                  { chord: KEYS.up, run: () => move(-1), desc: "Previous run", group: "Runs" },
                  { chord: { key: "j" }, run: () => move(1), desc: "Next run", group: "Runs" },
                  { chord: { key: "k" }, run: () => move(-1), desc: "Previous run", group: "Runs" },
                  {
                      chord: { key: "/" },
                      run: () => setFilterOpen(true),
                      desc: "Filter runs",
                      group: "Runs",
                  },
                  {
                      chord: KEYS.enter,
                      run: () => {
                          const row = selectedRun();
                          if (row !== undefined) props.onSelectRun(row);
                      },
                      desc: "Open run",
                      group: "Runs",
                  },
                  {
                      chord: { key: "@" },
                      run: () => {
                          const row = selectedRun();
                          if (row !== undefined) props.onReference(formatScopedReference("run", row.runId));
                      },
                      desc: "Reference run",
                      group: "Runs",
                  },
              ],
    }));

    return (
        <DetailScrollBody
            focusOnMount={props.focusOnMount}
            onRef={(r: ScrollBoxRenderable) => {
                scrollRef = r;
                props.onPaneRef?.(r);
            }}
        >
            <Show when={filterOpen()}>
                <box flexDirection="column" paddingBottom={space.sm}>
                    <TextInput
                        chrome="compact"
                        placeholder="filter runs by title, id, or status"
                        initialValue={filterQuery()}
                        onInput={(value: string) => setFilterQuery(value)}
                        onSubmit={() => {
                            setFilterOpen(false);
                            queueMicrotask(() => scrollRef?.focus());
                        }}
                        autoFocus={true}
                    />
                    <text>
                        <Fg role="fgMuted">{`enter apply ${GLYPHS.middot} esc clear`}</Fg>
                    </text>
                </box>
            </Show>
            <Show when={state().kind === "loading"}>
                <text fg={theme().fgMuted}>{`Loading runs${GLYPHS.ellipsis}`}</text>
            </Show>
            <Show when={unavailableList()}>
                {(u: Accessor<{ kind: "unavailable"; reason: string }>) => (
                    <text>
                        <Fg role="warning">{`${GLYPHS.warning} Runs unavailable: ${u().reason}`}</Fg>
                    </text>
                )}
            </Show>
            <Show when={loadedList()}>
                {(loaded) => (
                    <Show
                        when={runs().length > 0}
                        fallback={
                            <text fg={theme().fgMuted}>
                                {filterQuery().trim() === "" ? "No runs in this analysis yet." : `No runs matching "${filterQuery().trim()}".`}
                            </text>
                        }
                    >
                        <Show when={loaded().hasMore}>
                            <text paddingBottom={space.sm}>
                                <Fg role="fgMuted">{`Showing newest ${loaded().runs.length} of ${loaded().total} runs (/ to filter)`}</Fg>
                            </text>
                        </Show>
                        <For each={runs()}>
                            {(run) => {
                                const mark = runMark(run.status);
                                const active = (): boolean => selectedRun()?.runId === run.runId;
                                const paused = (): PausedWork | undefined => resolvedOpts().pausedOf(props.analysisId, run.runId);
                                const when = RUN_STATUS_TERMINAL[run.status] ? absTimeShort(run.completedAt) : relAge(run.startedAt);
                                return (
                                    <box
                                        id={`run-row-${run.runId}`}
                                        flexDirection="column"
                                        paddingBottom={space.sm}
                                        onMouseDown={() => {
                                            setSelectedRunId(run.runId);
                                            props.onSelectRun(run);
                                        }}
                                    >
                                        <text>
                                            <Fg role={active() ? "accent" : "fgSubtle"}>{active() ? `${GLYPHS.chevronRight} ` : "  "}</Fg>
                                            <Fg role={mark.role}>{`${mark.glyph} `}</Fg>
                                            <Fg role={active() ? "accent" : "fg"}>{runLabelOf(run)}</Fg>
                                        </text>
                                        <text paddingLeft={space.md}>
                                            <Fg role="fgMuted">{`${idTail(run.runId)} ${GLYPHS.middot} ${run.status} ${GLYPHS.middot} ${when}`}</Fg>
                                            <Show when={paused()}>
                                                {(p: Accessor<PausedWork>) => <Fg role="warning">{` ${GLYPHS.middot} ${pauseWordOf(p())}`}</Fg>}
                                            </Show>
                                            <Show when={run.ask}>
                                                <Fg role="warning">{` ${GLYPHS.middot} needs answer`}</Fg>
                                            </Show>
                                        </text>
                                    </box>
                                );
                            }}
                        </For>
                    </Show>
                )}
            </Show>
        </DetailScrollBody>
    );
}

/** Props for {@link RunDetailPane}. */
export type RunDetailPaneProps = {
    readonly analysisId: string;
    readonly runId: string;
    readonly title?: string;
    readonly initialStepId?: string;
    readonly onOpenRun: (runId: string, title?: string) => void;
    readonly onConfirmCancel: (runName: string, onConfirm: () => void) => void;
    readonly onAnswerRunAsk?: (runId: string, ask: RunAskView) => void;
    readonly onDiagnoseInChat: (promptText: string) => void;
    readonly onReference: (ref: string) => void;
    readonly onPaneRef?: (r: ScrollBoxRenderable) => void;
    readonly focusOnMount?: boolean;
    readonly opts?: Partial<RunDetailOpts>;
};

type RunLoadState =
    { readonly kind: "loading" } | { readonly kind: "loaded"; readonly detail: RunDetail } | { readonly kind: "unavailable"; readonly reason: string };

/**
 * Live Run detail view inside the common detail pane:
 * - Semantic run title, status, duration/elapsed, pause state, error/partial banner.
 * - Plan-plus-step joined rows grouped into `Active` (open), `Failed & blocked` (open), `Queued` (open),
 *   and `Completed` (collapsed by default).
 * - Selected step inspector: blocker/error, methods (`GET {A}/run/:runId/methods`), files (`GET {A}/artifacts?runId&stepId`),
 *   collapsed logs (`l`) and usage (`u`). Never displays step summaries (`deviations.md` #4).
 * - Direct recovery: Resume/Hold when paused, Answer when a run ask is open, Cancel (with danger confirm) when running,
 *   Retry when a run with a plan ended with no full success, and Diagnose in chat for failed/partial/blocked runs.
 */
export function RunDetailPane(props: RunDetailPaneProps): JSX.Element {
    const renderer = useRenderer();
    const resolvedOpts = (): RunDetailOpts => (props.opts ? { ...DEFAULT_RUN_DETAIL_OPTS, ...props.opts } : DEFAULT_RUN_DETAIL_OPTS);
    const [loadState, setLoadState] = createSignal<RunLoadState>({ kind: "loading" });
    const [selectedStepId, setSelectedStepId] = createSignal<string | null>(props.initialStepId ?? null);
    const [completedOpen, setCompletedOpen] = createSignal(false);
    const [logsOpen, setLogsOpen] = createSignal(false);
    const [usageOpen, setUsageOpen] = createSignal(false);
    const [methodsByStep, setMethodsByStep] = createSignal<ReadonlyMap<string, StepMethods>>(new Map());
    const [decisionLines, setDecisionLines] = createSignal<readonly string[]>([]);
    const [filesByStep, setFilesByStep] = createSignal<ReadonlyMap<string, readonly ArtifactEntry[]>>(new Map());
    const [stepLogs, setStepLogs] = createSignal<ReadonlyMap<string, readonly StepLogEntry[]>>(new Map());
    const [detailRevision, setDetailRevision] = createSignal(0);
    const [actionBusy, setActionBusy] = createSignal(false);
    const [actionError, setActionError] = createSignal<string | null>(null);

    let scrollRef: ScrollBoxRenderable | null = null;
    // The top of the inspector goes to the top of the view. `scrollChildIntoView` does not move a tall inspector
    // that covers the view, and it aligns a short one to the last row, which the scrollbox overlap hides.
    const scrollToSource = (): void => {
        const inspector = scrollRef?.content.findDescendantById("run-selected-step");
        if (scrollRef !== null && inspector !== undefined) scrollRef.scrollBy(inspector.y - scrollRef.viewport.y);
    };
    const lifecycleGuard = { mounted: true };
    const isMounted = (): boolean => lifecycleGuard.mounted;
    onCleanup(() => {
        lifecycleGuard.mounted = false;
        renderer.root.off(LayoutEvents.LAYOUT_CHANGED, scrollToSource);
    });
    let activeScopeKey: string | null = null;
    let scopeGeneration = 0;
    // The server makes this id the id of the new run, thus a second press after a lost answer starts no second run.
    let retryAttemptId = randomUUIDv7();
    let snapshotRequestSeq = 0;
    let latestAppliedSnapshotSeq = 0;
    let pollInFlight: { readonly scopeKey: string; readonly startedAt: number } | null = null;
    let methodsInFlight: { readonly key: string; readonly startedAt: number } | null = null;
    let decisionsInFlight: { readonly scopeKey: string; readonly startedAt: number } | null = null;
    let replayedLogsScope: string | null = null;
    const POLL_BOUND_MS = 15_000;

    function fetchRunSnapshot(analysisId: string, runId: string, scopeKey: string, scopeChanged: boolean): void {
        const now = Date.now();
        if (!scopeChanged && pollInFlight !== null && pollInFlight.scopeKey === scopeKey && now - pollInFlight.startedAt < POLL_BOUND_MS) {
            return;
        }
        const gen = scopeGeneration;
        const reqSeq = ++snapshotRequestSeq;
        const claim = { scopeKey, startedAt: now };
        pollInFlight = claim;
        void (async () => {
            const res = await resolvedOpts().loadRun(analysisId, runId);
            if (pollInFlight === claim) pollInFlight = null;
            if (!isMounted() || gen !== scopeGeneration || reqSeq < latestAppliedSnapshotSeq) return;
            latestAppliedSnapshotSeq = reqSeq;
            if (res.isOk()) {
                const detail = res.value;
                setLoadState({ kind: "loaded", detail });
                setDetailRevision((n) => n + 1);
                const joined = joinRunSteps(detail);
                const current = untrack(selectedStepId);
                if (current === null || !joined.some((s) => s.stepId === current)) {
                    const preferred =
                        joined.find((s) => s.status === "running") ?? joined.find((s) => s.status === "failed" || s.status === "blocked") ?? joined[0];
                    setSelectedStepId(preferred?.stepId ?? null);
                }
            } else {
                const err = res.error;
                if (scopeChanged || untrack(loadState).kind !== "loaded" || (err.type === "http" && err.status === 404)) {
                    setMethodsByStep(new Map());
                    setDecisionLines([]);
                    setFilesByStep(new Map());
                    setStepLogs(new Map());
                    setLoadState({ kind: "unavailable", reason: describeClientError(err) });
                }
            }
        })();
    }

    // Initial load & full reset whenever (analysisId, runId) changes.
    createEffect(() => {
        const analysisId = props.analysisId;
        const runId = props.runId;
        const scopeKey = `${analysisId}:${runId}`;
        renderer.root.off(LayoutEvents.LAYOUT_CHANGED, scrollToSource);
        activeScopeKey = scopeKey;
        scopeGeneration += 1;
        retryAttemptId = randomUUIDv7();
        snapshotRequestSeq += 1;
        latestAppliedSnapshotSeq = snapshotRequestSeq;
        pollInFlight = null;
        methodsInFlight = null;
        decisionsInFlight = null;
        replayedLogsScope = null;
        setLoadState({ kind: "loading" });
        setMethodsByStep(new Map());
        setDecisionLines([]);
        setFilesByStep(new Map());
        setStepLogs(new Map());
        setSelectedStepId(props.initialStepId ?? null);
        setActionBusy(false);
        setActionError(null);
        fetchRunSnapshot(analysisId, runId, scopeKey, true);
    });

    // Bounded poll refresh for live runs without canceling an already in-flight response.
    createEffect(() => {
        const tick = pollTicks();
        if (tick === 0) return;
        const analysisId = props.analysisId;
        const runId = props.runId;
        const prev = untrack(loadState);
        if (prev.kind === "loaded" && RUN_STATUS_TERMINAL[prev.detail.status]) return;
        fetchRunSnapshot(analysisId, runId, `${analysisId}:${runId}`, false);
    });

    // Refresh decisions with bounded concurrency whenever run detail updates.
    createEffect(() => {
        const rev = detailRevision();
        const analysisId = props.analysisId;
        const runId = props.runId;
        if (rev === 0) return;
        const scopeKey = `${analysisId}:${runId}`;
        const now = Date.now();
        if (decisionsInFlight !== null && decisionsInFlight.scopeKey === scopeKey && now - decisionsInFlight.startedAt < POLL_BOUND_MS) {
            return;
        }
        const gen = scopeGeneration;
        const claim = { scopeKey, startedAt: now };
        decisionsInFlight = claim;
        void (async () => {
            const list = await resolvedOpts().loadDecisions(analysisId, runId);
            if (decisionsInFlight === claim) decisionsInFlight = null;
            if (!isMounted() || gen !== scopeGeneration) return;
            if (list.isOk()) {
                setDecisionLines(runDecisionLines(list.value.decisions));
            }
        })();
    });

    // Fetch methods only for the currently inspected step, with bounded concurrency.
    createEffect(() => {
        const rev = detailRevision();
        const analysisId = props.analysisId;
        const runId = props.runId;
        const stepId = selectedStepId();
        if (rev === 0 || stepId === null) return;
        const key = `${analysisId}:${runId}:${stepId}`;
        const now = Date.now();
        if (methodsInFlight !== null && methodsInFlight.key === key && now - methodsInFlight.startedAt < POLL_BOUND_MS) {
            return;
        }
        const gen = scopeGeneration;
        const claim = { key, startedAt: now };
        methodsInFlight = claim;
        void (async () => {
            const view = await resolvedOpts().loadMethods(analysisId, runId, [stepId]);
            if (methodsInFlight === claim) methodsInFlight = null;
            if (!isMounted() || gen !== scopeGeneration) return;
            if (view.isOk()) {
                setMethodsByStep((prev) => {
                    const next = new Map(prev);
                    for (const row of view.value.steps) {
                        next.set(row.stepId, row.methods);
                    }
                    return next;
                });
            }
        })();
    });

    // Live run stream while running, or one-shot persisted activity replay when Logs is opened on a finished run.
    const isRunning = createMemo((): boolean => {
        const s = loadState();
        return s.kind === "loaded" && !RUN_STATUS_TERMINAL[s.detail.status];
    });
    const shouldLoadLogs = createMemo((): boolean => {
        const s = loadState();
        if (s.kind !== "loaded") return false;
        if (!RUN_STATUS_TERMINAL[s.detail.status]) return true;
        return logsOpen();
    });

    createEffect(() => {
        if (!shouldLoadLogs()) return;
        const analysisId = props.analysisId;
        const runId = props.runId;
        const scopeKey = `${analysisId}:${runId}`;
        if (!isRunning() && replayedLogsScope === scopeKey) return;
        if (!isRunning()) replayedLogsScope = scopeKey;
        const controller = new AbortController();
        const isAborted = (): boolean => controller.signal.aborted;
        onCleanup(() => controller.abort());
        void (async () => {
            const opened = await resolvedOpts().streamRun(analysisId, runId, controller.signal);
            if (isAborted() || opened.isErr()) return;
            for await (const item of opened.value) {
                if (isAborted()) break;
                if (item.isErr()) break;
                const entry = stepLogFromPart(item.value);
                if (entry !== null) {
                    setStepLogs((prev) => {
                        const existing = prev.get(entry.stepId) ?? [];
                        if (existing.some((item) => item.id === entry.id || item.line === entry.line)) return prev;
                        const next = new Map(prev);
                        next.set(entry.stepId, [...existing.slice(-29), entry]);
                        return next;
                    });
                }
            }
        })();
    });

    const detail = (): RunDetail | null => {
        const s = loadState();
        return s.kind === "loaded" ? s.detail : null;
    };
    const unavailableDetail = (): Extract<RunLoadState, { kind: "unavailable" }> | undefined => {
        const s = loadState();
        return s.kind === "unavailable" ? s : undefined;
    };

    const joinedSteps = createMemo((): JoinedRunStep[] => {
        const d = detail();
        return d === null ? [] : joinRunSteps(d);
    });

    const groups = createMemo((): RunStepGroup[] => groupRunSteps(joinedSteps()));

    const visibleSteps = createMemo((): JoinedRunStep[] => {
        const list: JoinedRunStep[] = [];
        for (const group of groups()) {
            if (group.key === "completed" && !completedOpen()) continue;
            list.push(...group.steps);
        }
        return list.length > 0 ? list : joinedSteps();
    });

    const selectedStep = createMemo((): JoinedRunStep | null => {
        const all = joinedSteps();
        const id = selectedStepId();
        return (id === null ? undefined : all.find((s) => s.stepId === id)) ?? all[0] ?? null;
    });

    // Fetch step_output artifacts for the selected step, keyed strictly by (analysisId, runId, stepId).
    createEffect(() => {
        const step = selectedStep();
        if (step === null) return;
        const analysisId = props.analysisId;
        const runId = props.runId;
        const stepId = step.stepId;
        const key = `${analysisId}:${runId}:${stepId}`;
        const guard = { active: true };
        onCleanup(() => {
            guard.active = false;
        });
        void (async () => {
            const res = await resolvedOpts().loadArtifacts(analysisId, { runId, stepId, role: "step_output", perPage: 20 });
            if (!guard.active) return;
            setFilesByStep((prev) => new Map(prev).set(key, res.isOk() ? res.value.artifacts : []));
        })();
    });

    const selectedStepFiles = createMemo((): readonly ArtifactEntry[] => {
        const step = selectedStep();
        if (step === null) return [];
        return filesByStep().get(`${props.analysisId}:${props.runId}:${step.stepId}`) ?? [];
    });

    const paused = createMemo((): PausedWork | undefined => resolvedOpts().pausedOf(props.analysisId, props.runId));
    const openAsk = createMemo((): RunAskView | undefined => detail()?.ask ?? resolvedOpts().openAskOf(props.analysisId, props.runId));

    const runTitle = (): string => {
        const d = detail();
        return visibleRow((d === null ? props.title : (d.planTitle ?? shortRunName(d))) || idTail(props.runId));
    };

    function moveStep(delta: -1 | 1): void {
        const list = visibleSteps();
        if (list.length === 0) return;
        const cur = selectedStep();
        const idx = cur === null ? 0 : list.findIndex((s) => s.stepId === cur.stepId);
        const start = idx === -1 ? 0 : idx;
        const next = list[Math.max(0, Math.min(list.length - 1, start + delta))];
        if (next !== undefined) {
            setSelectedStepId(next.stepId);
            scrollRef?.scrollChildIntoView(`run-step-${next.stepId}`);
        }
    }

    function openSourceStep(stepId: string): void {
        const step = joinedSteps().find((row) => row.stepId === stepId);
        if (step === undefined) return;
        const opensGroup = (step.status === "completed" || step.status === "skipped") && !completedOpen();
        const changesLayout = opensGroup || selectedStep()?.stepId !== stepId;
        if (opensGroup) setCompletedOpen(true);
        setSelectedStepId(stepId);
        renderer.root.off(LayoutEvents.LAYOUT_CHANGED, scrollToSource);
        scrollToSource();
        // A source that is already in the inspector changes no layout, and a listener for the next layout
        // would scroll on an unrelated later change. Only a change of the layout scrolls again at its new coordinates.
        if (changesLayout) renderer.root.once(LayoutEvents.LAYOUT_CHANGED, scrollToSource);
        renderer.requestRender();
    }

    async function handleResume(): Promise<void> {
        const p = paused();
        if (p === undefined || actionBusy()) return;
        const originAnalysisId = props.analysisId;
        const originRunId = props.runId;
        const title = runTitle();
        const opts = resolvedOpts();
        setActionBusy(true);
        setActionError(null);
        const res = await opts.resumePaused(originAnalysisId, p.workId);
        if (!isMounted() || props.analysisId !== originAnalysisId || props.runId !== originRunId) return;
        if (res.isOk()) {
            opts.notify({ kind: "info", text: `Resumed ${title}.` });
        } else {
            const msg = `Could not resume: ${describeClientError(res.error)}`;
            setActionError(msg);
            opts.notify({ kind: "error", text: msg });
        }
        await opts.refreshPauses(originAnalysisId);
        if (isMounted() && props.analysisId === originAnalysisId && props.runId === originRunId) setActionBusy(false);
    }

    async function handleHold(): Promise<void> {
        const p = paused();
        if (p === undefined || actionBusy()) return;
        const originAnalysisId = props.analysisId;
        const originRunId = props.runId;
        const title = runTitle();
        const opts = resolvedOpts();
        setActionBusy(true);
        setActionError(null);
        const res = await opts.holdPaused(originAnalysisId, p.workId);
        if (!isMounted() || props.analysisId !== originAnalysisId || props.runId !== originRunId) return;
        if (res.isOk()) {
            opts.notify({ kind: "info", text: `Held ${title}.` });
        } else {
            const msg = `Could not hold: ${describeClientError(res.error)}`;
            setActionError(msg);
            opts.notify({ kind: "error", text: msg });
        }
        await opts.refreshPauses(originAnalysisId);
        if (isMounted() && props.analysisId === originAnalysisId && props.runId === originRunId) setActionBusy(false);
    }

    const canRetry = (): boolean => {
        const d = detail();
        return d !== null && paused() === undefined && d.planId !== null && RUN_STATUS_TERMINAL[d.status] && d.status !== "completed";
    };

    async function handleRetry(): Promise<void> {
        const d = detail();
        if (d === null || d.runId !== props.runId || !canRetry() || actionBusy()) return;
        const generation = scopeGeneration;
        const planTitle = d.planTitle;
        const title = runTitle();
        const opts = resolvedOpts();
        setActionBusy(true);
        setActionError(null);
        const res = await opts.retryRun(props.analysisId, props.runId, { attemptId: retryAttemptId });
        const current = isMounted() && generation === scopeGeneration;
        if (current) setActionBusy(false);
        if (res.isOk()) {
            opts.notify({ kind: "info", text: `Started ${title} again.` });
            if (current) props.onOpenRun(res.value.runId, planTitle);
        } else {
            const msg = `Could not retry the run: ${describeClientError(res.error)}`;
            if (current) setActionError(msg);
            opts.notify({ kind: "error", text: msg });
        }
    }

    function handleCancel(): void {
        const d = detail();
        if (d === null || RUN_STATUS_TERMINAL[d.status] || actionBusy()) return;
        const title = runTitle();
        const opts = resolvedOpts();
        const analysisId = props.analysisId;
        const runId = props.runId;
        const scopeMatches = (): boolean => lifecycleGuard.mounted && activeScopeKey === `${analysisId}:${runId}`;
        props.onConfirmCancel(title, () => {
            if (!scopeMatches()) return;
            setActionBusy(true);
            setActionError(null);
            void (async () => {
                const res = await opts.cancelRun(analysisId, runId);
                if (!scopeMatches()) return;
                if (res.isOk()) {
                    opts.notify({ kind: "info", text: `Cancel requested for ${title}.` });
                } else {
                    const msg = `Could not cancel run: ${describeClientError(res.error)}`;
                    setActionError(msg);
                    opts.notify({ kind: "error", text: msg });
                }
                setActionBusy(false);
            })();
        });
    }

    function handleDiagnose(): void {
        const d = detail();
        if (d === null || d.runId !== props.runId) return;
        const step = selectedStep();
        const ref = formatScopedReference("run", props.runId, step?.stepId);
        if (ref === "") return;
        // Omit model-generated titles and step names so untrusted strings are never interpolated into instructions.
        const prompt =
            step !== null && (step.status === "failed" || step.status === "blocked")
                ? `Diagnose why ${ref} ${step.status} and propose a revised plan or next step.`
                : `Diagnose ${ref} and help me decide how to proceed.`;
        props.onDiagnoseInChat(prompt);
    }

    function handleReference(): void {
        const step = selectedStep();
        const ref = formatScopedReference("run", props.runId, step?.stepId);
        if (ref !== "") props.onReference(ref);
    }

    function handleAnswerAsk(): void {
        const ask = openAsk();
        if (ask !== undefined) props.onAnswerRunAsk?.(props.runId, ask);
    }

    const canDiagnose = (): boolean => {
        const d = detail();
        const step = selectedStep();
        if (d !== null && (d.status === "failed" || d.status === "partial" || d.status === "canceled")) return true;
        return step !== null && (step.status === "failed" || step.status === "blocked");
    };

    useBindings(() => ({
        mode: MODE_BASE,
        target: scrollRef,
        priority: 20,
        bindings: [
            { chord: KEYS.down, run: () => moveStep(1), desc: "Next step", group: "Run" },
            { chord: KEYS.up, run: () => moveStep(-1), desc: "Previous step", group: "Run" },
            { chord: { key: "j" }, run: () => moveStep(1), desc: "Next step", group: "Run" },
            { chord: { key: "k" }, run: () => moveStep(-1), desc: "Previous step", group: "Run" },
            { chord: KEYS.space, run: () => setCompletedOpen((open) => !open), desc: "Toggle completed steps", group: "Run" },
            { chord: { key: "l" }, run: () => setLogsOpen((open) => !open), desc: "Toggle logs", group: "Run" },
            { chord: { key: "u" }, run: () => setUsageOpen((open) => !open), desc: "Toggle usage", group: "Run" },
            // Only a run that did not end has paused work, and only a run that ended has a retry.
            { chord: { key: "r" }, run: () => void (canRetry() ? handleRetry() : handleResume()), desc: "Resume or retry the run", group: "Run" },
            { chord: { key: "h" }, run: () => void handleHold(), desc: "Hold paused run", group: "Run" },
            { chord: { key: "a" }, run: handleAnswerAsk, desc: "Answer run ask", group: "Run" },
            { chord: { key: "c" }, run: handleCancel, desc: "Cancel run", group: "Run" },
            { chord: { key: "d" }, run: handleDiagnose, desc: "Diagnose in chat", group: "Run" },
            { chord: { key: "@" }, run: handleReference, desc: "Reference in composer", group: "Run" },
        ],
    }));

    return (
        <DetailScrollBody
            focusOnMount={props.focusOnMount}
            onRef={(r: ScrollBoxRenderable) => {
                scrollRef = r;
                props.onPaneRef?.(r);
            }}
        >
            <Show when={loadState().kind === "loading"}>
                <text fg={theme().fgMuted}>{`Loading run ${idTail(props.runId)}${GLYPHS.ellipsis}`}</text>
            </Show>

            <Show when={unavailableDetail()}>
                {(u: Accessor<Extract<RunLoadState, { kind: "unavailable" }>>) => (
                    <box flexDirection="column">
                        <text>
                            <Fg role="error">{`${GLYPHS.cross} Run unavailable: ${u().reason}`}</Fg>
                        </text>
                        <text>
                            <Fg role="fgMuted">Press Esc to return to chat or the runs list.</Fg>
                        </text>
                    </box>
                )}
            </Show>

            <Show when={detail()}>
                {(d: Accessor<RunDetail>) => {
                    const mark = (): { glyph: string; role: keyof ThemeColors } => runMark(d().status);
                    const completedCount = (): number => joinedSteps().filter((s) => s.status === "completed").length;
                    return (
                        <box flexDirection="column">
                            {/* Run header */}
                            <box flexDirection="column" paddingBottom={space.sm}>
                                <text>
                                    <Fg role={mark().role}>{`${mark().glyph} `}</Fg>
                                    <Fg role="fg">
                                        <Bold>{runTitle()}</Bold>
                                    </Fg>
                                </text>
                                <text>
                                    <Fg role={mark().role}>{d().status}</Fg>
                                    <Fg role="fgMuted">{` ${GLYPHS.middot} ${completedCount()}/${joinedSteps().length} steps ${GLYPHS.middot} ${runDurationLabel(d())} ${GLYPHS.middot} ${idTail(d().runId)}`}</Fg>
                                </text>
                                <Show when={paused()}>
                                    {(p: Accessor<PausedWork>) => (
                                        <box flexDirection="column">
                                            <For each={p().waiting}>
                                                {(wait) => (
                                                    <text>
                                                        <Fg role="warning">{`${GLYPHS.warning} ${describePausedWait(wait)}`}</Fg>
                                                    </text>
                                                )}
                                            </For>
                                        </box>
                                    )}
                                </Show>
                                <Show when={openAsk()}>
                                    {(ask: Accessor<RunAskView>) => (
                                        <text>
                                            <Fg role="warning">{`${GLYPHS.warning} ${ask().handle} asks: ${ask().question}`}</Fg>
                                        </text>
                                    )}
                                </Show>
                                <Show when={d().error}>
                                    {(errText: Accessor<string>) => (
                                        <text>
                                            <Fg role="error">{errText()}</Fg>
                                        </text>
                                    )}
                                </Show>
                                <Show when={actionError()}>
                                    {(errText: Accessor<string>) => (
                                        <text>
                                            <Fg role="error">{`${GLYPHS.cross} ${errText()}`}</Fg>
                                        </text>
                                    )}
                                </Show>
                            </box>

                            {/* Direct recovery & reference actions */}
                            <box flexDirection="row" gap={space.md} paddingBottom={space.sm}>
                                <Show when={paused() !== undefined}>
                                    <PrimaryAction role="success" label="[r] Resume" onActivate={() => void handleResume()} />
                                    <PrimaryAction role="warning" label="[h] Hold" onActivate={() => void handleHold()} />
                                </Show>
                                <Show when={openAsk() !== undefined && props.onAnswerRunAsk !== undefined}>
                                    <PrimaryAction role="accent" label="[a] Answer" onActivate={handleAnswerAsk} />
                                </Show>
                                <Show when={!RUN_STATUS_TERMINAL[d().status]}>
                                    <PrimaryAction role="error" label="[c] Cancel" onActivate={handleCancel} />
                                </Show>
                                <Show when={canRetry()}>
                                    <PrimaryAction role="success" label="[r] Retry" onActivate={() => void handleRetry()} />
                                </Show>
                                <Show when={canDiagnose()}>
                                    <PrimaryAction role="accent" label="[d] Diagnose in chat" onActivate={handleDiagnose} />
                                </Show>
                                <PrimaryAction role="fgMuted" label="[@] Reference" onActivate={handleReference} />
                            </box>

                            <RunFindings
                                analysisId={props.analysisId}
                                runId={props.runId}
                                runStatus={d().status}
                                steps={joinedSteps()}
                                loadSynthesis={resolvedOpts().loadSynthesis}
                                scrollTarget={() => scrollRef}
                                onSource={openSourceStep}
                            />

                            {/* Step groups */}
                            <box flexDirection="column" paddingBottom={space.sm}>
                                <For each={groups()}>
                                    {(group) => {
                                        const isCollapsed = (): boolean => group.key === "completed" && !completedOpen();
                                        return (
                                            <box flexDirection="column" paddingBottom={space.sm}>
                                                <text
                                                    onMouseDown={() => {
                                                        if (group.key === "completed") setCompletedOpen((open) => !open);
                                                    }}
                                                >
                                                    <Fg role="fgMuted">
                                                        <Bold>
                                                            {group.key === "completed"
                                                                ? `${completedOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} ${group.label} (${group.steps.length})`
                                                                : `${group.label} (${group.steps.length})`}
                                                        </Bold>
                                                    </Fg>
                                                </text>
                                                <Show when={!isCollapsed()}>
                                                    <For each={group.steps}>
                                                        {(step) => {
                                                            const sm = stepStatusMark(step.status);
                                                            const active = (): boolean => selectedStep()?.stepId === step.stepId;
                                                            const dur = stepDurationLabel(step);
                                                            return (
                                                                <box id={`run-step-${step.stepId}`}>
                                                                    <text onMouseDown={() => setSelectedStepId(step.stepId)}>
                                                                        <Fg role={active() ? "accent" : "fgSubtle"}>
                                                                            {active() ? `${GLYPHS.chevronRight} ` : "  "}
                                                                        </Fg>
                                                                        <Fg role={sm.role}>{`${sm.glyph} `}</Fg>
                                                                        <Fg role={active() ? "accent" : "fg"}>{step.name}</Fg>
                                                                        <Show when={step.attempts > 1}>
                                                                            <Fg role="fgMuted">{` ${GLYPHS.multiply}${step.attempts}`}</Fg>
                                                                        </Show>
                                                                        <Show when={dur}>{(d) => <Fg role="fgMuted">{` ${GLYPHS.middot} ${d()}`}</Fg>}</Show>
                                                                    </text>
                                                                </box>
                                                            );
                                                        }}
                                                    </For>
                                                </Show>
                                            </box>
                                        );
                                    }}
                                </For>
                            </box>

                            {/* Selected step inspector (never shows step summaries per deviations.md #4) */}
                            <Show when={selectedStep()}>
                                {(step: Accessor<JoinedRunStep>) => {
                                    const methods = (): StepMethods | undefined => methodsByStep().get(step().stepId);
                                    const logs = (): readonly StepLogEntry[] => stepLogs().get(step().stepId) ?? [];
                                    return (
                                        <box id="run-selected-step" flexDirection="column" border={["top"]} borderColor={theme().border} paddingTop={space.sm}>
                                            <text>
                                                <Fg role="fg">
                                                    <Bold>{step().name}</Bold>
                                                </Fg>
                                                <Fg role="fgMuted">{` ${GLYPHS.middot} ${step().status}${step().attempts > 1 ? ` ${GLYPHS.middot} ${step().attempts} attempts` : ""}`}</Fg>
                                            </text>

                                            <Show when={step().error}>
                                                {(errText: Accessor<string>) => (
                                                    <text>
                                                        <Fg role="error">{`${GLYPHS.cross} Error: ${errText()}`}</Fg>
                                                    </text>
                                                )}
                                            </Show>

                                            <Show when={step().blockedReason}>
                                                {(reason: Accessor<string>) => (
                                                    <text>
                                                        <Fg role="warning">{`${GLYPHS.warning} Blocker: ${reason()}`}</Fg>
                                                    </text>
                                                )}
                                            </Show>

                                            {/* Methods */}
                                            <Show when={methods()}>
                                                {(m: Accessor<StepMethods>) => (
                                                    <box flexDirection="column" paddingTop={space.sm}>
                                                        <text>
                                                            <Fg role="fgMuted">Methods</Fg>
                                                        </text>
                                                        <For each={m().templates}>
                                                            {(tpl) => (
                                                                <text>
                                                                    <Fg role="tool">{`  ${tpl.label}`}</Fg>
                                                                    <Fg role="fgMuted">
                                                                        {`${tpl.method ? ` (${tpl.method.label})` : ""}${tpl.script ? ` ${GLYPHS.middot} ${tpl.script}` : ""}`}
                                                                    </Fg>
                                                                </text>
                                                            )}
                                                        </For>
                                                        <For each={m().claims.slice(0, 6)}>
                                                            {(claim) => (
                                                                <text>
                                                                    <Fg role="fgMuted">{`  rule ${claim.id}${claim.title ? `: ${claim.title}` : ""}`}</Fg>
                                                                </text>
                                                            )}
                                                        </For>
                                                    </box>
                                                )}
                                            </Show>

                                            {/* Step files */}
                                            <Show when={selectedStepFiles().length > 0}>
                                                <box flexDirection="column" paddingTop={space.sm}>
                                                    <text>
                                                        <Fg role="fgMuted">{`Files (${selectedStepFiles().length})`}</Fg>
                                                    </text>
                                                    <For each={selectedStepFiles()}>
                                                        {(file) => (
                                                            <box flexDirection="row" gap={space.sm}>
                                                                <PrimaryAction
                                                                    role="accent"
                                                                    label={`  ${GLYPHS.arrowUpRight} ${file.path}`}
                                                                    onActivate={() => resolvedOpts().openFile(props.analysisId, file)}
                                                                />
                                                                <PrimaryAction
                                                                    role="fgMuted"
                                                                    label="[@]"
                                                                    onActivate={() => {
                                                                        const ref = formatScopedReference("file", file.path);
                                                                        if (ref !== "") props.onReference(ref);
                                                                    }}
                                                                />
                                                            </box>
                                                        )}
                                                    </For>
                                                </box>
                                            </Show>

                                            {/* Collapsed Logs disclosure */}
                                            <box flexDirection="column" paddingTop={space.sm}>
                                                <text onMouseDown={() => setLogsOpen((open) => !open)}>
                                                    <Fg role="fgMuted">
                                                        {`${logsOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} [l] Logs (${logs().length})`}
                                                    </Fg>
                                                </text>
                                                <Show when={logsOpen()}>
                                                    <box flexDirection="column" paddingLeft={space.md}>
                                                        <Show when={logs().length > 0} fallback={<text fg={theme().fgMuted}>No live log lines captured.</text>}>
                                                            <For each={logs()}>
                                                                {(entry) => (
                                                                    <text>
                                                                        <Fg role="fgMuted">{entry.line}</Fg>
                                                                    </text>
                                                                )}
                                                            </For>
                                                        </Show>
                                                    </box>
                                                </Show>
                                            </box>

                                            {/* Collapsed Usage disclosure */}
                                            <box flexDirection="column" paddingTop={space.sm}>
                                                <text onMouseDown={() => setUsageOpen((open) => !open)}>
                                                    <Fg role="fgMuted">{`${usageOpen() ? GLYPHS.triangleDown : GLYPHS.triangleRight} [u] Usage`}</Fg>
                                                </text>
                                                <Show when={usageOpen()}>
                                                    <box flexDirection="column" paddingLeft={space.md}>
                                                        <text>
                                                            <Fg role="fgMuted">
                                                                {step().usage
                                                                    ? `step: ${formatTokenFigureLabelled(step().usage ?? {}) || NOT_REPORTED} ${GLYPHS.middot} ${step().usage?.calls ?? 0} calls`
                                                                    : "step: no usage recorded"}
                                                            </Fg>
                                                        </text>
                                                        <Show when={d().usage}>
                                                            {(total) => (
                                                                <text>
                                                                    <Fg role="fgMuted">
                                                                        {`run total: ${formatTokenFigureLabelled(total()) || NOT_REPORTED} ${GLYPHS.middot} ${total().calls} calls`}
                                                                    </Fg>
                                                                </text>
                                                            )}
                                                        </Show>
                                                    </box>
                                                </Show>
                                            </box>

                                            {/* Run-agent decisions if any */}
                                            <Show when={decisionLines().length > 0}>
                                                <box flexDirection="column" paddingTop={space.sm}>
                                                    <For each={decisionLines()}>
                                                        {(line) => (
                                                            <text>
                                                                <Fg role="fgMuted">{line}</Fg>
                                                            </text>
                                                        )}
                                                    </For>
                                                </box>
                                            </Show>
                                        </box>
                                    );
                                }}
                            </Show>
                        </box>
                    );
                }}
            </Show>
        </DetailScrollBody>
    );
}
