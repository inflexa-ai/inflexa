/**
 * What the profiler submits: its notes on the files, and an overview of the data as a whole.
 *
 * It holds words and selections, and no fact that the host computes. Each list is bounded, and no field grows with the
 * count of the files.
 */

import { z } from "zod";

import { NotesSchema } from "./file-notes.js";

export const MAX_VARIATIONS = 12;
export const MAX_PLACES = 4;

/** Where the organism comes from, the most direct source first. */
export const SubjectSourceEnum = z.enum(["metadata", "document", "filename", "inferred"]);

export const OrganismSchema = z.strictObject({
    scientificName: z.string().describe("The Latin name, for example 'Homo sapiens' or 'Mus musculus'."),
    taxonId: z.string().describe("The NCBI Taxonomy ID, for example '9606' (human) or '10090' (mouse)."),
    source: SubjectSourceEnum.describe("metadata: a column or a header. document: a README or a paper. filename: a name. inferred: the content of the data."),
    confidence: z
        .enum(["high", "medium", "low"])
        .describe("high: a column or a document states it. medium: a name or an accession shows it. low: indirect evidence, or two sources disagree."),
    notes: z.string().optional().describe("One sentence when the confidence is low: what disagrees, or what the evidence is."),
});
export type Organism = z.infer<typeof OrganismSchema>;

const VariationPlaceSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("column"), path: z.string(), column: z.string().describe("The name of the column, exactly as the file has it.") }),
    z.strictObject({ kind: z.literal("name"), setId: z.string(), slotId: z.string().describe("The slot of the file names that shows it.") }),
]);

const VariationSchema = z.strictObject({
    name: z.string().min(1).describe("What varies, for example 'treatment', 'subject', or 'visit'."),
    seenIn: z.array(VariationPlaceSchema).min(1).max(MAX_PLACES).describe("Each place that shows it. The harness reads the values there, thus state none."),
});

export const OverviewSchema = z.strictObject({
    summary: z
        .string()
        .trim()
        .min(1)
        .describe(
            "Two to five sentences: what the study is, its design with the groups and their sizes, the tissue or cells, and what the data cannot support.",
        ),
    organism: OrganismSchema.nullable().describe("null when nothing in the data names it. Gene symbols alone do not prove human."),
    varies: z.array(VariationSchema).max(MAX_VARIATIONS).describe("What a comparison can use, and what can confound it. Empty when nothing varies."),
});
export type SubmittedOverview = z.infer<typeof OverviewSchema>;

export const ProfileSubmissionSchema = z.strictObject({
    notes: NotesSchema.describe(
        "Together the notes cover each file one time: in a group, in a dataset, or as a file. A file of a group can also have its own note.",
    ),
    ...OverviewSchema.shape,
});
export type ProfileSubmission = z.infer<typeof ProfileSubmissionSchema>;
