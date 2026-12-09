/**
 * The customization tools of the chat agent. Each tool writes through the `CatalogEditor` of the host, and the host
 * stores the item. A change of the project asks for approval each time, and the ask shows the exact change as text. A
 * change of the personal library of the thread owner asks only to add an MCP server. No tool signs in or sets a
 * credential: a result that needs one gives the link of the setup page.
 */

import { createHash } from "node:crypto";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import { CONNECTOR_IDS } from "../connectors/registry.js";
import type { CatalogEditor, CatalogTarget, EditorDraft, EditorRefusal, ItemRef, SetupChange } from "../catalog/editor.js";
import { BUILTIN_AGENT_IDS } from "../catalog/builtins.js";
import { ownerOf } from "../catalog/owner.js";
import type { AgentCatalogs } from "../catalog/types.js";
import { importRefusalMessage, parseCustomizationItem, type ImportFiles, type KnownReferences } from "../contracts/customization-import.js";
import type { AskRequest } from "./approval/contract.js";
import { defineTool, type Tool, type ToolError } from "./define-tool.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";

/** The most files that an import from the workspace reads, one more than the limit of an item, thus the pipeline refuses it. */
const IMPORT_FILE_CAP = 65;

/** The most bytes that the read of one file of an import takes, one more than the limit of a file. */
const IMPORT_BYTE_CAP = 512 * 1024 + 1;

export type CustomizationToolDeps = {
    readonly editor: CatalogEditor;
    readonly catalogs: AgentCatalogs;
    readonly workspaceFs: WorkspaceFilesystem;
    /** The owner of the thread of the turn. */
    readonly userId: string;
    readonly analysisId: string;
};

const TargetSchema = z.enum(["user", "project"]).describe("`user`: the personal library of the owner of this chat. `project`: the project of this analysis.");
const KindSchema = z.enum(["agent", "skill", "template", "mcp-server"]);

function targetOf(deps: CustomizationToolDeps, target: z.infer<typeof TargetSchema>): CatalogTarget {
    return target === "user" ? { kind: "user", userId: deps.userId } : { kind: "project", analysisId: deps.analysisId };
}

function refusalError(refusal: EditorRefusal): ToolError {
    return { error: `The host refused the change (${refusal.reason})${refusal.text === undefined ? "." : `: ${refusal.text}`}`, retryable: false };
}

/** The target, when the owner can change it. A refused target makes no call of the editor. */
async function allowedTarget(deps: CustomizationToolDeps, session: AgentSession, name: z.infer<typeof TargetSchema>): Promise<Result<CatalogTarget, ToolError>> {
    const targets = await deps.editor.targets(session, { userId: deps.userId, analysisId: deps.analysisId });
    if (targets.length === 0) return err({ error: "The owner of this chat can change no setup.", retryable: false });
    if (!targets.some((target) => target.kind === name)) return err({ error: `The owner of this chat cannot change the target ${name}.`, retryable: false });
    return ok(targetOf(deps, name));
}

/** The connectors, the MCP servers, and the skills that the catalog of the target knows, for the gaps of a draft. */
async function knownOf(deps: CustomizationToolDeps, session: AgentSession, target: z.infer<typeof TargetSchema>): Promise<KnownReferences> {
    const role = target === "user" ? "chat" : "executor";
    const catalog = deps.catalogs.for(ownerOf(role, { analysisId: deps.analysisId, userId: deps.userId }), session);
    const [servers, skills] = await Promise.all([catalog.mcpServers(), catalog.skills.list()]);
    return {
        builtinIds: BUILTIN_AGENT_IDS,
        connectors: new Set(CONNECTOR_IDS),
        mcpServers: new Set(servers.map((server) => server.name)),
        skills: new Set(skills.map((skill) => skill.name)),
    };
}

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

/**
 * A unified diff of one file: the lines between the common head and the common tail as one hunk. The cost grows with
 * the length of the file only.
 */
