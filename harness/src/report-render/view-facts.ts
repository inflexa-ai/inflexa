/**
 * The facts of a drawn view. The host checks them, and the decode worker makes them (`view-card.ts`). The module is
 * apart, because the module of the worker loads the renderer of the pictures.
 */

import { z } from "zod";

/** The members of a view that the picture does not show yet. */
export const LEFT_OUT = ["axes", "labels", "look", "selection"] as const;

/** What the agent reads beside the picture. `leftOut` names what the view sets and the picture does not show. */
export const ViewFactsSchema = z.object({
    rows: z.object({ file: z.number(), shown: z.number() }),
    groups: z.array(z.object({ name: z.string(), rows: z.number() })),
    names: z.array(z.string()),
    leftOut: z.array(z.enum(LEFT_OUT)),
});
export type ViewFacts = z.infer<typeof ViewFactsSchema>;
