import { afterAll, expect, setDefaultTimeout } from "bun:test";
import { mkdtempSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelMessage } from "ai";

import type { PresentationPart } from "../../../contracts/chat-parts.js";
import { PresentationPartSchema } from "../../../contracts/schemas/chat-parts.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import type { ChartRow } from "../../../report-render/chart.js";
import { resolveReportAssetFromInstallation } from "../../../report-render/asset-lookup.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolResultImages } from "../../define-tool.js";
import { FileViewSchema, type ViewOf } from "../../../contracts/view.js";
import type { drawView } from "../draw-view.js";
import { createShowTool, type ShowOutput } from "../show.js";
import type { ViewFacts } from "../../../report-render/view-facts.js";
import type { PlanRowQuerier } from "../../../state/plans.js";
import type { FigureCase } from "../__fixtures__/figures.js";

const NO_PLANS: PlanRowQuerier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };

export function tableView(view: ViewText): ViewOf<"table"> {
    const parsed = FileViewSchema.parse(view);
    if (parsed.kind !== "table") throw new Error("the test needs a table");
    return parsed;
}

export function csvOf(rows: readonly ChartRow[]): string {
    const columns = Object.keys(rows[0] ?? {});
    return [columns, ...rows.map((row) => columns.map((column) => row[column]))].map((cells) => cells.join(",")).join("\n");
}

export type ViewText = { readonly kind: string; readonly source: { readonly path: string }; readonly [member: string]: unknown };
/** The view as the agent names it: with the path in place of the source. */
export const calledOf = ({ kind, source, ...members }: ViewText): Record<string, unknown> => ({ kind, path: source.path, ...members });

/** The view of one file, with what a test adds to it. */
export function viewOf(path: string, chart: unknown, more: Readonly<Record<string, unknown>> = {}): ViewText {
    return { kind: "table", source: { path }, chart, ...more };
}

export function heatmapRows(genes: number, samples: number): ChartRow[] {
    return Array.from({ length: genes * samples }, (_, i) => ({
        gene: `GENE${String(Math.floor(i / samples))}`,
        sample: `S${String(i % samples)}`,
        z: Number((Math.sin(i * 12.9898) * 3).toFixed(3)),
    }));
}

export const VOLCANO = { type: "volcano", x: "effect", y: "padj", label: "gene" } as const;
export const GENE_ROWS = [
    { gene: "UP1", effect: 3, padj: 0.001 },
    { gene: "UP2", effect: 2, padj: 0.01 },
    { gene: "UP3", effect: 4, padj: 0.0001 },
    { gene: "DOWN1", effect: -3, padj: 0.002 },
    { gene: "DOWN2", effect: -2, padj: 0.02 },
    { gene: "FLAT1", effect: 0.1, padj: 0.9 },
    { gene: "FLAT2", effect: 0.2, padj: 0.8 },
    { gene: "FLAT3", effect: 3, padj: 0.7 },
    { gene: "FLAT4", effect: -0.1, padj: 0.001 },
    { gene: "FLAT5", effect: 0, padj: 1 },
    { gene: "MITO", effect: 5, padj: 0.0001 },
];

export const HEATMAP = { type: "heatmap", x: "sample", y: "gene", value: "z" } as const;

export function paddedCsv(rows: readonly ChartRow[], bytes: number): string {
    const [header = "", ...lines] = csvOf(rows).split("\n");
    const padding = bytes - [`${header},pad`, ...lines.map((line) => `${line},`)].join("\n").length;
    const each = Math.floor(padding / lines.length);
    return [`${header},pad`, ...lines.map((line, index) => `${line},${"p".repeat(index === 0 ? padding - each * (lines.length - 1) : each)}`)].join("\n");
}

export const MIB = 1024 * 1024;

export const LESS = "nothing was drawn, and you did not see a picture; add a filter, keep the top rows in a smaller table, or show the table itself";

