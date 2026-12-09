import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import type { KnownReferences } from "@inflexa-ai/harness";

import { readAgentFiles } from "../agent_files.ts";

const known: KnownReferences = {
    builtinIds: new Set(["analyst", "inflexa"]),
    connectors: new Set(["pubmed", "chembl"]),
    mcpServers: new Set(["lims"]),
    skills: new Set(["lab-protocols"]),
};

/** The text of an agent file: the frontmatter lines between the fences, then the prompt. */
function agentText(frontmatter: readonly string[], prompt = "Analyze the lipids."): string {
    return `---\n${frontmatter.join("\n")}\n---\n\n${prompt}\n`;
}

const VALID = agentText([
    "name: lipid-analyst",
    "description: Analyzes lipid panels.",
    "connectors: [pubmed]",
    "mcpServers: [lims]",
    "skills: [lab-protocols]",
]);

describe("readAgentFiles", () => {
    let dir = "";
    beforeEach(() => {
        dir = mkdtempSync(join(tmpdir(), "inflexa-agent-files-"));
    });
    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("an absent directory has no agents", () => {
        expect(readAgentFiles(join(dir, "absent"), known)).toEqual([]);
    });

    test("each `.md` file is checked under the id of its file name, and a file of another kind is left out", () => {
        writeFileSync(join(dir, "lipid-analyst.md"), VALID);
        writeFileSync(join(dir, "broken.md"), "no frontmatter\n");
        writeFileSync(join(dir, "notes.txt"), VALID);
        mkdirSync(join(dir, "nested"));

        const files = readAgentFiles(dir, known);

        expect(files.map((file) => [file.id, file.status])).toEqual([
            ["broken", "draft"],
            ["lipid-analyst", "ok"],
        ]);
    });

    // Two files give one id only through a case difference, thus the case needs a file system that keeps case.
    const caseInsensitive = ((): boolean => {
        const probe = mkdtempSync(join(tmpdir(), "inflexa-case-probe-"));
        writeFileSync(join(probe, "Probe"), "");
        const insensitive = existsSync(join(probe, "probe"));
        rmSync(probe, { recursive: true, force: true });
        return insensitive;
    })();

    test.skipIf(caseInsensitive)("two files that give one id are each a draft with the duplicate gap", () => {
        writeFileSync(join(dir, "lipid-analyst.md"), VALID);
        writeFileSync(join(dir, "Lipid-analyst.md"), agentText(["name: Lipid-analyst", "description: d"]));

        const files = readAgentFiles(dir, known);

        expect(files.map((file) => file.status)).toEqual(["draft", "draft"]);
        for (const file of files) expect(file.status === "draft" ? file.gaps : []).toContainEqual({ type: "duplicate_id" });
    });
});
