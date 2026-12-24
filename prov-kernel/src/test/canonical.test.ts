import { describe, expect, test } from "bun:test";

import { isWhole } from "../canonical.js";

describe("a schema kept a value as it is", () => {
    test.each<[name: string, parsed: unknown, value: unknown, isKept: boolean]>([
        ["a copy", { a: [1, { b: null }] }, { a: [1, { b: null }] }, true],
        ["another order of the fields", { b: 2, a: 1 }, { a: 1, b: 2 }, true],
        ["a field less", { a: 1 }, { a: 1, b: 2 }, false],
        ["a field more", { a: 1, b: 2 }, { a: 1 }, false],
        ["a field more with no value", { a: 1, b: undefined }, { a: 1 }, false],
        ["a field more in an item of a list", [{ a: 1, b: 2 }], [{ a: 1 }], false],
        ["an item more", [1, 2], [1], false],
        ["a list for an object", [], {}, false],
        ["an object for a list", { 0: 1 }, [1], false],
        ["a field __proto__ that the copy lost", {}, JSON.parse('{"__proto__":{}}'), false],
    ])("%s", (_, parsed, value, isKept) => {
        expect(isWhole(parsed, value)).toBe(isKept);
    });
});
