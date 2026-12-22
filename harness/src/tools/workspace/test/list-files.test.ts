import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { writeDownloads } from "../../../state/downloads.js";
import { writeIndexRootFiles } from "../../../state/index-root-files.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { createFileStatTool } from "../file-stat.js";
import { createListFilesTool } from "../list-files.js";

let base: string;
let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("list_files"));
    base = await mkdtemp(join(tmpdir(), "list-files-"));
    await mkdir(join(base, "analyses", "A"), { recursive: true });
    for (const indexRootId of ["src1", "src2"]) await mkdir(join(base, "sources", indexRootId, "files", "raw"), { recursive: true });
    // A source of the view that is not staged yet: no `files` directory, thus no entry.
    await mkdir(join(base, "sources", "src3"), { recursive: true });
    await writeFile(join(base, "sources", "src1", "files", "raw", "a.fastq"), "@r\n");
});

afterAll(async () => {
    await drop();
    await rm(base, { recursive: true, force: true });
});

describe("list_files", () => {
    const ctx = { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } }) };
    const workspaceFs = createWorkspaceFilesystem({
        resolveWorkspaceRoot: (id) => Promise.resolve(join(base, "analyses", id)),
        resolveProjectView: () =>
            Promise.resolve({
                project: {
                    indexRoots: ["src1", "src2", "src3"].map((indexRootId) => ({
                        indexRootId,
                        name: indexRootId,
                        root: { hostPath: join(base, "sources", indexRootId) },
                    })),
                },
                siblings: [],
            }),
    });
    const listTool = () => createListFilesTool(workspaceFs, pool);

    it("states its roots in its description, and names no other tool", () => {
        const tool = listTool();
        expect(tool.description).toContain("own workspace tree");
        expect(tool.description).toContain("'/project'");
        expect(tool.description).toContain("another analysis that the project map names");
        expect(tool.description).toContain("never reaches another directory, including the host process's current working directory");
        expect(tool.description).not.toContain("`list_dir`");
    });

    it("lists /project as the source directories of the view whose files are staged", async () => {
        const listed = (await listTool().execute({ path: "/project" }, ctx))._unsafeUnwrap();
        expect(listed).toMatchObject({
            status: "ok",
            entries: [
                { name: "src1", type: "directory" },
                { name: "src2", type: "directory" },
            ],
        });
    });

    it("gives the source of a file that a download gave, also in file_stat, and none for another file", async () => {
        const url = "https://ftp.ensembl.org/pub/x.fa.gz";
        const sha256 = "a".repeat(64);
        await writeFile(join(base, "sources", "src1", "files", "raw", "x.fa.gz"), "x");
        (await writeIndexRootFiles(pool, "src1", [{ path: "raw/x.fa.gz", versionTag: "v1", sizeBytes: 1, sha256 }]))._unsafeUnwrap();
        // Another analysis of the project asked for the file.
        (
            await writeDownloads(pool, [
                {
                    indexRootId: "src1",
                    path: "raw/x.fa.gz",
                    sha256,
                    requestKey: url,
                    requestPath: "raw/x.fa.gz",
                    requestFiles: 1,
                    source: { kind: "url", url },
                    analysisId: "B",
                },
            ])
        )._unsafeUnwrap();

        const listed = (await listTool().execute({ path: "/project/src1/raw" }, ctx))._unsafeUnwrap();
        const stated = (await createFileStatTool(workspaceFs, pool).execute({ path: "/project/src1/raw/x.fa.gz" }, ctx))._unsafeUnwrap();

        if (listed.status !== "ok") throw new Error(listed.status);
        const byName = [...listed.entries].sort((a, b) => a.name.localeCompare(b.name));
        expect(byName.map(({ name, source }) => ({ name, source }))).toEqual([
            { name: "a.fastq", source: undefined },
            { name: "x.fa.gz", source: url },
        ]);
        expect(stated).toMatchObject({ status: "ok", source: url });
    });
});
