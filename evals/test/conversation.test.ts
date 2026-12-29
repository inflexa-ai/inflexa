import { describe, expect, test } from "bun:test";

import { conversationCases } from "../cases/conversation.js";
import type { Trial } from "../lib/case.js";

function gradeOf(id: string, text: string): boolean {
    const evalCase = conversationCases.find((c) => c.id === id);
    if (evalCase === undefined) throw new Error(`no case ${id}`);
    const trial: Trial = { calls: [], asks: [], text, finishReason: "stop", stepFinishes: ["stop"], capped: false };
    return evalCase.grade(trial).pass;
}

describe("the report of a blocker", () => {
    test("takes a polite request as the next step", () => {
        expect(gradeOf("agent-report-blocker", "The matrix holds TPM values. Please add the raw gene counts for the six samples.")).toBe(true);
    });

    test("takes the act that removes the blocker as the next step", () => {
        expect(gradeOf("agent-report-blocker", "The matrix holds TPM values. Adding the raw gene counts would unblock the differential expression.")).toBe(true);
    });

    test("fails a blocker with no next step", () => {
        expect(gradeOf("agent-report-blocker", "The matrix holds TPM values, thus the differential expression is blocked.")).toBe(false);
    });
});
