/** The short lines that a list shows: the result of a step, and what an analysis is about. */

import { hasHiddenCharacter, singleLineOf } from "../input-sanitization.js";

export const MAX_SHORT_LINE_CHARS = 100;

/** The text as one line, or `undefined` for a text that is empty, too long, or has a character that nobody sees. A cut line would say something else. */
export function shortLineOf(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const line = singleLineOf(text, Number.POSITIVE_INFINITY).split(" ").filter(Boolean).join(" ");
    // The column of a run counts characters too, and not UTF-16 units.
    const { length } = Array.from(line);
    return length === 0 || length > MAX_SHORT_LINE_CHARS || hasHiddenCharacter(line) ? undefined : line;
}

// A digit after a letter belongs to a name, for example ISG15.
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- no parser finds the numbers inside prose.
const NUMBER = /(?<![\p{L}\p{N}_])[-+\u2212]?\.?\p{Nd}[\p{Nd},.]*(?:e[-+\u2212]?\p{Nd}+)?/giu;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the one form of a number with separators.
const GROUPED = /^-?\d{1,3}(?:,\d{3})+(?![\d,])/;
// oxlint-disable-next-line eslint-js/no-restricted-syntax -- the comma or the period that ends a clause.
const CLAUSE_END = /[,.]+$/;

function numbersIn(text: string): string[] {
    return (text.match(NUMBER) ?? []).map((written) => {
        const number = written.replace(CLAUSE_END, "").replaceAll("\u2212", "-").replace("+", "").toLowerCase();
        return GROUPED.test(number) ? number.replaceAll(",", "") : number;
    });
}

/** The result line of a step, when the summary has each number of it. The summary takes its numbers from the files of the step. */
export function resultLineOf(line: string | undefined, summary: string): string | undefined {
    const short = shortLineOf(line);
    if (short === undefined) return undefined;
    const known = new Set(numbersIn(summary));
    return numbersIn(short).every((number) => known.has(number)) ? short : undefined;
}
