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
import { createCustomizationTools, unifiedDiff } from "../customization.js";
import type { Tool } from "../define-tool.js";

type Write = { readonly target: CatalogTarget; readonly draft: EditorDraft; readonly source?: string };

/** An editor over memory. It records each write, and it gives the targets of the test. */
function memoryEditor(targets: readonly CatalogTarget["kind"][], opts: { readonly needsCredential?: boolean; readonly current?: Readonly<Record<string, string>> } = {}) {
    const writes: Write[] = [];
    const setups: SetupChange[] = [];
    const viewOf = (draft: EditorDraft): ItemView => ({
        kind: draft.kind,
        id: draft.id,
        status: draft.kind !== "mcp-server" && draft.gaps.length > 0 ? "draft" : "published",
        files: draft.kind === "mcp-server" ? {} : draft.files,
        gaps: draft.kind === "mcp-server" ? [] : draft.gaps,
        url: draft.kind === "mcp-server" ? draft.url : undefined,
        needsCredential: opts.needsCredential,
    });
    const editor: CatalogEditor = {
        targets: (_session, owner) =>
            Promise.resolve(targets.map((kind): CatalogTarget => (kind === "user" ? { kind, userId: owner.userId } : { kind, analysisId: owner.analysisId }))),
        list: () => Promise.resolve(ok([])),
        read: (_session, _target, item) =>
            Promise.resolve(
                opts.current === undefined ? err({ reason: "not_found" }) : ok({ kind: item.kind, id: item.id, status: "published", files: opts.current, gaps: [] }),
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
        setupLink: () => "https://lumen.example/setup",
    };
    return { editor, writes, setups };
}

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function toolsWith(editor: CatalogEditor, root = "/nowhere"): ReadonlyMap<string, Tool> {
    const tools = createCustomizationTools({
        editor,
        catalogs: singleCatalog(createInMemoryCatalog()),
        workspaceFs: createWorkspaceFilesystem({ resolveWorkspaceRoot: () => Promise.resolve(root) }),
        userId: "u1",
        analysisId: "a1",
    });
    return new Map(tools.map((tool) => [tool.id, tool]));
}

function toolOf(tools: ReadonlyMap<string, Tool>, id: string): Tool {
    const tool = tools.get(id);
    if (tool === undefined) throw new Error(`no tool ${id}`);
    return tool;
}

const SKILL = { "SKILL.md": "---\nname: qc\ndescription: Read before you check a count table.\n---\n# QC\n" };
const session = makeSession({ user: "u1", scope: { kind: "analysis", analysisId: "a1", threadId: "t1" } });
const ctx = { ...makeToolContext().ctx, session };
const approvalCtx = { invocationId: "call-1", session };

describe("the customization tools", () => {
    it("refuses a target that the owner cannot change, before any write", async () => {
        const { editor, writes } = memoryEditor(["user"]);
        const result = await toolOf(toolsWith(editor), "write_customization").execute({ target: "project", kind: "skill", files: SKILL }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The owner of this chat cannot change the target project.");
        expect(writes).toEqual([]);
    });

    it("says that the owner can change no setup when the host gives no target", async () => {
        const { editor } = memoryEditor([]);
        const result = await toolOf(toolsWith(editor), "list_customizations").execute({ target: "user" }, ctx);
        expect(result._unsafeUnwrapErr().error).toBe("The owner of this chat can change no setup.");
    });

    it("asks for a project skill change with the diff of its files, and an always covers only the same change", async () => {
        const { editor } = memoryEditor(["user", "project"], { current: { "SKILL.md": "---\nname: qc\ndescription: Old.\n---\n# QC\n" } });
        const write = toolOf(toolsWith(editor), "write_customization");
        const ask = await write.approval?.({ target: "project", kind: "skill", files: SKILL }, approvalCtx);
        const other = await write.approval?.({ target: "project", kind: "skill", files: { "SKILL.md": `${SKILL["SKILL.md"]}More.\n` } }, approvalCtx);

        expect(ask?.title).toBe("Write the skill qc into the project");
        expect(ask?.detail).toContain("-description: Old.");
        expect(ask?.detail).toContain("+description: Read before you check a count table.");
        expect(ask?.grantScope).toBe("analysis");
        expect(other?.grantKey).not.toBe(ask?.grantKey);
    });

    it("lists the fields of a project setup edit in the ask", async () => {
        const { editor } = memoryEditor(["project"]);
        const ask = await toolOf(toolsWith(editor), "change_setup").approval?.(
            { target: "project", edit: "attach", agent: "planner", attachment: "skill", name: "qc" },
            approvalCtx,
        );
        expect(ask?.detail).toBe("edit: attach\nagent: planner\nattachment: skill\nname: qc");
    });

    it("writes a personal skill draft with no ask", async () => {
        const { editor, writes } = memoryEditor(["user"]);
        const write = toolOf(toolsWith(editor), "write_customization");
        expect(await write.approval?.({ target: "user", kind: "skill", files: SKILL }, approvalCtx)).toBeUndefined();
        expect((await write.execute({ target: "user", kind: "skill", files: SKILL }, ctx)).isOk()).toBe(true);
        expect(writes.map((each) => [each.target, each.draft.kind, each.draft.id])).toEqual([[{ kind: "user", userId: "u1" }, "skill", "qc"]]);
    });

    it("asks for a personal MCP server with its URL, and gives the setup link when it needs a sign-in", async () => {
        const { editor } = memoryEditor(["user"], { needsCredential: true });
        const write = toolOf(toolsWith(editor), "write_customization");
        const input = { target: "user" as const, kind: "mcp-server" as const, id: "lims", url: "https://lims.example/mcp" };
        const ask = await write.approval?.(input, approvalCtx);
        expect(ask).toMatchObject({ command: "add MCP server lims at https://lims.example/mcp", grantKey: "customize-mcp:https://lims.example/mcp", grantScope: "user" });
        expect((await write.execute(input, ctx))._unsafeUnwrap()).toMatchObject({ setupLink: "https://lumen.example/setup" });
    });

    it("imports a skill from the workspace through the pipeline, with its source", async () => {
        const root = await mkdtemp(join(tmpdir(), "customization-import-"));
        roots.push(root);
        await mkdir(join(root, "notes", "qc", "references"), { recursive: true });
        await writeFile(join(root, "notes", "qc", "SKILL.md"), SKILL["SKILL.md"]);
        await writeFile(join(root, "notes", "qc", "references", "a.md"), "A");
        const { editor, writes } = memoryEditor(["user"]);

        const result = await toolOf(toolsWith(editor, root), "import_customization").execute({ target: "user", kind: "skill", path: "notes/qc" }, ctx);

        expect(result.isOk()).toBe(true);
        expect(writes).toHaveLength(1);
        expect(writes[0]?.source).toBe("workspace:notes/qc");
        expect(writes[0]?.draft).toMatchObject({ kind: "skill", id: "qc", files: { "SKILL.md": SKILL["SKILL.md"], "references/a.md": "A" } });
    });

    it("refuses an import from outside the analysis, and the editor gets no write", async () => {
        const root = await mkdtemp(join(tmpdir(), "customization-import-"));
        roots.push(root);
        const { editor, writes } = memoryEditor(["user"]);
        const result = await toolOf(toolsWith(editor, root), "import_customization").execute({ target: "user", kind: "skill", path: "../other/skill" }, ctx);
        expect(result.isErr()).toBe(true);
        expect(writes).toEqual([]);
    });
});

describe("unifiedDiff", () => {
    it("gives one hunk between the common head and the common tail", () => {
        expect(unifiedDiff("a.md", "one\ntwo\nthree", "one\n2\nthree")).toBe("--- a/a.md\n+++ b/a.md\n@@ -2,1 +2,1 @@\n-two\n+2");
        expect(unifiedDiff("a.md", "same", "same")).toBe("");
    });
});
