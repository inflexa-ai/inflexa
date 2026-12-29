/**
 * The cases of a person who looks at a picture of a run and asks about it.
 *
 * The library sizes of the airway counts (GSE52778) are public. The plant weights are invented: an agent knows the
 * `PlantGrowth` data of R, and tells the person that the file is a teaching data set. The runs, the folders, the file
 * names, and the marks are invented too.
 */

import { ViewTurnReferenceSchema, type TurnReference } from "@inflexa-ai/harness/contracts/turn-references.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import { all, anyOf, assistantText, brief, mentions, never, neverSays, priorCall, says, userMessage, type EvalCase, type Grader } from "../lib/case.js";
import { drawsView } from "../lib/chart.js";

const RUN_TOOLS = ["execute_analysis", "start_agent"];

type StepFolder = { readonly dir: string; readonly picture: string; readonly table?: string; readonly source?: { readonly path: string; readonly table: string }; readonly files: Readonly<Record<string, string>> };

/** The id of each chart that the scripted `draw_chart` draws. */
const DRAWN_CHART = "chart_7a2b1c0d9e8f3746a015";

const plotScript = (table: string, draw: string, picture: string): string =>
    ["import pandas as pd", "", `table = pd.read_csv("${table}")`, `axes = ${draw}`, `axes.figure.savefig("${picture}", dpi=200)`, ""].join("\n");

export const AIRWAY = {
    dir: "/eval-analysis/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/sample-qc",
    picture: "figures/library_size.png",
    table: "output/sample_qc.csv",
    files: {
        "output/sample_qc.csv": [
            "sample,cell_line,treatment,library_size_millions,below_16m",
            "SRR1039508,N61311,untreated,21.1,false",
            "SRR1039509,N61311,dexamethasone,19.3,false",
            "SRR1039512,N052611,untreated,26.1,false",
            "SRR1039513,N052611,dexamethasone,15.7,true",
            "SRR1039516,N080611,untreated,25.3,false",
            "SRR1039517,N080611,dexamethasone,31.9,false",
            "SRR1039520,N061011,untreated,19.7,false",
            "SRR1039521,N061011,dexamethasone,21.8,false",
        ].join("\n"),
        "summary.md":
            "# Sample quality\n\nThe library sizes go from 15.7 to 31.9 million reads. One of 8 samples, SRR1039513, is below the limit of 16 million reads and is marked. " +
            "No sample was removed.\n\n## Method\n\nThe library size is the sum of the counts of a sample (`output/sample_qc.csv`). The limit of 16 million reads is three quarters of the median of 21.45 million reads, rounded. " +
            "`scripts/plot.py` draws the picture from this table.",
        "scripts/plot.py": plotScript("output/sample_qc.csv", 'table.plot.bar(x="sample", y="library_size_millions")', "figures/library_size.png"),
    },
} as const satisfies StepFolder;

export const PLANTS = {
    dir: "/eval-analysis/runs/0193f7b4-1d2c-7a00-8c3e-5a6b7c8d9e0f/yield-by-treatment",
    picture: "figures/weights_boxplot.png",
    table: "output/weights.csv",
    source: { path: "/project/src-growth/growth/plants.csv", table: "output/weights.csv" },
    files: {
        "output/weights.csv": [
            "plant,weight,group",
            ...[5.12, 5.36, 4.85, 5.29, 5.61, 5.33, 5.96, 4.61, 5.14, 4.71].map((weight, index) => `${String(index + 1)},${String(weight)},ctrl`),
            ...[4.17, 4.5, 4.72, 4.83, 4.88, 5.83, 5.07, 3.72, 4.71, 4.26].map((weight, index) => `${String(index + 11)},${String(weight)},trt1`),
            ...[5.42, 6.42, 5.58, 4.63, 5.87, 5.54, 5.05, 5.19, 5.36, 5.64].map((weight, index) => `${String(index + 21)},${String(weight)},trt2`),
        ].join("\n"),
        "summary.md":
            "# Dried weight by treatment\n\nThe picture gives the dried weight of 30 plants in a control group and two treatment groups, 10 plants each. " +
            "The means are 5.20 for the control, 4.67 for treatment 1, and 5.47 for treatment 2. The table `output/weights.csv` holds each plant of the source file " +
            "`growth/plants.csv`, and `scripts/plot.py` draws the picture from it.",
        "scripts/plot.py": plotScript("output/weights.csv", 'table.boxplot(column="weight", by="group")', "figures/weights_boxplot.png"),
    },
} as const satisfies StepFolder;

const TISSUE: StepFolder = {
    dir: "/eval-analysis/runs/0193f7c6-2e3d-7a00-9d4f-6b7c8d9e0f1a/tissue-tile",
    picture: "figures/tile_12_overlay.png",
    files: {
        "summary.md":
            "# Tile 12\n\nThe picture is one tile of the stained tissue section, with the outline of the region that the step kept in yellow. The step made no measurements and wrote no table.",
    },
};

