import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelMessage } from "ai";

import { readOpenViews } from "../../../app/open-view.js";
import { UNSAFE_NOTE } from "../../../contracts/turn-references.js";
import { FileViewSchema, LiveViewSchema, VIEW_MEMBERS, type FileView } from "../../../contracts/view.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { WorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { messageWith, projectFiles, writeFiles } from "../__fixtures__/open-view.js";
import { CalledViewSchema, calledView, type CalledView } from "../called-view.js";

const TABLE = "/project/s1/de.csv";
const VOLCANO = { type: "volcano", x: "lfc", y: "padj", thresholds: { significance: 0.01, effect: 2 } };

let root: string;
let files: WorkspaceFilesystem;

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "called-view-")));
    files = projectFiles(root);
    await writeFiles(root, {
        "s1/files/de.csv": "gene,lfc,padj\n",
        "own/runs/r1/de.csv": "gene\n",
        "own/tree.csv": "parent,child,height\n",
        "own/domains.csv": "from,to,name\n",
        "B/out/de.csv": "gene\n",
    });
});

afterAll(() => rm(root, { recursive: true, force: true }));

async function call(view: object, messages: readonly ModelMessage[] = messageWith()) {
    const session = makeSession();
    const open = await readOpenViews(files.readAccess, { session, messages });
    return calledView(CalledViewSchema.parse(view), { readAccess: files.readAccess, session, open });
}

/** What the agent changes in the view that the person has open. */
async function changed(open: { readonly kind: string }, members: object): Promise<CalledView> {
    return (await call({ kind: open.kind, path: TABLE, ...members }, messageWith({ source: { path: TABLE }, ...open })))._unsafeUnwrap();
}

const table = (members: object) => ({ kind: "table", ...members });
const complete = (view: object): FileView => FileViewSchema.parse({ source: { path: TABLE }, ...view });

describe("a file that is not open", () => {
    it("has the default of each member that the agent does not name", async () => {
        const { view, update, isOpen, isPlain } = (await call({ kind: "cells", path: TABLE, color: { by: "genes", genes: ["ISG15"] } }))._unsafeUnwrap();

        expect(view).toEqual(complete({ kind: "cells", color: { by: "genes", genes: ["ISG15"] } }));
        expect(update).toEqual({ color: { by: "genes", genes: ["ISG15"], average: false } });
        expect([isOpen, isPlain]).toEqual([false, false]);
    });

    it.each([
        ["another file", messageWith({ kind: "table", source: { path: "/project/s1/other.csv" }, form: "table" })],
        ["another kind of view of the file", messageWith({ kind: "cells", source: { path: TABLE }, form: "table" })],
        ["the file in an older message", [...messageWith({ kind: "table", source: { path: TABLE }, form: "table" }), ...messageWith()]],
    ])("takes nothing from %s", async (_name, messages) => {
        expect((await call({ kind: "table", path: TABLE }, messages))._unsafeUnwrap()).toMatchObject({ view: complete({ kind: "table" }), isOpen: false });
    });

    it("scenario: The person cannot read one of the open files", async () => {
        const messages = messageWith(
            { kind: "table", source: { path: TABLE }, form: "table" },
            { compare: { kind: "table", source: { path: "/project/s2/b.csv" } } },
        );

        expect((await call({ kind: "table", path: TABLE }, messages))._unsafeUnwrap()).toMatchObject({ view: complete({ kind: "table" }), isOpen: false });
    });
});

