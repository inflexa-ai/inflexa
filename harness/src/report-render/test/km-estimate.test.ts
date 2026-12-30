/** The Kaplan-Meier curve of a table with one row for each subject, against published values and the values of lifelines. */

import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

import { z } from "zod";

import { FileViewSchema } from "../../contracts/view.js";
import { endedBy } from "../../contracts/view-ends.js";
import type { ChartRow, EchartOption } from "../chart.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { kmEstimate } from "../km-estimate.js";
import { tooManyMarks } from "../mark-limits.js";
import { deriveView, type DerivedView } from "../derive-view.js";
import { viewTable, type ChartView } from "../view-rows.js";
import { workbenchChart } from "../workbench-chart.js";
import { optionArray, optionAt, optionMaybe, optionNumberRows, optionPairRows, seriesOf } from "./options.js";

const RAW = { type: "km", x: "time", event: "status", eventIs: ["1"], group: "arm" } as const;

function viewOf(chart: object, members: object = {}): ChartView {
    const view = FileViewSchema.parse({ kind: "table", source: { path: "/a/patients.csv" }, chart, ...members });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[]): ReturnType<typeof viewTable> => viewTable([...new Set(rows.flatMap((row) => Object.keys(row)))], rows, false);

const derive = (chart: object, rows: readonly ChartRow[], members: object = {}): ReturnType<typeof deriveView> =>
    deriveView(viewOf(chart, members), { table: tableOf(rows), trees: {} });
const drawn = (chart: object, rows: readonly ChartRow[], members: object = {}): DerivedView => derive(chart, rows, members)._unsafeUnwrap();
const refusal = (chart: object, rows: readonly ChartRow[], members: object = {}): string => derive(chart, rows, members)._unsafeUnwrapErr();

const inPlot = (option: EchartOption, name: string): EchartOption[] => seriesOf(option).filter((one) => one.name === name && (one.xAxisIndex ?? 0) === 0);

function curveOf({ option }: DerivedView, name: string): number[][] {
    const [line] = inPlot(option, name);
    return optionNumberRows(line?.data);
}

/** The lower and the upper limit at each time. */
function bandOf({ option }: DerivedView, name: string): number[][] {
    const [lower, span] = inPlot(option, name).filter((one) => typeof one.stack === "string");
    const spans = optionNumberRows(span?.data);
    return optionNumberRows(lower?.data).map(([time = 0, low = 0], index) => [time, low, low + (spans[index]?.[1] ?? 0)]);
}

const ticksOf = ({ option }: DerivedView, name: string): number[][] => optionNumberRows(inPlot(option, name).find(({ type }) => type === "scatter")?.data);

const risksOf = ({ option }: DerivedView): string[][] =>
    seriesOf(option)
        .filter((one) => one.xAxisIndex === 1)
        .map((one) => optionArray(one, "data").map((item) => z.string().parse(item.name)));

/** The time of each drop from 0.5 to the time axis. */
function mediansOf({ option }: DerivedView): unknown[] {
    const lines = seriesOf(option).flatMap((one) => optionPairRows(optionMaybe(one, "markLine")?.data ?? []));
    return lines.slice(1).map(([start]) => z.tuple([z.number(), z.number()]).parse(start.coord)[0]);
}

const rowsOf = (cells: readonly (readonly [number, number, string])[]): ChartRow[] => cells.map(([time, status, arm]) => ({ time, status, arm }));

/** The survival of patients with acute myelogenous leukemia (Miller 1981), `aml` of the R package `survival`. */
const AML = rowsOf([
    ...(
        [
            [9, 1],
            [13, 1],
            [13, 0],
            [18, 1],
            [23, 1],
            [28, 0],
            [31, 1],
            [34, 1],
            [45, 0],
            [48, 1],
            [161, 0],
        ] as const
    ).map(([t, e]) => [t, e, "Maintained"] as const),
    ...(
        [
            [5, 1],
            [5, 1],
            [8, 1],
            [8, 1],
            [12, 1],
            [16, 0],
            [23, 1],
            [27, 1],
            [30, 1],
            [33, 1],
            [43, 1],
            [45, 1],
        ] as const
    ).map(([t, e]) => [t, e, "Nonmaintained"] as const),
]);