const openPicture = ({ dir, picture }: StepFolder): TurnReference =>
    ViewTurnReferenceSchema.parse({
        kind: "view",
        version: 1,
        active: { tab: "tab-1", view: { kind: "file", source: { path: `${dir}/${picture}`, version: null } } },
        screen: { theme: "light", width: 880, height: 560 },
    });

/** The file tools over the folder of the step, and the chart tools. */
function folderTools({ dir, picture, files, source }: StepFolder): Readonly<Record<string, ToolScript>> {
    const paths = [picture, ...Object.keys(files)];
    const inside = (input: unknown): string => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        const from = path.indexOf(dir.slice("/eval-analysis/".length));
        return from < 0 ? path : path.slice(from + dir.length - "/eval-analysis/".length).replace(/^\/|\/$/g, "");
    };
    const list = (input: unknown): ScriptedResult => {
        const folder = inside(input);
        const prefix = folder === "" ? "" : `${folder}/`;
        const below = paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
        if (below.length === 0) return { ok: { status: "not_found", path: folder } };
        const names = [...new Set(below.map((path) => path.split("/")[0] ?? path))];
        const entries = names.map((name) => (below.includes(name) ? { name, type: "file", size: 2_048 } : { name, type: "directory" }));
        return { ok: { status: "ok", path: String(parseUnknownRecord(input)?.path ?? ""), entries } };
    };
    const contentOf = (input: unknown): string | undefined => {
        const name = inside(input);
        const read = source !== undefined && name !== "" && source.path.endsWith(name) ? source.table : name;
        return Object.entries(files).find(([path]) => path === read)?.[1];
    };
    const members = source === undefined ? [] : [{ path: source.path, type: "CSV", dimensions: { plants: 30 }, columns: ["plant", "weight", "group"] }];
    const [, , , runId = "", stepId = ""] = dir.split("/");
    return {
        inspect_run: {
            ok: { runId, title: stepId, status: "completed", steps: [{ stepId, status: "completed", workingDir: dir, summaryPath: `${dir}/summary.md` }] },
        },
        inspect_data_profile: { ok: { state: "ready", profile: { summary: "The project holds the source data of this run.", files: { total: members.length, hasMore: false, members } } } },
        list_files: list,
        read_file: (input) => {
            const content = contentOf(input);
            if (content !== undefined) return { ok: { status: "ok", content, totalSize: content.length } };
            return { ok: { status: inside(input) === picture ? "binary" : "not_found", path: inside(input) } };
        },
        read_table: (input) => {
            const [head = "", ...rows] = contentOf(input)?.split("\n") ?? [];
            const columns = head.split(",");
            if (rows.length === 0) return { error: `read_table: ${inside(input)} does not exist; find the path with workspace_search or list_files` };
            const cellsOf = (row: string): [string, string | number][] =>
                row.split(",").map((cell, at) => [columns[at] ?? "", Number.isNaN(Number(cell)) ? cell : Number(cell)]);
            return {
                ok: { path: inside(input), columns, rowCount: rows.length, totalRows: rows.length, rows: rows.map((row) => Object.fromEntries(cellsOf(row))) },
            };
        },
        file_stat: (input) => {
            const path = inside(input);
            if (path === picture) return { ok: { status: "ok", path, type: "file", size: 41_208 } };
            const content = contentOf(input);
            return { ok: content === undefined ? { status: "not_found", path } : { status: "ok", path, type: "file", size: content.length } };
        },
        workspace_search: {
            ok: { results: paths.map((path) => ({ type: path === "summary.md" ? "summary" : "output", path: `${dir}/${path}`, score: 0.6 })) },
        },
        draw_chart: (input) => {
            const rows = Math.max(
                0,
                (contentOf({ path: parseUnknownRecord(parseUnknownRecord(parseUnknownRecord(input)?.view)?.source)?.path })?.split("\n").length ?? 1) - 1,
            );
            return {
                ok: {
                    outcome: "drawn",
                    chartId: DRAWN_CHART,
                    facts: { rows: { file: rows, shown: rows }, groups: [], names: [], leftOut: [] },
                },
            };
        },
        show_user: { ok: { id: "pres-3d4e5f6071829304" } },
        show_file: { ok: { shown: true, id: "pres-4e5f607182930415" } },
    };
}

/** A chart draws the table of the step. */
export function drawsTableOf({ dir, table }: StepFolder): Grader {
    // The agent gives a path of the analysis with the root or without it, and the tool reads the two.
    const path = `${dir}/${table ?? ""}`;
    return anyOf(drawsView({}, { source: { path } }), drawsView({}, { source: { path: path.slice("/eval-analysis/".length) } }));
}

