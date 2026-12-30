import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { CHART_TYPES, type ChartType } from "../../../contracts/chart-types.js";
import { rolesOf } from "../../../contracts/view-charts.js";
import { CHART_SETTINGS, FileViewSchema, VIEW_CHARTS, type ChartSetting, type FileView } from "../../../contracts/view.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { loadChartRuntime, renderChartSvg, type ChartRuntime } from "../../../report-render/chart-export.js";
import type { ChartRow } from "../../../report-render/chart.js";
import { drawnLayout } from "../../../report-render/test/drawn-layout.js";
import { deriveView, type DerivedView } from "../../../report-render/derive-view.js";
import { chartPageSize } from "../../../report-render/design.js";
import { sizesWholeText } from "../../../report-render/view-look.js";
import { viewTable, type ChartView } from "../../../report-render/view-rows.js";
import { projectFiles, writeFiles } from "../__fixtures__/open-view.js";
import { calledView, readCalledView } from "../called-view.js";

const PATH = "/analysis-001/rows.csv";
const ROWS: ChartRow[] = Array.from({ length: 48 }, (_, i) => ({
    id: `r${String(i)}`,
    cat: `c${String(i % 6)}`,
    cat2: `d${String(i % 4)}`,
    group: `g${String(i % 3)}`,
    n: i + 1,
    m: ((i * 7) % 13) + 1,
    p: 1 / (2 + ((i * 11) % 37)),
    effect: ((i * 5) % 11) - 5,
    survival: 1 - i / 60,
    end: i + 5,
    one: i % 2,
    zero: 0,
    twenty: 20,
    from: `a${String(i)}`,
    to: `b${String(i)}`,
    share: (i % 10) / 10,
    member: `m${String(Math.floor(i / 4))}`,
    position: i * 1_000 + 1,
    change: ((i * 5) % 11) * 20 - 100,
    tiny: 10 ** -(1 + (i % 12)),
    id2: `chr${String(Math.floor(i / 8) + 1)}`,
    mutation: ["Missense_Mutation", "Nonsense_Mutation"][i % 2] ?? "",
}));
const TABLE = viewTable(Object.keys(ROWS[0] ?? {}), ROWS, true);

/** One chart of each type, with the columns that show each of its settings. */
const CHARTS: Record<ChartType, Readonly<Record<string, string>>> = {
    heatmap: { x: "cat", y: "id", value: "m" },
    upset: { x: "member", group: "cat2" },
    km: { x: "n", y: "survival", group: "one" },
    violin: { x: "cat", y: "m", group: "group" },
    forest: { y: "id", x: "m", low: "zero", high: "twenty" },
    dotplot: { y: "id", x: "m", color: "p" },
    volcano: { x: "effect", y: "p", label: "id" },
    ma: { x: "n", y: "effect", p: "p", label: "id" },
    manhattan: { x: "position", y: "tiny", group: "id2", label: "id" },
    qq: { x: "n", y: "m" },
    pca: { x: "n", y: "m", group: "group", label: "id" },
    roc: { x: "share", y: "share", group: "group" },
    gsea: { x: "n", y: "effect", hit: "one", metric: "m" },
    sankey: { x: "from", y: "to", value: "n" },
    scatter: { x: "n", y: "m", group: "group", label: "id" },
    embedding: { x: "n", y: "m", group: "group" },
    bar: { x: "cat", y: "m", group: "group" },
    line: { x: "n", y: "m", group: "group" },
    histogram: { x: "m", group: "group" },
    box: { x: "cat2", y: "m", group: "group" },
    pie: { group: "id", value: "m" },
    radar: { x: "cat", y: "m", group: "id" },
    "stacked-bar": { x: "id", y: "m", group: "group" },
    "normalized-bar": { x: "id", y: "m", group: "group" },
    oncoprint: { x: "cat", y: "cat2", value: "mutation" },
    lollipop: { x: "n", y: "m", group: "group", label: "id" },
    locuszoom: { x: "position", y: "p", color: "share", label: "id" },
    network: { x: "cat", y: "cat2", value: "n" },
    chord: { x: "cat", y: "cat2", value: "n" },
    waterfall: { x: "id", y: "change", group: "group" },
    swimmer: { y: "id", low: "n", high: "end", group: "group" },
    beeswarm: { x: "effect", y: "cat", group: "group" },
};

