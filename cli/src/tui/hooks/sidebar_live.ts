import { createSignal, createEffect, createMemo, onCleanup } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { RunDetail, RunList, RunStatus, RunSummary, StepExecutionStatus } from "../../api/runs.ts";
import type { ClientError } from "../../client/api.ts";
import { fetchRun, fetchRuns } from "../../client/runs.ts";
import { getLogger } from "../../lib/log.ts";
import { GLYPHS } from "../../lib/design_system.ts";
import type { ThemeColors } from "../../lib/design_system.ts";
import { runEvery } from "../../lib/timer.ts";
import { formatTokenFigure } from "../../lib/usage_format.ts";
import type { Workspace } from "../contexts/workspace.ts";
import type { RunStepView } from "../components/run_block.tsx";
import { bootState, checkServer } from "./boot.ts";
import type { BackgroundItem } from "../../api/conversation.ts";
import { backgroundItems } from "./background.ts";
import { pollOpenThread } from "./conversation.ts";
import { refreshPolledAsks } from "./asks.ts";
import { refreshPausedWork } from "./pauses.ts";
import { chatStatus, type ChatStatus } from "./status.ts";

// The sidebar's live ledger data — the analysis's newest runs — held
// here (not inside `sidebar.tsx`) so the holder is decoupled from its renderer, the same split as
// `status.ts` / `boot.ts` / `conversation.ts`. The `Sidebar` reads the two snapshots reactively;
// `refreshSidebarData` (re)populates them from the local server; `watchSidebarData` wires the
// lifecycle triggers + the bounded poll from `App`. One chat screen is mounted at a time, so a
// module singleton is correct — and the two snapshots are the only reactive cells (the generation
// token and the interval handle are plain infrastructure, nothing reacts to them).
//
// The server sends no notification of a change, so this reads the run endpoints on
// lifecycle edges and on one bounded interval: fast while work is active, slow while idle.

/**
 * The runs section's render input. `not_ready` before the runtime boots; `unavailable` on a failed
 * read; `loaded` carries the newest runs (possibly empty → the section renders "no runs") and the
 * analysis they belong to. Each run carries its own figure (`usage`), from the same read as the row,
 * so a row and its figure can never come from two different reads of a moving ledger. There is no
 * `absent` kind — an analysis with no runs is a `loaded` empty array, not an absence.
 */
export type RunsSnapshot = { kind: "not_ready" } | { kind: "unavailable" } | { kind: "loaded"; analysisId: string; runs: RunSummary[] };

/**
 * Live progress of ONE non-terminal run — the feed for that run's block in the sidebar RUNS section
 * (the run-block vocabulary: the segmented bar, `done/total`, and the ordered steps) and for the
 * activity panel's frontier.
 */
export type ActiveRunProgress = {
    /** The run this progress belongs to — the map key, carried inline so a consumer holding one entry still knows whose it is. */
    runId: string;
    /** The run's human label: its plan title, else its id tail (see {@link runLabelOf}). */
    name: string;
    /** The run's short id tail (see {@link idTail}). */
    tag: string;
    /** When the run started (ISO), for the elapsed readout. */
    startedAt: string;
    /** Completed step count (bar numerator). */
    done: number;
    /** Total step count (bar denominator). */
    total: number;
    /** The run's ordered step views. */
    steps: RunStepView[];
    /**
     * True when this entry was carried forward from a previous refresh because THIS run's step read
     * failed — the run is still active, but what is shown is the last known state rather than the
     * current one.
     *
     * Carried here rather than inferred by a consumer because the carry-forward is invisible from
     * outside: a stale entry and a fresh one are the same shape, so a surface that must mute itself
     * on a blip (the activity panel) has no other way to tell them apart.
     */
    stale: boolean;
};

/**
 * Every active run's progress, keyed by run id. Empty when nothing is active: no runs, all runs
 * terminal, or the runtime not booted.
 *
 * Keyed rather than the single newest-run slot it replaces. The old shape bought its
 * "no run-row/progress mismatch is representable" guarantee from there being exactly one snapshot;
 * this one buys the same guarantee from the KEY — a block renders under the row whose id it is
 * keyed by, so attributing one run's steps to another is still not representable, and a second
 * concurrent run stops being invisible.
 */
export type ActiveRunProgressMap = ReadonlyMap<string, ActiveRunProgress>;

/** One thing the activity panel can be showing: a run with its steps, or a background call that runs. */
export type PanelSubject = { readonly kind: "run"; readonly run: ActiveRunProgress } | { readonly kind: "call"; readonly call: BackgroundItem };

