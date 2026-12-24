import { afterEach, describe, expect, setSystemTime, test } from "bun:test";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { createRoot } from "solid-js";
import { createStore } from "solid-js/store";

// Side-effect import: installs `Date.relativeAge` via the same central loader the app boots with.
import "../../../extensions/index.ts";
import type { AnalysisView } from "../../../api/analyses.ts";
import type { ProjectView } from "../../../api/projects.ts";
import type { RunDetail, RunStepSummary, RunSummary, StepExecutionStatus } from "../../../api/runs.ts";
import type { UsageTotals } from "../../../api/usage.ts";
import { toAnalysis } from "../../../client/analyses.ts";
import type { ClientError } from "../../../client/api.ts";
import { GLYPHS } from "../../../lib/design_system.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis, buildWorkspace } from "../../../test_support/builders.ts";
import { createWorkspace, type Workspace } from "../../contexts/workspace.ts";
import { __resetBootForTest, __setBootStateForTest } from "../boot.ts";
import { setChatStatus } from "../status.ts";
import {
    __resetSidebarLiveForTest,
    activeRunProgress,
    hasActiveWork,
    idTail,
    refreshSidebarData,
    RUN_STATUS_TERMINAL,
    runsSnapshot,
    setLocalFilesWork,
    watchSidebarData,
    type RefreshOpts,
} from "../sidebar_live.ts";
import { present } from "../../../lib/present.ts";

const PROJECT_VIEW: ProjectView = {
    id: "p1",
    createdAt: "2026-10-01T00:00:00.000Z",
    updatedAt: "2026-10-01T00:00:00.000Z",
    name: "Liver",
    description: null,
    tags: [],
    anchorId: null,
};

afterEach(() => {
    __resetSidebarLiveForTest();
    __resetBootForTest();
    setChatStatus("idle");
});

/** The options of {@link watchSidebarData}: its refresh and its timer. */
type WatchOpts = NonNullable<Parameters<typeof watchSidebarData>[1]>;

/** The client error of a failed read: the server answered 500. */
const serverErr: ClientError = { type: "http", status: 500, body: { error: "internal_error", message: "The server failed to handle the request." } };

/** A run in the wire shape of `GET {A}/runs`. */
function runRow(over: Partial<RunSummary> = {}): RunSummary {
    const runId = over.runId ?? "run-1";
    return {
        runId,
        threadId: null,
        planId: null,
        workflowName: "executeAnalysis",
        workflowId: runId,
        status: "completed",
        startedAt: "2026-07-08T00:00:00.000Z",
        completedAt: null,
        error: null,
        ...over,
    };
}

/** A minimal step of a run detail keyed by id + status — the refresh maps steps → step views via `stepStateOf`. */
function stepRow(stepId: string, status: StepExecutionStatus, over: Partial<RunStepSummary> = {}): RunStepSummary {
    return { stepId, agentId: "agent", status, startedAt: null, completedAt: null, durationMs: null, error: null, attempts: 1, blockedReason: null, ...over };
}

/** The `GET {A}/run/:runId` body of `run`, with its steps. */
function detailOf(run: RunSummary, steps: RunStepSummary[], unattributedUsage: UsageTotals | null = null): RunDetail {
    return { ...run, steps, plan: null, unattributedUsage, personMessages: [] };
}

/** Build refresh options whose reads resolve immediately with the given data. Steps default to empty. */
function opts(runs: RunSummary[], ready: () => boolean = () => true, steps: RunStepSummary[] = []): RefreshOpts {
    return {
        ready,
        loadRuns: () => okAsync(runs),
        // Derived from the same rows, filtered to the non-terminal ones — what the real `active=true`
        // read returns. Echoing the whole list would let a fixture assert behaviour the production read
        // cannot produce.
        loadActiveRuns: () => okAsync(runs.filter((r) => !RUN_STATUS_TERMINAL[r.status])),
        loadRun: (_analysisId, runId) => okAsync(detailOf(runs.find((r) => r.runId === runId) ?? runRow({ runId, status: "running" }), steps)),
    };
}

/** The reads of a tick beside the ledger, for a case about the ledger: a server that answers, and an open thread, paused work, and asks that the case does not read. */
const LEDGER_ONLY: Pick<WatchOpts, "checkServer" | "pollThread" | "pollPaused" | "pollAsks"> = {
    checkServer: () => Promise.resolve(true),
    pollThread: async () => {},
    pollPaused: async () => {},
    pollAsks: async () => {},
};

/** The options of a case about the ledger: {@link LEDGER_ONLY} fills the reads that it omits. */
type LedgerWatchOpts = Omit<WatchOpts, keyof typeof LEDGER_ONLY> & Partial<typeof LEDGER_ONLY>;

/**
 * Mount `watchSidebarData` in a disposable reactive root; returns the dispose so the test tears it down. A
 * case that omits the server probe or the thread read gets {@link LEDGER_ONLY}.
 */
function mountWatch(ws: Workspace, watchOpts: LedgerWatchOpts): () => void {
    let dispose!: () => void;
    createRoot((d) => {
        dispose = d;
        watchSidebarData(ws, { ...LEDGER_ONLY, ...watchOpts });
    });
    return dispose;
}

/** Drive the boot store to `ready`, as `watchServerBoot` does when the server reports it. */
function bootReady(): void {
    __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });
}

// The watch reads only `workspace.analysis?.id`, the bound session, and the scope read, so a plain workspace
// keeps the trigger tests offline (no reactive store, no lock, no session).
function wsFor(id: string | null): Workspace {
    return buildWorkspace({ analysis: id === null ? null : buildAnalysis({ id }) });
}

