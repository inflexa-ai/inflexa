import { describe, expect, it } from "bun:test";
import { hasLoneHighSurrogate } from "../../lib/test/text-shapes.js";

import type { ArtifactFileReference, ArtifactTableReference, ArtifactValueReference, CitationReference } from "../../contracts/report-reference.js";
import type { DraftDocument } from "../draft.js";
import { buildOutline, readBlock } from "../draft-read.js";

const OUTPUT_PATH = "runs/run-1/step-a/output/de.csv";
const OUTPUT_HASH = `sha256:${"a".repeat(64)}`;

function tableReference(): ArtifactTableReference {
    return { kind: "artifact-table", path: OUTPUT_PATH, hash: OUTPUT_HASH };
}

function fileReference(): ArtifactFileReference {
    return { kind: "artifact-file", path: "runs/run-1/step-a/figures/volcano.png", hash: OUTPUT_HASH };
}

function citationReference(): CitationReference {
    return { kind: "citation", idKind: "pmid", id: "12345", raw: "A source." };
}

function valueReference(): ArtifactValueReference {
    return {
        kind: "artifact-value",
        path: OUTPUT_PATH,
        hash: OUTPUT_HASH,
        locator: { column: "padj", rowFilter: { column: "gene", op: "eq", value: "TP53" } },
    };
}

// A draft with two top-level sections, and one nested section inside the first. It exercises the order,
// the depth, and the label of each block kind.
const nestedDraft: DraftDocument = {
    title: "Report",
    sections: [
        {
            kind: "section",
            id: "s1",
            title: "Intro",
            blocks: [
                { kind: "text", id: "t1", content: { prose: "Body text." } },
                {
                    kind: "section",
                    id: "s1a",
                    title: "Background",
                    blocks: [{ kind: "metric", id: "m1", label: "Coverage", value: valueReference() }],
                },
            ],
        },
        {
            kind: "section",
            id: "s2",
            title: "Results",
            blocks: [{ kind: "text", id: "t2", content: { prose: "More text." } }],
        },
    ],
};

describe("buildOutline", () => {
    it("gives one entry for each block in document order, with the depth and the label", () => {
        const outline = buildOutline(nestedDraft);
        expect(outline).toEqual([
            { id: "s1", kind: "section", depth: 0, label: "Intro" },
            { id: "t1", kind: "text", depth: 1, label: "Body text." },
            { id: "s1a", kind: "section", depth: 1, label: "Background" },
            { id: "m1", kind: "metric", depth: 2, label: "Coverage" },
            { id: "s2", kind: "section", depth: 0, label: "Results" },
            { id: "t2", kind: "text", depth: 1, label: "More text." },
        ]);
    });

    it("clips a long claim prose to a label of exactly 80 characters, and marks the clip", () => {
        const longProse = "x".repeat(120);
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Intro",
                    blocks: [{ kind: "claim", id: "c1", content: { prose: longProse }, bindings: [valueReference()] }],
                },
            ],
        };
        const claimEntry = buildOutline(draft).find((entry) => entry.id === "c1");
        expect(claimEntry?.label.length).toBe(80);
        expect(claimEntry?.label).toBe(`${"x".repeat(73)}… (cut)`);
    });

    it("clips a long title, a long caption, and a long note", () => {
        const long = "y".repeat(120);
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: long,
                    blocks: [
                        { kind: "figure", id: "f1", binding: fileReference(), caption: long },
                        { kind: "table", id: "tb1", title: long, binding: tableReference() },
                        { kind: "citation", id: "cit1", binding: citationReference(), note: long },
                        { kind: "metric", id: "m9", label: long, value: valueReference() },
                    ],
                },
            ],
        };
        for (const entry of buildOutline(draft)) {
            expect(Array.from(entry.label).length).toBe(80);
            expect(entry.label.endsWith("… (cut)")).toBe(true);
        }
    });

    it("never splits an astral character across the clip boundary", () => {
        // The astral character sits at UTF-16 offsets 72 and 73, where the mark leaves the cut, thus a slice by code unit would keep the
        // high surrogate alone.
        const prose = `${"y".repeat(72)}\u{1F600}${"z".repeat(50)}`;
        const draft: DraftDocument = {
            title: "Report",
            sections: [{ kind: "section", id: "s1", title: "Intro", blocks: [{ kind: "text", id: "t1", content: { prose } }] }],
        };
        const label = buildOutline(draft).find((entry) => entry.id === "t1")?.label ?? "";
        expect(label).toBe(`${"y".repeat(72)}… (cut)`);
        expect(hasLoneHighSurrogate(label)).toBe(false);
    });

    it("labels a list-only text block with its first item", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Limits",
                    blocks: [
                        {
                            kind: "text",
                            id: "t1",
                            content: { prose: "", list: { ordered: true, items: ["The cohort is small.", "The batch confounds."] } },
                        },
                    ],
                },
            ],
        };

        // The lead sentences are optional, thus an outline of such a block would name nothing without
        // the fallback.
        expect(buildOutline(draft).find((entry) => entry.id === "t1")?.label).toBe("The cohort is small.");
    });

    it("keeps the lead sentence as the label when a text block carries both", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Limits",
                    blocks: [
                        {
                            kind: "text",
                            id: "t1",
                            content: { prose: "Two limits bound the reading.", list: { ordered: true, items: ["The cohort is small."] } },
                        },
                    ],
                },
            ],
        };

        expect(buildOutline(draft).find((entry) => entry.id === "t1")?.label).toBe("Two limits bound the reading.");
    });

    it("skips a first item that holds no text, thus the label names something", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Limits",
                    blocks: [
                        {
                            kind: "text",
                            id: "t1",
                            content: { prose: "", list: { ordered: false, items: [" ", "The cohort is small."] } },
                        },
                    ],
                },
            ],
        };

        // The grammar admits an item of one space, thus the first item can name nothing.
        expect(buildOutline(draft).find((entry) => entry.id === "t1")?.label).toBe("The cohort is small.");
    });

    it("labels a list of blank items with an empty label, the same as an absent field", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Limits",
                    blocks: [{ kind: "text", id: "t1", content: { prose: "", list: { ordered: false, items: [" ", "\t"] } } }],
                },
            ],
        };

        expect(buildOutline(draft).find((entry) => entry.id === "t1")?.label).toBe("");
    });

    it("clips a long first item of a list-only text block", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Limits",
                    blocks: [{ kind: "text", id: "t1", content: { prose: "   ", list: { ordered: false, items: ["x".repeat(120)] } } }],
                },
            ],
        };

        // A prose of whitespace alone names nothing either, thus the item stands in and it clips as prose.
        const label = buildOutline(draft).find((entry) => entry.id === "t1")?.label ?? "";
        expect(Array.from(label).length).toBe(80);
        expect(label.endsWith("… (cut)")).toBe(true);
    });

    it("keeps a label that is exactly the clip length whole, with no marker", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [{ kind: "section", id: "s1", title: "z".repeat(80), blocks: [] }],
        };
        expect(buildOutline(draft)[0]?.label).toBe("z".repeat(80));
    });

    it("carries no binding field on an outline entry", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Intro",
                    blocks: [{ kind: "metric", id: "m1", label: "Coverage", value: valueReference() }],
                },
            ],
        };
        const metricEntry = buildOutline(draft).find((entry) => entry.id === "m1");
        expect(Object.keys(metricEntry ?? {}).sort()).toEqual(["depth", "id", "kind", "label"]);
    });
});