const [runs, setRuns] = createSignal<RunsSnapshot>({ kind: "not_ready" });
// A fresh Map object per publish: Solid's default equality is referential, so mutating one in place
// would update no consumer.
const [activeRun, setActiveRun] = createSignal<ActiveRunProgressMap>(new Map());
const [localFilesWork, setLocalFilesWorkSignal] = createSignal(false);
/** The runs snapshot — read in a tracking scope to repaint on refresh. */
export const runsSnapshot = runs;
/** Every active run's progress keyed by run id (empty when nothing is active) — read in a tracking scope. */
export const activeRunProgress = activeRun;
/** Record whether the Local files source of the open project is staging or has queued work. */
export function setLocalFilesWork(active: boolean): void {
    setLocalFilesWorkSignal(active);
}
/**
 * The live subjects the activity panel can show: every active run, then each background call of the open thread that
 * runs. DERIVED, not written: it holds no state of its own and introduces no second writer, so the refresh remains
 * the single owner of ordering and staleness.
 */
export const activeSubjects = createMemo((): readonly PanelSubject[] => {
    const subjects: PanelSubject[] = [...activeRun().values()].map((run) => ({ kind: "run", run }));
    for (const call of backgroundItems()) {
        if (call.state === "running") subjects.push({ kind: "call", call });
    }
    return subjects;
});

/**
 * Compact relative age of an ISO timestamp (`5m31s`, `8h54m`), or an em dash when absent/unparseable.
 * This is the live-rail vocabulary: the sidebar's fixed-width readouts (the session age, the run rows)
 * answer "how long ago" at a glance, where a full timestamp would overflow the rail and a slightly-stale
 * age still reads right. Durable-record readouts render the opposite — an absolute local time (see
 * {@link absTime}) — because a referenced record (a detail dialog)
 * is read long after "5m ago" meant anything.
 *
 * Homed in this hooks module (not `layout/sidebar.tsx`) beside {@link runMark} / {@link shortRunName},
 * the pure sidebar helpers the rail and the runs dialog share, so callers reach them without importing
 * the JSX layout and nothing forces this module to import back into it.
 */
export function relAge(iso: string | null): string {
    // `String.relativeAge` owns the parse-then-age; this wrapper only supplies the rail's em-dash
    // fallback for an absent or unparseable time (the extension stays glyph-free — see string.ext.ts).
    return iso?.relativeAge() ?? GLYPHS.emDash;
}

/**
 * Absolute local timestamp of an ISO string (`toLocaleString`), or an em dash when absent/unparseable.
 * The detail-dialog counterpart to {@link relAge}: the runs dialogs render durable,
 * referenced records read long after the fact — when a compact "5m" has lost its anchor — so they pin
 * the full local time. Same em-dash guard shape as {@link relAge}, so an absent/bad time collapses
 * identically across the rail and the dialogs.
 */
export function absTime(iso: string | null): string {
    if (iso === null) return GLYPHS.emDash;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? GLYPHS.emDash : new Date(t).toLocaleString();
}

/**
 * Compact absolute local timestamp (`7/13/26, 10:52 AM`) — the fixed-width rail's absolute
 * vocabulary. A finished run's rail row must carry a workflow name AND an absolute anchor inside
 * ~37 usable cells; {@link absTime}'s seconds-bearing long form pushes that past the rail and
 * soft-wraps mid-token on every row, so the rail trades the seconds for the fit. Detail dialogs
 * (unconstrained width) keep the long form. Same em-dash guard shape as {@link absTime}.
 */
export function absTimeShort(iso: string | null): string {
    if (iso === null) return GLYPHS.emDash;
    const t = Date.parse(iso);
    return Number.isNaN(t) ? GLYPHS.emDash : new Date(t).toLocaleString(undefined, { dateStyle: "short", timeStyle: "short" });
}

/**
 * The themed glyph + color role for a run's status. The single exhaustive `runMark`,
 * shared by the sidebar rail and the runs dialog (both need the identical status→glyph/role mapping).
 * running=warn, completed=success, failed/canceled=error, `partial`=muted. A `never`-typed default breaks the build if the harness enum grows, forcing a new
 * status to be classified rather than silently mis-toned.
 *
 * Homed in this hooks module (not `layout/sidebar.tsx`) beside the other pure, non-JSX sidebar helpers
 * so the runs dialog can share it without importing the JSX layout module.
 */
export function runMark(status: RunStatus): { glyph: string; role: keyof ThemeColors } {
    switch (status) {
        case "running":
            return { glyph: GLYPHS.circleHalf, role: "warning" };
        case "completed":
            return { glyph: GLYPHS.check, role: "success" };
        case "failed":
        case "canceled":
            return { glyph: GLYPHS.cross, role: "error" };
        case "partial":
            return { glyph: GLYPHS.circle, role: "fgMuted" };
        default: {
            const _exhaustive: never = status;
            return { glyph: GLYPHS.circle, role: "fgMuted" };
        }
    }
}

