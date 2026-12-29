import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { chmod, lstat, mkdir, readdir, readFile, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord } from "../../define-tool.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import { createReadFileTool } from "../read-file.js";
import { createWriteFileTool } from "../write-file.js";
import { createWorkspaceMutator } from "../mutator.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { stepWritePrefix } from "../../../workspace/paths.js";
import { presentAt } from "../../../lib/present.js";
import { awaitOk } from "../../../lib/test/result-assert.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const ANALYSIS = "analysis-001";
const RUN = "run-abc";
const STEP = "step-1";

describe("write_file tool", () => {
    let sessionsBasePath: string;

    beforeEach(() => {
        sessionsBasePath = mkdtempSync(join(tmpdir(), "wf-test-"));
    });
    afterEach(() => {
        rmSync(sessionsBasePath, { recursive: true, force: true });
    });

    function workingDirOf() {
        return stepWritePrefix({ workspaceRoot: join(sessionsBasePath, ANALYSIS), runId: RUN, stepId: STEP });
    }

    function buildTool() {
        const workspaceRoot = join(sessionsBasePath, ANALYSIS);
        const workingDir = workingDirOf();
        const mutator = createWorkspaceMutator({
            workspaceRoot,
            analysisId: ANALYSIS,
            workingDir,
        });
        const tool = createWriteFileTool({ mutator });
        return { tool, workingDir };
    }

    it("writes a file inside the prefix and the read surface returns the same content at the same path", async () => {
        const { tool } = buildTool();
        const { ctx } = makeToolContext();

        const out = (await tool.execute({ path: `/${ANALYSIS}/runs/${RUN}/${STEP}/work/output/result.csv`, content: "id,value\n1,42\n" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("ok");

        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(sessionsBasePath, id)),
            }),
        );
        const readTool = createReadFileTool(fs);
        const read = (await readTool.execute({ path: `runs/${RUN}/${STEP}/work/output/result.csv` }, ctx))._unsafeUnwrap();
        expect(read.status).toBe("ok");
        if (read.status === "ok") {
            expect(read.content).toBe("id,value\n1,42\n");
        }
    });

    it("a relative path resolves INTO the working dir, creating the missing parent dirs inside the prefix", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();

        // Nothing under the working dir exists yet — the landing creates
        // `output/deep` inside the prefix.
        const out = (await tool.execute({ path: "output/deep/x.csv", content: "id,value\n1,42\n" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("ok");
        if (out.status === "ok") {
            expect(out.path).toBe(`/${ANALYSIS}/runs/${RUN}/${STEP}/work/output/deep/x.csv`);
        }

        const onDisk = await readFile(join(workingDir, "output", "deep", "x.csv"), "utf8");
        expect(onDisk).toBe("id,value\n1,42\n");
    });

    it("rejects an absolute write under data/inputs as out_of_prefix and lands no file", async () => {
        const { tool } = buildTool();
        const { ctx } = makeToolContext();
        const out = (await tool.execute({ path: `/${ANALYSIS}/data/inputs/x.csv`, content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("out_of_prefix");
        expect(existsSync(join(sessionsBasePath, ANALYSIS, "data", "inputs", "x.csv"))).toBe(false);
    });

    it("rejects a `..` escape out of the analysis tree as out_of_scope and lands no file", async () => {
        // workingDir is runs/run-abc/step-1/work; five `..` reach the
        // analysis root and a sixth escapes it.
        const { tool } = buildTool();
        const { ctx } = makeToolContext();
        const out = (await tool.execute({ path: "../../../../../analysis-002/x.csv", content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("out_of_scope");
        expect(existsSync(join(sessionsBasePath, "analysis-002"))).toBe(false);
    });

    it("rejects a write into another analysis's tree as out_of_scope", async () => {
        const { tool } = buildTool();
        const { ctx } = makeToolContext();
        const out = (await tool.execute({ path: "/analysis-002/runs/x.csv", content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("out_of_scope");
        expect(existsSync(join(sessionsBasePath, "analysis-002"))).toBe(false);
    });

    it("rejects an absolute write to another run's tree as out_of_prefix", async () => {
        const { tool } = buildTool();
        const { ctx } = makeToolContext();
        const out = (await tool.execute({ path: `/${ANALYSIS}/runs/run-other/${STEP}/output/x.csv`, content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("out_of_prefix");
        expect(existsSync(join(sessionsBasePath, ANALYSIS, "runs", "run-other"))).toBe(false);
    });

    it("refuses a symlinked final component (symlink_denied) and keeps the target untouched", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();

        const outside = join(sessionsBasePath, "outside-target.txt");
        await writeFile(outside, "original");
        await mkdir(join(workingDir, "output"), { recursive: true });
        await symlink(outside, join(workingDir, "output", "link.txt"));

        const out = (await tool.execute({ path: "output/link.txt", content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("symlink_denied");
        expect(await readFile(outside, "utf8")).toBe("original");
        // The symlink itself is untouched too — refused, not replaced.
        expect((await lstat(join(workingDir, "output", "link.txt"))).isSymbolicLink()).toBe(true);
    });

    it("refuses a symlinked ancestor that escapes the prefix (out_of_prefix) and lands nothing outside", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();

        const outsideDir = join(sessionsBasePath, "outside-dir");
        await mkdir(outsideDir, { recursive: true });
        await mkdir(workingDir, { recursive: true });
        await symlink(outsideDir, join(workingDir, "output"));

        const out = (await tool.execute({ path: "output/escape.txt", content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("out_of_prefix");
        expect(existsSync(join(outsideDir, "escape.txt"))).toBe(false);
    });

    it("refuses a dangling-symlink ancestor as symlink_denied", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();

        await mkdir(workingDir, { recursive: true });
        await symlink(join(sessionsBasePath, "nowhere"), join(workingDir, "output"));

        const out = (await tool.execute({ path: "output/x.txt", content: "evil" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("symlink_denied");
    });

    it("write/read agreement also holds for multi-byte content via UTF-8 buffer round-trip", async () => {
        const { tool } = buildTool();
        const { ctx } = makeToolContext();
        const content = "α,β,γ\n1,2,3\n";
        await awaitOk(tool.execute({ path: `/${ANALYSIS}/runs/${RUN}/${STEP}/work/output/u.csv`, content }, ctx));
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(sessionsBasePath, id)),
            }),
        );
        const readTool = createReadFileTool(fs);
        const read = (await readTool.execute({ path: `runs/${RUN}/${STEP}/work/output/u.csv` }, ctx))._unsafeUnwrap();
        expect(read.status).toBe("ok");
        if (read.status === "ok") expect(read.content).toBe(content);
    });

    it("a reader of the target sees the old file or the new file whole, never a part of one", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();
        const target = join(workingDir, "output", "big.txt");
        const oldContent = "a".repeat(4 * 1024 * 1024);
        const newContent = "b".repeat(4 * 1024 * 1024);
        await awaitOk(tool.execute({ path: "output/big.txt", content: oldContent }, ctx));

        const landed = new AbortController();
        const seen = new Set<string>();
        const reader = (async () => {
            while (!landed.signal.aborted) {
                const text = await readFile(target, "utf8");
                seen.add(text === oldContent ? "old" : text === newContent ? "new" : `part of ${text.length} characters`);
            }
        })();
        await awaitOk(tool.execute({ path: "output/big.txt", content: newContent }, ctx));
        landed.abort();
        await reader;

        expect([...seen].filter((view) => view !== "old" && view !== "new")).toEqual([]);
        expect(await readFile(target, "utf8")).toBe(newContent);
        expect(await readdir(join(workingDir, "output"))).toEqual(["big.txt"]);
    });

    it("an overwrite keeps the permission bits of the file that it replaces", async () => {
        const { tool, workingDir } = buildTool();
        const { ctx } = makeToolContext();
        const target = join(workingDir, "scripts", "run.sh");
        await awaitOk(tool.execute({ path: "scripts/run.sh", content: "echo 1\n" }, ctx));
        await chmod(target, 0o750);

        await awaitOk(tool.execute({ path: "scripts/run.sh", content: "echo 2\n" }, ctx));

        expect((await stat(target)).mode & 0o777).toBe(0o750);
        expect(await readFile(target, "utf8")).toBe("echo 2\n");
    });

    it("records the write only when the loop folds the call record, from the bytes that landed", async () => {
        const workspaceRoot = join(sessionsBasePath, ANALYSIS);
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN, dependsOn: [] });
        const mutator = createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir: workingDirOf(), lineageCollector: collector });
        const tool = createWriteFileTool({ mutator });
        const { ctx } = makeToolContext();

        const out = (await tool.execute({ path: "output/replay.txt", content: "v1" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("ok");
        expect(collector.getRecords()).toEqual([]);

        // A replay returns the cached value and folds its record again, into fresh process state.
        const foldCallRecord = tool.foldCallRecord?.bind(tool);
        if (foldCallRecord === undefined) throw new Error("the tool folds no call record");
        foldCallRecord(readToolCallRecord(out), { model: "test-model" }, ctx.session, "test-tool-call");
        const records = collector.getRecords();
        expect(records.map((record) => record.outputPath)).toEqual(["work/output/replay.txt"]);
        expect(presentAt(records, 0).outputHash).toBe(computeSha256(Buffer.from("v1", "utf8")));
        expect(presentAt(records, 0).outputSize).toBe(2);
    });
});