/** A runs read that parks until the test releases it with the runs. */
function gatedRuns(): { read: ResultAsync<RunSummary[], ClientError>; release: (runs: RunSummary[]) => void } {
    let release!: (runs: RunSummary[]) => void;
    const read = ResultAsync.fromSafePromise(
        new Promise<RunSummary[]>((res) => {
            release = res;
        }),
    );
    return { read, release };
}

describe("refreshSidebarData — snapshot ladder", () => {
    test("no-ops to not_ready when the runtime is not ready, issuing no request", async () => {
        let reads = 0;
        // Prime to a loaded state so the reset back to not_ready is observable.
        await refreshSidebarData("A", opts([runRow()]));
        expect(runsSnapshot().kind).toBe("loaded");

        const count = <T>(value: T): ResultAsync<T, ClientError> => {
            reads += 1;
            return okAsync(value);
        };
        const guarded: RefreshOpts = {
            ready: () => false,
            loadRuns: () => count<RunSummary[]>([]),
            loadActiveRuns: () => count<RunSummary[]>([]),
            loadRun: () => count(detailOf(runRow(), [])),
        };
        await refreshSidebarData("A", guarded);

        expect(runsSnapshot().kind).toBe("not_ready");
        expect(reads).toBe(0);
    });

    test("a failed read degrades to unavailable, never a crash", async () => {
        const failing: RefreshOpts = {
            ready: () => true,
            loadRuns: () => errAsync(serverErr),
            loadActiveRuns: () => errAsync(serverErr),
            loadRun: () => errAsync(serverErr),
        };
        await refreshSidebarData("A", failing);
        expect(runsSnapshot().kind).toBe("unavailable");
    });

    test("the runs load through", async () => {
        await refreshSidebarData("A", opts([runRow()]));
        const r = runsSnapshot();
        expect(r.kind).toBe("loaded");
        if (r.kind === "loaded") expect(r.runs).toHaveLength(1);
    });

    test("a loaded runs snapshot names the analysis that it was read for", async () => {
        await refreshSidebarData("A", opts([runRow()]));
        const r = runsSnapshot();
        expect(r.kind === "loaded" ? r.analysisId : null).toBe("A");
    });
});

describe("refreshSidebarData — staleness guard", () => {
    test("a slow refresh for A does not clobber a later refresh for B", async () => {
        const gatedA = gatedRuns();
        const optsA: RefreshOpts = { ...opts([]), loadRuns: () => gatedA.read };
        const optsB = opts([runRow({ runId: "run-b", status: "completed" })]);

        const pA = refreshSidebarData("A", optsA); // parks on the gated runs read
        await refreshSidebarData("B", optsB); // starts + finishes; wins the store

        const ids = (): string[] | null => {
            const r = runsSnapshot();
            return r.kind === "loaded" ? r.runs.map((run) => run.runId) : null;
        };
        expect(ids()).toEqual(["run-b"]);

        gatedA.release([runRow({ runId: "run-a" })]); // A now resolves — but it is stale
        await pA;

        // B's runs survive; the superseded A drops rather than overwriting them.
        expect(ids()).toEqual(["run-b"]);
    });
});

// The runs LISTING is windowed to the newest N by start time, which drops the OLDEST running run
// first — precisely the long analysis these surfaces exist to keep visible. The uncapped active read
// is what makes that impossible; these pin the merge that consumes it.
describe("refreshSidebarData — an active run is never lost to the listing window", () => {
    test("a running run outside the newest-N window is still listed and still tracked", async () => {
        const longRunner = runRow({ runId: "run-old", status: "running", startedAt: "2026-07-28T09:00:00.000Z" });
        // The window holds only newer, finished runs — `run-old` has fallen off it entirely.
        const window = Array.from({ length: 10 }, (_, i) => runRow({ runId: `run-new-${i}`, status: "completed", startedAt: `2026-07-28T1${i}:00:00.000Z` }));
        const o: RefreshOpts = {
            ...opts([], () => true, [stepRow("s", "running")]),
            loadRuns: () => okAsync(window),
            loadActiveRuns: () => okAsync([longRunner]),
        };
        await refreshSidebarData("A", o);

        const snap = runsSnapshot();
        expect(snap.kind).toBe("loaded");
        if (snap.kind !== "loaded") return;
        // Present in the listing despite being outside the window...
        expect(snap.runs.map((r) => r.runId)).toContain("run-old");
        // ...and, decisively, tracked — this is what the panel, the rail block, and the completion
        // announcement all read. Without the uncapped read this map is empty.
        expect(activeRunProgress().has("run-old")).toBe(true);
    });

    test("the merge does not duplicate a run present in both reads", async () => {
        const live = runRow({ runId: "run-a", status: "running" });
        const o: RefreshOpts = {
            ...opts([], () => true, [stepRow("s", "running")]),
            loadRuns: () => okAsync([live, runRow({ runId: "run-b", status: "completed" })]),
            loadActiveRuns: () => okAsync([live]),
        };
        await refreshSidebarData("A", o);

        const snap = runsSnapshot();
        if (snap.kind !== "loaded") throw new Error("expected loaded");
        expect(snap.runs.filter((r) => r.runId === "run-a")).toHaveLength(1);
        expect(snap.runs).toHaveLength(2);
    });

    test("a failed active read degrades to the window's own view rather than blanking the section", async () => {
        const o: RefreshOpts = {
            ...opts([], () => true, [stepRow("s", "running")]),
            loadRuns: () => okAsync([runRow({ runId: "run-a", status: "running" })]),
            loadActiveRuns: () => errAsync(serverErr),
        };
        await refreshSidebarData("A", o);

        // A read that adds coverage must never be able to take coverage away.
        const snap = runsSnapshot();
        if (snap.kind !== "loaded") throw new Error("expected loaded");
        expect(snap.runs.map((r) => r.runId)).toEqual(["run-a"]);
        expect(activeRunProgress().has("run-a")).toBe(true);
    });

    test("a failed WINDOW read still lists and tracks what the active read found", async () => {
        // The mirror of the case above, and the one that matters more: the active read is the
        // AUTHORITY on what is live. Discarding it because the mere listing blipped would cost the
        // rail block, the panel entry, AND the completion announcement — which returns early unless
        // this snapshot is `loaded` — for a run positively known to be running.
        const o: RefreshOpts = {
            ...opts([], () => true, [stepRow("s", "running")]),
            loadRuns: () => errAsync(serverErr),
            loadActiveRuns: () => okAsync([runRow({ runId: "run-a", status: "running" })]),
        };
        await refreshSidebarData("A", o);

        const snap = runsSnapshot();
        if (snap.kind !== "loaded") throw new Error("expected loaded, not unavailable");
        expect(snap.runs.map((r) => r.runId)).toEqual(["run-a"]);
        expect(activeRunProgress().has("run-a")).toBe(true);
    });

    test("only BOTH run reads failing degrades the section to unavailable", async () => {
        const o: RefreshOpts = { ...opts([]), loadRuns: () => errAsync(serverErr), loadActiveRuns: () => errAsync(serverErr) };
        await refreshSidebarData("A", o);
        expect(runsSnapshot().kind).toBe("unavailable");
    });
});

