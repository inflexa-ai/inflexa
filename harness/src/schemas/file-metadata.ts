/** What a step agent submits about its output files: the notes of the file-notes spec, over the files of the step. */

import { z } from "zod";

import { NotesSchema } from "./file-notes.js";

export const SubmitFileMetadataInputSchema = z.strictObject({
    notes: NotesSchema.describe("The notes on the output files of this step. One call holds all of them."),
});
export type SubmitFileMetadataInput = z.infer<typeof SubmitFileMetadataInputSchema>;
