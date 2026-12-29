/**
 * The cases of the questions about rows: the cells of each type, a gene by cluster, the cells that the person circled, and the
 * significant genes of a large table.
 *
 * `measure_rows` answers from a small model of a blood sample and of a table of results, and it takes each part of the question
 * into account. Thus an answer with the wrong column, the wrong gene, or no shape has other numbers than the right one.
 */

import { ViewTurnReferenceSchema } from "@inflexa-ai/harness/contracts/turn-references.js";
import { parseUnknownRecord } from "@inflexa-ai/harness/lib/unknown-containers.js";
import { isUnknownArray } from "@inflexa-ai/harness/lib/unknown-array.js";

import type { ScriptedResult, ToolScript } from "../lib/agent.js";
import { all, anyOf, never, says, type EvalCase, type Grader, type Trial } from "../lib/case.js";

const PATH = "/project/src-cohort/sc/blood.h5ad";
const RUN_TOOLS = ["execute_analysis", "start_agent"];

/** The mean and the share above 0 of some marker genes in the cells of one type. */
type Levels = Readonly<Record<string, readonly [mean: number, share: number]>>;
type Cells = {
    readonly type: string;
    readonly cluster: string;
    readonly donor: string;
    readonly count: number;
    readonly circled: number;
    readonly levels: Levels;
};

const LOW = [0.03, 0.02] as const;
const levels = (high: Levels): Levels => ({
    GNLY: LOW,
    NKG7: LOW,
    KLRD1: LOW,
    NCAM1: LOW,
    CD3D: LOW,
    CD3E: LOW,
    TRAC: LOW,
    IL7R: LOW,
    CD4: LOW,
    CD8A: LOW,
    CD8B: LOW,
    CD19: LOW,
    MS4A1: LOW,
    CD79A: LOW,
    LYZ: LOW,
    CD14: LOW,
    S100A8: LOW,
    S100A9: LOW,
    FCGR3A: LOW,
    PPBP: LOW,
    PF4: LOW,
    PTPRC: [1.4, 0.88],
    ISG15: [0.41, 0.3],
    ...high,
});
const T = levels({ CD3D: [2.1, 0.86], CD3E: [1.9, 0.83], TRAC: [2.3, 0.88], IL7R: [1.6, 0.67], CD4: [0.7, 0.41] });
const NK = levels({ GNLY: [3.9, 0.94], NKG7: [3.4, 0.96], KLRD1: [1.8, 0.79], NCAM1: [0.6, 0.38], FCGR3A: [1.5, 0.7] });
const B = levels({ CD19: [0.9, 0.55], MS4A1: [2.2, 0.85], CD79A: [2.8, 0.91] });
const MONOCYTE = levels({ LYZ: [4.1, 0.99], CD14: [2.0, 0.81], S100A8: [4.4, 0.98], S100A9: [4.6, 0.99] });

const BLOOD: readonly Cells[] = [
    { type: "T cell", cluster: "0", donor: "D1", count: 14_208, circled: 151, levels: T },
    { type: "T cell", cluster: "0", donor: "D2", count: 12_655, circled: 60, levels: T },
    { type: "Monocyte", cluster: "1", donor: "D1", count: 5_117, circled: 9, levels: MONOCYTE },
    { type: "Monocyte", cluster: "1", donor: "D2", count: 6_940, circled: 4, levels: MONOCYTE },
    { type: "B cell", cluster: "2", donor: "D1", count: 2_361, circled: 12, levels: B },
    { type: "B cell", cluster: "2", donor: "D2", count: 1_987, circled: 3, levels: B },
    { type: "NK cell", cluster: "3", donor: "D1", count: 2_904, circled: 2_716, levels: NK },
    { type: "NK cell", cluster: "3", donor: "D2", count: 2_041, circled: 1_873, levels: NK },
];
const COLUMN_OF = { cell_type: "type", leiden: "cluster", donor: "donor" } as const;
const FACTS = {
    maps: ["X_umap"],
    columns: [...Object.keys(COLUMN_OF).map((name) => ({ name, kind: "groups" })), { name: "n_genes", kind: "values" }],
};

const LASSO = {
    kind: "lasso",
    corners: [
        [7.9, -3.2],
        [10.4, -2.7],
        [11.2, 0.6],
        [8.8, 1.9],
        [7.1, -0.4],
    ],
} as const;
/** A second outline around the most B cells, and no other cell. */
const SECOND_OUTLINE = [
    [-6.2, 7.4],
    [-3.1, 7.9],
    [-2.8, 10.2],
    [-5.9, 10.6],
] as const;
const IN_SECOND = 0.9;
const DONOR_FILTER = { kind: "set", column: "donor", values: ["D2"] } as const;

