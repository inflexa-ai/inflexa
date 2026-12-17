import { setTimeout as wait } from "node:timers/promises";
import { createEffect, createSignal, onCleanup } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { ThreadSummary } from "../../api/conversation.ts";
import type { ClientError } from "../../client/api.ts";
import { fetchConversation, fetchThread } from "../../client/conversation.ts";
import type { Workspace } from "../contexts/workspace.ts";
import type { Notice } from "../theme.ts";
import { bootState } from "./boot.ts";
import { notify } from "./notice.ts";
import { chatStatus, type ChatStatus } from "./status.ts";

// The open chat's conversation thread — resolution plus the row's metadata — held here (not inside
// `app.tsx` / `layout/sidebar.tsx`) so the holder is decoupled from its renderers, the same split as
// `boot.ts` / `sidebar_live.ts`. The server reads the threads from Postgres, which is reachable only
// once its boot reaches `ready`, so both jobs live behind that edge: `watchOpenThread` binds a thread
// id into the workspace scope the moment the server is ready, and keeps a snapshot of that thread's
// row for the sidebar's SESSION section. One chat screen is mounted at a time, so a module
// singleton is correct; the snapshot is the only reactive cell (the generation token, the
// in-flight-resolution marker, and the id the snapshot describes are plain infrastructure, nothing
// reacts to them).

/**
 * The conversation a report child was spawned from, as the loaded snapshot carries it.
 *
 * The id rides beside the title so a consumer names the row it is describing rather than a bare
 * string, and so a surface that acts on the parent needs no second read. The title is nullable for
 * the reason the child's own is: pg seeds a title from the first user message, so a parent can
 * legitimately predate one.
 */
export type ThreadParent = { readonly threadId: string; readonly title: string | null };

/**
 * The SESSION rail's render input for the open thread:
 * - `unresolved` — no thread is bound yet (pre-`ready`, or the ready-edge resolution is in flight);
 * - `unavailable` — the row read failed (a `DbError`; never a crash);
 * - `absent` — a thread id is bound but has no row: a freshly minted identity whose row the first
 *   turn creates (`prepareChatTurn`), or a thread deleted out from under us;
 * - `loaded` — the live row, carrying the pg-owned title and timestamps, plus the parent conversation
 *   when the row is a report child whose parent read landed (see {@link refreshOpenThread}).
 */
export type ThreadSnapshot =
    { kind: "unresolved" } | { kind: "unavailable" } | { kind: "absent" } | { kind: "loaded"; thread: ThreadSummary; parent?: ThreadParent };

const [threadState, setThreadState] = createSignal<ThreadSnapshot>({ kind: "unresolved" });

// Which thread the CURRENT snapshot describes. A refresh for a DIFFERENT id must blank the rail
// synchronously: the row read is a full server round-trip, and until it lands the snapshot still
// holds the thread the user just swapped (or deleted) away from — so the SESSION section would keep
// painting the previous conversation's title for that whole window. A refresh for the SAME id must
// NOT blank it: a rename poke or a post-turn re-read would otherwise flash the placeholder over a
// row that is still correct. Plain infrastructure, not a reactive cell — only the refresh reads it.
let snapshotThreadId: string | null = null;

/** The open thread's row snapshot — read in a tracking scope to repaint on a bind/rename/refresh. */
export const openThread = threadState;

/**
 * How thread resolution and the metadata read reach the server. Tests replace each one, so both run
 * offline. Production callers omit the argument.
 */
export type ThreadOpts = {
    /** True when the server runtime is ready to read the threads. Real: the boot phase is `ready`. */
    readonly ready: () => boolean;
    /**
     * Resolve the single canonical live conversation thread of an analysis (`GET {A}/conversation`).
     * The server creates the thread row when none exists yet; the client never mints a thread id.
     */
    readonly resolveConversation: (analysisId: string) => ResultAsync<ThreadSummary, ClientError>;
    /**
     * One thread's row, or `null` when absent/archived. The refresh reads the bound thread through it,
     * and then the parent of a report child through the same call. Real: {@link fetchThread}.
     */
    readonly getThread: (analysisId: string, threadId: string) => ResultAsync<ThreadSummary | null, ClientError>;
    /** Raise a transient toast. Real: {@link notify}. Injected so the degrade path is observable. */
    readonly notify: (notice: Notice) => void;
    /** Delay before retrying a failed conversation lookup (default 2000 ms). */
    readonly retryDelayMs?: number;
};

