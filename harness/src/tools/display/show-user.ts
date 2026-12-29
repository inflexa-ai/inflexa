/**
 * showUser tool — emits agent-synthesized content as a UI stream event.
 *
 * For content the agent is INVENTING — charts, markdown, code snippets,
 * SVG diagrams, tables — or LOOKED UP and holds as a reference that exists in
 * no artifact: a `structure` names an AlphaFold DB model file by URL, and the
 * host fetches the coordinates at render time. Content is serialized inline
 * (bytes on the wire); a structure card carries only the normalized reference.
 *
 * The presentation `id` is derived deterministically from the content, so
 * an identical re-emission carries the same id — duplicate suppression is a
 * downstream reconciliation concern of the emit pipeline, not a
 * per-request `Set` smuggled through an ambient context bag.
 *
 * A chart is one that `draw_chart` drew (`draw-chart.ts`), and the input names it by its id. Thus no chart reaches the
 * person before the agent had its picture.
 *
 * For stored plans, use `show_plan`. For existing files, use `show_file`.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { canReadView, NOT_IN_THE_OPEN_TAB, personGotFrom, readOpenView, shownTab, type PersonGot } from "../../app/open-view.js";
import { analysisScopeOf } from "../../auth/types.js";
import type { LiveView } from "../../contracts/view.js";
import type { ToolOutputStore } from "../../loop/tool-output.js";
import { buildPresentationCardData, liveViewOf, type PresentationCardData } from "../../memory/card-builders.js";
import type { ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { readDrawnChart, type DrawnChart } from "./draw-chart.js";

type ShowUserOutput =
    | { shown: false; reason: "chart_not_drawn" | "chart_has_no_view" | "invalid_source" }
    | ({ shown: false } & typeof NOT_IN_THE_OPEN_TAB)
    | { id: string; personGot: PersonGot | "the content, in the chat" };

/** The kinds that each client writes into the chat as they are. */
export const INLINE_KINDS: ReadonlySet<string> = new Set(["markdown", "code", "table"]);

// Flat object schema — Anthropic requires top-level "type": "object" in tool
// input_schema. A z.discriminatedUnion produces a top-level "oneOf" without
// "type", which the API rejects. Variant-specific fields are optional; the
// LLM picks the right ones based on `kind`.
const ShowUserInputSchema = z.object({
    kind: z.enum(["echart", "markdown", "code", "svg", "table", "structure"]).describe("The type of content to display"),
    title: z.string().optional().describe("Card heading rendered above the content. A chart keeps the title of its drawing."),
    chartId: z.string().optional().describe("kind=echart only: the `chartId` that `draw_chart` gave for the chart that you looked at."),
    tab: z
        .enum(["new", "open"])
        .optional()
        .describe(
            "kind=echart only, for a chart that you drew from a `view`. `new` is for the one chart that is your answer. `open` changes the chart that the person has open, only when they ask for that. Absent: the card links to the live chart.",
        ),
    body: z.string().optional().describe("Markdown content to render (kind=markdown)"),
    code: z.string().optional().describe("Code content (kind=code)"),
    language: z.string().optional().describe("Language identifier, e.g. r, python, bash (kind=code)"),
    markup: z.string().optional().describe("SVG markup string (kind=svg)"),
    headers: z.array(z.string()).optional().describe("Column headers (kind=table)"),
    rows: z.array(z.array(z.string())).optional().describe("Row data as array of string arrays (kind=table)"),
    caption: z.string().optional().describe("Caption (kind=table)"),
    url: z
        .string()
        .optional()
        .describe(
            "kind=structure only: the `pdbUrl` or `cifUrl` that `alphafold_prediction` returned, verbatim. Only an AlphaFold DB model-file URL is accepted; any other URL is refused as `invalid_source`. The chat fetches the coordinates when the user views the card and renders an interactive 3-D view colored by pLDDT — never read, download, or paste the file to show it.",
        ),
});

function figureCard({ view, ...figure }: Extract<DrawnChart, { markup: string }>, tab: LiveView["tab"], callId: string): PresentationCardData | null {
    return buildPresentationCardData({ kind: "svg", ...figure }, { liveView: liveViewOf(view, view.source.path, tab), callId });
}

export function createShowUserTool({
    toolOutputStore,
    readAccess,
}: {
    readonly toolOutputStore: ToolOutputStore;
    readonly readAccess: Pick<ReadAccess, "allows">;
}): Tool<z.infer<typeof ShowUserInputSchema>, ShowUserOutput> {
    return defineTool({
        id: "show_user",
        description:
            "Display content you composed or looked up that exists in no artifact — a chart that you drew with `draw_chart` and looked at, a code snippet you are " +
            "proposing, an SVG diagram, a table you built, or a 3-D protein structure from AlphaFold DB " +
            "(kind=structure, by the URL `alphafold_prediction` returned). The content is inlined on the wire. " +
            "Pick this tool by what you are referencing, not by how the output looks: " +
            "Not for an existing file: reference it with `show_file` (images, CSVs, PDFs, notebooks) instead of pasting its bytes. " +
            "Your prose goes into the reply, not into a card. " +
            "Not for a stored plan: use `show_plan`. " +
            "Markdown image syntax that points at a workspace file (`![](runs/.../volcano.png)`) renders as a broken image, " +
            "because the chat UI cannot resolve workspace-relative paths. " +
            "One card per call, rendered in call order; an identical repeat call resolves to the same card, so compose the " +
            "finished content before calling rather than re-rendering a draft.",
        inputSchema: ShowUserInputSchema,
        view: "none",
        describeCall: ({ kind, title }) => (title === undefined || kind === "echart" ? kind : `${kind}: ${title}`),
        execute: async (input, ctx): Promise<Result<ShowUserOutput, ToolError>> => {
            const { analysisId } = analysisScopeOf(ctx.session.scope);
            const chart = input.kind === "echart" && input.chartId ? await readDrawnChart(toolOutputStore, analysisId, input.chartId) : undefined;
            if (input.kind === "echart" && chart === undefined) return ok({ shown: false as const, reason: "chart_not_drawn" as const });

            // The builder refuses a structure whose `url` the source grammar does not admit: an expected outcome that the
            // model corrects with the URL that the lookup tool returned.
            const { tab: asked, ...content } = input;
            const tab = shownTab(asked, ctx.messages);
            const drawn = chart !== undefined && "markup" in chart ? chart : undefined;
            // Each person of the analysis can name a kept chart, and the rights of the person can change after the drawing.
            if (drawn !== undefined && !(await canReadView({ readAccess, session: ctx.session }, drawn.view))) {
                return ok({ shown: false as const, reason: "chart_not_drawn" as const });
            }
            if (tab !== null && drawn === undefined) return ok({ shown: false as const, reason: "chart_has_no_view" as const });
            if (tab === "open") {
                const open = await readOpenView(readAccess, ctx);
                const isShown = open?.kind === "table" && open.source.path === drawn?.view.source.path;
                if (!isShown) return ok({ shown: false as const, ...NOT_IN_THE_OPEN_TAB });
            }
            const card =
                drawn === undefined
                    ? buildPresentationCardData(chart === undefined ? content : { kind: "echart", ...chart })
                    : figureCard(drawn, tab, ctx.invocationId);
            if (card === null) return ok({ shown: false as const, reason: "invalid_source" as const });

            await ctx.emit({
                type: "data-presentation",
                source: ctx.session.provenance,
                data: card,
            });

            return ok({ id: card.id, personGot: INLINE_KINDS.has(input.kind) ? "the content, in the chat" : personGotFrom(tab) });
        },
    });
}
