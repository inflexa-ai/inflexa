import { err, ok, type Result } from "neverthrow";

import type { ViewChart } from "../contracts/view.js";
import { nullProtoRecord } from "../lib/null-proto.js";
import type { Cell, ChartRow, SeriesRows } from "./chart.js";
import { arithmeticMean, cellName, pValueRangeFault, toNumber } from "./figures/common.js";
import { shortText, type ViewFacts } from "./view-facts.js";
import { cellOf, setTest, type ViewColumn, type ViewTable } from "./view-rows.js";

const MAX_STATISTIC_ROWS = 200_000;

export type CalculatedChart = {
    readonly rows: readonly ChartRow[];
    readonly encoding: { readonly x: string; readonly y: string; readonly group?: string };
    readonly places?: SeriesRows;
    readonly facts: NonNullable<ViewFacts["statistics"]>;
};

export function viewStatistics(chart: ViewChart, table: ViewTable, shown: readonly number[]): Result<CalculatedChart | undefined, string> {
    const column = (name: string | undefined): ViewColumn | undefined => (name === undefined ? undefined : table.columns.get(name));
    const bounded = (): Result<readonly number[], string> => {
        if (shown.length <= MAX_STATISTIC_ROWS) return ok(shown);
        const limit = `the ${chart.type} calculation takes at most ${MAX_STATISTIC_ROWS.toLocaleString("en-US")} matching rows; nothing was drawn`;
        return err(
            chart.type === "qq"
                ? `${limit}. Compute the QQ quantiles over all rows under study. Pass the finished x and y coordinates. Keep the full set of p values when you compute ranks.`
                : limit,
        );
    };

    switch (chart.type) {
        case "roc": {
            if (chart.score === undefined && chart.class === undefined && chart.positive === undefined) break;
            const score = column(chart.score);
            const observed = column(chart.class);
            if (score === undefined || observed === undefined) return err("ROC from raw rows needs the score and class columns; nothing was drawn");
            const positive = chart.positive;
            if (positive === undefined) return err("ROC from raw rows needs the positive class value; nothing was drawn");
            return bounded().andThen((places) => rocFromRows(score, observed, positive, places));
        }
        case "qq": {
            if (chart.p === undefined) break;
            const p = column(chart.p);
            if (p === undefined) return err("QQ from raw rows needs its p-value column; nothing was drawn");
            return bounded().andThen((places) => qqFromRows(p, places));
        }
        case "line": {
            if (chart.aggregate === undefined) break;
            const x = column(chart.x);
            const y = column(chart.y);
            const group = column(chart.group);
            if (x === undefined || y === undefined) return err("a line of means needs the x and y columns; nothing was drawn");
            if (chart.group !== undefined && group === undefined) return err("the group column of the line of means is missing; nothing was drawn");
            return bounded().andThen((places) => lineMeans(x, y, group, places));
        }
        default:
            break;
    }
    return ok(undefined);
}

function rocFromRows(score: ViewColumn, observed: ViewColumn, positive: string, shown: readonly number[]): Result<CalculatedChart, string> {
    const classes = new Set<string>();
    const samples: { score: number; positive: boolean }[] = [];
    let positives = 0;
    const matchesPositive = setTest(observed, [positive]);
    const held = (): string =>
        `the column "${shortText(observed.name)}" holds ${[...classes].map((label) => `"${shortText(label, 60)}"`).join(", ")} among rows with scores`;
    for (const index of shown) {
        const value = toNumber(cellOf(score, index));
        const label = cellName(cellOf(observed, index));
        if (value === null || label === undefined) continue;
        const isPositive = matchesPositive(index);
        classes.add(label);
        if (classes.size > 2) return err(`ROC needs exactly two classes, and ${held()}; nothing was drawn`);
        samples.push({ score: value, positive: isPositive });
        if (isPositive) positives += 1;
    }
    if (samples.length === 0) return err("ROC has no rows with a finite score and a class; nothing was drawn");
    if (positives === 0) return err(`the positive class "${shortText(positive)}" is absent, and ${held()}; nothing was drawn`);
    if (classes.size !== 2) return err(`ROC needs exactly two classes, and ${held()}; nothing was drawn`);

    const negatives = samples.length - positives;
    samples.sort((a, b) => b.score - a.score);
    const rows: ChartRow[] = [{ fpr: 0, tpr: 0 }];
    let tp = 0;
    let fp = 0;
    let lastTp = 0;
    let lastFp = 0;
    let twiceArea = 0;
    for (const [index, sample] of samples.entries()) {
        if (sample.positive) tp += 1;
        else fp += 1;
        if (sample.score === samples[index + 1]?.score) continue;
        // The trapezoid on counts keeps the sum exact, including half credit for each tied positive and negative.
        twiceArea += (fp - lastFp) * (tp + lastTp);
        rows.push({ fpr: fp / negatives, tpr: tp / positives });
        lastFp = fp;
        lastTp = tp;
    }
    return ok({
        rows,
        encoding: { x: "fpr", y: "tpr" },
        facts: {
            kind: "roc",
            used: samples.length,
            leftOut: shown.length - samples.length,
            positive: shortText(positive),
            auc: twiceArea / (2 * negatives * positives),
        },
    });
}

