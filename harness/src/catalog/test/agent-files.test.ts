import { describe, expect, test } from "bun:test";

import {
    agentIdOf,
    checkAgentFile,
    convertForeignAgent,
    mcpServerOfToolName,
    renderAgentFile,
    type AgentFileGap,
    type KnownReferences,
} from "../agent-files.js";
import type { CustomAgent } from "../types.js";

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

const NO_SERVERS: ReadonlySet<string> = new Set();
const LIMS: ReadonlySet<string> = new Set(["lims"]);

describe("checkAgentFile", () => {
    test("a valid file is an executor with its prompt and its attachments", () => {
        expect(checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", VALID, known)).toEqual({
            status: "ok",
            id: "lipid-analyst",
            path: "/a/lipid-analyst.md",
            definition: {
                id: "lipid-analyst",
                name: "lipid-analyst",
                role: "executor",
                description: "Analyzes lipid panels.",
                prompt: "Analyze the lipids.",
                connectors: ["pubmed"],
                mcp: ["lims"],
                skills: ["lab-protocols"],
            },
        });
    });

    test("a model field is ignored, thus the file stays valid and the definition carries no model", () => {
        const file = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", agentText(["name: lipid-analyst", "description: d", "model: opus"]), known);

        expect(file.status).toBe("ok");
        expect(file.definition).not.toHaveProperty("model");
    });

    test.each<[string, string, AgentFileGap]>([
        ["no frontmatter", "Just a prompt.\n", { type: "no_frontmatter" }],
        ["no description", agentText(["name: lipid-analyst"]), { type: "missing_fields", detail: "description" }],
    ])("a file with %s is a draft with that gap", (_label, text, gap) => {
        expect(checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", text, known)).toEqual({
            status: "draft",
            id: "lipid-analyst",
            path: "/a/lipid-analyst.md",
            gaps: [gap],
        });
    });

    test("frontmatter that does not parse is a draft with the parse error", () => {
        const file = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", agentText(["name: [lipid-analyst", "description: d"]), known);

        expect(file).toMatchObject({ status: "draft", gaps: [{ type: "invalid_yaml" }] });
    });

    test("a name that is not the file name is a draft", () => {
        const file = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", agentText(["name: other", "description: d"]), known);

        expect(file).toMatchObject({ status: "draft", gaps: [{ type: "name_mismatch", name: "other" }] });
    });

    test("the id of a built-in agent is a draft", () => {
        const file = checkAgentFile("analyst", "/a/analyst.md", agentText(["name: analyst", "description: d"]), known);

        expect(file).toMatchObject({ status: "draft", gaps: [{ type: "builtin_id" }] });
    });

    test("a file of any role resolves, and a role that the harness does not have is a draft", () => {
        const planner = checkAgentFile("my-planner", "/a/my-planner.md", agentText(["name: my-planner", "description: d", "role: planner"]), known);
        const unknown = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", agentText(["name: lipid-analyst", "description: d", "role: wizard"]), known);

        expect(planner).toMatchObject({ status: "ok", definition: { role: "planner" } });
        expect(unknown).toMatchObject({ status: "draft", gaps: [{ type: "unknown_role", role: "wizard" }] });
    });

    test("each unknown connector, MCP server, and skill is a gap that names it", () => {
        const text = agentText(["name: lipid-analyst", "description: d", "connectors: [lipidbank]", "mcpServers: [lipidmaps]", "skills: [lipidomics]"]);

        expect(checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", text, known)).toMatchObject({
            status: "draft",
            gaps: [
                { type: "unknown_connector", name: "lipidbank" },
                { type: "unknown_mcp_server", name: "lipidmaps" },
                { type: "unknown_skill", name: "lipidomics" },
            ],
        });
    });

    test("an MCP server that the file defines inline is a gap that names it, and the file stays readable", () => {
        const text = agentText(["name: lipid-analyst", "description: d", "mcpServers:", "  - lims", "  - lipidmaps:", "      command: lipidmaps-mcp"]);

        expect(checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", text, known)).toMatchObject({
            status: "draft",
            gaps: [{ type: "inline_mcp_server", name: "lipidmaps" }],
            definition: { mcp: ["lims", "lipidmaps"] },
        });
    });

    test("each tool of a `tools` field is a gap, in the YAML list form and in the comma form", () => {
        const listForm = checkAgentFile("lipid-analyst", "/a/x.md", agentText(["name: lipid-analyst", "description: d", "tools: [NotebookEdit]"]), known);
        const commaForm = checkAgentFile(
            "lipid-analyst",
            "/a/x.md",
            agentText(["name: lipid-analyst", "description: d", "tools: NotebookEdit, WebFetch"]),
            known,
        );

        expect(listForm).toMatchObject({ status: "draft", gaps: [{ type: "tool_not_mapped", name: "NotebookEdit" }] });
        expect(commaForm).toMatchObject({
            status: "draft",
            gaps: [
                { type: "tool_not_mapped", name: "NotebookEdit" },
                { type: "tool_not_mapped", name: "WebFetch" },
            ],
        });
    });
});

