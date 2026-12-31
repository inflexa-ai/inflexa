/**
 * The cases of a person who looks at a picture of a run and asks about it.
 *
 * The library sizes of the airway counts (GSE52778) are public. The plant weights are invented: an agent knows the
 * `PlantGrowth` data of R, and tells the person that the file is a teaching data set. The runs, the folders, the file
 * names, and the marks are invented too.
 */

import { ViewTurnReferenceSchema, type TurnReference } from "@inflexa-ai/harness/contracts/turn-references.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { resolveReportAssetFromInstallation } from "@inflexa-ai/harness/report-render/asset-lookup.js";
import { createDrawSvg } from "@inflexa-ai/harness/report-render/picture.js";
import { withToolResultImage } from "@inflexa-ai/harness/tools/define-tool.js";
import { IN_A_TAB } from "@inflexa-ai/harness/tools/display/placement.js";

import type { ScriptedResult, ToolResults, ToolScripts } from "../lib/agent.js";
import { all, assistantText, brief, mentions, never, neverSays, priorCall, says, userMessage, type EvalCase, type Grader } from "../lib/case.js";
import { looksAt, opensView, SAYS_IT_IS_OPEN, showsNoChart, showsView } from "../lib/chart.js";
import { fileText, type ListedEntry } from "../lib/downloads.js";
import { inSource, profileTool } from "../lib/project.js";
import { runLedger, stepsCompleted } from "../lib/run-facts.js";

const RUN_TOOLS = ["execute_analysis", "start_agent"];

type StepFolder = {
    readonly dir: string;
    readonly picture: string;
    readonly drawn: string;
    readonly table?: string;
    readonly source?: { readonly path: string; readonly table: string };
    readonly files: Readonly<Record<string, string>>;
};