const CurveSchema = z.array(z.tuple([z.number(), z.number(), z.number(), z.number(), z.number(), z.number()]));
const LifelinesSchema = z.record(
    z.string(),
    z.object({ rows: z.array(z.tuple([z.number(), z.number(), z.string()])), curves: z.record(z.string(), CurveSchema) }),
);
const LIFELINES = parseJsonAs(readFileSync(join(import.meta.dir, "../__fixtures__/lifelines-km.json"), "utf8"), LifelinesSchema);

describe("the curve of one row for each subject", () => {
    it("refuses one column as time and event", () => {
        expect(refusal({ ...RAW, x: "status" }, AML)).toBe("time and event must use different columns; nothing was drawn");
    });

    it("scenario: The published values of aml", () => {
        const chart = drawn(RAW, AML);
        const at = (name: string): number[][] => curveOf(chart, name).map(([time = 0, share = 0]) => [time, Number(share.toFixed(4))]);

        // The events of the published table. A time with only censored subjects keeps the value before it.
        const events = [9, 13, 18, 23, 31, 34, 48];
        expect(at("Maintained").filter(([time]) => time !== undefined && events.includes(time))).toEqual([
            [9, 0.9091],
            [13, 0.8182],
            [18, 0.7159],
            [23, 0.6136],
            [31, 0.4909],
            [34, 0.3682],
            [48, 0.1841],
        ]);
        expect(at("Nonmaintained").at(-1)).toEqual([45, 0]);
        expect(mediansOf(chart)).toEqual([31, 23]);
        expect(ticksOf(chart, "Maintained").map(([time]) => time)).toEqual([13, 28, 45, 161]);
        // At 0, 50, 100, and 150.
        expect(risksOf(chart)).toEqual([
            ["11", "1", "1", "1"],
            ["12", "0", "0", "0"],
        ]);
    });

    it.each(Object.entries(LIFELINES))("gives the values of lifelines for %s", (_name, { rows, curves }) => {
        const chart = drawn(RAW, rowsOf(rows));

        for (const [arm, wanted] of Object.entries(curves)) {
            // The curve starts at 1, and lifelines puts the events at 0 into its first row.
            const steps = wanted[0]?.[3] === 1 ? 0 : 1;
            const [curve, band] = [curveOf(chart, arm).slice(steps), bandOf(chart, arm).slice(steps)];
            expect(curve.map(([time]) => time)).toEqual(wanted.map(([time]) => time));
            for (const [index, [, , , survival, low, high]] of wanted.entries()) {
                expect(curve[index]?.[1]).toBeCloseTo(survival, 12);
                expect(band[index]?.[1]).toBeCloseTo(low, 12);
                expect(band[index]?.[2]).toBeCloseTo(high, 12);
            }
            const censored = wanted.filter(([, , count]) => count > 0).map(([time]) => time);
            expect(ticksOf(chart, arm).map(([time]) => time)).toEqual(censored);
        }
        const raw = viewOf(RAW).chart;
        if (raw.type !== "km") throw new Error("the test needs a survival chart");
        const steps = kmEstimate(raw, tableOf(rowsOf(rows)), [...rows.keys()])._unsafeUnwrap().rows;
        const countsOf = (arm: string): unknown[] =>
            steps
                .filter((step) => step.group === arm)
                .slice(1)
                .map((step) => [step.time, step.atRisk, step.censored]);
        for (const [arm, wanted] of Object.entries(curves)) {
            // The first row of lifelines is the start, also with nothing at 0.
            const own = wanted.filter(([time, , censored, survival]) => time > 0 || censored > 0 || survival < 1);
            expect(countsOf(arm)).toEqual(own.map(([time, atRisk, censored]) => [time, atRisk, censored]));
        }
        const arms = [...new Set(rows.map(([, , arm]) => arm))];
        const end = Math.max(...rows.map(([time]) => time));
        const step = z.number().parse(optionArray(chart.option, "xAxis")[0]?.interval);
        const ticks = Array.from({ length: Math.floor(end / step) + 1 }, (_, place) => place * step);
        expect([ticks.length >= 3, Object.keys(curves).sort()]).toEqual([true, [...arms].sort()]);
        expect(risksOf(chart)).toEqual(arms.map((arm) => ticks.map((tick) => String(rows.filter(([time, , own]) => own === arm && time >= tick).length))));
    });

    it("scenario: Rows that a curve cannot count", () => {
        const rows = [
            { time: 4, status: 1 },
            { time: "", status: 1 },
            { time: 5, status: "" },
            { time: -1, status: 0 },
            { time: 6, status: 0 },
        ];
        const { facts } = drawn({ type: "km", x: "time", event: "status", eventIs: ["1"] }, rows);

        expect(facts.rows).toEqual({ file: 5, shown: 5 });
        expect(facts.estimate).toEqual({
            method: "Kaplan-Meier (product limit), with 95% log-log limits (Greenwood)",
            used: 2,
            leftOut: 3,
            unit: "rows",
            censored: ["0"],
        });
    });

    it("no row with a time and an event gives a reason", () => {
        expect(refusal({ type: "km", x: "time", event: "status", eventIs: ["1"] }, [{ time: -4, status: 1 }])).toBe(
            'no row has a time of 0 or more in "time" and a value in "status"; nothing was drawn',
        );
        expect(refusal({ type: "km", x: "when", event: "status", eventIs: ["1"] }, [{ time: 4, status: 1 }])).toBe(
            'the file has no column "when"; nothing was drawn',
        );
    });

    it("scenario: Rows with no group beside a group with their name", () => {
        const rows: ChartRow[] = [
            { time: 7, status: 1 },
            { time: 7, status: 1, arm: "No group" },
            { time: 9, status: 0, arm: "No group" },
            { time: "", status: 1, arm: "C" },
        ];
        const chart = drawn(RAW, rows);

        expect(curveOf(chart, "No group (empty)")).toEqual([
            [0, 1],
            [7, 0],
        ]);
        expect(curveOf(chart, "No group").at(-1)).toEqual([9, 0.5]);
        expect(chart.facts.groups).toEqual([
            { name: "No group", rows: 2 },
            { name: "No group (empty)", rows: 1 },
        ]);
    });

    it("each curve states its group as the file holds it", () => {
        const { option, seriesGroups } = drawn(RAW, [
            { time: 1, status: 1, arm: "arm_a" },
            { time: 2, status: 0 },
        ]);
        const groupsOf = (name: string): unknown[] => [...new Set(seriesOf(option).flatMap((one, index) => (one.name === name ? [seriesGroups[index]] : [])))];

        expect([groupsOf("arm a"), groupsOf("No group")]).toEqual([["arm_a"], [null]]);
    });

    it("scenario: A column with another value in each row as the group", () => {
        const rows = Array.from({ length: 1_001 }, (_, index) => ({ time: index, status: 1, arm: `P${String(index)}` }));

        expect(refusal(RAW, rows)).toBe("the column arm has 1001 groups, and a Kaplan-Meier chart takes 1000 at most; nothing was drawn");
        const { option, facts, seriesGroups } = drawn(RAW, rows.slice(1));
        expect(tooManyMarks("km", option, facts.rows.shown, new Set(seriesGroups.filter((group) => group !== undefined)).size)).toBeUndefined();
    });

    it.each([1e-323, 1e-300, 1.7e308])("a last time of %p has an end of its axis and a finite median", (end) => {
        const chart = drawn({ ...RAW, group: undefined }, [
            { time: end / 2, status: 1 },
            { time: end, status: 0 },
        ]);

        expect(mediansOf(chart).every(Number.isFinite)).toBe(true);
        expect(risksOf(chart)[0]?.length).toBeLessThanOrEqual(6);
    });

    it("scenario: A filter calculates the curve again", () => {
        const members = { filters: [{ kind: "set", column: "arm", values: ["Nonmaintained"], exclude: true }] };
        const chart = drawn(RAW, AML, members);

        expect(inPlot(chart.option, "Nonmaintained")).toEqual([]);
        expect(curveOf(chart, "Maintained")).toEqual(curveOf(drawn(RAW, AML), "Maintained"));
        expect(chart.facts.estimate?.used).toBe(11);
    });

    it("the app draws the numbers of the picture", () => {
        const view = viewOf(RAW);
        const app = workbenchChart(view, { table: tableOf(AML), trees: {} }, { widthPx: 700, heightPx: 460 })._unsafeUnwrap();
        const picture = drawn(RAW, AML);

        expect(seriesOf(app.option).map(({ data }) => data)).toEqual(seriesOf(picture.option).map(({ data }) => data));
        expect(app.facts).toEqual(picture.facts);
        expect([app.axes.x.title, app.axes.y.title]).toEqual(["time", "Event-free probability"]);
    });

    it("the time axis has the readable name of its column", () => {
        const { option } = drawn(RAW, AML, { columnNames: [{ column: "time", name: "Time (weeks)" }] });

        expect(optionArray(option, "xAxis")[0]?.name).toBe("Time (weeks)");
        expect(optionAt(option, "legend").top).toBe(0);
    });
});

