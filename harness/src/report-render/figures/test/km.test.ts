/**
 * The Kaplan-Meier figure: the step curves, the step band, the censor ticks, the number-at-risk table, the
 * median lines, and the statistics text.
 *
 * The rows are an excerpt of the survival curve of the NCCTG lung table, by sex, as `survfit` gives it.
 */

import { textOf } from "../../../lib/unknown-text.js";
import { describe, expect, it } from "bun:test";

import type { ChartBlock } from "../../../contracts/report-blocks.js";
import { deriveChartOption, deriveChart, type ChartInputs, type ChartRow, type EchartOption } from "../../chart.js";
import { CHART_BODY_MAX_PX, CHART_BODY_PX, CHART_PALETTE } from "../../design.js";
import { FIGURE_MODULES } from "../index.js";
import { KM_FIGURE } from "../km.js";
import { optionArray, optionAt, optionMaybe, optionNumberRows, optionOf, optionPairRows, seriesOf } from "../../test/options.js";

const HASH = `sha256:${"a".repeat(64)}`;

type Encoding = NonNullable<ChartBlock["encoding"]>;

const ENCODING: Encoding = { x: "time", y: "surv", group: "strata", low: "lower", high: "upper", censor: "n_censor", risk: "n_risk" };

/** One row of the curve table. */
function row(strata: string, time: number, surv: number, lower: number, upper: number, risk: number, censor: number): ChartRow {
    return { strata, time, surv, lower, upper, n_risk: risk, n_censor: censor };
}

const ROWS: ChartRow[] = [
    row("Female", 0, 1, 1, 1, 90, 0),
    row("Female", 5, 0.989, 0.924, 0.998, 90, 0),
    row("Female", 60, 0.978, 0.914, 0.994, 89, 0),
    row("Female", 371, 0.509, 0.386, 0.619, 30, 1),
    row("Female", 426, 0.489, 0.366, 0.602, 26, 3),
    row("Female", 765, 0.083, 0.019, 0.212, 3, 1),
    row("Male", 0, 1, 1, 1, 138, 0),
    row("Male", 11, 0.971, 0.924, 0.989, 138, 0),
    row("Male", 270, 0.494, 0.406, 0.576, 59, 0),
    row("Male", 883, 0.036, 0.009, 0.097, 3, 1),
];

/** A km block with the given encoding and extra members. */
function kmBlock(encoding: Encoding = ENCODING, extra: Partial<ChartBlock> = {}): ChartBlock {
    return { kind: "chart", id: "km1", binding: { kind: "artifact-table", path: "km_curve.csv", hash: HASH }, chartType: "km", encoding, ...extra };
}

/** The log-rank statistic of a block, bound to the p column of the test table. */
const LOGRANK: NonNullable<ChartBlock["statistics"]> = [
    { label: "Log-rank p", value: { kind: "artifact-value", path: "logrank.csv", hash: HASH, locator: { column: "pvalue", row: 0 } } },
];

/** Derive one km block through the figure module. */
function derive(block: ChartBlock, rows: readonly ChartRow[] = ROWS, inputs: ChartInputs = {}): EchartOption {
    return deriveChartOption(block, rows, undefined, inputs, { figures: { km: KM_FIGURE } })._unsafeUnwrap();
}

/** The refusal text of one km block. */
function refusal(block: ChartBlock, rows: readonly ChartRow[] = ROWS): string {
    return deriveChartOption(block, rows, undefined, {}, { figures: { km: KM_FIGURE } })._unsafeUnwrapErr().detail;
}

/** The series of one option. */
/** The series of one option that draw on the grid of the given index. */
function onGrid(option: EchartOption, grid: number): EchartOption[] {
    return seriesOf(option).filter((series) => (series.xAxisIndex ?? 0) === grid);
}

function firstSeries(option: EchartOption): EchartOption {
    const [points] = seriesOf(option);
    if (points === undefined) throw new Error("the option holds no series");
    return points;
}

function firstAxis(option: EchartOption, key: "xAxis" | "yAxis"): EchartOption {
    const [axis] = optionArray(option, key);
    if (axis === undefined) throw new Error(`the option holds no ${key}`);
    return axis;
}

function firstOf<T>(items: readonly T[], label: string): T {
    const [first] = items;
    if (first === undefined) throw new Error(`no ${label}`);
    return first;
}

