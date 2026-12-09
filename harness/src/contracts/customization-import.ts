/**
 * The shared import pipeline of a customization item: a skill directory, a template directory, or an agent file. It
 * takes the files that the host fetched, applies the limits, and gives a draft with its gaps. It reads no disk, no
 * network, and no database, and it imports no Node module, thus Lumen and Flamme run it in a browser before a save.
 */

import { err, ok, type Result } from "neverthrow";

import { checkAgentFile, convertForeignAgent, renderAgentFile, type AgentFileGap, type KnownReferences } from "../catalog/agent-files.js";
import { parseSkillFrontmatter } from "../catalog/skill-frontmatter.js";
import { buildCustomTemplateVersion, type TemplateGap } from "../catalog/template-files.js";
import type { AgentRole, CustomAgent, SkillInfo } from "../catalog/types.js";
import type { CustomTemplateSummary } from "../catalog/templates.js";

export type { AgentFileGap, KnownReferences } from "../catalog/agent-files.js";

/** The most files of one item. */
export const MAX_ITEM_FILES = 64;

/** The most bytes of one file of an item. */
export const MAX_ITEM_FILE_BYTES = 512 * 1024;

export type ImportItemKind = "skill" | "template" | "agent";

/** The files of an item by relative path, with `/` separators. A host gives the bytes or the text that it read. */
export type ImportFiles = Readonly<Record<string, string | Uint8Array>>;

export type ImportInput =
    | {
          readonly kind: "skill";
          readonly files: ImportFiles;
          /** The name that the skill must carry, for example the name of its directory. */
          readonly id?: string;
      }
    | {
          readonly kind: "template";
          readonly files: ImportFiles;
          /** The id that the template must carry, for example the name of its directory. */
          readonly id?: string;
      }
    | {
          readonly kind: "agent";
          readonly files: ImportFiles;
          /** `inflexa`: an Inflexa agent file. `foreign`: a Claude Code, GitHub Copilot, or Gemini CLI agent file to convert. */
          readonly format: "inflexa" | "foreign";
          /** The id of an Inflexa agent file. Absent: the file name without `.md`. A foreign file takes its id from its name. */
          readonly id?: string;
          readonly known: KnownReferences;
      };

/** A broken limit, or an item that has no entry file: the pipeline gives no draft. */
export type ImportRefusal =
    | { readonly reason: "too_many_files"; readonly count: number; readonly limit: number }
    | { readonly reason: "file_too_large"; readonly path: string; readonly size: number; readonly limit: number }
    | { readonly reason: "bad_path"; readonly path: string }
    | { readonly reason: "not_text"; readonly path: string }
    | { readonly reason: "no_entry"; readonly entry: string }
    | { readonly reason: "no_id" };

/** A problem of a draft that a person can repair. A draft with a gap is not published. */
export type ImportGap = { readonly reason: string; readonly reference?: string; readonly message: string };

export type ImportDraft =
    | {
          readonly kind: "skill";
          readonly id: string;
          readonly files: Readonly<Record<string, string>>;
          readonly gaps: readonly ImportGap[];
          /** The frontmatter of the `SKILL.md`, absent when it does not parse. */
          readonly skill?: SkillInfo;
      }
    | {
          readonly kind: "template";
          readonly id: string;
          readonly files: Readonly<Record<string, string>>;
          readonly gaps: readonly ImportGap[];
      }
    | {
          readonly kind: "agent";
          readonly id: string;
          /** The Inflexa agent file, under `<id>.md`: the one entry of `files`. */
          readonly files: Readonly<Record<string, string>>;
          /** The text of the Inflexa agent file. */
          readonly text: string;
          readonly gaps: readonly ImportGap[];
          /** The agent, absent when its frontmatter does not parse. */
          readonly definition?: CustomAgent;
      };

function isBadPath(path: string): boolean {
    if (path.length === 0 || path.startsWith("/") || path.includes("\\") || path.includes(":")) return true;
    return path.split("/").some((segment) => segment.length === 0 || segment === "." || segment === "..");
}

const textDecoder = new TextDecoder("utf-8", { fatal: true });
const textEncoder = new TextEncoder();

