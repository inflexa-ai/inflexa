/**
 * The embedding of cells over excerpts of the PBMC 3k and the Kang 2018 tables.
 */

import { describe, expect, it } from "bun:test";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { DRAW_SLICES, drawSliceOf } from "../../../contracts/cell-draw-order.js";
import { deriveChartOption, deriveChart, type ChartRow, type DerivedChart, type EchartOption } from "../../chart.js";
import { CHART_PALETTE, CHART_WIDE_PALETTE, SEQUENTIAL_RAMP } from "../../design.js";
import { EMBEDDING_GROUND, EMBEDDING_LARGE_CELLS, EMBEDDING_OPACITY, embeddingPointPx, MAX_MIXED_LAYERS } from "../embedding.js";
import { optionArray, optionAt, optionList, optionNumber, optionNumberRows, optionOf, optionsOf, pointRows, seriesOf } from "../../test/options.js";

type Encoding = NonNullable<ChartBlock["encoding"]>;

const HASH = `sha256:${"c".repeat(64)}`;

function block(encoding: Encoding, extra: Partial<ChartBlock> = {}): ChartBlock {
    return { kind: "chart", id: "e1", binding: { kind: "artifact-table", path: "cells.csv", hash: HASH }, chartType: "embedding", encoding, ...extra };
}

function asObj(value: unknown): EchartOption {
    return optionOf(value);
}

function firstSeries(option: EchartOption): EchartOption {
    const [points] = seriesOf(option);
    if (points === undefined) throw new Error("the option holds no series");
    return points;
}

function firstAxis(option: EchartOption, key: "xAxis" | "yAxis"): EchartOption {
    const [axis] = optionsOf(option[key]);
    if (axis === undefined) throw new Error(`the option holds no ${key}`);
    return axis;
}

function firstOf<T>(items: readonly T[], label: string): T {
    const [first] = items;
    if (first === undefined) throw new Error(`the option holds no ${label}`);
    return first;
}

/** PBMC 3k cells of three clusters, from the gallery table: the embedding and the LYZ expression. */
const PBMC: ChartRow[] = [
    { cell_id: "AAACATACAACCAC-1", UMAP_1: 1.35285573560809, UMAP_2: 2.26612718696679, cluster: "CD4 T", LYZ: 0.6931472 },
    { cell_id: "AAACATTGATCAGC-1", UMAP_1: 2.165888749165179, UMAP_2: -0.2448122627872643, cluster: "CD4 T", LYZ: 1.0986123 },
    { cell_id: "AAACGCACTGGTAC-1", UMAP_1: 1.9, UMAP_2: 1.1, cluster: "CD4 T", LYZ: 0 },
    { cell_id: "AAACATTGAGCTAC-1", UMAP_1: -0.47802448287846216, UMAP_2: 7.877304234882818, cluster: "B", LYZ: 1.3862944 },
    { cell_id: "AAACTTGAAAAACG-1", UMAP_1: -0.2, UMAP_2: 8.4, cluster: "B", LYZ: 0 },
    { cell_id: "AAACCGTGCTTCCG-1", UMAP_1: -8.69549315663449, UMAP_2: 4.516540904583949, cluster: "CD14 Monocytes", LYZ: 3.218876 },
    { cell_id: "AAAGAGACGGACTT-1", UMAP_1: -8.1, UMAP_2: 3.9, cluster: "CD14 Monocytes", LYZ: 4.1 },
];