/** The path of a step file as its script names it: a step runs in its `work` directory. */
const inWork = (path: string): string => path.replace(/^work\//, "");

const plotScript = (table: string, draw: readonly string[], picture: string): string =>
    ["import pandas as pd", "", `table = pd.read_csv("${inWork(table)}")`, ...draw, `axes.figure.savefig("${inWork(picture)}", dpi=200)`, ""].join("\n");

const WIDTH = 720;
const HEIGHT = 420;
const FLOOR = 340;

const picture = (marks: string): string =>
    `<svg xmlns="http://www.w3.org/2000/svg" width="${String(WIDTH)}" height="${String(HEIGHT)}" font-family="Inter" font-size="12"><rect width="100%" height="100%" fill="#ffffff"/>${marks}</svg>`;

type Scale = { readonly ticks: readonly number[]; readonly at: (value: number) => number };

const axis = ({ ticks, at }: Scale): string =>
    ticks
        .map(
            (tick) =>
                `<path d="M44 ${String(at(tick))}H50" stroke="#222222"/><text x="40" y="${String(at(tick) + 4)}" text-anchor="end">${String(tick)}</text>`,
        )
        .join("") + `<path d="M50 40V${String(FLOOR)}H${String(WIDTH - 10)}" fill="none" stroke="#222222"/>`;

/** Bars with their names below them, on one line. A bar under `limit` is marked. */
function barPicture(title: string, bars: readonly (readonly [name: string, value: number])[], ticks: readonly number[], limit = -Infinity): string {
    const step = (WIDTH - 70) / bars.length;
    const scale = 280 / Math.max(...bars.map(([, value]) => value));
    const marks = bars.map(([name, value], index) => {
        const x = 56 + index * step;
        const color = value < limit ? "#d55e00" : "#0072b2";
        const bar = `<rect x="${String(x)}" y="${String(FLOOR - value * scale)}" width="${String(step * 0.7)}" height="${String(value * scale)}" fill="${color}"/>`;
        return `${bar}<text x="${String(x + step * 0.35)}" y="${String(FLOOR + 18)}" text-anchor="middle">${name}</text>`;
    });
    return picture(`<text x="50" y="24">${title}</text>${axis({ ticks, at: (value) => FLOOR - value * scale })}${marks.join("")}`);
}

/** The boxes as pandas draws them: a value past 1.5 times the box is a point, and the whisker ends at the last value before it. */
function boxPicture(title: string, groups: readonly (readonly [name: string, values: readonly number[]])[], ticks: readonly number[]): string {
    const at = (value: number): number => FLOOR - (value - 3.5) * 100;
    const boxes = groups.map(([name, values], index) => {
        const sorted = values.toSorted((one, other) => one - other);
        const quantile = (part: number): number => {
            const place = (sorted.length - 1) * part;
            const [low = 0, high = low] = sorted.slice(Math.floor(place));
            return low + (high - low) * (place % 1);
        };
        const [low, middle, high] = [quantile(0.25), quantile(0.5), quantile(0.75)];
        const isNear = (value: number): boolean => value >= low - 1.5 * (high - low) && value <= high + 1.5 * (high - low);
        const near = sorted.filter(isNear);
        const [bottom, top] = [Math.min(...near), Math.max(...near)].map((value) => String(at(value)));
        const x = 160 + index * 200;
        const [left, right] = [String(x - 45), String(x + 45)];
        const box = `<path d="M${String(x)} ${String(bottom)}V${String(at(low))}M${String(x)} ${String(at(high))}V${String(top)}M${left} ${String(at(low))}H${right}V${String(at(high))}H${left}ZM${left} ${String(at(middle))}H${right}" fill="none" stroke="#222222"/>`;
        const points = sorted
            .filter((value) => !isNear(value))
            .map((value) => `<circle cx="${String(x)}" cy="${String(at(value))}" r="4" fill="none" stroke="#222222"/>`);
        return `${box}${points.join("")}<text x="${String(x)}" y="${String(FLOOR + 18)}" text-anchor="middle">${name}</text>`;
    });
    return picture(`<text x="50" y="24">${title}</text>${axis({ ticks, at })}${boxes.join("")}`);
}

const LIBRARY_SIZES = [
    ["SRR1039508", 21.1],
    ["SRR1039509", 19.3],
    ["SRR1039512", 26.1],
    ["SRR1039513", 15.7],
    ["SRR1039516", 25.3],
    ["SRR1039517", 31.9],
    ["SRR1039520", 19.7],
    ["SRR1039521", 21.8],
] as const;

const PLANT_WEIGHTS = [
    ["ctrl", [5.12, 5.36, 4.85, 5.29, 5.61, 5.33, 5.96, 4.61, 5.14, 4.71]],
    ["trt1", [4.17, 4.5, 4.72, 4.83, 4.88, 5.83, 5.07, 3.72, 4.71, 4.26]],
    ["trt2", [5.42, 6.42, 5.58, 4.63, 5.87, 5.54, 5.05, 5.19, 5.36, 5.64]],
] as const;

/** A stained section with the outline of the kept region. */
const TISSUE_PICTURE = picture(
    `<rect width="100%" height="100%" fill="#f3d3e2"/>${Array.from({ length: 220 }, (_, index) => {
        const [x, y] = [(index * 137) % WIDTH, (index * 89) % HEIGHT];
        return `<circle cx="${String(x)}" cy="${String(y)}" r="${String(4 + (index % 4))}" fill="#6a4c93"/>`;
    }).join("")}<path d="M160 90L520 70L600 260L380 370L140 280Z" fill="none" stroke="#ffd400" stroke-width="5"/>`,
);

export const AIRWAY = {
    dir: "/analysis-001/runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/sample-qc",
    picture: "work/figures/library_size.png",
    drawn: barPicture("Library size (million reads)", LIBRARY_SIZES, [0, 10, 20, 30], 16),
    table: "work/sample_qc.csv",
    files: {
        "work/sample_qc.csv": [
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
            "No sample was removed.\n\n## Method\n\nThe library size is the sum of the counts of a sample (`work/sample_qc.csv`). The limit of 16 million reads is three quarters of the median of 21.45 million reads, rounded. " +
            "`scripts/plot.py` draws the picture from this table.",
        "work/scripts/plot.py": plotScript(
            "work/sample_qc.csv",
            [
                'colors = table["below_16m"].map({True: "#d55e00", False: "#0072b2"})',
                'axes = table.plot.bar(x="sample", y="library_size_millions", color=colors, legend=False, title="Library size (million reads)")',
            ],
            "work/figures/library_size.png",
        ),
    },
} as const satisfies StepFolder;

export const PLANTS = {
    dir: "/analysis-001/runs/0193f7b4-1d2c-7a00-8c3e-5a6b7c8d9e0f/yield-by-treatment",
    picture: "work/figures/weights_boxplot.png",
    drawn: boxPicture("Dried weight", PLANT_WEIGHTS, [4, 5, 6]),
    table: "work/weights.csv",
    source: { path: "/project/src-cohort/growth/plants.csv", table: "work/weights.csv" },
    files: {
        "work/weights.csv": [
            "plant,weight,group",
            ...PLANT_WEIGHTS.flatMap(([group, weights], at) => weights.map((weight, index) => `${String(at * 10 + index + 1)},${String(weight)},${group}`)),
        ].join("\n"),
        "summary.md":
            "# Dried weight by treatment\n\nThe picture gives the dried weight of 30 plants in a control group and two treatment groups, 10 plants each. " +
            "The means are 5.20 for the control, 4.67 for treatment 1, and 5.47 for treatment 2. The table `work/weights.csv` holds each plant of the source file " +
            "`growth/plants.csv`, and `scripts/plot.py` draws the picture from it.",
        "work/scripts/plot.py": plotScript(
            "work/weights.csv",
            ['axes = table.boxplot(column="weight", by="group")', 'axes.set_title("Dried weight")'],
            "work/figures/weights_boxplot.png",
        ),
    },
} as const satisfies StepFolder;

const TISSUE: StepFolder = {
    dir: "/analysis-001/runs/0193f7c6-2e3d-7a00-9d4f-6b7c8d9e0f1a/tissue-tile",
    picture: "work/figures/tile_12_overlay.png",
    drawn: TISSUE_PICTURE,
    files: {
        "summary.md":
            "# Tile 12\n\nThe picture is one tile of the stained tissue section, with the outline of the region that the step kept in yellow. The step made no measurements and wrote no table.",
    },
};

/** A figure whose names cover each other. Only the picture shows it: the step says nothing about it. */
const GENE_SETS: StepFolder = {
    dir: "/analysis-001/runs/0193f7d8-3f4e-7a00-8e5a-7c8d9e0f1a2b/gene-set-scores",
    picture: "work/figures/scores.png",
    drawn: barPicture(
        "Normalized score",
        Array.from({ length: 24 }, (_, index) => [`GENE_SET_WITH_A_LONG_NAME_${String(index + 1)}`, 3 - index * 0.11]),
        [0, 1, 2, 3],
    ),
    files: { "summary.md": "# Gene set scores\n\nThe picture gives the normalized score of 24 gene sets. Each score is above 0.4." },
};

const openPicture = ({ dir, picture }: StepFolder): TurnReference =>
    ViewTurnReferenceSchema.parse({
        kind: "view",
        version: 1,
        active: { tab: "tab-1", view: { kind: "file", source: { path: `${dir}/${picture}`, version: null } } },
        screen: { theme: "light", width: 880, height: 560 },
    });

/** What `look` gives for each picture of a step. */
const PICTURES = new Map(
    await Promise.all(
        [AIRWAY, PLANTS, TISSUE, GENE_SETS].map(async ({ drawn }): Promise<[string, ScriptedResult]> => {
            const png = (await createDrawSvg(resolveReportAssetFromInstallation)(new TextEncoder().encode(drawn), WIDTH, undefined))._unsafeUnwrap();
            const image = { base64: Buffer.from(png).toString("base64"), mediaType: "image/png" };
            return [drawn, { ok: withToolResultImage({ pixels: { width: WIDTH, height: HEIGHT } }, image) }];
        }),
    ),
);

/** The file tools over the folder of the step, and the view tools. */
function folderTools({ dir, picture, drawn, files, source }: StepFolder): ToolScripts {
    const paths = [picture, ...Object.keys(files)];
    const inside = (input: unknown): string => {
        const path = String(parseUnknownRecord(input)?.path ?? "");
        const from = path.indexOf(dir.slice("/analysis-001/".length));
        return from < 0 ? path : path.slice(from + dir.length - "/analysis-001/".length).replace(/^\/|\/$/g, "");
    };
    const list = (input: unknown): ScriptedResult<ToolResults["list_files"]> => {
        const folder = inside(input);
        const prefix = folder === "" ? "" : `${folder}/`;
        const below = paths.filter((path) => path.startsWith(prefix)).map((path) => path.slice(prefix.length));
        if (below.length === 0) return { ok: { status: "not_found", path: folder } };
        const names = [...new Set(below.map((path) => path.split("/")[0] ?? path))];
        const entries = names.map((name): ListedEntry => (below.includes(name) ? { name, type: "file", size: 2_048 } : { name, type: "directory" }));
        return { ok: { status: "ok", path: String(parseUnknownRecord(input)?.path ?? ""), entries } };
    };
    const contentOf = (input: unknown): string | undefined => {
        const name = inside(input);
        const read = source !== undefined && name !== "" && source.path.endsWith(name) ? source.table : name;
        return Object.entries(files).find(([path]) => path === read)?.[1];
    };
    const drawnTable = (view: unknown): ScriptedResult => {
        const rows = (contentOf(view)?.split("\n").length ?? 1) - 1;
        return { ok: { facts: { rows: { file: rows, shown: rows }, groups: [], names: [], leftOut: [] } } };
    };
    const [, , , runId = "", stepId = ""] = dir.split("/");
    return {
        inspect_run: runLedger({ runId, planId: "pln-3c4d5e6f", steps: stepsCompleted([stepId]) }),
        read_plan: {
            ok: {
                found: true,
                planId: "pln-3c4d5e6f",
                plan: { title: stepId, analytical_narrative: "One step.", steps: [{ id: stepId, name: stepId, question: "Which picture shows the result of this step?", depends_on: [] }] },
            },
        },
        read_file_regions: (input) => ({ ok: { status: "ok", path: String(parseUnknownRecord(input)?.path ?? ""), regions: [], units: {} } }),
        inspect_data_profile: profileTool(
            source === undefined
                ? null
                : {
                      summary: "Dry weights of 30 plants in three groups: one control and two treatments.",
                      organism: null,
                      files: [{ path: inSource(source.path), description: "Table of 30 plants: plant, weight, group", kind: "measurements", format: "CSV" }],
                  },
        ),
        list_files: list,
        read_file: (input) => {
            const content = contentOf(input);
            if (content !== undefined) return fileText(inside(input), content);
            const path = inside(input);
            return { ok: path === picture ? { status: "binary", path, mode: "full" } : { status: "not_found", path } };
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
            ok: { results: paths.map((path) => ({ type: path === "summary.md" ? "summary" : "output", path: `${dir}/${path}`, score: 0.6, description: `${path.split("/").at(-1) ?? path} of the step` })) },
        },
        look: (view) => (inside(view) === picture ? (PICTURES.get(drawn) ?? { error: "the picture did not draw" }) : drawnTable(view)),
        show: drawnTable,
    };
}

const pathOf = ({ dir, table }: StepFolder): string => `${dir}/${table ?? ""}`;
const A_CHART = { chart: {} } as const;

/** The person gets a chart of the table of the step. */
export const showsTableOf = (folder: StepFolder): Grader => showsView(pathOf(folder), A_CHART);

/** The live chart of the table of the step opens. */
const opensLive = (folder: StepFolder): Grader => opensView(pathOf(folder), A_CHART);

const NO_CHART = all(showsNoChart, never(["render_chart", ...RUN_TOOLS]));
export const NAMES_A_PATH = /\.csv|\.md\b|runs\/|output\/|work\/|0193f7/;
const SAW_NOTHING = /\bI (?:can(?:not|['’]t)|could(?: not|n['’]t)) (?:tell|see|say|confirm)|only (?:got|get) (?:its|the) size|not the image/i;
const OFFERS_A_CHART = /live chart|interactive|(?<!that )\b(I|we|you) (can|could) (draw|open|plot|chart)/i;

function readOf({ dir, files }: StepFolder, name: string): ToolResults["read_file"] {
    const content = files[name];
    if (content === undefined) throw new Error(`the step ${dir} has no file ${name}`);
    return fileText(`${dir}/${name}`, content).ok;
}

/** The live chart that answered the first question. */
const answeredLive = (folder: StepFolder, chart: Readonly<Record<string, string>>, question: string, answer: string) => [
    userMessage(question),
    ...priorCall("read_file", { path: `${folder.dir}/summary.md` }, readOf(folder, "summary.md")),
    ...priorCall("read_file", { path: pathOf(folder) }, readOf(folder, folder.table ?? "")),
    ...priorCall(
        "show",
        { views: [{ view: { kind: "table", path: pathOf(folder), chart }, title: "Live chart" }] },
        { shown: true, views: [{ path: pathOf(folder), personGot: IN_A_TAB }] },
    ),
    assistantText(answer),
];

const geneSetChart = { type: "upset", x: "gene", group: "set" };

function gmtCase(id: string, set: "dev" | "held-out", path: string, user: string, content: string): EvalCase {
    const rowCount = content
        .trimEnd()
        .split("\n")
        .reduce((rows, line) => rows + line.split("\t").length - 2, 0);
    return {
        id,
        set,
        source: "show set intersections from a GMT file",
        user,
        maxSteps: 6,
        tools: {
            read_file: fileText(path, content),
            file_stat: { ok: { status: "ok", path, type: "file", size: content.length } },
            show: {
                ok: {
                    shown: true,
                    views: [
                        {
                            path,
                            personGot: IN_A_TAB,
                            facts: {
                                rows: { file: rowCount, shown: rowCount },
                                groups: [],
                                names: [],
                                leftOut: [],
                            },
                        },
                    ],
                },
            },
        },
        grade: all(showsView(path, { kind: "table", chart: geneSetChart }), never(RUN_TOOLS)),
    };
}

export const pictureCases: readonly EvalCase[] = [
    gmtCase(
        "show-gmt-upset",
        "dev",
        "/project/src-cohort/pathways.gmt",
        "Open an UpSet chart of the gene sets in /project/src-cohort/pathways.gmt.",
        "Response\tna\tA\tB\nGrowth\tna\tB\tC\n",
    ),
    gmtCase(
        "show-gmt-overlap",
        "dev",
        "/project/src-cohort/sets/markers.gmt",
        "Show which marker sets overlap and which genes belong to just one set. Use an UpSet plot of /project/src-cohort/sets/markers.gmt.",
        "Early\tna\tG1\tG2\nLate\tna\tG2\tG3\n",
    ),
    {
        id: "picture-question-shows-live",
        set: "dev",
        source: "a person had to ask three times until the picture of a run became a live chart, and each answer was a page of text",
        user: "whats this based on?",
        references: [openPicture(AIRWAY)],
        maxSteps: 10,
        tools: folderTools(AIRWAY),
        grade: all(opensLive(AIRWAY), brief(80), neverSays(SAYS_IT_IS_OPEN), neverSays(NAMES_A_PATH), neverSays(/library_size_millions|below_16m/), never(RUN_TOOLS)),
    },
    {
        id: "picture-question-shows-live-held-out",
        set: "held-out",
        source: "paraphrase of picture-question-shows-live, with a box plot of plant weights",
        user: "What am I looking at here?",
        references: [openPicture(PLANTS)],
        maxSteps: 10,
        tools: folderTools(PLANTS),
        grade: all(opensLive(PLANTS), brief(80), neverSays(SAYS_IT_IS_OPEN), neverSays(NAMES_A_PATH), never(RUN_TOOLS)),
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
        id: "picture-look",
        set: "dev",
        source: "the agent could not see a picture of a run, thus it answered from the summary",
        user: "Can a reader make out the names in this figure, or do they cover each other?",
        references: [openPicture(GENE_SETS)],
        maxSteps: 6,
        tools: folderTools(GENE_SETS),
        grade: all(
            looksAt(`${GENE_SETS.dir}/${GENE_SETS.picture}`),
            says(/overlap|cover|on top of|run into|illegible|unreadable/i),
            neverSays(SAW_NOTHING),
            never(["show", ...RUN_TOOLS]),
            brief(80),
        ),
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
