import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Pool } from "pg";

import { makeToolCallValue } from "../../../loop/tool-value.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import { writeDownloads } from "../../../state/downloads.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { createFileStatTool } from "../file-stat.js";
import { createListFilesTool } from "../list-files.js";
import { diskReads, memoryWorkspace } from "../../../workspace/__fixtures__/read-access.js";

let base: string;
let pool: Pool;
let drop: () => Promise<void>;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("list_files"));
    base = await mkdtemp(join(tmpdir(), "list-files-"));
    await mkdir(join(base, "analyses", "A"), { recursive: true });
    for (const indexRootId of ["src1", "src2"]) await mkdir(join(base, "sources", indexRootId, "files", "raw"), { recursive: true });
    // An index root of the view with no file: no `files` directory.
    await mkdir(join(base, "sources", "src3"), { recursive: true });
    await writeFile(join(base, "sources", "src1", "files", "raw", "a.fastq"), "@r\n");
});

afterAll(async () => {
    await drop();
    await rm(base, { recursive: true, force: true });
});

describe("list_files", () => {
    const ctx = { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId: "A", projectId: "P" } }) };
    const workspaceFs = createWorkspaceFilesystem(
        diskReads({
            resolveWorkspaceRoot: (id) => Promise.resolve(join(base, "analyses", id)),
            resolveProjectView: () =>
                Promise.resolve({
                    project: {
                        indexRoots: ["src1", "src2", "src3"].map((indexRootId) => ({
                            indexRootId,
                            name: indexRootId,
                            root: { hostPath: join(base, "sources", indexRootId) },
                            protected: false,
                        })),
                    },
                    output: null,
                    outputsProtected: false,
                    siblings: [],
                }),
        }),
    );
    const listTool = () => createListFilesTool(workspaceFs, pool);

    it("states its roots in its description, and names no other tool", () => {
        const tool = listTool();
        expect(tool.description).toContain("own workspace tree");
        expect(tool.description).toContain("'/project'");
        expect(tool.description).toContain("another analysis that the project map names");
        expect(tool.description).toContain("never reaches another directory, including the host process's current working directory");
        expect(tool.description).not.toContain("`list_dir`");
    });

    it("lists /project as the index roots of the view, and gives one with no file as an empty directory", async () => {
        const listed = (await listTool().execute({ path: "/project" }, ctx))._unsafeUnwrap();
        expect(listed).toMatchObject({
            status: "ok",
            entries: [
                { name: "src1", type: "directory" },
                { name: "src2", type: "directory" },
                { name: "src3", type: "directory" },
            ],
        });
        expect((await listTool().execute({ path: "/project/src3" }, ctx))._unsafeUnwrap()).toMatchObject({ status: "ok", entries: [] });
        expect((await listTool().execute({ path: "/project/src3/x" }, ctx))._unsafeUnwrap()).toMatchObject({ status: "not_found" });
    });

    it("gives a large directory in parts, each file one time, and tells how to continue", async () => {
        const names = Array.from({ length: 2500 }, (_, i) => `f_${String(i).padStart(4, "0")}.csv`);
        const { fs } = memoryWorkspace(Object.fromEntries(names.map((name) => [`big/${name}`, "x"])));
        const tool = createListFilesTool(fs, pool);
        const seen: string[] = [];
        const sizes: number[] = [];
        let cursor: string | undefined;
        do {
            const listed = (await tool.execute({ path: "big", cursor }, ctx))._unsafeUnwrap();
            if (listed.status !== "ok") throw new Error(listed.status);
            seen.push(...listed.entries.map(({ name }) => name));
            sizes.push(listed.entries.length);
            if (listed.more !== undefined) expect(listed.more.next).toContain("Call list_files again");
            cursor = listed.more?.cursor;
        } while (cursor !== undefined);

        expect(sizes).toEqual([1000, 1000, 500]);
        expect(seen).toEqual(names);
    });

    it("shows only the id of another analysis, also when the listing is cut, and the model reads the name", async () => {
        const dir = join(base, "analyses", "B", "runs");
        await mkdir(dir, { recursive: true });
        await Promise.all(Array.from({ length: 300 }, (_, i) => writeFile(join(dir, `table-${String(i)}.csv`), "x")));
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveWorkspaceRoot: (id) => Promise.resolve(join(base, "analyses", id)),
                resolveProjectView: () =>
                    Promise.resolve({
                        project: { indexRoots: [] },
                        output: null,
                        outputsProtected: false,
                        siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
                    }),
            }),
        );
        const list = createListFilesTool(fs, pool);
        const stat = createFileStatTool(fs, pool);
        const inputs = { list: { path: "/B/runs" }, stat: { path: "/B/runs/table-0.csv" } };

        const listed = (await list.execute(inputs.list, ctx))._unsafeUnwrap();
        const stated = (await stat.execute(inputs.stat, ctx))._unsafeUnwrap();
        const shown = [list.view?.result?.(inputs.list, listed), stat.view?.result?.(inputs.stat, stated)].map((value) =>
            makeToolCallValue(value)._unsafeUnwrap(),
        );

        for (const result of [listed, stated]) expect(result).toMatchObject({ status: "ok", fromAnalysis: { analysisId: "B", name: "Cohort B" } });
        expect(shown).toMatchObject([
            { kind: "json", cut: true },
            { kind: "json", cut: false },
        ]);
        for (const value of shown) {
            expect(JSON.stringify(value)).toContain('fromAnalysis\\":{\\"analysisId\\":\\"B\\"}');
            expect(JSON.stringify(value)).not.toContain("Cohort");
        }
    });

    it("gives the source of a file that a download gave, also in file_stat, and none for another file", async () => {
        const url = "https://ftp.ensembl.org/pub/x.fa.gz";
        await writeFile(join(base, "sources", "src1", "files", "raw", "x.fa.gz"), "x");
        const found = (await workspaceFs.stat({ session: ctx.session, path: "/project/src1/raw/x.fa.gz" }))._unsafeUnwrap();
        if (found.kind !== "ok" || found.type !== "file") throw new Error("the file is not there");
        // Another analysis of the project asked for the file.
        (
            await writeDownloads(pool, [
                {
                    fileKey: "x.fa.gz",
                    indexRootId: "src1",
                    path: "raw/x.fa.gz",
                    version: found.version,
                    sizeBytes: 1,
                    requestKey: url,
                    requestPath: "raw/x.fa.gz",
                    requestFiles: 1,
                    source: { kind: "url", url },
                    analysisId: "B",
                    reason: "A reference",
                },
            ])
        )._unsafeUnwrap();

        const listed = (await listTool().execute({ path: "/project/src1/raw" }, ctx))._unsafeUnwrap();
        const stated = (await createFileStatTool(workspaceFs, pool).execute({ path: "/project/src1/raw/x.fa.gz" }, ctx))._unsafeUnwrap();

        if (listed.status !== "ok") throw new Error(listed.status);
        expect(
            listed.entries.map((entry) => ({
                name: entry.name,
                source: entry.type === "file" ? entry.source : undefined,
                reason: entry.type === "file" ? entry.reason : undefined,
            })),
        ).toEqual([
            { name: "a.fastq", source: undefined, reason: undefined },
            { name: "x.fa.gz", source: url, reason: "A reference" },
        ]);
        expect(stated).toMatchObject({ status: "ok", source: url, reason: "A reference" });
    });
});
