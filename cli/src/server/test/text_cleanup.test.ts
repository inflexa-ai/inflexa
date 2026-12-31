import { Database } from "bun:sqlite";
import { afterEach, beforeEach, expect, jest, test } from "bun:test";

import { deleteAnalysis, insertAnchor } from "../../db/primary_mutation.ts";
import { listDeletedAnalyses } from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { clearDeletedAnalyses } from "../../modules/analysis/deleted_analyses.ts";
import { buildAnalysis } from "../../test_support/builders.ts";
import { fakePool } from "../../test_support/fake_pool.ts";
import { captureLog } from "../../test_support/log_capture.ts";
import { freshDb, insertTestAnalysis, resetDb } from "../../test_support/db.ts";
import { planTextCleanup, stopTextCleanup, type TextCleanupBoot } from "../text_cleanup.ts";
import { __resetTurnsForTest, endTurn, startTurn } from "../turns.ts";

const dueCount = (): number => listDeletedAnalyses(10)._unsafeUnwrap().length;
const noRuntime: TextCleanupBoot = { state: () => ({ phase: "setup_required" }), runtime: () => null };

/** A server that is ready, with a run that is live. */
function withLiveRun(): TextCleanupBoot {
    const reads = fakePool(() => [{ runs: "1", turns: "0" }]);
    return { state: () => ({ phase: "ready" }), runtime: () => ({ pool: reads, reads }) };
}

/** Move the clock, and let the reads of the cleanup settle. */
async function pass(ms: number): Promise<void> {
    jest.advanceTimersByTime(ms);
    for (let turns = 0; turns < 20; turns++) await Promise.resolve();
}

/** {@link pass} for each look of a cleanup that waits. */
async function passMinutes(minutes: number): Promise<void> {
    for (let minute = 0; minute < minutes; minute++) await pass(60_000);
}

let conn: Database;

