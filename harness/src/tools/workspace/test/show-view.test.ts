import { describe, expect, it } from "bun:test";

import type { ModelMessage } from "ai";

import { referenceRecords } from "../../../app/open-view.js";
import { FileReferencePartSchema } from "../../../contracts/schemas/chat-parts.js";
import { ViewTurnReferenceSchema } from "../../../contracts/turn-references.js";
import { ViewSchema } from "../../../contracts/view.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { runLoop } from "../../../loop/run-loop.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../testing.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createShowFileTool } from "../show-file.js";
import { viewOfShort } from "../short-view.js";

const tool = createShowFileTool(
    createWorkspaceFilesystem(
        diskReads({
            resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
            resolveProjectView: () =>
                Promise.resolve({
                    ...EMPTY_PROJECT_VIEW,
                    project: { indexRoots: [{ indexRootId: "s1", name: "Local files", root: { hostPath: "/drives/s1" }, protected: false }] },
                }),
        }),
    ),
);

const TABLE = "/project/s1/de.csv";
const VOLCANO = { type: "volcano", x: "lfc", y: "padj", thresholds: { significance: 0.01, effect: 2 } };

/** A message of a person with the open tab that shows `view`, as the turn gives it to the model. */
function message(view: object | undefined, { text = "Color this by process", compare }: { text?: string; compare?: object } = {}): ModelMessage[] {
    const records =
        view === undefined
            ? []
            : referenceRecords([
                  ViewTurnReferenceSchema.parse({
                      kind: "view",
                      version: 1,
                      active: { tab: "de.csv", view, compare: compare && { view: compare } },
                      screen: { theme: "light", width: 900, height: 600 },
                  }),
              ]);
    return [{ role: "user", content: text }, ...records];
}

async function show(input: unknown, messages: readonly ModelMessage[] = []) {
    const { ctx, emitted } = makeToolContext();
    const result = (await tool.execute(tool.inputSchema.parse(input), { ...ctx, messages }))._unsafeUnwrap();
    const data = parseUnknownRecord(parseUnknownRecord(emitted.at(0))?.data);
    return { result, emitted, live: data && FileReferencePartSchema.parse({ type: "data-file-reference", ...data }).liveView };
}

/** The view that `show_file` puts on the card for a change of the open tab. */
async function changed(open: object, view: object, path = TABLE) {
    const { result, live } = await show({ files: [{ path }], view, tab: "open" }, message(open));
    if (live === undefined) throw new Error(`no live view: ${JSON.stringify(result)}`);
    expect(live.tab).toBe("open");
    return live.view;
}

const table = (members: object) => ({ kind: "table", source: { path: TABLE }, ...members });

