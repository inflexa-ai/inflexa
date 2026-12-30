import { z } from "zod";

/**
 * The model that answered. A null `model` means that nobody recorded it. `askedModel` is present only when the run
 * asked for a different model. Use model IDs without a vendor prefix. An absent `provider` means that the
 * provider is unknown.
 */
export const AnsweredBySchema = z.object({
    model: z.string().min(1).nullable(),
    askedModel: z.string().min(1).optional(),
    provider: z.string().min(1).optional(),
});
export type AnsweredBy = Readonly<z.infer<typeof AnsweredBySchema>>;