describe("refreshSidebarData — sticky run-progress row", () => {
    test("a non-terminal newest run publishes its progress (name, tag, done/total, mapped steps)", async () => {
        const steps = [stepRow("qc", "completed"), stepRow("align", "running"), stepRow("call", "pending")];
        const run = runRow({ runId: "11112222-3333-4444-5555-6666aabbccdd", status: "running", workflowName: "executeAnalysis" });
        await refreshSidebarData(
            "A",
            opts([run], () => true, steps),
        );
        const p = activeRunProgress().get("11112222-3333-4444-5555-6666aabbccdd");
        expect(p).toBeDefined();
        if (p) {
            expect(p.name).toBe("bbccdd"); // no plan title → the id tail, never the constant workflow name
            expect(p.tag).toBe("bbccdd"); // idTail of the runId (dashes stripped, last six)
            expect(p.total).toBe(3);
            expect(p.done).toBe(1); // only the completed step counts as done
            expect(p.steps.map((v) => v.state)).toEqual(["done", "running", "queued"]); // pending → queued
        }
    });

    test("EVERY active run gets its own entry and its own run read", async () => {
        const asked: string[] = [];
        const runs = [runRow({ runId: "newest", status: "running" }), runRow({ runId: "older", status: "running" })];
        const o: RefreshOpts = {
            ...opts(runs),
            loadRun: (_analysisId, runId) => {
                asked.push(runId);
                return okAsync(detailOf(present(runs.find((r) => r.runId === runId)), [stepRow("s", "running")]));
            },
        };
        await refreshSidebarData("A", o);
        // Both, because a second concurrent run having no live surface is the defect this replaces.
        expect(asked.sort()).toEqual(["newest", "older"]);
        expect([...activeRunProgress().keys()].sort()).toEqual(["newest", "older"]);
    });

    test("a terminal run's entry is removed while an active sibling's survives", async () => {
        const o = (olderStatus: "running" | "completed"): RefreshOpts =>
            opts([runRow({ runId: "live", status: "running" }), runRow({ runId: "older", status: olderStatus })], () => true, [stepRow("s", "running")]);
        await refreshSidebarData("A", o("running"));
        expect([...activeRunProgress().keys()].sort()).toEqual(["live", "older"]);

        await refreshSidebarData("A", o("completed"));
        expect([...activeRunProgress().keys()]).toEqual(["live"]);
    });

    test("runs and steps are labelled from the plan title and the step names that the run read carries", async () => {
        const run = runRow({ runId: "run-1", status: "running", planTitle: "GSEA cross-species comparison" });
        const o: RefreshOpts = {
            ...opts([run]),
            loadRun: () => okAsync(detailOf(run, [stepRow("qc", "running", { name: "quality control" }), stepRow("T1S2", "pending")])),
        };
        await refreshSidebarData("A", o);
        const p = present(activeRunProgress().get("run-1"));
        // The plan title replaces "executeAnalysis", which is identical on every ledger row.
        expect(p.name).toBe("GSEA cross-species comparison");
        // And the step's human name replaces its T{track}S{step}-style slug; a step with no name keeps it.
        expect(p.steps.map((s) => s.label)).toEqual(["quality control", "T1S2"]);
    });

    test("all-terminal runs clear the row and fire NO run read (idle costs no step query)", async () => {
        // Prime with an active run so the clear-to-empty is observable.
        await refreshSidebarData(
            "A",
            opts([runRow({ status: "running" })], () => true, [stepRow("s", "running")]),
        );
        expect(activeRunProgress().size).toBeGreaterThan(0);

        let runReads = 0;
        const o: RefreshOpts = {
            ...opts([runRow({ runId: "r1", status: "completed" }), runRow({ runId: "r2", status: "failed" })]),
            loadRun: () => {
                runReads += 1;
                return okAsync(detailOf(runRow(), []));
            },
        };
        await refreshSidebarData("A", o);
        expect(activeRunProgress().size).toBe(0);
        expect(runReads).toBe(0);
    });

    test("no runs at all → the row stays empty, and no run read is issued", async () => {
        let runReads = 0;
        const o: RefreshOpts = {
            ...opts([]),
            loadRun: () => {
                runReads += 1;
                return okAsync(detailOf(runRow(), []));
            },
        };
        await refreshSidebarData("A", o);
        expect(activeRunProgress().size).toBe(0);
        expect(runReads).toBe(0);
    });

    test("a failed run read keeps the previous row rather than blinking it away", async () => {
        await refreshSidebarData(
            "A",
            opts([runRow({ runId: "run-x", status: "running" })], () => true, [stepRow("s", "running")]),
        );
        const first = activeRunProgress();
        expect(first.has("run-x")).toBe(true);

        // The run is still active but its read blips → keep the previous snapshot, self-heal next poll.
        const o: RefreshOpts = { ...opts([runRow({ runId: "run-x", status: "running" })]), loadRun: () => errAsync(serverErr) };
        await refreshSidebarData("A", o);
        // The previous entry's CONTENT is carried forward — the blip did not blink a genuinely
        // running run away — but re-stamped `stale`, because freshness is a property of THIS refresh
        // and the panel mutes itself on it.
        const carried = activeRunProgress().get("run-x");
        expect(carried).toEqual({ ...present(first.get("run-x")), stale: true });
        expect(present(carried).stale).toBe(true);
        expect(present(first.get("run-x")).stale).toBe(false);

        // A SECOND consecutive blip carries the same object by IDENTITY, not an equal copy. This is
        // load-bearing, not an optimization detail: the panel's focus memo reads this map, and minting
        // a new object per tick would re-fire each consumer for a value that cannot have changed
        // during an outage.
        await refreshSidebarData("A", o);
        expect(activeRunProgress().get("run-x")).toBe(present(carried));
    });

    test("a failed run read for a DIFFERENT run never shows one run's progress under another", async () => {
        // Prime with run A active.
        await refreshSidebarData(
            "A",
            opts([runRow({ runId: "run-a", status: "running" })], () => true, [stepRow("s", "running")]),
        );
        expect(present(activeRunProgress().get("run-a")).tag).toBe(idTail("run-a"));

        // A goes terminal and B takes its place, and B's read blips. Keying by run id makes the
        // misattribution unrepresentable: B simply has no entry, and A's is gone because A is terminal.
        const o: RefreshOpts = {
            ...opts([runRow({ runId: "run-b", status: "running" }), runRow({ runId: "run-a", status: "completed" })]),
            loadRun: () => errAsync(serverErr),
        };
        await refreshSidebarData("A", o);
        expect(activeRunProgress().has("run-b")).toBe(false);
        expect(activeRunProgress().has("run-a")).toBe(false);
    });

    test("the runtime-not-ready no-op clears the row", async () => {
        await refreshSidebarData(
            "A",
            opts([runRow({ status: "running" })], () => true, [stepRow("s", "running")]),
        );
        expect(activeRunProgress().size).toBeGreaterThan(0);

        await refreshSidebarData(
            "A",
            opts([], () => false),
        );
        expect(activeRunProgress().size).toBe(0);
    });

    test("an analysis swap clears the row synchronously, before the new analysis loads", async () => {
        // A reactive workspace so Trigger 1's effect re-runs on the swap (mirrors the snapshot-swap test).
        const [ws, setStore] = createStore(buildWorkspace({ analysis: buildAnalysis({ id: "A" }) }));

        // B's runs read is gated so the reset window (row empty) is deterministically observable.
        const gatedB = gatedRuns();
        const refresh = async (id: string): Promise<void> => {
            const o: RefreshOpts =
                id === "A" ? opts([runRow({ status: "running" })], () => true, [stepRow("s", "running")]) : { ...opts([]), loadRuns: () => gatedB.read };
            await refreshSidebarData(id, o);
        };

        const dispose = mountWatch(ws, { refresh, arm: () => () => {} });
        try {
            bootReady(); // Trigger 1 fires refresh(A)
            await Promise.sleep(0); // let A's reads settle
            expect(activeRunProgress().size).toBeGreaterThan(0); // A's active run is pinned

            setStore({ analysis: buildAnalysis({ id: "B" }) }); // swap → Trigger 1 resets synchronously, refresh(B) parks on the gate
            expect(activeRunProgress().size).toBe(0); // no stale A entries during the swap window

            gatedB.release([]); // let B settle so no read leaks past the test
            await Promise.sleep(0);
        } finally {
            dispose();
        }
    });
});

