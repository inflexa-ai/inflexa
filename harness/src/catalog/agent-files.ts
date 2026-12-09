/**
 * The agent file of a custom agent: YAML frontmatter and a prompt body. The module also converts the agent files of
 * Claude Code, GitHub Copilot, and Gemini CLI. It reads no disk, thus a browser can parse an agent file too.
 */

import { dump, load } from "js-yaml";
import { err, ok, Result } from "neverthrow";
import { z } from "zod";

import { errorMessageOf } from "../lib/thrown.js";
import { AGENT_ROLES, type AgentRole, type CustomAgent } from "./types.js";

/**
 * The frontmatter of a custom agent file. The field names are those of Claude Code subagents where a field exists,
 * plus `role` and `connectors`. `role` names one role of the harness, and its default is `executor`. `tools` is a field
 * of a foreign file: in an Inflexa agent file it is a gap, because a user attaches connectors and MCP servers, never
 * single tools. `model` is accepted and ignored, because the host chooses the model of each agent.
 */
const AgentFrontmatterSchema = z.looseObject({
    name: z.string().min(1),
    description: z.string().min(1),
    role: z.string().optional(),
    connectors: z.array(z.string()).optional(),
    mcpServers: z.array(z.union([z.string(), z.record(z.string(), z.looseObject({}))])).optional(),
    skills: z.array(z.string()).optional(),
    tools: z.union([z.array(z.string()), z.string()]).optional(),
});

/** Why an agent file is a draft. Each gap names what the user must fix. */
export type AgentFileGap =
    | { readonly type: "no_frontmatter" }
    | { readonly type: "invalid_yaml"; readonly detail: string }
    | { readonly type: "missing_fields"; readonly detail: string }
    | { readonly type: "name_mismatch"; readonly name: string }
    | { readonly type: "builtin_id" }
    | { readonly type: "duplicate_id" }
    | { readonly type: "unknown_role"; readonly role: string }
    | { readonly type: "unknown_connector"; readonly name: string }
    | { readonly type: "unknown_mcp_server"; readonly name: string }
    | { readonly type: "inline_mcp_server"; readonly name: string }
    | { readonly type: "unknown_skill"; readonly name: string }
    | { readonly type: "tool_not_mapped"; readonly name: string };

/** One agent file: a custom agent that resolves, or a draft with its gaps. */
export type AgentFile =
    | { readonly status: "ok"; readonly id: string; readonly path: string; readonly definition: CustomAgent }
    | { readonly status: "draft"; readonly id: string; readonly path: string; readonly gaps: readonly AgentFileGap[]; readonly definition?: CustomAgent };

/** What a reference of an agent file must resolve against. */
export type KnownReferences = {
    readonly builtinIds: ReadonlySet<string>;
    readonly connectors: ReadonlySet<string>;
    readonly mcpServers: ReadonlySet<string>;
    readonly skills: ReadonlySet<string>;
};

/** The text of a file split into its YAML frontmatter and its body, or `null` when the file opens with no frontmatter. */
export function splitFrontmatter(text: string): { readonly yaml: string; readonly body: string } | null {
    const normalized = text.replaceAll("\r\n", "\n");
    if (!normalized.startsWith("---\n")) return null;
    const end = normalized.indexOf("\n---", 3);
    if (end === -1) return null;
    const afterFence = normalized.indexOf("\n", end + 4);
    return { yaml: normalized.slice(4, end), body: afterFence === -1 ? "" : normalized.slice(afterFence + 1).trim() };
}

const parseYaml = Result.fromThrowable(
    (yaml: string): unknown => load(yaml),
    (cause): AgentFileGap => ({ type: "invalid_yaml", detail: errorMessageOf(cause) ?? "the YAML does not parse" }),
);

/** The frontmatter of an agent file and its prompt body. */
export type ParsedAgentFile = { readonly frontmatter: z.infer<typeof AgentFrontmatterSchema>; readonly body: string };

/** The frontmatter of an agent file, parsed and checked against its schema. */
export function parseAgentFrontmatter(text: string): Result<ParsedAgentFile, AgentFileGap> {
    const split = splitFrontmatter(text);
    if (split === null) return err({ type: "no_frontmatter" });
    return parseYaml(split.yaml).andThen((value): Result<ParsedAgentFile, AgentFileGap> => {
        const parsed = AgentFrontmatterSchema.safeParse(value);
        if (!parsed.success)
            return err({ type: "missing_fields", detail: parsed.error.issues.map((issue) => issue.path.join(".") || issue.message).join(", ") });
        return ok({ frontmatter: parsed.data, body: split.body });
    });
}

