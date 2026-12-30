import { z } from "zod";

const MAX_PROVIDER_SLUG_CHARS = 200;
const SLUG_FIRST = "abcdefghijklmnopqrstuvwxyz0123456789";
const SLUG_CHARS = `${SLUG_FIRST}._-`;

/** True when `value` is a non-empty bounded lowercase vendor slug (`a-z0-9` first, then `a-z0-9._-`). */
export function isProviderSlug(value: string): boolean {
    return (
        value.length >= 1 &&
        value.length <= MAX_PROVIDER_SLUG_CHARS &&
        SLUG_FIRST.includes(value.charAt(0)) &&
        Array.from(value).every((char) => SLUG_CHARS.includes(char))
    );
}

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