describe("hasActiveWork — poll arming predicate", () => {
    test("a non-terminal run arms; all-terminal runs do not", () => {
        expect(hasActiveWork({ kind: "loaded", analysisId: "analysis-1", runs: [runRow({ status: "running" })] })).toBe(true);
        const terminal = [runRow({ status: "completed" }), runRow({ status: "failed" }), runRow({ status: "canceled" }), runRow({ status: "partial" })];
        expect(hasActiveWork({ kind: "loaded", analysisId: "analysis-1", runs: terminal })).toBe(false);
    });

    test("a not_ready snapshot is never active (the poll stays at the idle cadence)", () => {
        expect(hasActiveWork({ kind: "not_ready" })).toBe(false);
    });

    test("an unavailable snapshot arms — a transient blip self-heals via the same 5s poll", () => {
        expect(hasActiveWork({ kind: "unavailable" })).toBe(true);
    });
});

describe("watchSidebarData — triggers and bounded poll", () => {
    test("reaching ready with an open analysis refreshes", () => {
        const refreshed: string[] = [];
        const dispose = mountWatch(wsFor("A"), {
            refresh: (id) => {
                refreshed.push(id);
                return Promise.resolve();
            },
            arm: () => () => {},
        });
        try {
            expect(refreshed).toHaveLength(0); // boot idle at mount → no refresh
            bootReady();
            expect(refreshed).toEqual(["A"]); // the ready edge fired the refresh
        } finally {
            dispose();
        }
    });

    test("a busy→idle transition refreshes; the up-edge does not", () => {
        const refreshed: string[] = [];
        setChatStatus("idle");
        const dispose = mountWatch(wsFor("A"), {
            refresh: (id) => {
                refreshed.push(id);
                return Promise.resolve();
            },
            arm: () => () => {},
        });
        try {
            expect(refreshed).toHaveLength(0);
            setChatStatus("busy");
            expect(refreshed).toHaveLength(0); // busy is the up-edge — no refresh
            setChatStatus("idle");
            expect(refreshed).toEqual(["A"]); // down-edge refreshes
        } finally {
            dispose();
        }
    });

    test("the poll speeds up on active work, ticks a refresh, and slows down when work goes terminal", async () => {
        const refreshed: string[] = [];
        const arms: Array<{ fn: () => void; ms: number }> = [];
        let disarms = 0;
        const watchOpts: LedgerWatchOpts = {
            refresh: (id) => {
                refreshed.push(id);
                return Promise.resolve();
            },
            arm: (fn, ms) => {
                arms.push({ fn, ms });
                return () => {
                    disarms += 1;
                };
            },
        };
        const dispose = mountWatch(wsFor("A"), watchOpts);
        try {
            expect(arms.map((a) => a.ms)).toEqual([15_000]); // not_ready snapshots → no work → the idle cadence

            await refreshSidebarData("A", opts([runRow({ runId: "live", status: "running" })]));
            expect(arms.map((a) => a.ms)).toEqual([15_000, 5_000]); // a running run re-armed the poll fast
            expect(disarms).toBe(1);

            arms[1]?.fn(); // a tick refreshes for the open analysis
            expect(refreshed).toEqual(["A"]);

            await refreshSidebarData("A", opts([runRow({ runId: "live", status: "completed" })]));
            expect(disarms).toBe(2); // all work terminal → the fast interval is torn down
            expect(arms.map((a) => a.ms)).toEqual([15_000, 5_000, 15_000]); // and the idle cadence replaces it
        } finally {
            dispose();
        }
    });

    test("disposing the watcher tears down a live interval", async () => {
        const arms: Array<() => void> = [];
        let disarms = 0;
        const watchOpts: LedgerWatchOpts = {
            refresh: async () => {},
            arm: () => {
                const disarm = (): void => void (disarms += 1);
                arms.push(disarm);
                return disarm;
            },
        };
        const dispose = mountWatch(wsFor("A"), watchOpts);
        await refreshSidebarData("A", opts([runRow({ runId: "live", status: "running" })]));
        expect(arms).toHaveLength(2); // the idle interval, then the fast one
        expect(disarms).toBe(1);
        dispose();
        expect(disarms).toBe(2); // onCleanup disarmed the live interval
    });
});