beforeEach(() => {
    conn = freshDb();
    // The row of the analyses that an earlier CLI deleted, which is late from the start.
    clearDeletedAnalyses();
    insertAnchor({ id: "anchor-1", createdAt: 1, updatedAt: 1, cachedPath: "/work", markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
    for (const id of ["a1", "a2"]) insertTestAnalysis(buildAnalysis({ id, slug: id }));
    jest.useFakeTimers();
});
afterEach(() => {
    jest.clearAllTimers();
    jest.useRealTimers();
    __resetTurnsForTest();
    resetDb();
});

test("one cleanup takes the deletes that come one after the other, 2 s after the last answer (scenario: Deletes one after the other) (scenario: The cleanup comes after the answer)", async () => {
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    planTextCleanup(noRuntime);
    await pass(1_500);
    deleteAnalysis("a2", "any")._unsafeUnwrap();
    planTextCleanup(noRuntime);

    await pass(1_500);
    expect(dueCount()).toBe(2);
    await pass(500);
    expect(dueCount()).toBe(0);
});

/** Work that holds the cleanup back: it starts, gives the boot that the cleanup reads, and gives its end. */
const WORK: [name: string, start: () => { boot: TextCleanupBoot; end: () => void }][] = [
    [
        "the start of the server",
        () => {
            let phase: "starting" | "failed" = "starting";
            return { boot: { state: () => ({ phase }), runtime: () => null }, end: () => (phase = "failed") };
        },
    ],
    ...(["runs", "turns"] as const).map((kind): (typeof WORK)[number] => [
        `the durable ${kind}`,
        () => {
            const live = { runs: "0", turns: "0", [kind]: "1" };
            // The one read of the cleanup is the count of the live work.
            const reads = fakePool(() => [live]);
            return { boot: { state: () => ({ phase: "ready" }), runtime: () => ({ pool: reads, reads }) }, end: () => (live[kind] = "0") };
        },
    ]),
    [
        "a chat turn",
        () => {
            startTurn({ turnId: "turn-1", threadId: "thread-1", analysisId: "a2" }, new Date(), new AbortController());
            return { boot: noRuntime, end: () => endTurn("turn-1", { status: "done" }, new Date()) };
        },
    ],
    [
        "a Postgres with no answer",
        () => {
            let isDown = true;
            const reads = fakePool(() => {
                if (isDown) throw new Error("no answer");
                return [{ runs: "0", turns: "0" }];
            });
            return { boot: { state: () => ({ phase: "ready" }), runtime: () => ({ pool: reads, reads }) }, end: () => (isDown = false) };
        },
    ],
];

test.each(WORK)("the cleanup waits for the end of %s (scenario: A delete while work runs)", async (_name, start) => {
    const { boot, end } = start();
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    const log = captureLog();
    planTextCleanup(boot);

    await pass(2_000);
    await pass(60_000);
    expect(dueCount()).toBe(1);

    end();
    await pass(60_000);
    expect(dueCount()).toBe(0);
    await log.stop();
    expect(log.lines.filter((line) => line.includes("while this work holds the cleanup back"))).toHaveLength(1);
});

test("a delete during the look at the work takes the place of that look, and it waits 2 s again", async () => {
    let answer = (): void => undefined;
    const reads = fakePool(() => new Promise((resolve) => (answer = () => resolve([{ runs: "1", turns: "0" }]))));
    const slow: TextCleanupBoot = { state: () => ({ phase: "ready" }), runtime: () => ({ pool: reads, reads }) };
    deleteAnalysis("a2", "any")._unsafeUnwrap();
    planTextCleanup(slow);
    await pass(2_000);
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    planTextCleanup(noRuntime);
    answer();

    await pass(1_500);
    expect(dueCount()).toBe(2);
    await pass(500);
    expect(dueCount()).toBe(0);
});

test("a run that does not end holds the cleanup for one hour after the delete, also over a restart (scenario: A run that does not end)", async () => {
    const boot = withLiveRun();
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    planTextCleanup(boot);

    await pass(2_000);
    await passMinutes(59);
    expect(dueCount()).toBe(1);
    await passMinutes(1);
    expect(dueCount()).toBe(0);

    deleteAnalysis("a2", "any")._unsafeUnwrap();
    stopTextCleanup();
    await passMinutes(60);
    planTextCleanup(boot);
    await pass(2_000);
    expect(dueCount()).toBe(0);
});

test("a delete with a time in the future is late, because the clock went back", async () => {
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    conn.query("UPDATE deleted_analyses SET created_at = ?").run(Date.now() + 10_000);
    planTextCleanup(withLiveRun());

    await pass(2_000);
    expect(dueCount()).toBe(0);
});

test("a late cleanup waits for the start of the server", async () => {
    let phase: "starting" | "failed" = "starting";
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    await passMinutes(60);
    planTextCleanup({ state: () => ({ phase }), runtime: () => null });

    await pass(2_000);
    expect(dueCount()).toBe(1);
    phase = "failed";
    await passMinutes(1);
    expect(dueCount()).toBe(0);
});

test("a cleanup that fails runs again after one hour (scenario: The cleanup fails)", async () => {
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    conn.run("PRAGMA busy_timeout = 0");
    const reader = new Database(env.dbPath);
    reader.run("BEGIN");
    reader.query("SELECT id FROM projects").all();
    planTextCleanup(noRuntime);
    await pass(2_000);
    expect(dueCount()).toBe(1);
    reader.close();

    await passMinutes(59);
    expect(dueCount()).toBe(1);
    await passMinutes(1);
    expect(dueCount()).toBe(0);
});

test("the stop of the server stops the planned cleanup, and it stays due", async () => {
    deleteAnalysis("a1", "any")._unsafeUnwrap();
    planTextCleanup(noRuntime);
    stopTextCleanup();

    await pass(60_000);
    expect(dueCount()).toBe(1);
});