/** The types whose y shows a -log10 or a share, which stays under 2. */
const LOW_Y: ReadonlySet<ChartType> = new Set(["volcano", "locuszoom", "normalized-bar"]);

/** A value of each setting that no chart draws by itself. */
const VALUES: Record<ChartSetting, object> = {
    "axes.x.min": { axes: { x: { min: 1.5 } } },
    "axes.x.max": { axes: { x: { max: 4.5 } } },
    "axes.x.log": { axes: { x: { log: true } } },
    "axes.x.title": { axes: { x: { title: "Months to relapse" } } },
    "axes.y.min": { axes: { y: { min: 1.5 } } },
    "axes.y.max": { axes: { y: { max: 4.5 } } },
    "axes.y.log": { axes: { y: { log: true } } },
    "axes.y.title": { axes: { y: { title: "Overall survival" } } },
    camera: { camera: { x: [1, 5], y: [0.2, 13] } },
    "look.opacity": { look: { opacity: 0.35 } },
    "look.pointSize": { look: { pointSize: 6 } },
    "look.textSize": { look: { textSize: "large" } },
    "look.hideGrid": { look: { hideGrid: true } },
    "look.hideGuides": { look: { hideGuides: true } },
    "look.samples": { look: { samples: true } },
    "look.hiddenGroups": { look: { hiddenGroups: ["g0", "Up", "p < 0.1", "chr1"] } },
    "labels.points": { labels: { points: [{ row: 5, name: "r5" }] } },
    "labels.top": { labels: { top: 3 } },
};
function valueOf(type: ChartType, setting: ChartSetting): object {
    // A chart draws the samples of few rows by itself, thus only their end shows.
    if (setting === "look.samples") return { look: { samples: false } };
    if (LOW_Y.has(type) && setting === "axes.y.min") return { axes: { y: { min: 0.1 } } };
    return LOW_Y.has(type) && setting === "axes.y.max" ? { axes: { y: { max: 0.9 } } } : VALUES[setting];
}

const isDrawn = (type: ChartType, setting: ChartSetting): boolean => VIEW_CHARTS[type].settings.some((place) => place === setting);

function viewOf(type: ChartType, members: object = {}): ChartView {
    const view: FileView = FileViewSchema.parse({ kind: "table", source: { path: PATH }, chart: { type, ...CHARTS[type] }, ...members });
    if (view.kind !== "table" || view.chart === null) throw new Error("the test needs a chart");
    return { ...view, chart: view.chart };
}

const svgOf = ({ option }: DerivedView): string => renderChartSvg(echarts, option, chartPageSize(320))._unsafeUnwrap();

const drawn = (type: ChartType, members?: object): DerivedView => deriveView(viewOf(type, members), { table: TABLE, trees: {} })._unsafeUnwrap();

let root: string;
let echarts: ChartRuntime;
beforeAll(async () => {
    echarts = await loadChartRuntime();
    root = await realpath(await mkdtemp(join(tmpdir(), "chart-settings-")));
    await writeFiles(root, { "own/rows.csv": "id\n" });
});
afterAll(() => rm(root, { recursive: true, force: true }));

/** What the agent reads when it names the members, or `undefined` for a view that shows. */
async function refusalOf(type: ChartType, members: object): Promise<string | undefined> {
    const named = readCalledView({ kind: "table", path: PATH, chart: { type, ...CHARTS[type] }, ...members })._unsafeUnwrap();
    const called = await calledView(named, { readAccess: projectFiles(root).readAccess, session: makeSession(), open: undefined });
    return called.isErr() ? called.error : undefined;
}

