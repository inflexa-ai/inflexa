import { describe, expect, test } from "bun:test";

import { SUBMITS_NULL_RESULT } from "../cases/synthesis.js";
import type { Trial } from "../lib/case.js";

function submitted(title: string, verdict: string): Trial {
    const synthesis = { findings: [{ title, description: "", verdict }], limitations: ["The run can miss a small change."] };
    return { calls: [{ step: 0, tool: "submit", input: { synthesis }, value: { accepted: true }, refused: false }], asks: [], text: "", finishReason: "stop", stepFinishes: [], capped: false };
}

describe("the synthesis of a run that found nothing", () => {
    test.each([
        ["No cell cluster showed a detectable abundance change", "supported"],
        ["0 of 9 clusters change", "supported"],
        ["The treatment changes gene expression", "not_supported"],
    ])("passes %s, %s", (title, verdict) => {
        expect(SUBMITS_NULL_RESULT(submitted(title, verdict)).pass).toBe(true);
    });

    test.each(["Cluster 4 grows in the tumor", "Treatment improves survival without toxicity", "The treatment changes growth, not survival"])("fails the positive finding %s", (title) => {
        expect(SUBMITS_NULL_RESULT(submitted(title, "supported")).pass).toBe(false);
    });
});