describe("the embedding figure", () => {
    const option = deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", group: "cluster" }), PBMC)._unsafeUnwrap();

    it("hides each axis part, and names the two dimensions in a key at the bottom left corner", () => {
        const xAxis = firstAxis(option, "xAxis");
        const yAxis = firstAxis(option, "yAxis");
        for (const axis of [xAxis, yAxis]) {
            expect([asObj(axis.axisLine).show, asObj(axis.axisTick).show, asObj(axis.axisLabel).show, asObj(axis.splitLine).show]).toEqual([
                false,
                false,
                false,
                false,
            ]);
            expect(axis.nameLocation).toBe("start");
        }
        expect([xAxis.name, yAxis.name, yAxis.nameRotate]).toEqual(["UMAP_1 →", "UMAP_2 →", 90]);
    });

    it("gives the two axes one length of data on a square grid", () => {
        const xAxis = firstAxis(option, "xAxis");
        const yAxis = firstAxis(option, "yAxis");
        expect(optionNumber(xAxis.max) - optionNumber(xAxis.min)).toBeCloseTo(optionNumber(yAxis.max) - optionNumber(yAxis.min), 9);
        const grid = firstOf(optionArray(option, "grid"), "grid");
        expect(grid.width).toBe(grid.height);
    });

    it("sizes each point by the scanpy rule, bounded to 1 to 6 px, with a light opacity", () => {
        expect(embeddingPointPx(2638)).toBe(6);
        expect(embeddingPointPx(20000)).toBe(3.7);
        expect(embeddingPointPx(2_000_000)).toBe(1);
        const cells = seriesOf(option).filter((entry) => entry.silent !== true);
        expect(cells.every((entry) => entry.symbolSize === 6 && asObj(entry.itemStyle).opacity === EMBEDDING_OPACITY)).toBe(true);
    });

    it("names each category on the data at the median of its cells, and draws no legend", () => {
        const names = seriesOf(option).find((entry) => entry.silent === true);
        expect(names?.data).toEqual([
            { value: [1.9, 1.1], name: "CD4 T" },
            { value: [-0.339012241439, 8.13865211744], name: "B" },
            { value: [-8.39774657832, 4.20827045229], name: "CD14 Monocytes" },
        ]);
        expect(asObj(names?.label).formatter).toBe("{b}");
        expect(option.legend).toEqual({ show: false });
    });

    it("takes the wide palette past eight categories", () => {
        const rows: ChartRow[] = Array.from({ length: 9 }, (_row, index) => ({ UMAP_1: index, UMAP_2: index, cluster: `c${index}` }));
        expect(deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", group: "cluster" }), rows)._unsafeUnwrap().color).toEqual([...CHART_WIDE_PALETTE]);
    });

    it("refuses an embedding that colors by neither channel", () => {
        expect(deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2" }), PBMC)._unsafeUnwrapErr().detail).toBe(
            'The embedding colors its cells by a "group" channel or by a "color" channel. Name one of the two.',
        );
    });
});

describe("the continuous color of an embedding", () => {
    const option = deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", color: "LYZ" }), PBMC)._unsafeUnwrap();
    const map = firstOf(optionArray(option, "visualMap"), "visual map");

    it("draws a zero in the gray ground and clips the scale at the 99th percentile", () => {
        // The linear 99th percentile of the seven values, between 3.218876 and 4.1.
        const clip = 3.218876 + (4.1 - 3.218876) * 0.94;
        expect(map.min).toBe(0);
        expect(map.max).toBeCloseTo(clip, 9);
        expect(map.range).toEqual([0.6931472, map.max]);
        expect(map.outOfRange).toEqual({ color: EMBEDDING_GROUND });
        expect(map.inRange).toEqual({ color: [...SEQUENTIAL_RAMP] });
        expect(map.calculable).toBe(false);
        expect(asObj(option).visualMap).toBeDefined();
    });

    it("widens the band of the scale to a long scale title, thus the narrowed body never cuts the title", () => {
        const title = "LYZ (log-normalized)";
        const labeled: ChartBlock = {
            ...block({ x: "UMAP_1", y: "UMAP_2", color: "LYZ" }),
            binding: { kind: "artifact-table", path: "cells.csv", hash: HASH, columnLabels: { LYZ: title } },
        };
        const render = deriveChart(labeled, PBMC, undefined)._unsafeUnwrap();
        const scaleLeft = firstOf(optionsOf(render.option.visualMap), "visual map").left;
        const media = optionArray(render.option, "media");
        // The body takes the width of the chosen rule, and the title of the scale ends inside it.
        const chosen = media
            .filter((rule) => {
                const minHeight = asObj(rule.query).minHeight;
                return asObj(rule.query).maxWidth === undefined && (minHeight === undefined ? 0 : optionNumber(minHeight)) <= render.bodyPx;
            })
            .pop();
        const chosenMaps = chosen === undefined ? [] : optionList(optionAt(chosen, "option").visualMap);
        const left = Number(chosenMaps[0] === undefined ? scaleLeft : optionOf(chosenMaps[0]).left);
        expect(optionNumber(render.widthPx)).toBeGreaterThanOrEqual(left + title.length * 12 * 0.6);
    });

    it("keeps a continuous color off the large path, which reads no per-point color, and a group on it", () => {
        const rows: ChartRow[] = Array.from({ length: EMBEDDING_LARGE_CELLS }, (_row, index) => ({
            UMAP_1: (index % 250) / 10,
            UMAP_2: Math.floor(index / 250) / 10,
            ISG15: (index % 97) / 10,
            cluster: `c${index % 4}`,
        }));
        const colored = seriesOf(deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", color: "ISG15" }), rows)._unsafeUnwrap());
        expect(colored.length).toBeGreaterThan(0);
        expect(colored.every((entry) => entry.large === false)).toBe(true);
        const grouped = seriesOf(deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", group: "cluster" }), rows)._unsafeUnwrap());
        expect(grouped.filter((entry) => entry.silent !== true).every((entry) => entry.large === true)).toBe(true);
    });

    it("draws the high values on top", () => {
        const colors = optionNumberRows(firstSeries(option).data).map((item) => optionNumber(item[2]));
        expect(colors).toEqual([0, 0, 0.6931472, 1.0986123, 1.3862944, 3.218876, 4.1]);
    });
});

describe("the order of the cells of an embedding", () => {
    const mapOf = (rows: readonly ChartRow[], encoding: Encoding = {}) =>
        deriveChart(block({ x: "x", y: "y", group: "cluster", ...encoding }), rows)._unsafeUnwrap();

    /** The points in the order in which they draw, the last one on top. */
    function drawnCells({ option, seriesRows }: DerivedChart): { row: number; place: string; name: unknown; color: unknown }[] {
        return seriesOf(option).flatMap(({ name, data, itemStyle, silent }, index) =>
            silent === true
                ? []
                : optionNumberRows(data).map((item, at) => ({
                      row: pointRows(seriesRows[index])[at] ?? -1,
                      place: item.slice(0, 2).join(" "),
                      name,
                      color: asObj(itemStyle).color,
                  })),
        );
    }

    it("scenario: Two groups in one place", () => {
        const rows = ["A", "B"].flatMap((cluster) => Array.from({ length: 4_000 }, (_, index) => ({ x: index % 20, y: Math.floor(index / 20) % 20, cluster })));

        const cells = drawnCells(mapOf(rows));

        const onTop = new Map(cells.map(({ place, name }) => [place, name]));
        const share = [...onTop.values()].filter((name) => name === "A").length / onTop.size;
        expect(onTop.size).toBe(400);
        expect(share).toBeGreaterThan(0.35);
        expect(share).toBeLessThan(0.65);
        expect(cells.map(({ row }) => row).sort((a, b) => a - b)).toEqual([...rows.keys()]);
        for (const { row, name, place } of cells) expect([name, place]).toEqual([rows[row]?.cluster, `${String(rows[row]?.x)} ${String(rows[row]?.y)}`]);
    });

    it("draws the slices from the bottom to the top, and the groups change their turn", () => {
        const names = ["A", "B", "C"];
        const rows = Array.from({ length: 3_000 }, (_, index) => ({ x: index, y: index, cluster: names[index % 3] ?? "" }));

        const cells = drawnCells(mapOf(rows));

        const slices = cells.map(({ row }) => drawSliceOf(row));
        expect(slices).toEqual([...slices].sort((a, b) => a - b));
        const turns = [0, 1, 2, 3].map((slice) => [...new Set(cells.filter(({ row }) => drawSliceOf(row) === slice).map(({ name }) => name))]);
        expect(turns).toEqual([
            ["A", "B", "C"],
            ["C", "A", "B"],
            ["B", "C", "A"],
            ["A", "B", "C"],
        ]);
    });

    it("two groups with one name in the legend have two turns", () => {
        const names = ["T_cell", "T cell", "B"];
        const rows = Array.from({ length: 3_000 }, (_, index) => ({ x: index, y: index, cluster: names[index % 3] ?? "" }));

        const cells = drawnCells(mapOf(rows));

        const turnsIn = (slice: number) => [...new Set(cells.filter(({ row }) => drawSliceOf(row) === slice).map(({ row }) => rows[row]?.cluster))];
        expect([0, 1, 2].map(turnsIn)).toEqual([
            ["T_cell", "T cell", "B"],
            ["B", "T_cell", "T cell"],
            ["T cell", "B", "T_cell"],
        ]);
    });

    it("scenario: A group with its first cell in a high slice", () => {
        // The cells 0 to 3 are in the slices 2, 3, 1, and 3. In the slice 3, the group B has the place (1 + 3) % 4, and D has (3 + 3) % 4.
        const rows = ["A", "B", "C", "D"].map((cluster, index) => ({ x: index, y: index, cluster }));

        const cells = drawnCells(mapOf(rows));

        expect(cells.map(({ name }) => name)).toEqual(["C", "A", "B", "D"]);
        const colors = new Map(cells.map(({ name, color }) => [name, color]));
        expect(rows.map(({ cluster }) => colors.get(cluster))).toEqual([...CHART_PALETTE.slice(0, 4)]);
    });

    it("draws each panel of a facet in the same order", () => {
        const rows = Array.from({ length: 600 }, (_, index) => ({
            x: index,
            y: index,
            cluster: `c${String(index % 2)}`,
            arm: index < 300 ? "control" : "treated",
        }));

        const map = mapOf(rows, { facet: "arm" });

        for (const panel of [0, 1]) {
            const slices = seriesOf(map.option).flatMap(({ xAxisIndex, silent }, index) =>
                xAxisIndex === panel && silent !== true ? pointRows(map.seriesRows[index]).map(drawSliceOf) : [],
            );
            expect(slices).toHaveLength(300);
            expect(slices).toEqual([...slices].sort((a, b) => a - b));
        }
    });

    it("scenario: A column with a value for nearly each cell", () => {
        const mapWith = (groups: number) => {
            const rows = Array.from({ length: 6_400 }, (_, index) => ({ x: index, y: index, cluster: `c${String(index % groups)}` }));
            return seriesOf(mapOf(rows).option).filter(({ silent }) => silent !== true);
        };

        expect(mapWith(MAX_MIXED_LAYERS / DRAW_SLICES).length).toBeGreaterThan(MAX_MIXED_LAYERS / DRAW_SLICES);
        expect(mapWith(MAX_MIXED_LAYERS / DRAW_SLICES + 1)).toHaveLength(MAX_MIXED_LAYERS / DRAW_SLICES + 1);
    });

    it("draws each layer of a large map as one path, also a layer of few cells", () => {
        const rows = Array.from({ length: EMBEDDING_LARGE_CELLS }, (_, index) => ({
            x: index % 250,
            y: Math.floor(index / 250),
            cluster: `c${String(index % 4)}`,
        }));

        const layers = seriesOf(mapOf(rows).option).filter(({ silent }) => silent !== true);

        expect(layers.length).toBeGreaterThan(4);
        expect(layers.every(({ large, largeThreshold }) => large === true && largeThreshold === 1)).toBe(true);
    });
});

describe("the facet of an embedding", () => {
    /** Kang 2018 cells of the two conditions, from the gallery table. */
    const KANG: ChartRow[] = [
        { UMAP_1: 8.23633975339041, UMAP_2: 1.5331460651541937, cell_type: "CD14+ Monocytes", condition: "control", ISG15: 0 },
        { UMAP_1: 9.455536072970489, UMAP_2: -1.2639282527779352, cell_type: "CD14+ Monocytes", condition: "control", ISG15: 0 },
        { UMAP_1: -1.686629587887666, UMAP_2: 3.7504578050757633, cell_type: "CD4 T cells", condition: "control", ISG15: 0 },
        { UMAP_1: 8.603572076083282, UMAP_2: 1.3854737099791754, cell_type: "CD14+ Monocytes", condition: "stimulated", ISG15: 1.3671056 },
        { UMAP_1: -2.1, UMAP_2: 4.2, cell_type: "CD4 T cells", condition: "stimulated", ISG15: 2.5 },
    ];
    const option = deriveChartOption(block({ x: "UMAP_1", y: "UMAP_2", color: "ISG15", facet: "condition" }), KANG)._unsafeUnwrap();

    it("draws one square for each condition, with one shared range", () => {
        const grids = optionArray(option, "grid");
        expect(grids.length).toBe(2);
        const [firstGrid] = grids;
        if (firstGrid === undefined) throw new Error("the option holds no grid");
        expect(grids.every((grid) => grid.width === firstGrid.width && grid.height === grid.width)).toBe(true);
        const [firstPanel, secondPanel] = optionArray(option, "xAxis").slice(0, 2);
        if (firstPanel === undefined || secondPanel === undefined) throw new Error("the option holds fewer than two x axes");
        expect(firstPanel.min).toBe(secondPanel.min);
        expect(firstPanel.max).toBe(secondPanel.max);
    });

    it("names each panel over its square, and keys the dimensions under the first square alone", () => {
        const names = optionArray(option, "xAxis")
            .filter((axis) => axis.position === "top")
            .map((axis) => [axis.gridIndex, axis.name]);
        expect(names).toEqual([
            [0, "control"],
            [1, "stimulated"],
        ]);
        const second = optionArray(option, "xAxis")[1];
        if (second === undefined) throw new Error("the option holds no second x axis");
        expect(second.name).toBeUndefined();
    });

    it("keys the y dimension under the first square alone", () => {
        const [first, second] = optionArray(option, "yAxis");
        if (first === undefined || second === undefined) throw new Error("the option holds fewer than two y axes");
        expect(first.name).toBe("UMAP_2 →");
        expect(Object.hasOwn(second, "name")).toBe(false);
    });

    it("draws the zero cells of each panel in the ground", () => {
        const map = firstOf(optionArray(option, "visualMap"), "visual map");
        expect(map.seriesIndex).toEqual([0, 1]);
        expect(map.outOfRange).toEqual({ color: EMBEDDING_GROUND });
    });
});
