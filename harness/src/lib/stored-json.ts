// oxlint-disable-next-line no-control-regex, eslint-js/no-restricted-syntax -- NUL and a lone surrogate, the two texts that `jsonb` refuses; no builtin replaces a class of code points.
const REFUSED_BY_JSONB = /[\u0000\p{Cs}]/gu;

/**
 * `value` as the text of a `jsonb` column, with no NUL and no lone surrogate in its texts. A text from a file or a model can
 * hold both: a cut at a count of UTF-16 units splits a surrogate pair.
 */
export function storedJson(value: unknown): string {
    return JSON.stringify(value, (_key, inner: unknown) => (typeof inner === "string" ? inner.replace(REFUSED_BY_JSONB, "") : inner));
}
