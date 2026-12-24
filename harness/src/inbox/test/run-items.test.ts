/**
 * The run kinds of the registry: their ids, their wake flags, and their texts.
 */

import { describe, expect, it } from "bun:test";

import type { InboxItem } from "../items.js";
import { defaultKindRegistry, renderItems } from "../kinds.js";

const kinds = defaultKindRegistry();

function itemOf(kind: string, payload: InboxItem["payload"]): InboxItem {
    return { ...kinds.itemOf(kind, { threadId: "t1", source: "run:r1", payload }), seq: 1, count: 1 };
}

const textOf = (item: InboxItem): string => renderItems(kinds, [item])[0]?.text ?? "";

describe("the run kinds", () => {
    it("give the error of a failed run", () => {
        const item = itemOf("run.failed", { runId: "r1", error: "step_failed" });
        expect(item).toMatchObject({ id: "run.failed:r1", wake: true });
        expect(textOf(item)).toContain("[run r1 failed] The run failed: step_failed");
    });

    it("give the end of a watched step: the summary of a completed step, and the reason of a blocked step", () => {
        const done = itemOf("step.ended", { runId: "r1", stepId: "T1S2", status: "completed", summaryPath: "runs/r1/T1S2/summary.md" });
        const blocked = itemOf("step.ended", { runId: "r1", stepId: "T1S3", status: "blocked", error: "No contrast." });
        expect(done).toMatchObject({ id: "step.ended:r1:T1S2", wake: true });
        expect(textOf(done)).toContain("[run r1 step T1S2 completed] The step completed. Its summary is at runs/r1/T1S2/summary.md.");
        expect(textOf(blocked)).toContain("[run r1 step T1S3 blocked] The step ended with no result: No contrast.");
    });

    it("name the first files that are not stored of the reused steps, with the count of the others", () => {
        const stored = { path: "runs/r0/T1S1/output/a.csv", error: "The file is too large." };
        const ended = (count: number) => textOf(itemOf("run.steps.ended", { runId: "r1", reusedNotStored: [stored], reusedNotStoredCount: count }));

        expect(ended(130)).toContain(`outputs of the reused steps:\n- ${stored.path}: ${stored.error}\n(+129 more)`);
        expect(ended(1)).not.toContain("more)");
    });
});