/**
 * The production {@link ThreadOpts}.
 */
export const DEFAULT_THREAD_OPTS: ThreadOpts = {
    ready: () => bootState().phase === "ready",
    resolveConversation: (analysisId) => fetchConversation(analysisId),
    getThread: (analysisId, threadId) => fetchThread(analysisId, threadId),
    notify,
};

/**
 * Resolve the single canonical conversation thread for an analysis from the local server.
 *
 * Returns `null` when the server is not ready or when the lookup fails: the server owns thread
 * identity, so the client never mints a local UUIDv7.
 */
export async function resolveThreadId(analysisId: string, opts: ThreadOpts = DEFAULT_THREAD_OPTS): Promise<string | null> {
    if (!opts.ready()) return null;
    return (await opts.resolveConversation(analysisId)).match(
        (thread) => thread.id,
        () => {
            opts.notify({ kind: "warn", text: "Could not open this analysis's conversation." });
            return null;
        },
    );
}

// Monotonic token ordering every asynchronous write to the snapshot. A rapid session swap (or a
// rename poke landing beside one) interleaves its row reads and the older can resolve LAST; each read
// re-checks the token after its await so the newest refresh STARTED wins. Mirrors `refreshGeneration`
// in `sidebar_live.ts`.
let metadataGeneration = 0;

/**
 * Re-read the bound thread's row into the {@link openThread} snapshot. A `null` analysis or thread (or a
 * server that is not ready) resets it to `unresolved` — the sidebar's placeholder — and issues no query.
 *
 * A read for a thread the snapshot does not already describe resets it to `unresolved` SYNCHRONOUSLY,
 * before the query, so a swap never paints the previous conversation's title across the round-trip;
 * a read for the same thread leaves the snapshot standing, so a rename poke or a post-turn re-read
 * never blinks a correct row away.
 *
 * A loaded REPORT child costs one further row read: its parent conversation, so a surface naming the
 * open session can name what it reports on. The loaded row is published BEFORE that read, and the
 * parent lands on a second write, so a slow parent read gives a titleless report line rather than
 * holding the whole rail across a second round trip. A re-read for the same thread carries the parent
 * it already resolved into that first write, for the reason it leaves the row standing: only the
 * FIRST read of a thread has nothing to show across the round trip. Both writes sit under the same
 * generation token, so a swap mid-read discards the parent exactly as it discards the row. A failed or
 * absent parent read writes nothing further and leaves the field empty: a parent can be archived, or
 * another instance can move it, and absence there is a normal condition rather than a fault of this
 * read.
 *
 * Called by {@link watchOpenThread} on every bind/boot/turn edge, and directly by the rename command,
 * whose write changes the row without changing the bound id (so no reactive edge would fire).
 */
