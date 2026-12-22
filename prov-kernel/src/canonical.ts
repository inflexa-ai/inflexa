/** The one text of a JSON value (RFC 8785). The rules are in `vectors/README.md`, "The text". */

const MAX_DEPTH = 64;

function write(value: unknown, depth: number): string {
    // oxlint-disable-next-line @inflexa-ai/no-typeof-object -- this walks each JSON value, and it validates none
    if (value === null || typeof value !== "object") return JSON.stringify(value);
    if (depth > MAX_DEPTH) throw new RangeError("the JSON text is too deep");
    if (Array.isArray(value)) return `[${value.map((item) => write(item, depth + 1)).join(",")}]`;
    // RFC 8785 compares the UTF-16 units of two names, and `sort` does so too.
    const fields = Object.entries(value).sort(([a], [b]) => (a < b ? -1 : 1));
    return `{${fields.map(([name, item]) => `${JSON.stringify(name)}:${write(item, depth + 1)}`).join(",")}}`;
}

/** The canonical text of a value that `JSON.parse` gave, or `null` when it is too deep or has a string that is not well-formed Unicode. */
export function canonicalText(value: unknown): string | null {
    try {
        const text = write(value, 1);
        // `JSON.stringify` writes the escape `\ud...` only for a lone surrogate.
        return /(?<!\\)(?:\\\\)*\\ud/.test(text) ? null : text;
    } catch {
        return null;
    }
}

/** The value of a canonical text, or `null` for each other text. */
export function parseCanonical(text: string): unknown {
    try {
        const value: unknown = JSON.parse(text);
        return canonicalText(value) === text ? value : null;
    } catch {
        return null;
    }
}

/** Whether a schema kept each field of a value, thus the value has no unknown field. A strict zod object does not see a field `__proto__`. */
export const isWhole = (parsed: unknown, value: unknown): boolean => canonicalText(parsed) === canonicalText(value);

/** The value that `JSON.stringify` writes for a value of a caller, or `null` when it has no text or when a parse changes the text. */
export function jsonValue(value: unknown): unknown {
    try {
        const text = JSON.stringify(value);
        const written: unknown = JSON.parse(text);
        // `JSON.rawJSON` can write a number that no double holds.
        return JSON.stringify(written) === text ? written : null;
    } catch {
        return null;
    }
}
