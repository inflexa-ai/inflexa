import { describe, expect, it } from "bun:test";
import { readFileSync } from "node:fs";
import { dirname, join, normalize } from "node:path";

import {
    MAX_ITEM_FILE_BYTES,
    MAX_ITEM_FILES,
    itemMetadataOf,
    parseCustomizationItem,
    type ImportInput,
    type KnownReferences,
} from "../customization-import.js";

const KNOWN: KnownReferences = { builtinIds: new Set(["analyst"]), connectors: new Set(["pubmed"]), mcpServers: new Set(["lims"]), skills: new Set(["qc"]) };

const SKILL_MD = "---\nname: qc\ndescription: Read before you check the quality of a count table.\n---\n# QC\n";

const SKILL_MD_FILES = { "SKILL.md": SKILL_MD };

const TEMPLATE_MD = ["---", "name: my-de", "description: DE", "parameters:", "  - name: counts_path", "---", "", "Notes."].join("\n");

describe("the shared import pipeline", () => {
    it("gives a skill draft from its files, the same for text and for bytes", () => {
        const fromText = parseCustomizationItem({ kind: "skill", files: { "SKILL.md": SKILL_MD, "references/a.md": "A" } });
        const fromBytes = parseCustomizationItem({
            kind: "skill",
            files: { "SKILL.md": new TextEncoder().encode(SKILL_MD), "references/a.md": new TextEncoder().encode("A") },
        });
        expect(fromText._unsafeUnwrap()).toEqual(fromBytes._unsafeUnwrap());
        expect(fromText._unsafeUnwrap()).toMatchObject({ kind: "skill", id: "qc", gaps: [] });
    });

    it("refuses a file over the limit and names the file and the limit", () => {
        const refusal = parseCustomizationItem({ kind: "skill", files: { "SKILL.md": SKILL_MD, "big.csv": "x".repeat(600 * 1024) } })._unsafeUnwrapErr();
        expect(refusal).toEqual({ reason: "file_too_large", path: "big.csv", size: 600 * 1024, limit: MAX_ITEM_FILE_BYTES });
    });

    it("refuses an item with too many files", () => {
        const files = Object.fromEntries(Array.from({ length: 65 }, (_, index) => [`f${index}.md`, "x"]));
        expect(parseCustomizationItem({ kind: "template", files: { ...files, "TEMPLATE.md": TEMPLATE_MD } })._unsafeUnwrapErr()).toMatchObject({
            reason: "too_many_files",
            limit: MAX_ITEM_FILES,
        });
    });

    it("refuses an absolute path, a path with .., and a file that is not UTF-8 text", () => {
        const of = (files: ImportInput["files"]) => parseCustomizationItem({ kind: "skill", files: { "SKILL.md": SKILL_MD, ...files } })._unsafeUnwrapErr();
        expect(of({ "/etc/passwd": "x" })).toEqual({ reason: "bad_path", path: "/etc/passwd" });
        expect(of({ "../up.md": "x" })).toEqual({ reason: "bad_path", path: "../up.md" });
        expect(of({ "data.bin": new Uint8Array([0xff, 0xfe, 0xfd]) })).toEqual({ reason: "not_text", path: "data.bin" });
    });

    it("gives a skill with no description a gap that names the frontmatter", () => {
        const draft = parseCustomizationItem({ kind: "skill", id: "qc", files: { "SKILL.md": "---\nname: qc\n---\n" } })._unsafeUnwrap();
        expect(draft.gaps).toEqual([{ reason: "missing_name_or_description", message: "The frontmatter of the SKILL.md has no `name` or no `description`." }]);
    });

    it("gives a template with an undeclared slot a gap that names the slot", () => {
        const draft = parseCustomizationItem({
            kind: "template",
            files: { "TEMPLATE.md": TEMPLATE_MD, "main.py": "A = {{counts_path}}\nB = {{alpha}}\n" },
        })._unsafeUnwrap();
        expect(draft.id).toBe("my-de");
        expect(draft.gaps.map((gap) => gap.reference)).toContain("alpha");
    });

    it("converts a Claude Code subagent: drops the role tools and maps the MCP tools to their server", () => {
        const subagent =
            "---\nname: Lab Reviewer\ndescription: Reviews lab data.\ntools: Read, Bash, mcp__lims__query\nmodel: opus\n---\nYou review lab data.\n";
        const draft = parseCustomizationItem({ kind: "agent", format: "foreign", known: KNOWN, files: { "lab-reviewer.md": subagent } })._unsafeUnwrap();
        expect(draft).toMatchObject({ kind: "agent", id: "lab-reviewer", gaps: [] });
        if (draft.kind !== "agent") throw new Error("not an agent draft");
        expect(draft.definition).toMatchObject({ role: "executor", mcp: ["lims"], prompt: "You review lab data." });
        expect(Object.keys(draft.files)).toEqual(["lab-reviewer.md"]);
    });

    it("keeps an unknown tool and an unknown skill as gaps of the draft", () => {
        const subagent = "---\nname: helper\ndescription: Helps.\ntools: WebBrowser\nskills: [lipidomics]\n---\nHelp.\n";
        const draft = parseCustomizationItem({ kind: "agent", format: "foreign", known: KNOWN, files: { "helper.md": subagent } })._unsafeUnwrap();
        expect(draft.gaps.map((gap) => [gap.reason, gap.reference])).toEqual([
            ["unknown_skill", "lipidomics"],
            ["tool_not_mapped", "WebBrowser"],
        ]);
        if (draft.kind !== "agent") throw new Error("not an agent draft");
        expect(draft.definition?.skills).toEqual(["lipidomics"]);
    });
});