/** The files as text, each inside the limits. */
function checkedFiles(files: ImportFiles): Result<Readonly<Record<string, string>>, ImportRefusal> {
    const entries = Object.entries(files);
    if (entries.length > MAX_ITEM_FILES) return err({ reason: "too_many_files", count: entries.length, limit: MAX_ITEM_FILES });
    const out: Record<string, string> = {};
    for (const [path, content] of entries.sort(([a], [b]) => a.localeCompare(b))) {
        if (isBadPath(path)) return err({ reason: "bad_path", path });
        const size = typeof content === "string" ? textEncoder.encode(content).byteLength : content.byteLength;
        if (size > MAX_ITEM_FILE_BYTES) return err({ reason: "file_too_large", path, size, limit: MAX_ITEM_FILE_BYTES });
        if (typeof content === "string") {
            out[path] = content;
            continue;
        }
        try {
            out[path] = textDecoder.decode(content);
        } catch {
            return err({ reason: "not_text", path });
        }
    }
    return ok(out);
}

function skillDraft(files: Readonly<Record<string, string>>, expected: string | undefined): Result<ImportDraft, ImportRefusal> {
    const entry = files["SKILL.md"];
    if (entry === undefined) return err({ reason: "no_entry", entry: "SKILL.md" });
    const parsed = parseSkillFrontmatter(entry);
    if (!parsed.ok) {
        if (expected === undefined) return err({ reason: "no_id" });
        const message =
            parsed.problem === "no_frontmatter"
                ? "The SKILL.md does not open with YAML frontmatter."
                : parsed.problem === "invalid_yaml"
                  ? "The frontmatter of the SKILL.md does not parse."
                  : "The frontmatter of the SKILL.md has no `name` or no `description`.";
        return ok({ kind: "skill", id: expected, files, gaps: [{ reason: parsed.problem, message }] });
    }
    const gaps: ImportGap[] = [];
    if (expected !== undefined && parsed.skill.name !== expected) {
        gaps.push({ reason: "name_mismatch", reference: parsed.skill.name, message: `The name "${parsed.skill.name}" is not "${expected}".` });
    }
    return ok({ kind: "skill", id: expected ?? parsed.skill.name, files, gaps, skill: parsed.skill });
}

function templateDraft(files: Readonly<Record<string, string>>, expected: string | undefined): Result<ImportDraft, ImportRefusal> {
    const entry = files["TEMPLATE.md"];
    if (entry === undefined) return err({ reason: "no_entry", entry: "TEMPLATE.md" });
    const built = buildCustomTemplateVersion({ expectedId: expected, version: 1, templateMarkdown: entry, files });
    const id = built.ok ? built.template.id : (built.id ?? expected);
    if (id === undefined || id.length === 0) return err({ reason: "no_id" });
    const gaps: readonly TemplateGap[] = built.ok ? [] : built.gaps;
    return ok({ kind: "template", id, files, gaps });
}

/** The text of an agent gap, in the words of no host. */
export function agentGapMessage(gap: AgentFileGap): string {
    switch (gap.type) {
        case "no_frontmatter":
            return "The file does not open with YAML frontmatter between `---` lines.";
        case "invalid_yaml":
            return `The frontmatter does not parse: ${gap.detail}`;
        case "missing_fields":
            return `The frontmatter has no correct value for: ${gap.detail}`;
        case "name_mismatch":
            return `The name "${gap.name}" is not the id of the agent.`;
        case "builtin_id":
            return "The id is the id of a built-in agent.";
        case "duplicate_id":
            return "A different file gives the same id.";
        case "unknown_role":
            return `No role "${gap.role}".`;
        case "unknown_connector":
            return `No connector "${gap.name}".`;
        case "unknown_mcp_server":
            return `No MCP server "${gap.name}".`;
        case "unknown_skill":
            return `No skill "${gap.name}".`;
        case "inline_mcp_server":
            return `The file defines the MCP server "${gap.name}" inline. Add the server to the setup, then list only its name.`;
        case "tool_not_mapped":
            return `The tool "${gap.name}" maps to no connector or MCP server. Remove it from \`tools\`.`;
        default: {
            const _exhaustive: never = gap;
            return _exhaustive;
        }
    }
}

function agentGapOf(gap: AgentFileGap): ImportGap {
    const reference = "name" in gap ? gap.name : "role" in gap ? gap.role : undefined;
    return reference === undefined ? { reason: gap.type, message: agentGapMessage(gap) } : { reason: gap.type, reference, message: agentGapMessage(gap) };
}