/**
 * The MCP servers of a `mcpServers` field. A name references a server of the setup. An object defines servers inline,
 * as Claude Code permits: the agent references each by its key, and the user must define it in the setup.
 */
export function mcpServerNamesOf(entries: z.infer<typeof AgentFrontmatterSchema>["mcpServers"]): {
    readonly named: readonly string[];
    readonly inline: readonly string[];
} {
    const named: string[] = [];
    const inline: string[] = [];
    for (const entry of entries ?? []) {
        if (typeof entry === "string") named.push(entry);
        else inline.push(...Object.keys(entry));
    }
    return { named, inline };
}

/** The tool names of a `tools` field: a YAML list, or a comma list as Claude Code writes it. */
export function toolNamesOf(tools: string | readonly string[] | undefined): readonly string[] {
    if (tools === undefined) return [];
    const list = typeof tools === "string" ? tools.split(",") : tools;
    return list.map((tool) => tool.trim()).filter((tool) => tool.length > 0);
}

/**
 * One agent file checked against the references that exist. A file whose frontmatter does not parse, whose name is not
 * its id, or whose references do not resolve is a draft with each gap. A draft never reaches the harness.
 */
export function checkAgentFile(id: string, path: string, text: string, known: KnownReferences): AgentFile {
    const parsed = parseAgentFrontmatter(text);
    if (parsed.isErr()) return { status: "draft", id, path, gaps: [parsed.error] };
    const { frontmatter, body } = parsed.value;
    const servers = mcpServerNamesOf(frontmatter.mcpServers);
    const role = AGENT_ROLES.find((candidate) => candidate === (frontmatter.role ?? "executor"));
    const definition: CustomAgent = {
        id,
        name: frontmatter.name,
        role: role ?? "executor",
        description: frontmatter.description,
        prompt: body,
        connectors: frontmatter.connectors ?? [],
        mcp: [...servers.named, ...servers.inline],
        skills: frontmatter.skills ?? [],
    };
    const gaps: AgentFileGap[] = [];
    if (frontmatter.name !== id) gaps.push({ type: "name_mismatch", name: frontmatter.name });
    if (known.builtinIds.has(id)) gaps.push({ type: "builtin_id" });
    if (role === undefined) gaps.push({ type: "unknown_role", role: frontmatter.role ?? "" });
    for (const name of definition.connectors) if (!known.connectors.has(name)) gaps.push({ type: "unknown_connector", name });
    for (const name of servers.named) if (!known.mcpServers.has(name)) gaps.push({ type: "unknown_mcp_server", name });
    for (const name of servers.inline) gaps.push({ type: "inline_mcp_server", name });
    for (const name of definition.skills) if (!known.skills.has(name)) gaps.push({ type: "unknown_skill", name });
    for (const name of toolNamesOf(frontmatter.tools)) gaps.push({ type: "tool_not_mapped", name });
    return gaps.length === 0 ? { status: "ok", id, path, definition } : { status: "draft", id, path, gaps, definition };
}

/**
 * The Markdown of an agent file: the frontmatter fields in a fixed order, then the prompt. `unmappedTools` are the
 * tools of an imported file that map to nothing: they stay under `tools`, thus the agent stays a draft until the user
 * removes them.
 */
export function renderAgentFile(definition: CustomAgent, unmappedTools: readonly string[] = []): string {
    const frontmatter: Record<string, unknown> = {
        name: definition.id,
        description: definition.description,
        role: definition.role,
        connectors: [...definition.connectors],
        mcpServers: [...definition.mcp],
        skills: [...definition.skills],
    };
    if (unmappedTools.length > 0) frontmatter["tools"] = [...unmappedTools];
    return `---\n${dump(frontmatter, { lineWidth: -1 }).trimEnd()}\n---\n\n${definition.prompt.trim()}\n`;
}

/**
 * The tools of other harnesses that each executor already has through its role: the file tools, the shell, the search
 * of files, and the task list. The import drops them, because they map to the workspace tools of the role.
 */
