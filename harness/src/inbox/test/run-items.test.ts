/**
 * The run and profile kinds of the registry: their ids, their wake flags, and their texts.
 */

import { describe, expect, it } from "bun:test";

import type { InboxItem } from "../items.js";
import { defaultKindRegistry, NOTIFICATION_ENVELOPE, renderItems } from "../kinds.js";

const kinds = defaultKindRegistry();

function itemOf(kind: string, payload: InboxItem["payload"]): InboxItem {
    return { ...kinds.itemOf(kind, { threadId: "t1", source: "run:r1", payload }), seq: 1, count: 1 };
}

const textOf = (item: InboxItem): string => renderItems(kinds, [item])[0]?.text ?? "";

describe("the run kinds", () => {
    it("coalesce the done steps of a run with no wake", () => {
        const item = itemOf("run.step.done", { runId: "r1", stepId: "s2", completed: 2, total: 3, summaryPath: "runs/r1/s2/summary.md" });
        expect(item).toMatchObject({ id: "run.step.done:r1:s2", coalesceKey: "run:r1:steps", wake: false });
        expect(textOf(item)).toBe(
            `${NOTIFICATION_ENVELOPE}\n[run r1 progress] 2 of 3 steps completed. The latest is s2, with its summary at runs/r1/s2/summary.md. The run continues.`,
        );
        expect(kinds.entryOf("run.step.done")?.display(item)).toEqual({ title: "2 of 3 steps completed", detail: "s2" });
    });

    it("name the run, the step, and the reason of a blocked step, and wake the thread", () => {
        const item = itemOf("run.step.blocked", { runId: "r1", stepId: "s2", reason: "No gene ids." });
        expect(item).toMatchObject({ id: "run.step.blocked:r1:s2", wake: true });
        expect(textOf(item)).toContain("[run r1 step blocked] The step s2 stopped on a blocker: No gene ids. The step has no result.");
    });

    it("give the synthesis of a done run when it has one", () => {
        const withSynthesis = itemOf("run.done", { runId: "r1", status: "completed", summary: "Two pathways.", synthesisPath: "runs/r1/synthesis.json" });
        const without = itemOf("run.done", { runId: "r1", status: "partial", summary: "1 of 2 steps completed.", synthesisPath: null });
        expect(withSynthesis).toMatchObject({ id: "run.done:r1", wake: true });
        expect(textOf(withSynthesis)).toContain("The run is completed. Synthesis: Two pathways. The full synthesis is at runs/r1/synthesis.json.");
        expect(textOf(without)).toContain("The run is partial. It has no synthesis.");
    });

    it("give the error of a failed run", () => {
        const item = itemOf("run.failed", { runId: "r1", error: "step_failed" });
        expect(item).toMatchObject({ id: "run.failed:r1", wake: true });
        expect(textOf(item)).toContain("[run r1 failed] The run failed: step_failed");
    });

    it("give the end of a profile, ready or failed", () => {
        const ready = itemOf("profile.ended", { analysisId: "a1", profileId: "p1", state: "ready", summary: "Bulk RNA-seq of mouse liver." });
        const failed = itemOf("profile.ended", { analysisId: "a1", profileId: "p2", state: "failed", error: "No files." });
        expect(ready).toMatchObject({ id: "profile.ended:a1:p1", wake: true });
        expect(textOf(ready)).toContain("[data profile ready] The profile of the data is ready: Bulk RNA-seq of mouse liver.");
        expect(textOf(failed)).toContain("[data profile failed] The profile of the data failed: No files.");
        expect(kinds.entryOf("profile.ended")?.display(failed)).toEqual({ title: "Data profile failed", detail: "No files." });
    });
});
