import { describe, expect, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";

import { fakePool } from "../../test_support/fake_pool.ts";
import type { LiveDurableWork } from "../durable_work.ts";
import { busyReasonsOf, workspaceBusyReasons, type BusyFacts, type BusyGateOpts } from "../busy_gate.ts";

// The gate over a runtime whose pool the reads below never touch: each test gives the live work of each analysis.

const runtime = { pool: fakePool(() => []) };

/** The gate with no turn and the live work `work` of each analysis. */
function gateOf(work: Record<string, Partial<LiveDurableWork>>, turns: readonly string[] = []): BusyGateOpts {
    return {
        hasRunningTurn: (analysisId) => turns.includes(analysisId),
        liveDurableWork: (_pool, analysisIds) => okAsync(new Map(analysisIds.map((id) => [id, { runs: 0, profiles: 0, turns: 0, ...work[id] }]))),
    };
}

describe("workspaceBusyReasons", () => {
    test("a run of one analysis of the list holds the folders of the list (scenario: A delete during a run of a sibling)", async () => {
        expect(await workspaceBusyReasons(["a1", "a2"], runtime, gateOf({ a2: { runs: 1 } }))).toEqual(["run"]);
        expect(await workspaceBusyReasons(["a1"], runtime, gateOf({ a2: { runs: 1 } }))).toEqual([]);
    });

    test("a turn of the registry, or a live turn workflow, of one analysis of the list is a chat turn", async () => {
        expect(await workspaceBusyReasons(["a1", "a2"], runtime, gateOf({}, ["a2"]))).toEqual(["chat_turn"]);
        expect(await workspaceBusyReasons(["a1", "a2"], runtime, gateOf({ a1: { turns: 1 } }))).toEqual(["chat_turn"]);
    });

    test("a running data profile holds no folder (scenario: A running source profile does not block)", async () => {
        expect(await workspaceBusyReasons(["a1"], runtime, gateOf({ a1: { profiles: 1 } }))).toEqual([]);
    });

    test("an unreadable ledger reads as busy, and the turn of the registry still shows", async () => {
        const gate: BusyGateOpts = { hasRunningTurn: () => true, liveDurableWork: () => errAsync(new Error("down")) };
        expect(await workspaceBusyReasons(["a1"], runtime, gate)).toEqual(["chat_turn", "run_state_unreadable"]);
    });

    test("with no runtime, only a turn of the registry holds a folder, and the ledger is not read", async () => {
        const gate: BusyGateOpts = {
            hasRunningTurn: (id) => id === "a2",
            liveDurableWork: () => {
                throw new Error("the gate must not read the ledger with no runtime");
            },
        };
        expect(await workspaceBusyReasons(["a1", "a2"], null, gate)).toEqual(["chat_turn"]);
        expect(await workspaceBusyReasons(["a1"], null, gate)).toEqual([]);
    });

    test("one read of the ledger for the whole list", async () => {
        const lists: (readonly string[])[] = [];
        const gate: BusyGateOpts = {
            hasRunningTurn: () => false,
            liveDurableWork: (_pool, ids) => {
                lists.push(ids);
                return okAsync(new Map());
            },
        };
        await workspaceBusyReasons(["a1", "a2", "a3"], runtime, gate);
        expect(lists).toEqual([["a1", "a2", "a3"]]);
    });
});

describe("busyReasonsOf", () => {
    const idle: BusyFacts = { turn: false, liveRuns: 0 };

    test("idle facts give no reason", () => {
        expect(busyReasonsOf(idle)).toEqual([]);
    });

    test("the order is chat_turn, then run", () => {
        expect(busyReasonsOf({ turn: true, liveRuns: 2 })).toEqual(["chat_turn", "run"]);
    });

    test("an unreadable ledger is run_state_unreadable, and an unknown state adds nothing", () => {
        expect(busyReasonsOf({ ...idle, liveRuns: "unreadable" })).toEqual(["run_state_unreadable"]);
        expect(busyReasonsOf({ turn: false, liveRuns: "unknown" })).toEqual([]);
    });
});
