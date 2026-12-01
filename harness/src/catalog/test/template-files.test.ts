import { describe, expect, it } from "bun:test";

import { buildCustomTemplateVersion, extractTemplateMarkers, parseTemplateMarkdown } from "../template-files.js";
import { formatCustomTemplateRef, parseCustomTemplateRef, templateSourceOf } from "../templates.js";

describe("custom template refs", () => {
    it("parses and formats versioned custom refs and classifies source", () => {
        expect(parseCustomTemplateRef("custom/my-de@1")).toEqual({ id: "my-de", version: 1 });
        expect(parseCustomTemplateRef("custom/my-de@42")).toEqual({ id: "my-de", version: 42 });
        expect(parseCustomTemplateRef("custom/my-de")).toBeUndefined();
        expect(parseCustomTemplateRef("custom/my-de@0")).toBeUndefined();
        expect(parseCustomTemplateRef("custom/My_DE@1")).toBeUndefined();
        expect(parseCustomTemplateRef("tpl-deseq2@1.0.0")).toBeUndefined();
        expect(formatCustomTemplateRef("my-de", 3)).toBe("custom/my-de@3");
        expect(templateSourceOf("custom/my-de@1")).toBe("custom");
        expect(templateSourceOf("tpl-deseq2@1.0.0")).toBe("knowledge");
    });
});

describe("buildCustomTemplateVersion", () => {
    it("applies minimal defaults for language, parameter type, adaptable, notes, and companion files", () => {
        const md = [
            "---",
            "name: my-de",
            "description: Run custom two-group differential expression.",
            "packages: [DESeq2]",
            "realizes: [M-0012]",
            "parameters:",
            "  - name: counts_path",
            "    description: Path to counts CSV",
            "  - name: alpha",
            "    type: number",
            "    default: 0.05",
            "---",
            "",
            "# Custom DESeq2",
            "",
            "Expects raw integer counts.",
        ].join("\n");

        const result = buildCustomTemplateVersion({
            expectedId: "my-de",
            version: 1,
            templateMarkdown: md,
            files: {
                "run.R": "counts <- read.csv({{counts_path}})\nalpha <- {{alpha}}\nsource('helpers.R')\n",
                "helpers.R": "helper <- function() 1\n",
            },
        });

        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.template.id).toBe("my-de");
        expect(result.template.label).toBe("Custom DESeq2");
        expect(result.template.language).toBe("R");
        expect(result.template.entrypoint).toBe("run.R");
        expect(result.template.realizes).toEqual(["M-0012"]);
        expect(result.template.packages).toEqual(["DESeq2"]);
        expect(result.template.notes).toBe("# Custom DESeq2\n\nExpects raw integer counts.");
        expect(result.template.files).toEqual({ "helpers.R": "helper <- function() 1\n" });
        expect(result.template.contract.parameters).toEqual([
            {
                name: "counts_path",
                type: "string",
                description: "Path to counts CSV",
                adaptable: true,
                local: undefined,
                required: undefined,
                default: undefined,
                default_source: undefined,
                enum: undefined,
                pattern: undefined,
                minimum: undefined,
                maximum: undefined,
            },
            {
                name: "alpha",
                type: "number",
                description: "",
                adaptable: true,
                local: undefined,
                required: undefined,
                default: 0.05,
                default_source: undefined,
                enum: undefined,
                pattern: undefined,
                minimum: undefined,
                maximum: undefined,
            },
        ]);
    });

    it("surfaces draft gaps for undeclared markers, bad method ids, and pinned slots without defaults", () => {
        const md = [
            "---",
            "name: bad-tpl",
            "description: Broken template.",
            "realizes: [NOT-A-METHOD]",
            "parameters:",
            "  - name: fixed_param",
            "    adaptable: false",
            "---",
        ].join("\n");

        const result = buildCustomTemplateVersion({
            expectedId: "other-folder",
            version: 1,
            templateMarkdown: md,
            files: {
                "script.py": "x = {{undeclared_slot}}\n",
            },
        });

        expect(result.ok).toBe(false);
        if (result.ok) return;
        const reasons = result.gaps.map((gap) => gap.reason);
        expect(reasons).toContain("id_mismatch");
        expect(reasons).toContain("invalid_method_id");
        expect(reasons).toContain("pinned_without_default");
        expect(reasons).toContain("undeclared_slot");
    });

    it("extracts markers and reports missing frontmatter cleanly", () => {
        expect(extractTemplateMarkers("a = {{counts_path}}\nb = {{alpha}}\nc = {{counts_path}}")).toEqual(["counts_path", "alpha"]);
        const parsed = parseTemplateMarkdown("# Just markdown\n");
        expect(parsed.frontmatter).toBeUndefined();
        expect(parsed.gaps[0]?.reason).toBe("no_frontmatter");
    });
});