describe("itemMetadataOf", () => {
    it("gives the metadata to publish a skill, a template, and an agent", () => {
        const skill = parseCustomizationItem({ kind: "skill", files: SKILL_MD_FILES })._unsafeUnwrap();
        const template = parseCustomizationItem({
            kind: "template",
            files: { "TEMPLATE.md": TEMPLATE_MD, "main.py": "A = {{counts_path}}\n" },
        })._unsafeUnwrap();
        const agent = parseCustomizationItem({
            kind: "agent",
            format: "inflexa",
            known: KNOWN,
            files: { "lab.md": "---\nname: lab\ndescription: Lab work.\nrole: executor\n---\nWork.\n" },
        })._unsafeUnwrap();

        expect(itemMetadataOf(skill)).toEqual({
            title: "QC",
            description: "Read before you check the quality of a count table.",
            category: undefined,
            tags: undefined,
        });
        expect(itemMetadataOf(template)).toMatchObject({ description: "DE", language: "python" });
        expect(itemMetadataOf(agent)).toEqual({ title: "lab", description: "Lab work.", role: "executor" });
    });

    it("gives nothing for a draft with gaps", () => {
        const draft = parseCustomizationItem({ kind: "skill", id: "qc", files: { "SKILL.md": "---\nname: qc\n---\n" } })._unsafeUnwrap();
        expect(itemMetadataOf(draft)).toBeUndefined();
    });
});

describe("the module of the pipeline", () => {
    it("imports no Node module and no package other than zod, js-yaml, and neverthrow, at runtime", () => {
        const packages = new Set<string>();
        const seen = new Set<string>();
        // The transpiler drops each type-only import, thus the scan gives the imports that run.
        const transpiler = new Bun.Transpiler({ loader: "ts" });
        const walk = (file: string): void => {
            if (seen.has(file)) return;
            seen.add(file);
            for (const { path } of transpiler.scanImports(readFileSync(file, "utf8"))) {
                if (path.startsWith(".")) walk(normalize(join(dirname(file), path.endsWith(".js") ? `${path.slice(0, -".js".length)}.ts` : path)));
                else packages.add(path);
            }
        };
        walk(join(import.meta.dir, "..", "customization-import.ts"));
        expect([...packages].sort()).toEqual(["js-yaml", "neverthrow", "zod"]);
    });
});