export function unifiedDiff(path: string, before: string | undefined, after: string | undefined): string {
    const a = before === undefined ? [] : before.split("\n");
    const b = after === undefined ? [] : after.split("\n");
    let head = 0;
    while (head < a.length && head < b.length && a[head] === b[head]) head += 1;
    let tail = 0;
    while (tail < a.length - head && tail < b.length - head && a[a.length - 1 - tail] === b[b.length - 1 - tail]) tail += 1;
    const removed = a.slice(head, a.length - tail);
    const added = b.slice(head, b.length - tail);
    if (removed.length === 0 && added.length === 0) return "";
    return [
        `--- ${before === undefined ? "/dev/null" : `a/${path}`}`,
        `+++ ${after === undefined ? "/dev/null" : `b/${path}`}`,
        `@@ -${head + 1},${removed.length} +${head + 1},${added.length} @@`,
        ...removed.map((line) => `-${line}`),
        ...added.map((line) => `+${line}`),
    ].join("\n");
}

/** The ask of a project change. Its grant key holds the hash of the exact change, thus `always` covers only that change. */
function projectAsk(title: string, command: string, detail: string): AskRequest {
    return { title, command, detail, grantKey: `customize:${sha256(`${command}\n${detail}`)}`, grantScope: "analysis" };
}

/** The ask of a new personal MCP server: `always` covers the same URL in each analysis of the person. */
function mcpAsk(url: string, id: string): AskRequest {
    return { title: `Add the MCP server ${id} to your personal library`, command: `add MCP server ${id} at ${url}`, grantKey: `customize-mcp:${url}`, grantScope: "user" };
}

function fieldList(change: SetupChange): string {
    switch (change.kind) {
        case "attach":
        case "detach":
            return [`edit: ${change.kind}`, `agent: ${change.agent}`, `attachment: ${change.attachment}`, `name: ${change.name}`].join("\n");
        case "role":
            return ["edit: role", `role: ${change.role}`, `agent: ${change.agent}`].join("\n");
        case "enable":
            return ["edit: enable", `item: ${change.item}`, `id: ${change.id}`, `enabled: ${String(change.enabled)}`].join("\n");
        default: {
            const _exhaustive: never = change;
            return _exhaustive;
        }
    }
}

/** The files of an item that the agent wrote into the workspace, read with the confinement of the workspace. */
async function readWorkspaceItem(fs: WorkspaceFilesystem, session: AgentSession, root: string): Promise<Result<ImportFiles, ToolError>> {
    const files: Record<string, Uint8Array> = {};
    const pending = [""];
    while (pending.length > 0) {
        const relative = pending.shift() ?? "";
        const listed = await fs.list({ session, path: relative === "" ? root : `${root}/${relative}` });
        if (listed.isErr()) return err({ error: `The workspace did not list ${root}.`, retryable: true });
        if (listed.value.kind !== "ok") return err({ error: `The path ${root} is not a directory of this analysis.`, retryable: false });
        for (const entry of listed.value.entries) {
            const path = relative === "" ? entry.name : `${relative}/${entry.name}`;
            if (entry.type === "directory") {
                pending.push(path);
                continue;
            }
            if (Object.keys(files).length >= IMPORT_FILE_CAP) return ok(files);
            const read = await fs.readFile({ session, path: `${root}/${path}`, maxBytes: IMPORT_BYTE_CAP });
            if (read.isErr()) return err({ error: `The workspace did not read ${path}.`, retryable: true });
            if (read.value.kind === "ok" || read.value.kind === "truncated") files[path] = read.value.content;
        }
    }
    return ok(files);
}

function trimSlashes(path: string): string {
    let end = path.length;
    while (end > 1 && path[end - 1] === "/") end -= 1;
    return path.slice(0, end);
}

/** A file path of the workspace for a one-file agent: its own name is the path of the file of the item. */
function isAgentFilePath(path: string): boolean {
    return path.endsWith(".md");
}

