import { beforeAll, describe, expect, it } from "bun:test";

import { ViewSchema, type ViewInput } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import { FIGURE_CASES } from "../../tools/display/__fixtures__/figures.js";
import { loadChartRuntime, type ChartRuntime } from "../chart-export.js";
import { deriveChartOption, GUIDE_CARRIER_ID, type ChartRow, type EchartOption } from "../chart.js";
import { CHART_EXPORT_SIZES, CHART_PALETTE } from "../design.js";
import { exportOption } from "../chart-renderers.js";
import { POINT_NAMES } from "../figures/dense.js";
import { overlaps } from "../figures/label-room.js";
import { deriveView, type DerivedView } from "../derive-view.js";
import { sizesWholeText, type ChartSize } from "../view-look.js";
import { checkedRows, viewTable, type ChartView, type ViewTable } from "../view-rows.js";
import { workbenchChart } from "../workbench-chart.js";
import { coveredNames, drawnLayout } from "./drawn-layout.js";
import { markLineData, optionArray, optionAt, optionList, pointRows, seriesOf } from "./options.js";

type TableInput = Extract<ViewInput, { kind: "table" }>;

const VOLCANO = { type: "volcano", x: "effect", y: "p", label: "gene" } as const;
const SCATTER = { type: "scatter", x: "effect", y: "depth", label: "gene" } as const;
const PAGE: ChartSize = { widthPx: 600, heightPx: 400 };

const GENES: readonly ChartRow[] = [
    { gene: "UP1", effect: 3, p: 1e-9, depth: 100, arm: "A" },
    { gene: "UP2", effect: 2, p: 1e-7, depth: 1, arm: "B" },
    { gene: "UP3", effect: 4, p: 1e-5, depth: 10, arm: "A" },
    { gene: "DOWN1", effect: -3, p: 1e-8, depth: 20, arm: "B" },
    { gene: "DOWN2", effect: -2, p: 1e-4, depth: 30, arm: "A" },
    { gene: "FLAT", effect: 0.2, p: 0.6, depth: 0, arm: "B" },
];