describe("the coding of the event", () => {
    /** The first subject has the event at 1, and the second one is censored at 2. */
    const codings: readonly (readonly [string, string | number, string | number, readonly string[]])[] = [
        ["0 and 1", 1, 0, ["1"]],
        ["false and true", "true", "false", ["true"]],
        ["no and yes", "yes", "no", ["yes"]],
        ["0:LIVING and 1:DECEASED", "1:DECEASED", "0:LIVING", ["1:DECEASED"]],
        ["Alive and Dead", "Dead", "Alive", ["Dead"]],
        ["living and deceased", "deceased", "living", ["deceased"]],
        ["CNSR, where 0 is the event", 0, 1, ["0"]],
        ["CNSR with a reason of the censoring", 0, 3, ["0"]],
        ["1 and 2", 2, 1, ["2"]],
        ["a number as its text in the file", "1.0", "0.0", ["1"]],
        ["texts of two events", "Relapse", "None", ["Relapse", "Death"]],
    ];

    it.each(codings)("%s", (_name, event, censored, eventIs) => {
        const more = eventIs.length > 1 ? [{ time: 3, status: "Death" }] : [];
        const chart = drawn({ type: "km", x: "time", event: "status", eventIs }, [{ time: 1, status: event }, { time: 2, status: censored }, ...more]);
        const [line] = seriesOf(chart.option);

        expect(optionNumberRows(line?.data).map(([, share]) => share)).toEqual(more.length > 0 ? [1, 2 / 3, 2 / 3, 0] : [1, 0.5, 0.5]);
        expect(chart.facts.estimate?.censored).toEqual([String(Number.isNaN(Number(censored)) ? censored : Number(censored))]);
    });

    it("scenario: A value that the column does not hold", () => {
        const rows = [
            { time: 1, status: "Dead" },
            { time: 2, status: "Alive" },
        ];

        expect(refusal({ type: "km", x: "time", event: "status", eventIs: ["Dead", "deceased"] }, rows)).toBe(
            '`eventIs` names "deceased", and the column status holds "Dead", "Alive"; nothing was drawn',
        );
    });

    it("an empty cell of the event is no value that matches", () => {
        const rows = [
            { time: 1, status: 1 },
            { time: 2, status: "" },
            { time: 3, status: 0 },
        ];

        expect(refusal({ type: "km", x: "time", event: "status", eventIs: ["typo"] }, rows)).toBe(
            '`eventIs` names "typo", and the column status holds "1", "0"; nothing was drawn',
        );
    });

    it("a filter that leaves no event gives a curve at 1", () => {
        const filters = [{ kind: "number", column: "time", test: "greaterThan", value: 150 }];
        const chart = drawn({ ...RAW, group: undefined }, AML, { filters });

        expect(optionNumberRows(seriesOf(chart.option)[0]?.data)).toEqual([
            [0, 1],
            [161, 1],
        ]);
    });
});