function agentDraft(files: Readonly<Record<string, string>>, input: Extract<ImportInput, { kind: "agent" }>): Result<ImportDraft, ImportRefusal> {
    const entries = Object.entries(files);
    const only = entries[0];
    if (entries.length !== 1 || only === undefined || !only[0].endsWith(".md")) return err({ reason: "no_entry", entry: "<id>.md" });
    const [path, text] = only;
    let id: string;
    let content: string;
    if (input.format === "foreign") {
        // A person makes only an executor, thus a converted agent is one.
        const converted = convertForeignAgent(text, input.known.mcpServers, "executor");
        if (converted.isErr()) {
            if (converted.error.type === "no_id") return err({ reason: "no_id" });
            const gap = converted.error.gap;
            const fallback = input.id ?? path.slice(path.lastIndexOf("/") + 1, -".md".length);
            return ok({ kind: "agent", id: fallback, files: { [`${fallback}.md`]: text }, text, gaps: [agentGapOf(gap)] });
        }
        id = converted.value.id;
        content = renderAgentFile(converted.value.definition, converted.value.unmappedTools);
    } else {
        id = input.id ?? path.slice(path.lastIndexOf("/") + 1, -".md".length);
        content = text;
    }
    if (id.length === 0) return err({ reason: "no_id" });
    const checked = checkAgentFile(id, `${id}.md`, content, input.known);
    const gaps = checked.status === "draft" ? checked.gaps.map(agentGapOf) : [];
    const draft = { kind: "agent" as const, id, files: { [`${id}.md`]: content }, text: content, gaps };
    return ok(checked.definition === undefined ? draft : { ...draft, definition: checked.definition });
}

/** Parse and check one item. A broken limit is a refusal. Each other problem is a gap of the draft. */
export function parseCustomizationItem(input: ImportInput): Result<ImportDraft, ImportRefusal> {
    return checkedFiles(input.files).andThen((files) => {
        switch (input.kind) {
            case "skill":
                return skillDraft(files, input.id);
            case "template":
                return templateDraft(files, input.id);
            case "agent":
                return agentDraft(files, input);
            default: {
                const _exhaustive: never = input;
                return _exhaustive;
            }
        }
    });
}

/** The text of a refusal. */
export function importRefusalMessage(refusal: ImportRefusal): string {
    switch (refusal.reason) {
        case "too_many_files":
            return `The item holds ${refusal.count} files, and the limit is ${refusal.limit}.`;
        case "file_too_large":
            return `The file "${refusal.path}" holds ${refusal.size} bytes, and the limit is ${refusal.limit} bytes.`;
        case "bad_path":
            return `The path "${refusal.path}" must be relative, with no "." or ".." segment.`;
        case "not_text":
            return `The file "${refusal.path}" is not UTF-8 text.`;
        case "no_entry":
            return `The item has no ${refusal.entry}.`;
        case "no_id":
            return "The item has no name.";
        default: {
            const _exhaustive: never = refusal;
            return _exhaustive;
        }
    }
}

/**
 * The metadata of a published version, which Lumen and Cortex send with a publish. A published version has no gaps,
 * thus the metadata holds no gap count. The item carries its kind, thus the metadata does not.
 */
export type ItemMetadata = {
    readonly title: string;
    readonly description: string;
    /** The role of an agent. */
    readonly role?: AgentRole;
    /** The language of a template. */
    readonly language?: CustomTemplateSummary["language"];
    readonly category?: string;
    readonly tags?: readonly string[];
};

/** The metadata to publish a draft, or `undefined` for a draft with gaps, which no host publishes. */
export function itemMetadataOf(draft: ImportDraft): ItemMetadata | undefined {
    if (draft.gaps.length > 0) return undefined;
    switch (draft.kind) {
        case "skill": {
            if (draft.skill === undefined) return undefined;
            const { title, description, category, tags } = draft.skill;
            return { title: title ?? draft.id, description, category, tags };
        }
        case "template": {
            const entry = draft.files["TEMPLATE.md"];
            if (entry === undefined) return undefined;
            const built = buildCustomTemplateVersion({ expectedId: draft.id, version: 1, templateMarkdown: entry, files: draft.files });
            if (!built.ok) return undefined;
            return { title: built.template.label, description: built.template.description, language: built.template.language };
        }
        case "agent": {
            if (draft.definition === undefined) return undefined;
            const { name, description, role } = draft.definition;
            return { title: name, description, role };
        }
        default: {
            const _exhaustive: never = draft;
            return _exhaustive;
        }
    }
}