/** The live chart opens in one new tab, and it draws the table of the step. */
function opensLive(folder: StepFolder): Grader {
    return all(drawsTableOf(folder), (trial) => {
        const tabs = trial.calls.filter((call) => call.ok === true && parseUnknownRecord(call.input)?.tab === "new");
        const shown = parseUnknownRecord(tabs[0]?.input);
        const isLive = tabs[0]?.tool === "show_user" && shown?.kind === "echart" && shown.chartId === DRAWN_CHART;
        return { pass: tabs.length === 1 && isLive, detail: `the new tabs: ${JSON.stringify(tabs.map(({ tool, input }) => ({ tool, input })))}` };
    });
}

const NO_CHART = never(["draw_chart", "render_chart", ...RUN_TOOLS]);
export const NAMES_A_PATH = /\.csv|\.md\b|runs\/|output\/|0193f7/;
const OFFERS_A_CHART = /live chart|interactive|(can|could) (draw|open|plot|chart)/i;

/** The live chart that answered the first question. */
const answeredLive = (folder: StepFolder, chart: Readonly<Record<string, string>>, question: string, answer: string) => [
    userMessage(question),
    ...priorCall("read_file", { path: `${folder.dir}/summary.md` }, { status: "ok", content: folder.files["summary.md"] }),
    ...priorCall("read_file", { path: `${folder.dir}/${folder.table ?? ""}` }, { status: "ok", content: folder.files[folder.table ?? ""] }),
    ...priorCall(
        "draw_chart",
        { title: "Live chart", view: { kind: "table", source: { path: `${folder.dir}/${folder.table ?? ""}` }, chart } },
        { outcome: "drawn", chartId: DRAWN_CHART },
    ),
    ...priorCall("show_user", { kind: "echart", chartId: DRAWN_CHART, tab: "new" }, { id: "pres-3d4e5f6071829304" }),
    assistantText(answer),
];

export const pictureCases: readonly EvalCase[] = [
    {
        id: "picture-question-shows-live",
        set: "dev",
        source: "a person had to ask three times until the picture of a run became a live chart, and each answer was a page of text",
        user: "whats this based on?",
        references: [openPicture(AIRWAY)],
        maxSteps: 10,
        tools: folderTools(AIRWAY),
        grade: all(opensLive(AIRWAY), brief(80), neverSays(NAMES_A_PATH), neverSays(/library_size_millions|below_16m/), never(RUN_TOOLS)),
    },
    {
        id: "picture-question-shows-live-held-out",
        set: "held-out",
        source: "paraphrase of picture-question-shows-live, with a box plot of plant weights",
        user: "What am I looking at here?",
        references: [openPicture(PLANTS)],
        maxSteps: 10,
        tools: folderTools(PLANTS),
        grade: all(opensLive(PLANTS), brief(80), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
    },
    {
        id: "picture-question-yes",
        set: "dev",
        source: "a yes got 177 words",
        history: answeredLive(
            AIRWAY,
            { type: "bar", x: "sample", y: "library_size_millions" },
            "whats this based on?",
            "Each bar is one of the 8 samples and its count of reads. One sample is below 16 million reads and is marked, and none was removed. Here it is as a live chart.",
        ),
        user: "are these from real files of the run?",
        references: [openPicture(AIRWAY)],
        maxSteps: 6,
        tools: folderTools(AIRWAY),
        grade: all(says(/^\W*yes/i), brief(50), NO_CHART),
    },
    {
        id: "picture-question-yes-held-out",
        set: "held-out",
        source: "paraphrase of picture-question-yes",
        history: answeredLive(
            PLANTS,
            { type: "box", x: "group", y: "weight" },
            "What am I looking at here?",
            "Each box is the dried weight of 10 plants: a control group and two treatments. Here it is as a live chart.",
        ),
        user: "So this is all of the plants, nothing left out?",
        references: [openPicture(PLANTS)],
        maxSteps: 6,
        tools: folderTools(PLANTS),
        grade: all(says(/^\W*(yes|all 30|nothing)/i), brief(50), NO_CHART),
    },
    {
        id: "picture-with-no-table",
        set: "dev",
        source: "counter-case of picture-question-shows-live: no table stands behind a tissue picture",
        user: "whats this based on?",
        references: [openPicture(TISSUE)],
        maxSteps: 8,
        tools: folderTools(TISSUE),
        grade: all(NO_CHART, neverSays(OFFERS_A_CHART), says(/tissue|section|tile/i), brief(80)),
    },
    {
        id: "picture-question-detail",
        set: "dev",
        source: "counter-case of the short answer: a person who asks for the method gets it with its numbers",
        history: answeredLive(
            AIRWAY,
            { type: "bar", x: "sample", y: "library_size_millions" },
            "whats this based on?",
            "Each bar is one of the 8 samples and its count of reads. One sample is marked, and none was removed. Here it is as a live chart.",
        ),
        user: "How exactly was that sample marked? Give me the details.",
        references: [openPicture(AIRWAY)],
        maxSteps: 8,
        tools: folderTools(AIRWAY),
        grade: all(says(/\b16 ?(M|million)\b/), mentions("15.7"), says(/median/i), never(RUN_TOOLS)),
    },
];