describe("the subjects", () => {
    const RAW_WITH_SUBJECT = { ...RAW, subject: "patient" };
    const patients = AML.map((row, index) => ({ ...row, patient: `P${String(index)}` }));

    it("scenario: A patient with more than one row", () => {
        const again = [0, 0, 4].flatMap((index) => patients.slice(index, index + 1));
        const joined = [...patients, ...again.map((row) => ({ ...row, gene: "TP53" }))];

        expect(refusal(RAW_WITH_SUBJECT, joined)).toBe(
            "the column patient names 2 of 23 subjects in more than one row, and a Kaplan-Meier curve counts each subject one time; use a table or a filter with one row for each subject; nothing was drawn",
        );
    });

    it("only a column with one subject in each row proves the count", () => {
        expect(drawn(RAW_WITH_SUBJECT, patients).facts.estimate).toMatchObject({ used: 23, unit: "subjects" });
        expect(drawn(RAW, patients).facts.estimate).toMatchObject({ used: 23, unit: "rows" });
        const blank = patients.map((row, index) => (index === 3 ? { ...row, patient: "" } : row));
        expect(drawn(RAW_WITH_SUBJECT, blank).facts.estimate).toMatchObject({ used: 23, unit: "rows" });
    });
});

describe("the median", () => {
    const EVENTS = { type: "km", x: "time", event: "status", eventIs: ["1"] } as const;
    const allDie = (count: number): ChartRow[] => Array.from({ length: count }, (_, index) => ({ time: index + 1, status: 1 }));

    it("scenario: A curve that is flat at exactly 0.5", () => {
        for (let count = 2; count <= 400; count += 2) expect([count, mediansOf(drawn(EVENTS, allDie(count)))]).toEqual([count, [(count + 1) / 2]]);
    });
});

