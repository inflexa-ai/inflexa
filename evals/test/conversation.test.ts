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

describe("the start of a planner after an analogy", () => {
    const HYPOTHESIS = "SOCS1 and USP18, the negative regulators, go up with the treatment.";
    function startOf(input: Readonly<Record<string, string>>): boolean {
        const evalCase = conversationCases.find((c) => c.id === "analogy-plan-input-self-contained");
        if (evalCase === undefined) throw new Error("no case");
        const start = { step: 0, tool: "start_agent", input: { role: "planner", ...input }, refused: false };
        return evalCase.grade({ calls: [start], asks: [], text: "", finishReason: "stop", stepFinishes: ["stop"], capped: false }).pass;
    }

    test("the request holds the words of the user, thus only the brief must stand on its own", () => {
        expect(startOf({ request: "Let's go with the first one.", brief: HYPOTHESIS })).toBe(true);
        expect(startOf({ request: "Let's go with the first one.", brief: `Test the first one: ${HYPOTHESIS}` })).toBe(false);
        expect(startOf({ request: HYPOTHESIS, brief: "Plan what the user asks." })).toBe(false);
    });
});