describe("the paths of a view", () => {
    it("scenario: Two forms of one path name one open file", async () => {
        const open = { kind: "table", source: { path: "/analysis-001/runs/r1/de.csv" }, form: "both" };

        const { view, isOpen } = (await call({ kind: "table", path: "./runs/r1/de.csv" }, messageWith(open)))._unsafeUnwrap();

        expect([view, isOpen]).toEqual([FileViewSchema.parse(open), true]);
    });

    it("names each file of a chart by its canonical path, in the view and in the update", async () => {
        const tree = { dataPath: "tree.csv", parent: "parent", child: "child", height: "height" };
        const chart = { type: "heatmap", x: "s", y: "g", value: "z", trees: { x: tree } };

        const { view, update } = (await call({ kind: "table", path: TABLE, chart }))._unsafeUnwrap();

        const placed = { chart: { ...chart, trees: { x: { ...tree, dataPath: "/analysis-001/tree.csv" } } } };
        expect([view, update]).toMatchObject([placed, placed]);
    });

    it("scenario: The track of a lollipop is a file of the view", async () => {
        const track = { dataPath: "domains.csv", start: "from", end: "to", label: "name" };
        const chart = { type: "lollipop", x: "position", y: "n", track };

        const { view, update } = (await call({ kind: "table", path: TABLE, chart }))._unsafeUnwrap();

        const placed = { chart: { ...chart, track: { ...track, dataPath: "/analysis-001/domains.csv" } } };
        expect([view, update]).toMatchObject([placed, placed]);
        const gone = { ...chart, track: { ...track, dataPath: "gone.csv" } };
        expect((await call({ kind: "table", path: TABLE, chart: gone }))._unsafeUnwrapErr()).toStartWith("gone.csv: no file");
    });

    it("a card names a file of another analysis by its path there, and a file of a drive by its canonical path", async () => {
        const entryOf = async (path: string) => (await call({ kind: "file", path }))._unsafeUnwrap().entry;

        expect(await entryOf("/B/out/de.csv")).toEqual({ path: "out/de.csv", fromAnalysis: { analysisId: "B", name: "Cohort B" } });
        expect(await entryOf("/project/s1/x/../de.csv")).toEqual({ path: TABLE, fromAnalysis: undefined });
        expect(await entryOf("runs/r1/de.csv")).toEqual({ path: "runs/r1/de.csv", fromAnalysis: undefined });
    });

    it.each([
        "../../etc/passwd",
        "/project/s9/x.csv",
        "/project",
        "/project/s1",
        "/project/s1/",
        "/B",
        "/analysis-001",
        "/D/x.csv",
        "/project/s1/../../etc/passwd",
    ])("refuses %s", async (path) => {
        expect((await call({ kind: "file", path }))._unsafeUnwrapErr()).toContain("names a place that you cannot read");
    });

    it("scenario: A path with no file", async () => {
        expect((await call({ kind: "file", path: "runs/r1/gone.png" }))._unsafeUnwrapErr()).toStartWith("runs/r1/gone.png: no file is there");
        const tests = { dataPath: "gone.csv", first: "a", second: "b", p: "p" };
        expect((await call({ kind: "table", path: TABLE, chart: { type: "box", x: "a", y: "b", tests } }))._unsafeUnwrapErr()).toStartWith("gone.csv: no file");
    });
});