describe("watchSidebarData — an idle TUI sees the work of a different client", () => {
    test("the idle poll reads again, and the poll speeds up while the work is active", async () => {
        // The ledger of the server. A different client changes it between two ticks, and the server
        // sends no notification of the change.
        let serverRuns: RunSummary[] = [runRow({ runId: "done", status: "completed" })];
        const timers: Array<{ fn: () => void; ms: number; live: boolean }> = [];
        const watchOpts: LedgerWatchOpts = {
            refresh: (id) => refreshSidebarData(id, opts(serverRuns)),
            arm: (fn, ms) => {
                const timer = { fn, ms, live: true };
                timers.push(timer);
                return () => {
                    timer.live = false;
                };
            },
        };
        const liveCadences = (): number[] => timers.filter((t) => t.live).map((t) => t.ms);
        const tick = async (): Promise<void> => {
            for (const t of timers.filter((t) => t.live)) t.fn();
            await Promise.sleep(0);
        };
        const listedIds = (): string[] | null => {
            const snap = runsSnapshot();
            return snap.kind === "loaded" ? snap.runs.map((r) => r.runId) : null;
        };
        const dispose = mountWatch(wsFor("A"), watchOpts);
        try {
            await refreshSidebarData("A", opts(serverRuns));
            expect(hasActiveWork(runsSnapshot())).toBe(false);

            serverRuns = [runRow({ runId: "other-client", status: "running" }), ...serverRuns];
            await tick();
            expect(listedIds()).toEqual(["other-client", "done"]);
            expect(liveCadences()).toEqual([5_000]);

            serverRuns = [runRow({ runId: "other-client", status: "completed" }), runRow({ runId: "done", status: "completed" })];
            await tick();
            expect(hasActiveWork(runsSnapshot())).toBe(false);
            expect(liveCadences()).toEqual([15_000]);

            setLocalFilesWork(true);
            expect(liveCadences()).toEqual([5_000]);

            setLocalFilesWork(false);
            expect(liveCadences()).toEqual([15_000]);
        } finally {
            dispose();
        }
    });
});