function viewOf(chart: TableInput["chart"], more: Partial<TableInput> = {}): ChartView {
    const view = ViewSchema.parse({ kind: "table", source: { path: "a.csv" }, chart, ...more });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const tableOf = (rows: readonly ChartRow[]): ViewTable => viewTable(Object.keys(rows[0] ?? {}), rows, true);
const derive = (view: ChartView, rows: readonly ChartRow[] = GENES) => deriveView(view, { table: tableOf(rows), trees: {} });
const drawn = (view: ChartView, rows: readonly ChartRow[] = GENES): DerivedView => derive(view, rows)._unsafeUnwrap();

/** The coordinates of the points of each series that has rows, by the name of the series without its count. */
function pointsOf({ option, seriesRows }: DerivedView): Record<string, unknown[]> {
    return Object.fromEntries(
        seriesOf(option).flatMap(({ name, data }, index) =>
            seriesRows[index] === undefined ? [] : [[typeof name === "string" ? (name.split(" (")[0] ?? "") : "", optionList(data)]],
        ),
    );
}

const namesIn = (option: EchartOption): unknown[] =>
    seriesOf(option)
        .filter(({ id }) => id === POINT_NAMES)
        .flatMap(({ data }) => optionList(data).map((item) => optionAt({ item }, "item").name));

const guidesIn = (option: EchartOption): unknown[] =>
    seriesOf(option)
        .filter(({ id }) => id !== POINT_NAMES)
        .flatMap(markLineData);

let echarts: ChartRuntime;
beforeAll(async () => {
    echarts = await loadChartRuntime();
});

describe("a view with no settings", () => {
    it.each([
        ["volcano", VOLCANO],
        ["ma", { type: "ma", x: "depth", y: "effect", p: "p" }],
        ["scatter", { type: "scatter", x: "effect", y: "p", group: "arm" }],
    ] as const)("gives the %s of a report", (_name, chart) => {
        const { type, ...encoding } = chart;
        const block = { kind: "chart", id: "figure", binding: { kind: "artifact-table", path: "a.csv", hash: "none:0" }, chartType: type, encoding } as const;

        const { option, facts } = drawn(viewOf(chart));

        expect(option).toEqual(deriveChartOption(block, GENES)._unsafeUnwrap());
        expect(facts.leftOut).toEqual([]);
    });
});

describe("the charts that draw only a text size", () => {
    const others = FIGURE_CASES.filter(({ view }) => sizesWholeText(view.chart.type));

    it.each(others.map((one) => [one.view.chart.type, one] as const))("a stored %s keeps its drawing beside the other settings", (_type, { view, files }) => {
        const tableIn = (path: string): ViewTable => tableOf(files[path] ?? []);
        const parsed = ViewSchema.parse({
            ...view,
            axes: { y: { max: 1 } },
            camera: { x: [0, 1], y: [0, 1] },
            labels: { points: [{ row: 0, name: "x" }] },
            look: { opacity: 0.5 },
        });
        if (parsed.kind !== "table" || parsed.chart === null) throw new Error("the case has no chart");
        const trees = parsed.chart.type === "heatmap" ? parsed.chart.trees : undefined;
        const tables = { table: tableIn(view.source.path), trees: { x: trees?.x && tableIn(trees.x.dataPath), y: trees?.y && tableIn(trees.y.dataPath) } };
        const set = { ...parsed, chart: parsed.chart };

        const { option, facts } = deriveView(set, tables)._unsafeUnwrap();

        const { axes, camera, labels, look } = viewOf(view.chart);
        expect(facts.leftOut).toEqual(["axes", "camera", "labels", "look"]);
        expect(option).toEqual(deriveView({ ...set, axes, camera, labels, look }, tables)._unsafeUnwrap().option);
    });
});

describe("the axes of a view", () => {
    it("scenario: A volcano plot with a limit", () => {
        const { option, facts } = drawn(viewOf(VOLCANO, { axes: { x: { min: -2.5, max: 2.5 } } }));

        expect(optionAt(option, "xAxis")).toMatchObject({ min: -2.5, max: 2.5 });
        expect(facts.leftOut).toEqual([]);
        expect(facts.names).toEqual(["UP2", "DOWN2"]);
    });

    it("scenario: A zoomed volcano plot", () => {
        const camera: TableInput["camera"] = { x: [-2.5, 2.5], y: [0, 10] };
        const zoomed = drawn(viewOf(VOLCANO, { axes: { x: { min: -9, max: 9 } }, camera }));

        expect(optionAt(zoomed.option, "xAxis")).toMatchObject({ min: -2.5, max: 2.5 });
        expect(optionAt(zoomed.option, "yAxis")).toMatchObject({ min: 0, max: 10 });
        expect(zoomed.facts.leftOut).toEqual([]);
        expect(zoomed.option).toEqual(drawn(viewOf(VOLCANO, { axes: { x: { min: -2.5, max: 2.5 }, y: { min: 0, max: 10 } } })).option);
    });

    it("scenario: A zoom beside each point", () => {
        const view = viewOf(VOLCANO, { camera: { x: [900, 901], y: [900, 901] } });

        expect(derive(view)._unsafeUnwrapErr()).toBe("no point is inside the limits of the axes (x from 900 to 901, y from 900 to 901); nothing was drawn");
    });

    it.each([
        ["ma", { type: "ma", x: "depth", y: "effect", p: "p" }],
        ["scatter", { type: "scatter", x: "depth", y: "effect" }],
    ] as const)("draws the camera of the %s chart, in the picture and in the app", (_type, chart) => {
        const view = viewOf(chart, { camera: { x: [5, 50], y: [-4, 4] } });
        const app = workbenchChart(view, { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap();

        for (const { option, facts } of [drawn(view), app]) {
            expect(optionAt(option, "xAxis")).toMatchObject({ min: 5, max: 50 });
            expect(optionAt(option, "yAxis")).toMatchObject({ min: -4, max: 4 });
            expect(facts.leftOut).toEqual([]);
        }
    });

    it.each([
        ["a chart of marks", { type: "bar", x: "gene", y: "effect" }],
        ["an axis of categories", { type: "scatter", x: "arm", y: "effect" }],
    ] as const)("names only the camera as left out for %s", (_name, chart) => {
        const view = viewOf(chart, { camera: { x: [1, 50], y: [-3, 3] } });

        expect(drawn(view).facts.leftOut).toEqual(["camera"]);
        expect(drawn(view).option).toEqual(drawn(viewOf(chart)).option);
    });

    it("names the camera as left out when a log axis has no place for one of its ends", () => {
        const logarithmic = (x: [number, number]) =>
            drawn(viewOf({ type: "scatter", x: "depth", y: "effect" }, { axes: { x: { log: true } }, camera: { x, y: [-4, 4] } })).facts.leftOut;

        expect(logarithmic([0, 50])).toEqual(["camera"]);
        expect(logarithmic([1, 50])).toEqual([]);
    });

    it("scenario: One limit of an axis", () => {
        const { option } = drawn(viewOf(VOLCANO, { axes: { y: { max: 10 } } }));

        expect(optionAt(option, "yAxis")).toMatchObject({ min: 0, max: 10 });
    });

    it("scenario: A log axis over values of 0", () => {
        const view = viewOf({ type: "scatter", x: "depth", y: "effect" }, { axes: { x: { log: true, min: -5 } } });

        const { option, facts } = drawn(view);

        expect(optionAt(option, "xAxis").type).toBe("log");
        expect(optionAt(option, "xAxis").min).toBeUndefined();
        expect(facts.leftOut).toEqual([]);
        expect(drawnLayout(echarts, option, PAGE).points).toHaveLength(GENES.length - 1);
        expect(workbenchChart(view, { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap().axes.x.scale).toBe("log");
    });

    it.each([
        [{ x: { min: 100 } }, "x from 100 to the data, y from the data to the data"],
        [{ x: { min: 0.5, max: 1 } }, "x from 0.5 to 1, y from the data to the data"],
        [{ x: { log: true, max: 0.1 } }, "x from the data to 0.1 on a log axis, y from the data to the data"],
    ] as const)("scenario: Limits past the data: %j", (axes, text) => {
        expect(derive(viewOf(SCATTER, { axes }))._unsafeUnwrapErr()).toBe(`no point is inside the limits of the axes (${text}); nothing was drawn`);
    });

    it.each([
        ["the effect of a volcano plot", VOLCANO, { x: { log: true } }, "UP1", 2],
        ["the effect of a volcano plot with a limit under 0", VOLCANO, { x: { log: true, min: -1, max: 5 } }, "UP1", 2],
        ["the effect of an MA plot", { type: "ma", x: "depth", y: "effect", label: "gene" }, { y: { log: true } }, "UP1", 0],
    ] as const)("a log axis over %s starts over 0, and it keeps its names", (_name, chart, axes, name, guideCount) => {
        const { option, facts } = drawn(viewOf(chart, { axes, labels: { points: [{ row: 0, name }] } }));

        const key = "x" in axes ? "xAxis" : "yAxis";
        expect(optionAt(option, key).type).toBe("log");
        expect(optionAt(option, key).min).toBeUndefined();
        expect(facts.names).toContain(name);
        const { texts, guides } = drawnLayout(echarts, option, PAGE);
        expect(texts.map(({ text }) => text)).toContain(name);
        expect(guides).toHaveLength(guideCount);
    });

    it("the axis of the p values is a logarithm already, thus log changes nothing", () => {
        const view = viewOf(VOLCANO, { axes: { y: { log: true, min: 0 } } });

        const app = workbenchChart(view, { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap();

        expect(app.axes.y.scale).toBe("neg_log10");
        expect(optionAt(app.option, "yAxis")).toMatchObject({ type: "value", min: 0 });
        expect(app.facts.names.length).toBeGreaterThan(0);
    });

    it("an axis of categories takes no limit", () => {
        const { option, facts } = drawn(viewOf({ type: "scatter", x: "gene", y: "effect" }, { axes: { x: { log: true }, y: { max: 2 } } }));

        expect(facts.leftOut).toEqual(["axes"]);
        expect([optionAt(option, "xAxis").type, optionAt(option, "yAxis").max]).toEqual(["category", undefined]);
    });
});

describe("the hidden groups of a view", () => {
    it("scenario: The group with the lines is hidden", () => {
        const plain = drawn(viewOf(VOLCANO));

        const chart = drawn(viewOf(VOLCANO, { look: { hiddenGroups: ["Down", "Another"] } }));

        expect(pointsOf(chart).Down).toEqual([]);
        expect(pointsOf(chart).Up).toEqual(pointsOf(plain).Up);
        expect(chart.facts.groups).toEqual(plain.facts.groups);
        expect(chart.facts.names).toEqual(["UP1", "UP2", "UP3"]);
        expect(chart.facts.leftOut).toEqual([]);
        expect(optionArray(optionAt(chart.option, "legend"), "data").map(({ name }) => name)).toEqual(["Up (3)", "Below a threshold (1)"]);
        expect(drawnLayout(echarts, chart.option, PAGE).guides).toHaveLength(3);
        const app = workbenchChart(viewOf(VOLCANO, { look: { hiddenGroups: ["Down"] } }), { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap();
        expect(app.colors.get("Up")).toBe(CHART_PALETTE[1]);
        expect(app.rows.map((rows) => rows?.length)).toStrictEqual([0, 3, 1, undefined, undefined]);
    });

    it("a chart whose groups are all hidden draws no point and no name", () => {
        const view = viewOf(VOLCANO, { look: { hiddenGroups: ["Down", "Up", "Below a threshold"] } });

        const app = workbenchChart(view, { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap();

        for (const { option, facts } of [drawn(view), app]) {
            const { points, texts, guides } = drawnLayout(echarts, option, PAGE);
            expect(points).toEqual([]);
            expect(texts.map(({ text }) => text).filter((text) => GENES.some(({ gene }) => gene === text))).toEqual([]);
            expect(guides).toHaveLength(3);
            expect(facts).toMatchObject({ names: [], leftOut: [] });
        }
        expect(namesIn(exportOption(drawn(view).option, 9, CHART_EXPORT_SIZES.single.widthPx, CHART_EXPORT_SIZES.single.heightPx))).toEqual([]);
    });

    it("a hidden name that the chart does not have changes nothing", () => {
        for (const chart of [VOLCANO, SCATTER, { ...SCATTER, group: "arm" } as const]) {
            expect(drawn(viewOf(chart, { look: { hiddenGroups: ["Another", null] } })).option).toEqual(drawn(viewOf(chart)).option);
        }
    });

    it("a hidden group of a scatter plot leaves the colors of the others", () => {
        const { option } = drawn(viewOf({ type: "scatter", x: "effect", y: "p", group: "arm" }, { look: { hiddenGroups: ["A", null] } }));

        expect(seriesOf(option).map(({ name, data }) => [name, optionList(data).length])).toEqual([
            ["A", 0],
            ["B", 3],
        ]);
        const texts = drawnLayout(echarts, option, PAGE).texts.map(({ text }) => text);
        expect(texts).toContain("B");
        expect(texts).not.toContain("A");
    });
});

describe("the groups of a scatter plot", () => {
    const ARMS = ["group_a", POINT_NAMES, "g".repeat(210) + "1", "g".repeat(210) + "2", undefined];
    const rows: ChartRow[] = ARMS.map((arm, index) => ({ gene: `G${String(index)}`, effect: index, depth: index, arm: arm ?? "" }));
    const table = viewTable(["gene", "effect", "depth", "arm"], rows, false);
    const appOf = (chart: TableInput["chart"], more: Partial<TableInput>) => workbenchChart(viewOf(chart, more), { table, trees: {} }, PAGE)._unsafeUnwrap();
    /** The rows that draw, by the name of their series. */
    const drawnRows = ({ option, rows: places }: ReturnType<typeof appOf>): [unknown, number[]][] =>
        seriesOf(option).flatMap(({ name }, index) => (places[index] === undefined ? [] : [[name, pointRows(places[index])]]));

    it.each([
        ["group_a", "group_a", [1, 2, 3, 4]],
        ["the name of the series of the names", POINT_NAMES, [0, 2, 3, 4]],
        ["a long name", ARMS[2] ?? "", [0, 1, 3, 4]],
        ["the rows with no group", null, [0, 1, 2, 3]],
    ] as const)("hides %s, and each other point keeps its row", (_name, hidden, left) => {
        const chart = { type: "scatter", x: "effect", y: "depth", group: "arm" } as const;

        const app = appOf(chart, { look: { hiddenGroups: [hidden] }, labels: { points: [{ row: left[0], name: `G${String(left[0])}` }] } });

        expect(drawnRows(app).flatMap(([, places]) => places)).toEqual([...left]);
        expect(app.facts.names).toEqual([`G${String(left[0])}`]);
        expect(app.facts.leftOut).toEqual([]);
        for (const [index, places] of app.rows.entries()) {
            const data = seriesOf(app.option)[index]?.data;
            if (places !== undefined) expect(data instanceof Float64Array ? data.length / 2 : optionList(data).length).toBe(places.length);
        }
    });

    it("a title of a column with the name of the series of the names keeps the points, on the page, in the app, and in an export", () => {
        const view = viewOf(SCATTER, {
            columnNames: [{ column: "depth", name: POINT_NAMES }],
            labels: { points: [{ row: 0, name: "UP1" }] },
            look: { opacity: 0.4 },
        });
        const page = drawn(view).option;
        const { single } = CHART_EXPORT_SIZES;

        const app = workbenchChart(view, { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap();

        expect(app.rows.map((rows) => rows?.length)).toStrictEqual([GENES.length, undefined]);
        for (const option of [page, app.option, exportOption(page, single.textPx, single.widthPx, single.heightPx)]) {
            const { points, texts } = drawnLayout(echarts, option, PAGE);
            expect(points).toHaveLength(GENES.length);
            expect(texts.filter(({ text }) => text === "UP1")).toHaveLength(1);
            expect(optionAt(seriesOf(option)[0] ?? {}, "itemStyle").opacity).toBe(0.4);
        }
    });

    it("the name of a series, of its color, and of its fact is the value of the column", () => {
        const app = appOf({ type: "scatter", x: "effect", y: "depth", group: "arm" }, { look: { opacity: 0.4 } });

        expect(drawnRows(app)[0]).toEqual(["group_a", [0]]);
        expect(app.colors.has("group_a")).toBe(true);
        expect(app.facts.groups.map(({ name }) => name)).toContain("group_a");
        const points = seriesOf(app.option).filter((_series, index) => app.rows[index] !== undefined);
        expect(points.map((series) => optionAt(series, "itemStyle").opacity)).toEqual([0.4, 0.4, 0.4, 0.4, 0.4]);
    });
});

describe("the settings of a figure with marks and names of its own", () => {
    const GWAS: ChartRow[] = Array.from({ length: 40 }, (_, i) => ({
        snp: `rs${String(i)}`,
        chr: i < 20 ? "1" : "2",
        pos: i * 10 + 1,
        p: i === 5 ? 1e-12 : i === 30 ? 1e-10 : i === 35 ? 0 : 0.5,
    }));
    const MANHATTAN = { type: "manhattan", x: "pos", y: "p", group: "chr", label: "snp" } as const;
    const MUTATIONS: ChartRow[] = [
        { aa: "R19H", pos: 19, n: 9, cls: "Missense" },
        { aa: "R50H", pos: 50, n: 8, cls: "Nonsense" },
        { aa: "R90H", pos: 90, n: 5, cls: "Missense" },
    ];
    const LOLLIPOP = { type: "lollipop", x: "pos", y: "n", group: "cls", label: "aa" } as const;
    const SAMPLES: ChartRow[] = Array.from({ length: 6 }, (_, i) => ({ sample: `S${String(i)}`, pc1: i * 2, pc2: (i * 5) % 7, arm: i % 2 ? "a" : "b" }));
    const PCA = { type: "pca", x: "pc1", y: "pc2", group: "arm", label: "sample" } as const;
    const VALUES: ChartRow[] = Array.from({ length: 48 }, (_, i) => ({ arm: `a${String(i % 2)}`, sex: i % 4 < 2 ? "f" : "m", v: (i * 7) % 13 }));
    const VIOLIN = { type: "violin", x: "arm", y: "v", group: "sex" } as const;
    const PERIODS: ChartRow[] = [
        { patient: "P1", from: 0, to: 8 },
        { patient: "P2", from: 2, to: 14 },
    ];
    const LOCUS = { type: "locuszoom", x: "pos", y: "p", color: "r2", label: "snp" } as const;
    const VARIANTS: ChartRow[] = GWAS.map((row, i) => ({ ...row, p: 10 ** -(1 + (i % 9)), r2: i / 40 }));

    const textsIn = (option: EchartOption): string[] => drawnLayout(echarts, option, PAGE).texts.map(({ text }) => text);
    /** How often each name draws. */
    const timesDrawn = (option: EchartOption, names: readonly string[]): number[] => {
        const texts = textsIn(option);
        return names.map((name) => texts.filter((text) => text === name).length);
    };

    it.each([
        ["violin", VIOLIN, VALUES, { y: { min: 3, max: 9 } }],
        ["swimmer", { type: "swimmer", y: "patient", low: "from", high: "to" }, PERIODS, { x: { min: 4, max: 10 } }],
    ] as const)("the marks of a %s end at the limits", (_type, chart, rows, axes) => {
        const clips = (more: Partial<TableInput>): unknown[] =>
            seriesOf(drawn(viewOf(chart, more), rows).option).flatMap(({ type, clip }) => (type === "custom" ? [clip] : []));

        expect(new Set(clips({ axes }))).toEqual(new Set([true]));
        expect(new Set(clips({}))).toEqual(new Set([undefined]));
    });

    it("a stem outside of the limits does not draw, and the head at an end draws whole", () => {
        const { option, facts } = drawn(viewOf(LOLLIPOP, { axes: { x: { min: 20, max: 90 } } }), MUTATIONS);

        expect(drawnLayout(echarts, option, PAGE).heads).toHaveLength(2);
        expect(seriesOf(option).some(({ clip }) => clip === true)).toBe(false);
        expect([...facts.names].sort()).toEqual(["R50H", "R90H"]);
    });

    it("the points of a map take the size of the view, and each one draws", () => {
        const widthsWith = (look: TableInput["look"]): number[] => {
            const { option } = drawn(viewOf({ type: "embedding", x: "pc1", y: "pc2", group: "arm" }, { look }), SAMPLES);
            return drawnLayout(echarts, option, PAGE).points.map(({ left, right }) => Math.round(right - left));
        };

        expect(widthsWith({ pointSize: 6 })).toEqual(SAMPLES.map(() => 12));
        expect(widthsWith({}).length).toBe(SAMPLES.length);
    });

    it("a head of a lollipop takes the size and the opacity of the points", () => {
        const radii = (look: TableInput["look"]) =>
            drawnLayout(echarts, drawn(viewOf(LOLLIPOP, { look }), MUTATIONS).option, PAGE).heads.map(({ left, right }) => right - left);

        const [plain, large] = [radii({}), radii({ pointSize: 9, opacity: 0.4 })];

        expect(large.map((width, index) => width - (plain[index] ?? 0))).toEqual([11, 11, 11]);
        const { option } = drawn(viewOf(LOLLIPOP, { look: { opacity: 0.4 } }), MUTATIONS);
        expect(seriesOf(option).flatMap(({ itemPayload }) => (itemPayload === undefined ? [] : [itemPayload]))).toEqual([{ opacity: 0.4 }, { opacity: 0.4 }]);
    });

    it("a stem that goes through the plot draws, also when each head is over it", () => {
        const { option } = drawn(viewOf(LOLLIPOP, { axes: { y: { min: 2, max: 4 } } }), MUTATIONS);

        expect(optionAt(option, "yAxis")).toMatchObject({ min: 2, max: 4 });
        expect(drawnLayout(echarts, option, PAGE).heads).toEqual([]);
        expect(derive(viewOf(LOLLIPOP, { axes: { y: { min: 20 } } }), MUTATIONS)._unsafeUnwrapErr()).toContain("no point is inside the limits");
    });

    it("a hidden group with few values has no median in a violin plot", () => {
        const few = [...VALUES, ...[3, 9].map((v) => ({ arm: "a0", sex: "x", v }))];
        const mediansOf = (look: TableInput["look"]): number =>
            seriesOf(drawn(viewOf(VIOLIN, { look: { samples: false, ...look } }), few).option).filter((series) => markLineData(series).length > 0).length;

        expect([mediansOf({}), mediansOf({ hiddenGroups: ["x"] })]).toEqual([1, 0]);
    });

    it("the lines of a locus plot hide with their name, and the genes stay", () => {
        const track = { dataPath: "genes.csv", start: "start", end: "end", label: "name" };
        const genes = tableOf([{ start: 20, end: 200, name: "GENEA" }]);
        const textsWith = (look: TableInput["look"]) => {
            const { option } = deriveView(viewOf({ ...LOCUS, track }, { look }), { table: tableOf(VARIANTS), trees: {}, track: genes })._unsafeUnwrap();
            return { texts: textsIn(option), lines: seriesOf(option).flatMap(markLineData).length, guides: drawnLayout(echarts, option, PAGE).guides.length };
        };

        const [plain, hidden] = [textsWith({}), textsWith({ hideGuides: true, textSize: "large" })];

        expect([plain.guides, hidden.guides]).toEqual([1, 0]);
        expect(plain.texts.filter((text) => !hidden.texts.includes(text))).toEqual(["p 5e-8"]);
        expect(hidden.texts).toContain("GENEA");
        expect(hidden.lines).toBe(1);
    });

    it("the workbench gets the text size of a figure whose texts have one size", () => {
        const rows = [1, 2, 3, 4].map((z, i) => ({ s: `S${String(i % 2)}`, g: `G${String(i >> 1)}`, z }));
        const sizeOf = (textSize: "small" | "large" | null): number | undefined =>
            workbenchChart(
                viewOf({ type: "heatmap", x: "s", y: "g", value: "z" }, { look: { textSize } }),
                { table: tableOf(rows), trees: {} },
                PAGE,
            )._unsafeUnwrap().textPx;

        expect([sizeOf(null), sizeOf("small"), sizeOf("large")]).toEqual([12, 10, 15]);
        expect(workbenchChart(viewOf(VOLCANO), { table: tableOf(GENES), trees: {} }, PAGE)._unsafeUnwrap().textPx).toBeUndefined();
    });

    it("a hidden group of a violin has no outline and no entry in the legend", () => {
        const { option } = drawn(viewOf(VIOLIN, { look: { hiddenGroups: ["m"] } }), VALUES);

        const drawnNames = seriesOf(option).flatMap(({ name, data }) => (optionList(data).length > 0 ? [name] : []));
        expect(new Set(drawnNames)).toEqual(new Set(["f"]));
        expect(optionArray(optionAt(option, "legend"), "data").map(({ name }) => name)).toEqual(["f"]);
    });

    it("a hidden class of a lollipop has no name", () => {
        const { option, facts } = drawn(viewOf(LOLLIPOP, { look: { hiddenGroups: ["Missense"] } }), MUTATIONS);

        expect(facts.names).toEqual(["R50H"]);
        expect(timesDrawn(option, ["R19H", "R50H", "R90H"])).toEqual([0, 1, 0]);
    });

    it("the size and the opacity of the points change no tick, no gene, and no lead marker of a locus plot", () => {
        const track = { dataPath: "genes.csv", start: "start", end: "end", label: "name" };
        const genes = tableOf([{ start: 20, end: 200, name: "GENEA" }]);
        const seriesWith = (look: TableInput["look"]) =>
            seriesOf(deriveView(viewOf({ ...LOCUS, track }, { look }), { table: tableOf(VARIANTS), trees: {}, track: genes })._unsafeUnwrap().option);

        const [plain, styled] = [seriesWith({}), seriesWith({ pointSize: 5, opacity: 0.5 })];

        expect(styled[0]).toMatchObject({ symbolSize: 10, itemStyle: { opacity: 0.5 } });
        expect(styled.slice(1)).toEqual(plain.slice(1));
    });

    it("a chosen name that a PCA prints already draws one time, and it keeps its ink", () => {
        const { option, facts } = drawn(viewOf(PCA, { look: { opacity: 0.3 }, labels: { points: [{ row: 1, name: "S1" }] } }), SAMPLES);

        const names = SAMPLES.map(({ sample }) => String(sample));
        expect(timesDrawn(option, names)).toEqual([1, 1, 1, 1, 1, 1]);
        expect([...facts.names].sort()).toEqual(names);
        for (const series of seriesOf(option)) expect(optionAt(series, "label").opacity).toBe(1);
    });

    it("a chosen name of a Manhattan plot stands beside the names of the leads", () => {
        const plain = drawn(viewOf(MANHATTAN), GWAS);
        const { option, facts } = drawn(viewOf(MANHATTAN, { labels: { points: [{ row: 12, name: "rs12" }] } }), GWAS);

        expect(plain.facts.names).toEqual(["rs35", "rs5"]);
        expect([...facts.names].sort()).toEqual(["rs12", "rs35", "rs5"]);
        expect(timesDrawn(option, ["rs12", "rs35", "rs5"])).toEqual([1, 1, 1]);
        expect(facts.leftOut).toEqual([]);
        expect(drawn(viewOf(MANHATTAN, { labels: { top: 1 } }), GWAS).facts.names).toEqual(["rs35"]);
    });

    it("a hidden chromosome has no point, no p value of 0, and no lead name", () => {
        const { option, seriesRows, facts } = drawn(viewOf(MANHATTAN, { look: { hiddenGroups: ["2"] } }), GWAS);

        expect(facts.names).toEqual(["rs5"]);
        expect(timesDrawn(option, ["rs35", "rs5"])).toEqual([0, 1]);
        const rows = seriesRows.flatMap((held) => (held === undefined ? [] : pointRows(held)));
        expect(rows.filter((row) => row >= 20)).toEqual([]);
    });

    it.each([
        ["a Manhattan plot", MANHATTAN, GWAS, { x: { min: 0, max: 150 } }, ["rs5"]],
        ["a PCA", PCA, SAMPLES, { x: { min: 5, max: 9 } }, ["S3", "S4"]],
    ] as const)("the facts of %s hold only the names inside the limits", (_name, chart, rows, axes, names) => {
        const { option, facts } = drawn(viewOf(chart, { axes }), rows);

        expect([...facts.names].sort()).toEqual([...names]);
        expect(timesDrawn(option, names)).toEqual(names.map(() => 1));
    });
});

describe("the look of a view", () => {
    it("scenario: Larger points with no lines", () => {
        const rows = [...GENES, { gene: "ZERO", effect: 2, p: 0, depth: 1, arm: "A" }];
        const { option, facts } = drawn(viewOf(VOLCANO, { look: { pointSize: 4, opacity: 0.3, hideGuides: true, hideGrid: true } }), rows);

        const points = seriesOf(option).filter(({ id }) => id !== POINT_NAMES && id !== GUIDE_CARRIER_ID);
        expect(points.map(({ symbolSize }) => symbolSize)).toEqual([8, 8, 8, 8]);
        expect(points.map((series) => optionAt(series, "itemStyle").opacity)).toEqual([0.3, 0.3, 0.3, 0.3]);
        expect(guidesIn(option)).toEqual([]);
        expect(seriesOf(option).find(({ id }) => id === POINT_NAMES)?.markLine).toBeDefined();
        expect(optionAt(optionAt(option, "xAxis"), "splitLine").show).toBe(false);
        expect(facts.leftOut).toEqual([]);
    });

    it("the text size changes the axes, the legend, the lines, and the names", () => {
        const { option } = drawn(viewOf(VOLCANO, { look: { textSize: "large" } }));

        const sizeOf = (fields: EchartOption, key: string): unknown => optionAt(fields, key).fontSize;
        expect(sizeOf(optionAt(option, "xAxis"), "axisLabel")).toBe(15);
        expect(sizeOf(optionAt(option, "yAxis"), "nameTextStyle")).toBe(15);
        expect(sizeOf(optionAt(option, "legend"), "textStyle")).toBe(15);
        expect(guidesIn(option).map((line) => sizeOf(optionAt({ line }, "line"), "label"))).toEqual([15, 15, 15]);
        expect(
            seriesOf(option)
                .filter(({ id }) => id === POINT_NAMES)
                .map((series) => sizeOf(series, "label")),
        ).toEqual([15]);
    });

    it("a scatter plot with a column for the size keeps its sizes", () => {
        const chart = { type: "scatter", x: "effect", y: "p", size: "depth" } as const;

        const { option, facts } = drawn(viewOf(chart, { look: { pointSize: 9, opacity: 0.2 } }));

        expect(facts.leftOut).toEqual(["look"]);
        expect(seriesOf(option).map(({ symbolSize }) => symbolSize)).not.toContain(18);
        expect(seriesOf(option).map((series) => optionAt(series, "itemStyle").opacity)).toEqual([0.2]);
        expect(optionArray(option, "visualMap")).toHaveLength(1);
    });
});

describe("the names of a view", () => {
    it("scenario: A chosen gene that is not significant", () => {
        const { option, facts } = drawn(viewOf(VOLCANO, { labels: { top: 2, points: [{ row: 5, name: "FLAT" }] } }));

        expect(facts.names).toEqual(["FLAT", "UP1", "DOWN1"]);
        expect(namesIn(option)).toEqual(facts.names);
        expect(facts.leftOut).toEqual([]);
    });

    it("a volcano plot with no column of names has no top name", () => {
        const { facts } = drawn(viewOf({ type: "volcano", x: "effect", y: "p" }, { labels: { top: 5 } }));

        expect(facts).toMatchObject({ names: [], leftOut: ["labels"] });
    });

    it("the only point of a scatter plot, and points on one line, show their names", () => {
        const rows = GENES.map((row) => ({ ...row, depth: 0 }));
        const labels = { points: [{ row: 0, name: "UP1" }] };

        expect(drawn(viewOf(SCATTER, { labels }), rows).facts.names).toEqual(["UP1"]);
        expect(drawn(viewOf(SCATTER, { labels }), GENES.slice(0, 1)).facts.names).toEqual(["UP1"]);
    });

    it.each([0.01, 1, 10, 15, 1_000])("the only point of a log axis, at %d, shows its name", (depth) => {
        const rows = [{ gene: "ONLY", effect: 2, depth }];
        const { option, facts } = drawn(viewOf(SCATTER, { axes: { y: { log: true } }, labels: { points: [{ row: 0, name: "ONLY" }] } }), rows);

        expect(facts.names).toEqual(["ONLY"]);
        expect(drawnLayout(echarts, option, PAGE).texts.map(({ text }) => text)).toContain("ONLY");
    });

    it("the only point of a log axis at the limit 1 shows its name", () => {
        const view = viewOf(SCATTER, { axes: { y: { log: true, max: 1 } }, labels: { points: [{ row: 0, name: "ONLY" }] } });

        expect(drawn(view, [{ gene: "ONLY", effect: 2, depth: 1 }]).facts.names).toEqual(["ONLY"]);
    });

    it("a name stays clear of the largest point of a scatter plot with sizes", () => {
        const chart = { type: "scatter", x: "effect", y: "p", size: "depth" } as const;
        const { option } = drawn(viewOf(chart, { labels: { points: [{ row: 0, name: "UP1" }] } }));

        const layout = drawnLayout(echarts, option, PAGE);
        const names = layout.texts.filter(({ text }) => text === "UP1");
        expect(names).toHaveLength(1);
        expect(layout.points).toHaveLength(GENES.length);
        for (const point of layout.points) expect(names.some(({ box }) => overlaps(box, point))).toBe(false);
    });

    it("scenario: No top name", () => {
        expect(drawn(viewOf(VOLCANO, { labels: { top: 0, points: [{ row: 1, name: "UP2" }] } })).facts.names).toEqual(["UP2"]);
    });

    it("scenario: A scatter plot with a count", () => {
        const { option, facts } = drawn(viewOf(SCATTER, { labels: { top: 5 } }));

        expect(facts).toMatchObject({ names: [], leftOut: ["labels"] });
        expect(namesIn(option)).toEqual([]);
    });

    it("scenario: The file changed", () => {
        expect(derive(viewOf(VOLCANO, { labels: { points: [{ row: 3, name: "TP53" }] } }))._unsafeUnwrapErr()).toBe(
            'the view names the row 3 as "TP53", and the file has "DOWN1" there; the file changed',
        );
    });

    it("a table that was read without the column of the names is a fault of the caller", () => {
        const table = viewTable(["effect", "depth"], [{ effect: 1, depth: 2 }], true);

        expect(() => checkedRows([{ row: 0, name: "UP1" }], viewOf(SCATTER), table)).toThrow("the table was read without the column gene");
    });

    it("a chosen point of a scatter plot shows its name, also with no column for the names", () => {
        const chart = { type: "scatter", x: "effect", y: "p" } as const;

        expect(drawn(viewOf(chart, { labels: { points: [{ row: 4, name: "my gene" }] } })).facts.names).toEqual(["my gene"]);
        expect(drawn(viewOf(SCATTER, { labels: { points: [{ row: 4, name: "DOWN2" }] } })).facts.names).toEqual(["DOWN2"]);
    });

    it("a long name is cut", () => {
        const name = "n".repeat(100_000);

        const { facts, option } = drawn(viewOf({ type: "scatter", x: "effect", y: "p" }, { labels: { points: [{ row: 5, name }] } }));

        expect(JSON.stringify([facts, option]).length).toBeLessThan(10_000);
    });

    it("two rows with one name stay apart, and a removed point has no name", () => {
        const rows = [...GENES, { gene: "UP1", effect: -1.5, p: 0.5, depth: 5, arm: "A" }];
        const labels = { top: 0, points: [{ row: 6, name: "UP1" }] };
        const named = drawn(viewOf(SCATTER, { labels }), rows);

        const [series] = seriesOf(named.option).filter(({ id }) => id === POINT_NAMES);
        const [leader] = markLineData(series ?? {});
        expect(isUnknownArray(leader) ? leader[0] : leader).toEqual({ coord: [-1.5, 5] });
        const removedBy: Partial<TableInput>[] = [{ filters: [{ kind: "number", column: "depth", test: "notEqual", value: 5 }] }, { axes: { x: { min: 0 } } }];
        for (const more of removedBy) expect(drawn(viewOf(SCATTER, { labels, ...more }), rows).facts.names).toEqual([]);
        expect(drawn(viewOf(VOLCANO, { labels, look: { hiddenGroups: ["Below a threshold"] } }), rows).facts.names).toEqual([]);
    });

    it("the names of an MA plot have their places on its log axis", () => {
        const rows = GENES.map((row) => ({ ...row, depth: Number(row.depth) + 1 }));
        const { option, facts } = drawn(
            viewOf({ type: "ma", x: "depth", y: "effect", label: "gene" }, { labels: { points: [{ row: 0, name: "UP1" }] } }),
            rows,
        );

        expect(facts).toMatchObject({ names: ["UP1"], leftOut: [] });
        const layout = drawnLayout(echarts, option, PAGE);
        expect(layout.texts.map(({ text }) => text)).toContain("UP1");
    });
});

describe("no name lies on a name or on a line", () => {
    /** Genes whose most significant ones lie together near the cut-off lines. */
    function crowdedGenes(seed: number): ChartRow[] {
        const at = (index: number, salt: number): number => Math.abs(Math.sin(seed * 12.9898 + index * 78.233 + salt * 37.719) * 43758.5453) % 1;
        const stems = ["Gm", "CXCL", "MMP", "HLA-DR", "Cyp2e", "WNT", "IL"];
        return Array.from({ length: 300 }, (_, i) => {
            const isNear = i < 14;
            const side = i % 2 === 0 ? 1 : -1;
            return {
                gene: `${stems[i % stems.length] ?? ""}${String(1 + Math.floor(at(i, 1) * 9_000))}`,
                effect: isNear ? side * (1.02 + at(i, 2) * 0.35) : (at(i, 2) - 0.5) * 3,
                p: 10 ** -(isNear ? 1.35 + at(i, 3) * 1.2 : at(i, 3) * 1.25),
            };
        });
    }
    const SEEDS = Array.from({ length: 12 }, (_, seed) => seed + 1);

    it("scenario: Many genes near the cut-off lines, on the page and in a report", () => {
        for (const seed of SEEDS) {
            const { option, facts } = drawn(viewOf(VOLCANO), crowdedGenes(seed));

            expect(facts.names.length).toBeGreaterThan(0);
            expect(coveredNames(drawnLayout(echarts, option, PAGE), facts.names)).toEqual([]);
        }
    });

    it.each([
        ["a small", { widthPx: 320, heightPx: 260 }, {}],
        ["a large", { widthPx: 1_400, heightPx: 900 }, {}],
        ["a large with large text", { widthPx: 1_000, heightPx: 700 }, { look: { textSize: "large" } }],
        ["a page with limits", PAGE, { axes: { x: { min: 0.5, max: 1.6 } } }],
    ] as const)("%s plot of the app", (_name, size, more) => {
        for (const seed of SEEDS) {
            const { option, facts } = workbenchChart(viewOf(VOLCANO, more), { table: tableOf(crowdedGenes(seed)), trees: {} }, size)._unsafeUnwrap();

            const layout = drawnLayout(echarts, option, size);
            expect(facts.names.length).toBeGreaterThan(0);
            const texts = new Set(layout.texts.map(({ text }) => text));
            expect(facts.names.filter((name) => !texts.has(name))).toEqual([]);
            expect(coveredNames(layout, facts.names)).toEqual([]);
        }
    });

    it.each(Object.keys(CHART_EXPORT_SIZES))("the %s export of a report", (kind) => {
        const size = Object.entries(CHART_EXPORT_SIZES).find(([name]) => name === kind)?.[1];
        if (size === undefined) throw new Error(`no export has the size ${kind}`);
        for (const seed of SEEDS) {
            const option = exportOption(drawn(viewOf(VOLCANO), crowdedGenes(seed)).option, size.textPx, size.widthPx, size.heightPx);
            const names = namesIn(option).flatMap((name) => (typeof name === "string" ? [name] : []));

            expect(names.length).toBeGreaterThan(0);
            expect(coveredNames(drawnLayout(echarts, option, size), names)).toEqual([]);
        }
    });

    it("scenario: A small plot", () => {
        const tables = { table: tableOf(crowdedGenes(1)), trees: {} };
        const namesAt = (size: ChartSize): number => workbenchChart(viewOf(VOLCANO), tables, size)._unsafeUnwrap().facts.names.length;

        expect(namesAt({ widthPx: 260, heightPx: 180 })).toBeLessThan(namesAt({ widthPx: 1_400, heightPx: 900 }));
    });
});