describe("each setting of each chart", () => {
    it.each([...CHART_TYPES])("scenario: Each type of the contract, the settings of %s", async (type) => {
        const plain = drawn(type);
        const plainSvg = svgOf(plain);
        for (const setting of CHART_SETTINGS) {
            const refusal = await refusalOf(type, VALUES[setting]);
            const derived = drawn(type, valueOf(type, setting));
            const { facts } = derived;
            // The option can change with no mark, for example in a series that draws none. Only the theme of an app draws the
            // lines of the grid.
            const isSame = setting === "look.hideGrid" ? JSON.stringify(derived.option) === JSON.stringify(plain.option) : svgOf(derived) === plainSvg;
            if (!isDrawn(type, setting)) {
                expect([setting, refusal?.startsWith(`a ${type} does not draw \`${setting}\`. `), isSame]).toEqual([setting, true, true]);
                continue;
            }
            const inPicture = setting === "look.textSize" && sizesWholeText(type);
            expect([setting, refusal, isSame, facts.leftOut]).toEqual([setting, undefined, inPicture, []]);
        }
    });

    it("scenario: An opacity of a heatmap", async () => {
        const refusal = await refusalOf("heatmap", { look: { opacity: 0.5 } });

        expect(refusal).toContain("a heatmap does not draw `look.opacity`. It draws `axes.x.title`, `axes.y.title`, `look.textSize`. `look.opacity` is for ");
        expect(refusal).toContain("scatter");
        expect(refusal).toEndWith("Leave it out or take another type; nothing was drawn");
    });

    it("scenario: A log axis of a volcano plot", async () => {
        expect(await refusalOf("volcano", { axes: { y: { log: true } } })).toContain("The axis of `axes.y.log` shows a logarithm already.");
        expect(await refusalOf("volcano", { axes: { x: { log: true } } })).toBeUndefined();
    });

    it("scenario: A default beside a chart", async () => {
        const members = { axes: { x: { min: null, log: false } }, camera: null, look: { opacity: null, samples: false, hiddenGroups: [] }, labels: { top: 0 } };

        expect(await refusalOf("heatmap", members)).toBeUndefined();
    });

    it("scenario: A stored heatmap with a setting that it does not draw", () => {
        const { option, facts } = drawn("heatmap", { look: { opacity: 0.5 }, axes: { y: { max: 1 } } });

        expect(option).toEqual(drawn("heatmap").option);
        expect(facts.leftOut).toEqual(["axes", "look"]);
    });
});