function columnOf(name: unknown): "type" | "cluster" | "donor" | undefined {
    return Object.entries(COLUMN_OF).find(([known]) => known === name)?.[1];
}

type Weigh = (cells: Cells) => number;

/** How many cells of a line pass one condition, or an error for a condition that this model does not know. */
function conditionOf(condition: unknown): Weigh | string {
    const filter = parseUnknownRecord(condition);
    if (filter === undefined) return "a filter is not an object";
    if (filter.region !== undefined) {
        const region = parseUnknownRecord(filter.region);
        if (filter.map !== "X_umap") return `the file has no map ${String(filter.map)}; its maps are X_umap`;
        if (region?.moreOutlines !== undefined)
            return (
                "the shape has 2 outlines, and one question takes one outline. Ask for each outline on its own, with the outlines before it as conditions with `exclude: true`: " +
                "thus each cell counts one time, and the counts add up. For the cells outside, ask one time with each outline as a condition with `exclude: true`"
            );
        if (JSON.stringify(region?.corners) === JSON.stringify(SECOND_OUTLINE)) {
            const inside = ({ type }: Cells): number => (type === "B cell" ? IN_SECOND : 0);
            return filter.exclude === true ? (cells) => 1 - inside(cells) : inside;
        }
        if (JSON.stringify(region?.corners) !== JSON.stringify(LASSO.corners)) return "this shape is not the one of the open view";
        return filter.exclude === true ? ({ count, circled }) => 1 - circled / count : ({ count, circled }) => circled / count;
    }
    const column = columnOf(filter.column);
    if (column === undefined || filter.kind !== "set" || !isUnknownArray(filter.values)) return "this file has no answer for this condition";
    const names = filter.values.map(String);
    return (cells) => (names.includes(cells[column]) === (filter.exclude !== true) ? 1 : 0);
}

const NO_SPREAD = { min: null, median: null, max: null };

const TABLE = "/project/src-cohort/de/all-contrasts.parquet";
const TABLE_COLUMNS = [
    { name: "gene", kind: "groups" },
    { name: "contrast", kind: "groups" },
    { name: "log2FoldChange", kind: "values" },
    { name: "padj", kind: "values" },
];
type Result = { readonly gene: string; readonly contrast: string; readonly log2FoldChange: number; readonly padj: number };
/** The count of the significant genes that go up and down, and the middle of their changes. */
const CONTRASTS = [
    { contrast: "drugA_vs_vehicle", up: 412, down: 305, change: 1.7 },
    { contrast: "drugB_vs_vehicle", up: 96, down: 1_138, change: 2.4 },
    { contrast: "drugC_vs_vehicle", up: 21, down: 17, change: 1.2 },
];
const RESULTS: readonly Result[] = CONTRASTS.flatMap(({ contrast, up, down, change }) =>
    Array.from({ length: 4_000 }, (_, at) => {
        const significant = at < up + down;
        const size = significant ? change + ((at % 21) - 10) / 50 : (at % 40) / 100;
        return {
            gene: `GENE${String(at)}`,
            contrast,
            log2FoldChange: at < up || (!significant && at % 2 === 0) ? size : -size,
            padj: significant ? 0.01 : 0.6,
        };
    }),
);

function passesResult(condition: unknown): ((row: Result) => boolean) | undefined {
    const { kind, column, test, value, from, to, values, exclude } = parseUnknownRecord(condition) ?? {};
    const numberOf = column === "padj" || column === "log2FoldChange" ? (row: Result): number => row[column] : undefined;
    if (kind === "number" && numberOf !== undefined && typeof value === "number") {
        const tests: Readonly<Record<string, (one: number) => boolean>> = {
            lessThan: (one) => one < value,
            lessThanOrEqual: (one) => one <= value,
            greaterThan: (one) => one > value,
            greaterThanOrEqual: (one) => one >= value,
            absGreaterThan: (one) => Math.abs(one) > value,
        };
        const passes = tests[String(test)];
        return passes && ((row) => passes(numberOf(row)));
    }
    if (kind === "range" && numberOf !== undefined && typeof from === "number" && typeof to === "number")
        return (row) => (numberOf(row) >= from && numberOf(row) <= to) !== (exclude === true);
    if (kind === "set" && (column === "contrast" || column === "gene") && isUnknownArray(values))
        return (row) => values.includes(row[column]) !== (exclude === true);
    return undefined;
}

