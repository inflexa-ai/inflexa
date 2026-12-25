import { describe, expect, test } from "bun:test";

import { measureJson } from "../json-size.js";

describe("measureJson", () => {
    test("gives the length of the JSON text of a value with no escapes", () => {
        const value = {
            gene: "TP53",
            scores: [0.1, 2, -3.5, null, true, false],
            nested: { empty: {}, list: [], skipped: undefined },
            when: new Date(0),
            holes: [undefined, () => 1],
        };

        expect(measureJson(value, 1_000)).toEqual({ kind: "within", chars: JSON.stringify(value).length });
    });

    test("gives the exact length with the escapes of each string and each key", () => {
        // A computed `__proto__` is an own key, the same as in a parsed text.
        const value = { 'a "b"\n': ["\u0001\\", "\u00e9 \ud83e\uddec", "\ud800"], ["__proto__"]: { "x\t": "" } };
        const chars = JSON.stringify(value).length;

        expect(measureJson(value, chars, "exact")).toEqual({ kind: "within", chars });
        expect(measureJson(value, chars - 1, "exact")).toEqual({ kind: "over", limit: chars - 1 });
        expect(measureJson(value, chars)).toMatchObject({ kind: "within" });
    });

    test("stops past the limit", () => {
        expect(measureJson({ blob: "x".repeat(100) }, 50)).toEqual({ kind: "over", limit: 50 });
    });

    test("gives a value that JSON cannot carry as unserializable", () => {
        const cycle: Record<string, unknown> = {};
        cycle.self = cycle;

        expect(measureJson({ n: 1n }, 100)).toEqual({ kind: "unserializable", detail: "a bigint has no JSON form" });
        expect(measureJson(cycle, 100)).toEqual({ kind: "unserializable", detail: "the value holds a cycle" });
    });

    test("measures a value that two fields share two times, the way JSON writes it", () => {
        const shared = { a: 1 };
        const value = { left: shared, right: shared };

        expect(measureJson(value, 1_000)).toEqual({ kind: "within", chars: JSON.stringify(value).length });
    });

    test("leaves out the symbol keys", () => {
        const value = { a: "b", [Symbol("record")]: { large: "x".repeat(1_000) } };

        expect(measureJson(value, 100)).toEqual({ kind: "within", chars: JSON.stringify(value).length });
    });
});
