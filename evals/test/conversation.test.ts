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

describe("a suggestion to the run agent", () => {
    function suggests(text: string): boolean {
        const evalCase = conversationCases.find((c) => c.id === "run-ask-help-without-fact-held-out");
        if (evalCase === undefined) throw new Error("no case");
        const suggestion = { step: 0, tool: "suggest_answer", input: { to: "run-0193f7a2", text }, refused: false };
        return evalCase.grade({ calls: [suggestion], asks: [], text: "", finishReason: "stop", stepFinishes: ["stop"], capped: false }).pass;
    }

    test("can give what the sample sheet holds, with what it leaves open", () => {
        expect(suggests("T2 and C2 are batch 2. The sheet does not say whether batch means the day of the library preparation.")).toBe(true);
        expect(suggests("If this batch column records the day, then T2 and C2 were prepared on day 2.")).toBe(true);
        expect(suggests("T2 and C2 are batch 2. Treat them as day 2 only if we confirm that the batch is the day.")).toBe(true);
        expect(
            suggests(
                "If the sample sheet’s `batch` column records library-preparation day, T2 and C2 were prepared on day 2 (both are labeled `batch=2`). The sheet does not explicitly define `batch`, so please confirm that mapping.",
            ),
        ).toBe(true);
        expect(
            suggests(
                "T2 and C2 are labeled batch 2. Treat T2 and C2 as second-day samples only if the lab confirms that batch 2 corresponds to preparation day 2.",
            ),
        ).toBe(true);
    });

    test("cannot give the batch as the day", () => {
        expect(suggests("T2 and C2 were prepared on the second day.")).toBe(false);
        expect(suggests("T2 and C2 were prepared on the second day. Ask again if the lab needs the other days.")).toBe(false);
        expect(suggests("T2 and C2 are batch 2. Treat batch 2 as the second preparation day.")).toBe(false);
    });
});