const ROLE_TOOL_NAMES: ReadonlySet<string> = new Set([
    // Claude Code, the Claude Agent SDK, and Cursor.
    "Read",
    "Write",
    "Edit",
    "MultiEdit",
    "Bash",
    "BashOutput",
    "KillShell",
    "Grep",
    "Glob",
    "LS",
    "TodoWrite",
    "NotebookRead",
    // GitHub Copilot and VS Code aliases.
    "read",
    "edit",
    "execute",
    "search",
    "todo",
    "runCommands",
    "codebase",
    "editFiles",
    // OpenCode and Gemini CLI.
    "write",
    "bash",
    "glob",
    "grep",
    "list",
    "read_file",
    "write_file",
    "replace",
    "run_shell_command",
    "list_directory",
    "search_file_content",
]);

/**
 * The MCP server that a foreign tool name references, or `undefined` for a name of another kind. Each form that the
 * agent formats of other harnesses use reads: `mcp__<server>__<tool>` and `mcp__<server>__*` (Claude Code),
 * `<server>/<tool>` (Copilot), `mcp_<server>_*` (Gemini CLI), and `<server>_<tool>` for a server that the setup
 * defines (OpenCode).
 */
export function mcpServerOfToolName(name: string, knownServers: ReadonlySet<string>): string | undefined {
    if (name.startsWith("mcp__")) {
        const rest = name.slice("mcp__".length);
        const end = rest.indexOf("__");
        return end === -1 ? rest : rest.slice(0, end);
    }
    const slash = name.indexOf("/");
    if (slash > 0) return name.slice(0, slash);
    if (name.startsWith("mcp_")) {
        const rest = name.slice("mcp_".length);
        const end = rest.lastIndexOf("_");
        return end === -1 ? rest : rest.slice(0, end);
    }
    for (const server of knownServers) if (name.startsWith(`${server}_`)) return server;
    return undefined;
}

/** A foreign agent file converted to the Inflexa format, with the gaps that the user must fix. */
export type ImportedAgent = {
    readonly id: string;
    readonly definition: CustomAgent;
    /** Tool names that map to nothing. The file keeps them under `tools`, thus the agent stays a draft until the user removes them. */
    readonly unmappedTools: readonly string[];
};

/** Why a foreign agent file cannot convert at all. */
export type ImportError = { readonly type: "unreadable"; readonly gap: AgentFileGap } | { readonly type: "no_id" };

/** A file name or a `name` as an agent id: lowercase letters, digits, and hyphens. */
export function agentIdOf(name: string): string {
    let id = "";
    for (const char of name.toLowerCase()) {
        const keep = (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
        id += keep ? char : "-";
    }
    return id
        .split("-")
        .filter((part) => part.length > 0)
        .join("-");
}

/**
 * Convert a foreign agent file. The import keeps the name, the description, and the prompt. It drops `model` and each
 * other field that Inflexa does not use, it drops each tool that the role already gives, and it maps each MCP tool
 * reference to a server name. A tool that maps to nothing stays under `tools`. A server that the file defines inline
 * becomes a reference by its name, which stays a gap until the user defines the server in the setup.
 */
export function convertForeignAgent(text: string, knownServers: ReadonlySet<string>, role: AgentRole = "executor"): Result<ImportedAgent, ImportError> {
    const parsed = parseAgentFrontmatter(text);
    if (parsed.isErr()) return err({ type: "unreadable", gap: parsed.error });
    const { frontmatter, body } = parsed.value;
    const id = agentIdOf(frontmatter.name);
    if (id.length === 0) return err({ type: "no_id" });

    const declared = mcpServerNamesOf(frontmatter.mcpServers);
    const servers: string[] = [...declared.named, ...declared.inline];
    const unmappedTools: string[] = [];
    for (const tool of toolNamesOf(frontmatter.tools)) {
        if (ROLE_TOOL_NAMES.has(tool)) continue;
        const server = mcpServerOfToolName(tool, knownServers);
        if (server !== undefined) {
            if (!servers.includes(server)) servers.push(server);
            continue;
        }
        unmappedTools.push(tool);
    }
    return ok({
        id,
        unmappedTools,
        definition: {
            id,
            name: id,
            role,
            description: frontmatter.description,
            prompt: body,
            connectors: frontmatter.connectors ?? [],
            mcp: servers,
            skills: frontmatter.skills ?? [],
        },
    });
}
