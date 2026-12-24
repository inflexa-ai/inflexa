import { describe, expect, it } from "bun:test";
import { readFile } from "node:fs/promises";
import { z } from "zod";

import { parseJsonAs } from "../../lib/parse-json.js";
import { readTableCell } from "../table-cell.js";

/** A number is a text in the fixture, because JSON has no infinity. */
const OddCells = z.array(
    z.discriminatedUnion("kind", [
        z.strictObject({ text: z.string(), kind: z.enum(["missing", "text"]) }),
        z.strictObject({ text: z.string(), kind: z.literal("number"), value: z.string() }),
    ]),
);

describe("scenario: An odd file", () => {
    it("reads each odd cell as the fixture says", async () => {
        const cells = parseJsonAs(await readFile(new URL("../__fixtures__/odd-cells.json", import.meta.url), "utf8"), OddCells);

        const read = cells
            .map(({ text }) => ({ text, ...readTableCell(text) }))
            .map((cell) => (cell.kind === "number" ? { ...cell, value: String(cell.value) } : cell));

        expect(read).toEqual(cells);
    });
});
