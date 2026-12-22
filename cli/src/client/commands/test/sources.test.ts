import { describe, expect, test } from "bun:test";

import type { ItemView } from "../../../api/sources.ts";
import { matchTypedRef } from "../sources.ts";

function item(id: string, entry: string, path: string): ItemView {
    return { id, entry, path, isDir: false, standing: false, state: { kind: "new" } };
}

describe("matchTypedRef", () => {
    const items = [item("i1", "y/counts.csv", "/b/y/counts.csv"), item("i2", "raw", "/Volumes/lab/raw"), item("i3", "x.csv", "D:\\DONN\u00c9ES\\x.csv")];

    test("an entry matches with no regard to case, and a path matches its stored path or its real path", () => {
        expect(matchTypedRef(items, "Y/COUNTS.CSV", "/work/Y/COUNTS.CSV", null).map((m) => m.id)).toEqual(["i1"]);
        expect(matchTypedRef(items, "/Volumes/lab/raw", "/Volumes/lab/raw", null).map((m) => m.id)).toEqual(["i2"]);
        expect(matchTypedRef(items, "link", "/work/link", "/b/y/counts.csv").map((m) => m.id)).toEqual(["i1"]);
        expect(matchTypedRef(items, "/Volumes/LAB/raw", "/Volumes/LAB/raw", null)).toEqual([]);
    });

    test("a win32 path that does not resolve matches with no regard to case, and gives each match of the fold", () => {
        expect(matchTypedRef(items, "d", "D:\\donn\u00e9es\\X.CSV", null).map((m) => m.id)).toEqual(["i3"]);
        const twins = [item("a", "x.csv", "D:\\stra\u00dfe\\x.csv"), item("b", "strasse/x.csv", "D:\\strasse\\x.csv")];
        expect(matchTypedRef(twins, "d", "D:\\STRASSE\\x.csv", null).map((m) => m.id)).toEqual(["a", "b"]);
        expect(matchTypedRef(twins, "d", "D:\\strasse\\x.csv", null).map((m) => m.id)).toEqual(["b"]);
        expect(matchTypedRef(twins, "d", "D:\\STRASSE\\x.csv", "D:\\STRASSE\\x.csv")).toEqual([]);
    });
});
