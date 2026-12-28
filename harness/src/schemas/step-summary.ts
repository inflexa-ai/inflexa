/**
 * Step summary schema — plain markdown.
 *
 * Each sandbox step produces a free-form markdown summary at the end of its
 * execution. The markdown body is the single source of truth, and the result
 * line holds no number that the body lacks. The UI renders the body verbatim,
 * and it is embedded verbatim into the vector search index with `type: "summary"`.
 *
 * Literature grounding is handled separately by the run synthesis step
 * (see run-synthesis.ts).
 */

import { z } from "zod";

export const StepSummarySchema = z.object({
    /** Step ID this summary belongs to. */
    stepId: z.string(),
    /** Agent that produced this summary. */
    agentId: z.string(),
    /** Free-form markdown body. Rendered directly by the UI. */
    markdown: z.string(),
    /** One short line with the result, for a list of steps. Absent when the step has nothing to say. */
    resultLine: z.string().optional(),
});
export type StepSummary = z.infer<typeof StepSummarySchema>;
