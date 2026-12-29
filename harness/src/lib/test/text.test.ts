import { describe, expect, it } from "bun:test";

import { hasLoneHighSurrogate } from "./text-shapes.js";
import { cutText, wordIndex } from "../text.js";

const GENES = Array.from({ length: 40 }, (_, at) => `SMG${String(101 + at)}`);
const LIST = GENES.join(" ");

function namesOf(text: string): string[] {
    return text
        .replace("… (cut)", "")
        .split(" ")
        .filter((name) => name !== "");
}

describe("cutText", () => {
    it("gives only whole words at each limit, says that it is cut, and stays in the limit", () => {
        for (let max = 40; max < LIST.length; max += 1) {
            const cut = cutText(LIST, max);
            expect(cut.length).toBeLessThanOrEqual(max);
            expect(cut).toEndWith("… (cut)");
            expect(namesOf(cut).filter((name) => !GENES.includes(name))).toEqual([]);
        }
    });

    it("leaves a text within the limit as it is", () => {
        expect(cutText(LIST, LIST.length)).toBe(LIST);
    });

    it("says where the rest is", () => {
        expect(cutText(LIST, 60, "read the finding for the rest")).toBe("SMG101 SMG102 SMG103… (cut, read the finding for the rest)");
    });

    it("keeps the start of a text with no space near the limit, and marks it", () => {
        expect(cutText("a".repeat(300), 100)).toBe(`${"a".repeat(93)}… (cut)`);
        expect(cutText(`Read: ${"a".repeat(300)}`, 100)).toBe(`Read: ${"a".repeat(87)}… (cut)`);
    });

    it("never divides a character of two units", () => {
        for (let max = 20; max < 30; max += 1) expect(hasLoneHighSurrogate(cutText("🧬".repeat(50), max))).toBe(false);
    });

    it("gives no text when the limit has no room for the mark", () => {
        expect(cutText(LIST, 5)).toBe("");
    });
});

describe("wordIndex", () => {
    it("moves an index out of a word, back or on, and leaves an index between two words", () => {
        const text = "SMG107 SMG109 SMG110";
        expect(text.slice(0, wordIndex(text, 12, -1))).toBe("SMG107 ");
        expect(text.slice(wordIndex(text, 12, 1))).toBe(" SMG110");
        expect(wordIndex(text, 13, -1)).toBe(13);
        expect(wordIndex(text, 13, 1)).toBe(13);
    });
});