describe("the km figure", () => {
    it("registers for the km chart type", () => {
        expect(FIGURE_MODULES.km).toBe(KM_FIGURE);
    });

    it("draws each group as a step line from 1 at time 0, in the palette order", () => {
        const option = derive(kmBlock());
        const lines = seriesOf(option).filter(
            (series) => series.type === "line" && series.step === "end" && series.areaStyle === undefined && series.silent !== true,
        );
        expect(lines.map((series) => series.name)).toEqual(["Female", "Male"]);
        expect(firstOf(lines, "step line").data).toEqual([
            [0, 1],
            [5, 0.989],
            [60, 0.978],
            [371, 0.509],
            [426, 0.489],
            [765, 0.083],
        ]);
        expect(lines.map((series) => optionAt(series, "lineStyle").color)).toEqual([CHART_PALETTE[0], CHART_PALETTE[1]]);
    });

    it("starts a curve at 1 at time 0 where the table holds no row at time 0", () => {
        const option = derive(kmBlock({ x: "time", y: "surv" }), [
            { time: 5, surv: 0.9 },
            { time: 9, surv: 0.7 },
        ]);
        expect(firstSeries(option).data).toEqual([
            [0, 1],
            [5, 0.9],
            [9, 0.7],
        ]);
    });

    it("draws the band between the two bounds as a step band under each curve", () => {
        const option = derive(kmBlock());
        const band = seriesOf(option).filter((series) => series.stack === "km-band-1");
        expect(band).toHaveLength(2);
        expect(band.every((series) => series.step === "end" && series.silent === true && series.name === "Male")).toBe(true);
        const [lowerBand, upperBand] = band;
        if (lowerBand === undefined || upperBand === undefined) throw new Error("the band drew fewer than two series");
        expect(lowerBand.data).toEqual([
            [0, 1],
            [11, 0.924],
            [270, 0.406],
            [883, 0.009],
        ]);
        expect(optionNumberRows(upperBand.data).map(([time, span]) => [time, Number(span?.toFixed(3))])).toEqual([
            [0, 0],
            [11, 0.065],
            [270, 0.17],
            [883, 0.088],
        ]);
        expect(upperBand.areaStyle).toEqual({ color: CHART_PALETTE[1], opacity: 0.2 });
    });

    it("carries a tick on the curve at each row whose censor count is above zero", () => {
        const option = derive(kmBlock());
        const ticks = seriesOf(option).filter((series) => series.type === "scatter" && (series.xAxisIndex ?? 0) === 0);
        expect(ticks.map((series) => [series.name, series.symbol, series.data])).toEqual([
            [
                "Female",
                "rect",
                [
                    [371, 0.509],
                    [426, 0.489],
                    [765, 0.083],
                ],
            ],
            ["Male", "rect", [[883, 0.036]]],
        ]);
    });

    it("prints the number at risk under the plot at each tick of the time axis", () => {
        const option = derive(kmBlock());
        const xAxes = optionArray(option, "xAxis");
        const [timeAxis, riskAxis] = xAxes;
        if (timeAxis === undefined || riskAxis === undefined) throw new Error("the option holds fewer than two x axes");
        expect([timeAxis.min, timeAxis.max, timeAxis.interval]).toEqual([0, 883, 200]);
        expect([riskAxis.min, riskAxis.max, riskAxis.interval]).toEqual([0, 883, 200]);
        // The axis ends at the last time, and a label there would crowd the tick at 800.
        expect(timeAxis.axisLabel).toEqual({ showMaxLabel: false, interval: 0 });
        expect(optionArray(option, "graphic").map((element) => optionAt(element, "style").text)).toEqual(["Number at risk"]);
        const table = optionArray(option, "yAxis")[1];
        if (table === undefined) throw new Error("the option holds no risk table axis");
        expect(table.inverse).toBe(true);
        expect(table.data).toEqual([
            { value: "Female", textStyle: { color: CHART_PALETTE[0] } },
            { value: "Male", textStyle: { color: CHART_PALETTE[1] } },
        ]);
        // The risk of the first row at or after each tick, and 0 past the last row of the group.
        const counts = onGrid(option, 1).map((series) => optionArray(series, "data").map((item) => [item.value, item.name]));
        expect(counts).toEqual([
            [
                [[0, 0], "90"],
                [[200, 0], "30"],
                [[400, 0], "26"],
                [[600, 0], "3"],
                [[800, 0], "0"],
            ],
            [
                [[0, 1], "138"],
                [[200, 1], "59"],
                [[400, 1], "3"],
                [[600, 1], "3"],
                [[800, 1], "3"],
            ],
        ]);
    });

    it("prints a count at each tick of a time axis whose step is a decimal, and a label at an end on a tick", () => {
        const rows = [
            { arm: "A", time: 0, surv: 1, n_risk: 10 },
            { arm: "A", time: 0.3, surv: 0.8, n_risk: 8 },
            { arm: "A", time: 0.6, surv: 0.6, n_risk: 5 },
        ];
        const option = derive(kmBlock({ x: "time", y: "surv", group: "arm", risk: "n_risk" }), rows);
        const time = firstAxis(option, "xAxis");
        expect([time.max, time.interval, optionMaybe(time, "axisLabel")?.showMaxLabel]).toEqual([0.6, 0.2, undefined]);
        const counts = onGrid(option, 1).map((series) => optionArray(series, "data").map((item) => [item.value, item.name]));
        expect(counts).toEqual([
            [
                [[0, 0], "10"],
                [[0.2, 0], "8"],
                [[0.4, 0], "5"],
                [[0.6, 0], "5"],
            ],
        ]);
    });

    it("grows the body with each group past three, thus the plot keeps its height up to the largest body", () => {
        const layout = (groups: number): { bodyPx: number; plotPx: number } => {
            const rows = Array.from({ length: groups }, (_, group) => [
                { arm: `arm ${group}`, time: 0, surv: 1, n_risk: 20 },
                { arm: `arm ${group}`, time: 100, surv: 0.4, n_risk: 5 },
            ]).flat();
            const block = kmBlock({ x: "time", y: "surv", group: "arm", risk: "n_risk" });
            const render = deriveChart(block, rows, undefined, {}, { figures: { km: KM_FIGURE } })._unsafeUnwrap();
            const plot = optionArray(render.option, "grid")[0];
            if (plot === undefined) throw new Error("the render holds no plot grid");
            const share = 100 - Number.parseFloat(textOf(plot.top)) - Number.parseFloat(textOf(plot.bottom));
            return { bodyPx: render.bodyPx, plotPx: (render.bodyPx * share) / 100 };
        };
        const three = layout(3);
        expect(three.bodyPx).toBe(CHART_BODY_PX);
        const eight = layout(8);
        expect(eight.bodyPx).toBeGreaterThan(CHART_BODY_PX);
        expect(eight.plotPx).toBeCloseTo(three.plotPx, 0);
        const sixty = layout(60);
        expect(sixty.bodyPx).toBe(CHART_BODY_MAX_PX);
        expect(sixty.plotPx).toBeCloseTo(three.plotPx, 0);
    });

    it("draws no table where the block names no risk channel", () => {
        const { risk: _risk, ...encoding } = ENCODING;
        const option = derive(kmBlock(encoding));
        expect(Array.isArray(option.grid)).toBe(false);
        expect(onGrid(option, 1)).toEqual([]);
    });

    it("draws the median line at 0.5 to each curve that crosses it", () => {
        const option = derive(kmBlock());
        const median = seriesOf(option).find((series) => series.markLine !== undefined);
        const markLine = optionMaybe(optionOf(median), "markLine");
        if (markLine === undefined) throw new Error("the option holds no median mark line");
        expect(markLine.lineStyle).toEqual({ color: "#8c8c8c", width: 1, type: "dashed" });
        expect(markLine.data).toEqual([
            [{ coord: [0, 0.5] }, { coord: [426, 0.5] }],
            [{ coord: [426, 0.5] }, { coord: [426, 0] }],
            [{ coord: [270, 0.5] }, { coord: [270, 0] }],
        ]);
    });

    it("scenario: The event column as the probability", () => {
        const events = [1, 0, 1, 1, 0].map((status, index) => ({ time: index + 1, status, arm: "A" }));

        expect(refusal(kmBlock({ x: "time", y: "status", group: "arm" }), events)).toBe(
            'The km figure reads an event-free probability, which never rises over the time of a group. The "status" column rises from 0 to 1 at the time 3 of the group "A". ' +
                "A column of events is no curve: a view takes it as `event`, and a report needs the calculated curve.",
        );
        // Each group has its own curve, and a sum of products can rise by an error of the computer.
        const curves = [
            { time: 1, surv: 0.3, arm: "A" },
            { time: 1, surv: 0.9, arm: "B" },
            { time: 2, surv: 0.3 + 1e-12, arm: "A" },
        ];
        expect(derive(kmBlock({ x: "time", y: "surv", group: "arm" }), curves).series).toBeDefined();
    });

    it("draws two rows of one time from the higher to the lower probability", () => {
        const rows = [
            { time: 4, surv: 0.6 },
            { time: 4, surv: 0.8 },
            { time: 9, surv: 0.5 },
        ];

        expect(firstSeries(derive(kmBlock({ x: "time", y: "surv" }), rows)).data).toEqual([
            [0, 1],
            [4, 0.8],
            [4, 0.6],
            [9, 0.5],
        ]);
    });

    it.each([
        ["exactly 0.5", 0.5, [0.2], 7],
        // The product of 19/20, 18/19, and so on to 10/11 in the numbers of the computer.
        ["0.5 with the error of a product", 0.5000000000000001, [0.2], 7],
        ["0.5 with a censored row in its flat part", 0.5, [0.5, 0.2], 8],
        ["0.5 to its end", 0.5, [0.5], 6.5],
        ["under 0.5", 0.4999, [0.2], 5],
    ] as const)("takes the median as R does for a curve of %s", (_name, half, after, median) => {
        const shares = [0.8, half, ...after];
        const times = [2, 5, ...(after.length === 2 ? [8, 11] : shares[2] === 0.5 ? [8] : [9])];
        const option = derive(
            kmBlock({ x: "time", y: "surv" }),
            shares.map((surv, index) => ({ time: times[index] ?? 0, surv })),
        );

        const lines = seriesOf(option).flatMap((series) => optionPairRows(optionMaybe(series, "markLine")?.data ?? []));
        expect(lines.map(([, end]) => end.coord)).toEqual([
            [median, 0.5],
            [median, 0],
        ]);
    });

    it("draws no median line where no curve crosses 0.5", () => {
        const option = derive(kmBlock({ x: "time", y: "surv", group: "arm" }), [
            { arm: "A", time: 0, surv: 1 },
            { arm: "A", time: 10, surv: 0.8 },
        ]);
        expect(seriesOf(option).some((series) => series.markLine !== undefined)).toBe(false);
    });

    it("prints the statistics at the top right of the plot", () => {
        const option = derive(kmBlock(ENCODING, { statistics: LOGRANK }), ROWS, { statistics: [{ label: "Log-rank p", value: 0.00131116452035549 }] });
        const [text, title] = optionArray(option, "graphic");
        if (text === undefined || title === undefined) throw new Error("the option holds fewer than two graphic elements");
        expect([text.right, text.top, optionAt(text, "style").text]).toEqual(["7%", "12%", "Log-rank p = 0.0013"]);
        expect(optionAt(title, "style").text).toBe("Number at risk");
    });

    it("holds the survival axis from 0 to 1", () => {
        const option = derive(kmBlock());
        const survival = firstAxis(option, "yAxis");
        expect([survival.type, survival.min, survival.max, survival.name]).toEqual(["value", 0, 1, "Event-free probability"]);
    });

    it("shows the legend at the top for two groups, and no legend for one curve", () => {
        expect(optionAt(derive(kmBlock()), "legend").top).toBe(0);
        const single = derive(kmBlock({ x: "time", y: "surv", risk: "n_risk" }), ROWS.slice(0, 6));
        expect(single.legend).toEqual({ show: false });
        const riskAxis = optionArray(single, "yAxis")[1];
        if (riskAxis === undefined) throw new Error("the option holds no risk table axis");
        expect(riskAxis.data).toEqual([{ value: "", textStyle: { color: CHART_PALETTE[0] } }]);
    });
});