describe("renderAgentFile", () => {
    const definition: CustomAgent = {
        id: "lipid-analyst",
        name: "lipid-analyst",
        role: "executor",
        description: "Analyzes lipid panels.",
        prompt: "Analyze the lipids.",
        connectors: ["pubmed"],
        mcp: ["lims"],
        skills: ["lab-protocols"],
    };

    test("a rendered file reads back as the same definition", () => {
        const file = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", renderAgentFile(definition), known);

        expect(file).toEqual({ status: "ok", id: "lipid-analyst", path: "/a/lipid-analyst.md", definition });
    });

    test("the unmapped tools stay under `tools`, thus the file reads back as a draft that names each", () => {
        const file = checkAgentFile("lipid-analyst", "/a/lipid-analyst.md", renderAgentFile(definition, ["NotebookEdit"]), known);

        expect(file).toEqual({
            status: "draft",
            id: "lipid-analyst",
            path: "/a/lipid-analyst.md",
            gaps: [{ type: "tool_not_mapped", name: "NotebookEdit" }],
            definition,
        });
    });
});

describe("convertForeignAgent", () => {
    test("a Claude Code file keeps the name, the description, and the prompt, and drops the model and the role tools", () => {
        const text = [
            "---",
            "name: Code Reviewer",
            "description: Reviews code.",
            "tools: Read, Bash, mcp__github__search_code",
            "model: sonnet",
            "---",
            "",
            "Review the diff.",
            "",
        ].join("\n");

        expect(convertForeignAgent(text, NO_SERVERS)._unsafeUnwrap()).toEqual({
            id: "code-reviewer",
            unmappedTools: [],
            definition: {
                id: "code-reviewer",
                name: "code-reviewer",
                role: "executor",
                description: "Reviews code.",
                prompt: "Review the diff.",
                connectors: [],
                mcp: ["github"],
                skills: [],
            },
        });
    });

    test("a Copilot file maps each `<server>/<tool>` name to its server, and drops the role tools", () => {
        const text = ["---", "name: lims-reader", "description: d", "tools: ['read', 'search', 'lims/query', 'lims/list']", "---", "", "p"].join("\n");

        expect(convertForeignAgent(text, NO_SERVERS)._unsafeUnwrap()).toMatchObject({ unmappedTools: [], definition: { mcp: ["lims"] } });
    });

    test("a Gemini CLI file maps each `mcp_<server>_<tool>` name to its server, and drops the role tools", () => {
        const text = ["---", "name: lims-reader", "description: d", "tools: [read_file, run_shell_command, mcp_lims_query]", "---", "", "p"].join("\n");

        expect(convertForeignAgent(text, NO_SERVERS)._unsafeUnwrap()).toMatchObject({ unmappedTools: [], definition: { mcp: ["lims"] } });
    });

    test("a tool that maps to nothing is kept as an unmapped tool", () => {
        const text = ["---", "name: notebook", "description: d", "tools: Read, NotebookEdit", "---", "", "p"].join("\n");

        const converted = convertForeignAgent(text, NO_SERVERS)._unsafeUnwrap();

        expect(converted).toMatchObject({ unmappedTools: ["NotebookEdit"], definition: { mcp: [] } });
    });

    test("a server named by the `mcpServers` field and again by a tool is listed once", () => {
        const text = ["---", "name: lims-reader", "description: d", "mcpServers: [lims]", "tools: [mcp__lims__query]", "---", "", "p"].join("\n");

        expect(convertForeignAgent(text, LIMS)._unsafeUnwrap()).toMatchObject({ definition: { mcp: ["lims"] } });
    });

    test("a server that the file defines inline becomes a reference by its name", () => {
        const text = ["---", "name: lims-reader", "description: d", "mcpServers:", "  - lims:", "      command: lims-mcp", "---", "", "p"].join("\n");

        expect(convertForeignAgent(text, NO_SERVERS)._unsafeUnwrap()).toMatchObject({ definition: { mcp: ["lims"] } });
    });

    test("a file that does not parse cannot convert", () => {
        expect(convertForeignAgent("no frontmatter", NO_SERVERS)._unsafeUnwrapErr()).toEqual({ type: "unreadable", gap: { type: "no_frontmatter" } });
    });

    test("a name with no letter or digit cannot convert", () => {
        const text = ["---", 'name: "!!"', "description: d", "---", "", "p"].join("\n");

        expect(convertForeignAgent(text, NO_SERVERS)._unsafeUnwrapErr()).toEqual({ type: "no_id" });
    });
});

describe("mcpServerOfToolName", () => {
    test.each(["mcp__lims__query", "mcp__lims__*", "lims/query", "mcp_lims_*", "lims_query"])("%s maps to the server lims", (name) => {
        expect(mcpServerOfToolName(name, LIMS)).toBe("lims");
    });

    test("a `<server>_<tool>` name maps only for a server that the config defines", () => {
        expect(mcpServerOfToolName("lims_query", NO_SERVERS)).toBeUndefined();
    });

    test("a plain tool name maps to no server", () => {
        expect(mcpServerOfToolName("NotebookEdit", LIMS)).toBeUndefined();
    });
});

describe("agentIdOf", () => {
    test.each([
        ["Code Reviewer", "code-reviewer"],
        ["lipid_analyst.v2", "lipid-analyst-v2"],
        ["--Lead--", "lead"],
        ["!!", ""],
    ])("%s gives the id %s", (name, id) => {
        expect(agentIdOf(name)).toBe(id);
    });
});
