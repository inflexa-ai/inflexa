/**
 * The form that an agent fills in to describe files, for the data profile and for the outputs of a step
 * (file-notes spec).
 *
 * Each list is bounded, and the bound is the enforcement: a longer submission is an error that the agent corrects.
 * Each object is strict, thus a count, a size, or a path pattern in a submission is refused.
 */

import { z } from "zod";

import { FILE_KIND_IDS, FILE_KINDS } from "../contracts/file-notes.js";
import { cleanFreeText } from "../lib/text.js";

/** The most notes of one submission: a note for each set of a full menu, and room for single files. */
export const MAX_NOTES = 60;
export const MAX_GROUP_MEMBERS = 12;
export const MAX_SLOT_VALUES = 50;
export const MAX_GROUP_PATHS = 50;

const MAX_NOTE_TEXT = 1_000;
const MAX_TITLE = 60;

const PATH = "The path as the scan gives it.";

const TitleSchema = z
    .string()
    .overwrite((title) => cleanFreeText(title, title.length))
    .trim()
    .min(1)
    .max(MAX_TITLE)
    .describe(
        `The short name that a person reads in a list, at most ${MAX_TITLE} characters: what it is, and what it compares, for example "Volcano, basaloid vs SCC". No file name and no step name.`,
    );

const GroupMembersSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("set"), setId: z.string().describe("Each file of this set.") }),
    z.strictObject({
        kind: z.literal("slot"),
        setId: z.string(),
        slotId: z.string().describe("A slot of the set."),
        values: z.array(z.string()).min(1).max(MAX_SLOT_VALUES).describe("The files of the set whose slot has one of these values."),
    }),
    z.strictObject({ kind: z.literal("paths"), paths: z.array(z.string()).min(1).max(MAX_GROUP_PATHS).describe("Files that no set holds together.") }),
]);

export const NoteTargetSchema = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("file"), path: z.string().describe(PATH), title: TitleSchema }),
    z.strictObject({
        kind: z.literal("dataset"),
        path: z.string().describe("The folder of many files that are one thing, for example a Zarr store."),
        title: TitleSchema,
    }),
    z.strictObject({
        kind: z.literal("group"),
        name: z.string().min(1).describe("A short name for files that are the same sort of thing."),
        members: z.array(GroupMembersSchema).min(1).max(MAX_GROUP_MEMBERS),
    }),
]);

export const NoteSchema = z.strictObject({
    target: NoteTargetSchema,
    description: z
        .string()
        .trim()
        .min(1)
        .max(MAX_NOTE_TEXT)
        .describe("One or two sentences: what one item is, and what is in it. A person finds the file by this text."),
    kind: z.enum(FILE_KIND_IDS),
    watchOut: z.string().trim().min(1).max(MAX_NOTE_TEXT).optional().describe("Only something that can lead a reader to an error. Leave it out otherwise."),
});
export type Note = z.infer<typeof NoteSchema>;

export const NotesSchema = z.array(NoteSchema).min(1).max(MAX_NOTES);

/** The kinds with their definitions, one line for each, as an agent reads them. */
export function renderFileKinds(): string {
    return FILE_KINDS.map(({ id, definition }) => `- \`${id}\`: ${definition}`).join("\n");
}
