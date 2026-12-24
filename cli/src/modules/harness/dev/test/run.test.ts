import { describe, expect, test } from "bun:test";

import { describeLaunchRefusal, renderRunProgress } from "../run.ts";

describe("describeLaunchRefusal", () => {
    test("names each package that cannot link, with the remedy that the store gives", () => {
        const text = describeLaunchRefusal({
            type: "packages_missing",
            missing: ["polars — the pool does not hold it — run `inflexa store add polars` to acquire it"],
            collisions: ["numpy: 1.26 and 2.0"],
        });

        expect(text.split("\n")).toEqual([
            "The packages of this plan cannot link:",
            "  - polars — the pool does not hold it — run `inflexa store add polars` to acquire it",
            "  - numpy: 1.26 and 2.0 — drop or re-pin the dependent that pulls the extra version",
        ]);
    });

    test("gives one reason for a store that cannot answer", () => {
        expect(describeLaunchRefusal({ type: "packages_missing", missing: [], collisions: [], unavailable: "the farm is locked" })).toBe(
            "The store cannot answer: the farm is locked.",
        );
    });

    test("names each step whose agent is not available", () => {
        const steps = [{ stepId: "T1S2", agentId: "unknown" }];
        expect(describeLaunchRefusal({ type: "agent_unavailable", planId: "pln-1", steps })).toBe(
            "The plan names an agent that is not available: T1S2 (unknown).",
        );
    });

    test("tells that nothing runs after a start that failed, with its cause", () => {
        const text = describeLaunchRefusal({ type: "launch_failed", cause: new Error("dbos down") });
        expect(text).toContain("dbos down");
        expect(text).toContain("Nothing is running");
    });
});

describe("renderRunProgress — a paused run keeps waiting, and its progress names each wait", () => {
    test("each waiting workflow gives its state and its cause, and a wait in `retrying` its next retry", () => {
        const line = renderRunProgress([], null, Date.now(), [
            {
                workflowId: "run-1-0",
                state: "paused",
                cause: { kind: "host", reason: "payment_required" },
                attempt: 0,
                userId: null,
                pausedAt: "2026-10-27T10:00:00.000Z",
            },
            {
                workflowId: "run-1-1",
                state: "retrying",
                cause: { kind: "outage" },
                attempt: 1,
                userId: null,
                retryAt: "2026-10-27T10:05:00.000Z",
                pausedAt: "2026-10-27T10:00:00.000Z",
            },
        ]);
        expect(line).toContain("paused: the host paused the work (payment_required)");
        expect(line).toContain(`retrying: the model provider is not available, retry 2 at ${new Date("2026-10-27T10:05:00.000Z").toLocaleTimeString()}`);
    });

    test("a run with no wait reads as before", () => {
        expect(renderRunProgress([], null, Date.now())).toStartWith("Running · ");
    });
});
