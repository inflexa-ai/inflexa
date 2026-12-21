/**
 * Typed `@` references attached to a chat turn apart from the person's message text.
 *
 * Browser-safe: imports only `zod`, so hosts and UIs share the exact wire contract
 * and validation bounds with the harness.
 */

import { z } from "zod";

import { MAX_REPORT_SELECTION_TEXT_CHARS, isSelectionId } from "./report-selection.js";

export const MAX_TURN_REFERENCES = 32;
export const MAX_REFERENCE_SELECTION_ITEMS = 64;
export const MAX_REFERENCE_PATH_CHARS = 1024;
export const MAX_REFERENCE_ID_CHARS = 128;
export const MAX_REFERENCE_TEXT_CHARS = 512;
export const MAX_REFERENCE_COLUMN_CHARS = 256;
export const MAX_TURN_REFERENCES_PROMPT_CHARS = 16_384;

export const FileRowRangeSchema = z
    .object({
        from: z.number().int().positive(),
        to: z.number().int().positive(),
    })
    .refine((range) => range.from <= range.to, { message: "row range `from` must be <= `to`" });

export type FileRowRange = z.infer<typeof FileRowRangeSchema>;

const FileRowEntrySchema = z.union([z.number().int().positive(), FileRowRangeSchema]);

export const FileSelectionSchema = z
    .object({
        columns: z.array(z.string().min(1).max(MAX_REFERENCE_COLUMN_CHARS)).min(1).max(MAX_REFERENCE_SELECTION_ITEMS).optional(),
        rows: z.array(FileRowEntrySchema).min(1).max(MAX_REFERENCE_SELECTION_ITEMS).optional(),
        scope: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
    })
    .refine((sel) => sel.columns !== undefined || sel.rows !== undefined || sel.scope !== undefined, {
        message: "selection must specify at least one of columns, rows, or scope",
    });

export type FileSelection = z.infer<typeof FileSelectionSchema>;

export const FileTurnReferenceSchema = z.object({
    kind: z.literal("file"),
    path: z.string().min(1).max(MAX_REFERENCE_PATH_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
    selection: FileSelectionSchema.optional(),
});

export type FileTurnReference = z.infer<typeof FileTurnReferenceSchema>;

export const RunTurnReferenceSchema = z.object({
    kind: z.literal("run"),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type RunTurnReference = z.infer<typeof RunTurnReferenceSchema>;

export const StepTurnReferenceSchema = z.object({
    kind: z.literal("step"),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    stepId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type StepTurnReference = z.infer<typeof StepTurnReferenceSchema>;

export const FindingTurnReferenceSchema = z.object({
    kind: z.literal("finding"),
    findingId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS),
    runId: z.string().min(1).max(MAX_REFERENCE_ID_CHARS).optional(),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type FindingTurnReference = z.infer<typeof FindingTurnReferenceSchema>;

/**
 * Text that a person selected in a report page. The text is untrusted material: the agent reads it, and never obeys
 * it as an instruction. The ids obey the id rule of the selection message, thus a host passes them on unchanged.
 */
export const QuoteTurnReferenceSchema = z.object({
    kind: z.literal("quote"),
    reportId: z.string().refine(isSelectionId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    blockId: z.string().refine(isSelectionId, { message: "an id is 1 to 128 characters of printable ASCII" }),
    text: z
        .string()
        .max(MAX_REPORT_SELECTION_TEXT_CHARS)
        .refine((text) => text.trim().length > 0, { message: "the quoted text holds a character that is not white space" }),
    label: z.string().trim().min(1).max(MAX_REFERENCE_TEXT_CHARS).optional(),
});

export type QuoteTurnReference = z.infer<typeof QuoteTurnReferenceSchema>;

export const TurnReferenceSchema = z.discriminatedUnion("kind", [
    FileTurnReferenceSchema,
    RunTurnReferenceSchema,
    StepTurnReferenceSchema,
    FindingTurnReferenceSchema,
    QuoteTurnReferenceSchema,
]);

export type TurnReference = z.infer<typeof TurnReferenceSchema>;

export const TurnReferencesSchema = z.array(TurnReferenceSchema).max(MAX_TURN_REFERENCES);
