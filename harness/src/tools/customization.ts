/**
 * The customization tools of the chat agent. Each tool writes through the `CatalogEditor` of the host, and the host
 * stores the item. A tool changes one of the two levels of the customization: `user`, the library of the person of the
 * session, or `analysis`, the library of the analysis of the session.
 *
 * A change of the analysis asks for approval each time. The ask shows the exact change as text, and an `always` grant
 * keys on the hash of that text, thus it never covers a later different change. A change of the library of the person
 * asks only to add an MCP server or to read a path of the host. No tool signs in or sets a credential: a result that
 * needs one gives the link of the setup page.
 */

import { createHash } from "node:crypto";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import { CONNECTOR_IDS } from "../connectors/registry.js";
import type { CatalogEditor, CatalogTarget, EditorDraft, EditorRefusal, ItemRef, ItemView, SetupChange } from "../catalog/editor.js";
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

/** The files of a customization item on the host, read with the confinement of the host. The error is a line for the agent. */
export type HostItemReader = (path: string) => Promise<Result<ImportFiles, string>>;

export type CustomizationToolDeps = {
    readonly editor: CatalogEditor;
    readonly catalogs: AgentCatalogs;
    readonly workspaceFs: WorkspaceFilesystem;
    /** The reader of a path of the host. Absent: an import reads only the workspace of the analysis and the other library. */
    readonly hostItems?: HostItemReader;
};

const TargetSchema = z
    .enum(["user", "analysis"])
    .describe("`user`: the personal library of the person of this chat. `analysis`: the library of this analysis, which each of its runs uses.");
const KindSchema = z.enum(["agent", "skill", "template", "mcp-server"]);

function targetOf(name: z.infer<typeof TargetSchema>): CatalogTarget {
    return { kind: name };
}

function refusalError(refusal: EditorRefusal): ToolError {
    return { error: `The host refused the change (${refusal.reason})${refusal.text === undefined ? "." : `: ${refusal.text}`}`, retryable: false };
}

/** The target, when the person can change it. A refused target makes no call of the editor. */
async function allowedTarget(
    deps: CustomizationToolDeps,
    session: AgentSession,
    name: z.infer<typeof TargetSchema>,
): Promise<Result<CatalogTarget, ToolError>> {
    const targets = await deps.editor.targets(session);
    if (targets.length === 0) return err({ error: "The person of this chat can change no setup.", retryable: false });
    if (!targets.some((target) => target.kind === name)) return err({ error: `The person of this chat cannot change the target ${name}.`, retryable: false });
    return ok(targetOf(name));
}

/** The connectors, the MCP servers, and the skills that the catalog of the target knows, for the gaps of a draft. */
async function knownOf(deps: CustomizationToolDeps, session: AgentSession, target: z.infer<typeof TargetSchema>): Promise<KnownReferences> {
    const catalog = deps.catalogs.for(ownerOf(target === "user" ? "chat" : "executor", session), session);
    const [servers, skills] = await Promise.all([catalog.mcpServers(), catalog.skills.list()]);
    return {
        builtinIds: BUILTIN_AGENT_IDS,
        connectors: new Set(CONNECTOR_IDS),
        mcpServers: new Set(servers.map((server) => server.name)),
        skills: new Set(skills.map((skill) => skill.name)),
    };
}