describe("show_file with a view", () => {
    it("scenario: Cells colored by a gene in a new tab", async () => {
        const { live } = await show({ files: [{ path: "runs/r1/s1/cells.zarr" }], view: { kind: "cells", color: { genes: ["ISG15"] } }, tab: "new" });

        expect(live).toMatchObject({
            version: 1,
            tab: "new",
            view: {
                kind: "cells",
                source: { path: "/analysis-001/runs/r1/s1/cells.zarr", version: null },
                color: { by: "genes", genes: ["ISG15"], average: false },
                filters: [],
                map: null,
            },
        });
    });

    it("links to the view with no tab, and a file with no view has no live view", async () => {
        expect((await show({ files: [{ path: "doc.pdf" }], view: { kind: "file", page: 4 } })).live).toMatchObject({
            tab: null,
            view: { kind: "file", place: { kind: "page", page: 4 } },
        });
        expect((await show({ files: [{ path: "doc.pdf" }] })).live).toBeUndefined();
    });

    it.each([
        ["image", { channels: [0, 2] }, { channels: [0, 2] }],
        ["volume", { slice: 12 }, { slice: 12 }],
        ["genome", { locus: "chr17:7,661,779-7,687,550" }, { locus: "chr17:7,661,779-7,687,550" }],
        ["structure", {}, { coloring: null }],
        ["table", { sheet: "Treated", form: "table" }, { sheet: "Treated", form: "table" }],
        ["cells", { map: "UMAP", split: "arm", color: { column: "cluster" } }, { map: "UMAP", split: "arm", color: { by: "column", column: "cluster" } }],
    ])("sets the controls of %s", async (kind, controls, expected) => {
        expect((await show({ files: [{ path: TABLE }], view: { kind, ...controls }, tab: "new" })).live?.view).toMatchObject({ kind, ...expected });
    });

    it("writes each condition of a filter", async () => {
        const filters = [
            { column: "arm", values: ["treated"], exclude: true },
            { column: "lfc", from: -1, to: 1, exclude: true },
            { column: "padj", to: 0.05 },
            { column: "mean", from: 10 },
        ];
        expect((await show({ files: [{ path: TABLE }], view: { kind: "table", filters }, tab: "new" })).live?.view).toMatchObject({
            filters: [
                { kind: "set", column: "arm", values: ["treated"], exclude: true },
                { kind: "range", column: "lfc", from: -1, to: 1, exclude: true },
                { kind: "number", column: "padj", test: "lessThanOrEqual", value: 0.05 },
                { kind: "number", column: "mean", test: "greaterThanOrEqual", value: 10 },
            ],
        });
    });

    it.each([
        ["scenario: A control of another kind", { view: { kind: "table", locus: "chr1:1-2" } }, "a view of the kind table has no `locus`"],
        ["a color of a table with no chart", { view: { kind: "table", color: { column: "arm" } } }, "has no chart"],
        ["the opposite of a range with one end", { view: { kind: "table", filters: [{ column: "p", to: 1, exclude: true }] } }, "both ends"],
        ["a range with its ends exchanged", { view: { kind: "table", filters: [{ column: "p", from: 2, to: 1 }] } }, "`from` is at most `to`"],
        ["two conditions on one filter", { view: { kind: "table", filters: [{ column: "p", from: 2, values: ["a"] }] } }, "`values` or a range"],
        ["a page and a line", { view: { kind: "file", page: 1, line: 2 } }, "`page` or `line`"],
        ["a tab with no view", { tab: "new" }, "give `view`"],
    ])("shows no card for %s", async (_name, input, detail) => {
        const { result, emitted } = await show({ files: [{ path: TABLE }], tab: "new", ...input });

        expect(emitted).toEqual([]);
        expect(result).toMatchObject({ shown: false, reason: "invalid_view" });
        expect(result).toHaveProperty("detail", expect.stringContaining(detail));
    });

    it("shows no card for a view of two files", async () => {
        const { result, emitted } = await show({ files: [{ path: "a.csv" }, { path: "b.csv" }], view: { kind: "table" }, tab: "new" });

        expect(result).toEqual({ shown: false, reason: "invalid_view", detail: "a `view` is for one file" });
        expect(emitted).toEqual([]);
    });
});

