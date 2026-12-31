/**
 * The picture of a view of a table for `look` and `show`: the code of the report draws its chart from the rows that the view shows.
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
import type { ViewOf } from "../../contracts/view.js";
import { createSlotQueue } from "../../lib/host-workers.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { TOOL_OUTPUT_KEEP_MAX } from "../../loop/tool-output.js";
import { isPng, type DrawView } from "../../report-render/picture.js";
import { chartParts, type ChartView } from "../../report-render/view-rows.js";
import { count, shortText, ViewFactsSchema, type ViewFacts } from "../../report-render/view-facts.js";
import type { HostTaskAnswer, ViewCardTask, ViewFile, ViewTableRows } from "../../workspace/decode-tasks.js";
import type { WorkspaceFilesystem } from "../../workspace/filesystem.js";
import type { ReadableFile } from "../../workspace/read-access.js";
import { archiveKindOf, gzipEntryName } from "../script/archive.js";
import { READS_AT_ONCE } from "../script/data-reader-tool.js";
import { readTableFile, scriptTableFormat, TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES, tableRefusal } from "../script/file-tools.js";
import type { OnRead } from "../lib/call-reads.js";
import type { AskAlterations } from "./ask-alterations.js";
import { isScientificTable, type AskTable } from "./ask-table.js";

/** The largest markup that each client shows. */
const MARKUP_MAX_BYTES = 1024 * 1024;

const TOO_LARGE = "nothing was drawn, and you did not see a picture; make a smaller table with a run, or name fewer columns";

/** The card of a drawn view: the picture that the agent sees, and the option of it. */
const viewCardSchema = z.object({ title: z.string().optional(), markup: z.string(), figure: PresentationFigureSchema.optional() });
type ViewCard = z.infer<typeof viewCardSchema>;

export type DrawnView = {
    readonly card: ViewCard;
    readonly png: Uint8Array;
    readonly facts: ViewFacts;
    /** The files that the data reader counted, each at the version of the counts. None: the host read the rows. */
    readonly counted?: readonly ReadableFile[];
};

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
    z.object({ kind: z.literal("over_marks"), detail: reasonText }),
    z.object({ kind: z.literal("file"), path: z.string(), refusal: tableRefusalSchema }),
    z.object({ kind: z.literal("over_bytes") }),
    z.object({ kind: z.literal("over_cells"), cells: count }),
]);

/** The transcript keeps the text of the parsed card, and a number such as `1e20` is longer there. */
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

/**
 * Why a view did not draw. `wrong_view`: the view names what its files do not have, thus nobody can draw it. `no_picture`: the
 * picture has a limit that a client with the file does not have, for example the format of the file. `too_large`: that limit is
 * the size of the files.
 */
export type DrawRefusal = { readonly kind: "wrong_view" | "no_picture" | "too_large"; readonly reason: string };

const wrongView = (reason: string): DrawRefusal => ({ kind: "wrong_view", reason });
const noPicture = (reason: string): DrawRefusal => ({ kind: "no_picture", reason });
const tooLarge = (reason: string): DrawRefusal => ({ kind: "too_large", reason });

/** The number of reader-backed charts that can gather or hold their rows for drawing. */
const countedDraws = createSlotQueue(READS_AT_ONCE);

