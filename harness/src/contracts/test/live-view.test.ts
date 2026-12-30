import { describe, expect, it } from "bun:test";

import { KINDS } from "../../tools/display/called-view.js";
import { FileViewSchema, LiveViewSchema, VIEW_MEMBERS, viewWith, ViewUpdateSchemas, type LiveView } from "../view.js";

const source = { path: "/a1/runs/r1/T1S1/output/de.csv", version: null };
const read = (view: object, update?: unknown): LiveView => LiveViewSchema.parse({ version: 1, view: { source, ...view }, update });
const table = (update: unknown, view: object = {}): LiveView => read({ kind: "table", ...view }, update);

describe("the update of a live view", () => {
    it("the agent can name each kind of a file", () => {
        expect(Object.keys(VIEW_MEMBERS).sort()).toEqual([...KINDS].sort());
    });

    it.each([...KINDS])("scenario: Each member that the agent can name, of %s", (kind) => {
        const ofAgent = Object.entries<{ readonly set: string }>(VIEW_MEMBERS[kind]).flatMap(([member, { set }]) => (set === "agent" ? [member] : []));

        expect(Object.keys(ViewUpdateSchemas[kind].shape).sort()).toEqual(ofAgent.sort());
    });

    it.each([...KINDS])("scenario: An update that names nothing, of %s", (kind) => {
        const live: unknown = read({ kind }, {});

        expect(live).toEqual({ version: 1, view: FileViewSchema.parse({ kind, source }), update: {} });
    });

    it("scenario: Only the named members", () => {
        const named: object[] = [
            { form: "chart" },
            { chart: null },
            { filters: [] },
            { axes: { y: { log: true } } },
            { look: { opacity: 0.4 } },
            { labels: { top: 3 } },
            { table: { search: "ISG" } },
            { table: { sort: [{ column: "padj", descending: false }] } },
        ];

        for (const update of named) expect(table(update).update).toEqual(update);
    });

    it("scenario: A present value that the agent named", () => {
        expect(table({ look: { opacity: 0.4 } }, { look: { opacity: 0.4 } }).update).toEqual({ look: { opacity: 0.4 } });
    });

    it.each([
        ["a member of another kind", { map: "X_umap" }],
        ["the selection of the person", { selection: null }],
        ["the kind", { kind: "table" }],
        ["the source", { source }],
        ["a value of the wrong form", { form: "map" }],
        ["an unknown member of a group", { look: { shadow: true } }],
        ["a value that is no object", "chart"],
        ["a null", null],
    ])("scenario: A bad update: %s goes, and the view stays", (_name, update) => {
        expect(table(update)).toEqual(table(undefined));
        expect(table(update)).not.toHaveProperty("update");
    });

    it("scenario: An update that does not go together with its view", () => {
        const view = { axes: { x: { max: 4 } } };

        expect(table({ axes: { x: { min: 8 } } }, view)).not.toHaveProperty("update");
        expect(table({ axes: { x: { min: 2 } } }, view).update).toEqual({ axes: { x: { min: 2 } } });
    });

    it("scenario: An older card with a tab", () => {
        const card = LiveViewSchema.parse({ version: 1, view: { kind: "table", source }, tab: "open" });

        expect(Object.keys(card)).toEqual(["version", "view"]);
    });

    it("scenario: A view of no file", () => {
        const parsed = LiveViewSchema.safeParse({ version: 1, view: { kind: "run", runId: "r1" }, update: {} });

        expect(parsed.error?.issues[0]?.message).toBe("The view shows no file.");
    });
});

describe("a view beside a live view", () => {
    const beside = { view: { kind: "genome", source: { path: "/a1/peaks.bed" } }, update: { locus: "chr1:1-9" } };
    const live = (second: unknown): LiveView =>
        LiveViewSchema.parse({ version: 1, view: { kind: "table", source }, update: { form: "chart" }, beside: second });

    it("holds its view, its update, and a link only when the call asked for it", () => {
        const complete = FileViewSchema.parse(beside.view);

        const both: unknown = live(beside).beside;
        expect(both).toEqual({ view: complete, update: beside.update });
        expect(live({ ...beside, linked: true }).beside).toMatchObject({ linked: true });
        expect(live(undefined)).not.toHaveProperty("beside");
    });

    it("a wrong one is absent, and the first view stays", () => {
        for (const wrong of [{ view: { kind: "run", runId: "r1" } }, { ...beside, linked: false }, "beside", null])
            expect(live(wrong)).toEqual(live(undefined));
        expect(live({ ...beside, update: { form: "chart" } }).beside).not.toHaveProperty("update");
    });
});

describe("a view with an update", () => {
    const open = FileViewSchema.parse({
        kind: "table",
        source,
        chart: { type: "volcano", x: "lfc", y: "padj", label: "gene" },
        axes: { x: { min: -4, max: 4 } },
        filters: [{ kind: "blank", column: "padj", exclude: true }],
        look: { opacity: 0.4, hideGrid: true },
        table: { search: "ISG" },
    });
    if (open.kind !== "table") throw new Error("the test needs a table");
    const changed = (update: object): unknown => viewWith(open, update)._unsafeUnwrap();

    it("scenario: The members of a group merge", () => {
        expect(changed({ look: { opacity: 0.8 }, axes: { x: { max: 6 } }, table: { hidden: ["stat"] } })).toEqual({
            ...open,
            look: { ...open.look, opacity: 0.8 },
            axes: { ...open.axes, x: { ...open.axes.x, max: 6 } },
            table: { ...open.table, hidden: ["stat"] },
        });
    });

    it("scenario: Another member is a whole value", () => {
        const filters = [{ kind: "number", column: "lfc", test: "greaterThan", value: 1 }];
        const chart = { type: "volcano", x: "lfc", y: "pvalue" };

        expect(changed({ filters, chart })).toEqual({ ...open, filters, chart });
    });

    it("says which limits do not go together", () => {
        expect(viewWith(open, { axes: { x: { min: 8 } } })._unsafeUnwrapErr()).toBe("axes.x.min: `min` is less than `max`.");
    });
});
