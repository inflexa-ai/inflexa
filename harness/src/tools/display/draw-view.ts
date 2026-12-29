/**
 * The view of a table for `draw_chart`: the code of the report draws its chart from the rows that the view shows.
 *
 * The option of a figure names renderers, and the chart runtime draws nothing and reports nothing for a name that it
 * does not know. Thus the card of a view is a complete picture, with the option beside it for a client that has the
 * renderers.
 */

import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import { pathsOfView } from "../../app/turn-references.js";
import type { AgentSession } from "../../auth/types.js";
import { PresentationFigureSchema } from "../../contracts/schemas/chat-parts.js";
import { ViewSchema, type ViewOf } from "../../contracts/view.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import type { DrawView } from "../../report-render/picture.js";
import type { ViewFiles } from "../../report-render/view-card.js";
import { chartParts } from "../../report-render/view-rows.js";
import { count, shortText, ViewFactsSchema, type ViewFacts } from "../../report-render/view-facts.js";
import type { HostTaskAnswer, ViewCardTask, ViewFile } from "../../workspace/decode-tasks.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import { isSafeId, RUNS_ROOT, SYNTHESIS_STEP_ID } from "../../workspace/paths.js";
import { below, parseReadPath } from "../../workspace/read-access.js";
import { archiveKindOf, gzipEntryName } from "../script/archive.js";
import { readTableFile, TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES, tableRefusal } from "../script/file-tools.js";

/** The largest markup that each client shows. */
const MARKUP_MAX_BYTES = 1024 * 1024;

const TOO_LARGE = "nothing was drawn, and you did not see a picture; make a smaller table with a run, or name fewer columns";

export const [tableView] = ViewSchema.options;

/** The card of a drawn view, as `draw_chart` keeps it: the picture that the agent saw, and the option of it. */
export const viewCardSchema = z.object({ title: z.string().optional(), markup: z.string(), figure: PresentationFigureSchema.optional() });
export type ViewCard = z.infer<typeof viewCardSchema>;

export type DrawnView = { readonly card: ViewCard; readonly png: Uint8Array; readonly facts: ViewFacts };

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const isPng = (bytes: Uint8Array): boolean => PNG_SIGNATURE.equals(bytes.subarray(0, PNG_SIGNATURE.length));

const MAX_REASON_CHARS = 1_000;
const MAX_REASON_COLUMNS = 200;
/** A reason can hold two lists of columns, and both must fit under `TOOL_RESULT_CAP`. */
const MAX_COLUMN_LIST_CHARS = 12_000;

const reasonText = z.string().transform((text) => shortText(text, MAX_REASON_CHARS));
const columnNames = z.array(z.string()).transform((names) => {
    const shown: string[] = [];
    let chars = 0;
    for (const name of names.slice(0, MAX_REASON_COLUMNS)) {
        const text = shortText(name);
        chars += text.length + 2;
        if (chars > MAX_COLUMN_LIST_CHARS) break;
        shown.push(text);
    }
    return names.length > shown.length ? [...shown, `and ${String(names.length - shown.length)} more`] : shown;
});
const tableRefusalSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("entry"),
        refusal: z.discriminatedUnion("kind", [
            z.object({ kind: z.literal("not_found") }),
            z.object({ kind: z.literal("too_large"), bytes: count.optional() }).transform(({ kind, bytes }) => ({ kind, bytes })),
            z.object({ kind: z.literal("unparsable"), detail: reasonText }),
        ]),
    }),
    z.object({ kind: z.literal("unparsable") }),
    z.object({ kind: z.literal("missing_columns"), missing: columnNames, columns: columnNames }),
    z.object({ kind: z.literal("over_budget"), cells: count, budget: count, columns: columnNames, totalRows: count }),
]);

/** The worker parses the bytes of a file, thus the host reads each answer of it as data from outside. */
const viewAnswerSchema = z.discriminatedUnion("kind", [
    z.object({
        kind: z.literal("card"),
        card: z.string().max(TOOL_OUTPUT_KEEP_MAX),
        png: z.instanceof(Uint8Array).refine(isPng),
        facts: ViewFactsSchema,
    }),
    z.object({ kind: z.literal("unreadable"), detail: reasonText }),
    z.object({ kind: z.literal("file"), path: z.string(), refusal: tableRefusalSchema }),
    z.object({ kind: z.literal("over_bytes") }),
    z.object({ kind: z.literal("over_cells"), cells: count }),
]);

/** The store gets the text of the parsed card, and a number such as `1e20` is longer there. */
const boundedCardSchema = viewCardSchema.refine(
    (card) => Buffer.byteLength(card.markup) <= MARKUP_MAX_BYTES && JSON.stringify(card).length <= TOOL_OUTPUT_KEEP_MAX,
);

const OTHER_FORM = "the picture did not draw, because the worker gave an answer in another form";
const readAnswer = Result.fromThrowable(
    (answer: HostTaskAnswer<ViewCardTask>) => viewAnswerSchema.parse(answer),
    () => OTHER_FORM,
);
const readCard = Result.fromThrowable(
    (card: string) => parseJsonAs(card, boundedCardSchema),
    () => OTHER_FORM,
);

/** The host names the file inside a compressed one from its path, because a view reads no other compressed file. */
const gzipEntryOf = (path: string): string | undefined => (archiveKindOf(path) === "gzip" ? gzipEntryName(path) : undefined);

const SHARED_BYTES = `the files of the view hold at most ${String(TABLE_READ_CAP_BYTES / (1024 * 1024))} MiB together; ${TOO_LARGE}`;

