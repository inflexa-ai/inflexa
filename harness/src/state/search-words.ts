/**
 * The words of a search, and the place of a word in a text.
 *
 * The statement of the search splits each text with the same rule in SQL. The rule names only ASCII characters, thus the
 * locale of a database does not change it.
 */

import { err, ok, type Result } from "neverthrow";
import { wordIndex } from "../lib/text.js";

export const MAX_SEARCH_WORDS = 16;

/** The most characters of the text that a reason of a hit gives. */
export const REASON_TEXT_CHARS = 400;

export type TooManyWords = { readonly type: "too_many_words"; readonly limit: number };

export type SearchWord = {
    /** As the person typed it, with no quotes. */
    readonly typed: string;
    /** {@link needleOf} the typed text. Only a quoted text has more than one word. */
    readonly needle: string;
    /** The longest of the words in lower case. A text that matches holds it in lower case. */
    readonly longest: string;
};

export type Span = { readonly start: number; readonly length: number };

const isBetween = (character: string, first: string, last: string): boolean => character >= first && character <= last;
const isLower = (character: string): boolean => isBetween(character, "a", "z");
const isUpper = (character: string): boolean => isBetween(character, "A", "Z");

/** An ASCII character that is no letter and no digit. */
function isSeparator(character: string): boolean {
    return isBetween(character, "\0", "\x7f") && !isLower(character) && !isUpper(character) && !isBetween(character, "0", "9");
}

/** The place of each word of the text. A separator, and a change from a lower to an upper letter, ends a word. */
function spansOf(text: string): Span[] {
    const spans: Span[] = [];
    let start = 0;
    for (let at = 0; at <= text.length; at++) {
        const ends = at === text.length || isSeparator(text.charAt(at));
        if (!ends && !(at > start && isLower(text.charAt(at - 1)) && isUpper(text.charAt(at)))) continue;
        if (at > start) spans.push({ start, length: at - start });
        start = ends ? at + 1 : at;
    }
    return spans;
}

const textAt = (text: string, { start, length }: Span): string => text.slice(start, start + length);

function wordsOf(text: string): string[] {
    return spansOf(text).map((span) => textAt(text, span));
}

/** The words of a text in lower case, with one space between two words. */
export function splitText(text: string): string {
    return wordsOf(text).join(" ").toLowerCase();
}

/**
 * What a split text with a space before and after it holds when it matches: the words of `text` next to each other. The
 * last one matches the start of a word, but a last word of one typed character is a whole word.
 */
export function needleOf(text: string): string {
    const last = wordsOf(text).at(-1) ?? "";
    return ` ${splitText(text)}${Array.from(last).length === 1 ? " " : ""}`;
}

/**
 * The different words of a typed text, in the typed order. A text in double quotes is one entry, which matches its words
 * in their order with nothing between them. A quote with no partner is a separator.
 */
export function searchWordsOf(text: string): Result<readonly SearchWord[], TooManyWords> {
    const parts = text.replaceAll("\0", " ").split('"');
    // A text between two quotes has an odd index, and a part follows it.
    const typedWords = parts.flatMap((part, index) => (index % 2 === 1 && index < parts.length - 1 ? [part.trim()] : wordsOf(part)));
    const words = new Map<string, SearchWord>();
    for (const typed of typedWords) {
        const needle = needleOf(typed);
        const longest = needle.split(" ").reduce((best, word) => (word.length > best.length ? word : best));
        if (longest !== "" && !words.has(needle)) words.set(needle, { typed, needle, longest });
    }
    return words.size > MAX_SEARCH_WORDS ? err({ type: "too_many_words", limit: MAX_SEARCH_WORDS }) : ok([...words.values()]);
}

/** The first place in the text that the word matches. */
export function findWord(text: string, { needle }: SearchWord): Span | null {
    const isWhole = needle.endsWith(" ");
    // Not `trim`: a space that is not ASCII is a part of a word.
    const words = needle.slice(1, isWhole ? -1 : undefined).split(" ");
    const before = words.slice(0, -1);
    const end = words.at(-1) ?? "";
    const spans = spansOf(text);
    const lowered = spans.map((span) => textAt(text, span).toLowerCase());
    for (const [at, first] of spans.entries()) {
        const last = spans[at + before.length];
        const lastWord = lowered[at + before.length];
        if (last === undefined || lastWord === undefined) return null;
        const holds = before.every((word, index) => lowered[at + index] === word) && (isWhole ? lastWord === end : lastWord.startsWith(end));
        // The lower form of a letter can be longer than the letter.
        if (holds) return { start: first.start, length: last.start + Math.min(end.length, last.length) - first.start };
    }
    return null;
}

/** The mark at each end where a sentence is cut. */
const CUT = "…";
const SENTENCES = new Intl.Segmenter("en", { granularity: "sentence" });

/** The sentence of the text that holds the span, at most {@link REASON_TEXT_CHARS} characters, and the span in it. */
export function sentenceAround(text: string, { start, length }: Span): { readonly text: string } & Span {
    const segments = SENTENCES.segment(text);
    const from = segments.containing(start)?.index ?? 0;
    const last = segments.containing(start + length - 1);
    const to = last === undefined ? text.length : last.index + last.segment.trimEnd().length;
    if (to - from <= REASON_TEXT_CHARS) return { text: text.slice(from, to), start: start - from, length };

    const room = REASON_TEXT_CHARS - 2 * CUT.length;
    const before = Math.max(0, Math.floor((room - length) / 2));
    const first = Math.max(from, Math.min(start - before, to - room));
    const cutFrom = wordIndex(text, first, 1, start);
    const cutTo = wordIndex(text, first + room, -1, start + length);
    const [head, tail] = [cutFrom > from ? CUT : "", cutTo < to ? CUT : ""];
    return { text: `${head}${text.slice(cutFrom, cutTo)}${tail}`, start: start - cutFrom + head.length, length: Math.min(length, cutTo - start) };
}