/** A run's short label: the workflow name, else the run id tail. */
export function shortRunName(run: Pick<RunSummary, "workflowName" | "runId">): string {
    return run.workflowName.length > 0 ? run.workflowName : idTail(run.runId);
}

/**
 * A run's display label: its plan's title when there is one, else the run's id tail.
 *
 * The fallback deliberately skips {@link shortRunName}. That returns `workflowName`, which is
 * `"executeAnalysis"` on every row in the ledger and therefore distinguishes nothing — falling back
 * to it would label every unresolvable run identically, which is strictly worse than the id tail
 * the rail has always used for exactly this reason. The readable 3–8-word name the planner wrote
 * lives on the plan, and the server sends it as `planTitle` when there is one.
 */
export function runLabelOf(run: Pick<RunSummary, "planTitle" | "runId">): string {
    return run.planTitle ?? idTail(run.runId);
}

/** A short, human-scannable tail of a uuid (dashes stripped) — the run tag the run-detail dialog + sidebar progress embed show. */
export function idTail(id: string): string {
    return id.replaceAll("-", "").slice(-6);
}

/**
 * The short handle of a session id — `S` plus the first four hex digits of the thread id.
 *
 * It is a LANDMARK, not a discriminator, and the head is why: a thread id is a uuid v7, whose leading
 * digits are the high bits of the mint time, so sessions started within weeks of each other carry the
 * same four. What the handle buys is that one session reads the same on the SESSION chip and on a
 * picker row, so a reader matches the two at a glance. Telling two rows apart is the full id's job,
 * which is why the picker's detail line carries it.
 *
 * Homed beside the other rail formatters rather than in the rail itself, because both surfaces print
 * it. Two surfaces spelling one handle two ways is a difference a reader tries to interpret.
 */
export function shortSessionId(threadId: string): string {
    return `S${GLYPHS.middot}${threadId.replaceAll("-", "").slice(0, 4)}`;
}

/**
 * Map a harness step-execution status onto the design-system run-step state. Pure and
 * exhaustive over {@link StepExecutionStatus} — a `never`-typed default breaks the build if the
 * harness enum grows, so a new status is classified honestly rather than silently mis-bucketed.
 *
 * The five buckets are `done | running | failed | queued | skipped`; the honest mapping of the seven
 * harness statuses:
 *  - `pending` → `queued` — has not run and is still going to.
 *  - `skipped` → `skipped` — never ran and never will, because an upstream step failed or blocked.
 *    Kept distinct from `queued`: folding them made a doomed dependent read as work still ahead,
 *    which is the opposite of what it is. Neither is a success or an error, so both stay muted.
 *  - `running` → `running`, `completed` → `done`, `failed` → `failed` — direct.
 *  - `canceled` → `failed` — a fail-fast sibling stopped mid-flight; a non-success terminal, shown
 *    error-toned to match the sidebar's run-level `canceled`.
 *  - `blocked` → `failed` — an agent-declared blocker; `executeAnalysis` treats it as a failure
 *    (`step_blocked`), so the error tone is the honest signal.
 *
 * Homed here beside {@link runMark} / {@link shortRunName} (the pure, non-JSX run helpers) so both the
 * runs dialog and the sidebar-live refresh loop share the identical status→state mapping without one
 * reaching into the other.
 */
export function stepStateOf(status: StepExecutionStatus): RunStepView["state"] {
    switch (status) {
        case "pending":
            return "queued";
        case "skipped":
            return "skipped";
        case "running":
            return "running";
        case "completed":
            return "done";
        case "failed":
        case "canceled":
        case "blocked":
            return "failed";
        default: {
            const _exhaustive: never = status;
            // Unreachable: the `never` assignment above proves every status is handled. `never` fits the
            // return type on this dead branch — if it ever runs, the harness added a status the switch
            // does not cover, and we surface its raw string rather than crash.
            return _exhaustive;
        }
    }
}

/** How many run rows a refresh pulls. The sidebar renders the newest few; the store holds the head. */
const RUNS_LIMIT = 10;

/** The poll cadence while work is active. */
const POLL_INTERVAL_MS = 5_000;

/**
 * The poll cadence while no work is active. An idle sidebar still polls, because a different client of
 * the same server (a second TUI, a CLI command, a GUI) can start a run, and the server
 * sends no notification of it. This cadence is the bound on how late an idle sidebar shows that work.
 */
const IDLE_POLL_INTERVAL_MS = 15_000;

/**
 * How long a guarded refresh may hold the in-flight guard before the next trigger takes it away.
 *
 * A MULTIPLE of the poll cadence rather than its own constant: the bound is only ever meaningful
 * relative to that cadence — long enough that a merely slow refresh still finishes and writes its
 * snapshots, short enough that a wedged one costs a small number of ticks — and two independent
 * constants would let tuning either one silently invert that relationship. Three ticks is the
 * smallest multiple that reads as "comfortably longer than one poll" rather than "a poll that ran
 * late".
 */