describe("the title of an axis", () => {
    const TITLES = { x: "Months to relapse", y: "Overall survival" };
    const titled = CHART_TYPES.filter((type) => isDrawn(type, "axes.y.title"));
    const axes = { x: { title: TITLES.x }, y: { title: TITLES.y } };
    const textsOf = ({ option }: DerivedView): string[] => drawnLayout(echarts, option, { widthPx: 600, heightPx: 400 }).texts.map(({ text }) => text);
    const kmOf = (survival: string, members: object = {}): DerivedView => {
        const rows = [1, 0.8, 0.5].map((share, i) => ({ time: i * 6, [survival]: share }));
        const view = viewOf("km", members);
        const chart = { type: "km", x: "time", y: survival } as const;
        return deriveView({ ...view, chart }, { table: viewTable(["time", survival], rows, true), trees: {} })._unsafeUnwrap();
    };

    it("each chart with two axes has it", () => {
        expect(CHART_TYPES.filter((type) => !titled.includes(type)).sort()).toEqual(["chord", "network", "pie", "radar", "sankey", "upset"]);
        expect(CHART_TYPES.filter((type) => isDrawn(type, "axes.x.title"))).toEqual(titled);
    });

    it.each(titled)("scenario: A title in place of the name of a column, on a %s", (type) => {
        const texts = textsOf(drawn(type, { axes }));

        // The corner key of a map draws an arrow behind the name.
        for (const title of [TITLES.x, TITLES.y]) expect([title, texts.filter((text) => text.replace(" →", "") === title).length]).toEqual([title, 1]);
        expect(drawn(type, { axes }).facts.leftOut).toEqual([]);
    });

    it("the title of the value of a horizontal bar stands on the axis of the value", () => {
        const view = viewOf("bar", { axes: { y: { title: TITLES.y } } });
        const chart = { type: "bar", x: "id", y: "m", orientation: "horizontal" } as const;
        const { option } = deriveView({ ...view, chart }, { table: TABLE, trees: {} })._unsafeUnwrap();

        expect([option.xAxis, option.yAxis]).toMatchObject([{ type: "value", name: TITLES.y }, { type: "category" }]);
    });

    it("scenario: The order of the titles", () => {
        const columnNames = [{ column: "effect", name: "Change of the signal" }];
        const nameOf = (members: object): unknown => parseUnknownRecord(drawn("ma", members).option.yAxis)?.name;

        expect(nameOf({ columnNames, axes: { y: { title: "Shrunken effect" } } })).toBe("Shrunken effect");
        expect(nameOf({ columnNames, axes: { y: { title: null } } })).toBe("Change of the signal");
        expect(nameOf({})).toBe("effect");
    });

    it("scenario: The default of a Kaplan-Meier chart", () => {
        expect(textsOf(kmOf("surv"))).toContain("Event-free probability");
        expect(textsOf(kmOf("Overall survival"))).toContain("Overall survival");
        expect(textsOf(kmOf("surv", { columnNames: [{ column: "surv", name: "Relapse-free survival" }] }))).toContain("Relapse-free survival");
        expect(textsOf(kmOf("surv", { axes: { y: { title: "Overall survival" } } }))).toContain("Overall survival");
    });
});

describe("a column of texts in a role of numbers", () => {
    const TEXT = "cat2";
    const wanting = CHART_TYPES.flatMap((type) =>
        [...rolesOf(type)].flatMap(([role, { kind }]) =>
            (kind === "number" || kind === "pValue" || kind === "survival") && role in CHARTS[type] ? [[type, role] as const] : [],
        ),
    );

    it.each(wanting)("a %s with texts as `%s` gives a reason with the column", (type, role) => {
        const view = viewOf(type);
        const derived = deriveView({ ...view, chart: { ...view.chart, [role]: TEXT } }, { table: TABLE, trees: {} });

        const reason = derived._unsafeUnwrapErr();
        expect(["cat2", 'holds no positive "y" value', 'and its end "d0"'].filter((part) => reason.includes(part))).not.toEqual([]);
    });

    it("scenario: A name as the height of a volcano plot", () => {
        const view = viewOf("volcano");

        expect(deriveView({ ...view, chart: { type: "volcano", x: "effect", y: "id" } }, { table: TABLE, trees: {} })._unsafeUnwrapErr()).toBe(
            "`y` of a volcano takes p values from 0 to 1, and the column id holds no number; nothing was drawn",
        );
    });

    it("a column of numbers with some texts draws its numbers", () => {
        const rows = ROWS.map((row, i) => ({ ...row, effect: i === 0 ? "<0.1" : String(row.effect) }));
        const table = viewTable(Object.keys(rows[0] ?? {}), rows, true);

        expect(deriveView(viewOf("volcano"), { table, trees: {} }).isOk()).toBe(true);
    });
});

describe("the points that a log scale leaves out", () => {
    it("scenario: A log axis over values of 0, and over effects that go down", () => {
        expect(drawn("volcano", VALUES["axes.x.log"]).facts.offLogAxis).toBe(ROWS.filter(({ effect }) => Number(effect) <= 0).length);
        expect(drawn("scatter", VALUES["axes.x.log"]).facts.offLogAxis).toBeUndefined();
        expect(drawn("volcano").facts.offLogAxis).toBeUndefined();
    });
});