/** Whether a path names a file of a step of a run, in the own analysis or in another one. Only a step writes there. */
function isStepFile(path: string): boolean {
    const parsed = parseReadPath(path);
    const inTree = parsed.kind === "relative" ? below(parsed.path) : parsed.kind === "tree" ? below(parsed.rest) : undefined;
    const [root, runId, stepId, ...file] = inTree?.split("/") ?? [];
    if (root !== RUNS_ROOT || runId === undefined || stepId === undefined || file.length === 0) return false;
    return isSafeId(runId) && isSafeId(stepId) && stepId !== SYNTHESIS_STEP_ID;
}

/** The view with the canonical path of each file, as an app names them. The error is a sentence for the agent. */
export async function canonicalView(
    view: ViewOf<"table">,
    { workspaceFs, session }: { readonly workspaceFs: WorkspaceFilesystem; readonly session: AgentSession },
): Promise<Result<ViewOf<"table">, string>> {
    const paths = pathsOfView(view);
    const decisions = unwrapOrThrow(await workspaceFs.readAccess.allows(session, paths));
    const canonicalOf = new Map(paths.flatMap((path, index) => (decisions[index]?.kind === "ok" ? [[path, decisions[index].canonical] as const] : [])));
    if (paths.some((path) => !canonicalOf.has(path))) return err("the person cannot read a file of the view");
    const at = (path: string): string => canonicalOf.get(path) ?? path;
    const ofFile = <File extends { readonly dataPath: string }>(file: File | undefined): File | undefined => file && { ...file, dataPath: at(file.dataPath) };
    const { chart } = view;
    const placed = { ...view, source: { path: at(view.source.path), version: null } };
    if (chart?.type === "heatmap" && chart.trees !== undefined) {
        return ok({ ...placed, chart: { ...chart, trees: { x: ofFile(chart.trees.x), y: ofFile(chart.trees.y) } } });
    }
    if (chart?.type === "bar") return ok({ ...placed, chart: { ...chart, tests: ofFile(chart.tests) } });
    if (chart?.type === "box") return ok({ ...placed, chart: { ...chart, tests: ofFile(chart.tests) } });
    if (chart?.type === "lollipop") return ok({ ...placed, chart: { ...chart, track: ofFile(chart.track) } });
    if (chart?.type === "locuszoom") return ok({ ...placed, chart: { ...chart, track: ofFile(chart.track) } });
    return ok(placed);
}

/** Draw the chart of a view from its files. The error is a sentence for the agent. */
export async function drawView(
    { chart, ...rest }: ViewOf<"table">,
    title: string | undefined,
    deps: { readonly workspaceFs: WorkspaceFilesystem; readonly session: AgentSession; readonly draw: DrawView; readonly signal: AbortSignal | undefined },
): Promise<Result<DrawnView, string>> {
    if (chart === null) return err("the view names no chart, because the app picked one from the columns; give `chart` with its type and its columns");
    const view = { ...rest, chart };
    const { trees, tests, track } = chartParts(chart);
    if (tests !== undefined && !isStepFile(tests.dataPath)) {
        return err(
            "the `tests` of a chart come from a run: `dataPath` is a file of a step of a run, for example `runs/run-abc/step-2/output/tests.csv`; nothing was drawn",
        );
    }
    const read = (path: string, maxBytes: number, tooLarge: string): Promise<Result<ViewFile, string>> =>
        readTableFile({ workspaceFs: deps.workspaceFs, session: deps.session, path, maxBytes, tooLarge });

    const readFiles = async (): Promise<Result<ViewFiles<ViewFile>, string>> => {
        const table = await read(view.source.path, TABLE_READ_CAP_BYTES, TOO_LARGE);
        if (table.isErr()) return err(table.error);
        const files: { x?: ViewFile; y?: ViewFile } = {};
        let rest = TABLE_READ_CAP_BYTES - table.value.bytes.byteLength;
        for (const axis of ["x", "y"] as const) {
            const tree = trees?.[axis];
            if (tree === undefined) continue;
            const file = await read(tree.dataPath, rest, SHARED_BYTES);
            if (file.isErr()) return err(file.error);
            rest -= file.value.bytes.byteLength;
            files[axis] = file.value;
        }
        // No type has both.
        const second = tests ?? track;
        if (second === undefined) return ok({ table: table.value, trees: files });
        const file = await read(second.dataPath, rest, SHARED_BYTES);
        return file.map((shared) => ({ table: table.value, trees: files, tests: tests && shared, track: track && shared }));
    };

    const limits = { markupBytes: MARKUP_MAX_BYTES, cardChars: TOOL_OUTPUT_KEEP_MAX };
    const budget = { bytes: TABLE_READ_CAP_BYTES, cells: TABLE_CELL_BUDGET };
    const drawn = await deps.draw({ title, view, limits, budget }, readFiles, deps.signal);
    return drawn.andThen(readAnswer).andThen((answer): Result<DrawnView, string> => {
        switch (answer.kind) {
            case "card":
                return readCard(answer.card).map((card) => ({ card, png: answer.png, facts: answer.facts }));
            case "unreadable":
                return err(answer.detail);
            case "file":
                if (!pathsOfView(view).includes(answer.path)) return err(OTHER_FORM);
                return err(tableRefusal({ path: answer.path, entry: gzipEntryOf(answer.path), tooLarge: TOO_LARGE }, answer.refusal));
            case "over_bytes":
                return err(SHARED_BYTES);
            case "over_cells":
                return err(
                    `the files of the view hold ${String(answer.cells)} cells in the used columns${tests === undefined ? "" : " and in each column of the tests"}, over the limit of ${String(TABLE_CELL_BUDGET)} cells; ${TOO_LARGE}`,
                );
            default: {
                const unhandled: never = answer;
                throw new Error(`unhandled card of a view: ${JSON.stringify(unhandled)}`);
            }
        }
    });
}
