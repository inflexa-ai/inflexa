import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { ChartRow } from "../../report-render/chart.js";
import { viewColumns, type ChartView } from "../../report-render/view-rows.js";
import { ReadSampleSchema } from "../../workspace/data-reader.js";
import type { ViewTableRows } from "../../workspace/decode-tasks.js";
import type { ReadableFile } from "../../workspace/read-access.js";
import type { ToolContext } from "../define-tool.js";
import {
    answerAboutFiles,
    answerList,
    DEFAULT_DATA_READER_TOOL_OPTS,
    namesText,
    quoted,
    WRONG_ANSWER,
    type AskFile,
    type DataReaderToolDeps,
    type DataReaderToolOpts,
    type Failure,
    type RefusedReads,
} from "../script/data-reader-tool.js";
import { TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES } from "../script/file-tools.js";
import type { DrawRefusal } from "./draw-view.js";

const ROW_CELLS = 200_000;
const count = z.int().min(0);
const cell = z.union([z.string(), z.number(), z.null()]);
const columnSchema = z.object({ name: z.string(), kind: z.enum(["text", "integer", "number"]) });
const tables = z.object({
    viewer: z.literal("table"),
    tables: answerList(z.object({ name: z.string(), rows: count, columns: answerList(columnSchema) })),
    readSample: ReadSampleSchema.optional(),
});
const page = z.object({ from: count, count, columns: answerList(answerList(cell, ROW_CELLS)) });

const REFUSED: RefusedReads = {
    bad_request: "the data reader could not read this table",
    unsupported: "the data reader does not open this form of the file",
    too_large: "the table exceeds the data reader's limits",
};

type ReadTable = {
    readonly table: ViewTableRows;
    readonly readSample?: z.infer<typeof ReadSampleSchema>;
};

export type AskTable = (view: ChartView) => Promise<Result<ReadTable & { readonly files: readonly ReadableFile[] }, DrawRefusal>>;

export function isScientificTable(path: string): boolean {
    const name = path.toLowerCase();
    return [".gmt", ".biom", ".fastq", ".fq", ".fastq.gz", ".fq.gz"].some((suffix) => name.endsWith(suffix));
}

export const askTable =
    (deps: DataReaderToolDeps, ctx: Pick<ToolContext, "session" | "signal">, opts: DataReaderToolOpts = DEFAULT_DATA_READER_TOOL_OPTS): AskTable =>
    async (view) => {
        const found = await answerAboutFiles(deps, opts, ctx, {
            path: view.source.path,
            refused: REFUSED,
            answerOf: async (ask, files) => (await readTable(view, ask)).map((answer) => ({ answer, files })),
        });
        return found
            .mapErr(({ error }): DrawRefusal => ({ kind: "no_picture", reason: error }))
            .andThen(({ answer, files }) =>
                "table" in answer ? ok({ ...answer, files }) : err({ ...answer, reason: `${view.source.path}: ${answer.reason}` }),
            );
    };

async function readTable(view: ChartView, ask: AskFile): Promise<Result<ReadTable | DrawRefusal, Failure>> {
    const found = await ask({ kind: "facts" }, tables);
    if (found.isErr()) return err(found.error);
    const { tables: named, readSample } = found.value;
    const table = view.sheet === null ? named[0] : named.find(({ name }) => name === view.sheet);
    if (table === undefined)
        return ok({
            kind: "wrong_view",
            reason: `the file has no table ${quoted(view.sheet ?? "")}; its tables are ${namesText(named.map(({ name }) => name))}`,
        });

    const columns = viewColumns(view);
    if (columns.length === 0) return ok({ kind: "wrong_view", reason: "the view names no columns of the table" });
    const places = new Map(table.columns.map(({ name }, at) => [name, at]));
    const selected = columns.map((column) => places.get(column) ?? -1);
    const missing = columns.filter((_column, at) => selected[at] === -1);
    if (missing.length > 0)
        return ok({ kind: "wrong_view", reason: `the table lacks ${namesText(missing)}; its columns are ${namesText([...places.keys()])}` });
    if (table.rows * columns.length > TABLE_CELL_BUDGET) return ok({ kind: "too_large", reason: "the table has more cells than this chart can read" });

    const rows: ChartRow[] = [];
    let byteLength = 0;
    while (rows.length < table.rows) {
        const from = rows.length;
        const count = Math.min(table.rows - from, Math.floor(ROW_CELLS / columns.length));
        const answer = await ask({ kind: "rows", table: table.name, columns: selected, from, count }, page);
        if (answer.isErr()) return err(answer.error);
        const given = answer.value;
        if (
            given.from !== from ||
            given.count < 1 ||
            given.count > count ||
            given.columns.length !== columns.length ||
            given.columns.some((column) => column.length !== given.count)
        )
            return err(WRONG_ANSWER);

        for (let at = 0; at < given.count; at += 1) {
            const row: [string, string | number][] = [];
            for (const [index, column] of given.columns.entries()) {
                const value = column[at];
                const name = columns[index];
                if (name === undefined || value === undefined) return err(WRONG_ANSWER);
                byteLength += Buffer.byteLength(JSON.stringify(value)) + 1;
                if (value !== null) row.push([name, value]);
            }
            if (byteLength > TABLE_READ_CAP_BYTES) return ok({ kind: "too_large", reason: "the table has more bytes than this chart can read" });
            rows.push(Object.fromEntries(row));
        }
    }

    const textColumns = new Set(table.columns.filter(({ kind }) => kind === "text").map(({ name }) => name));
    return ok({ table: { columns, rows, hasTypes: true, byteLength, textColumns }, readSample });
}
