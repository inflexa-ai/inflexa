import { afterEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { err, ok } from "neverthrow";

import type { CatalogEditor, CatalogTarget, EditorDraft, ItemView, SetupChange } from "../../catalog/editor.js";
import { createInMemoryCatalog } from "../../catalog/memory.js";
import { singleCatalog } from "../../catalog/owner.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { makeToolContext } from "../__fixtures__/tool-context.js";
import { createCustomizationTools, fileListOf, unifiedDiff, type HostItemReader } from "../customization.js";
import type { Tool } from "../define-tool.js";

type Write = { readonly target: CatalogTarget; readonly draft: EditorDraft; readonly source?: string };

/** An editor over memory. It records each write, and it gives the targets of the test. */
function memoryEditor(
    targets: readonly CatalogTarget["kind"][],
    opts: { readonly needsCredential?: boolean; readonly current?: Readonly<Record<string, string>> } = {},
) {
    const writes: Write[] = [];
    const setups: SetupChange[] = [];
    const viewOf = (draft: EditorDraft): ItemView => ({
        kind: draft.kind,
        id: draft.id,
        status: draft.kind !== "mcp-server" && draft.gaps.length > 0 ? "draft" : "published",
        files: draft.kind === "mcp-server" ? {} : draft.files,
        gaps: draft.kind === "mcp-server" ? [] : draft.gaps,
        url: draft.kind === "mcp-server" ? draft.url : undefined,
        needsCredential: opts.needsCredential === true,
    });
    const editor: CatalogEditor = {
        targets: () => Promise.resolve(targets.map((kind): CatalogTarget => ({ kind }))),
        list: () => Promise.resolve(ok([])),
        read: (_session, _target, item) =>
            Promise.resolve(
                opts.current === undefined
                    ? err({ reason: "not_found" })
                    : ok({ kind: item.kind, id: item.id, status: "published", files: opts.current, gaps: [], needsCredential: false }),
            ),
        writeDraft: (_session, target, draft, source) => {
            writes.push({ target, draft, source });
            return Promise.resolve(ok(viewOf(draft)));
        },
        publish: () => Promise.resolve(err({ reason: "invalid" })),
        copy: () => Promise.resolve(err({ reason: "not_found" })),
        remove: () => Promise.resolve(ok(undefined)),
        editSetup: (_session, _target, change) => {
            setups.push(change);
            return Promise.resolve(ok({ roles: {}, agents: [] }));
        },
        setupLink: (session, target) => `https://lumen.example/${session.scope.analysisId}/setup/${target.kind}`,
    };
    return { editor, writes, setups };
}

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function toolsWith(editor: CatalogEditor, root = "/nowhere", hostItems?: HostItemReader): ReadonlyMap<string, Tool> {
    const tools = createCustomizationTools({
        editor,
        catalogs: singleCatalog(createInMemoryCatalog()),
        workspaceFs: createWorkspaceFilesystem({ resolveWorkspaceRoot: () => Promise.resolve(root) }),
        hostItems,
    });
    return new Map(tools.map((tool) => [tool.id, tool]));
}

function toolOf(tools: ReadonlyMap<string, Tool>, id: string): Tool {
    const tool = tools.get(id);
    if (tool === undefined) throw new Error(`no tool ${id}`);
    return tool;
}

const SKILL_MD = "---\nname: qc\ndescription: Read before you check a count table.\n---\n# QC\n";
const SKILL: Readonly<Record<string, string>> = { "SKILL.md": SKILL_MD };
const session = makeSession({ user: "u1", scope: { kind: "analysis", analysisId: "a1", threadId: "t1" } });
const ctx = { ...makeToolContext().ctx, session };
const approvalCtx = { invocationId: "call-1", session };

describe("the customization tools", () => {
    it("refuses a target that the person cannot change, before any write", async () => {
        const { editor, writes } = memoryEditor(["user"]);
        const result = await toolOf(toolsWith(editor), "write_customization").execute({ target: "analysis", item: { kind: "skill", files: SKILL } }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The person of this chat cannot change the target analysis.");
        expect(writes).toEqual([]);
    });

    it("says that the person can change no setup when the host gives no target", async () => {
        const { editor } = memoryEditor([]);
        const result = await toolOf(toolsWith(editor), "list_customizations").execute({ target: "user" }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The person of this chat can change no setup.");
    });

    it("asks for a skill change of the analysis with the diff of its files, and an always covers only the same change", async () => {
        const { editor } = memoryEditor(["user", "analysis"], { current: { "SKILL.md": "---\nname: qc\ndescription: Old.\n---\n# QC\n" } });
        const write = toolOf(toolsWith(editor), "write_customization");
        const ask = await write.approval?.({ target: "analysis", item: { kind: "skill", files: SKILL } }, approvalCtx);
        const other = await write.approval?.({ target: "analysis", item: { kind: "skill", files: { "SKILL.md": `${SKILL_MD}More.\n` } } }, approvalCtx);

        expect(ask?.title).toBe("Write the skill qc into the analysis");
        expect(ask?.detail).toContain("-description: Old.");
        expect(ask?.detail).toContain("+description: Read before you check a count table.");
        expect(ask?.grantScope).toBe("analysis");
        expect(other?.grantKey).not.toBe(ask?.grantKey);
    });

    it("lists the fields of a setup edit of the analysis in the ask", async () => {
        const { editor } = memoryEditor(["analysis"]);
        const ask = await toolOf(toolsWith(editor), "change_setup").approval?.(
            { target: "analysis", change: { edit: "attach", agent: "planner", attachment: "skill", name: "qc" } },
            approvalCtx,
        );
        expect(ask?.detail).toBe("edit: attach\nagent: planner\nattachment: skill\nname: qc");
    });

    it("writes a personal skill draft with no ask", async () => {
        const { editor, writes } = memoryEditor(["user"]);
        const write = toolOf(toolsWith(editor), "write_customization");
        const input = { target: "user" as const, item: { kind: "skill" as const, files: SKILL } };
        expect(await write.approval?.(input, approvalCtx)).toBeUndefined();
        expect((await write.execute(input, ctx)).isOk()).toBe(true);
        expect(writes.map((each) => [each.target, each.draft.kind, each.draft.id])).toEqual([[{ kind: "user" }, "skill", "qc"]]);
    });

    it("asks for a personal MCP server with its URL, writes its auth, and gives the setup link when it needs a sign-in", async () => {
        const { editor, writes } = memoryEditor(["user"], { needsCredential: true });
        const write = toolOf(toolsWith(editor), "write_customization");
        const input = { target: "user" as const, item: { kind: "mcp-server" as const, id: "lims", url: "https://lims.example/mcp", auth: "oauth" as const } };
        const ask = await write.approval?.(input, approvalCtx);
        expect(ask).toMatchObject({
            command: "add MCP server lims at https://lims.example/mcp",
            grantKey: "customize-mcp:https://lims.example/mcp",
            grantScope: "user",
        });
        expect((await write.execute(input, ctx))._unsafeUnwrap()).toMatchObject({ setupLink: "https://lumen.example/a1/setup/user" });
        expect(writes[0]?.draft).toEqual({ kind: "mcp-server", id: "lims", url: "https://lims.example/mcp", approval: "always", auth: "oauth" });
    });

    it("writes the headers of an MCP server with header auth, and shows each header in the ask of the analysis", async () => {
        const { editor, writes } = memoryEditor(["analysis"]);
        const write = toolOf(toolsWith(editor), "write_customization");
        const input = {
            target: "analysis" as const,
            item: {
                kind: "mcp-server" as const,
                id: "lims",
                url: "https://lims.example/mcp",
                auth: "headers" as const,
                headers: { authorization: "Bearer ${cred:lims}" },
            },
        };
        const ask = await write.approval?.(input, approvalCtx);
        expect(ask?.detail).toBe("url: https://lims.example/mcp\napproval: always\nauth: headers\nheader: authorization: Bearer ${cred:lims}");
        (await write.execute(input, ctx))._unsafeUnwrap();
        expect(writes[0]?.draft).toMatchObject({ auth: "headers", headers: { authorization: "Bearer ${cred:lims}" } });
    });

    it("imports a skill from the workspace through the pipeline, with its source", async () => {
        const root = await mkdtemp(join(tmpdir(), "customization-import-"));
        roots.push(root);
        await mkdir(join(root, "notes", "qc", "references"), { recursive: true });
        await writeFile(join(root, "notes", "qc", "SKILL.md"), SKILL_MD);
        await writeFile(join(root, "notes", "qc", "references", "a.md"), "A");
        const { editor, writes } = memoryEditor(["user"]);

        const result = await toolOf(toolsWith(editor, root), "import_customization").execute(
            { target: "user", kind: "skill", source: { from: "workspace", path: "notes/qc" } },
            ctx,
        );

        expect(result.isOk()).toBe(true);
        expect(writes).toHaveLength(1);
        expect(writes[0]?.source).toBe("workspace:notes/qc");
        expect(writes[0]?.draft).toMatchObject({ kind: "skill", id: "qc", files: { "SKILL.md": SKILL_MD, "references/a.md": "A" } });
    });

    it("refuses an import from outside the analysis, and the editor gets no write", async () => {
        const root = await mkdtemp(join(tmpdir(), "customization-import-"));
        roots.push(root);
        const { editor, writes } = memoryEditor(["user"]);
        const result = await toolOf(toolsWith(editor, root), "import_customization").execute(
            { target: "user", kind: "skill", source: { from: "workspace", path: "../other/skill" } },
            ctx,
        );
        expect(result.isErr()).toBe(true);
        expect(writes).toEqual([]);
    });

    it("asks for an import of the analysis with each file and its hash, and an always never covers different content", async () => {
        const root = await mkdtemp(join(tmpdir(), "customization-import-"));
        roots.push(root);
        await mkdir(join(root, "notes", "qc"), { recursive: true });
        await writeFile(join(root, "notes", "qc", "SKILL.md"), SKILL_MD);
        const { editor } = memoryEditor(["analysis"]);
        const importTool = toolOf(toolsWith(editor, root), "import_customization");
        const input = { target: "analysis" as const, kind: "skill" as const, source: { from: "workspace" as const, path: "notes/qc" } };

        const first = await importTool.approval?.(input, approvalCtx);
        await writeFile(join(root, "notes", "qc", "SKILL.md"), `${SKILL_MD}Changed.\n`);
        const second = await importTool.approval?.(input, approvalCtx);

        expect(first?.detail).toBe(fileListOf(SKILL));
        expect(second?.grantKey).not.toBe(first?.grantKey);
    });

    it("reads a path of the host through the reader of the host, and asks with each file and its hash", async () => {
        const reads: string[] = [];
        const hostItems: HostItemReader = (path) => {
            reads.push(path);
            return Promise.resolve(ok(SKILL));
        };
        const { editor, writes } = memoryEditor(["user"]);
        const importTool = toolOf(toolsWith(editor, "/nowhere", hostItems), "import_customization");
        const input = { target: "user" as const, kind: "skill" as const, source: { from: "host" as const, path: "/home/u/.claude/skills/qc" } };

        const ask = await importTool.approval?.(input, approvalCtx);
        (await importTool.execute(input, ctx))._unsafeUnwrap();

        expect(ask).toMatchObject({ detail: fileListOf(SKILL), grantScope: "user" });
        expect(reads).toEqual(["/home/u/.claude/skills/qc", "/home/u/.claude/skills/qc"]);
        expect(writes[0]?.source).toBe("host:/home/u/.claude/skills/qc");
    });

    it("refuses a path of the host on a host with no reader", async () => {
        const { editor } = memoryEditor(["user"]);
        const result = await toolOf(toolsWith(editor), "import_customization").execute(
            { target: "user", kind: "skill", source: { from: "host", path: "/home/u/skill" } },
            ctx,
        );
        expect(result._unsafeUnwrapErr().error).toContain("gives no path of the host");
    });

    it("asks for a publish into the analysis with the files of the draft and their hashes", async () => {
        const { editor } = memoryEditor(["analysis"], { current: SKILL });
        const ask = await toolOf(toolsWith(editor), "publish_customization").approval?.({ target: "analysis", kind: "skill", id: "qc" }, approvalCtx);
        expect(ask?.detail).toBe(fileListOf(SKILL));
    });
});

describe("unifiedDiff", () => {
    it("gives one hunk between the common head and the common tail", () => {
        expect(unifiedDiff("a.md", "one\ntwo\nthree", "one\n2\nthree")).toBe("--- a/a.md\n+++ b/a.md\n@@ -2,1 +2,1 @@\n-two\n+2");
        expect(unifiedDiff("a.md", "same", "same")).toBe("");
    });
});