const REFRESH_BOUND_MS = POLL_INTERVAL_MS * 3;

/**
 * Terminal run statuses — a run that reached a final state polling cannot advance. A NON-terminal run
 * (`running`) can still change its ledger row under us, which is exactly what arms the poll.
 * Declared exhaustively over {@link RunStatus} (a full record, not a set literal) so adding a status
 * to the harness enum is a compile error here until it is classified — the arming rule must never
 * silently mis-treat a new status as terminal.
 *
 * Trade-off: a genuinely wedged non-terminal run keeps the poll at the 5s cadence. Accepted
 * — it is bounded, cheap (≤10 rows), and visible; the alternative (guessing wedged-ness) is worse.
 */
/** Whether a run status means the run is finished — i.e. nothing is still writing to its workspace. */
export const RUN_STATUS_TERMINAL: Record<RunStatus, boolean> = {
    running: false,
    completed: true,
    failed: true,
    partial: true,
    canceled: true,
};

/**
 * Whether the runs snapshot should keep the poll at its fast cadence: any run in a non-terminal status, OR an
 * `unavailable` snapshot. Otherwise the poll runs at the idle cadence. This is the sole gate on the cadence — pure
 * so the decision is unit-testable without a reactive root.
 *
 * `unavailable` counts because it is the failed-read degrade: a transient blip mid-run would otherwise drop the
 * poll to the idle cadence, so the section would stay stuck at "unavailable" for up to a slow tick. The fast cadence
 * lets the SAME cheap poll self-heal within 5s of the read succeeding again. A persistent outage keeps that one
 * failing read at 5s — accepted, exactly like a genuinely wedged non-terminal run.
 */
export function hasActiveWork(runsSnap: RunsSnapshot): boolean {
    return runsSnap.kind === "unavailable" || (runsSnap.kind === "loaded" && runsSnap.runs.some((r) => !RUN_STATUS_TERMINAL[r.status]));
}

/**
 * The reads of {@link refreshSidebarData}, injectable so the refresh is unit-testable offline (no
 * server). Production callers omit the argument and get the boot phase and the run
 * endpoints; tests pass fakes whose reads resolve on the test's schedule, so interleaving two rapid
 * refreshes (the staleness guard) and the `error → unavailable` / `null → absent` ladder are
 * exercisable without a server.
 */
export type RefreshOpts = {
    /** Whether the runtime of the server is ready. Real: the boot phase is `ready`. */
    readonly ready: () => boolean;
    /** Read the analysis's newest runs (newest-first, capped). Real: `GET {A}/runs` with `perPage` {@link RUNS_LIMIT}. */
    readonly loadRuns: (analysisId: string) => ResultAsync<RunSummary[], ClientError>;
    /**
     * Read EVERY non-terminal run, uncapped. Real: `GET {A}/runs?active=true`.
     *
     * Separate from {@link loadRuns} because the two answer different questions and only one of them
     * may be windowed. `loadRuns` answers "the newest N" — right for a listing. Live work cannot be
     * windowed at all: ordering by start time and capping drops the OLDEST running run first, which
     * is the long analysis this whole surface exists to keep visible. Ten short runs starting after
     * it would push it off the list, taking its rail block, its panel entry, and its completion
     * notice with it.
     */
    readonly loadActiveRuns: (analysisId: string) => ResultAsync<RunSummary[], ClientError>;
    /**
     * Read one run with its steps, the plan names of the steps, and the usage of each step — fired once
     * per NON-TERMINAL run, never for a terminal one. Real: `GET {A}/run/:runId`.
     */
    readonly loadRun: (analysisId: string, runId: string) => ResultAsync<RunDetail, ClientError>;
};

/**
 * All the active runs in one read. The server caps a page at 200, and the live concurrency of an
 * analysis is far below that.
 */
const ACTIVE_RUNS_PAGE = 200;

const DEFAULT_REFRESH_OPTS: RefreshOpts = {
    ready: () => bootState().phase === "ready",
    loadRuns: (analysisId) => fetchRuns(analysisId, { perPage: RUNS_LIMIT }).map((list: RunList) => list.runs),
    loadActiveRuns: (analysisId) => fetchRuns(analysisId, { active: true, perPage: ACTIVE_RUNS_PAGE }).map((list: RunList) => list.runs),
    loadRun: (analysisId, runId) => fetchRun(analysisId, runId),
};

// Monotonic token identifying the newest refresh. Two rapid analysis swaps interleave their async
// reads, and the older refresh can resolve LAST; without this it would clobber the newer
// snapshots. Each read's post-await re-check drops a superseded refresh — the last refresh STARTED
// wins regardless of which finishes last. Module-private: only refreshSidebarData touches it.
// Mirrors `loadGeneration` in `conversation.ts`.
let refreshGeneration = 0;