describe("show_file for the open tab", () => {
    it("scenario: Color the open volcano by a column", async () => {
        const filters = [{ kind: "number", column: "mean", test: "greaterThan", value: 10 }];
        const open = table({ chart: VOLCANO, filters, look: { opacity: 0.4 }, sheet: "Treated" });

        expect(await changed(open, { kind: "table", color: { column: "process" } })).toMatchObject({
            sheet: "Treated",
            chart: { ...VOLCANO, group: "process" },
            filters,
            look: { opacity: 0.4 },
        });
    });

    it("changes a category to a number, because a chart colors by one column", async () => {
        const view = await changed(table({ chart: { ...VOLCANO, group: "process" } }), { kind: "table", color: { column: "score", numeric: true } });

        expect(view).toMatchObject({ chart: { type: "volcano", color: "score" } });
        expect(view).not.toHaveProperty("chart.group");
    });

    it("shows each group of a new color, because the hidden groups are of the color before", async () => {
        const cells = { kind: "cells", source: { path: TABLE }, color: { by: "column", column: "arm" }, range: [0, 4], hiddenGroups: ["control"], map: "UMAP" };

        expect(
            await changed(table({ chart: VOLCANO, look: { hiddenGroups: ["Up"], opacity: 0.4 } }), { kind: "table", color: { column: "arm" } }),
        ).toMatchObject({
            look: { hiddenGroups: [], opacity: 0.4 },
        });
        expect(await changed(cells, { kind: "cells", color: { genes: ["ISG15"] } })).toMatchObject({ map: "UMAP", range: null, hiddenGroups: [] });
    });

    it("scenario: A lasso of the person stays", async () => {
        const axis = (column: string) => ({ column, log: false, zero: null });
        const corners = [
            [0, 0],
            [1, 0],
            [1, 1],
        ];
        const lasso = { kind: "region", region: { kind: "lasso", x: axis("lfc"), y: axis("mean"), corners }, exclude: false };
        const open = table({ filters: [lasso, { kind: "number", column: "padj", test: "lessThan", value: 0.1 }] });

        expect(await changed(open, { kind: "table", filters: [{ column: "padj", to: 0.01 }] })).toMatchObject({
            filters: [lasso, { kind: "number", column: "padj", test: "lessThanOrEqual", value: 0.01 }],
        });
        expect(await changed(open, { kind: "table", filters: [{ column: "padj" }] })).toHaveProperty("filters", [lasso]);
    });

    it("keeps the other end of an axis, and null is the limit of the data", async () => {
        const open = table({ axes: { x: { min: -5, max: 5 }, y: { max: 40 } } });

        expect(await changed(open, { kind: "table", axes: { x: { min: null, log: true } } })).toMatchObject({
            axes: { x: { min: null, max: 5, log: true }, y: { min: null, max: 40, log: false } },
        });
    });

    it("gives no selection of the person to the card", async () => {
        const open = table({ selection: { rule: { kind: "row", row: 4, name: "ISG15" }, count: 1, names: ["ISG15"] } });

        expect(await changed(open, { kind: "table", sort: { column: "padj" } })).toMatchObject({
            selection: null,
            table: { sort: [{ column: "padj", descending: false }] },
        });
    });

    describe("another sheet of a workbook", () => {
        const onA = (held: object) => table({ sheet: "A", ...held });
        const complete = (members: object): object => ViewSchema.parse(table(members));

        const OF_SHEET_A: [string, object][] = [
            ["filter", { filters: [{ kind: "set", column: "arm", values: ["treated"], exclude: false }] }],
            ["sort", { table: { sort: [{ column: "padj", descending: true }] } }],
            ["search", { table: { search: "ISG" } }],
            ["hidden columns", { table: { hidden: ["lfcSE"] } }],
            ["chart", { chart: VOLCANO }],
            ["form", { form: "chart" }],
            ["limits of the axes", { axes: { x: { min: -5 }, y: { log: true } } }],
            ["points with a name", { labels: { top: 5, points: [{ row: 1, name: "ISG15" }] } }],
            ["look", { look: { opacity: 0.4, hiddenGroups: ["Up"] } }],
            ["names of the columns", { columnNames: [{ column: "lfc", name: "Fold change" }] }],
        ];

        it.each(OF_SHEET_A)("scenario: The agent shows another sheet, with no %s of the sheet before", async (_name, held) => {
            expect<object>(await changed(onA(held), { kind: "table", sheet: "B" })).toEqual(complete({ sheet: "B" }));
        });

        it.each(OF_SHEET_A)("scenario: The open view does not name its sheet, and the %s goes", async (_name, held) => {
            expect<object>(await changed(table(held), { kind: "table", sheet: "B" })).toEqual(complete({ sheet: "B" }));
        });

        // The card never holds a selection, thus only the function shows what happens to it.
        it("ends the selection of the sheet before", () => {
            const selection = { rule: { kind: "row", row: 4, name: "ISG15" }, count: 1, names: ["ISG15"] };
            const open = ViewSchema.parse(onA({ selection }));
            if (open.kind !== "table") throw new Error(open.kind);

            expect(viewOfShort({ kind: "table", sheet: "B" }, open)._unsafeUnwrap()).toHaveProperty("selection", null);
            expect(viewOfShort({ kind: "table", sheet: "A" }, open)._unsafeUnwrap()).toHaveProperty("selection", selection);
        });

        it.each(OF_SHEET_A)("scenario: The agent names the open sheet, and the %s stays", async (_name, held) => {
            expect<object>(await changed(onA(held), { kind: "table", sheet: "A" })).toEqual(complete({ sheet: "A", ...held }));
        });

        it("takes each value that the agent gives for the new sheet, also one that the sheet before had", async () => {
            const held = { filters: [{ kind: "set", column: "arm", values: ["treated"], exclude: false }], table: { search: "ISG" } };
            const view = { kind: "table", sheet: "B", filters: [{ column: "arm", values: ["treated"] }], sort: { column: "padj" } };

            expect<object>(await changed(onA(held), view)).toEqual(complete({ sheet: "B", filters: held.filters, table: { sort: [{ column: "padj" }] } }));
        });

        it("colors no chart of the sheet before", async () => {
            const input = { files: [{ path: TABLE }], view: { kind: "table", sheet: "B", color: { column: "arm" } }, tab: "open" };

            const { result, emitted } = await show(input, message(onA({ chart: VOLCANO })));
            expect(emitted).toEqual([]);
            expect(result).toMatchObject({ reason: "invalid_view" });
            expect(result).toHaveProperty("detail", expect.stringContaining("has no chart"));
        });
    });

    const NOT_OPEN = { shown: false, reason: "not_in_the_open_tab" } as const;
    const change = { files: [{ path: TABLE }], view: { kind: "table", sort: { column: "padj" } }, tab: "open" };

    it.each([
        ["scenario: Another file is open", message({ kind: "table", source: { path: "/project/s1/other.csv" } })],
        ["the file is open as another kind", message({ kind: "cells", source: { path: TABLE } })],
        ["scenario: The newest message has no view", [...message(table({})), { role: "assistant" as const, content: "Done." }, ...message(undefined)]],
        ["no message", []],
    ])("shows no card when %s", async (_name, messages) => {
        expect(await show(change, messages)).toEqual({ result: NOT_OPEN, emitted: [], live: undefined });
    });

    it("scenario: The person cannot read one of the open files", async () => {
        const other = { kind: "table", source: { path: "/project/s2/other.csv" } };

        expect(await show(change, message(table({}), { compare: other }))).toEqual({ result: NOT_OPEN, emitted: [], live: undefined });
    });

    it("changes a tab with a filter on the rows with no value", async () => {
        const filters = [{ kind: "set", column: "gene", values: ["ISG15"], group: { column: "arm", value: null }, exclude: false }];

        expect(await changed(table({ filters }), { kind: "table", sort: { column: "padj" } })).toMatchObject({ filters });
    });

    it("finds the open file under another form of its path", async () => {
        const open = { kind: "table", source: { path: "/analysis-001/runs/r1/de.csv" } };

        expect(await changed(open, { kind: "table", sort: { column: "padj" } }, "./runs/r1/de.csv")).toMatchObject({
            source: { path: "/analysis-001/runs/r1/de.csv" },
        });
    });

    it.each([
        ["manhattan", { type: "manhattan", x: "pos", y: "p", group: "chromosome" }],
        ["upset", { type: "upset", x: "gene", group: "set" }],
        ["bar", { type: "bar", x: "arm", y: "value", group: "sex" }],
    ])("scenario: A chart whose group is no color (%s)", async (type, chart) => {
        const input = { files: [{ path: TABLE }], view: { kind: "table", color: { column: "process" } }, tab: "open" };
        const { result, emitted } = await show(input, message(table({ chart })));

        expect(result).toMatchObject({ reason: "invalid_view" });
        expect(result).toHaveProperty("detail", expect.stringContaining(`a ${type} chart`));
        expect(emitted).toEqual([]);
    });

    it("keeps the mean of the genes when the genes change", async () => {
        const open = { kind: "cells", source: { path: TABLE }, color: { by: "genes", genes: ["MX1", "IFI6"], average: true } };

        expect(await changed(open, { kind: "cells", color: { genes: ["ISG15", "OAS1"] } })).toMatchObject({
            color: { by: "genes", genes: ["ISG15", "OAS1"], average: true },
        });
    });

    it("reads the open view from the messages of the turn", async () => {
        const { provider } = scriptedModel([
            callTools(toolCall("c1", tool.id, { ...change, view: { kind: "table", color: { column: "process" } } })),
            reply([text("Done.")]),
        ]);
        const emitted: unknown[] = [];

        await runLoop(
            { id: "chat", systemPrompt: "You are a test agent.", model: "claude-test", tools: [tool], maxIterations: 3 },
            message(table({ chart: VOLCANO })),
            makeSession(),
            { provider, signal: new AbortController().signal, emit: (event) => void emitted.push(event) },
        );

        const card = emitted.map(parseUnknownRecord).find((event) => event?.type === "data-file-reference");
        expect(card?.data).toMatchObject({ liveView: { tab: "open", view: { chart: { type: "volcano", group: "process" } } } });
    });
});
