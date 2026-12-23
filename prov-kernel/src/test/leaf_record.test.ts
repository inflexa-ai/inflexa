import { describe, expect, test } from "bun:test";

import { advanceHead, computeSubjectKey, formatLeafRecord, leafRecordHash, nextLeafRecord, parseLeafRecord, readLeafRecord } from "../leaf_record.js";
import { utf8 } from "./log_entries.js";

const leaf = { kind: "entry", subjectKey: "11".repeat(32), commitment: "22".repeat(32) };

describe("the next leaf of a subject", () => {
    test("the first leaf and the leaf after it continue the chain", () => {
        const first = formatLeafRecord(nextLeafRecord(null, leaf))._unsafeUnwrap();
        const head = advanceHead(null, 5, first)._unsafeUnwrap();
        expect(head).toEqual({ kind: "entry", subjectSeq: 0, leafIndex: 5, leafHash: leafRecordHash(first) });
        const second = nextLeafRecord(head, { ...leaf, kind: "snapshot" });
        expect(second).toEqual({ ...leaf, kind: "snapshot", subjectSeq: 1, prevLeafIndex: 5, prevLeafHash: leafRecordHash(first) });
        expect(advanceHead(head, 9, formatLeafRecord(second)._unsafeUnwrap())._unsafeUnwrap()).toMatchObject({ subjectSeq: 1, leafIndex: 9 });
    });

    test.each([
        ["subjectSeq", { subjectSeq: 2 }],
        ["prevLeafIndex", { prevLeafIndex: 6 }],
        ["prevLeafHash", { prevLeafHash: "33".repeat(32) }],
    ])("another %s does not continue the chain", (_field, change) => {
        const head = { kind: "entry", subjectSeq: 0, leafIndex: 5, leafHash: "44".repeat(32) };
        const record = formatLeafRecord({ ...nextLeafRecord(head, leaf), ...change })._unsafeUnwrap();
        expect(advanceHead(head, 9, record)._unsafeUnwrapErr()).toEqual({ type: "chain" });
    });
});

test("a leaf has a higher index than the leaf before it", () => {
    const head = { kind: "entry", subjectSeq: 0, leafIndex: 5, leafHash: "44".repeat(32) };
    const second = formatLeafRecord(nextLeafRecord(head, leaf))._unsafeUnwrap();
    expect(advanceHead(head, 6, second).isOk()).toBe(true);
    for (const index of [5, 3, -1, 6.5, Number.NaN]) expect(advanceHead(head, index, second)._unsafeUnwrapErr()).toEqual({ type: "chain" });
    expect(advanceHead(null, -1, formatLeafRecord(nextLeafRecord(null, leaf))._unsafeUnwrap())._unsafeUnwrapErr()).toEqual({ type: "chain" });
});

describe("formatLeafRecord", () => {
    test.each([
        ["kind", { kind: "witness-note" }],
        ["lines", { kind: "entry\nx" }],
        ["number", { subjectSeq: 1.5 }],
        ["hash", { commitment: "AB".repeat(32) }],
        ["fields", { subjectSeq: 1 }],
    ])("refuses a record that breaks the rule %s: %p", (type, change) => {
        expect(formatLeafRecord({ ...nextLeafRecord(null, leaf), ...change })._unsafeUnwrapErr()).toMatchObject({ type });
    });
});

describe("a leaf record from its bytes", () => {
    const record = formatLeafRecord(nextLeafRecord(null, leaf))._unsafeUnwrap();
    const lineStart = (line: number): number => record.split("\n").slice(0, line).join("\n").length + (line === 0 ? 0 : 1);

    test("the bytes of a record give the record", () => {
        expect(readLeafRecord(utf8(record))._unsafeUnwrap()).toEqual(parseLeafRecord(record)._unsafeUnwrap());
    });

    test("a byte order mark is refused, and the usual decoder does not see it", () => {
        const marked = Uint8Array.of(0xef, 0xbb, 0xbf, ...utf8(record));
        expect(new TextDecoder().decode(marked)).toBe(record);
        expect(readLeafRecord(marked)._unsafeUnwrapErr()).toEqual({ type: "header" });
    });

    test.each([
        ["header", 0],
        ["kind", 1],
        ["hash", 2],
        ["number", 3],
        ["number", 4],
        ["hash", 5],
        ["hash", 6],
        ["lines", 7],
    ])("a byte that is not UTF-8 gives the reason %s of its line %d", (type, line) => {
        const bytes = utf8(record);
        const insert = (at: number, byte: number): Uint8Array => Uint8Array.of(...bytes.slice(0, at), byte, ...bytes.slice(at));
        // 0xe2 starts a character of three bytes, and a decoder must not take the line feed as a part of it.
        for (const wrong of [0xff, 0xe2]) {
            expect(readLeafRecord(insert(lineStart(line), wrong))._unsafeUnwrapErr()).toMatchObject({ type });
            expect(readLeafRecord(insert(lineStart(line + 1) - 1, wrong))._unsafeUnwrapErr()).toMatchObject({ type });
        }
    });
});

test("a subject id with a lone surrogate has no subject key", () => {
    const salt = new Uint8Array(32);
    expect(computeSubjectKey(salt, "a\ud800")._unsafeUnwrapErr()).toEqual({ type: "subject-id" });
    expect(computeSubjectKey(salt, "a\u{1f600}").isOk()).toBe(true);
});