/**
 * Reset the runs snapshot to `not_ready`, clear the active-run progress snapshot, and invalidate any in-flight
 * refresh. Used at an analysis swap so the previous analysis's RUNS / progress embed never render (nor get
 * dialog-snapshotted) during the swap's one-round-trip refresh window, and by the test reset hook.
 */
function resetSnapshots(): void {
    refreshGeneration += 1;
    setRuns({ kind: "not_ready" });
    setActiveRun(new Map());
    setLocalFilesWorkSignal(false);
}

/**
 * Repopulate the runs snapshot (and the active-run progress map) for `analysisId` from the local server.
 * No-ops to `not_ready` and clears the progress map when the runtime is not ready — the sidebar renders a
 * muted placeholder and no request goes out (the no-op guard). Every write is a fresh object so Solid always
 * reconciles.
 *
 * The RUNS section is the merge of an uncapped non-terminal read (what is live) and a newest-N window
 * (what to list); either failing degrades to the other, and only both failing yields `unavailable`.
 * Every non-terminal run in the merge then gets a run read and publishes an {@link activeRunProgress}
 * entry keyed by its run id — so a terminal-only analysis fires NO run read and stays at zero step
 * reads. One run's failed read carries that run's previous entry forward, marked `stale`, and cannot
 * affect any other run's entry.
 *
 * The figures ride the same reads: each listed run's totals on its row, and each active run's step totals on its steps. A figure the server could not read is
 * absent, and the entity it decorates still renders.
 *
 * Staleness: the refresh claims a {@link refreshGeneration} token at entry and re-checks it after
 * every await; a refresh superseded by a newer swap silently drops rather than writing stale rows.
 */
export async function refreshSidebarData(analysisId: string, opts: RefreshOpts = DEFAULT_REFRESH_OPTS): Promise<void> {
    // Bump BEFORE the ready guard so even the not_ready path invalidates any in-flight older refresh
    // — a swap to an unbooted scope must not later be overwritten by a slow read from the prior scope.
    const myRefresh = ++refreshGeneration;
    if (!opts.ready()) {
        setRuns({ kind: "not_ready" });
        setActiveRun(new Map());
        return;
    }

    // Two awaited-inline reads, kept serial where the fan-out below is not: these are O(1) in the run count, and
    // re-checking the generation token after EACH await lets a superseded refresh drop at the first opportunity.
    const runsRes = await opts.loadRuns(analysisId);
    if (myRefresh !== refreshGeneration) return;
    const activeRes = await opts.loadActiveRuns(analysisId);
    if (myRefresh !== refreshGeneration) return;

    // The two run reads answer different questions, and the section survives EITHER failing.
    //   - the uncapped non-terminal read is the AUTHORITY on what is live;
    //   - the newest-N window decides only what the RUNS section LISTS.
    // Merged active-first, then the window's rows minus anything already present, so a long-running
    // analysis that has fallen off the window is still both listed and tracked. Each read degrades to
    // the other's view rather than blanking the section — a read that adds coverage must never take
    // coverage away, and that has to hold in BOTH directions: dropping a successful active read
    // because the mere listing blipped would cost the rail block, the panel entry, AND the completion
    // announcement (which returns early unless the snapshot is `loaded`) for a run known to be live.
    // Only when BOTH reads fail is there nothing to show.
    const live = activeRes.unwrapOr(null);
    const listed = runsRes.unwrapOr(null);
    if (live === null && listed === null) {
        // A failed runs read is a transient degrade that itself re-arms the poll (`hasActiveWork`). Keep
        // any existing progress entries so a blip does not flash the whole section away and back.
        setRuns({ kind: "unavailable" });
        return;
    }
    const seen = new Set((live ?? []).map((r) => r.runId));
    const merged = [...(live ?? []), ...(listed ?? []).filter((r) => !seen.has(r.runId))];
    setRuns({ kind: "loaded", analysisId, runs: merged });

    // EVERY non-terminal run publishes a progress entry, keyed by its run id. A terminal run (or no
    // runs at all) publishes none, and only a non-terminal run fires a run read — so an idle
    // analysis still issues zero step reads, the property the poll's arming condition depends on.
    const active = merged.filter((r) => !RUN_STATUS_TERMINAL[r.status]);
    if (active.length === 0) {
        setActiveRun(new Map());
        return;
    }

    // CONCURRENT, not sequential. Each run's read is independent of every other's, and the set is
    // bounded by the live concurrency of the analysis. `.match` rather than handing the `ResultAsync`
    // straight to `Promise.all`: it consumes the Result into a plain promise, which is what keeps the
    // `must-use-result` lint satisfied.
    //
    // A run whose read blipped resolves to `null` and is simply absent from `fresh`; the assembly
    // below carries its previous entry forward, so the bounded poll self-heals without blinking a
    // genuinely running run away. Keying by run id is what makes that safe: one run's steps can never
    // show under another's row.
    const runReads = await Promise.all(
        active.map((run) =>
            opts.loadRun(analysisId, run.runId).match(
                (detail) => detail,
                () => null,
            ),
        ),
    );
    if (myRefresh !== refreshGeneration) return;

    // Built here rather than inside the setter because a run whose read blipped must be carried
    // forward from the PREVIOUS map — and reading that signal here would both track reactivity
    // nothing wants and pin the value to loop-entry rather than write time.
    const fresh = new Map<string, ActiveRunProgress>();
    for (const detail of runReads) {
        if (!detail) continue;
        const steps: RunStepView[] = detail.steps.map((step) => {
            // Written once, here, rather than handed down as quantities: the block renders what it is
            // given, and `""` (nothing reported) collapses to an absent field so a step whose
            // providers reported nothing carries no figure instead of a zeroed one.
            const figure = formatTokenFigure(step.usage ?? {});
            return {
                // The plan's human phrase for the step, falling back to the slug the ledger keys on. This
                // is what answers "what is being worked on" in words: the step row itself carries only
                // `T{track}S{step}`.
                label: step.name ?? step.stepId,
                state: stepStateOf(step.status),
                startedAt: step.startedAt,
                agent: step.agentId,
                blockedReason: step.blockedReason,
                attempts: step.attempts,
                usageFigure: figure === "" ? undefined : figure,
            };
        });
        fresh.set(detail.runId, {
            runId: detail.runId,
            name: runLabelOf(detail),
            tag: idTail(detail.runId),
            startedAt: detail.startedAt,
            done: steps.filter((s) => s.state === "done").length,
            total: steps.length,
            steps,
            stale: false,
        });
    }

    setActiveRun((prev) => {
        // Assembled in `active` order — the runs read's newest-first order — NOT in the order the
        // reads happened to succeed. Map iteration order is what every consumer reads as run order:
        // the rail's blocks, and the panel's position indicator and implicit focus. Appending
        // carried-forward entries instead would let a transient blip on one run reorder the whole
        // set, silently swapping which run the panel shows.
        const next = new Map<string, ActiveRunProgress>();
        for (const run of active) {
            const read = fresh.get(run.runId);
            if (read) {
                next.set(run.runId, read);
                continue;
            }
            const kept = prev.get(run.runId);
            if (!kept) continue;
            // Re-stamped on the FRESH → STALE edge only. The entry's CONTENT is the last known state,
            // but its freshness is a property of THIS refresh, so a run that read cleanly last tick
            // must stop advertising itself as fresh. An already-stale entry is carried by IDENTITY
            // instead: it asserts the same fact, and minting an equal-but-new object would re-fire
            // every consumer memoized on it for a value that cannot have changed.
            next.set(run.runId, kept.stale ? kept : { ...kept, stale: true });
        }
        return next;
    });
}

