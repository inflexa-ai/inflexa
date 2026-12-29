/**
 * Text shapes shared across module families: whitespace runs, line
 * boundaries, separator cuts, trailing cutsets, and the all-one-class
 * predicates. Each is built on the string methods, so no pattern exists
 * here.
 */

const WHITESPACE = "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";

export function isWhitespace(char: string): boolean {
    return WHITESPACE.includes(char);
}

/** Collapse every run of whitespace to one space and trim both ends. */
export function collapseWhitespace(text: string): string {
    let out = "";
    let inWhitespaceRun = false;
    for (const char of text) {
        if (isWhitespace(char)) {
            inWhitespaceRun = true;
            continue;
        }
        if (inWhitespaceRun && out.length > 0) out += " ";
        inWhitespaceRun = false;
        out += char;
    }
    return out;
}

/** Split on CRLF or LF; a `\r` not followed by `\n` stays in its line. */
export function splitLines(text: string): string[] {
    return text.split("\n").map((line, index, lines) => (index < lines.length - 1 && line.endsWith("\r") ? line.slice(0, -1) : line));
}

/** The text before the first occurrence of any character of `separators`. */
export function firstSegmentOf(text: string | undefined, separators: string): string | undefined {
    if (text === undefined) return undefined;
    let end = text.length;
    for (const separator of separators) {
        const at = text.indexOf(separator);
        if (at >= 0 && at < end) end = at;
    }
    return text.slice(0, end);
}

/** Whether any character of `text` is whitespace. */
export function hasWhitespace(text: string): boolean {
    return Array.from(text).some(isWhitespace);
}

/** Strip every trailing character that appears in `cutset`. */
export function trimTrailingOf(text: string, cutset: string): string {
    let end = text.length;
    while (end > 0 && cutset.includes(text.charAt(end - 1))) end--;
    return text.slice(0, end);
}

function isAsciiDigit(char: string): boolean {
    return char >= "0" && char <= "9";
}

const HEX_DIGITS = "0123456789abcdefABCDEF";

/** Whether every character of `text` is a decimal digit; the empty text is all digits. */
export function isAllDigits(text: string): boolean {
    return Array.from(text).every(isAsciiDigit);
}

/** Whether every character of `text` is a hexadecimal digit; the empty text is all hex. */
export function isAllHex(text: string): boolean {
    return Array.from(text).every((char) => HEX_DIGITS.includes(char));
}

/** The dash-separated calendar form `YYYY-MM-DD`; the digit runs stay unchecked against the calendar. */
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- a zod `.regex` is the only form that reaches the JSON Schema `pattern` of a model-facing tool input.
export const ISO_DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Free text of a person or of another agent as the harness gives it to an agent or stores it: no control character,
 * no line or paragraph separator, no bidi format character, no byte order mark, no lone surrogate, and at most
 * `maxChars` characters. Free text must not carry a hidden instruction into the context of an agent, and a Postgres
 * text value cannot hold NUL or a lone surrogate.
 */
export function cleanFreeText(text: string, maxChars: number): string {
    const kept = Array.from(text).filter((char) => {
        const code = char.codePointAt(0) ?? 0;
        if (code < 0x20 || (code >= 0x7f && code < 0xa0)) return false;
        if (code === 0x2028 || code === 0x2029) return false;
        if (code === 0x061c || code === 0x200e || code === 0x200f) return false;
        if (code >= 0x202a && code <= 0x202e) return false;
        if (code >= 0x2066 && code <= 0x2069) return false;
        if (code >= 0xd800 && code <= 0xdfff) return false;
        return code !== 0xfeff;
    });
    return kept.slice(0, maxChars).join("");
}

/** Move `index` by one unit toward `direction` when it falls between the two halves of a surrogate pair. */
export function pairSafeIndex(text: string, index: number, direction: -1 | 1): number {
    if (index <= 0 || index >= text.length) return index;
    const before = text.charCodeAt(index - 1);
    const after = text.charCodeAt(index);
    const splitsPair = before >= 0xd800 && before <= 0xdbff && after >= 0xdc00 && after <= 0xdfff;
    return splitsPair ? index + direction : index;
}

/** How far a cut moves to find a space. A sequence and a long id have none near the cut, and they are cut where they are. */
const WORD_REACH = 200;

/**
 * The index nearest to `index` toward `direction` that divides no word. A model completes a divided name: from
 * `SMG107–SMG10` it made SMG110. With no space near `index`, or only past `stop`, the index stays, off the middle of a
 * surrogate pair.
 */
export function wordIndex(text: string, index: number, direction: -1 | 1, stop?: number): number {
    if (index <= 0 || index >= text.length) return index;
    const kept = direction < 0 ? index : text.length - index;
    const reach = Math.min(WORD_REACH, Math.floor(kept / 2));
    for (let moved = 0; moved <= reach; moved += 1) {
        const at = index + direction * moved;
        if (stop !== undefined && (stop - at) * direction < 0) break;
        if (isWhitespace(text.charAt(at)) || isWhitespace(text.charAt(at - 1))) return at;
    }
    return pairSafeIndex(text, index, direction);
}

const CUT_MARK = "… (cut)";

/**
 * The one cut of a text for a model: at most `max` characters with the mark, cut at a space, and the mark says that it is
 * cut. `rest` says where the whole text is, for example `read the finding for the rest`.
 */
export function cutText(text: string, max: number, rest?: string): string {
    if (text.length <= max) return text;
    const mark = rest === undefined ? CUT_MARK : `… (cut, ${rest})`;
    const room = max - mark.length;
    return room < 0 ? "" : `${text.slice(0, wordIndex(text, room, -1)).trimEnd()}${mark}`;
}

/** The start and the end of a text, with a line between them that states the cut: at most `max` characters together, and no word is divided. */
export function cutMiddle(text: string, max: number): string {
    if (text.length <= max) return text;
    const line = (cut: number): string => `\n[... ${String(cut)} characters cut ...]\n`;
    const half = Math.max(0, Math.floor((max - line(text.length).length) / 2));
    const head = wordIndex(text, half, -1);
    const tail = wordIndex(text, text.length - half, 1);
    return `${text.slice(0, head)}${line(tail - head)}${text.slice(tail)}`;
}

/** The first `maxNames` names of a list, joined, at most `max` characters. A cut list ends after a whole name, because a name can hold spaces. */
export function cutList(names: readonly string[], max: number, maxNames = names.length): string {
    const shown = names.slice(0, maxNames);
    const joined = shown.join(", ");
    if (joined.length <= max && shown.length === names.length) return joined;
    let end = 0;
    for (const [at, name] of shown.entries()) {
        const next = end + (at === 0 ? 0 : ", ".length) + name.length;
        if (next + CUT_MARK.length > max) return at === 0 ? cutText(joined, max) : `${joined.slice(0, end)}${CUT_MARK}`;
        end = next;
    }
    return `${joined.slice(0, end)}${CUT_MARK}`;
}