const listInput = z.object({ target: TargetSchema, kind: KindSchema.optional() });
const readInput = z.object({ target: TargetSchema, kind: KindSchema, id: z.string().min(1), version: z.number().int().positive().optional() });
const writeInput = z.object({
    target: TargetSchema,
    kind: KindSchema,
    id: z.string().min(1).optional().describe("The id of the item. A skill, a template, and an agent take their id from their files when it is absent."),
    files: z.record(z.string(), z.string()).optional().describe("The files of a skill, a template, or an agent, by relative path."),
    url: z.string().optional().describe("The URL of an MCP server."),
    approval: z.enum(["always", "never"]).optional().describe("Whether each call of an MCP server asks the user."),
});
const importInput = z.object({
    target: TargetSchema,
    kind: z.enum(["agent", "skill", "template"]),
    path: z.string().min(1).optional().describe("A path of this analysis: the directory of a skill or a template, or the file of an agent."),
    format: z.enum(["inflexa", "foreign"]).optional().describe("`foreign`: an agent file of Claude Code, GitHub Copilot, or Gemini CLI to convert."),
    from: TargetSchema.optional().describe("Copy the item `id` from this library in place of a path."),
    id: z.string().min(1).optional(),
});
const publishInput = z.object({ target: TargetSchema, kind: KindSchema, id: z.string().min(1) });
const removeInput = z.object({ target: TargetSchema, kind: KindSchema, id: z.string().min(1), version: z.number().int().positive().optional(), archive: z.boolean().optional() });
const setupInput = z.object({
    target: TargetSchema,
    edit: z.enum(["attach", "detach", "role", "enable"]),
    agent: z.string().optional().describe("The agent of an attach, a detach, or a role."),
    attachment: z.enum(["connector", "mcp", "skill"]).optional(),
    name: z.string().optional().describe("The connector, the MCP server, or the skill of an attach or a detach."),
    role: z.enum(["chat", "planner", "profiler", "run", "analogy", "reporter"]).optional(),
    item: z.enum(["mcp", "agent"]).optional().describe("What an enable edit turns on or off."),
    id: z.string().optional(),
    enabled: z.boolean().optional(),
});

function setupChangeOf(input: z.infer<typeof setupInput>): Result<SetupChange, ToolError> {
    const missing = (field: string): Result<SetupChange, ToolError> => err({ error: `The edit ${input.edit} needs \`${field}\`.`, retryable: false });
    switch (input.edit) {
        case "attach":
        case "detach":
            if (input.agent === undefined) return missing("agent");
            if (input.attachment === undefined) return missing("attachment");
            if (input.name === undefined) return missing("name");
            return ok({ kind: input.edit, agent: input.agent, attachment: input.attachment, name: input.name });
        case "role":
            if (input.role === undefined) return missing("role");
            if (input.agent === undefined) return missing("agent");
            return ok({ kind: "role", role: input.role, agent: input.agent });
        case "enable":
            if (input.item === undefined) return missing("item");
            if (input.id === undefined) return missing("id");
            if (input.enabled === undefined) return missing("enabled");
            return ok({ kind: "enable", item: input.item, id: input.id, enabled: input.enabled });
        default: {
            const _exhaustive: never = input.edit;
            return _exhaustive;
        }
    }
}

/** The draft of a write, from the files through the shared pipeline, or the server of an MCP write. */
async function draftOf(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof writeInput>): Promise<Result<EditorDraft, ToolError>> {
    if (input.kind === "mcp-server") {
        if (input.id === undefined || input.url === undefined) return err({ error: "An MCP server needs `id` and `url`.", retryable: false });
        if (!URL.canParse(input.url)) return err({ error: `The URL ${input.url} does not parse.`, retryable: false });
        return ok({ kind: "mcp-server", id: input.id, url: input.url, approval: input.approval ?? "always" });
    }
    if (input.files === undefined) return err({ error: `A ${input.kind} needs its files.`, retryable: false });
    const parsed =
        input.kind === "agent"
            ? parseCustomizationItem({ kind: "agent", format: "inflexa", id: input.id, files: input.files, known: await knownOf(deps, session, input.target) })
            : parseCustomizationItem({ kind: input.kind, id: input.id, files: input.files });
    return parsed.mapErr((refusal): ToolError => ({ error: importRefusalMessage(refusal), retryable: false }));
}