// One poll is the way that a TUI sees what a different client changes: the server pushes nothing. A tick
// reads the ledger, and when the server answers it also reads the scope of the analysis, the open thread,
// and the usage of the session.
describe("watchSidebarData — a tick reads what a different client changes", () => {
    /** Mount the watcher over `ws`, and give a tick of its live interval that settles the reads it starts. */
    function mountPoll(ws: Workspace, over: Partial<WatchOpts> = {}): { tick: () => Promise<void>; dispose: () => void } {
        const timers: { fn: () => void; live: boolean }[] = [];
        const dispose = mountWatch(ws, {
            refresh: async () => {},
            arm: (fn) => {
                const timer = { fn, live: true };
                timers.push(timer);
                return () => {
                    timer.live = false;
                };
            },
            ...over,
        });
        return {
            tick: async () => {
                for (const timer of timers.filter((t) => t.live)) timer.fn();
                for (let i = 0; i < 3; i++) await Promise.sleep(0);
            },
            dispose,
        };
    }

    test("a tick reads the scope of the analysis: the name and the input count that a different client changed", async () => {
        let view: AnalysisView = {
            id: "A",
            createdAt: "2026-10-03T00:00:00.000Z",
            updatedAt: "2026-10-03T00:00:00.000Z",
            name: "before",
            slug: "before",
            anchorId: "anchor-a",
            projectId: "p1",
        };
        let itemCount = 2;
        const ws = createWorkspace(
            { analysis: toAnalysis(view), sessionId: null, workingDir: "/work", openDialog: () => {}, closeDialog: () => {}, quit: async () => {} },
            {
                abortTurn: () => {},
                fetchDetail: () => Promise.resolve({ ...view, project: PROJECT_VIEW, anchor: null, outputDir: null, itemCount, busy: [] }),
            },
        );
        const poll = mountPoll(ws);
        try {
            await Promise.sleep(0);
            expect(ws.itemCount).toBe(2);

            // A second client renames the analysis and adds an input between two ticks.
            view = { ...view, name: "renamed by the GUI", slug: "renamed-by-the-gui" };
            itemCount = 3;
            await poll.tick();

            expect(ws.analysis?.name).toBe(asStr256("renamed by the GUI"));
            expect(ws.itemCount).toBe(3);
        } finally {
            poll.dispose();
        }
    });

    test("a tick reads the open thread of the open analysis", async () => {
        const reads: [string, string][] = [];
        const ws = buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: "T" });
        const poll = mountPoll(ws, {
            pollThread: (analysisId, threadId) => {
                reads.push([analysisId, threadId]);
                return Promise.resolve();
            },
        });
        try {
            await poll.tick();
            expect(reads).toEqual([["A", "T"]]);
        } finally {
            poll.dispose();
        }
    });

    test("a scope read that has not settled holds the next tick, as each other read of the tick does", async () => {
        // The server can search the disk for a missing anchor folder on this read, thus it can be slow.
        let scopeReads = 0;
        const ws = buildWorkspace({
            analysis: buildAnalysis({ id: "A" }),
            sessionId: "T",
            refreshScope: () => {
                scopeReads += 1;
                return new Promise<void>(() => {});
            },
        });
        const poll = mountPoll(ws);
        try {
            await poll.tick();
            await poll.tick();
            expect(scopeReads).toBe(1);
        } finally {
            poll.dispose();
        }
    });

    test("a failed read of the thread does not release the guard while the scope read waits", async () => {
        let scopeReads = 0;
        const ws = buildWorkspace({
            analysis: buildAnalysis({ id: "A" }),
            sessionId: "T",
            refreshScope: () => {
                scopeReads += 1;
                return new Promise<void>(() => {});
            },
        });
        const poll = mountPoll(ws, { pollThread: () => Promise.reject(new Error("the thread read failed")) });
        try {
            await poll.tick();
            await poll.tick();
            expect(scopeReads).toBe(1);
        } finally {
            poll.dispose();
        }
    });

    test("a tick whose server does not answer reads neither the scope nor the thread", async () => {
        let scopeReads = 0;
        let threadReads = 0;
        let pausedReads = 0;
        const ws = buildWorkspace({
            analysis: buildAnalysis({ id: "A" }),
            sessionId: "T",
            refreshScope: () => {
                scopeReads += 1;
                return Promise.resolve();
            },
        });
        const poll = mountPoll(ws, {
            checkServer: () => Promise.resolve(false),
            pollThread: () => {
                threadReads += 1;
                return Promise.resolve();
            },
            pollPaused: () => {
                pausedReads += 1;
                return Promise.resolve();
            },
        });
        try {
            await poll.tick();
            expect({ scopeReads, threadReads, pausedReads }).toEqual({ scopeReads: 0, threadReads: 0, pausedReads: 0 });
        } finally {
            poll.dispose();
        }
    });

    test("a tick reads the paused work of the analysis", async () => {
        const reads: string[] = [];
        const ws = buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: "T" });
        const poll = mountPoll(ws, {
            pollPaused: (analysisId) => {
                reads.push(analysisId);
                return Promise.resolve();
            },
        });
        try {
            await poll.tick();
            expect(reads).toEqual(["A"]);
        } finally {
            poll.dispose();
        }
    });

    test("the open of an analysis reads its paused work at the ready edge, not one tick later", () => {
        bootReady();
        const reads: string[] = [];
        const ws = buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: "T" });
        const dispose = mountWatch(ws, {
            refresh: async () => {},
            arm: () => () => {},
            pollPaused: (analysisId) => {
                reads.push(analysisId);
                return Promise.resolve();
            },
        });
        try {
            expect(reads).toEqual(["A"]);
        } finally {
            dispose();
        }
    });

    test("a tick reads the pending asks of the analysis", async () => {
        const reads: string[] = [];
        const ws = buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: null });
        const poll = mountPoll(ws, {
            pollAsks: (analysisId) => {
                reads.push(analysisId);
                return Promise.resolve();
            },
        });
        try {
            await poll.tick();
            expect(reads).toEqual(["A"]);
        } finally {
            poll.dispose();
        }
    });

    test("a tick whose server does not answer reads no asks", async () => {
        let askReads = 0;
        const poll = mountPoll(buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: "T" }), {
            checkServer: () => Promise.resolve(false),
            pollAsks: () => {
                askReads += 1;
                return Promise.resolve();
            },
        });
        try {
            await poll.tick();
            expect(askReads).toBe(0);
        } finally {
            poll.dispose();
        }
    });

    test("the open of an analysis reads its pending asks at the ready edge, not one tick later", () => {
        bootReady();
        const reads: string[] = [];
        const dispose = mountWatch(buildWorkspace({ analysis: buildAnalysis({ id: "A" }), sessionId: null }), {
            refresh: async () => {},
            arm: () => () => {},
            pollAsks: (analysisId) => {
                reads.push(analysisId);
                return Promise.resolve();
            },
        });
        try {
            expect(reads).toEqual(["A"]);
        } finally {
            dispose();
        }
    });

    test("each tick asks the server if it still answers", async () => {
        const probes: string[] = [];
        const ws = wsFor("A");
        const poll = mountPoll(ws, {
            checkServer: () => {
                probes.push("probe");
                return Promise.resolve(false);
            },
        });
        try {
            await poll.tick();
            await poll.tick();
            expect(probes).toEqual(["probe", "probe"]);
        } finally {
            poll.dispose();
        }
    });
});