/**
 * Injectable edges so {@link watchSidebarData}'s trigger + arming logic is unit-testable offline —
 * mirrors the seam pattern the boot store (`BootDriver`) and send path use. Production callers omit
 * the argument. `arm` wraps `setInterval`/`clearInterval` into a single arm→disarm closure so a test
 * can capture the tick callback and drive it deterministically (no fake global clock), and assert the
 * disarm fires when work goes terminal or the watcher tears down.
 */
export type WatchSeams = {
    /** Repopulate the snapshots for an analysis. Real: {@link refreshSidebarData}. */
    readonly refresh: (analysisId: string) => Promise<void>;
    /**
     * Probe the server one time, and keep the boot store true to it. Gives `true` when the server that the
     * store saw ready still answers. Real: {@link checkServer}.
     */
    readonly checkServer: () => Promise<boolean>;
    /** Read the row of the open thread for the rail. Real: {@link pollOpenThread}. */
    readonly pollThread: (analysisId: string, threadId: string) => Promise<void>;
    /**
     * Read the paused work of the analysis, for the sidebar marks and the palette command. The stream of the open
     * thread docks the pause prompt of its turn. Real: {@link refreshPausedWork}.
     */
    readonly pollPaused: (analysisId: string) => Promise<void>;
    /**
     * Read the pending asks of the analysis, and dock each one that the ask queue does not hold, for example the ask
     * of a run step, which no turn streams. Real: {@link refreshPolledAsks}.
     */
    readonly pollAsks: (analysisId: string) => Promise<void>;
    /** Arm a repeating timer; returns its disarm. Real: `runEvery`. */
    readonly arm: (fn: () => void, ms: number) => () => void;
};

