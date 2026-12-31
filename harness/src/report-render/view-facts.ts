/**
 * The facts of a drawn view. The host checks them, and the decode worker makes them (`view-card.ts`). The module is
 * apart, because the module of the worker loads the renderer of the pictures.
 */

import { z } from "zod";

import { ReadSampleSchema } from "../contracts/read-sample.js";
import { UPSET_SET_LIMIT } from "../contracts/row-rules.js";
import { pairSafeIndex } from "../lib/text.js";

/** The members of a view that the picture does not show yet. */
export const LEFT_OUT = ["axes", "camera", "labels", "look", "selection", "tests"] as const;

export const MAX_FACT_GROUPS = 50;

/** A figure writes at most some tens of names beside its points. */
export const MAX_FACT_NAMES = 100;

/** The intersections of two sets or more that the facts of an UpSet chart name. */
export const MAX_FACT_INTERSECTIONS = 10;

/** A cell of a file can hold some MiB, and a name in the facts is for one line of a text. */
const MAX_NAME_CHARS = 200;

/** The text with at most `limit` characters, and a mark where it is cut. */
export function shortText(text: string, limit = MAX_NAME_CHARS): string {
    return text.length <= limit ? text : `${text.slice(0, pairSafeIndex(text, limit - 1, -1))}…`;
}

export const count = z.int().min(0);
const name = z.string().max(MAX_NAME_CHARS);
const statisticsRows = { used: count, leftOut: count };

/** What the agent reads beside the picture. `leftOut` names what the view sets and the picture does not show, `cut` says what of the table is past the limit of the picture, `offLogAxis` counts the points at 0 or less, which have no place on a log axis of the view, and `estimate` gives the Kaplan-Meier method and row counts. `statistics` gives the row counts of a raw ROC, QQ, or line of means, and the positive class and AUC for ROC. `overlap` counts the elements of an UpSet chart: `shared` are in more than one set, and `largestShared` names the exact sets of the largest intersections of two sets or more. */
export const ViewFactsSchema = z.object({
    rows: z.object({ file: count, shown: count }),
    readSample: ReadSampleSchema.optional(),
    groups: z.array(z.object({ name, rows: count })).max(MAX_FACT_GROUPS),
    names: z.array(name).max(MAX_FACT_NAMES),
    cut: z.string().optional(),
    offLogAxis: count.optional(),
    counted: z.object({ used: count, leftOut: count }).optional(),
    estimate: z
        .object({
            method: z.string().max(MAX_NAME_CHARS),
            used: count,
            leftOut: count,
            unit: z.enum(["subjects", "rows"]),
            censored: z.array(name).max(MAX_FACT_GROUPS),
        })
        .optional(),
    overlap: z
        .object({
            elements: count,
            shared: count,
            intersections: count,
            largestShared: z.array(z.object({ sets: z.array(name).max(UPSET_SET_LIMIT), elements: count })).max(MAX_FACT_INTERSECTIONS),
        })
        .optional(),
    leftOut: z
        .array(z.enum(LEFT_OUT))
        .max(LEFT_OUT.length)
        .refine((members) => new Set(members).size === members.length),
    statistics: z
        .discriminatedUnion("kind", [
            z.object({ kind: z.literal("roc"), ...statisticsRows, positive: name, auc: z.number().min(0).max(1) }),
            z.object({ kind: z.literal("qq"), ...statisticsRows }),
            z.object({ kind: z.literal("line"), ...statisticsRows }),
        ])
        .optional(),
});
export type ViewFacts = z.infer<typeof ViewFactsSchema>;
