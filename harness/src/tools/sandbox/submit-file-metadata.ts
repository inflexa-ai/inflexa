/**
 * `submit_file_metadata` — the output tool of the file-metadata continuation of
 * a sandbox step (see the harness-sandbox-agents spec).
 *
 * Each step agent declares this tool from its first request; a mask refuses it
 * until the file-metadata continuation, because the tool set sits in the
 * prefix that the prompt cache and a signed thinking block bind to.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { SetMenu } from "../../input-scan/menu.js";
import type { DetectedSets } from "../../input-scan/set-types.js";
import { notedTargetOf, resolveTargets } from "../../notes/note-targets.js";
import { SubmitFileMetadataInputSchema, type SubmitFileMetadataInput } from "../../schemas/file-metadata.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

export const SUBMIT_FILE_METADATA_TOOL_ID = "submit_file_metadata";

/** The output files of a step, grouped by their names. */
export type OutputScan = { readonly detected: DetectedSets; readonly menu: SetMenu };

/**
 * The per-step cell of the file-metadata follow-up request. The step body makes
 * it beside the step agent, and the agent factory binds the output tool to it.
 * The notes themselves live in the inputs of the calls: the post-step
 * code reads them from the recorded calls.
 */
export type FileMetadataCell = {
    /** The files that the follow-up request lists, or `null` before the first `expect`. */
    readonly outputs: OutputScan | null;
    /** Arm the cell for one follow-up request. */
    expect(outputs: OutputScan): void;
};

export function createFileMetadataCell(): FileMetadataCell {
    let outputs: OutputScan | null = null;
    return {
        get outputs() {
            return outputs;
        },
        expect(next) {
            outputs = next;
        },
    };
}

/** What one call tells the model. The post-step code reads the acceptance back from the recorded call. */
export const SubmitOutcomeSchema = z.discriminatedUnion("accepted", [
    z.object({ accepted: z.literal(true) }),
    z.object({ accepted: z.literal(false), errors: z.array(z.string()) }),
]);
type SubmitOutcome = z.infer<typeof SubmitOutcomeSchema>;

/** Build the `submit_file_metadata` tool bound to the cell of one step. */
export function createSubmitFileMetadataTool(cell: FileMetadataCell): Tool<SubmitFileMetadataInput, SubmitOutcome> {
    return defineTool({
        id: SUBMIT_FILE_METADATA_TOOL_ID,
        description:
            "Submit your notes on the output files of this step, when the harness asks for them after the task with the list of the files. " +
            "Never call it during the task: the harness refuses it there.",
        inputSchema: SubmitFileMetadataInputSchema,
        view: "none",
        describeCall: "none",
        execute: ({ notes }): Promise<Result<SubmitOutcome, ToolError>> => {
            const { outputs } = cell;
            if (outputs === null) {
                return Promise.resolve(
                    err({
                        error: "No list of files is known yet. The harness asks for the notes after the task, with the list of the files.",
                        retryable: false,
                    }),
                );
            }
            const { errors } = resolveTargets(notes.map(notedTargetOf), outputs.detected, outputs.menu, { final: false, leftOut: new Set() });
            return Promise.resolve(ok(errors.length === 0 ? { accepted: true } : { accepted: false, errors: [...errors] }));
        },
    });
}