const realWatchSeams: WatchSeams = {
    refresh: refreshSidebarData,
    checkServer: () => checkServer(),
    pollThread: (analysisId, threadId) => pollOpenThread(analysisId, threadId),
    pollPaused: async (analysisId) => {
        await refreshPausedWork(analysisId);
    },
    pollAsks: (analysisId) => refreshPolledAsks(analysisId),
    arm: (fn, ms) => runEvery(ms, fn),
};

const [pollTick, setPollTick] = createSignal(0);
/**
 * The count of the poll ticks that found the server. The USAGE section reads the usage of the session again
 * at each one, thus the figure of a turn of a different client shows at the next tick, and each tick reads it
 * one time. Read in a tracking scope.
 */
export const pollTicks = pollTick;

/**
 * Wire the sidebar's live-data lifecycle. Call once from `App` (inside its reactive root). Three
 * triggers, each an effect over the module's reactive sources:
 *
 *  1. **ready / analysis swap** — refresh when boot reaches `ready` and an analysis is open, and
 *     again whenever the open analysis changes.
 *  2. **turn completion** — refresh on the `busy → idle` down-edge of {@link chatStatus}, so a run
 *     the agent launched during the turn is reflected without user action. `refresh` itself
 *     no-ops when the runtime is not ready, so this needs no boot guard of its own.
 *  3. **bounded poll** — one interval, armed while an analysis is open: at {@link POLL_INTERVAL_MS}
 *     while {@link hasActiveWork} holds, else at
 *     {@link IDLE_POLL_INTERVAL_MS}. It is torn down when the analysis closes or the watcher unmounts.
 *     The analysis and the cadence are MEMOS, so the interval is not re-armed on every snapshot identity
 *     change (each refresh mints fresh snapshot objects) — it re-arms only when the cadence or the
 *     analysis actually changes, which keeps each cadence steady.
 *
 * The poll ticks share one in-flight guard so they never overlap themselves, and that guard is bounded
 * by {@link REFRESH_BOUND_MS} so a refresh that cannot finish can never disable the ones after it.
 *
 * The stream of the open thread carries its turns. This poll is how the TUI sees the rest of what a different
 * client changes: a tick refreshes the ledger, probes the server, and, when the server that the boot store saw
 * ready answers, reads the scope of the analysis, the usage of the session ({@link pollTicks}), the row of the
 * open thread, the paused work of the analysis, and the pending asks of the analysis. A
 * change shows at the latest one idle tick later. A caller that learns of a new run, for example from a
 * run card of the turn, calls {@link refreshSidebarData} itself.
 */
