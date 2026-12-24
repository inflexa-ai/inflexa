/**
 * The view of a table for `draw_chart`: the code of the report draws its chart from the rows that the view shows.
 *
 * The option of a figure names renderers, and the chart runtime draws nothing and reports nothing for a name that it
 * does not know. Thus the card of a view is a complete picture, with the option beside it for a client that has the
 * renderers.
 */

import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import { PresentationFigureSchema } from "../../contracts/schemas/chat-parts.js";
import { ViewSchema, type ViewOf } from "../../contracts/view.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import type { DrawView } from "../../report-render/picture.js";
import type { ViewFiles } from "../../report-render/view-card.js";
import { ViewFactsSchema, type ViewFacts } from "../../report-render/view-facts.js";
import type { ViewFile } from "../../workspace/decode-tasks.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { readTableFile, TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES, tableRefusal } from "../script/file-tools.js";

/** The largest markup that each client shows. */
const MARKUP_MAX_BYTES = 1024 * 1024;

const TOO_LARGE = "nothing was drawn, and you did not see a picture; make a smaller table with a run, or name fewer columns";

export const [tableView] = ViewSchema.options;

/** The card of a drawn view, as `draw_chart` keeps it: the picture that the agent saw, and the option of it. */
export const viewCardSchema = z.object({ title: z.string().optional(), markup: z.string(), figure: PresentationFigureSchema.optional() });
export type ViewCard = z.infer<typeof viewCardSchema>;

export type DrawnView = { readonly card: ViewCard; readonly png: Uint8Array; readonly facts: ViewFacts };

const CardAnswerSchema = z.object({ card: z.string(), png: z.instanceof(Uint8Array), facts: ViewFactsSchema });

/** The worker parses the bytes of a file, thus the host reads its answer as data from outside. */
const drawnViewOf = Result.fromThrowable(
    (answer: unknown): DrawnView => {
        const { card, png, facts } = CardAnswerSchema.parse(answer);
        return { card: parseJsonAs(card, viewCardSchema), png, facts };
    },
    () => "the picture did not draw, because the worker gave an answer in another form",
);

const OVER_BYTES = `the table and the trees of the view hold more than ${String(TABLE_READ_CAP_BYTES / (1024 * 1024))} MiB together; ${TOO_LARGE}`;

/** Draw the chart of a view from its files. The error is a sentence for the agent. */
export async function drawView(
    { chart, ...rest }: ViewOf<"table">,
    title: string | undefined,
    deps: { readonly workspaceFs: WorkspaceFilesystem; readonly session: AgentSession; readonly draw: DrawView; readonly signal: AbortSignal | undefined },
): Promise<Result<DrawnView, string>> {
    if (chart === null) return err("the view names no chart, because the app picked one from the columns; give `chart` with its type and its columns");
    const view = { ...rest, chart };
    const trees = chart.type === "heatmap" ? chart.trees : undefined;
    const read = (path: string): Promise<Result<ViewFile, string>> =>
        readTableFile({ workspaceFs: deps.workspaceFs, session: deps.session, path, tooLarge: TOO_LARGE });

    const readFiles = async (): Promise<Result<ViewFiles<ViewFile>, string>> => {
        const table = await read(view.source.path);
        if (table.isErr()) return err(table.error);
        const files: { x?: ViewFile; y?: ViewFile } = {};
        let held = table.value.bytes.byteLength;
        for (const axis of ["x", "y"] as const) {
            const tree = trees?.[axis];
            if (tree === undefined) continue;
            const file = await read(tree.dataPath);
            if (file.isErr()) return err(file.error);
            held += file.value.bytes.byteLength;
            if (held > TABLE_READ_CAP_BYTES) return err(OVER_BYTES);
            files[axis] = file.value;
        }
        return ok({ table: table.value, trees: files });
    };

    const limits = { markupBytes: MARKUP_MAX_BYTES, cardChars: TOOL_OUTPUT_KEEP_MAX };
    const budget = { bytes: TABLE_READ_CAP_BYTES, cells: TABLE_CELL_BUDGET };
    const drawn = await deps.draw({ title, view, limits, budget }, readFiles, deps.signal);
    return drawn.andThen((answer) => {
        switch (answer.kind) {
            case "card":
                return drawnViewOf(answer);
            case "unreadable":
                return err(answer.detail);
            case "file":
                return err(tableRefusal({ path: answer.path, entry: answer.entry, tooLarge: TOO_LARGE }, answer.refusal));
            case "over_bytes":
                return err(OVER_BYTES);
            case "over_cells":
                return err(
                    `the table and the trees of the view hold ${String(answer.cells)} cells in the used columns, over the limit of ${String(TABLE_CELL_BUDGET)} cells; ${TOO_LARGE}`,
                );
            default: {
                const unhandled: never = answer;
                throw new Error(`unhandled card of a view: ${JSON.stringify(unhandled)}`);
            }
        }
    });
}
