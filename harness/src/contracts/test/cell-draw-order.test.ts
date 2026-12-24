import { describe, expect, it } from "bun:test";

import { DRAW_SLICES, drawSliceOf } from "../cell-draw-order.js";

describe("the draw slice of a cell", () => {
    it.each([
        [0, 2],
        [1, 3],
        [2, 1],
        [3, 3],
        [4, 0],
        [5, 1],
        [6, 4],
        [7, 2],
        [8, 0],
        [9, 0],
        [10, 1],
        [100, 1],
        [1_000, 4],
        [9_999, 1],
        [100_000, 2],
        [499_999, 1],
    ])("scenario: The same slice in the app and in the harness, for the cell %d", (index, slice) => {
        expect(drawSliceOf(index)).toBe(slice);
    });

    it("scenario: Thinner slices to the top", () => {
        const counts = Array.from({ length: DRAW_SLICES }, () => 0);
        for (let index = 0; index < 100_000; index += 1) counts[drawSliceOf(index)] = (counts[drawSliceOf(index)] ?? 0) + 1;

        expect(counts).toEqual([40_089, 24_045, 14_424, 8_609, 5_038, 3_109, 1_901, 1_108, 673, 395, 242, 147, 95, 59, 22, 44]);
    });
});
