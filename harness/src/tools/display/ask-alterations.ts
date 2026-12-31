/** The counts of an oncoprint from the data reader, for a table that is too large for the host. */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { MAX_NAMED_GENES } from "../../contracts/row-rules.js";
import { RowConditionSchema, type RowCondition } from "../../contracts/view.js";
import { isUnknownArray } from "../../lib/unknown-array.js";
import type { Alterations } from "../../report-render/alterations.js";
import { viewColumns, type ChartView } from "../../report-render/view-rows.js";
import type { ReadableFile } from "../../workspace/read-access.js";
import type { ToolContext } from "../define-tool.js";
import {
    answerAboutFiles,
    answerList,
    DEFAULT_DATA_READER_TOOL_OPTS,
    namesText,
    refusal,
    WRONG_ANSWER,
    type DataReaderToolDeps,
    type DataReaderToolOpts,
    type Failure,
    type RefusedReads,
} from "../script/data-reader-tool.js";
import { readerFilter } from "../script/measure-rows.js";

/** The limits of the contract of the reader. */
const MAX_SAMPLES = 100_000;
const MAX_CLASSES = 50;
const MAX_TRACKS = 4;

const name = z.string().nullable();
const place = z.int().min(0);
/** The length goes first, because a tuple reports each wrong class of a pair. */
const cell = z.custom<readonly unknown[]>((value) => isUnknownArray(value) && value.length <= 2 + MAX_CLASSES).pipe(z.tuple([place, place, place], place));

const isUnique = (names: readonly unknown[]): boolean => new Set(names).size === names.length;

/** Each count is the one that the other parts of the answer give. */
function fitsItself({ rows, matching, genes, samples, classes, cells, counts, tracks }: Alterations): boolean {
    if (matching > rows || !tracks.every((track) => track.length === samples.length)) return false;
    if (![genes.map((gene) => gene.name), samples, classes].every(isUnique)) return false;
    if (!cells.every(([gene, sample, ...held]) => gene < genes.length && sample < samples.length && held.every((one) => one < classes.length))) return false;
    if (!counts.every(([sample, held]) => sample < samples.length && held < classes.length)) return false;
    if (!isUnique(cells.map(([gene, sample]) => gene * samples.length + sample))) return false;
    const altered = new Map<number, number>();
    for (const [gene] of cells) altered.set(gene, (altered.get(gene) ?? 0) + 1);
    return genes.every((gene, at) => gene.samples === (altered.get(at) ?? 0)) && counts.reduce((sum, [, , held]) => sum + held, 0) <= matching;
}

export const AlterationsSchema: z.ZodType<Alterations> = z
    .object({
        rows: place,
        matching: place,
        geneCount: place,
        genes: answerList(z.object({ name, samples: place }), MAX_NAMED_GENES),
        samples: answerList(name, MAX_SAMPLES),
        classes: answerList(z.string(), MAX_CLASSES),
        cells: answerList(cell),
        counts: answerList(z.tuple([place, place, place])),
        tracks: answerList(answerList(name, MAX_SAMPLES), MAX_TRACKS),
    })
    .refine(fitsItself, "counts that do not fit together");

const REFUSED: RefusedReads = {
    bad_request:
        "this installation has an older data reader, which counts no altered samples, or a column does not fit its filter, or a sample has two values in a track",
    too_large: "the cohort needs more than the data reader can hold",
    unsupported: "the data reader does not open this form of the file",
};

export type CountedAlterations = { readonly alterations: Alterations; readonly files: readonly ReadableFile[] };
export type AskAlterations = (view: ChartView) => Promise<Result<CountedAlterations, string>>;

export const askAlterations =
    (deps: DataReaderToolDeps, ctx: Pick<ToolContext, "session" | "signal">, opts: DataReaderToolOpts = DEFAULT_DATA_READER_TOOL_OPTS): AskAlterations =>
    async (view) => {
        const { chart, filters, sheet } = view;
        if (chart.type !== "oncoprint" || sheet !== null) return err("only an oncoprint of a table with no sheets has its counts from the data reader");
        const conditions: RowCondition[] = [];
        for (const filter of filters) {
            const condition = RowConditionSchema.safeParse(filter);
            if (!condition.success) return err("the data reader takes no filter of single rows, and none of sets");
            conditions.push(condition.data);
        }
        const { tracks = [], genes: named } = chart;
        const fits = ({ genes, geneCount, tracks: values }: Alterations): boolean =>
            values.length === tracks.length &&
            (named === undefined
                ? genes.length === Math.min(geneCount, MAX_NAMED_GENES)
                : genes.length === named.length && genes.every((gene, at) => gene.name === named[at]));
        const answered = await answerAboutFiles<CountedAlterations>(deps, opts, ctx, {
            path: view.source.path,
            refused: REFUSED,
            answerOf: async (ask, files) => {
                const answer = await ask(
                    {
                        kind: "alterations",
                        table: "",
                        sample: chart.x,
                        gene: chart.y,
                        value: chart.value,
                        tracks,
                        genes: named ?? null,
                        most: MAX_NAMED_GENES,
                        filters: conditions.map(readerFilter),
                    },
                    AlterationsSchema,
                );
                return answer
                    .mapErr((fault): Failure =>
                        fault.type === "not_found"
                            ? refusal(`the data reader does not have the file, or the file does not have each of the columns ${namesText(viewColumns(view))}`)
                            : fault,
                    )
                    .andThen((alterations): Result<CountedAlterations, Failure> => (fits(alterations) ? ok({ alterations, files }) : err(WRONG_ANSWER)));
            },
        });
        return answered.map(({ alterations, files }) => ({ alterations, files })).mapErr(({ error }) => error);
    };