export function statisticSourceRows(rows: SeriesRows | undefined, places: SeriesRows): SeriesRows | undefined {
    if (!(rows instanceof Uint32Array)) return rows;
    const source = <Place>(indexes: ArrayLike<Place>, place: number): Place => {
        const found = indexes[place];
        if (found === undefined) throw new Error("a calculated point has no source row");
        return found;
    };
    return places instanceof Uint32Array ? Uint32Array.from(rows, (place) => source(places, place)) : Array.from(rows, (place) => source(places, place));
}

function qqFromRows(column: ViewColumn, shown: readonly number[]): Result<CalculatedChart, string> {
    const samples: { p: number; place: number }[] = [];
    for (const [place, index] of shown.entries()) {
        const cell = cellOf(column, index);
        const fault = pValueRangeFault(column.name, cell);
        if (fault !== undefined) return err(fault);
        const p = toNumber(cell);
        if (p !== null && p > 0 && p < 1) samples.push({ p, place });
    }
    const used = samples.length;
    if (used === 0) return err("QQ needs at least one p value strictly between 0 and 1; nothing was drawn");
    samples.sort((a, b) => a.p - b.p || a.place - b.place);
    const offset = used <= 10 ? 3 / 8 : 1 / 2;
    const rows = samples.map(({ p }, rank) => ({
        expected: -Math.log10((rank + 1 - offset) / (used + 1 - 2 * offset)),
        observed: -Math.log10(p),
    }));
    return ok({
        rows,
        encoding: { x: "expected", y: "observed" },
        places: Uint32Array.from(samples, ({ place }) => place),
        facts: { kind: "qq", used, leftOut: shown.length - used },
    });
}

type MeanPoint = { x: Cell; group: Cell | undefined; values: number[]; places: number[] };

function lineMeans(x: ViewColumn, y: ViewColumn, group: ViewColumn | undefined, shown: readonly number[]): Result<CalculatedChart, string> {
    const byGroup = new Map<Cell | undefined, Map<Cell, MeanPoint>>();
    const points: MeanPoint[] = [];
    let used = 0;
    for (const [place, index] of shown.entries()) {
        const at = cellOf(x, index);
        const value = toNumber(cellOf(y, index));
        if (at === undefined || (typeof at === "number" ? !Number.isFinite(at) : at.trim() === "") || value === null) continue;
        const name = group === undefined ? undefined : cellOf(group, index);
        const byX = byGroup.get(name) ?? new Map<Cell, MeanPoint>();
        byGroup.set(name, byX);
        let point = byX.get(at);
        if (point === undefined) {
            point = { x: at, group: name, values: [], places: [] };
            byX.set(at, point);
            points.push(point);
        }
        point.values.push(value);
        point.places.push(place);
        used += 1;
    }
    if (used === 0) return err("a line of means needs a row with x and a finite y value; nothing was drawn");
    let meanColumn = "mean";
    while (meanColumn === x.name || meanColumn === group?.name) meanColumn += "+";
    const encoding: { x: string; y: string; group?: string } = { x: x.name, y: meanColumn };
    if (group !== undefined) encoding.group = group.name;
    const rows: ChartRow[] = [];
    for (const point of points) {
        const mean = arithmeticMean(point.values);
        if (!Number.isFinite(mean)) return err("a mean is outside the finite numeric range of the chart; nothing was drawn");
        const row: ChartRow = nullProtoRecord();
        row[x.name] = point.x;
        row[meanColumn] = mean;
        if (group !== undefined && point.group !== undefined) row[group.name] = point.group;
        rows.push(row);
    }
    return ok({
        rows,
        encoding,
        places: points.map(({ places }) => Uint32Array.from(places)),
        facts: { kind: "line", used, leftOut: shown.length - used },
    });
}
