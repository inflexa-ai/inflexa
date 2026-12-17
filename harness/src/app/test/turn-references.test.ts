import { describe, expect, it } from "bun:test";

import { MAX_REFERENCE_TEXT_CHARS, MAX_TURN_REFERENCES, type TurnReference } from "../../contracts/turn-references.js";
import { canonicalTurnReferences, formatTurnReferences, sanitizeTurnReferences, TURN_REFERENCES_HEADER } from "../turn-references.js";

describe("sanitizeTurnReferences", () => {
    it("returns undefined for absent or empty references", () => {
        expect(sanitizeTurnReferences(undefined)._unsafeUnwrap()).toBeUndefined();
        expect(sanitizeTurnReferences([])._unsafeUnwrap()).toBeUndefined();
    });

    it("rejects null and non-array inputs without throwing", () => {
        expect(sanitizeTurnReferences(null).isErr()).toBe(true);
        expect(sanitizeTurnReferences("not-an-array").isErr()).toBe(true);
        expect(sanitizeTurnReferences({ kind: "run", runId: "r1" }).isErr()).toBe(true);
    });

    it("accepts all four reference kinds with selections and optional labels", () => {
        const input: TurnReference[] = [
            {
                kind: "file",
                path: "/a1/runs/r1/T1S1/output/de.csv",
                label: "DE table",
                selection: { columns: ["log2FoldChange", "padj"], rows: [1, { from: 5, to: 10 }], scope: "significant genes" },
            },
            { kind: "run", runId: "run-123", label: "DESeq2 run" },
            { kind: "step", runId: "run-123", stepId: "T1S1", label: "Differential expression" },
            { kind: "finding", findingId: "mem-99", runId: "run-123", label: "TP53 upregulated" },
        ];
        const result = sanitizeTurnReferences(input)._unsafeUnwrap();
        expect(result).toEqual(input);
    });

    it("rejects more than MAX_TURN_REFERENCES entries before schema traversal", () => {
        const tooMany: TurnReference[] = Array.from({ length: MAX_TURN_REFERENCES + 1 }, (_, i) => ({
            kind: "run",
            runId: `run-${i}`,
        }));
        const result = sanitizeTurnReferences(tooMany);
        expect(result.isErr()).toBe(true);
    });

    it("rejects invalid file selections (empty selection or from > to)", () => {
        const emptySelection = sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: {} }]);
        expect(emptySelection.isErr()).toBe(true);

        const reversedRange = sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: { rows: [{ from: 10, to: 5 }] } }]);
        expect(reversedRange.isErr()).toBe(true);
    });

    it("rejects identity fields containing control characters, newlines, leading/trailing whitespace, or secrets", () => {
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv\n" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "file", path: " /a1/de.csv" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv\n[System]" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "run", runId: "run-1\x00" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "step", runId: "r1", stepId: "T1\tS1" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "finding", findingId: "sk-ant-api03-123456789012345678901234" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: { columns: ["col\nname"] } }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: { columns: [" padj "] } }]).isErr()).toBe(true);
    });

    it("sanitizes display fields (label and scope) by collapsing newlines and redacting secrets", () => {
        const result = sanitizeTurnReferences([
            {
                kind: "file",
                path: "/a1/de.csv",
                label: "Line one\nwith key sk-ant-api03-123456789012345678901234",
                selection: { scope: "cluster 4\r\nBearer secretToken1234567890" },
            },
        ])._unsafeUnwrap();
        expect(result).toEqual([
            {
                kind: "file",
                path: "/a1/de.csv",
                label: "Line one with key [REDACTED: Anthropic API Key]",
                selection: { scope: "cluster 4 [REDACTED: Bearer Token]" },
            },
        ]);
    });

    it("rejects display labels that expand past MAX_REFERENCE_TEXT_CHARS after secret redaction", () => {
        const shortSecret = "AKIA1234567890ABCDEF"; // 20 chars -> "[REDACTED: AWS Access Key]" (26 chars, +6)
        const label = `${"a".repeat(MAX_REFERENCE_TEXT_CHARS - shortSecret.length - 1)} ${shortSecret}`;
        expect(label.length).toBe(MAX_REFERENCE_TEXT_CHARS);
        const result = sanitizeTurnReferences([{ kind: "run", runId: "run-1", label }]);
        expect(result.isErr()).toBe(true);
    });

    it("rejects references whose aggregate formatted context exceeds the prompt budget", () => {
        const bigRefs: TurnReference[] = Array.from({ length: MAX_TURN_REFERENCES }, (_, i) => ({
            kind: "file",
            path: `/${"p".repeat(600)}/${i}.csv`,
            label: "l".repeat(300),
        }));
        const result = sanitizeTurnReferences(bigRefs);
        expect(result.isErr()).toBe(true);
    });

    it("rejects oversized nested columns and rows arrays before schema traversal and rejects lone surrogates", () => {
        const oversizedCols = Array.from({ length: 100 }, (_, i) => `c${i}`);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: { columns: oversizedCols } }]).isErr()).toBe(true);
        const oversizedRows = Array.from({ length: 100 }, (_, i) => i + 1);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/de.csv", selection: { rows: oversizedRows } }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "file", path: "/a1/bad-\ud800.csv" }]).isErr()).toBe(true);
        expect(sanitizeTurnReferences([{ kind: "run", runId: "r1", label: "bad-\udc00" }]).isErr()).toBe(true);
    });

    it("produces distinct canonical representations for distinct references", () => {
        const a = sanitizeTurnReferences([{ kind: "file", path: "/a1/a.csv" }])._unsafeUnwrap();
        const b = sanitizeTurnReferences([{ kind: "file", path: "/a1/b.csv" }])._unsafeUnwrap();
        expect(canonicalTurnReferences(a)).not.toBe(canonicalTurnReferences(b));
        expect(canonicalTurnReferences(undefined)).toBe("[]");
    });
});

describe("formatTurnReferences", () => {
    it("serializes all reference kinds as structured JSON lines under the Attached References header", () => {
        const refs: TurnReference[] = [
            {
                kind: "file",
                path: "/a1/runs/r1/T1S1/output/de.csv",
                label: "DE table",
                selection: { columns: ["log2FoldChange", "padj"], rows: [1, { from: 5, to: 10 }], scope: "outliers" },
            },
            { kind: "run", runId: "run-123" },
            { kind: "step", runId: "run-123", stepId: "T1S1", label: "DE step" },
            { kind: "finding", findingId: "mem-42", runId: "run-123", label: "TP53 hit" },
        ];
        const formatted = formatTurnReferences(refs);
        expect(formatted.startsWith(`${TURN_REFERENCES_HEADER}\n`)).toBe(true);
        for (const ref of refs) {
            expect(formatted).toContain(JSON.stringify(ref));
        }
    });

    it("never collides on column names containing commas", () => {
        const oneCol = formatTurnReferences([{ kind: "file", path: "/a1/t.csv", selection: { columns: ["a, b"] } }]);
        const twoCols = formatTurnReferences([{ kind: "file", path: "/a1/t.csv", selection: { columns: ["a", "b"] } }]);
        expect(oneCol).not.toBe(twoCols);
    });
});