describe("a change of the open view", () => {
    it("scenario: Color the open volcano by a column", async () => {
        const held = { filters: [{ kind: "number", column: "mean", test: "greaterThan", value: 10 }], look: { opacity: 0.4 }, sheet: "Treated" };
        const chart = { ...VOLCANO, group: "process" };

        const { view, update, isOpen } = await changed(table({ chart: VOLCANO, ...held }), { chart });

        expect(view).toEqual(complete(table({ ...held, chart })));
        expect(update).toEqual({ chart, look: { hiddenGroups: [] } });
        expect(isOpen).toBe(true);
    });

    it("scenario: The second side of a comparison", async () => {
        const beside = { kind: "table", source: { path: TABLE }, look: { opacity: 0.4 } };
        const messages = messageWith({ kind: "table", source: { path: "/analysis-001/runs/r1/de.csv" } }, { compare: beside });

        expect((await call({ kind: "table", path: TABLE, form: "table" }, messages))._unsafeUnwrap()).toMatchObject({
            view: complete({ ...beside, form: "table" }),
            isOpen: true,
        });
    });

    it("scenario: A list of filters takes the place of the open one", async () => {
        const filters = [{ kind: "number", column: "padj", test: "lessThan", value: 0.01 }];

        expect((await changed(table({ filters: [{ kind: "blank", column: "arm" }] }), { filters })).view).toEqual(complete(table({ filters })));
    });

    it("scenario: A part of the open view is left out", async () => {
        const messages = messageWith({ kind: "table", source: { path: TABLE } }, { cut: [UNSAFE_NOTE] });
        const named = async (members: object) => call({ kind: "table", path: TABLE, ...members }, messages);

        expect((await named({ filters: [] }))._unsafeUnwrapErr()).toContain("it can be a filter of the person");
        expect((await named({ form: "table" })).isOk()).toBe(true);
    });

    it("scenario: Limits that do not go together with the ones of the person", async () => {
        const messages = messageWith({ kind: "table", source: { path: TABLE }, axes: { x: { max: 4 } } });

        expect((await call({ kind: "table", path: TABLE, axes: { x: { min: 8 } } }, messages))._unsafeUnwrapErr()).toBe(
            "axes.x.min: `min` is less than `max`.",
        );
    });

    it("another column of an axis ends its limits and the zoom, and the other axis stays", async () => {
        const open = table({ chart: VOLCANO, axes: { x: { min: -5 }, y: { max: 9, log: true } }, camera: { x: [0, 1], y: [2, 3] } });
        const chart = { ...VOLCANO, x: "stat" };

        const { view, update } = await changed(open, { chart, axes: { x: { max: 3 } } });

        expect(view).toMatchObject({ axes: { x: { min: null, max: 3 }, y: { max: 9, log: true } }, camera: null });
        expect(update).toEqual({ chart, axes: { x: { min: null, max: 3, log: false } }, camera: null });
    });

    it.each([
        ["table", "sheet", { sheet: "a", form: "both", chart: VOLCANO, filters: [{ kind: "blank", column: "arm" }], hideRegions: true }, { hideRegions: true }],
        ["image", "image", { image: "a", plane: 2, channels: [0], hideRegions: true }, { hideRegions: true }],
    ])("scenario: Another part of a %s starts fresh", async (kind, member, held, stays) => {
        const { view, update } = await changed({ kind, ...held }, { [member]: "b" });

        expect(view).toEqual(complete({ kind, ...stays, [member]: "b" }));
        expect(update).toEqual({ [member]: "b" });
        expect((await changed({ kind, ...held }, { [member]: "a" })).view).toEqual(complete({ kind, ...held }));
        // The app sends no name for the first part, thus each name is another part there.
        const { [member]: _name, ...unnamed }: Record<string, unknown> = held;
        expect((await changed({ kind, ...unnamed }, { [member]: "a" })).view).toEqual(complete({ kind, ...stays, [member]: "a" }));
    });

    it("another sheet has the hidden regions only when the open one hides them, and the agent can show them", async () => {
        const sheetOf = async (held: object, asked: object) => (await changed(table({ sheet: "a", ...held }), { sheet: "b", ...asked })).view;

        expect(JSON.stringify(await sheetOf({}, {}))).not.toContain("hideRegions");
        expect(await sheetOf({ hideRegions: true }, { hideRegions: false })).toMatchObject({ sheet: "b", hideRegions: false });
    });

    const pixels = { center: [1, 2], zoom: 3 };
    const plot = { x: [0, 1], y: [2, 3] };
    const range = [{ channel: "DAPI", range: [0, 9] }];
    /** The open view, a new value of each member that the agent can set, and what each of them ends. */
    const OPEN: Record<FileView["kind"], { open: object; next: Record<string, unknown>; ends?: Record<string, object> }> = {
        table: {
            open: { sheet: "A", form: "both", chart: VOLCANO, axes: { x: { min: -5 } }, camera: plot, look: { hiddenGroups: ["Up"] } },
            next: {
                form: "table",
                chart: { ...VOLCANO, group: "arm" },
                axes: { x: { min: 1 } },
                hideRegions: true,
                camera: { x: [4, 5], y: [2, 3] },
                filters: [{ kind: "blank", column: "p" }],
                table: { search: "ISG" },
                labels: { top: 3 },
                look: { opacity: 0.3 },
                columnNames: [{ column: "lfc", name: "Fold change" }],
                sheet: "A",
            },
            ends: { chart: { look: { hiddenGroups: [] } }, axes: { camera: null } },
        },
        file: { open: { place: { kind: "line", line: 3 } }, next: { place: { kind: "page", page: 2 }, hideCode: true } },
        cells: {
            open: { map: "PCA", color: { by: "column", column: "sex" }, range: [0, 4], hiddenGroups: ["F"], camera: plot },
            next: {
                form: "table",
                map: "UMAP",
                color: { by: "genes", genes: ["MX1"] },
                range: [0, 2],
                layer: "layers/counts",
                scaleTransform: "log1p",
                clipOutliers: true,
                split: "arm",
                opacity: 0.5,
                pointSize: 2,
                hiddenGroups: ["M"],
                hideNames: true,
                hideRegions: true,
                camera: { x: [4, 5], y: [2, 3] },
                labels: { points: [{ row: 1, name: "c1" }] },
                filters: [{ kind: "blank", column: "p" }],
                table: { search: "T" },
                genes: ["OAS1"],
            },
            ends: { map: { camera: null }, color: { range: null, hiddenGroups: [] } },
        },
        image: {
            open: { image: "a", plane: 2 },
            next: {
                image: "a",
                plane: 1,
                time: 1,
                channels: [1],
                ranges: range,
                colors: [{ channel: "DAPI", color: "#0000ff" }],
                camera: pixels,
                coordinateSystem: "global",
                overlay: { shown: true, style: "outline", opacity: 0.8 },
                hideRegions: true,
            },
        },
        volume: {
            open: { plane: "axial", place: [1, 2, 3], slice: 12, camera: pixels },
            next: { plane: "coronal", place: [4, 5, 6], slice: 3, camera: { ...pixels, zoom: 9 }, window: [0, 80], hideRegions: true },
            ends: { plane: { slice: null, camera: null }, slice: { place: null } },
        },
        genome: { open: { locus: "chr2:1-2" }, next: { locus: "chr1:1-2", hiddenTracks: ["reads"] } },
        structure: { open: { coloring: "secondary" }, next: { coloring: "chain", residues: { chain: "A", start: 1, end: 2 } } },
    };
    const each = Object.entries(OPEN).flatMap(([kind, { open, next, ends }]) =>
        Object.entries(next).map(([member, value]) => ({ kind, member, open, value, ended: ends?.[member] ?? {} })),
    );

    it.each(each)("scenario: $member of $kind keeps the others, and ends only what is not true any more", async ({ kind, member, open, value, ended }) => {
        const { view, update } = await changed({ kind, ...open }, { [member]: value });

        expect(update).toMatchObject({ [member]: value, ...ended });
        expect(view).toMatchObject({ [member]: value, ...ended });
        expect(Object.keys(update).sort()).toEqual([member, ...Object.keys(ended)].sort());
        const live = LiveViewSchema.parse({ version: 1, view: { source: { path: TABLE }, kind, ...open }, update });
        expect(live.update).toEqual(update);
        const kept = Object.entries(complete({ kind, ...open })).filter(([name]) => name !== member && !(name in ended));
        expect(view).toMatchObject(Object.fromEntries(kept));
    });

    it("has a case for each member that the agent can set", () => {
        const ofAgent = Object.entries(VIEW_MEMBERS).flatMap(([kind, members]) =>
            Object.entries<{ readonly set: string }>(members).flatMap(([member, { set }]) => (set === "agent" ? [`${kind}.${member}`] : [])),
        );

        expect(each.map(({ kind, member }) => `${kind}.${member}`).sort()).toEqual(ofAgent.sort());
    });
});