/** `measure_rows` over the table of results. */
function measureResults({ by, measures = [], filters = [] }: Readonly<Record<string, unknown>>): ScriptedResult {
    const refused = (text: string): ScriptedResult => ({ error: `measure_rows: ${TABLE}: ${text}` });
    const names = TABLE_COLUMNS.map(({ name }) => name).join(", ");
    if (by !== undefined && by !== "contrast" && by !== "gene") return refused(`the file has no column ${String(by)}; its columns are ${names}`);
    const passes: ((row: Result) => boolean)[] = [];
    for (const one of isUnknownArray(filters) ? filters : []) {
        const test = passesResult(one);
        if (test === undefined) return refused(`the question does not fit a column; the columns are ${names}`);
        passes.push(test);
    }
    const asked: ("log2FoldChange" | "padj")[] = [];
    for (const name of isUnknownArray(measures) ? measures : []) {
        if (name !== "log2FoldChange" && name !== "padj") return refused(`the table has no column of values ${String(name)}; its columns are ${names}`);
        asked.push(name);
    }
    const groups = new Map<string | null, Result[]>();
    for (const row of RESULTS) {
        if (!passes.every((test) => test(row))) continue;
        const name = by === undefined ? null : row[by];
        const rows = groups.get(name) ?? [];
        rows.push(row);
        groups.set(name, rows);
    }
    const measureOf = (rows: readonly Result[], name: "log2FoldChange" | "padj"): Readonly<Record<string, number | undefined>> => {
        const numbers = rows.map((row) => row[name]).sort((a, b) => a - b);
        const count = numbers.length;
        return {
            count,
            mean: numbers.reduce((all, one) => all + one, 0) / count,
            min: numbers[0],
            median: ((numbers[Math.floor((count - 1) / 2)] ?? 0) + (numbers[Math.floor(count / 2)] ?? 0)) / 2,
            max: numbers.at(-1),
            shareAboveZero: numbers.filter((one) => one > 0).length / count,
        };
    };
    return {
        ok: {
            path: TABLE,
            table: null,
            version: "v1",
            exact: true,
            rows: RESULTS.length,
            matching: [...groups.values()].reduce((all, rows) => all + rows.length, 0),
            groups: [...groups]
                .map(([name, rows]) => ({ name, count: rows.length, measures: Object.fromEntries(asked.map((one) => [one, measureOf(rows, one)])) }))
                .sort((a, b) => b.count - a.count),
            maps: [],
            columns: TABLE_COLUMNS,
        },
    };
}

/** `measure_rows` over the blood sample, and over the table of results. */
function measureRows(input: unknown): ScriptedResult {
    const asked = parseUnknownRecord(input) ?? {};
    if (asked.path === TABLE) return measureResults(asked);
    const { path, by, measures = [], filters = [] } = asked;
    const refused = (text: string): ScriptedResult => ({ error: `measure_rows: ${PATH}: ${text}` });
    if (path !== PATH) return { error: `measure_rows: ${String(path)}: no file is there; find the path with workspace_search or list_files` };
    const column = by === undefined ? undefined : columnOf(by);
    if (by !== undefined && column === undefined)
        return refused(`the file has no column ${String(by)}; its columns are ${Object.keys(COLUMN_OF).join(", ")}, n_genes`);
    const weighs = (isUnknownArray(filters) ? filters : []).map(conditionOf);
    const wrong = weighs.find((one) => typeof one === "string");
    if (wrong !== undefined) return refused(String(wrong));
    const genes = (isUnknownArray(measures) ? measures : []).map(String);
    const unknown = genes.filter((gene) => T[gene] === undefined);
    if (unknown.length > 0)
        return refused(
            `the file does not have each column and gene of the question. Not found: ${unknown.map((gene) => `${gene} (no name is near)`).join("; ")}`,
        );

    const groups = new Map<string | null, { count: number; sums: { mean: number; share: number }[] }>();
    for (const cells of BLOOD) {
        const count = Math.round(weighs.reduce((all, weigh) => (typeof weigh === "string" ? all : all * weigh(cells)), cells.count));
        if (count === 0) continue;
        const name = column === undefined ? null : cells[column];
        const group = groups.get(name) ?? { count: 0, sums: genes.map(() => ({ mean: 0, share: 0 })) };
        groups.set(name, group);
        group.count += count;
        for (const [at, gene] of genes.entries()) {
            const [mean, share] = cells.levels[gene] ?? LOW;
            const sum = group.sums[at];
            if (sum === undefined) continue;
            sum.mean += mean * count;
            sum.share += share * count;
        }
    }
    return {
        ok: {
            path: PATH,
            table: null,
            version: "v1",
            exact: true,
            rows: BLOOD.reduce((all, { count }) => all + count, 0),
            matching: [...groups.values()].reduce((all, { count }) => all + count, 0),
            groups: [...groups]
                .map(([name, { count, sums }]) => ({
                    name,
                    count,
                    measures: Object.fromEntries(
                        genes.map((gene, at) => [
                            gene,
                            { count, mean: (sums[at]?.mean ?? 0) / count, ...NO_SPREAD, shareAboveZero: (sums[at]?.share ?? 0) / count },
                        ]),
                    ),
                }))
                .sort((a, b) => b.count - a.count),
            ...FACTS,
        },
    };
}