/** The ask of a write: the diff of each file against the item of the target, or the URL of a server. */
async function writeAsk(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof writeInput>): Promise<AskRequest | undefined> {
    if (input.target === "user") return input.kind === "mcp-server" && input.url !== undefined ? mcpAsk(input.url, input.id ?? "") : undefined;
    const draft = await draftOf(deps, session, input);
    if (draft.isErr()) return undefined;
    if (draft.value.kind === "mcp-server") {
        const server = draft.value;
        return projectAsk(`Add the MCP server ${server.id} to the project`, `write_customization project mcp-server ${server.id}`, `url: ${server.url}\napproval: ${server.approval}`);
    }
    const item: ItemRef = { kind: draft.value.kind, id: draft.value.id };
    const current = await deps.editor.read(session, targetOf(deps, "project"), item);
    const before = current.isOk() ? current.value.files : {};
    const after = draft.value.files;
    const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    const detail = paths
        .map((path) => unifiedDiff(path, before[path], after[path]))
        .filter((diff) => diff.length > 0)
        .join("\n");
    return projectAsk(`Write the ${item.kind} ${item.id} into the project`, `write_customization project ${item.kind} ${item.id}`, detail);
}

function withLink<T extends { readonly needsCredential?: boolean }>(deps: CustomizationToolDeps, target: CatalogTarget, view: T): T & { readonly setupLink?: string } {
    if (view.needsCredential !== true) return view;
    const link = deps.editor.setupLink(target);
    return link === undefined ? view : { ...view, setupLink: link };
}