function sha256(text: string | Uint8Array): string {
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

/** The files of an item as an ask shows them: each path with the SHA-256 of its content, in path order. */
export function fileListOf(files: Readonly<Record<string, string | Uint8Array>>): string {
    return Object.keys(files)
        .sort()
        .map((path) => `${path}  sha256:${sha256(files[path] ?? "")}`)
        .join("\n");
}

/** An ask whose grant key holds the hash of the exact change, thus `always` covers only that change. */
function contentAsk(title: string, command: string, detail: string, grantScope: AskRequest["grantScope"]): AskRequest {
    return { title, command, detail, grantKey: `customize:${sha256(`${command}\n${detail}`)}`, grantScope };
}

/** The ask of a change of the analysis. */
function analysisAsk(title: string, command: string, detail: string): AskRequest {
    return contentAsk(title, command, detail, "analysis");
}

/** The ask of a new personal MCP server: `always` covers the same URL in each analysis of the person. */
function mcpAsk(url: string, id: string): AskRequest {
    return {
        title: `Add the MCP server ${id} to your personal library`,
        command: `add MCP server ${id} at ${url}`,
        grantKey: `customize-mcp:${url}`,
        grantScope: "user",
    };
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

const FilesItemSchema = z.object({
    kind: z.enum(["agent", "skill", "template"]),
    id: z.string().min(1).optional().describe("The id of the item. A skill, a template, and an agent take their id from their files when it is absent."),
    files: z.record(z.string(), z.string()).describe("The files of the item, by relative path."),
});
const McpServerBase = {
    kind: z.literal("mcp-server"),
    id: z.string().min(1),
    url: z.string().describe("The URL of the HTTP MCP server."),
    approval: z.enum(["always", "never"]).optional().describe("Whether each call of the server asks the user. Absent: always."),
};
const McpServerItemSchema = z.discriminatedUnion("auth", [
    z.object({ ...McpServerBase, auth: z.literal("oauth").describe("The server signs its user in with OAuth.") }),
    z.object({
        ...McpServerBase,
        auth: z.literal("headers").describe("The server takes its credential in headers."),
        headers: z.record(z.string(), z.string()).describe("The headers. A value can reference a stored credential as ${cred:<name>}."),
    }),
    z.object({ ...McpServerBase, auth: z.literal("none").describe("The server needs no credential.") }),
]);
const writeInput = z.object({
    target: TargetSchema,
    item: z.discriminatedUnion("kind", [FilesItemSchema, McpServerItemSchema]),
});

const importInput = z.object({
    target: TargetSchema,
    kind: z.enum(["agent", "skill", "template"]),
    source: z.discriminatedUnion("from", [
        z.object({
            from: z.enum(["workspace", "host"]),
            path: z.string().min(1).describe("The directory of a skill or a template, or the file of an agent: a path of this analysis, or of the host."),
            format: z.enum(["inflexa", "foreign"]).optional().describe("`foreign`: an agent file of Claude Code, GitHub Copilot, or Gemini CLI to convert."),
        }),
        z.object({ from: z.literal("library"), library: TargetSchema, id: z.string().min(1) }),
    ]),
    id: z.string().min(1).optional().describe("The id of the new item. Absent: the id of its files."),
});
const publishInput = z.object({ target: TargetSchema, kind: KindSchema, id: z.string().min(1) });
const removeInput = z.object({
    target: TargetSchema,
    kind: KindSchema,
    id: z.string().min(1),
    version: z.number().int().positive().optional(),
    archive: z.boolean().optional(),
});
const setupInput = z.object({
    target: TargetSchema,
    change: z.discriminatedUnion("edit", [
        z.object({
            edit: z.enum(["attach", "detach"]),
            agent: z.string(),
            attachment: z.enum(["connector", "mcp", "skill"]),
            name: z.string().describe("The connector, the MCP server, or the skill."),
        }),
        z.object({ edit: z.literal("role"), role: z.enum(["chat", "planner", "profiler", "run", "analogy", "reporter"]), agent: z.string() }),
        z.object({ edit: z.literal("enable"), item: z.enum(["mcp", "agent"]), id: z.string(), enabled: z.boolean() }),
    ]),
});

function setupChangeOf(change: z.infer<typeof setupInput>["change"]): SetupChange {
    switch (change.edit) {
        case "attach":
        case "detach":
            return { kind: change.edit, agent: change.agent, attachment: change.attachment, name: change.name };
        case "role":
            return { kind: "role", role: change.role, agent: change.agent };
        case "enable":
            return { kind: "enable", item: change.item, id: change.id, enabled: change.enabled };
        default: {
            const _exhaustive: never = change;
            return _exhaustive;
        }
    }
}

/** The draft of a write, from the files through the shared pipeline, or the server of an MCP write. */
async function draftOf(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof writeInput>): Promise<Result<EditorDraft, ToolError>> {
    const { item } = input;
    if (item.kind === "mcp-server") {
        if (!URL.canParse(item.url)) return err({ error: `The URL ${item.url} does not parse.`, retryable: false });
        const base = { kind: "mcp-server", id: item.id, url: item.url, approval: item.approval ?? "always" } as const;
        return ok(item.auth === "headers" ? { ...base, auth: "headers", headers: item.headers } : { ...base, auth: item.auth });
    }
    const parsed =
        item.kind === "agent"
            ? parseCustomizationItem({ kind: "agent", format: "inflexa", id: item.id, files: item.files, known: await knownOf(deps, session, input.target) })
            : parseCustomizationItem({ kind: item.kind, id: item.id, files: item.files });
    return parsed.mapErr((refusal): ToolError => ({ error: importRefusalMessage(refusal), retryable: false }));
}

/** The diff of each file of `after` against the item of the library, or the file list of a new item. */
async function changeDetail(
    deps: CustomizationToolDeps,
    session: AgentSession,
    target: CatalogTarget,
    item: ItemRef,
    after: Readonly<Record<string, string>>,
): Promise<string> {
    const current = await deps.editor.read(session, target, item);
    const before = current.isOk() ? current.value.files : {};
    const paths = [...new Set([...Object.keys(before), ...Object.keys(after)])].sort();
    return paths
        .map((path) => unifiedDiff(path, before[path], after[path]))
        .filter((diff) => diff.length > 0)
        .join("\n");
}

/** The ask of a write: the diff of each file against the item of the analysis, or the URL of a server. */
async function writeAsk(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof writeInput>): Promise<AskRequest | undefined> {
    const { item } = input;
    if (input.target === "user") return item.kind === "mcp-server" ? mcpAsk(item.url, item.id) : undefined;
    const draft = await draftOf(deps, session, input);
    if (draft.isErr()) return undefined;
    if (draft.value.kind === "mcp-server") {
        const server = draft.value;
        const headers =
            server.auth === "headers"
                ? Object.keys(server.headers)
                      .sort()
                      .map((name) => `header: ${name}: ${server.headers[name] ?? ""}`)
                : [];
        return analysisAsk(
            `Add the MCP server ${server.id} to the analysis`,
            `write_customization analysis mcp-server ${server.id}`,
            [`url: ${server.url}`, `approval: ${server.approval}`, `auth: ${server.auth}`, ...headers].join("\n"),
        );
    }
    const ref: ItemRef = { kind: draft.value.kind, id: draft.value.id };
    const detail = await changeDetail(deps, session, targetOf("analysis"), ref, draft.value.files);
    return analysisAsk(`Write the ${ref.kind} ${ref.id} into the analysis`, `write_customization analysis ${ref.kind} ${ref.id}`, detail);
}

function withLink<T extends { readonly needsCredential: boolean }>(
    deps: CustomizationToolDeps,
    session: AgentSession,
    target: CatalogTarget,
    view: T,
): T & { readonly setupLink?: string } {
    if (!view.needsCredential) return view;
    const link = deps.editor.setupLink(session, target);
    return link === undefined ? view : { ...view, setupLink: link };
}

/** The files of an import from the workspace or from the host. */
async function importFilesOf(
    deps: CustomizationToolDeps,
    session: AgentSession,
    input: z.infer<typeof importInput>,
    source: Extract<z.infer<typeof importInput>["source"], { from: "workspace" | "host" }>,
): Promise<Result<ImportFiles, ToolError>> {
    const path = trimSlashes(source.path);
    if (source.from === "host") {
        if (deps.hostItems === undefined)
            return err({ error: "This host gives no path of the host to an import. Import from the workspace.", retryable: false });
        const read = await deps.hostItems(path);
        return read.mapErr((error): ToolError => ({ error, retryable: false }));
    }
    if (input.kind === "agent" && isAgentFilePath(path)) {
        const readFile = await deps.workspaceFs.readFile({ session, path, maxBytes: IMPORT_BYTE_CAP });
        if (readFile.isErr() || readFile.value.kind === "not_found" || readFile.value.kind === "out_of_scope")
            return err({ error: `The path ${path} is not a file of this analysis.`, retryable: false });
        return ok({ [path.slice(path.lastIndexOf("/") + 1)]: readFile.value.content });
    }
    return readWorkspaceItem(deps.workspaceFs, session, path);
}

/** The text of a source of an import, for the ask and for the record of the copy. */
function sourceText(source: z.infer<typeof importInput>["source"]): string {
    return source.from === "library" ? `${source.library}:${source.id}` : `${source.from}:${trimSlashes(source.path)}`;
}

/**
 * The ask of an import. A read of the host always asks, because the path is outside the analysis. An import into the
 * analysis asks too. The ask shows each file with its hash, or the item of the other library.
 */
async function importAsk(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof importInput>): Promise<AskRequest | undefined> {
    const { source } = input;
    if (source.from !== "host" && input.target === "user") return undefined;
    const command = `import_customization ${input.target} ${input.kind} ${sourceText(source)}`;
    const title = `Import the ${input.kind} ${input.id ?? (source.from === "library" ? source.id : trimSlashes(source.path))} into the ${input.target === "user" ? "personal library" : "analysis"}`;
    if (source.from === "library") {
        const view = await deps.editor.read(session, targetOf(source.library), { kind: input.kind, id: source.id });
        return analysisAsk(title, command, view.isOk() ? fileListOf(view.value.files) : `item: ${source.library} ${input.kind} ${source.id}`);
    }
    const files = await importFilesOf(deps, session, input, source);
    if (files.isErr()) return undefined;
    return contentAsk(title, command, fileListOf(files.value), input.target === "user" ? "user" : "analysis");
}

/** The ask of a publish into the analysis: the files of the draft, each with its hash. */
async function publishAsk(deps: CustomizationToolDeps, session: AgentSession, input: z.infer<typeof publishInput>): Promise<AskRequest | undefined> {
    if (input.target !== "analysis") return undefined;
    const view = await deps.editor.read(session, targetOf("analysis"), { kind: input.kind, id: input.id });
    const detail = view.isOk() ? itemDetail(view.value) : `item: ${input.kind} ${input.id}`;
    return analysisAsk(`Publish the ${input.kind} ${input.id} in the analysis`, `publish_customization analysis ${input.kind} ${input.id}`, detail);
}

function itemDetail(view: ItemView): string {
    return view.kind === "mcp-server" ? `url: ${view.url ?? ""}` : fileListOf(view.files);
}

/** The customization tools of the chat agent of one turn. */
export function createCustomizationTools(deps: CustomizationToolDeps): Tool[] {
    const list = defineTool({
        id: "list_customizations",
        description:
            "List the agents, skills, templates, and MCP servers of a library: `user` is the personal library of the person of this chat, " +
            "`analysis` is the library of this analysis. A refused target means that the person cannot change it.",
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
            return view.isErr() ? err(refusalError(view.error)) : ok(withLink(deps, ctx.session, target.value, view.value));
        },
    });

    const write = defineTool({
        id: "write_customization",
        description:
            "Write a draft of an agent, a skill, a template, or an MCP server into a library. A draft with gaps stays a draft: fix its gaps, " +
            "then publish it. A change of the analysis asks the user each time. You never sign in: when the result holds a setupLink, give it to the user.",
        inputSchema: writeInput,
        view: {
            input: (input) =>
                input.item.kind === "mcp-server"
                    ? { target: input.target, kind: input.item.kind, id: input.item.id, url: input.item.url, auth: input.item.auth }
                    : { target: input.target, kind: input.item.kind, id: input.item.id, paths: Object.keys(input.item.files) },
        },
        describeCall: (input) => `${input.target} ${input.item.kind} ${input.item.id ?? ""}`,
        approval: (input, ctx) => writeAsk(deps, ctx.session, input),
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const draft = await draftOf(deps, ctx.session, input);
            if (draft.isErr()) return err(draft.error);
            const written = await deps.editor.writeDraft(ctx.session, target.value, draft.value);
            return written.isErr() ? err(refusalError(written.error)) : ok(withLink(deps, ctx.session, target.value, written.value));
        },
    });

    const importTool = defineTool({
        id: "import_customization",
        description:
            "Import a skill, a template, or an agent into a library: from a path of this analysis (`workspace`), from a path of the host (`host`), or " +
            "as a copy from the other library (`library`). A skill or a template is a directory, and an agent is one file. An agent file of Claude Code, " +
            "GitHub Copilot, or Gemini CLI converts with format `foreign`.",
        inputSchema: importInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${sourceText(input.source)}`,
        approval: (input, ctx) => importAsk(deps, ctx.session, input),
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const { source } = input;
            if (source.from === "library") {
                const copied = await deps.editor.copy(
                    ctx.session,
                    { target: targetOf(source.library), item: { kind: input.kind, id: source.id } },
                    target.value,
                    input.id,
                );
                return copied.isErr() ? err(refusalError(copied.error)) : ok(withLink(deps, ctx.session, target.value, copied.value));
            }
            const files = await importFilesOf(deps, ctx.session, input, source);
            if (files.isErr()) return err(files.error);
            const path = trimSlashes(source.path);
            const parsed =
                input.kind === "agent"
                    ? parseCustomizationItem({
                          kind: "agent",
                          format: source.format ?? "inflexa",
                          id: input.id,
                          files: files.value,
                          known: await knownOf(deps, ctx.session, input.target),
                      })
                    : parseCustomizationItem({ kind: input.kind, id: input.id ?? path.slice(path.lastIndexOf("/") + 1), files: files.value });
            if (parsed.isErr()) return err({ error: importRefusalMessage(parsed.error), retryable: false });
            const written = await deps.editor.writeDraft(ctx.session, target.value, parsed.value, sourceText(source));
            return written.isErr() ? err(refusalError(written.error)) : ok(withLink(deps, ctx.session, target.value, written.value));
        },
    });

    const publish = defineTool({
        id: "publish_customization",
        description: "Publish a draft with no gaps, thus the agents of the library use it.",
        inputSchema: publishInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id}`,
        approval: (input, ctx) => publishAsk(deps, ctx.session, input),
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const published = await deps.editor.publish(ctx.session, target.value, { kind: input.kind, id: input.id });
            return published.isErr() ? err(refusalError(published.error)) : ok(withLink(deps, ctx.session, target.value, published.value));
        },
    });

    const remove = defineTool({
        id: "remove_customization",
        description: "Delete an item of a library, or archive it with `archive: true`.",
        inputSchema: removeInput,
        view: { input: (input) => input },
        describeCall: (input) => `${input.target} ${input.kind} ${input.id}`,
        approval: (input) =>
            input.target === "analysis"
                ? analysisAsk(
                      `${input.archive === true ? "Archive" : "Delete"} the ${input.kind} ${input.id} of the analysis`,
                      `remove_customization analysis ${input.kind} ${input.id}`,
                      `item: ${input.kind} ${input.id}${input.version === undefined ? "" : `@${input.version}`}\nmode: ${input.archive === true ? "archive" : "delete"}`,
                  )
                : undefined,
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const removed = await deps.editor.remove(
                ctx.session,
                target.value,
                { kind: input.kind, id: input.id, version: input.version },
                input.archive === true ? "archive" : "delete",
            );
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
        describeCall: (input) => `${input.target} ${input.change.edit}`,
        approval: (input) => {
            if (input.target !== "analysis") return undefined;
            const change = setupChangeOf(input.change);
            return analysisAsk(`Change the setup of the analysis: ${change.kind}`, `change_setup analysis ${change.kind}`, fieldList(change));
        },
        execute: async (input, ctx) => {
            const target = await allowedTarget(deps, ctx.session, input.target);
            if (target.isErr()) return err(target.error);
            const changed = await deps.editor.editSetup(ctx.session, target.value, setupChangeOf(input.change));
            return changed.isErr() ? err(refusalError(changed.error)) : ok(changed.value);
        },
    });

    return [list, read, write, importTool, publish, remove, setup];
}
