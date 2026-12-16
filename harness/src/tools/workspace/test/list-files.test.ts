import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { createListFilesTool } from "../list-files.js";

let base: string;

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "list-files-"));
    await mkdir(join(base, "analyses", "A"), { recursive: true });
    for (const sourceId of ["src1", "src2"]) await mkdir(join(base, "sources", sourceId, "files", "raw"), { recursive: true });
    // A source of the view that is not staged yet: no `files` directory, thus no entry.
    await mkdir(join(base, "sources", "src3"), { recursive: true });
    await writeFile(join(base, "sources", "src1", "files", "raw", "a.fastq"), "@r\n");
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("list_files", () => {
    const tool = createListFilesTool(
        createWorkspaceFilesystem({
            resolveWorkspaceRoot: (id) => Promise.resolve(join(base, "analyses", id)),
            resolveProjectView: () =>
                Promise.resolve({
                    project: {
                        sources: ["src1", "src2", "src3"].map((sourceId) => ({
                            sourceId,
                            name: sourceId,
                            root: { hostPath: join(base, "sources", sourceId) },
                        })),
                    },
                    siblings: [],
                    readable: { kind: "all" },
                }),
        }),
    );

    it("states its roots in its description, and names no other tool", () => {
        expect(tool.description).toContain("own workspace tree");
        expect(tool.description).toContain("'/project'");
        expect(tool.description).toContain("another analysis that the project map names");
        expect(tool.description).toContain("never reaches another directory, including the host process's current working directory");
        expect(tool.description).not.toContain("`list_dir`");
    });

    it("lists /project as the source directories of the view whose files are staged", async () => {
        const ctx = { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } }) };
        const listed = (await tool.execute({ path: "/project" }, ctx))._unsafeUnwrap();
        expect(listed).toMatchObject({
            status: "ok",
            entries: [
                { name: "src1", type: "directory" },
                { name: "src2", type: "directory" },
            ],
        });
    });
});
