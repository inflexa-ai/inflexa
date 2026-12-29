import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import { parseJsonAs } from "../../lib/parse-json.js";
import { readTableCell, readTypedCell } from "../table-cell.js";

/** A number is a text in the fixture, because JSON has no infinity. */
const OddCells = z.array(
    z.discriminatedUnion("kind", [
        z.strictObject({ text: z.string(), kind: z.enum(["missing", "text"]) }),
        z.strictObject({ text: z.string(), kind: z.literal("number"), value: z.string() }),
    ]),
);

describe("scenario: An odd file", () => {
    it("the data reader has the same odd cells", async () => {
        const textOf = (path: string): Promise<string> => readFile(new URL(path, import.meta.url), "utf8");
        const mine = await textOf("../__fixtures__/odd-cells.json");
        expect(await textOf("../../../../images/data-reader/tests/fixtures/odd-cells.json")).toBe(mine);
    });

    it("reads each odd cell as the fixture says", async () => {
        const cells = parseJsonAs(await readFile(new URL("../__fixtures__/odd-cells.json", import.meta.url), "utf8"), OddCells);

        const read = cells
            .map(({ text }) => ({ text, ...readTableCell(text) }))
            .map((cell) => (cell.kind === "number" ? { ...cell, value: String(cell.value) } : cell));

        expect(read).toEqual(cells);
    });
});

describe("a value of a file with types", () => {
    it.each([
        ["007", "007"],
        ["NA", "NA"],
        [1.5, 1.5],
        [Number.NEGATIVE_INFINITY, Number.NEGATIVE_INFINITY],
        [Number.NaN, undefined],
        [null, undefined],
        [undefined, undefined],
        [true, "true"],
        [7n, 7],
        [2n ** 53n, 2 ** 53],
        [2n ** 53n + 1n, "9007199254740993"],
        [-(2n ** 53n), -(2 ** 53)],
        [-(2n ** 53n) - 1n, "-9007199254740993"],
        [new Date(0), "1970-01-01T00:00:00.000Z"],
        [{ nested: 1 }, undefined],
    ])("%p reads as %p", (value, cell) => {
        expect(readTypedCell(value)).toBe(cell);
    });
});