describe("the refusals of the km figure", () => {
    it("names an absent time channel", () => {
        expect(refusal(kmBlock({ y: "surv" }))).toBe('The km figure needs a column for the "x" channel.');
    });

    it("refuses a transform on a channel that the figure reads as it is", () => {
        expect(refusal(kmBlock({ ...ENCODING, y: { column: "surv", transform: "log10" } }))).toBe(
            'The km figure reads the "y" channel as a plain column, thus it takes no transform and no order.',
        );
    });

    it("refuses a column that no row holds", () => {
        expect(refusal(kmBlock({ ...ENCODING, censor: "n_censored" }))).toBe('The column "n_censored" is absent from every row.');
    });

    it("refuses a survival outside 0 to 1", () => {
        expect(refusal(kmBlock({ x: "time", y: "surv" }), [{ time: 0, surv: 100 }])).toBe(
            'The km figure reads a survival between 0 and 1, and the row 1 holds 100 in the "surv" column.',
        );
    });

    it("refuses a bound on the wrong side of the survival", () => {
        const rows = [row("Female", 0, 1, 1, 1, 90, 0), row("Female", 5, 0.9, 0.95, 0.99, 90, 0)];
        expect(refusal(kmBlock(), rows)).toBe(
            'The row 2 holds the interval from 0.95 to 0.99 around the survival 0.9. The "low" bound sits at or under the survival, and the "high" bound sits at or over it.',
        );
    });

    it("refuses a channel that the figure does not read", () => {
        expect(refusal(kmBlock({ ...ENCODING, label: "strata" }))).toBe('The km chart takes no "label" channel.');
    });
});