export async function refreshOpenThread(analysisId: string | null, threadId: string | null, opts: ThreadOpts = DEFAULT_THREAD_OPTS): Promise<void> {
    // Bump BEFORE the guards so even the unresolved path invalidates an in-flight older read — a swap
    // to an unbound scope must not later be overwritten by a slow read from the previous one.
    const mine = ++metadataGeneration;
    if (!opts.ready() || analysisId === null || threadId === null) {
        snapshotThreadId = null;
        setThreadState({ kind: "unresolved" });
        return;
    }
    if (snapshotThreadId !== threadId) {
        snapshotThreadId = threadId;
        setThreadState({ kind: "unresolved" });
    }
    const res = await opts.getThread(analysisId, threadId);
    if (mine !== metadataGeneration) return;
    // What the snapshot already knows about this thread's parent. A re-read for the SAME thread — the
    // rename poke, the post-turn refresh — resolves that same parent again, so publishing the row
    // without it would blank the rail's context line for the whole second round trip, on every turn.
    // That is the blink the same-id rule above exists to prevent, applied to the other half of the
    // snapshot. It carries only while the fresh row still names the same parent, so a link that moved
    // is never described by the conversation it left.
    const held = threadState();
    const knownParent = held.kind === "loaded" && held.thread.id === threadId ? held.parent : undefined;
    const loaded = res.match(
        (thread) => {
            if (thread === null) {
                setThreadState({ kind: "absent" });
                return null;
            }
            const carried = thread.threadType === "report" && knownParent?.threadId === thread.parentThreadId ? knownParent : undefined;
            setThreadState({ kind: "loaded", thread, parent: carried });
            return thread;
        },
        (): ThreadSummary | null => {
            setThreadState({ kind: "unavailable" });
            return null;
        },
    );
    // The store pairs a parent link with a spawn point and writes both only on a spawned thread, so a
    // conversation — and a report row whose link is gone — issues no second query at all.
    const parentId = loaded?.threadType === "report" ? loaded.parentThreadId : undefined;
    if (loaded === null || parentId === undefined) return;
    const parent = await opts.getThread(analysisId, parentId);
    if (mine !== metadataGeneration) return;
    parent.match(
        (row) => {
            if (row !== null) setThreadState({ kind: "loaded", thread: loaded, parent: { threadId: row.id, title: row.title ?? null } });
        },
        () => {},
    );
}

/**
 * Apply a row of the open thread that the poll read: a title that a different client gave, or the row that the
 * first turn of a different client made on a new conversation. Writes only when the snapshot describes this
 * thread and the row moved, thus the rail does not mount again at each tick. A row of a different thread, or a
 * snapshot whose own read is in flight (`unresolved`), gets nothing. A report row keeps the parent that the
 * snapshot already resolved, as {@link refreshOpenThread} does.
 */
export function publishThreadRow(threadId: string, row: ThreadSummary | null): void {
    const held = threadState();
    if (snapshotThreadId !== threadId || held.kind === "unresolved") return;
    if (row === null) {
        if (held.kind !== "absent") setThreadState({ kind: "absent" });
        return;
    }
    if (held.kind === "loaded" && held.thread.updatedAt === row.updatedAt && held.thread.title === row.title) return;
    const knownParent = held.kind === "loaded" && held.thread.id === threadId ? held.parent : undefined;
    const carried = row.threadType === "report" && knownParent?.threadId === row.parentThreadId ? knownParent : undefined;
    setThreadState({ kind: "loaded", thread: row, parent: carried });
}

// The analysis whose ready-edge resolution is in flight, so a repaint or boot flap between the effect
// firing and its lookup resolving cannot start a second one — two requests would race and waste work.
// Cleared only by the resolution that OWNS it (see `clearResolutionOf`).
let resolvingForAnalysisId: string | null = null;
function clearResolutionOf(analysisId: string): void {
    if (resolvingForAnalysisId === analysisId) resolvingForAnalysisId = null;
}

/**
 * Wire the open thread's lifecycle. Call once from `App` (inside its reactive root). Two effects over
 * the boot phase and the workspace scope:
 *
 *  1. **bind at the ready edge** — when boot is `ready`, an analysis is open, and no thread is bound,
 *     resolve one ({@link resolveThreadId}) and write it into the scope through `openSession`, the
 *     single scope write path. Skipped the moment a thread is bound, so an in-place swap that resolved
 *     its own thread (the palette's analysis/session commands) is never re-resolved on top of.
 *  2. **track the row** — re-read the bound thread's row whenever the bound id or the boot phase
 *     changes, so the sidebar's SESSION section shows the pg title and age of whatever is open.
 *  3. **re-read after a turn** — re-read the bound thread's row on the `busy → idle` down-edge of
 *     {@link chatStatus}. The FIRST turn is what creates that row (and seeds its title from the
 *     message), and it does so under an unchanged bound id and boot phase — no edge above would fire,
 *     so without this the rail would read "new conversation" for the rest of the session. Every later
 *     turn rides the same edge, which is also what keeps the title and activity stamp current.
 */
