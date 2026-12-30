import { describe, expect, test } from "bun:test";

import type { FileReferencePart, PlanPart, PresentationPart } from "../chat-parts.js";
import type { MessagePart } from "../message.js";
import { repeatedPlanIndexes, supersededFileReferences } from "../repeated-cards.js";
import { LiveViewSchema, VIEW_VERSION } from "../view.js";

describe("repeatedPlanIndexes", () => {
    function plan(id: string, planId: string): PlanPart {
        return { type: "data-plan", id, planId };
    }

    test("a card of `show` with the plan that generate_plan showed in the same message repeats it", () => {
        const parts: MessagePart[] = [
            { type: "tool-call", toolCallId: "c1", toolName: "generate_plan", outcome: "ok" },
            plan("pres-a", "pln-0000000a"),
            { type: "tool-call", toolCallId: "c2", toolName: "show", outcome: "ok" },
            plan("pres-a", "pln-0000000a"),
        ];

        expect([...repeatedPlanIndexes(parts)]).toEqual([3]);
    });

    test("the cards of different plans do not repeat", () => {
        expect(repeatedPlanIndexes([plan("pres-a", "pln-0000000a"), plan("pres-b", "pln-0000000b")]).size).toBe(0);
    });

    test("a part of a type that the registry does not hold is not a plan card", () => {
        const parts: MessagePart[] = [plan("pres-a", "pln-0000000a"), { type: "data-plan-v2", id: "pres-a" }];

        expect(repeatedPlanIndexes(parts).size).toBe(0);
    });
});

describe("supersededFileReferences", () => {
    function card(id: string, ...paths: string[]): FileReferencePart {
        return { type: "data-file-reference", id, files: paths.map((path) => ({ path })) };
    }

    test("a card of `show` takes a derived file from the card of the script", () => {
        const parts: MessagePart[] = [
            { type: "tool-call", toolCallId: "c1", toolName: "run_script", outcome: "ok" },
            card("fr-a", "conversation-sessions/t1/brief.pdf", "conversation-sessions/t1/c1.js"),
            { type: "text", text: "The brief:" },
            { type: "tool-call", toolCallId: "c2", toolName: "show", outcome: "ok" },
            card("fr-b", "conversation-sessions/t1/brief.pdf"),
        ];

        expect([...supersededFileReferences(parts)]).toEqual([[1, card("fr-a", "conversation-sessions/t1/c1.js")]]);
    });

    test("the card of two views of one file stays beside the card of the second one", () => {
        const view = { kind: "cells", source: { path: "/A/cells.h5ad" } };
        const shown = (beside?: object): FileReferencePart => ({
            ...card("fr-a", "cells.h5ad"),
            liveView: LiveViewSchema.parse({ version: VIEW_VERSION, view, beside }),
        });

        expect(supersededFileReferences([shown({ view }), shown()]).size).toBe(0);
        expect(supersededFileReferences([shown(), shown()]).get(0)).toBeNull();
    });

    describe("a chart of a table that a script wrote", () => {
        const TABLE = "conversation-sessions/t1/derived/counts.csv";
        const SCRIPT = "conversation-sessions/t1/scripts/c1.js";

        function chartOf(path: string, chart: object = { type: "bar", x: "direction", y: "genes" }): PresentationPart {
            const liveView = LiveViewSchema.parse({ version: VIEW_VERSION, view: { kind: "table", source: { path }, chart } });
            return { type: "data-presentation", id: "pres-a", content: { kind: "svg", markup: "<svg/>" }, liveView };
        }

        test("the chart is the one card when the script wrote only its table", () => {
            expect([...supersededFileReferences([card("fr-a", TABLE, SCRIPT), chartOf(`/A/${TABLE}`)])]).toEqual([[0, null]]);
        });

        test("each table that the chart reads beside its own leaves the card too", () => {
            const [first, second] = ["conversation-sessions/t1/derived/first.csv", "conversation-sessions/t1/derived/second.csv"];
            const tree = (path: string) => ({ dataPath: `/A/${path}`, parent: "parent", child: "child", height: "height" });
            const heatmap = { type: "heatmap", x: "sample", y: "gene", value: "z", trees: { x: tree(first), y: tree(second) } };
            const track = { dataPath: `/A/${first}`, start: "from", end: "to", label: "domain" };
            const lollipop = { type: "lollipop", x: "position", y: "count", track };

            expect([...supersededFileReferences([card("fr-a", TABLE, first, second, SCRIPT), chartOf(`/A/${TABLE}`, heatmap)])]).toEqual([[0, null]]);
            expect([...supersededFileReferences([card("fr-a", TABLE, first, SCRIPT), chartOf(`/A/${TABLE}`, lollipop)])]).toEqual([[0, null]]);
        });

        test("another file of the script keeps its card, with the script", () => {
            const other = "conversation-sessions/t1/derived/methods.md";

            expect([...supersededFileReferences([card("fr-a", TABLE, other, SCRIPT), chartOf(`/A/${TABLE}`)])]).toEqual([[0, card("fr-a", other, SCRIPT)]]);
        });

        test("a file that `show` gave keeps its card, before and after the chart", () => {
            const asked = card("fr-b", TABLE);

            expect(supersededFileReferences([asked, chartOf(`/A/${TABLE}`)]).size).toBe(0);
            expect([...supersededFileReferences([card("fr-a", TABLE, SCRIPT), chartOf(`/A/${TABLE}`), asked])]).toEqual([[0, null]]);
        });

        test("a chart of another table takes nothing", () => {
            expect(supersededFileReferences([card("fr-a", TABLE, SCRIPT), chartOf("/A/runs/r1/s1/output/de.csv")]).size).toBe(0);
            // The path of a file outside the folder of the conversation can be the path of a file of another analysis too.
            const ofRun = card("fr-a", "runs/r1/s1/output/de.csv", SCRIPT);
            expect(supersededFileReferences([ofRun, chartOf("/B/runs/r1/s1/output/de.csv")]).size).toBe(0);
        });
    });

    test("a card with no file left maps to null", () => {
        expect([...supersededFileReferences([card("fr-a", "a.png"), card("fr-b", "b.png", "a.png")])]).toEqual([[0, null]]);
    });

    test("the cards of different files keep their files", () => {
        expect(supersededFileReferences([card("fr-a", "a.png"), card("fr-b", "b.png")]).size).toBe(0);
    });

    test("one path in two analyses is two files", () => {
        const cardOf = (analysisId: string): FileReferencePart => ({
            type: "data-file-reference",
            id: `fr-${analysisId}`,
            files: [{ path: "runs/r1/qc.png", fromAnalysis: { analysisId, name: "Cohort" } }],
        });
        const ofB = cardOf("B");

        expect(supersededFileReferences([card("fr-a", "runs/r1/qc.png"), ofB, cardOf("C")]).size).toBe(0);
        expect([...supersededFileReferences([ofB, ofB])]).toEqual([[0, null]]);
    });
});
