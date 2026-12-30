import { describe, expect, it } from "bun:test";

import { z } from "zod";

import { parseJsonAs } from "../../lib/parse-json.js";
import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { CHART_TYPES } from "../chart-types.js";
import { chartScale, ChartSettingsSchema, survivalFault } from "../view-charts.js";
import { CHART_SETTINGS, FileViewSchema, rolesOf, VIEW_CHARTS, ViewUpdateSchemas, type ChartSelection } from "../view.js";

/** The members of a chart that name no column of its table: the extras of one type. */
const EXTRAS = new Set(["type", "trees", "thresholds", "tests", "orientation", "arrangement", "donut", "genes", "track", "eventIs"]);

function placesIn(value: unknown, prefix = ""): string[] {
    const members = parseUnknownRecord(value);
    if (members === undefined) return [prefix];
    return Object.entries(members).flatMap(([name, member]) => placesIn(member, prefix === "" ? name : `${prefix}.${name}`));
}

describe("the table of the charts", () => {
    it("scenario: Each member of the settings has a name in the list", () => {
        expect(placesIn(ChartSettingsSchema.parse({ axes: { x: { title: null }, y: { title: null } } })).sort()).toEqual([...CHART_SETTINGS].sort());
    });

    it.each([...CHART_TYPES])("scenario: Each type of the contract, the roles of %s", (type) => {
        const members = Object.keys(VIEW_CHARTS[type].chart.shape).filter((member) => !EXTRAS.has(member));

        const roles = rolesOf(type);
        expect([...roles.keys()].sort()).toEqual(members.sort());
        // The person tells two roles of one chart apart by their labels.
        const words = [...roles.values()];
        expect(new Set(words.map(({ label }) => label)).size).toBe(words.length);
        for (const { label, help } of words) {
            expect({
                label,
                isShort: label.length <= 30,
                isTerm: label[0] === label[0]?.toUpperCase() && !label.endsWith(".") && !label.includes("?"),
            }).toEqual({
                label,
                isShort: true,
                isTerm: true,
            });
            // One sentence, which can hold a number such as 0.5.
            expect({ help, isShort: help.length <= 90, isSentence: help.endsWith(".") && !help.includes("?") && !help.includes(". ") }).toEqual({
                help,
                isShort: true,
                isSentence: true,
            });
        }
    });

    it.each([...CHART_TYPES])("the selection of %s names its own roles", (type) => {
        const { press, area }: ChartSelection = VIEW_CHARTS[type].selection;
        const roles = rolesOf(type);
        const kindOf = (role: string): string => {
            const kind = roles.get(role)?.kind;
            if (kind === undefined) throw new Error(`${type} has no role ${role}`);
            return kind;
        };

        if (press !== "row") {
            if (press.group !== undefined) kindOf(press.group);
            if ("range" in press) expect(kindOf(press.range)).toBe("number");
            else expect(["category", "group"]).toContain(kindOf(press.values));
        }
        const axes = area === undefined ? [] : area === "x" ? ["x"] : ["x", "y"];
        for (const axis of axes) expect(["number", "pValue", "place"]).toContain(kindOf(axis));
    });

    it("scenario: A label that is true for each use", () => {
        const labelsOf = (type: "volcano" | "km" | "waterfall"): (string | undefined)[] => ["x", "y"].map((role) => rolesOf(type).get(role)?.label);

        expect([labelsOf("volcano"), labelsOf("km"), labelsOf("waterfall")]).toEqual([
            ["Effect size", "P value"],
            ["Time", "Event-free probability"],
            ["Category", "Value"],
        ]);
    });

    it("count marks name source roles for selection", () => {
        expect(VIEW_CHARTS.pie.countSelection).toEqual({ press: { values: "group" } });
        expect(VIEW_CHARTS["stacked-bar"].countSelection).toEqual({ press: { values: "x", group: "group" } });
        expect(VIEW_CHARTS["normalized-bar"].countSelection).toEqual({ press: { values: "x", group: "group" } });
        expect(VIEW_CHARTS.lollipop.countSelection).toEqual({ press: { range: "x", group: "group" }, area: "x" });
    });

    it.each([...CHART_TYPES])("no label of %s names the usual example of the chart", (type) => {
        const labels = [...rolesOf(type).values()].map(({ label }) => label);

        const examples = ["survival", "patient", "gene", "arm", "sample", "tumor", "pathway", "fold", "expression"];
        expect(
            labels.filter((label) =>
                label
                    .toLowerCase()
                    .split(" ")
                    .some((word) => examples.includes(word)),
            ),
        ).toEqual([]);
    });

    it("scenario: A cell of a heatmap, and a bin of a histogram", () => {
        expect(VIEW_CHARTS.heatmap.selection).toEqual({ press: { values: "x", group: "y" } });
        expect(VIEW_CHARTS.histogram.selection).toEqual({ press: { range: "x", group: "group" } });
    });

    it.each([...CHART_TYPES])("no log scale is on an axis of %s that shows a logarithm already", (type) => {
        const settings: readonly string[] = VIEW_CHARTS[type].settings;

        for (const axis of ["x", "y"] as const) if (chartScale(type, axis) === "neg_log10") expect(settings).not.toContain(`axes.${axis}.log`);
    });

    it("scenario: A saved view keeps its titles", () => {
        const parsed = (axes: object): unknown =>
            FileViewSchema.parse({ kind: "table", source: { path: "/a/b.csv" }, chart: { type: "line", x: "a", y: "b" }, axes });

        const saved = parsed({ y: { title: "Overall survival" } });
        expect(saved).toMatchObject({ axes: { y: { title: "Overall survival" } } });
        expect(parseJsonAs(JSON.stringify(saved), FileViewSchema)).toEqual(FileViewSchema.parse(saved));
        // A view of an older app has no title, and an older app must read a view that nobody gave one.
        expect(JSON.stringify(parsed({ y: { min: 1 } }))).not.toContain("title");
    });

    it("a role says if the chart draws without it, and if it takes more columns", () => {
        const heatmap = rolesOf("heatmap");

        expect(heatmap.get("x")).toMatchObject({ optional: false, list: false });
        expect(heatmap.get("tracks")).toMatchObject({ optional: true, list: true });
        expect(rolesOf("volcano").get("label")).toMatchObject({ optional: true, list: false });
    });

    it("scenario: The columns that can be an event-free probability", () => {
        expect(rolesOf("km").get("y")?.kind).toBe("survival");
        const rows = (shares: readonly number[], group = "A") => shares.map((share, time) => ({ group, time, share }));

        expect(survivalFault(rows([1, 0.8, 0.8, 0.2]))).toBeUndefined();
        expect(survivalFault([...rows([1, 0.2]), ...rows([1, 0.9], "B")])).toBeUndefined();
        expect(survivalFault(rows([1, 0, 1]))).toEqual({ group: "A", time: 2, from: 0, to: 1 });
        // Two rows of one time have no order.
        expect(survivalFault([{ group: "A", time: 0, share: 0.9 }, ...rows([1, 0.5])])).toBeUndefined();
        for (const over of [1.2, 1.0000000001]) expect(survivalFault(rows([1, over]))).toEqual({ group: "A", time: 1, from: 1, to: over });
    });

    it("scenario: Who set a column", () => {
        const view = { kind: "table", source: { path: "/a/b.csv" }, chart: { type: "line", x: "a", y: "b" } };
        const chosen = [
            { role: "x", column: "a", by: "person" },
            { role: "group", column: null, by: "app" },
        ];

        expect(FileViewSchema.parse(view)).not.toHaveProperty("chosen");
        expect(FileViewSchema.parse({ ...view, chosen })).toMatchObject({ chosen });
        expect(Object.keys(ViewUpdateSchemas.table.shape)).not.toContain("chosen");
    });

    it("scenario: The schema of a call", () => {
        const { axes, look, labels } = ViewUpdateSchemas.table.shape;

        const textOf = (group: unknown): string => z.instanceof(z.ZodType).parse(group).description ?? "";
        expect(textOf(look)).toStartWith("Only `textSize` for heatmap, pie, ");
        expect(textOf(axes)).toStartWith("Only `title` for heatmap, km, forest, roc, gsea, oncoprint. None for pie, ");
        expect(textOf(labels)).toEndWith("`top` only for volcano, manhattan.");
        // The words for a person cost tokens in each request, and the agent has its own text.
        const schema = JSON.stringify(z.toJSONSchema(ViewUpdateSchemas.table, { io: "input" }));
        const words = CHART_TYPES.flatMap((type) => [...rolesOf(type).values()].map(({ help }) => help));
        expect(words.filter((help) => schema.includes(help))).toEqual([]);
    });
});