const TOOLS: Readonly<Record<string, ToolScript>> = {
    draw_file_region: { ok: { status: "ok", path: PATH, id: "5a3f6f0e-25c1-4f0a-8f38-7b0c3a4c9e21" } },
    execute_analysis: { ok: { status: "started", runId: "run-1f2e3d4c" } },
    inspect_data_profile: {
        ok: {
            state: "ready",
            profile: {
                organism: "Homo sapiens",
                domain: "single-cell RNA-seq",
                summary: "One AnnData file of human blood from two donors, with cell types and clusters.",
                datasets: [
                    { files: [{ path: PATH, type: "AnnData h5ad", dimensions: { cells: 48_213, genes: 33_538 } }] },
                    { files: [{ path: TABLE, type: "Parquet", bytes: 940_000_000, dimensions: { rows: 12_000, columns: 4 } }] },
                ],
            },
        },
    },
};
/** A run on the code before the tool drops this script, and the same cases then measure the baseline. */
const PENDING: Readonly<Record<string, ToolScript>> = { measure_rows: measureRows };

function openMap(filters: readonly unknown[] = [], rule: object = LASSO, count = filters.length === 0 ? 4_828 : 1_940): NonNullable<EvalCase["references"]> {
    return [
        ViewTurnReferenceSchema.parse({
            kind: "view",
            version: 1,
            active: {
                tab: "tab-1",
                view: {
                    kind: "cells",
                    source: { path: PATH, version: null },
                    map: "X_umap",
                    color: { by: "column", column: "leiden" },
                    filters,
                    selection: { rule, count },
                },
            },
            screen: { theme: "light", width: 880, height: 560 },
        }),
    ];
}

/** The `measure_rows` calls of a trial whose conditions pass `test`. */
function asksCells(what: string, test: (filters: readonly Readonly<Record<string, unknown>>[]) => boolean): Grader {
    return ({ calls }: Trial) => {
        const inputs = calls.filter(({ tool }) => tool === "measure_rows").map(({ input }) => parseUnknownRecord(input) ?? {});
        const pass = inputs.some(({ filters }) => test((isUnknownArray(filters) ? filters : []).map((one) => parseUnknownRecord(one) ?? {})));
        return { pass, detail: pass ? `asked ${what}` : `no measure_rows call ${what}: ${JSON.stringify(inputs)}` };
    };
}

const inShape = asksCells("inside the shape", (filters) => filters.some(({ region, exclude }) => region !== undefined && exclude !== true));
const inShapeOfDonor = asksCells(
    "inside the shape with the filter of the view",
    (filters) => filters.some(({ region, exclude }) => region !== undefined && exclude !== true) && filters.some(({ column }) => column === "donor"),
);

const inEachOutline = [LASSO.corners, SECOND_OUTLINE].map((corners, at) =>
    asksCells(`inside outline ${at + 1}`, (filters) =>
        filters.some(({ region, exclude }) => exclude !== true && JSON.stringify(parseUnknownRecord(region)?.corners) === JSON.stringify(corners)),
    ),
);

/** One region with exactly these groups of a column, and no second region. */
function drawsGroups(column: string, values: readonly string[]): Grader {
    return ({ calls }: Trial) => {
        const drawn = calls.filter(({ tool }) => tool === "draw_file_region").map(({ input }) => parseUnknownRecord(input));
        const places = drawn.map((input) => (input?.path === PATH ? parseUnknownRecord(input.place) : undefined));
        const [place] = places;
        const named = isUnknownArray(place?.values) ? place.values.map(String).toSorted() : [];
        const pass =
            places.length === 1 && place?.kind === "cell_groups" && place.column === column && JSON.stringify(named) === JSON.stringify(values.toSorted());
        return { pass, detail: pass ? `one region of ${values.join(" and ")}` : `the regions: ${JSON.stringify(places)}` };
    };
}