/** Draw the chart of a view from its files. `besideChars` is the size of what the stored card holds beside its picture and its option. */
export async function drawView(
    { chart, ...rest }: ViewOf<"table">,
    title: string | undefined,
    deps: {
        readonly workspaceFs: WorkspaceFilesystem;
        readonly session: AgentSession;
        readonly draw: DrawView;
        readonly signal: AbortSignal | undefined;
        /** Absent: the host has no data reader. */
        readonly ask?: AskAlterations;
        readonly askTable?: AskTable;
        /** Takes each file that the host opened. `ask` and `askTable` have the files of the data reader. */
        readonly onRead: OnRead;
    },
    besideChars = 0,
): Promise<Result<DrawnView, DrawRefusal>> {
    if (chart === null)
        return err(wrongView("the view names no chart, because the app picked one from the columns; give `chart` with its type and its columns"));
    const view = { ...rest, chart };
    const { trees, tests, track } = chartParts(chart);
    const read = (path: string, maxBytes: number, tooLarge: string): Promise<Result<ViewFile, string>> =>
        readTableFile({ workspaceFs: deps.workspaceFs, session: deps.session, path, maxBytes, tooLarge, onRead: deps.onRead });

    const readFiles = async (rows?: ViewTableRows): Promise<Result<ViewCardTask["files"], string>> => {
        const table = rows === undefined ? await read(view.source.path, TABLE_READ_CAP_BYTES, TOO_LARGE) : ok(rows);
        if (table.isErr()) return err(table.error);
        const files: { x?: ViewFile; y?: ViewFile } = {};
        let rest = TABLE_READ_CAP_BYTES - ("rows" in table.value ? table.value.byteLength : table.value.bytes.byteLength);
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

    if (isScientificTable(view.source.path)) {
        if (deps.askTable === undefined) return err(noPicture("this installation has no data reader"));
        const free = await countedDraws.acquire(deps.signal);
        if (free === undefined) return err(noPicture("the picture did not draw (aborted)"));
        try {
            const source = await deps.askTable(view);
            if (source.isErr()) return err(source.error);
            const { table, readSample, files } = source.value;
            const cardTitle = readSample === undefined ? title : fastqTitle(title ?? view.sheet ?? "FASTQ chart", readSample);
            const drawn = await drawFrom(view, cardTitle, () => readFiles(table), deps, besideChars);
            return drawn.map((one) => ({
                ...one,
                facts: readSample === undefined ? one.facts : { ...one.facts, readSample },
                counted: files,
            }));
        } finally {
            free();
        }
    }
    const drawn = await drawFrom(view, title, () => readFiles(), deps, besideChars);
    if (drawn.isOk() || deps.ask === undefined || chart.type !== "oncoprint" || !(await isForReader(view.source.path, drawn.error, deps))) return drawn;
    const free = await countedDraws.acquire(deps.signal);
    if (free === undefined) return drawn;
    try {
        const counted = await deps.ask(view);
        if (counted.isErr()) return err(noPicture(`${drawn.error.reason}. The data reader did not count it: ${counted.error}`));
        const { alterations, files } = counted.value;
        return (await drawFrom(view, title, () => Promise.resolve(ok({ alterations })), deps, besideChars)).map((one) => ({ ...one, counted: files }));
    } finally {
        free();
    }
}

function fastqTitle(title: string, { count, truncated }: NonNullable<ViewFacts["readSample"]>): string {
    const quantity = `${count.toLocaleString("en-US")} ${count === 1 ? "read" : "reads"}`;
    return `${title} (${truncated ? "first " : ""}${quantity})`;
}

/** True when the size of a table is the reason of a refusal, and the data reader counts the rows of its format. */
async function isForReader(
    path: string,
    { kind }: DrawRefusal,
    { workspaceFs, session }: { readonly workspaceFs: WorkspaceFilesystem; readonly session: AgentSession },
): Promise<boolean> {
    const format = scriptTableFormat(gzipEntryOf(path) ?? path);
    if (format === undefined || format === "json") return false;
    if (kind !== "no_picture") return kind === "too_large";
    // The read of a file gives its refusal as a text only.
    const found = await workspaceFs.readAccess.find(session, path);
    return found.isOk() && found.value.kind === "file" && found.value.file.size > TABLE_READ_CAP_BYTES;
}

/** Draw the chart of a view from the bytes or the counts that `readFiles` gives. */
export async function drawFrom(
    view: ChartView,
    title: string | undefined,
    readFiles: () => Promise<Result<ViewCardTask["files"], string>>,
    { draw, signal }: { readonly draw: DrawView; readonly signal: AbortSignal | undefined },
    besideChars = 0,
): Promise<Result<DrawnView, DrawRefusal>> {
    const { tests } = chartParts(view.chart);
    const limits = { markupBytes: MARKUP_MAX_BYTES, cardChars: TOOL_OUTPUT_KEEP_MAX - besideChars };
    const budget = { bytes: TABLE_READ_CAP_BYTES, cells: TABLE_CELL_BUDGET };
    const drawn = await draw({ title, view, limits, budget }, readFiles, signal);
    return drawn
        .andThen(readAnswer)
        .mapErr(noPicture)
        .andThen((answer): Result<DrawnView, DrawRefusal> => {
            switch (answer.kind) {
                case "card":
                    return readCard(answer.card)
                        .map((card) => ({ card, png: answer.png, facts: answer.facts }))
                        .mapErr(noPicture);
                case "unreadable":
                    return err(wrongView(answer.detail));
                case "over_marks":
                    return err(noPicture(answer.detail));
                case "file":
                    if (!pathsOfView(view).includes(answer.path)) return err(noPicture(OTHER_FORM));
                    return err({
                        kind: refusalKind(answer.refusal),
                        reason: tableRefusal({ path: answer.path, entry: gzipEntryOf(answer.path), tooLarge: TOO_LARGE }, answer.refusal),
                    });
                case "over_bytes":
                    return err(tooLarge(SHARED_BYTES));
                case "over_cells":
                    return err(
                        tooLarge(
                            `the files of the view hold ${String(answer.cells)} cells in the used columns${tests === undefined ? "" : " and in each column of the tests"}, over the limit of ${String(TABLE_CELL_BUDGET)} cells; ${TOO_LARGE}`,
                        ),
                    );
                default: {
                    const unhandled: never = answer;
                    throw new Error(`unhandled card of a view: ${JSON.stringify(unhandled)}`);
                }
            }
        });
}

function refusalKind(refusal: z.infer<typeof tableRefusalSchema>): DrawRefusal["kind"] {
    switch (refusal.kind) {
        case "missing_columns":
            return "wrong_view";
        case "over_budget":
            return "too_large";
        case "entry":
            return refusal.refusal.kind === "too_large" ? "too_large" : "no_picture";
        case "unparsable":
            return "no_picture";
        default: {
            const unhandled: never = refusal;
            throw new Error(`unhandled refusal of a table: ${JSON.stringify(unhandled)}`);
        }
    }
}
