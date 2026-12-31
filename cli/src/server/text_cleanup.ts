import { listDeletedAnalyses } from "../db/primary_query.ts";
import { getLogger } from "../lib/log.ts";
import { runAfter } from "../lib/timer.ts";
import { clearDeletedAnalyses } from "../modules/analysis/deleted_analyses.ts";
import type { ServerBoot } from "./boot.ts";
import { countLiveDurableWork } from "./durable_work.ts";
import type { PoolRuntime } from "./http.ts";
import { runningTurnCount } from "./turns.ts";

/** More deletes can come in this time. One cleanup removes the text of all of them. */
const QUIET_MS = 2_000;
/** The wait while work runs that a cleanup would stop. */
const BUSY_MS = 60_000;
/**
 * A cleanup waits for work at most this long after the delete, because a paused run ends only by an act of a person. A cleanup that
 * failed tries again after it.
 */
const LATE_MS = 3_600_000;

/** The boot, as the cleanup reads it. */
export type TextCleanupBoot = { readonly state: () => Pick<ReturnType<ServerBoot["state"]>, "phase">; readonly runtime: () => PoolRuntime | null };

let stopPlanned = (): void => undefined;

/**
 * Plan the removal of the old text of the deleted analyses, for a delete and for each start. A new plan replaces the one before it.
 *
 * The cleanup stops the thread of the server for some seconds for each GB, thus it waits for the end of the runs and the chat turns
 * that it finds, for at most {@link LATE_MS}. Work that starts after that look stops for the time of the cleanup, and then goes on. A
 * write of another process waits for the cleanup (`busy_timeout` in db/primary.ts). A stop of the server before it leaves the rows of
 * the analyses, and the next start plans it again.
 */
export function planTextCleanup(boot: TextCleanupBoot): void {
    plan(boot, QUIET_MS, false);
}

/** Stop the planned cleanup, for the stop of the server. */
export function stopTextCleanup(): void {
    stopPlanned();
}

function plan(boot: TextCleanupBoot, waitMs: number, isHeld: boolean): void {
    stopPlanned();
    let isStopped = false;
    const stopTimer = runAfter(waitMs, () => void cleanWhenIdle(boot, isHeld, () => isStopped), { unref: true });
    stopPlanned = () => {
        isStopped = true;
        stopTimer();
    };
}

async function cleanWhenIdle(boot: TextCleanupBoot, wasHeld: boolean, isStopped: () => boolean): Promise<void> {
    // An error of the read is an answer of the cleanup, which logs it.
    const due = listDeletedAnalyses(1).unwrapOr(null);
    if (due?.length === 0) return;
    const age = Date.now() - (due?.[0]?.createdAt ?? 0);
    // The clock can go back after a delete.
    const isLate = age < 0 || age >= LATE_MS;
    const work = await liveWork(boot, isLate);
    if (isStopped()) return;
    if (work === null) {
        if (!clearDeletedAnalyses()) plan(boot, LATE_MS, false);
        return;
    }
    if (!wasHeld) getLogger("server").info({ work }, "the old text of a deleted analysis stays in the database files while this work holds the cleanup back");
    plan(boot, BUSY_MS, true);
}

/** The work of this server that holds the cleanup back, or `null`. A late cleanup waits only for the start of the server, which ends. */
async function liveWork(boot: TextCleanupBoot, isLate: boolean): Promise<string | null> {
    if (boot.state().phase === "starting") return "the start of the server";
    if (isLate) return null;
    const reads = boot.runtime()?.reads;
    if (reads !== undefined) {
        const live = await countLiveDurableWork(reads);
        if (live.isErr()) return "not known, because Postgres gives no answer";
        if (live.value.runs + live.value.turns > 0) return `${String(live.value.runs)} runs and ${String(live.value.turns)} chat turns`;
    }
    // The turns of this process come last, because one can start during the read above.
    return runningTurnCount() > 0 ? "a chat turn" : null;
}
