/**
 * What a cell of a table is: missing, a number, or text.
 *
 * The harness and each web client read a table with this one rule, thus both count the same rows after a filter.
 * `readTableCell` reads the text of a CSV or TSV file, and `readTypedCell` the value of a Parquet or JSON file.
 * `__fixtures__/odd-cells.json` holds the texts that a reader most easily gets wrong.
 *
 * Browser-safe: imports nothing.
 */

export type TableCell = { readonly kind: "missing" } | { readonly kind: "text" } | { readonly kind: "number"; readonly value: number };

const MISSING_WORDS: ReadonlySet<string> = new Set(["", "NA", "NaN", "nan", "N/A", "NULL", "null"]);
const INFINITE_WORDS: ReadonlyMap<string, number> = new Map([
    ["Inf", Number.POSITIVE_INFINITY],
    ["inf", Number.POSITIVE_INFINITY],
    ["Infinity", Number.POSITIVE_INFINITY],
    ["-Inf", Number.NEGATIVE_INFINITY],
    ["-inf", Number.NEGATIVE_INFINITY],
    ["-Infinity", Number.NEGATIVE_INFINITY],
]);

const MISSING: TableCell = { kind: "missing" };
const TEXT: TableCell = { kind: "text" };

/** The largest integer below which a double holds each integer. A longer integer is most often an identifier. */
const LARGEST_INTEGER = 2 ** 53;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the grammar of a decimal numeral, with one group for its integer digits, its fraction, and its exponent
const NUMERAL = /^ *[+-]?(\d+)(\.\d+)?([eE][+-]?\d+)? *$/;

export function readTableCell(text: string): TableCell {
    if (MISSING_WORDS.has(text)) return MISSING;
    const parts = NUMERAL.exec(text);
    if (parts === null) {
        const infinite = INFINITE_WORDS.get(withoutSpaces(text));
        return infinite === undefined ? TEXT : { kind: "number", value: infinite };
    }
    const [, digits = "", fraction, exponent] = parts;
    // A numeral with a leading zero is an identifier, and a number would lose the zero.
    if (digits.length > 1 && digits.startsWith("0")) return TEXT;
    const value = Number(text);
    // `Number` rounds the first integer over the limit down to the limit, thus the digits decide there.
    if (fraction === undefined && exponent === undefined && (Math.abs(value) > LARGEST_INTEGER || isRoundedToLimit(digits, value))) return TEXT;
    if (value === 0 && holdsNonZero(digits + (fraction ?? ""))) {
        return { kind: "number", value: text.includes("-") && withoutSpaces(text).startsWith("-") ? -Number.MIN_VALUE : Number.MIN_VALUE };
    }
    return { kind: "number", value };
}

/**
 * One value of a file whose format has types, or `undefined` for a missing one. A JSON number is a double already when a
 * parser gives it, thus only a `bigint` still has the digits of a longer integer.
 */
export function readTypedCell(value: unknown): string | number | undefined {
    if (typeof value === "string") return value;
    if (typeof value === "number") return Number.isNaN(value) ? undefined : value;
    if (typeof value === "bigint") return value > LARGEST_INTEGER || value < -LARGEST_INTEGER ? String(value) : Number(value);
    if (typeof value === "boolean") return String(value);
    return value instanceof Date ? value.toISOString() : undefined;
}

function isRoundedToLimit(digits: string, value: number): boolean {
    return Math.abs(value) === LARGEST_INTEGER && digits !== String(LARGEST_INTEGER);
}

function holdsNonZero(digits: string): boolean {
    for (const digit of digits) if (digit !== "0" && digit !== ".") return true;
    return false;
}

/** The text without the spaces around it. `trim` also removes a tab and a line end, which are no part of a numeral. */
function withoutSpaces(text: string): string {
    let start = 0;
    let end = text.length;
    while (start < end && text[start] === " ") start += 1;
    while (end > start && text[end - 1] === " ") end -= 1;
    return text.slice(start, end);
}
