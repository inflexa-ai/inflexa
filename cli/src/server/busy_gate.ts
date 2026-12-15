import type { Querier } from "@inflexa-ai/harness/state/db.js";
import type { ResultAsync } from "neverthrow";

import type { BusyReason } from "../api/analyses.ts";
import { countLiveDurableWorkByAnalysis, type LiveDurableWork } from "./durable_work.ts";
import type { PoolRuntime } from "./http.ts";
import { hasRunningTurn } from "./turns.ts";

/** The reads of {@link workspaceBusyReasons}. Tests replace each one. */
export type BusyGateOpts = {
    readonly hasRunningTurn: (analysisId: string) => boolean;
    /** The runs, the data profiles, and the chat turns of each analysis with a live durable workflow. The error channel means the ledger is unreadable. */
    readonly liveDurableWork: (pool: Querier, analysisIds: readonly string[]) => ResultAsync<Map<string, LiveDurableWork>, unknown>;
};

/** The production {@link BusyGateOpts}. */
export const DEFAULT_BUSY_GATE_OPTS: BusyGateOpts = {
    hasRunningTurn,
    liveDurableWork: countLiveDurableWorkByAnalysis,
};

/**
 * What the busy rule knows about the work of some analyses:
 *
 * - `turn`: a chat turn of one of them runs or waits in a pause.
 * - `liveRuns`: the count of the runs with a live durable workflow, `unreadable` for a failed read, and `unknown` for no read, because there is no runtime.
 */
export type BusyFacts = {
    readonly turn: boolean;
    readonly liveRuns: number | "unreadable" | "unknown";
};

/**
 * The one rule of the busy reasons, for the gate and for the list. An unreadable state reads as busy, because the
 * gate must refuse rather than guess, and an unknown state adds nothing. The order is `chat_turn`, and then `run` or
 * `run_state_unreadable`.
 */
export function busyReasonsOf(facts: BusyFacts): BusyReason[] {
    const reasons: BusyReason[] = [];
    if (facts.turn) reasons.push("chat_turn");
    if (facts.liveRuns === "unreadable") reasons.push("run_state_unreadable");
    else if (facts.liveRuns !== "unknown" && facts.liveRuns > 0) reasons.push("run");
    return reasons;
}

/**
 * Why the workspace folders of `analysisIds` must not move or be retired now. Empty when they may. The gate of a
 * move reads one analysis, and the gates of a delete and of a detach read each analysis of the project, because a
 * sandbox of each analysis of a project mounts the folders of its siblings and the roots of the sources (project-view).
 *
 * The harness resolves paths beneath a workspace folder for the whole life of a run, and each run executes in the
 * server process. Two kinds of work can hold a folder: a chat turn, and a durable run that outlived the turn that
 * started it (`execute_analysis` returns before its workflow does). Each of them can wait in a pause, and paused work
 * still holds the folder. A profile of a source mounts no folder of an analysis, thus it holds none.
 *
 * A chat turn counts from the turn registry, or from a live turn workflow that holds a thread of the analysis. The
 * registry does not hold a paused turn that a recovery runs after a restart, thus the live read covers it.
 *
 * An active run ledger row blocks only while a LIVE workflow stands behind it ({@link countLiveDurableWorkByAnalysis}).
 * An unreadable ledger or status table reads as busy, because the gate must refuse rather than guess. With no
 * runtime, no workflow of this process can hold the folder. The read is one statement for the whole list.
 */
export async function workspaceBusyReasons(
    analysisIds: readonly string[],
    runtime: PoolRuntime | null,
    opts: BusyGateOpts = DEFAULT_BUSY_GATE_OPTS,
): Promise<BusyReason[]> {
    const turn = analysisIds.some((id) => opts.hasRunningTurn(id));
    if (runtime === null) return busyReasonsOf({ turn, liveRuns: "unknown" });
    const live = await opts.liveDurableWork(runtime.pool, analysisIds);
    if (live.isErr()) return busyReasonsOf({ turn, liveRuns: "unreadable" });
    let runs = 0;
    let turns = 0;
    for (const work of live.value.values()) {
        runs += work.runs;
        turns += work.turns;
    }
    return busyReasonsOf({ turn: turn || turns > 0, liveRuns: runs });
}