describe("watchSidebarData — swap resets the snapshots before the new analysis loads", () => {
    test("a swap immediately renders not_ready, then B's data once its read resolves", async () => {
        // A reactive workspace (real store) so Trigger 1's effect re-runs on the analysis swap — the
        // plain-object `wsFor` stand-in would not repaint.
        const [ws, setStore] = createStore(buildWorkspace({ analysis: buildAnalysis({ id: "A" }) }));

        // B's runs read is GATED so the reset window (not_ready) is deterministically observable
        // before B's data lands — the same technique the staleness-guard test uses.
        const gatedB = gatedRuns();
        const refresh = async (id: string): Promise<void> => {
            const o: RefreshOpts = id === "A" ? opts([runRow()]) : { ...opts([]), loadRuns: () => gatedB.read };
            await refreshSidebarData(id, o);
        };

        const dispose = mountWatch(ws, { refresh, arm: () => () => {} });
        try {
            bootReady(); // Trigger 1 fires refresh(A)
            await Promise.sleep(0); // let A's reads settle
            expect(runsSnapshot().kind).toBe("loaded"); // A's data is on screen — stale state to clear

            setStore({ analysis: buildAnalysis({ id: "B" }) }); // swap → Trigger 1 resets synchronously, refresh(B) parks on the gate
            expect(runsSnapshot().kind).toBe("not_ready"); // no stale A render during the swap window

            gatedB.release([runRow({ runId: "run-b" })]); // B's read resolves
            await Promise.sleep(0);
            const r = runsSnapshot();
            expect(r.kind === "loaded" ? r.runs.map((run) => run.runId) : null).toEqual(["run-b"]); // B's data lands after the window
        } finally {
            dispose();
        }
    });
});

describe("the bounded poll never overlaps itself", () => {
    /** Watch options whose `refresh` parks until released, recording each entry. */
    function parkedRefresh(): { watchOpts: LedgerWatchOpts; tick: () => void; entries: () => number; release: () => void } {
        const arms: Array<() => void> = [];
        let entries = 0;
        let release!: () => void;
        const gate = new Promise<void>((r) => {
            release = r;
        });
        return {
            watchOpts: {
                refresh: async () => {
                    entries += 1;
                    await gate;
                },
                arm: (fn) => {
                    arms.push(fn);
                    return () => {};
                },
            },
            tick: () => {
                for (const fn of arms) fn();
            },
            entries: () => entries,
            release: () => release(),
        };
    }

    test("N ticks during one slow refresh issue exactly one refresh", async () => {
        const h = parkedRefresh();
        const dispose = mountWatch(wsFor("A"), h.watchOpts);
        try {
            // Arm the poll: a running run is active work.
            await refreshSidebarData("A", opts([runRow({ runId: "live", status: "running" })]));
            const armedAfterEdge = h.entries();

            h.tick();
            h.tick();
            h.tick();
            expect(h.entries()).toBe(armedAfterEdge + 1); // three ticks, one refresh

            h.release();
            // The tick settles after its refresh and the reads beside it, thus a macrotask, not a count of microtasks.
            await Promise.sleep(0);

            // Once the in-flight refresh settles the poll resumes.
            h.tick();
            expect(h.entries()).toBe(armedAfterEdge + 2);
        } finally {
            dispose();
        }
    });

    test("a lifecycle edge still refreshes while a poll tick is in flight", async () => {
        const h = parkedRefresh();
        const dispose = mountWatch(wsFor("A"), h.watchOpts);
        try {
            await refreshSidebarData("A", opts([runRow({ runId: "live", status: "running" })]));
            const before = h.entries();

            h.tick();
            expect(h.entries()).toBe(before + 1); // the poll owns a refresh

            // The turn-completion down-edge must NOT be skipped: it carries new information.
            setChatStatus("busy");
            setChatStatus("idle");
            expect(h.entries()).toBe(before + 2);

            h.release();
        } finally {
            dispose();
        }
    });
});

