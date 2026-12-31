import { afterEach, describe, expect, it } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { okAsync } from "neverthrow";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { readWorkspaceItem } from "../workspace-item.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const session = makeSession({ user: "u1", scope: { kind: "analysis", analysisId: "a1", projectId: "p1", threadId: "t1" } });
const SKILL_MD = "---\nname: qc\ndescription: Read before you check a count table.\n---\n# QC\n";

const roots: string[] = [];
afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

async function workspace() {
    const root = await mkdtemp(join(tmpdir(), "workspace-item-"));
    roots.push(root);
    return {
        root,
        fs: createWorkspaceFilesystem(
            diskReads({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot: () => Promise.resolve(root) }),
        ),
    };
}

const text = (files: Readonly<Record<string, string | Uint8Array>>) =>
    Object.fromEntries(Object.entries(files).map(([path, content]) => [path, typeof content === "string" ? content : new TextDecoder().decode(content)]));

describe("readWorkspaceItem", () => {
    it("reads each file of a skill directory, by its path in the directory", async () => {
        const { root, fs } = await workspace();
        await mkdir(join(root, "notes", "qc", "references"), { recursive: true });
        await writeFile(join(root, "notes", "qc", "SKILL.md"), SKILL_MD);
        await writeFile(join(root, "notes", "qc", "references", "a.md"), "A");

        const files = await readWorkspaceItem(fs, session, "skill", "notes/qc/");

        expect(text(files._unsafeUnwrap())).toEqual({ "SKILL.md": SKILL_MD, "references/a.md": "A" });
    });

    it("gives a file by its name, also when the name is one of the prototype", async () => {
        const { root, fs } = await workspace();
        await mkdir(join(root, "qc"));
        for (const name of ["SKILL.md", "__proto__"]) await writeFile(join(root, "qc", name), name);

        const files = (await readWorkspaceItem(fs, session, "skill", "qc"))._unsafeUnwrap();

        expect(Object.keys(files).sort()).toEqual(["SKILL.md", "__proto__"]);
    });

    it("reads an agent file by its own name", async () => {
        const { root, fs } = await workspace();
        await mkdir(join(root, "notes"), { recursive: true });
        await writeFile(join(root, "notes", "qc-agent.md"), "agent");

        const files = await readWorkspaceItem(fs, session, "agent", "notes/qc-agent.md");

        expect(text(files._unsafeUnwrap())).toEqual({ "qc-agent.md": "agent" });
    });

    it("gives the reads of a folder only when it gives its files", async () => {
        const { root, fs } = await workspace();
        await mkdir(join(root, "qc"));
        for (const name of ["SKILL.md", "a.md"]) await writeFile(join(root, "qc", name), name);
        const reads: string[] = [];
        const take = ({ path }: { readonly path: string }): number => reads.push(path);

        await chmod(join(root, "qc", "a.md"), 0o000);
        expect((await readWorkspaceItem(fs, session, "skill", "qc", take)).isErr()).toBe(true);
        expect(reads).toEqual([]);

        await chmod(join(root, "qc", "a.md"), 0o600);
        expect((await readWorkspaceItem(fs, session, "skill", "qc", take)).isOk()).toBe(true);
        expect(reads.sort()).toEqual(["qc/SKILL.md", "qc/a.md"]);
    });

    it("refuses a path outside the analysis", async () => {
        const { fs } = await workspace();
        const files = await readWorkspaceItem(fs, session, "skill", "../other/skill");
        expect(files._unsafeUnwrapErr()).toEqual({ error: "The path ../other/skill is not a directory of this analysis.", retryable: false });
    });

    it("continues across sparse pages and fails if a cursor remains at the page bound", async () => {
        const { root, fs: base } = await workspace();
        await mkdir(join(root, "qc"), { recursive: true });
        await writeFile(join(root, "qc", "SKILL.md"), SKILL_MD);
        const first = (await base.list({ session, path: "qc", recursive: true }))._unsafeUnwrap();
        if (first.kind !== "ok") throw new Error(first.kind);

        let page = 0;
        const sparseFs = {
            ...base,
            list: () => {
                page += 1;
                if (page <= 11) {
                    return okAsync({ kind: "ok" as const, target: first.target, entries: [], nextCursor: `p-${page}` });
                }
                return okAsync({ kind: "ok" as const, target: first.target, entries: first.entries, nextCursor: null });
            },
        };
        const files = (await readWorkspaceItem(sparseFs, session, "skill", "qc"))._unsafeUnwrap();
        expect(text(files)).toEqual({ "SKILL.md": SKILL_MD });
        expect(page).toBe(12);

        let endless = 0;
        const endlessFs = {
            ...base,
            list: () => {
                endless += 1;
                return okAsync({ kind: "ok" as const, target: first.target, entries: [], nextCursor: `e-${endless}` });
            },
        };
        expect((await readWorkspaceItem(endlessFs, session, "skill", "qc"))._unsafeUnwrapErr()).toEqual({
            error: "The workspace did not finish listing qc.",
            retryable: true,
        });
    });
});