/** The customization tools of the chat agent of one turn. */
export function createCustomizationTools(deps: CustomizationToolDeps): Tool[] {
    const list = defineTool({
        id: "list_customizations",
        description:
            "List the agents, skills, templates, and MCP servers of a library: `user` is the personal library of the owner of this chat, " +
            "`project` is the project of this analysis. A refused target means that the owner cannot change it.",
        inputSchema: listInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target}${input.kind === undefined ? "" : ` ${input.kind}`}`,
        concurrent: true,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const listed = await deps.editor.list(ctx.session, target.value, input.kind);
            return listed.isErr() ? err(refusalError(listed.error)) : ok({ items: listed.value });
        },
    });

    const read = defineTool({
        id: "read_customization",
        description: "Read one agent, skill, template, or MCP server of a library, with its files and its gaps.",
        inputSchema: readInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id}`,
        concurrent: true,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const view = await deps.editor.read(ctx.session, target.value, { kind: input.kind, id: input.id, version: input.version });
            return view.isErr() ? err(refusalError(view.error)) : ok(withLink(deps, target.value, view.value));
        },
    });

    const write = defineTool({
        id: "write_customization",
        description:
            "Write a draft of an agent, a skill, a template, or an MCP server into a library. A draft with gaps stays a draft: fix its gaps, " +
            "then publish it. A change of the project asks the user each time. You never sign in: when the result holds a setupLink, give it to the user.",
        inputSchema: writeInput,
        view: { input: (input) => ({ target: input.target, kind: input.kind, id: input.id, url: input.url, paths: Object.keys(input.files ?? {}) }) },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id ?? ""}`,
        approval: (input, ctx) => writeAsk(deps, ctx.session, input),
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const draft = await draftOf(deps, ctx.session, input);
            if (draft.isErr()) return err(draft.error);
            const written = await deps.editor.writeDraft(ctx.session, target.value, draft.value);
            return written.isErr() ? err(refusalError(written.error)) : ok(withLink(deps, target.value, written.value));
        },
    });

    const importTool = defineTool({
        id: "import_customization",
        description:
            "Import a skill, a template, or an agent into a library: from a path of this analysis (a directory of a skill or a template, the file of " +
            "an agent), or as a copy from the other library. An agent file of Claude Code, GitHub Copilot, or Gemini CLI converts with format `foreign`.",
        inputSchema: importInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.path ?? input.id ?? ""}`,
        approval: (input) =>
            input.target === "project"
                ? projectAsk(
                      `Import the ${input.kind} ${input.id ?? input.path ?? ""} into the project`,
                      `import_customization project ${input.kind} ${input.from === undefined ? `path:${input.path ?? ""}` : `${input.from}:${input.id ?? ""}`}`,
                      input.from === undefined ? `source: workspace:${input.path ?? ""}` : `source: the ${input.from} library, item ${input.id ?? ""}`,
                  )
                : undefined,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            if (input.from !== undefined) {
                if (input.id === undefined) return err({ error: "A copy needs the `id` of the item.", retryable: false });
                const copied = await deps.editor.copy(ctx.session, { target: targetOf(deps, input.from), item: { kind: input.kind, id: input.id } }, target.value);
                return copied.isErr() ? err(refusalError(copied.error)) : ok(withLink(deps, target.value, copied.value));
            }
            if (input.path === undefined) return err({ error: "An import needs a `path` or a `from` library.", retryable: false });
            const path = trimSlashes(input.path);
            let files: ImportFiles;
            if (input.kind === "agent" && isAgentFilePath(path)) {
                const readFile = await deps.workspaceFs.readFile({ session: ctx.session, path, maxBytes: IMPORT_BYTE_CAP });
                if (readFile.isErr() || readFile.value.kind === "not_found" || readFile.value.kind === "out_of_scope")
                    return err({ error: `The path ${path} is not a file of this analysis.`, retryable: false });
                files = { [path.slice(path.lastIndexOf("/") + 1)]: readFile.value.content };
            } else {
                const read = await readWorkspaceItem(deps.workspaceFs, ctx.session, path);
                if (read.isErr()) return err(read.error);
                files = read.value;
            }
            const parsed =
                input.kind === "agent"
                    ? parseCustomizationItem({ kind: "agent", format: input.format ?? "inflexa", id: input.id, files, known: await knownOf(deps, ctx.session, input.target) })
                    : parseCustomizationItem({ kind: input.kind, id: input.id ?? path.slice(path.lastIndexOf("/") + 1), files });
            if (parsed.isErr()) return err({ error: importRefusalMessage(parsed.error), retryable: false });
            const written = await deps.editor.writeDraft(ctx.session, target.value, parsed.value, `workspace:${path}`);
            return written.isErr() ? err(refusalError(written.error)) : ok(withLink(deps, target.value, written.value));
        },
    });

    const publish = defineTool({
        id: "publish_customization",
        description: "Publish a draft with no gaps, thus the agents of the library use it.",
        inputSchema: publishInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id}`,
        approval: (input) =>
            input.target === "project"
                ? projectAsk(`Publish the ${input.kind} ${input.id} in the project`, `publish_customization project ${input.kind} ${input.id}`, `item: ${input.kind} ${input.id}`)
                : undefined,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const published = await deps.editor.publish(ctx.session, target.value, { kind: input.kind, id: input.id });
            return published.isErr() ? err(refusalError(published.error)) : ok(withLink(deps, target.value, published.value));
        },
    });

    const remove = defineTool({
        id: "remove_customization",
        description: "Delete an item of a library, or archive it with `archive: true`.",
        inputSchema: removeInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id}`,
        approval: (input) =>
            input.target === "project"
                ? projectAsk(
                      `${input.archive === true ? "Archive" : "Delete"} the ${input.kind} ${input.id} of the project`,
                      `remove_customization project ${input.kind} ${input.id}`,
                      `item: ${input.kind} ${input.id}${input.version === undefined ? "" : `@${input.version}`}\nmode: ${input.archive === true ? "archive" : "delete"}`,
                  )
                : undefined,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const removed = await deps.editor.remove(ctx.session, target.value, { kind: input.kind, id: input.id, version: input.version }, input.archive === true ? "archive" : "delete");
            return removed.isErr() ? err(refusalError(removed.error)) : ok({ removed: true });
        },
    });

    const setup = defineTool({
        id: "change_setup",
        description:
            "Change the setup of a library: attach or detach a connector, an MCP server, or a skill for an agent; choose the agent of a role; or turn " +
            "an MCP server or an agent on or off. The org decides which connectors are on.",
        inputSchema: setupInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.edit}`,
        approval: (input) => {
            if (input.target !== "project") return undefined;
            const change = setupChangeOf(input);
            if (change.isErr()) return undefined;
            return projectAsk(`Change the setup of the project: ${change.value.kind}`, `change_setup project ${change.value.kind}`, fieldList(change.value));
        },
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const change = setupChangeOf(input);
            if (change.isErr()) return err(change.error);
            const changed = await deps.editor.editSetup(ctx.session, target.value, change.value);
            return changed.isErr() ? err(refusalError(changed.error)) : ok(changed.value);
        },
    });

    return [list, read, write, importTool, publish, remove, setup];
}

