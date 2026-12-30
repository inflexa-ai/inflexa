import { describe, expect, it } from "bun:test";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";

import { viewOf, LESS, manyRows, drawingFolder } from "./drawings.js";

const { root, tools, refusalOf } = drawingFolder();

describe("a view has a bounded draw", () => {
    const BARS = { x: "pair", y: "value", group: "arm" };
    const LIMITED: ReadonlyArray<readonly [string, object, number]> = [
        ["bar chart has %s bars", { type: "bar", x: "name", y: "value" }, 30_000],
        ["bar chart has %s bars with an error bar", { type: "bar", x: "name", y: "value", low: "low", high: "high" }, 10_000],
        ["stacked bar chart has %s parts", { type: "stacked-bar", ...BARS }, 30_000],
        ["normalized bar chart has %s parts", { type: "normalized-bar", ...BARS }, 30_000],
        ["waterfall plot has %s bars", { type: "waterfall", x: "name", y: "value" }, 30_000],
        ["dot plot has %s dots", { type: "dotplot", x: "arm", y: "pair", size: "value" }, 7_500],
        ["lollipop plot has %s mutations", { type: "lollipop", x: "place", y: "value" }, 20_000],
        ["swimmer plot has %s periods and events", { type: "swimmer", y: "pair", low: "from", high: "to" }, 10_000],
        ["Sankey diagram has %s flows", { type: "sankey", x: "name", y: "arm", value: "value" }, 5_000],
        ["pie has %s slices", { type: "pie", group: "name", value: "value" }, 5_000],
        ["radar chart has %s corners", { type: "radar", x: "pair", y: "value", group: "arm" }, 5_000],
        ["forest plot has %s terms", { type: "forest", y: "name", x: "value", low: "low", high: "high" }, 3_000],
    ];

    it.each(LIMITED)("scenario: A chart with more marks than a picture shows: the %s", async (marks, chart, most) => {
        const path = `over-${String(most)}.csv`;
        await writeFile(join(root, path), manyRows(most + 2));

        expect(await refusalOf(viewOf(path, chart))).toBe(
            `the ${marks.replace("%s", (most + 2).toLocaleString("en-US"))}, and a picture shows at most ${most.toLocaleString("en-US")}; ${LESS}`,
        );
    });

    // The largest permitted picture can take longer than the default 5 s on a slow runner.
    it.each(LIMITED)(
        "scenario: A chart with as many marks as a picture shows, and long names: the %s",
        async (_marks, chart, most) => {
            const path = `at-${String(most)}.csv`;
            await writeFile(join(root, path), manyRows(most, 40));

            expect((await tools().draw(viewOf(path, chart))).shown).toBe(true);
        },
        20_000,
    );
});