// The other half of that guard: it must always come back. A read that never settles would hold a
// boolean claim for the process lifetime, and that one stall would freeze every live surface at its
// last value — no error anywhere, and indistinguishable from a run that stopped progressing.
describe("the in-flight guard is bounded", () => {
    /** 3 × the 5s poll cadence, past which a claim is abandoned — plus a millisecond to clear it. */
    const PAST_THE_BOUND_MS = 3 * 5_000 + 1;

    test("a refresh whose reads never settle is abandoned, and the next tick refreshes the store", async () => {
        const arms: Array<() => void> = [];
        let entries = 0;
        const watchOpts: LedgerWatchOpts = {
            // The first refresh parks FOREVER — the wedged read the bound exists for. Every later one
            // runs the REAL refresh against immediate reads, so "the next tick proceeds" is asserted
            // against a store write rather than against a call count.
            refresh: (analysisId) => {
                entries += 1;
                if (entries === 1) return new Promise<void>(() => {});
                return refreshSidebarData(analysisId, opts([runRow({ runId: "after-the-bound" })]));
            },
            arm: (fn) => {
                arms.push(fn);
                return () => {};
            },
        };
        const dispose = mountWatch(wsFor("A"), watchOpts);
        const tick = (): void => {
            for (const fn of arms) fn();
        };
        try {
            // A running run is active work, so the poll arms.
            await refreshSidebarData("A", opts([runRow({ runId: "live", status: "running" })]));
            expect(arms.length).toBeGreaterThan(0);

            tick();
            expect(entries).toBe(1); // claims the guard, and never settles
            tick();
            expect(entries).toBe(1); // still inside the bound: a merely slow refresh is not abandoned

            setSystemTime(new Date(Date.now() + PAST_THE_BOUND_MS));
            tick();
            expect(entries).toBe(2); // past the bound: the guard is taken and a fresh refresh runs
            // And nothing partial or empty was published in the abandoned refresh's place — the
            // snapshot is still the one the arming refresh wrote.
            const listed = runsSnapshot();
            expect(listed.kind === "loaded" ? listed.runs.map((r) => r.runId) : null).toEqual(["live"]);

            setSystemTime();
            await Promise.sleep(0);
            const snap = runsSnapshot();
            expect(snap.kind === "loaded" && snap.runs.map((r) => r.runId)).toEqual(["after-the-bound"]);
        } finally {
            setSystemTime();
            dispose();
        }
    });
});

// The figures ride the reads of the server. Every one of them is DECORATIVE — the entity it belongs to
// renders with or without it — so each case pins two things: the figure reaches the surface that names
// the entity, and a missing figure costs only the figure.
describe("refreshSidebarData — per-entity token figures", () => {
    test("each listed run carries its OWN figure, and a run with none still lists", async () => {
        const runs = [
            runRow({ runId: "run-a", status: "completed", usage: { calls: 3, inputTokens: 809_200 } }),
            runRow({ runId: "run-b", status: "completed" }),
        ];
        await refreshSidebarData("A", opts(runs));
        const snap = runsSnapshot();
        expect(snap.kind).toBe("loaded");
        if (snap.kind !== "loaded") return;
        expect(snap.runs.find((r) => r.runId === "run-a")?.usage).toEqual({ calls: 3, inputTokens: 809_200 });
        // Absent, not zeroed: the row still renders, it just carries no figure.
        expect(snap.runs.find((r) => r.runId === "run-b")?.usage).toBeUndefined();
        expect(snap.runs.map((r) => r.runId)).toEqual(["run-a", "run-b"]);
    });

    test("a running step's view carries its own figure, and a step with nothing reported carries none", async () => {
        const run = runRow({ runId: "run-a", status: "running" });
        const o: RefreshOpts = {
            ...opts([run]),
            loadRun: () =>
                okAsync(
                    detailOf(
                        run,
                        [
                            stepRow("qc", "running", { usage: { calls: 5, inputTokens: 42_600, outputTokens: 1_100 } }),
                            stepRow("align", "pending", { usage: { calls: 2 } }),
                        ],
                        // The run's own calls — the plan and synthesis frames it owns directly. An ABSENCE
                        // of a step, so it decorates no row.
                        { calls: 2, inputTokens: 9_000 },
                    ),
                ),
        };
        await refreshSidebarData("A", o);
        const steps = activeRunProgress().get("run-a")?.steps ?? [];
        expect(steps.map((s) => s.label)).toEqual(["qc", "align"]);
        expect(steps[0]?.usageFigure).toBe(`${GLYPHS.arrowUp}42.6k ${GLYPHS.arrowDown}1.1k`);
        // A step whose calls reported nothing carries NO figure rather than a zeroed one, and the
        // run-level remainder is nowhere among the step rows.
        expect(steps[1]?.usageFigure).toBeUndefined();
        expect(steps.some((s) => s.usageFigure?.includes("9.0k"))).toBe(false);
    });

    test("two active runs never see each other's step figures", async () => {
        const runs = [runRow({ runId: "run-a", status: "running" }), runRow({ runId: "run-b", status: "running" })];
        const o: RefreshOpts = {
            ...opts(runs),
            loadRun: (_analysisId, runId) =>
                okAsync(
                    detailOf(present(runs.find((r) => r.runId === runId)), [
                        stepRow("s", "running", { usage: runId === "run-a" ? { calls: 1, inputTokens: 800_000 } : { calls: 1, inputTokens: 1_200 } }),
                    ]),
                ),
        };
        await refreshSidebarData("A", o);
        expect(activeRunProgress().get("run-a")?.steps[0]?.usageFigure).toBe(`${GLYPHS.arrowUp}800.0k`);
        expect(activeRunProgress().get("run-b")?.steps[0]?.usageFigure).toBe(`${GLYPHS.arrowUp}1.2k`);
    });
});
