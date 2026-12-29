import { describe, expect, it } from "bun:test";

import { findWord, REASON_TEXT_CHARS, searchWordsOf, sentenceAround, splitText } from "../search-words.js";

const typedOf = (text: string): string[] =>
    searchWordsOf(text)
        ._unsafeUnwrap()
        .map((word) => word.typed);

/** The part of `text` that the one word of `query` marks, or `null` for no match. */
function marked(text: string, query: string): string | null {
    const [word, ...others] = searchWordsOf(query)._unsafeUnwrap();
    if (word === undefined || others.length > 0) throw new Error(`not one word: ${query}`);
    const span = findWord(text, word);
    return span === null ? null : text.slice(span.start, span.start + span.length);
}

describe("the words of a search", () => {
    it.each([
        ["raw counts", ["raw", "counts"]],
        ["raw_counts.csv", ["raw", "counts", "csv"]],
        ["rawCounts", ["raw", "Counts"]],
        ["runs/r1/de-2", ["runs", "r1", "de", "2"]],
        ["(liver), padj", ["liver", "padj"]],
        ["Raw raw RAW", ["Raw"]],
        ['"rawCounts" "raw counts"', ["rawCounts"]],
        ['"a\0b" c\0d', ["a b", "c", "d"]],
        ['"raw_counts" liver', ["raw_counts", "liver"]],
        ['"raw counts', ["raw", "counts"]],
        ['""', []],
        ["---", []],
        ["", []],
        ["Größe", ["Größe"]],
    ])("splits %p", (text, words) => {
        expect(typedOf(text)).toEqual(words);
    });

    it("Seventeen words", () => {
        const words = (count: number): string => Array.from({ length: count }, (_, index) => `w${index}`).join(" ");

        expect(typedOf(words(16))).toHaveLength(16);
        expect(typedOf(`${words(16)} W0`)).toHaveLength(16);
        expect(typedOf(`${words(15)} "a b"`)).toHaveLength(16);
        expect(searchWordsOf(words(17))._unsafeUnwrapErr()).toEqual({ type: "too_many_words", limit: 16 });
        expect(searchWordsOf(`${words(16)} "a b"`)._unsafeUnwrapErr()).toEqual({ type: "too_many_words", limit: 16 });
    });

    it("gives the lower words of a text with one space between them", () => {
        expect(splitText("runs/r1/rawCounts_v2.csv")).toBe("runs r1 raw counts v2 csv");
    });
});

describe("the place of a word", () => {
    it.each([
        ["counts.csv", "count", "count"],
        ["foo bar foo\u00a0", "foo\u00a0", "foo\u00a0"],
        ["discount.csv", "count", null],
        ["discount_count.csv", "count", "count"],
        ["rawCounts.csv", "counts", "Counts"],
        ["TP53", "tp53", "TP53"],
        ["vitamin_c.csv", "c", "c"],
        ["cells.csv", "c", null],
        ["vitaminC", "c", "C"],
        ["raw_counts.csv", '"raw_counts"', "raw_counts"],
        ["counts_raw.csv", '"raw_counts"', null],
        ["raw counts", '"raw_counts"', "raw counts"],
        ["rawCounts.csv", '"raw_count"', "rawCount"],
        ["xraw_counts raw_x counts raw--counts", '"raw_counts"', "raw--counts"],
        ["raw_x_counts", '"raw_counts"', null],
        ["cc_.csv", '"c_"', null],
        ["raw_counts.csv", '"raw c"', null],
        ["raw_c.csv", '"raw c"', "raw_c"],
        ["İx", "İ", null],
        ["İ_x", "İ", "İ"],
        ["raw", '"raw_counts"', null],
        ["the drug (liver)", "liver", "liver"],
        ["İ_counts", "counts", "counts"],
    ])("in %p for %p is %p", (text, query, expected) => {
        expect(marked(text, query)).toBe(expected);
    });

    it("The part to mark", () => {
        const [word] = searchWordsOf("count")._unsafeUnwrap();

        expect(word && findWord("rawCounts.csv", word)).toEqual({ start: 3, length: 5 });
    });
});

describe("the sentence of a word", () => {
    function around(text: string, query: string): { text: string; mark: string } {
        const [word] = searchWordsOf(query)._unsafeUnwrap();
        const span = word && findWord(text, word);
        if (!span) throw new Error("the text does not hold the word");
        const { text: sentence, start, length } = sentenceAround(text, span);
        return { text: sentence, mark: sentence.slice(start, start + length) };
    }

    it.each([
        ["First one. The liver samples. Last one.", "liver", "The liver samples."],
        ["# Title\nThe liver samples\n\nLast one", "liver", "The liver samples"],
        ["Fold change of 2.5 in liver.", "liver", "Fold change of 2.5 in liver."],
        ["One. Two liver", "one", "One."],
        ["One end. Two", '"end. two"', "One end. Two"],
    ])("of %p for %p", (text, query, sentence) => {
        expect(around(text, query).text).toBe(sentence);
    });

    it.each([0, 1_000, 1_990])("A long note, with the word after %i characters", (before) => {
        const text = `${"a ".repeat(before / 2)}liver${" b".repeat((2_000 - before) / 2)}`;

        const { text: sentence, mark } = around(text, "liver");

        expect(sentence.length).toBeLessThanOrEqual(REASON_TEXT_CHARS);
        expect(sentence.length).toBeGreaterThanOrEqual(REASON_TEXT_CHARS - " b".length);
        expect(mark).toBe("liver");
    });

    it("does not cut a character in two", () => {
        const { text, mark } = around(`${"😀".repeat(400)} liver ${"😀".repeat(400)}`, "liver");

        expect(text.length).toBeLessThanOrEqual(REASON_TEXT_CHARS);
        expect(Buffer.from(text).toString()).toBe(text);
        expect(mark).toBe("liver");
    });
});