export function watchSidebarData(workspace: Workspace, seams: WatchSeams = realWatchSeams): void {
    // Trigger 1 — ready + analysis (and analysis swap). On a genuine swap the two snapshots still hold
    // the PREVIOUS analysis's ledger data, and the refresh below is a full ledger round-trip — so
    // without a synchronous reset the old analysis's RUNS (and any dialog snapshot of
    // them) would render for that whole window. Reset both to not_ready together BEFORE the refresh; the
    // refresh then repopulates for the new analysis (its generation token drops any prior in-flight read).
    let prevAnalysisId: string | null = null;
    createEffect(() => {
        const phase = bootState().phase;
        const analysisId = workspace.analysis?.id ?? null;
        if (phase !== "ready" || analysisId === null) {
            prevAnalysisId = analysisId;
            return;
        }
        // Reset only on a genuine swap between two open analyses — the first ready edge finds the
        // snapshots already not_ready, so a reset there would be a redundant same-value write.
        if (prevAnalysisId !== null && prevAnalysisId !== analysisId) resetSnapshots();
        prevAnalysisId = analysisId;
        void seams.refresh(analysisId);
    });

    // Trigger 1b — the paused work at the open of an analysis, for the sidebar marks at the open, not one poll tick later.
    createEffect(() => {
        const phase = bootState().phase;
        const analysisId = workspace.analysis?.id ?? null;
        if (phase !== "ready" || analysisId === null) return;
        void seams.pollPaused(analysisId);
    });

    // Trigger 1c — the pending asks at the open of an analysis. The ask of a run step docks at the open, not one
    // poll tick later, and an ask of the analysis that the user left leaves the queue.
    createEffect(() => {
        const phase = bootState().phase;
        const analysisId = workspace.analysis?.id ?? null;
        if (phase !== "ready" || analysisId === null) return;
        void seams.pollAsks(analysisId);
    });

    // Trigger 2 — the busy→idle down-edge. `prev` is closure-local per watcher invocation; seeded to
    // the current status so the effect's initial (synchronous) run never fires a false edge.
    let prev: ChatStatus = chatStatus();
    createEffect(() => {
        const status = chatStatus();
        const analysisId = workspace.analysis?.id;
        if (prev === "busy" && status === "idle" && analysisId) void seams.refresh(analysisId);
        prev = status;
    });

    // Trigger 3 — the bounded poll. `disarm` is the live interval's teardown (null when no analysis is open).
    let disarm: (() => void) | null = null;
    const teardown = (): void => {
        if (disarm) {
            disarm();
            disarm = null;
        }
    };
    const pollAnalysisId = createMemo<string | null>(() => workspace.analysis?.id ?? null);
    const pollMs = createMemo<number>(() => (hasActiveWork(runsSnapshot()) || localFilesWork() ? POLL_INTERVAL_MS : IDLE_POLL_INTERVAL_MS));
    // A tick fired while the previous refresh is still awaiting the server is DROPPED, not queued.
    // `refreshSidebarData` claims the generation token at entry, so a newer refresh CANCELS an older
    // one — without this guard, reads slower than the interval would leave every tick superseded by
    // the next and the store would never receive a write at all. That failure is self-sustaining: an
    // `unavailable` snapshot is itself an arming condition (`hasActiveWork`), so a struggling server
    // would be re-queried every 5s behind a permanently frozen section. Skipping degrades cadence
    // instead. Only the POLL skips: lifecycle edges carry new information and must supersede.
    //
    // The claim is a TIMESTAMPED token, not a boolean, because the guard must be bounded: a read that
    // never settles would hold a boolean for the process lifetime, and that one stall would silently
    // freeze every live surface at its last value — with no error anywhere, and indistinguishable from
    // a run that stopped progressing.
    let inFlight: { readonly startedAt: number } | null = null;

    /**
     * The reads of a tick beside the ledger. They wait for the probe: a server that does not answer gets no
     * more requests, and a server that answers again first brings the boot store back to ready.
     */
    async function readShared(analysisId: string): Promise<void> {
        if (!(await seams.checkServer())) return;
        // The probe was an await: an analysis swap in that time re-armed the poll for the new analysis.
        if (workspace.analysis?.id !== analysisId) return;
        // Awaited at the end, also when a read before it fails, thus the read of the scope stays under the
        // in-flight guard: a scope read that the server answers slowly, for example the search for a missing
        // anchor folder, holds the next tick.
        const scope = workspace.refreshScope();
        try {
            setPollTick((n) => n + 1);
            const threadId = workspace.sessionId;
            if (threadId !== null) await seams.pollThread(analysisId, threadId);
            await Promise.all([seams.pollPaused(analysisId), seams.pollAsks(analysisId)]);
        } finally {
            await scope.catch((e: unknown) => getLogger("chat").warn({ err: e, analysisId }, "the scope read of a sidebar tick failed"));
        }
    }

    /**
     * Run one tick under the in-flight guard, abandoning a claim that has outlived
     * {@link REFRESH_BOUND_MS}. The ledger refresh starts at once, beside the reads that wait for the probe.
     *
     * Abandonment is resolved HERE, when the next trigger asks for the guard, rather than by a timer
     * armed alongside each refresh: the guard only matters when something wants it, so the moment of
     * asking is the moment the answer is needed, and there is no per-refresh handle to cancel on
     * teardown. Nothing is published on abandonment — the previous snapshots stand, and the abandoned
     * refresh, if it ever settles, is dropped by the generation token the replacement has already
     * bumped.
     */
    function guardedRefresh(analysisId: string): void {
        const at = Date.now();
        const held = inFlight;
        if (held !== null) {
            if (at - held.startedAt < REFRESH_BOUND_MS) return;
            getLogger("chat").warn(
                { analysisId, elapsedMs: at - held.startedAt, boundMs: REFRESH_BOUND_MS },
                "sidebar refresh exceeded its bound; abandoning it so live surfaces resume updating",
            );
        }
        const claim = { startedAt: at };
        inFlight = claim;
        // Cleared by IDENTITY: an abandoned refresh can still settle long after its replacement
        // claimed the guard, and a bare `inFlight = null` there would release a claim it does not own.
        void Promise.all([seams.refresh(analysisId), readShared(analysisId)])
            .catch((e: unknown) => getLogger("chat").warn({ err: e, analysisId }, "a sidebar tick failed"))
            .finally(() => {
                if (inFlight === claim) inFlight = null;
            });
    }

    createEffect(() => {
        const analysisId = pollAnalysisId();
        const ms = pollMs();
        teardown();
        if (analysisId === null) return;
        disarm = seams.arm(() => guardedRefresh(analysisId), ms);
    });
    onCleanup(teardown);
}

/**
 * Test hook: reset both snapshots to `not_ready`, clear the active-run progress snapshot, and invalidate any
 * in-flight refresh. Test-only — mirrors `__resetBootForTest`.
 */
export function __resetSidebarLiveForTest(): void {
    resetSnapshots();
    setPollTick(0);
}

/** Test hook: advance the poll tick counter to drive poll-reactive detail panes in unit tests. */
export function __setPollTicksForTest(value: number): void {
    setPollTick(value);
}
