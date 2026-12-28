import { describe, expect, it } from "bun:test";

import type { TableRegionPlace } from "../../contracts/file-regions.js";
import { ownBuffer } from "../../lib/host-workers.js";
import { runDecodeTask } from "../decode-tasks.js";

const LINES = Array.from({ length: 10 }, (_, at) => `G${at},${at}`);
const bytes = () => ownBuffer(Buffer.from(["gene,x", ...LINES].join("\n")));
const named = (...values: string[]): TableRegionPlace => ({
    ...{ kind: "table", sheet: null, nameColumn: "gene" },
    rule: { kind: "values", column: "gene", values },
});
const countWith = (places: TableRegionPlace[], cellBudget: number) =>
    runDecodeTask({ kind: "region-count", path: "/a/t.csv", bytes: bytes(), format: "csv", places, mostNames: 2, cellBudget });

describe("the count of the rows of a region", () => {
    it("scenario: A table that is read in part", async () => {
        const answer = await countWith([named("G1", "G9")], 4);
        expect(answer).toEqual({
            kind: "counts",
            counts: [{ status: "ok", count: 1, names: ["G1"], missing: { count: 1, names: ["G9"] }, read: { rows: 4, of: 10 } }],
        });
    });

    it("gives the first names only, and the count of all", async () => {
        const answer = await countWith([named("G1", "G2", "G3", "A", "B", "C")], 1_000);
        expect(answer).toMatchObject({ counts: [{ count: 3, names: ["G1", "G2"], missing: { count: 3, names: ["A", "B"] }, read: { rows: 10, of: 10 } }] });
    });

    it("counts a region whose name column is gone, with no name", async () => {
        const answer = await countWith([{ ...named("G1"), nameColumn: "symbol" }], 1_000);
        expect(answer).toMatchObject({ counts: [{ status: "ok", count: 1, names: [] }] });
    });
});
