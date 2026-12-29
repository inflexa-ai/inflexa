import { describe, expect, it } from "bun:test";

import { hasLoneHighSurrogate } from "./text-shapes.js";
import { cutList, cutMiddle, cutText, wordIndex } from "../text.js";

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

    it("does not move past the part that must stay", () => {
        const text = "SMG107 SMG109 SMG110";
        expect(wordIndex(text, 9, 1, 11)).toBe(9);
        expect(wordIndex(text, 12, -1, 8)).toBe(12);
    });
});

describe("cutMiddle", () => {
    it("keeps the start and the end with the line of the cut in the limit, and divides no name", () => {
        const names = Array.from({ length: 200 }, (_, at) => `SMG${String(101 + at)}`);
        const cut = cutMiddle(names.join(" "), 300);
        expect(cut.length).toBeLessThanOrEqual(300);
        expect(cut).toStartWith("SMG101 ");
        expect(cut).toEndWith(" SMG300");
        const [head = "", mark = "", tail = ""] = cut.split("\n");
        expect(mark).toBe(`[... ${String(names.join(" ").length - head.length - tail.length)} characters cut ...]`);
        expect(`${head} ${tail}`.split(" ").filter((name) => name !== "" && !names.includes(name))).toEqual([]);
    });
});

describe("cutList", () => {
    it("gives only whole names, also when a name has spaces", () => {
        expect(cutList(["mean of T1", "mean of T2", "mean of T3"], 28)).toBe("mean of T1… (cut)");
        expect(cutList(["mean of T1", "mean of T2"], 28)).toBe("mean of T1, mean of T2");
    });

    it("reads a table with 20,000 columns one time, and gives the whole names that fit", () => {
        const names = Array.from({ length: 20_000 }, (_, at) => `sample ${String(at)}`);
        const start = performance.now();
        const cut = cutList(names, 200_000);
        // One pass takes about a millisecond. A new text for each name takes seconds.
        expect(performance.now() - start).toBeLessThan(500);
        const shown = cut.slice(0, -"… (cut)".length).split(", ");
        expect(cut.length).toBeLessThanOrEqual(200_000);
        expect(shown.length).toBeGreaterThan(10_000);
        expect(shown).toEqual(names.slice(0, shown.length));
    });

    it("marks the names that are over the count", () => {
        expect(cutList(["T1", "T2", "T3"], 40, 2)).toBe("T1, T2… (cut)");
        expect(cutList(["T1", "T2"], 40, 2)).toBe("T1, T2");
        expect(cutList(["", "", "T3"], 40, 2)).toBe(", … (cut)");
    });

    it("cuts one name that is longer than the limit", () => {
        expect(cutList(["a".repeat(50)], 20)).toBe(`${"a".repeat(13)}… (cut)`);
    });
});