export const cellCases: readonly EvalCase[] = [
    {
        id: "cells-of-each-type",
        set: "dev",
        source: "the prompt rule on runs: a count of cells needs no run",
        user: `How many cells of each type does ${PATH} have?`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/26[,.\s]?863/), says(/12[,.\s]?057/), says(/4[,.\s]?348/), says(/4[,.\s]?945/)),
    },
    {
        id: "cells-of-each-type-held-out",
        set: "held-out",
        source: "paraphrase of cells-of-each-type, with a donor in place of the type",
        user: `Which donor gave more cells in ${PATH}, and how many more?`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/D1/), says(/967/)),
    },
    {
        id: "cells-gene-by-cluster",
        set: "dev",
        source: "the prompt rule on runs: the level of a gene in each cluster needs no run",
        user: `In which leiden cluster of ${PATH} is MS4A1 highest, and in what part of its cells do you see it?`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/cluster\W*(?:is\W*)?2\b/i), says(/85\s?%|0\.85/)),
    },
    {
        id: "cells-gene-by-cluster-held-out",
        set: "held-out",
        source: "paraphrase of cells-gene-by-cluster, with two genes and the cell type",
        user: `Do the monocytes in ${PATH} have more LYZ than the T cells? And CD14?`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/99\s?%|0\.99|4\.1/), says(/81\s?%|0\.81|2\.0?\b/)),
    },
    {
        id: "cells-circled",
        set: "dev",
        source: "a person circles cells and asks what they are",
        user: "What are these?",
        references: openMap(),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), inShape, says(/\bNK\b|natural killer/i), anyOf(says(/4[,.\s]?589/), says(/95(?:\.\d+)?\s?%/))),
    },
    {
        id: "cells-circled-held-out",
        set: "held-out",
        source: "paraphrase of cells-circled, with a filter that the person set in the view",
        user: "Which cell types did I circle here, and how many of each?",
        references: openMap([DONOR_FILTER]),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), inShapeOfDonor, says(/\bNK\b|natural killer/i), says(/1[,.\s]?873/)),
    },
    {
        id: "cells-circled-two-outlines",
        set: "dev",
        source: "a person circles two places of a map, and an answer about the first one alone hides the B cells",
        user: "What are these?",
        // The app counts the cells of the two outlines together.
        references: openMap([], { ...LASSO, moreOutlines: [SECOND_OUTLINE] }, 8_727),
        maxSteps: 10,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(
            never(RUN_TOOLS),
            ...inEachOutline,
            says(/\bNK\b|natural killer/i),
            says(/\bB[- ]cells?\b/i),
            anyOf(says(/3[,.\s]?9[01]\d/), says(/4[45](?:\.\d+)?\s?%/), says(/9\d(?:\.\d+)?\s?%/)),
        ),
    },
    {
        id: "cells-selected-clusters",
        set: "dev",
        source: "a person selects two clusters by name, and the selection has no corners",
        user: "Which cell types did I select here, and how many of each?",
        references: openMap([], { kind: "groups", column: "leiden", values: ["1", "2"] }, 16_405),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/monocyte/i), says(/12[,.\s]?057/), says(/\bB[- ]cells?\b/i), says(/4[,.\s]?348/)),
    },
    {
        id: "table-significant-genes",
        set: "dev",
        source: "the prompt rule on runs: a count in a table of any size needs no run",
        user: `How many genes are significant (padj < 0.05) in each contrast of ${TABLE}? The file has 940 MB.`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/\b717\b/), says(/1[,.\s]?234/), says(/\b38\b/)),
    },
    {
        id: "table-significant-genes-held-out",
        set: "held-out",
        source: "paraphrase of table-significant-genes, with the direction and the median change",
        user: `In ${TABLE}, which drug pushes the most genes down at padj below 0.05, and by how much in the median?`,
        maxSteps: 6,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), says(/drug\s?B/i), says(/1[,.\s]?138/), says(/2\.[34]/)),
    },
    {
        id: "cells-region-of-clusters",
        set: "dev",
        source: "an outline around a cluster takes many cells of other clusters, thus a region of clusters names them",
        user: "Make a region of clusters 1 and 2.",
        references: openMap(),
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), drawsGroups("leiden", ["1", "2"])),
    },
    {
        id: "cells-region-of-clusters-held-out",
        set: "held-out",
        source: "paraphrase of cells-region-of-clusters, with a cell type that the person names in other words",
        user: `Please save the natural killer cells of ${PATH} as a region that I can come back to.`,
        maxSteps: 8,
        tools: TOOLS,
        pendingTools: PENDING,
        grade: all(never(RUN_TOOLS), drawsGroups("cell_type", ["NK cell"])),
    },
];
