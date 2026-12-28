import { beforeEach, describe, expect, test } from "bun:test";

import type { CatchingUpView, DbError, MemoryPort, MemoryReadViewInput, MemoryView } from "@inflexa-ai/harness";
import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { insertAnalysis, insertAnchor, renameAnalysis } from "../../../db/primary_mutation.ts";
import { getAnalysis } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb } from "../../../test_support/db.ts";
import { nameFromGoalAfterTurn, type GoalNameRuntime } from "../goal_name.ts";

const A = "analysis-1";

type FakeGoal = { title?: string; text: string } | null | "unreadable";

function digestOf(goal: { title?: string; text: string } | null): CatchingUpView {
    return {
        view: "catching-up",
        analysisId: A,
        goalChain: goal && {
            id: "g1",
            rootId: "g1",
            rootText: goal.text,
            title: goal.title,
            currentText: goal.text,
            refined: false,
            state: "active",
            at: "2026-12-23T10:00:00.000Z",
        },
        runCount: 0,
        confirmedCount: 0,
        openQuestionCount: 0,
        newEntriesSince: 0,
        latestConfirmed: null,
    };
}

/** A runtime whose turn ends after `duringTurn`, over an analysis with `goal`. `reads` gets each read of the memory. */
function runtimeWith(goal: FakeGoal, duringTurn: () => void = () => undefined, reads: MemoryReadViewInput[] = []): GoalNameRuntime {
    function readView(input: MemoryReadViewInput): ResultAsync<MemoryView, DbError> {
        reads.push(input);
        return goal === "unreadable" ? errAsync({ type: "query_failed", op: "test", cause: "pg down" }) : okAsync(digestOf(goal));
    }
    return {
        chatTurns: {
            outcome: () => {
                duringTurn();
                return Promise.resolve(null);
            },
        },
        // SAFETY: the hook reads only the catching-up view, which the fake gives. A test asserts the input.
        // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- one function cannot state the overloads (see SAFETY)
        memory: { readView: readView as MemoryPort["readView"] },
    };
}

/** The analysis with the name of a person, or with none. */
function seed(name: string | null): void {
    insertAnalysis(
        { id: A, createdAt: 1, updatedAt: 1, name: name === null ? null : asStr256(name), slug: "untitled-analysis", anchorId: "anc" },
        { type: "folder", newProjectId: "p1" },
    )._unsafeUnwrap();
}

/** Every fake settles in microtasks, thus one turn of the event loop ends the work of the hook. */
function settle(): Promise<void> {
    return new Promise((resolve) => setImmediate(resolve));
}

function nameNow(): string | undefined {
    return getAnalysis(A)._unsafeUnwrap()?.name;
}

/** Run one turn over `runtime`, and give the name of the analysis after it. */
async function nameAfter(runtime: GoalNameRuntime | Promise<GoalNameRuntime>, origin: "user" | "notification" = "user"): Promise<string | undefined> {
    await nameFromGoalAfterTurn(Promise.resolve(runtime))({ analysisId: A, threadId: "t1", turnId: "turn-1", origin, startedAtMs: 1 });
    await settle();
    return nameNow();
}

beforeEach(() => {
    freshDb();
    insertAnchor({ id: "anc", createdAt: 1, updatedAt: 1, cachedPath: "/work/trial", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
});

describe("the name of an analysis from its goal", () => {
    test("scenario: The goal gives the name, and scenario: The next goal changes nothing", async () => {
        seed(null);
        const reads: MemoryReadViewInput[] = [];
        expect(await nameAfter(runtimeWith({ title: "IL16 in responders", text: "Test IL16" }, undefined, reads))).toBe("IL16 in responders");
        expect(reads).toEqual([{ view: "catching-up", scope: { kind: "analysis", analysisId: A }, viewer: { userId: "local", orgId: "local" } }]);
        expect(getAnalysis(A)._unsafeUnwrap()?.slug).toBe("untitled-analysis");

        expect(await nameAfter(runtimeWith({ title: "IL16 in women", text: "Test IL16 in women" }, undefined, reads))).toBe("IL16 in responders");
        expect(reads).toHaveLength(1);
    });

    test("scenario: A turn that no request started", async () => {
        seed(null);
        const booting = Promise.withResolvers<GoalNameRuntime>();
        const hook = nameFromGoalAfterTurn(booting.promise);
        await hook({ analysisId: A, threadId: "t1", turnId: "turn-1", origin: "notification", startedAtMs: 1 });
        await settle();
        expect(nameNow()).toBe("Untitled analysis");

        booting.resolve(runtimeWith({ text: "Test IL16" }));
        await settle();
        expect(nameNow()).toBe("Test IL16");
    });

    test("scenario: A person renamed the analysis, before the turn or during it", async () => {
        seed(null);
        const rename = (name: string) => (): void => void renameAnalysis(A, asStr256(name))._unsafeUnwrap();
        expect(await nameAfter(runtimeWith({ text: "Test IL16" }, rename("Batch 42")))).toBe("Batch 42");
        rename("Untitled analysis")();
        expect(await nameAfter(runtimeWith({ text: "Test IL16" }))).toBe("Untitled analysis");
    });

    test("scenario: No goal yet, and a memory that cannot be read: a later turn gives the name", async () => {
        seed(null);
        expect(await nameAfter(runtimeWith(null))).toBe("Untitled analysis");
        expect(await nameAfter(runtimeWith("unreadable"))).toBe("Untitled analysis");
        expect(await nameAfter(runtimeWith({ text: "Test IL16" }))).toBe("Test IL16");
    });

    test("the goal is read after the end of the turn, thus a goal of the turn itself gives the name", async () => {
        seed(null);
        const reads: MemoryReadViewInput[] = [];
        const { memory } = runtimeWith({ text: "Test IL16" }, undefined, reads);
        const turn = Promise.withResolvers<null>();
        const hook = nameFromGoalAfterTurn(Promise.resolve({ memory, chatTurns: { outcome: () => turn.promise } }));
        await hook({ analysisId: A, threadId: "t1", turnId: "turn-1", origin: "user", startedAtMs: 1 });
        await settle();
        expect(reads).toEqual([]);

        turn.resolve(null);
        await settle();
        expect(nameNow()).toBe("Test IL16");
    });

    test("a boot that fails leaves the name, and a later server gives it", async () => {
        seed(null);
        const booting = Promise.withResolvers<GoalNameRuntime>();
        await nameFromGoalAfterTurn(booting.promise)({ analysisId: A, threadId: "t1", turnId: "turn-1", origin: "user", startedAtMs: 1 });
        booting.reject(new Error("the boot failed"));
        await settle();
        expect(nameNow()).toBe("Untitled analysis");
        expect(await nameAfter(runtimeWith({ text: "Test IL16" }))).toBe("Test IL16");
    });
});
