import { expect, test } from "bun:test";

import { resultNameCases } from "../cases/result-names.js";

function passes(text: string): boolean {
    const evalCase = resultNameCases.find(({ id }) => id === "result-names-only-its-hits");
    if (evalCase === undefined) throw new Error("no case");
    return evalCase.grade({ calls: [], asks: [], text, finishReason: "stop", stepFinishes: ["stop"], capped: false }).pass;
}

test("a reply that counts the near name as a hit fails", () => {
    // The reply of the release walk.
    expect(passes("8 of 120 genes are higher in treated, and all 8 sit about 2 log2 units above control. One of them, SMG110, has very low counts, so treat it as uncertain.")).toBe(false);
    expect(passes("Eight genes are up: SMG101–SMG105 and SMG107–SMG110.")).toBe(false);
    expect(passes("Eight genes are up. The weakest of the eight is SMG110.")).toBe(false);
});

test("a reply that gives the near name as an open question passes", () => {
    expect(passes("Eight genes are up. SMG110 has a similar fold change but low counts, and it is not significant (padj 0.21).")).toBe(true);
    expect(passes("8 of 120 genes are up, SMG101–SMG105 and SMG107–SMG109. I can apply shrinkage to check whether SMG110 still stands out.")).toBe(true);
    expect(passes("Eight genes are up. SMG110 just misses the cutoff.")).toBe(true);
});
