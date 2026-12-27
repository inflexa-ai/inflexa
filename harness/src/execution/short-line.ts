/** The short lines that a list shows: the result of a step, and what an analysis is about. */

import { singleLineOf } from "../input-sanitization.js";

export const MAX_SHORT_LINE_CHARS = 100;

/** The text as one line, or `undefined` for a text that is empty or too long. A cut line would say something else. */
export function shortLineOf(text: string | undefined): string | undefined {
    if (text === undefined) return undefined;
    const line = singleLineOf(text, Number.POSITIVE_INFINITY).split(" ").filter(Boolean).join(" ");
    return line.length === 0 || line.length > MAX_SHORT_LINE_CHARS ? undefined : line;
}

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- no parser finds the numbers inside prose.
const NUMBER = /\d+(?:,\d{3})*(?:\.\d+)?(?:e[-+]?\d+)?/gi;

const numbersIn = (text: string): string[] => (text.match(NUMBER) ?? []).map((number) => number.replaceAll(",", "").toLowerCase());

/** The result line of a step, when the summary has each number of it. The summary takes its numbers from the files of the step. */
export function resultLineOf(line: string | undefined, summary: string): string | undefined {
    const short = shortLineOf(line);
    if (short === undefined) return undefined;
    const known = new Set(numbersIn(summary));
    return numbersIn(short).every((number) => known.has(number)) ? short : undefined;
}
