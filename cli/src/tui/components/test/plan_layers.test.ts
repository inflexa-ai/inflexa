import { describe, expect, test } from "bun:test";

import { groupStepsByLayer } from "../plan_layers.ts";

type Step = { id: string; depends_on: string[] };

const step = (id: string, depends_on: string[] = []): Step => ({ id, depends_on });

describe("groupStepsByLayer", () => {
    test("returns an empty list for an empty plan", () => {
        expect(groupStepsByLayer([])).toEqual([]);
    });

    test("groups a diamond DAG into L1, L2, L3 preserving input order within each layer", () => {
        const layers = groupStepsByLayer([step("qc"), step("de", ["qc"]), step("pathway", ["qc"]), step("report", ["de", "pathway"])]);
        expect(layers.map((l) => [l.label, l.steps.map((s) => s.id)])).toEqual([
            ["L1", ["qc"]],
            ["L2", ["de", "pathway"]],
            ["L3", ["report"]],
        ]);
    });

    test("ignores unknown dependencies and places cyclic steps in a trailing layer without hanging", () => {
        const layers = groupStepsByLayer([step("root", ["missing"]), step("a", ["b"]), step("b", ["a"])]);
        expect(layers.map((l) => [l.label, l.steps.map((s) => s.id)])).toEqual([
            ["L1", ["root"]],
            ["L2", ["a", "b"]],
        ]);
    });
});
