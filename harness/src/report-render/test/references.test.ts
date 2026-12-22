import { describe, expect, it } from "bun:test";

import type { Reference } from "../../contracts/report-reference.js";
import { ReferenceLedger } from "../references.js";

describe("ReferenceLedger.mark", () => {
    it("numbers references by first appearance", () => {
        const first: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 0 } };
        const second: Reference = { kind: "artifact-value", path: "runs/r1/b.csv", hash: "sha256:bbb", locator: { column: "padj", row: 1 } };
        const ledger = new ReferenceLedger();
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.mark(second)).toBe(2);
        // The first reference keeps its number, thus a second appearance adds no entry.
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.entries().length).toBe(2);
    });

    it("dedupes two field-identical references built with different key orders", () => {
        const first: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 3 } };
        // The same fields as `first`, with a different key order at the top level and inside the locator.
        const second: Reference = { hash: "sha256:aaa", locator: { row: 3, column: "padj" }, path: "runs/r1/a.csv", kind: "artifact-value" };
        const ledger = new ReferenceLedger();
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.mark(second)).toBe(1);
        expect(ledger.entries().length).toBe(1);
    });

    it("distinguishes two references that differ in one field", () => {
        const first: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 3 } };
        const second: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 4 } };
        const ledger = new ReferenceLedger();
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.mark(second)).toBe(2);
    });

    it("counts an artifact and a paper in one ladder", () => {
        const artifact: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 0 } };
        const paper: Reference = { kind: "citation", idKind: "pmid", id: "12345", raw: "Doe 2020" };
        const table: Reference = { kind: "artifact-table", path: "runs/r1/b.csv", hash: "sha256:bbb" };
        const secondPaper: Reference = { kind: "citation", idKind: "pmid", id: "999", raw: "Roe 2021" };
        const ledger = new ReferenceLedger();

        // One page carries one sequence. Thus the number of a marker states where its entry sits, and the
        // kind of the reference changes nothing.
        expect(ledger.mark(artifact)).toBe(1);
        expect(ledger.mark(paper)).toBe(2);
        expect(ledger.mark(table)).toBe(3);
        expect(ledger.mark(secondPaper)).toBe(4);
        expect(ledger.entries().map((entry) => entry.kind)).toEqual(["artifact-value", "citation", "artifact-table", "citation"]);
    });

    it("gives one number to one paper that two references name with different display text", () => {
        const first: Reference = { kind: "citation", idKind: "pmid", id: "26997480", raw: "Hugo W, et al. Science. 2016." };
        const second: Reference = { kind: "citation", idKind: "pmid", id: "26997480", raw: "Hugo 2016" };
        const ledger = new ReferenceLedger();

        // The key names the paper, thus the identity of a citation reads the key and never the
        // serialization. A serialization identity would give one paper two numbers here.
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.mark(second)).toBe(1);
        expect(ledger.entries().length).toBe(1);
    });

    it("keeps two locators of one artifact apart", () => {
        const first: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 0 } };
        const second: Reference = { kind: "artifact-value", path: "runs/r1/a.csv", hash: "sha256:aaa", locator: { column: "padj", row: 1 } };
        const ledger = new ReferenceLedger();

        // An artifact identity keeps the whole serialization, because one file holds many cells.
        expect(ledger.mark(first)).toBe(1);
        expect(ledger.mark(second)).toBe(2);
    });
});
