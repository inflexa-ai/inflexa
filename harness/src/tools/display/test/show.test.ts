import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { ModelMessage } from "ai";

import { ChatPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { runLoop } from "../../../loop/run-loop.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import type { PlanRowQuerier } from "../../../state/plans.js";
import { callTools, reply, scriptedModel, text, toolCall } from "../../../testing.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { readsOfCall } from "../../lib/call-reads.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../../loop/tool-output.js";
import { FROM_A_TERMINAL, messageWith, projectFiles, writeFiles } from "../__fixtures__/open-view.js";
import { APART, LINKED } from "../placement.js";
import { createShowTool, type ShowOutput } from "../show.js";

const OWN = "/analysis-001/de.csv";
const SCATTER = { type: "scatter", x: "x", y: "y" };
const SEEN = "they can see it";
const CHANGED = "it changed in the tab that they had open: say that it changed, not that it is open";
const READY = "it is ready in a tab beside the chat, and another tab can be in front of it: say that it is ready, not that it is open";
const CARD = "a card: nothing is open until they open it";
const PLAIN_CARD = "a card of the plain file: nothing is open until they open it, and it shows nothing of what you set, thus do not say that it does";

let root: string;

beforeAll(async () => {
    root = await realpath(await mkdtemp(join(tmpdir(), "show-")));
    await writeFiles(root, {
        "own/de.csv": "gene,x,y\nISG15,1,2\nMYC,2,3\n",
        "own/data_mutations.txt": await readFile(new URL("../../../report-render/__fixtures__/tcga-laml.maf", import.meta.url)),
        "own/doc.pdf": "%PDF",
        "own/book.xlsx": "PK",
        "own/runs/run-abc/qc/figures/qc.png": "png",
        "own/many.csv": ["gene,x,y", ...Array.from({ length: 15_000 }, (_, i) => `G${String(i)},${String(i)},${String((i * 7) % 11)}`)].join("\n"),
        "own/tests.csv": "a,b,p\nISG15,MYC,0.003\n",
        "s1/files/samples.csv": "sample,arm\n",
        "s1/files/de.csv": "gene,x,y\nISG15,1,2\nMYC,2,3\n",
        "B/reports/r1/report.html": "<p>",
    });
});

afterAll(() => rm(root, { recursive: true, force: true }));

const plansWith = (rows: readonly Record<string, unknown>[]): PlanRowQuerier => ({ query: () => Promise.resolve({ rows: [...rows], rowCount: rows.length }) });

const toolOver = (pool: PlanRowQuerier, workspaceFs = projectFiles(root)) =>
    createShowTool({ pool, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });

async function show(input: unknown, messages: readonly ModelMessage[] = messageWith(), pool = plansWith([]), workspaceFs = projectFiles(root)) {
    const tool = toolOver(pool, workspaceFs);
    const { ctx, emitted } = makeToolContext();
    const result = (await tool.execute(tool.inputSchema.parse(input), { ...ctx, messages }))._unsafeUnwrap();
    const parts = emitted.map((event) => {
        const { type, data } = parseUnknownRecord(event) ?? {};
        return ChatPartSchema.parse({ type, ...parseUnknownRecord(data) });
    });
    return { result, parts, pictures: readToolResultImages(result) };
}

function reasonOf(result: ShowOutput): string {
    if (result.shown) throw new Error("the call showed a card");
    return result.reason;
}

const views = (...each: object[]) => ({ views: each.map((view) => ({ view })) });

const gotOf = (result: ShowOutput) => (result.shown ? result.views?.map(({ personGot }) => personGot) : undefined);

describe("show a view", () => {
    it("scenario: A chart of a file", async () => {
        const { result, parts, pictures } = await show({ views: [{ view: { kind: "table", path: "de.csv", chart: SCATTER }, title: "Effect" }] });

        expect(result).toMatchObject({ shown: true, views: [{ path: "de.csv", personGot: READY, facts: { rows: { file: 2, shown: 2 } } }] });
        expect(pictures.map(({ mediaType, label }) => [mediaType, label])).toEqual([["image/png", "de.csv"]]);
        expect(parts).toMatchObject([
            {
                type: "data-presentation",
                title: "Effect",
                content: { kind: "svg", figure: { type: "scatter" } },
                liveView: { view: { source: { path: OWN, version: null }, chart: SCATTER }, update: { chart: SCATTER } },
            },
        ]);
    });

    it("scenario: A real MAF with more than one mutation of a gene in a sample", async () => {
        const chart = { type: "oncoprint", x: "Tumor_Sample_Barcode", y: "Hugo_Symbol", value: "Variant_Classification" };

        const { result, parts } = await show(views({ kind: "table", path: "data_mutations.txt", chart }));

        expect(result).toMatchObject({ shown: true, views: [{ path: "data_mutations.txt", facts: { rows: { file: 234, shown: 234 } } }] });
        expect(parts).toMatchObject([{ type: "data-presentation", content: { kind: "svg", figure: { type: "oncoprint" } } }]);
    });

    it("scenario: A file with no member set", async () => {
        const { result, parts, pictures } = await show(views({ kind: "file", path: "doc.pdf" }));

        expect(result).toEqual({ shown: true, views: [{ path: "doc.pdf", personGot: READY }] });
        expect(parts).toMatchObject([{ type: "data-file-reference", files: [{ path: "doc.pdf" }], liveView: { view: { kind: "file" }, update: {} } }]);
        expect(pictures).toEqual([]);
    });

    it("scenario: A client with no views gets a card", async () => {
        const { result, parts } = await show(views({ kind: "table", path: "de.csv", chart: SCATTER }), FROM_A_TERMINAL);

        expect(result).toMatchObject({ shown: true, views: [{ personGot: CARD }] });
        expect(parts).toMatchObject([{ content: { kind: "svg" }, liveView: { view: { chart: SCATTER } } }]);
    });

    it("scenario: The newest message comes from a client with no views", async () => {
        const messages = [...messageWith({ kind: "table", source: { path: OWN } }), ...FROM_A_TERMINAL];

        expect((await show(views({ kind: "file", path: "doc.pdf" }), messages)).result).toMatchObject({ views: [{ personGot: CARD }] });
    });

    it("a terminal opens the plain file, thus the result does not promise the members", async () => {
        const filtered = { kind: "table", path: "de.csv", form: "table", filters: [{ kind: "text", column: "gene", test: "contains", value: "ISG" }] };

        expect((await show(views(filtered), FROM_A_TERMINAL)).result).toMatchObject({ views: [{ personGot: PLAIN_CARD }] });
        expect((await show(views({ kind: "table", path: "de.csv", chart: SCATTER }), FROM_A_TERMINAL)).result).toMatchObject({ views: [{ personGot: CARD }] });
        expect((await show(views(filtered))).result).toMatchObject({ views: [{ personGot: READY }] });
    });

    it("scenario: A new view waits in its own tab, and a change of the open file shows", async () => {
        const open = messageWith({ kind: "table", source: { path: OWN }, chart: SCATTER });

        expect((await show(views({ kind: "table", path: "de.csv", look: { opacity: 0.4 } }), open)).result).toMatchObject({ views: [{ personGot: CHANGED }] });
        // The app brings the tab of an open file to the front only for a view that changes nothing.
        expect((await show(views({ kind: "table", path: "de.csv" }), open)).result).toMatchObject({ views: [{ personGot: SEEN }] });
        expect((await show(views({ kind: "file", path: "doc.pdf" }), open)).result).toEqual({ shown: true, views: [{ path: "doc.pdf", personGot: READY }] });
    });

    it("scenario: More views than one", async () => {
        const { result, parts } = await show(
            views({ kind: "file", path: "doc.pdf", place: { kind: "page", page: 4 } }, { kind: "table", path: "de.csv", form: "table" }),
        );

        expect(result).toMatchObject({ views: [{ personGot: READY }, { personGot: CARD }] });
        expect(parts.map((part) => "liveView" in part && part.liveView !== undefined && "update" in part.liveView)).toEqual([true, false]);
    });

    const besides = (kind: string, ...each: object[]): object => ({ ...views(...each), beside: kind });
    const TWO = [
        { kind: "table", path: "de.csv", chart: SCATTER },
        { kind: "table", path: "/project/s1/de.csv", chart: SCATTER, look: { opacity: 0.4 } },
    ] as const;

    it("says the file of each chart as a read", async () => {
        const { result } = await show(views(...TWO));

        expect(readsOfCall(result).map(({ path }) => path)).toEqual(TWO.map(({ path }) => path));
    });

    const IN_AN_APP = messageWith(undefined, { showsBeside: true });

    it("scenario: An app that shows no two views beside each other", async () => {
        const { result, parts } = await show(besides("linked", ...TWO));

        expect(result).toMatchObject({ shown: true, views: [{ personGot: READY }, { personGot: CARD }] });
        expect(parts[0]).toMatchObject({ liveView: { beside: { linked: true } } });
    });

    it("scenario: Two files beside each other, with no link", async () => {
        const { result, parts, pictures } = await show(besides("apart", ...TWO), IN_AN_APP);

        expect(result).toMatchObject({ shown: true, views: [{ personGot: APART }, { personGot: APART }] });
        expect(pictures.map(({ label }) => label)).toEqual(["de.csv", "/project/s1/de.csv"]);
        expect(parts).toMatchObject([
            {
                liveView: {
                    view: { source: { path: OWN } },
                    update: { chart: SCATTER },
                    beside: { view: { source: { path: "/project/s1/de.csv" } }, update: { look: { opacity: 0.4 } } },
                },
            },
            { liveView: { view: { source: { path: "/project/s1/de.csv" } } } },
        ]);
        expect(JSON.stringify(parts)).not.toContain("linked");
    });

    it("scenario: The person asked for the link", async () => {
        const { result, parts } = await show(besides("linked", ...TWO), IN_AN_APP);

        expect(result).toMatchObject({ views: [{ personGot: LINKED }, { personGot: LINKED }] });
        expect(parts[0]).toMatchObject({ liveView: { beside: { linked: true } } });
    });

    it("scenario: Two charts of one file", async () => {
        const sideOf = (value: string): object => ({ kind: "table", source: { path: OWN }, filters: [{ kind: "set", column: "gene", values: [value] }] });
        const open = messageWith(sideOf("ISG15"), { compare: sideOf("MYC") });

        const { parts } = await show(
            besides("apart", { kind: "table", path: "de.csv", chart: SCATTER }, { kind: "table", path: "de.csv", form: "table" }),
            open,
        );

        expect(parts[0]).toMatchObject({
            liveView: {
                view: { filters: [{ values: ["ISG15"] }] },
                beside: { view: { form: "table", filters: [{ values: ["MYC"] }] }, update: { form: "table" } },
            },
        });
    });

    it("two files with no member set open beside each other, and make no gallery", async () => {
        const { result, parts } = await show(besides("apart", { kind: "file", path: "doc.pdf" }, { kind: "table", path: "de.csv" }), IN_AN_APP);

        expect(result).toMatchObject({ views: [{ personGot: APART }, { personGot: APART }] });
        expect(parts).toMatchObject([{ liveView: { beside: { view: { kind: "table" } } } }, { files: [{ path: "de.csv" }] }]);
    });

    it("scenario: Three views, one view, and a plan with `beside`", async () => {
        const plan = { plan: "pln-0a1b2c3d", beside: "apart" };
        for (const input of [besides("apart", ...TWO, TWO[0]), besides("linked", TWO[0]), plan]) {
            const { result, parts } = await show(input);
            expect([reasonOf(result), parts]).toEqual([
                "`beside` takes exactly two views of files, and no plan and no structure of AlphaFold DB; nothing was shown",
                [],
            ]);
        }
    });

    it("scenario: A terminal gets two cards", async () => {
        expect((await show(besides("apart", ...TWO), FROM_A_TERMINAL)).result).toMatchObject({ views: [{ personGot: CARD }, { personGot: CARD }] });
    });

    it("scenario: Files with no member set make one gallery", async () => {
        const { result, parts } = await show({
            views: [
                { view: { kind: "table", path: "/project/s1/samples.csv" }, title: "The sample sheet" },
                { view: { kind: "file", path: "runs/run-abc/qc/figures/qc.png" } },
                { view: { kind: "file", path: "/B/reports/r1/report.html" } },
            ],
        });

        expect(result).toMatchObject({ views: [{ personGot: CARD }, { personGot: CARD }, { personGot: CARD }] });
        expect(parts).toMatchObject([
            {
                files: [
                    { path: "/project/s1/samples.csv", caption: "The sample sheet" },
                    { path: "runs/run-abc/qc/figures/qc.png", runId: "run-abc" },
                    { path: "reports/r1/report.html", fromAnalysis: { analysisId: "B", name: "Cohort B" } },
                ],
            },
        ]);
        expect(parts).toMatchObject([{ liveView: undefined }]);
    });

    it("scenario: One wrong view shows none", async () => {
        const { result, parts } = await show(views({ kind: "file", path: "doc.pdf" }, { kind: "file", path: "gone.pdf" }));

        expect(reasonOf(result)).toStartWith("gone.pdf: no file is there");
        expect(reasonOf(result)).toEndWith("nothing was shown");
        expect(parts).toEqual([]);
    });

    it.each([
        ["a member of another kind", { kind: "table", path: "de.csv", locus: "chr1:1-2" }, 'Unrecognized key: "locus"'],
        ["the selection of the person", { kind: "table", path: "de.csv", selection: null }, 'Unrecognized key: "selection"'],
        ["a wrong column", { kind: "table", path: "de.csv", chart: { ...SCATTER, x: "lfc" } }, "has no column lfc; its columns are gene, x, y"],
        ["a chart of a format that has no picture", { kind: "table", path: "book.xlsx", chart: SCATTER }, "has no table format"],
        [
            "a table of tests that the agent wrote, in a card of the rows",
            {
                kind: "table",
                path: "de.csv",
                form: "table",
                chart: { type: "bar", x: "gene", y: "y", tests: { dataPath: "tests.csv", first: "a", second: "b", p: "p" } },
            },
            "a file of a step of a run",
        ],
        [
            "a wrong member of a structure of AlphaFold DB",
            { kind: "structure", path: "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v6.pdb", locus: "chr1:1-2" },
            'Unrecognized key: "locus"',
        ],
        ["another host of a structure", { kind: "structure", path: "https://files.rcsb.org/download/1YCR.cif" }, "only a model file of AlphaFold DB"],
    ])("scenario: %s shows no card", async (_name, view, reason) => {
        const { result, parts } = await show(views(view));

        expect(reasonOf(result)).toContain(reason);
        expect(parts).toEqual([]);
    });

    it.each([
        ["of a drive", { path: "/project/s1/de.csv", chart: SCATTER }],
        ["of the analysis", { path: "de.csv", chart: SCATTER }],
        ["with a wrong column", { path: "/project/s1/de.csv", chart: { ...SCATTER, x: "lfc" } }],
    ])("scenario: The person loses the right to a file %s while its chart draws", async (_name, view) => {
        const asked = views({ kind: "table", ...view });
        const { result, parts, pictures } = await show(asked, messageWith(), plansWith([]), projectFiles(root, { leavesAfterRead: true }));

        expect(reasonOf(result)).toBe("you cannot read each file of the call any more; nothing was shown");
        expect([parts, pictures]).toEqual([[], []]);
    });

    it("scenario: A chart of a table that the person reads as rows", async () => {
        const open = messageWith({ kind: "table", source: { path: OWN }, form: "table" });

        const { result, parts } = await show(views({ kind: "table", path: "de.csv", chart: SCATTER }), open);

        expect(result).toMatchObject({ views: [{ facts: { rows: { shown: 2 } } }] });
        expect(parts).toMatchObject([{ type: "data-presentation", liveView: { view: { form: "chart" }, update: { form: "chart", chart: SCATTER } } }]);
        const rows = await show(views({ kind: "table", path: "de.csv", chart: SCATTER, form: "table" }), open);
        expect(rows.parts).toMatchObject([{ type: "data-file-reference" }]);
    });

    it("the stored card stays in its limit with its live view", async () => {
        const columnNames = Array.from({ length: 400 }, (_, i) => ({ column: `c${String(i)}`, name: "n".repeat(1_000) }));

        const { parts } = await show(views({ kind: "table", path: "many.csv", chart: SCATTER, columnNames }));

        expect(parts).toMatchObject([{ type: "data-presentation", liveView: { update: { columnNames } } }]);
        expect(JSON.stringify(parts[0]).length).toBeLessThanOrEqual(TOOL_OUTPUT_KEEP_MAX);
    });

    it("scenario: A view that is too large for a card", async () => {
        const values = Array.from({ length: 100 }, (_, at) => `${String(at)}-${"x".repeat(6_000)}`);
        const table = { kind: "table", path: "de.csv", filters: [{ kind: "set", column: "gene", values }] };
        const open = messageWith({ kind: "table", source: { path: OWN } });

        for (const view of [
            { ...table, form: "table" },
            { ...table, chart: SCATTER },
        ]) {
            const { result, parts } = await show(views(view), open);

            expect(reasonOf(result)).toContain("too large for a card");
            expect(parts).toEqual([]);
        }
    });

    it("scenario: The app draws an open file that has no picture here", async () => {
        const open = { kind: "table", source: { path: "/analysis-001/book.xlsx" }, sheet: "A", chart: SCATTER };
        const { result, parts } = await show(views({ kind: "table", path: "book.xlsx", look: { opacity: 0.4 } }), messageWith(open));

        expect(result).toMatchObject({ shown: true, views: [{ personGot: CHANGED }] });
        expect(result.shown && result.views?.[0]?.noPicture).toContain("has no table format");
        expect(parts).toMatchObject([
            { type: "data-file-reference", liveView: { view: { sheet: "A", chart: SCATTER, look: { opacity: 0.4 } }, update: { look: { opacity: 0.4 } } } },
        ]);
    });

    it("a card holds no selection of the person, and its id says nothing about its view", async () => {
        const selection = { rule: { kind: "row", row: 0, name: "ISG15" } };
        const open = { kind: "table", source: { path: OWN }, chart: SCATTER, selection };
        const shown = async (value: string) => {
            const filters = [{ kind: "text", column: "gene", test: "notContains", value }];
            const [part] = (await show(views({ kind: "table", path: "de.csv", filters }), messageWith(open))).parts;
            if (part?.type !== "data-presentation") throw new Error("no chart");
            return part;
        };
        const [one, other] = [await shown("Patient 17"), await shown("Patient 18")];

        expect(one.liveView?.view).toMatchObject({ selection: null, chart: SCATTER });
        expect(one.id).toBe(other.id);
    });

    it("scenario: The agent reads the open view of its turn", async () => {
        const tool = toolOver(plansWith([]));
        const view = { kind: "table", path: "de.csv", look: { opacity: 0.4 } };
        const { provider } = scriptedModel([callTools(toolCall("c1", tool.id, views(view))), reply([text("Done.")])]);
        const emitted: unknown[] = [];

        await runLoop(
            { id: "chat", systemPrompt: "You are a test agent.", model: "claude-test", tools: [tool], maxIterations: 3 },
            messageWith({ kind: "table", source: { path: OWN }, chart: SCATTER }),
            makeSession(),
            { provider, signal: new AbortController().signal, emit: (event) => void emitted.push(event) },
        );

        const card = emitted.map(parseUnknownRecord).find((event) => event?.type === "data-presentation");
        expect(card?.data).toMatchObject({ liveView: { view: { chart: SCATTER }, update: { look: { opacity: 0.4 } } } });
    });
});

describe("show views in an app that opens each one in a tab", () => {
    const PDF = { kind: "file", path: "doc.pdf", place: { kind: "page", page: 4 } };
    const ROWS = { kind: "table", path: "de.csv", form: "table" };
    const SHEET = { kind: "table", path: "book.xlsx", form: "table" };
    /** For each card, whether the app opens it, and whether it does so in a tab of its own. */
    const opensOf = (parts: Awaited<ReturnType<typeof show>>["parts"]) =>
        parts.map((part) => {
            const live = "liveView" in part ? part.liveView : undefined;
            return live?.update === undefined ? "card" : live.ownTab === true ? "own tab" : "tab";
        });

    it("scenario: Each new view opens in a tab", async () => {
        const { result, parts } = await show(views(PDF, ROWS), messageWith(undefined, { newTabs: 6 }));

        expect([gotOf(result), opensOf(parts)]).toEqual([
            [READY, READY],
            ["tab", "tab"],
        ]);
    });

    it("scenario: A file that is open changes in its tab and takes no new one", async () => {
        const open = messageWith({ kind: "table", source: { path: OWN }, chart: SCATTER }, { newTabs: 1 });

        const { result, parts } = await show(views(PDF, ROWS, SHEET), open);

        expect([gotOf(result), opensOf(parts)]).toEqual([
            [READY, CHANGED, CARD],
            ["tab", "tab", "card"],
        ]);
    });

    it("scenario: Two charts of one file in one call", async () => {
        const [scatter, line] = [SCATTER, { type: "line", x: "x", y: "y" }].map((chart) => ({ kind: "table", path: "de.csv", chart }));

        const fresh = await show(views(scatter ?? {}, line ?? {}), messageWith(undefined, { newTabs: 6 }));
        const open = await show(views(scatter ?? {}, line ?? {}), messageWith({ kind: "table", source: { path: OWN } }, { newTabs: 6 }));

        expect([gotOf(fresh.result), opensOf(fresh.parts)]).toEqual([
            [READY, READY],
            ["tab", "own tab"],
        ]);
        expect([gotOf(open.result), opensOf(open.parts)]).toEqual([
            [CHANGED, READY],
            ["tab", "own tab"],
        ]);
    });

    /** How many views of each call of one reply are ready in a tab, are ready beside each other, and are a card. */
    async function countsOf(calls: readonly object[], open: readonly ModelMessage[]) {
        const tool = toolOver(plansWith([]));
        const { provider } = scriptedModel([...calls.map((input, index) => callTools(toolCall(`c${String(index)}`, tool.id, input))), reply([text("Done.")])]);
        const { messages } = await runLoop(
            { id: "chat", systemPrompt: "You are a test agent.", model: "claude-test", tools: [tool], maxIterations: 5 },
            open,
            makeSession(),
            { provider, signal: new AbortController().signal, emit: () => undefined },
        );
        const results = messages.flatMap((message) => (message.role === "tool" ? [JSON.stringify(message.content)] : []));
        return results.map((result) => [READY, APART, CARD].map((got) => result.split(got).length - 1));
    }

    it("scenario: The limit counts each call of one reply, and a corrected view takes no second tab", async () => {
        const calls = [views(PDF, ROWS), views({ ...ROWS, look: { opacity: 0.4 } }, SHEET), views({ kind: "file", path: "runs/run-abc/qc/figures/qc.png" })];

        expect(await countsOf(calls, messageWith(undefined, { newTabs: 3 }))).toEqual([
            [2, 0, 0],
            [2, 0, 0],
            [0, 0, 1],
        ]);
    });

    it("scenario: A file with another form of its path is the same file", async () => {
        const corrected = { ...ROWS, look: { opacity: 0.4 } };
        const calls = [views(ROWS), views({ ...corrected, path: OWN }), views({ ...corrected, path: "./de.csv" }), views(SHEET)];

        expect(await countsOf(calls, messageWith(undefined, { newTabs: 1 }))).toEqual([
            [1, 0, 0],
            [1, 0, 0],
            [1, 0, 0],
            [0, 0, 1],
        ]);
    });

    it("scenario: A pair with an open file takes no new tab", async () => {
        const open = messageWith({ kind: "table", source: { path: OWN } }, { showsBeside: true, newTabs: 1 });

        expect(await countsOf([{ ...views(PDF, ROWS), beside: "apart" }, views(SHEET)], open)).toEqual([
            [0, 2, 0],
            [1, 0, 0],
        ]);
    });

    it("scenario: A linked pair takes a new tab, also when one of its files is open", async () => {
        const open = messageWith({ kind: "table", source: { path: OWN } }, { showsBeside: true, newTabs: 1 });
        const linked = { ...views(SHEET, ROWS), beside: "linked" };

        const { result } = await show(linked, messageWith({ kind: "table", source: { path: OWN } }, { showsBeside: true, newTabs: 0 }));

        expect(gotOf(result)).toEqual([CARD, CARD]);
        expect((await countsOf([linked, views(PDF)], open)).at(-1)).toEqual([0, 0, 1]);
    });

    it("scenario: Two views beside each other take one tab, and above the limit they are two cards", async () => {
        const two = { ...views(PDF, ROWS), beside: "apart" };

        const inTab = await show(two, messageWith(undefined, { showsBeside: true, newTabs: 1 }));
        const above = await show(two, messageWith(undefined, { showsBeside: true, newTabs: 0 }));

        expect([gotOf(inTab.result), opensOf(inTab.parts)]).toEqual([
            [APART, APART],
            ["tab", "card"],
        ]);
        expect([gotOf(above.result), opensOf(above.parts)]).toEqual([
            [CARD, CARD],
            ["card", "card"],
        ]);
    });

    it("scenario: An app with no room for two views beside each other opens each one in its own tab", async () => {
        const { result, parts } = await show({ ...views(PDF, ROWS), beside: "apart" }, messageWith(undefined, { showsBeside: false, newTabs: 6 }));

        expect([gotOf(result), opensOf(parts)]).toEqual([
            [READY, READY],
            ["tab", "tab"],
        ]);
        expect(JSON.stringify(parts)).not.toContain('"beside"');
    });

    it("scenario: Files with no member set stay one gallery", async () => {
        const { result, parts } = await show(
            views({ kind: "file", path: "doc.pdf" }, { kind: "table", path: "de.csv" }),
            messageWith(undefined, { newTabs: 6 }),
        );

        expect(gotOf(result)).toEqual([CARD, CARD]);
        expect(parts).toMatchObject([{ files: [{ path: "doc.pdf" }, { path: "de.csv" }], liveView: undefined }]);
    });
});

describe("show a structure of AlphaFold DB", () => {
    it("scenario: A predicted structure", async () => {
        const url = "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v6.pdb";
        const { result, parts } = await show({ views: [{ view: { kind: "structure", path: url }, title: "Hemoglobin α" }] });

        expect(result).toEqual({ shown: true, views: [{ path: url, personGot: CARD }] });
        expect(parts).toMatchObject([
            { title: "Hemoglobin α", content: { kind: "structure", format: "pdb", url, provider: "alphafold", accession: "P69905", version: 6 } },
        ]);
    });
});

describe("show a plan", () => {
    const plan = { title: "Revision", analytical_narrative: "why", created_at: "2026-10-01T00:00:00.000Z", steps: [] };
    const row = (parent: string | null) => ({ plan, parent_plan_id: parent, created_at: "2026-10-02T00:00:00.000Z", superseded_by: null });

    it("scenario: A stored plan, with the plan that it revises", async () => {
        const { result, parts } = await show({ plan: "pln-0000000b" }, FROM_A_TERMINAL, plansWith([row("pln-0000000a")]));

        expect(result).toEqual({ shown: true });
        expect(parts).toMatchObject([{ type: "data-plan", planId: "pln-0000000b", parentPlanId: "pln-0000000a", title: "Revision" }]);
        expect((await show({ plan: "pln-0000000a" }, [], plansWith([row(null)]))).parts[0]).not.toHaveProperty("parentPlanId");
    });

    it("scenario: A plan that is not there", async () => {
        const { result, parts } = await show({ plan: "pln-0a1b2c3d" });

        expect(reasonOf(result)).toStartWith("no plan has this id");
        expect(parts).toEqual([]);
    });

    it("scenario: Views and a plan in one call, or none", () => {
        const { inputSchema } = toolOver(plansWith([]));

        for (const input of [{}, { plan: "pln-0a1b2c3d", ...views({ kind: "file", path: "doc.pdf" }) }]) {
            expect(inputSchema.safeParse(input).error?.issues.map(({ message }) => message)).toEqual(["Give `views` or `plan`."]);
        }
    });
});