/** The columns hold the row, its half and its quarter, a group of two, and a number. */
export const manyRows = (count: number, nameChars = 0): string =>
    csvOf(
        Array.from({ length: count }, (_, i) => ({
            name: `N${String(i)}`.padEnd(nameChars, "x"),
            pair: `P${String(Math.floor(i / 2))}`.padEnd(nameChars, "x"),
            arm: i % 2 === 0 ? "a" : "b",
            place: i,
            from: (i % 2) * 10,
            to: (i % 2) * 10 + 8,
            value: 1 + ((i * 7919) % 997) / 100,
            low: 0,
            high: 12,
        })),
    );

type Drawn = { readonly title: string | undefined; readonly facts: ViewFacts } & Omit<Extract<PresentationPart["content"], { kind: "svg" }>, "kind">;

type DrawTools = {
    readonly files: Pick<Parameters<typeof drawView>[2], "workspaceFs" | "session">;
    readonly emitted: ReturnType<typeof makeToolContext>["emitted"];
    readonly draw: (view: ViewText, title?: string, messages?: readonly ModelMessage[]) => Promise<ShowOutput>;
};
/** The folder of the drawings of one test file, with the tools over it. */
export function drawingFolder(): {
    readonly root: string;
    readonly tools: () => DrawTools;
    readonly refusalOf: (view: ViewText) => Promise<string>;
    readonly drawnCard: (view: ViewText, title?: string, messages?: readonly ModelMessage[]) => Promise<Drawn>;
    readonly writeCase: (figure: FigureCase) => Promise<void>;
} {
    // The product stops a drawing after 50 s, thus a slow machine must not fail a drawing that the product permits.
    setDefaultTimeout(60_000);
    const root = mkdtempSync(join(tmpdir(), "draw-view-"));
    afterAll(async () => {
        await rm(root, { recursive: true, force: true });
    });

    function tools(): DrawTools {
        const { ctx: base, emitted } = makeToolContext();
        const ctx = { ...base, session: makeSession({ scope: { kind: "analysis", analysisId: "analysis-a", projectId: "p1", threadId: "t1" } }) };
        const workspaceFs = createWorkspaceFilesystem(
            diskReads({ resolveWorkspaceRoot: () => Promise.resolve(root), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }),
        );
        const show = createShowTool({ pool: NO_PLANS, workspaceFs, resolveAsset: resolveReportAssetFromInstallation });
        return {
            files: { workspaceFs, session: ctx.session },
            emitted,
            draw: async (view: ViewText, title?: string, messages: readonly ModelMessage[] = []) =>
                (await show.execute(show.inputSchema.parse({ views: [{ view: calledOf(view), title }] }), { ...ctx, messages }))._unsafeUnwrap(),
        };
    }

    async function refusalOf(view: ViewText): Promise<string> {
        const result = await tools().draw(view);
        if (result.shown) throw new Error("the view drew");
        return result.reason;
    }

    async function drawnCard(view: ViewText, title?: string, messages?: readonly ModelMessage[]): Promise<Drawn> {
        const { draw, emitted } = tools();
        const result = await draw(view, title, messages);
        if (!result.shown) throw new Error(`the view did not draw: ${result.reason}`);
        const facts = result.views?.[0]?.facts;
        if (facts === undefined) throw new Error("a drawn view has no facts");
        expect(readToolResultImages(result).map(({ mediaType }) => mediaType)).toEqual(["image/png"]);
        const part = PresentationPartSchema.parse({ type: "data-presentation", ...parseUnknownRecord(parseUnknownRecord(emitted.at(-1))?.data) });
        if (part.content.kind !== "svg") throw new Error(`the card has the kind ${part.content.kind}`);
        const { kind: _kind, ...content } = part.content;
        return { title: part.title, ...content, facts };
    }

    async function writeCase({ files }: FigureCase): Promise<void> {
        for (const [name, rows] of Object.entries(files)) await writeFile(join(root, name), csvOf(rows));
    }

    return { root, tools, refusalOf, drawnCard, writeCase };
}