describe("the contract", () => {
    const parses = (chart: object): boolean => FileViewSchema.safeParse({ kind: "table", source: { path: "/a/t.csv" }, chart }).success;
    const CURVE = { type: "km", x: "time", y: "share" };

    it("takes a finished curve or one row for each subject, and not both", () => {
        expect([CURVE, { ...CURVE, low: "a", high: "b", censor: "c", risk: "d" }, RAW, { ...RAW, subject: "patient" }].map(parses)).toEqual([
            true,
            true,
            true,
            true,
        ]);
        const { event: _event, ...noEvent } = RAW;
        const { eventIs: _eventIs, ...noValue } = RAW;
        const wrong = [
            { type: "km", x: "time" },
            { ...RAW, y: "share" },
            noEvent,
            noValue,
            { ...CURVE, eventIs: ["1"] },
            { ...CURVE, subject: "patient" },
            { ...RAW, eventIs: [] },
            { ...RAW, low: "a", high: "b" },
            { ...RAW, censor: "c" },
            { ...RAW, risk: "d" },
        ];
        expect(wrong.filter(parses)).toEqual([]);
    });

    it("another event ends the title of the y axis", () => {
        const open = viewOf({ ...RAW, event: "OS_STATUS" }, { axes: { y: { title: "Overall survival" } } });

        expect(endedBy(open, { chart: { ...RAW, event: "PFS_STATUS" } })).toMatchObject({ axes: { y: { title: null } } });
        expect(endedBy(open, { chart: { ...RAW, event: "OS_STATUS", eventIs: ["2"] } })).toMatchObject({ axes: { y: { title: null } } });
        const two = viewOf({ ...RAW, eventIs: ["1", "2"] }, { axes: { y: { title: "Overall survival" } } });
        expect(endedBy(two, { chart: { ...RAW, eventIs: ["2", "1", "2"] } })).not.toHaveProperty("axes");
        const named = JSON.stringify(["OS_STATUS", ["1"]]);
        expect(endedBy(open, { chart: { type: "km", x: "time", y: named } })).toMatchObject({ axes: { y: { title: null } } });
        expect(endedBy(open, { chart: { ...RAW, event: "OS_STATUS", group: "sex" } })).not.toHaveProperty("axes");
    });
});