describe("readBlock", () => {
    it("reads an atom in full, with its binding, and elides the stamped hash", () => {
        const found = readBlock(nestedDraft, "m1")._unsafeUnwrap();
        // The pinned snapshot owns the hash, thus the agent never reads a value that it could mistype.
        expect(found).toEqual({
            kind: "metric",
            id: "m1",
            label: "Coverage",
            value: { kind: "artifact-value", path: OUTPUT_PATH, locator: { column: "padj", rowFilter: { column: "gene", op: "eq", value: "TP53" } } },
        });
    });

    it("elides the hash of every binding of a claim, and of each derivation input", () => {
        const draft: DraftDocument = {
            title: "Report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Results",
                    blocks: [
                        {
                            kind: "claim",
                            id: "c1",
                            content: { prose: "The signal holds." },
                            bindings: [
                                citationReference(),
                                tableReference(),
                                {
                                    kind: "derivation",
                                    op: "ratio",
                                    inputs: [valueReference(), valueReference()],
                                },
                            ],
                        },
                    ],
                },
            ],
        };

        const found = readBlock(draft, "c1")._unsafeUnwrap();

        expect(JSON.stringify(found)).not.toContain(OUTPUT_HASH);
        // A citation pins no artifact, thus the read gives it whole.
        expect(found).toEqual({
            kind: "claim",
            id: "c1",
            content: { prose: "The signal holds." },
            bindings: [
                citationReference(),
                { kind: "artifact-table", path: OUTPUT_PATH },
                {
                    kind: "derivation",
                    op: "ratio",
                    inputs: [
                        { kind: "artifact-value", path: OUTPUT_PATH, locator: { column: "padj", rowFilter: { column: "gene", op: "eq", value: "TP53" } } },
                        { kind: "artifact-value", path: OUTPUT_PATH, locator: { column: "padj", rowFilter: { column: "gene", op: "eq", value: "TP53" } } },
                    ],
                },
            ],
        });
    });

    it("reads a section as its own fields and the id of each child, and never the subtree", () => {
        const found = readBlock(nestedDraft, "s1")._unsafeUnwrap();
        expect(found).toEqual({ kind: "section", id: "s1", title: "Intro", childIds: ["t1", "s1a"] });
        // The grandchild rides in the outline, thus a read of a top-level section never returns the tree.
        expect(JSON.stringify(found)).not.toContain("Coverage");
    });

    it("gives undefined for an id that no block holds", () => {
        expect(readBlock(nestedDraft, "unknown")._unsafeUnwrap()).toBeUndefined();
    });

    it("tells a stored atom that the authoring grammar refuses from an unknown id", () => {
        // The draft value is built directly: the extra member passes through a variable, thus the compiler admits it and only the authoring grammar reads it.
        const drifted = { kind: "metric" as const, id: "m9", label: "Coverage", value: valueReference(), legacy: true };
        const draft: DraftDocument = { title: "Report", sections: [{ kind: "section", id: "s1", title: "Intro", blocks: [drifted] }] };

        const refused = readBlock(draft, "m9")._unsafeUnwrapErr();

        expect(refused.type).toBe("atom-refused-by-authoring-grammar");
        expect(refused.id).toBe("m9");
        expect(readBlock(draft, "unknown")._unsafeUnwrap()).toBeUndefined();
    });
});
