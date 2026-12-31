/** Browser-safe: imports only `zod`. */

import { z } from "zod";

/** How many reads of a FASTQ file a summary counts. `truncated` says that the file has more. */
export const ReadSampleSchema = z.object({
    count: z.int().min(0).max(100_000),
    truncated: z.boolean(),
    qualityPositions: z.int().positive().optional().describe("The number of positions in the quality table when it omits later positions."),
});
export type ReadSample = z.infer<typeof ReadSampleSchema>;