export function watchOpenThread(workspace: Workspace, opts: ThreadOpts = DEFAULT_THREAD_OPTS): void {
    const [bindRetryTick, setBindRetryTick] = createSignal(0);
    // Scoped to the watcher root (not the inner effect) so a boot flap while a lookup is in flight
    // never aborts the retry timer and strands the chat disconnected.
    const watcherController = new AbortController();
    let retryTimerController: AbortController | null = null;
    const cancelRetryTimer = (): void => {
        retryTimerController?.abort();
        retryTimerController = null;
    };
    const scheduleRetry = (analysisId: string): void => {
        if (watcherController.signal.aborted) return;
        const open = workspace.analysis;
        if (!open || open.id !== analysisId || workspace.sessionId !== null) return;
        cancelRetryTimer();
        const timer = new AbortController();
        retryTimerController = timer;
        const delayMs = opts.retryDelayMs ?? 2000;
        void wait(delayMs, undefined, { signal: timer.signal }).then(
            () => {
                if (watcherController.signal.aborted || timer.signal.aborted) return;
                retryTimerController = null;
                const current = workspace.analysis;
                if (current && current.id === analysisId && workspace.sessionId === null) {
                    setBindRetryTick((n) => n + 1);
                }
            },
            () => undefined,
        );
    };
    onCleanup(() => {
        watcherController.abort();
        cancelRetryTimer();
        const open = workspace.analysis;
        if (open) clearResolutionOf(open.id);
    });

    createEffect(() => {
        bindRetryTick();
        const phase = bootState().phase;
        const analysis = workspace.analysis;
        const bound = workspace.sessionId;
        if (phase !== "ready" || !analysis || bound !== null) {
            if (bound !== null || !analysis) cancelRetryTimer();
            return;
        }
        const analysisId = analysis.id;
        if (resolvingForAnalysisId === analysisId) return;
        cancelRetryTimer();
        resolvingForAnalysisId = analysisId;
        void resolveThreadId(analysisId, opts).then(
            (resolved) => {
                clearResolutionOf(analysisId);
                if (watcherController.signal.aborted) return;
                if (resolved === null) {
                    scheduleRetry(analysisId);
                    return;
                }
                const open = workspace.analysis;
                if (!open || open.id !== analysisId || workspace.sessionId !== null) return;
                workspace.openSession(resolved, workspace.workingDir, open);
            },
            () => {
                clearResolutionOf(analysisId);
                if (watcherController.signal.aborted) return;
                scheduleRetry(analysisId);
            },
        );
    });

    createEffect(() => {
        const phase = bootState().phase;
        const analysisId = workspace.analysis?.id ?? null;
        const bound = workspace.sessionId;
        // Pre-`ready` the server cannot read the row, so collapse to the placeholder rather than
        // showing a bound id's stale metadata from a previous boot.
        void refreshOpenThread(analysisId, phase === "ready" ? bound : null, opts);
    });

    // The turn-completion down-edge. `prev` is closure-local per watcher invocation; seeded to the
    // current status so the effect's initial (synchronous) run never fires a false edge. Mirrors the
    // sidebar's ledger refresh, which hangs off the same edge for the same reason: a turn writes rows
    // nothing in the scope observes.
    //
    // Leaving `busy` at all is the edge, not reaching `idle`. A turn's thread row and its title are
    // created up front, before the agent runs, so a turn that fails afterwards has still written
    // exactly what this refresh exists to collect — and it settles on `error`, not `idle`. Keying on
    // `idle` would leave the rail reading "new conversation" for the rest of the session whenever a
    // chat's FIRST turn was the one that failed.
    let prev: ChatStatus = chatStatus();
    createEffect(() => {
        const status = chatStatus();
        const bound = workspace.sessionId;
        if (prev === "busy" && status !== "busy" && bound !== null) void refreshOpenThread(workspace.analysis?.id ?? null, bound, opts);
        prev = status;
    });
}

/** Test hook: drop the open-thread snapshot and any in-flight resolution/read. Test-only. */
export function __resetOpenThreadForTest(): void {
    metadataGeneration += 1;
    resolvingForAnalysisId = null;
    snapshotThreadId = null;
    setThreadState({ kind: "unresolved" });
}
