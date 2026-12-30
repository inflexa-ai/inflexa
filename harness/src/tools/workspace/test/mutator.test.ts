/**
 * `WorkspaceMutator` provenance-recording contract — a successful confined
 * write gives back its record, `recordWrite` records it as a file-tool
 * provenance record, and every non-ok outcome gives back no record.
 *
 * These assertions are about the in-process collector; the write itself lands
 * on the host filesystem under a per-test temp tree.
 */

import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { isSha256Hash } from "../../../lib/test/text-shapes.js";
import { existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { mkdir, rename, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { okAsync } from "neverthrow";

import { makeSession } from "../../../providers/__fixtures__/session.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readToolCallRecord } from "../../define-tool.js";
import { createSessionWorkspaceMutator, createWorkspaceMutator, type LandedWrite, type WorkspaceMutator } from "../mutator.js";
import { createEditFileTool } from "../edit-file.js";
import { createWriteFileTool } from "../write-file.js";
import { ProvenanceCollector } from "../../../provenance/collector.js";
import type { ActSession, SessionProvenanceEvent } from "../../../provenance/seam.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { createFileLooks } from "../../../workspace/file-looks.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { stepWritePrefix } from "../../../workspace/paths.js";
import type { SessionFileWrite } from "../../../workspace/session-files.js";
import { presentAt } from "../../../lib/present.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";

const ANALYSIS = "analysis-001";
const RUN = "run-abc";
const STEP = "step-1";

/** Write, then record the write the way the fold of a tool does. */
async function writeAndRecord(mutator: WorkspaceMutator, args: Parameters<WorkspaceMutator["writeFile"]>[0]) {
    const result = await mutator.writeFile(args);
    if (result.status === "ok") mutator.recordWrite(result.record, { model: "test-model" }, args.session);
    return result;
}

const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } });

function reasonHolds(result: object, text: string): boolean {
    return "reason" in result && typeof result.reason === "string" && result.reason.includes(text);
}

/** The status and the path of a write outcome, and whether its reason names the staged inputs. */
function refusalOf(result: { readonly status: string; readonly path: string }) {
    return { status: result.status, path: result.path, namesInputs: reasonHolds(result, "data/inputs/") };
}

describe("WorkspaceMutator provenance recording", () => {
    let basePath: string;

    beforeEach(() => {
        basePath = mkdtempSync(join(tmpdir(), "mutator-test-"));
    });
    afterEach(() => {
        rmSync(basePath, { recursive: true, force: true });
    });

    function buildMutator(opts: { collector?: ProvenanceCollector } = {}) {
        const workspaceRoot = join(basePath, ANALYSIS);
        const workingDir = stepWritePrefix({ workspaceRoot, runId: RUN, stepId: STEP });
        return createWorkspaceMutator({
            workspaceRoot,
            analysisId: ANALYSIS,
            workingDir,
            lineageCollector: opts.collector,
        });
    }

    test("a successful write records a file-tool producer with in-process hash + size and no inputs", async () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const mutator = buildMutator({ collector });

        const content = "id,value\n1,42\n";
        const contentBytes = Buffer.from(content, "utf8");
        const result = await writeAndRecord(mutator, { path: "output/x.csv", content, toolName: "write_file", invocationId: "inv-1", session });
        expect(result.status).toBe("ok");

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        const rec = presentAt(records, 0);
        expect(rec.producer.type).toBe("file_tool");
        if (rec.producer.type === "file_tool") {
            expect(rec.producer.tool).toBe("write_file");
            expect(rec.producer.invocationId).toBe("inv-1");
        }
        expect(isSha256Hash(rec.outputHash)).toBe(true);
        expect(rec.outputHash).toBe(computeSha256(contentBytes));
        expect(rec.outputSize).toBe(contentBytes.length);
        expect(rec.inputs).toEqual([]);
        expect(rec.outputPath).toBe("work/output/x.csv");
    });

    test("a write on a host with a provenance log holds what was at its path after the landing", async () => {
        const workspaceRoot = join(basePath, ANALYSIS);
        const folder = `runs/${RUN}/${STEP}`;
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const lookAtFiles = createFileLooks({ root: workspaceRoot, folder });
        const workingDir = stepWritePrefix({ workspaceRoot, runId: RUN, stepId: STEP });
        const mutator = createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir, lineageCollector: collector, lookAtFiles });

        await writeAndRecord(mutator, { path: "x.csv", content: "one", toolName: "write_file", invocationId: "inv-1", session });

        const path = `${folder}/work/x.csv`;
        const now = await lookAtFiles([path]);
        expect(now[path]).toStartWith("file:");
        expect(collector.getActs()).toMatchObject([{ kind: "tool_write", looks: { [path]: now[path] } }]);
    });

    test("out_of_scope and out_of_prefix writes record nothing", async () => {
        // Escapes the analysis tree entirely.
        const scopeCollector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const scoped = await writeAndRecord(buildMutator({ collector: scopeCollector }), {
            path: "../../../../../other/x.csv",
            content: "x",
            toolName: "write_file",
            invocationId: "inv-1",
            session,
        });
        expect(scoped.status).toBe("out_of_scope");
        expect(scopeCollector.getRecords()).toHaveLength(0);

        // In-tree but outside the step's writable working directory.
        const prefixCollector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const prefixed = await writeAndRecord(buildMutator({ collector: prefixCollector }), {
            path: `/${ANALYSIS}/data/inputs/x.csv`,
            content: "x",
            toolName: "write_file",
            invocationId: "inv-1",
            session,
        });
        expect(prefixed.status).toBe("out_of_prefix");
        expect(prefixCollector.getRecords()).toHaveLength(0);
    });

    test("a collector-less mutator writes successfully and records nothing (result unchanged)", async () => {
        const mutator = buildMutator();
        const content = "id,value\n1,42\n";
        const result = await mutator.writeFile({ path: "output/x.csv", content, toolName: "write_file", invocationId: "inv-1", session });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
            expect(result.bytesWritten).toBe(Buffer.byteLength(content, "utf8"));
            expect(result.path).toBe(`/${ANALYSIS}/runs/${RUN}/${STEP}/work/output/x.csv`);
        }
    });

    test("write_file through the real tool path records under the step-relative manifest key", async () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const mutator = buildMutator({ collector });
        const tool = createWriteFileTool({ mutator });
        const { ctx } = makeToolContext();

        const out = (await tool.execute({ path: "output/notes.md", content: "# notes\n" }, ctx))._unsafeUnwrap();
        expect(out.status).toBe("ok");
        const foldCallRecord = tool.foldCallRecord?.bind(tool);
        if (foldCallRecord === undefined) throw new Error("the tool folds no call record");
        foldCallRecord(readToolCallRecord(out), { model: "test-model" }, ctx.session, "test-tool-call");

        // The key a manifest entry would use — the path relative to the step directory, not a record-less leaf.
        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        const rec = presentAt(records, 0);
        expect(rec.outputPath).toBe("work/output/notes.md");
        expect(rec.producer.type).toBe("file_tool");
        if (rec.producer.type === "file_tool") {
            expect(rec.producer.tool).toBe("write_file");
            // The tool forwards its context's invocationId into the record.
            expect(rec.producer.invocationId).toBe("test-tool-call");
        }
    });

    test("a confined write mints no command record — the file-tool record is the sole attestation", async () => {
        const collector = new ProvenanceCollector({ stepId: STEP, runId: RUN });
        const mutator = buildMutator({ collector });

        await writeAndRecord(mutator, {
            path: "output/notes.md",
            content: "# notes\n",
            toolName: "write_file",
            invocationId: "inv-1",
            session,
        });

        const records = collector.getRecords();
        expect(records).toHaveLength(1);
        expect(records.every((r) => r.producer.type !== "command")).toBe(true);
        expect(presentAt(records, 0).producer.type).toBe("file_tool");
    });
});

describe("the atomic landing of a confined write", () => {
    let basePath: string;
    let outputDir: string;
    let mutator: WorkspaceMutator;

    beforeEach(() => {
        basePath = mkdtempSync(join(tmpdir(), "mutator-landing-test-"));
        const workspaceRoot = join(basePath, ANALYSIS);
        const workingDir = stepWritePrefix({ workspaceRoot, runId: RUN, stepId: STEP });
        outputDir = join(workingDir, "output");
        mutator = createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir });
    });
    afterEach(() => {
        rmSync(basePath, { recursive: true, force: true });
    });

    const write = (content: string, beforeLand?: (write: LandedWrite) => Promise<void>) =>
        mutator.writeFile({ path: "output/x.csv", content, toolName: "write_file", invocationId: "inv-1", session, beforeLand });

    test("stages the whole new file beside the target, and the target keeps the old file until the rename", async () => {
        await write("old\n");
        let seen: { readonly target: string; readonly staged: string[] } | undefined;

        const result = await write("new\n", () => {
            const staged = readdirSync(outputDir).filter((name) => name !== "x.csv");
            seen = { target: readFileSync(join(outputDir, "x.csv"), "utf8"), staged: staged.map((name) => readFileSync(join(outputDir, name), "utf8")) };
            return Promise.resolve();
        });

        expect(result.status).toBe("ok");
        expect(seen).toEqual({ target: "old\n", staged: ["new\n"] });
        expect(readFileSync(join(outputDir, "x.csv"), "utf8")).toBe("new\n");
        expect(readdirSync(outputDir)).toEqual(["x.csv"]);
    });

    test("gives beforeLand the outcome that the write gives back", async () => {
        let staged: LandedWrite | undefined;

        const result = await write("id\n", (landed) => {
            staged = landed;
            return Promise.resolve();
        });

        if (result.status !== "ok") throw new Error(`the write did not land: ${result.status}`);
        expect(staged).toEqual(result);
    });

    test("lands nothing and leaves no temporary file when beforeLand rejects", async () => {
        await write("old\n");

        await expect(write("new\n", () => Promise.reject(new Error("the intent was refused")))).rejects.toThrow("the intent was refused");

        expect(readFileSync(join(outputDir, "x.csv"), "utf8")).toBe("old\n");
        expect(readdirSync(outputDir)).toEqual(["x.csv"]);
    });

    test("leaves no temporary file when the rename fails", async () => {
        await mkdir(join(outputDir, "x.csv"), { recursive: true });

        await expect(write("new\n")).rejects.toThrow("write_failed");

        expect(readdirSync(outputDir)).toEqual(["x.csv"]);
        expect(lstatSync(join(outputDir, "x.csv")).isDirectory()).toBe(true);
    });
});

describe("a step write below a directory that is a symbolic link", () => {
    let basePath: string;
    let workspaceRoot: string;
    let workingDir: string;
    let inputs: string;

    beforeEach(() => {
        basePath = mkdtempSync(join(tmpdir(), "mutator-step-link-test-"));
        workspaceRoot = join(basePath, ANALYSIS);
        workingDir = stepWritePrefix({ workspaceRoot, runId: RUN, stepId: STEP });
        inputs = join(workspaceRoot, "data", "inputs", "f1");
        mkdirSync(inputs, { recursive: true });
        writeFileSync(join(inputs, "counts.csv"), "a,b\n");
    });
    afterEach(() => {
        rmSync(basePath, { recursive: true, force: true });
    });

    const write = (path: string, beforeLand?: () => Promise<void>) =>
        createWorkspaceMutator({ workspaceRoot, analysisId: ANALYSIS, workingDir }).writeFile({
            path,
            content: "new\n",
            toolName: "write_file",
            invocationId: "inv-1",
            session,
            beforeLand,
        });

    test("refuses the write when the working directory of the step is a link into the staged inputs", async () => {
        mkdirSync(dirname(workingDir), { recursive: true });
        symlinkSync(inputs, workingDir);

        for (const path of ["counts.csv", "new.csv", "output/new.csv"]) expect(await write(path)).toEqual({ status: "out_of_prefix", path });

        expect(readdirSync(inputs)).toEqual(["counts.csv"]);
        expect(readFileSync(join(inputs, "counts.csv"), "utf8")).toBe("a,b\n");
    });

    test("refuses the write and makes no directory when the directory of the run is a link into the staged inputs", async () => {
        mkdirSync(join(workspaceRoot, "runs"), { recursive: true });
        symlinkSync(inputs, join(workspaceRoot, "runs", RUN));

        expect(await write("output/new.csv")).toEqual({ status: "out_of_prefix", path: "output/new.csv" });

        expect(readdirSync(inputs)).toEqual(["counts.csv"]);
    });

    test("writes when the root of the workspace itself is behind a link", async () => {
        const link = join(basePath, "link");
        symlinkSync(workspaceRoot, link);
        const linked = createWorkspaceMutator({
            workspaceRoot: link,
            analysisId: ANALYSIS,
            workingDir: stepWritePrefix({ workspaceRoot: link, runId: RUN, stepId: STEP }),
        });

        const result = await linked.writeFile({ path: "output/x.csv", content: "new\n", toolName: "write_file", invocationId: "inv-1", session });

        expect(result.status).toBe("ok");
        expect(readFileSync(join(workingDir, "output", "x.csv"), "utf8")).toBe("new\n");
    });

    test("lands no byte in the staged inputs when the directory becomes a link into them before the rename", async () => {
        const output = join(workingDir, "output");
        const kept = join(workingDir, "kept");

        const result = await write("output/counts.csv", async () => {
            await rename(output, kept);
            await symlink(inputs, output);
        });

        // Linux renames in the directory that the write holds open. Each other platform finds no temporary file behind the link.
        expect(result.status).toBe(process.platform === "linux" ? "ok" : "symlink_denied");
        expect(existsSync(join(kept, "counts.csv"))).toBe(process.platform === "linux");
        expect(readdirSync(inputs)).toEqual(["counts.csv"]);
        expect(readFileSync(join(inputs, "counts.csv"), "utf8")).toBe("a,b\n");
    });

    for (const [kind, plant] of [
        ["hard link", linkSync],
        ["symbolic link", (target: string, path: string) => symlinkSync(target, path)],
    ] as const) {
        test(`a ${kind} at the name of the temporary file does not aim the bytes into the staged inputs`, async () => {
            const output = join(workingDir, "output");
            let stagingName = "";
            await write("output/x.csv", () => {
                stagingName = readdirSync(output).find((name) => name.endsWith(".tmp")) ?? "";
                return Promise.resolve();
            });
            plant(join(inputs, "counts.csv"), join(output, stagingName));

            expect((await write("output/x.csv")).status).toBe("ok");

            expect(readFileSync(join(inputs, "counts.csv"), "utf8")).toBe("a,b\n");
            expect(readFileSync(join(output, "x.csv"), "utf8")).toBe("new\n");
            expect(readdirSync(output)).toEqual(["x.csv"]);
        });
    }

    test("names the failure when a plain file is in the place of a parent directory", async () => {
        mkdirSync(workingDir, { recursive: true });
        writeFileSync(join(workingDir, "plain"), "x");

        await expect(write("plain/child.csv")).rejects.toThrow("write_failed");
    });
});

describe("the writes of the profile of a source", () => {
    let basePath: string;

    beforeEach(() => {
        basePath = mkdtempSync(join(tmpdir(), "mutator-source-test-"));
    });
    afterEach(() => {
        rmSync(basePath, { recursive: true, force: true });
    });

    /** The mutator of the profiler of a source: its tree is the profile tree of the source, at `/{indexRootId}`. */
    const profilerOf = (indexRootId: string) => {
        const workspaceRoot = join(basePath, "sources", indexRootId, "profile");
        const workingDir = stepWritePrefix({ workspaceRoot, runId: "data-profile", stepId: STEP });
        return { workingDir, mutator: createWorkspaceMutator({ workspaceRoot, analysisId: indexRootId, workingDir }) };
    };
    const profileSession = (indexRootId: string) => makeSession({ scope: { kind: "index_root", indexRootId } });

    test("refuses a write into the staged files of the source and into another tree, and writes nothing", async () => {
        mkdirSync(join(basePath, "sources", "s1", "files"), { recursive: true });
        const { mutator } = profilerOf("s1");
        for (const path of ["/project/s1/new.csv", "/s2/runs/data-profile/x.csv", `/s1/../files/new.csv`]) {
            const result = await mutator.writeFile({ path, content: "x", toolName: "write_file", invocationId: `inv-${path}`, session: profileSession("s1") });
            expect(result.status).toBe("out_of_scope");
        }
        expect(readdirSync(join(basePath, "sources", "s1", "files"))).toEqual([]);
    });

    test("keeps the scratch of two source profiles apart", async () => {
        const first = profilerOf("s1");
        const second = profilerOf("s2");

        await first.mutator.writeFile({ path: "notes.txt", content: "one", toolName: "write_file", invocationId: "inv-1", session: profileSession("s1") });
        await second.mutator.writeFile({ path: "notes.txt", content: "two", toolName: "write_file", invocationId: "inv-2", session: profileSession("s2") });

        expect(readFileSync(join(first.workingDir, "notes.txt"), "utf8")).toBe("one");
        expect(readFileSync(join(second.workingDir, "notes.txt"), "utf8")).toBe("two");
        expect(first.workingDir.startsWith(join(basePath, "sources", "s1", "profile"))).toBe(true);
    });
});

// The conversation agent's write path: coordinates resolve per call from the
// session's analysis scope, the write prefix is the analysis root, and each
// successful write emits one `write-file` provenance session event.
describe("createSessionWorkspaceMutator (chat context)", () => {
    let basePath: string;

    beforeEach(() => {
        basePath = mkdtempSync(join(tmpdir(), "session-mutator-test-"));
    });
    afterEach(() => {
        rmSync(basePath, { recursive: true, force: true });
    });

    function buildSessionMutator() {
        const events: SessionProvenanceEvent[] = [];
        const sessions: ActSession[] = [];
        const mutator = createSessionWorkspaceMutator({
            resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)),
            provenance: {
                emitSessionEvent: (event, actSession) => {
                    events.push(event);
                    sessions.push(actSession);
                },
            },
        });
        return { mutator, events, sessions };
    }

    const chatSession = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: "thread-1" } });

    test("two chats of one analysis that write in turns each emit under their own session", async () => {
        const { mutator, events, sessions } = buildSessionMutator();
        const sessionOf = (user: string, threadId: string) =>
            makeSession({ user, scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId } });
        const first = sessionOf("u-1", "thread-1");
        const second = sessionOf("u-2", "thread-2");

        for (const [index, writer] of [first, second, first].entries()) {
            await writeAndRecord(mutator, {
                path: `notes/${index}.md`,
                content: "x",
                toolName: "write_file",
                invocationId: `inv-${index}`,
                session: writer,
            });
        }

        expect(events.map((event) => event.threadId)).toEqual(["thread-1", "thread-2", "thread-1"]);
        expect(sessions).toEqual([first, second, first]);
    });

    test("a write lands anywhere inside the analysis tree and emits a write-file event with hash, size, and attribution", async () => {
        const { mutator, events } = buildSessionMutator();
        const content = "# notes\n";
        const contentBytes = Buffer.from(content, "utf8");

        const result = await writeAndRecord(mutator, {
            path: "notes/summary.md",
            content,
            toolName: "write_file",
            invocationId: "inv-1",
            session: chatSession,
        });
        expect(result.status).toBe("ok");
        if (result.status === "ok") {
            expect(result.path).toBe(`/${ANALYSIS}/notes/summary.md`);
            expect(result.bytesWritten).toBe(contentBytes.length);
        }
        expect(readFileSync(join(basePath, ANALYSIS, "notes", "summary.md"), "utf8")).toBe(content);

        expect(events).toHaveLength(1);
        expect(events[0]).toEqual({
            by: { model: "test-model" },
            type: "write-file",
            analysisId: ANALYSIS,
            threadId: "thread-1",
            path: "notes/summary.md",
            hash: computeSha256(contentBytes),
            size: contentBytes.length,
            tool: "write_file",
            invocationId: "inv-1",
        });
    });

    test("refuses a write into the records of the harness, into the project files, and into another analysis, and writes nothing", async () => {
        const { mutator, events } = buildSessionMutator();
        mkdirSync(join(basePath, ANALYSIS, ".sandbox", "exec-records"), { recursive: true });
        for (const path of [
            `/${ANALYSIS}/.sandbox/exec-records/x.json`,
            ".sandbox/exec-records/x.json",
            ".sandbox",
            "/project/src1/new.csv",
            "/B/runs/r1/de/work/output/x.csv",
        ]) {
            const result = await writeAndRecord(mutator, { path, content: "{}", toolName: "write_file", invocationId: `inv-${path}`, session: chatSession });
            expect(result.status).toBe("out_of_scope");
        }
        expect(readdirSync(join(basePath, ANALYSIS, ".sandbox", "exec-records"))).toEqual([]);
        expect(events).toEqual([]);
    });

    test("refuses a write that a symlinked ancestor aims into the records of the harness", async () => {
        const { mutator } = buildSessionMutator();
        mkdirSync(join(basePath, ANALYSIS, ".sandbox", "exec-records"), { recursive: true });
        symlinkSync(join(basePath, ANALYSIS, ".sandbox"), join(basePath, ANALYSIS, "notes"));

        const result = await writeAndRecord(mutator, {
            path: "notes/exec-records/x.json",
            content: "{}",
            toolName: "write_file",
            invocationId: "inv-link",
            session: chatSession,
        });

        expect(result.status).toBe("out_of_scope");
        expect(readdirSync(join(basePath, ANALYSIS, ".sandbox", "exec-records"))).toEqual([]);
    });

    test("a landed write reaches the file sync of the host, owned by the thread of the chat, with its bytes", async () => {
        const synced: SessionFileWrite[] = [];
        const mutator = createSessionWorkspaceMutator({
            resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)),
            syncSessionFile: (write) => {
                synced.push(write);
                return okAsync(undefined);
            },
        });

        await writeAndRecord(mutator, { path: "notes/summary.md", content: "# notes\n", toolName: "write_file", invocationId: "inv-1", session: chatSession });

        expect(synced).toHaveLength(1);
        expect(synced[0]).toMatchObject({
            owner: { kind: "thread", threadId: "thread-1" },
            path: "notes/summary.md",
            hash: computeSha256(Buffer.from("# notes\n")),
            size: 8,
        });
        expect(Buffer.from(synced[0]?.content ?? []).toString("utf8")).toBe("# notes\n");
        expect(synced[0]?.session).toBe(chatSession);
    });

    test("a traversal escape and a foreign analysis are out_of_scope, land nothing, and emit nothing", async () => {
        const { mutator, events } = buildSessionMutator();

        const escaped = await writeAndRecord(mutator, {
            path: "../outside/x.csv",
            content: "x",
            toolName: "write_file",
            invocationId: "inv-1",
            session: chatSession,
        });
        expect(escaped.status).toBe("out_of_scope");

        const foreign = await writeAndRecord(mutator, {
            path: "/other-analysis/x.csv",
            content: "x",
            toolName: "write_file",
            invocationId: "inv-1",
            session: chatSession,
        });
        expect(foreign.status).toBe("out_of_scope");

        expect(existsSync(join(basePath, "outside"))).toBe(false);
        expect(existsSync(join(basePath, "other-analysis"))).toBe(false);
        expect(events).toHaveLength(0);
    });

    test("a symlinked ancestor that escapes the analysis root is refused and emits nothing", async () => {
        const { mutator, events } = buildSessionMutator();
        const outside = join(basePath, "outside-tree");
        await mkdir(outside, { recursive: true });
        await mkdir(join(basePath, ANALYSIS), { recursive: true });
        await symlink(outside, join(basePath, ANALYSIS, "leak"));

        const result = await writeAndRecord(mutator, {
            path: "leak/x.csv",
            content: "x",
            toolName: "write_file",
            invocationId: "inv-1",
            session: chatSession,
        });
        expect(result.status).toBe("out_of_prefix");
        expect(existsSync(join(outside, "x.csv"))).toBe(false);
        expect(events).toHaveLength(0);
    });

    // The TOCTOU window: a symlink planted at a missing intermediate segment
    // after the ancestor walk cleared it, but before the recursive mkdir runs.
    // The planter jitters across event-loop turns so that, over the attempts,
    // the plant lands before the walk, inside the window, and after the mkdir.
    // The invariant under every interleaving: no byte ever lands outside the
    // analysis root.
    test("a symlink raced into a missing intermediate segment cannot re-aim the write", async () => {
        const { mutator } = buildSessionMutator();
        const outside = join(basePath, "outside-tree");
        await mkdir(outside, { recursive: true });
        await mkdir(join(basePath, ANALYSIS), { recursive: true });

        for (let attempt = 0; attempt < 200; attempt++) {
            const segment = `nested-${attempt}`;
            const planted = join(basePath, ANALYSIS, segment);
            const write = mutator.writeFile({
                path: `${segment}/x.csv`,
                content: "x",
                toolName: "write_file",
                invocationId: `inv-${attempt}`,
                session: chatSession,
            });
            const plant = (async () => {
                for (let turn = 0; turn < attempt % 7; turn++) {
                    await new Promise((resolve) => setImmediate(resolve));
                }
                try {
                    symlinkSync(outside, planted);
                } catch {
                    // The write created the real directory first; the plant lost.
                }
            })();
            const [result] = await Promise.all([write, plant]);

            expect(existsSync(join(outside, "x.csv"))).toBe(false);
            if (result.status === "ok") {
                expect(lstatSync(planted).isSymbolicLink()).toBe(false);
                expect(existsSync(join(planted, "x.csv"))).toBe(true);
            }
            rmSync(planted, { recursive: true, force: true });
        }
    });

    test("a write under the staged inputs is read_only with its reason, lands nothing, and emits nothing", async () => {
        const { mutator, events } = buildSessionMutator();
        const inputDir = join(basePath, ANALYSIS, "data", "inputs", "f1");
        await mkdir(inputDir, { recursive: true });
        writeFileSync(join(inputDir, "counts.csv"), "gene,count\n");

        for (const path of [
            "data/inputs/f1/counts.csv",
            `/${ANALYSIS}/data/inputs/f1/counts.csv`,
            "notes/../data/inputs/f1/counts.csv",
            "data/inputs/f1/new.csv",
            "data/inputs",
        ]) {
            const result = await writeAndRecord(mutator, { path, content: "x", toolName: "write_file", invocationId: "inv-1", session: chatSession });
            expect(refusalOf(result)).toEqual({ status: "read_only", path, namesInputs: true });
        }

        expect(readFileSync(join(inputDir, "counts.csv"), "utf8")).toBe("gene,count\n");
        expect(readdirSync(inputDir)).toEqual(["counts.csv"]);
        expect(lstatSync(join(basePath, ANALYSIS, "data", "inputs")).isDirectory()).toBe(true);
        expect(events).toHaveLength(0);
    });

    test("a symlinked ancestor that resolves into the staged inputs is read_only", async () => {
        const { mutator, events } = buildSessionMutator();
        const inputDir = join(basePath, ANALYSIS, "data", "inputs", "f1");
        await mkdir(inputDir, { recursive: true });
        writeFileSync(join(inputDir, "counts.csv"), "gene,count\n");
        await mkdir(join(basePath, ANALYSIS, "notes"), { recursive: true });
        await symlink("../data/inputs/f1", join(basePath, ANALYSIS, "notes", "staged"));

        const path = "notes/staged/counts.csv";
        const result = await writeAndRecord(mutator, { path, content: "x", toolName: "write_file", invocationId: "inv-1", session: chatSession });

        expect(refusalOf(result)).toEqual({ status: "read_only", path, namesInputs: true });
        expect(readFileSync(join(inputDir, "counts.csv"), "utf8")).toBe("gene,count\n");
        expect(readdirSync(inputDir)).toEqual(["counts.csv"]);
        expect(events).toHaveLength(0);
    });

    test("a symbolic link at data/inputs that leads to itself stops no write outside it", async () => {
        const { mutator } = buildSessionMutator();
        mkdirSync(join(basePath, ANALYSIS, "data"), { recursive: true });
        symlinkSync("inputs", join(basePath, ANALYSIS, "data", "inputs"));

        const write = (path: string) => mutator.writeFile({ path, content: "x", toolName: "write_file", invocationId: `inv-${path}`, session: chatSession });

        expect(await write("notes/a.md")).toMatchObject({ status: "ok" });
        expect(readFileSync(join(basePath, ANALYSIS, "notes", "a.md"), "utf8")).toBe("x");
        expect(refusalOf(await write("data/inputs/a.md"))).toEqual({ status: "read_only", path: "data/inputs/a.md", namesInputs: true });
        await symlink("../data/inputs", join(basePath, ANALYSIS, "notes", "loop"));
        for (const path of ["notes/loop/a.md", "notes/loop/sub/a.md"]) expect(await write(path)).toEqual({ status: "symlink_denied", path });
    });

    test("a write or an edit below runs/ is read_only, names the folder of the chat, and changes no file of a run", async () => {
        const { mutator, events } = buildSessionMutator();
        const outputDir = join(basePath, ANALYSIS, "runs", RUN, STEP, "output");
        await mkdir(outputDir, { recursive: true });
        writeFileSync(join(outputDir, "de.csv"), "gene,padj\n");
        await mkdir(join(basePath, ANALYSIS, "notes"), { recursive: true });
        await symlink(`../runs/${RUN}/${STEP}/output`, join(basePath, ANALYSIS, "notes", "linked"));
        const ctx = { ...makeToolContext().ctx, session: chatSession };
        const editTool = createEditFileTool({
            mutator,
            workspaceFilesystem: createWorkspaceFilesystem(
                diskReads({
                    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                    resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)),
                }),
            ),
            intents: { put: () => okAsync(undefined), get: () => okAsync(null) },
        });
        const own = `runs/${RUN}/${STEP}/output/de.csv`;

        for (const path of [own, `/${ANALYSIS}/${own}`, `runs/${RUN}/new.md`, "runs", "RUNS/r9/x.csv", "notes/linked/de.csv"]) {
            const result = await writeAndRecord(mutator, { path, content: "x", toolName: "write_file", invocationId: "inv-1", session: chatSession });
            expect(result).toMatchObject({ status: "read_only", path });
            expect(reasonHolds(result, "conversation-sessions/thread-1/")).toBe(true);
        }
        const edited = (await editTool.execute({ path: own, old_string: "padj", new_string: "p", replace_all: false, regex: false }, ctx))._unsafeUnwrap();

        expect(edited).toMatchObject({ status: "read_only", path: own });
        expect(reasonHolds(edited, "conversation-sessions/thread-1/")).toBe(true);
        expect(readFileSync(join(outputDir, "de.csv"), "utf8")).toBe("gene,padj\n");
        expect(readdirSync(join(basePath, ANALYSIS, "runs"))).toEqual([RUN]);
        expect(readdirSync(join(basePath, ANALYSIS, "runs", RUN))).toEqual([STEP]);
        expect(events).toHaveLength(0);
    });

    test("edit_file on a staged input is read_only and leaves the input unchanged", async () => {
        const { mutator, events } = buildSessionMutator();
        const inputDir = join(basePath, ANALYSIS, "data", "inputs", "f1");
        await mkdir(inputDir, { recursive: true });
        writeFileSync(join(inputDir, "counts.csv"), "gene,count\n");
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)),
            }),
        );
        const editTool = createEditFileTool({
            mutator,
            workspaceFilesystem: fs,
            intents: { put: () => okAsync(undefined), get: () => okAsync(null) },
        });
        const ctx = { ...makeToolContext().ctx, session: chatSession };

        const edited = (
            await editTool.execute({ path: "data/inputs/f1/counts.csv", old_string: "count", new_string: "total", replace_all: false, regex: false }, ctx)
        )._unsafeUnwrap();

        expect(refusalOf(edited)).toEqual({ status: "read_only", path: "data/inputs/f1/counts.csv", namesInputs: true });
        expect(readFileSync(join(inputDir, "counts.csv"), "utf8")).toBe("gene,count\n");
        expect(events).toHaveLength(0);
    });

    test("an unbound provenance seam records nothing and the write proceeds unchanged", async () => {
        const mutator = createSessionWorkspaceMutator({ resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)) });
        const result = await writeAndRecord(mutator, {
            path: "notes/b.md",
            content: "b",
            toolName: "write_file",
            invocationId: "inv-1",
            session: chatSession,
        });
        expect(result.status).toBe("ok");
        expect(readFileSync(join(basePath, ANALYSIS, "notes", "b.md"), "utf8")).toBe("b");
    });

    test("write_file and edit_file through the real tool path land and emit in a chat ToolContext", async () => {
        const { mutator, events } = buildSessionMutator();
        const writeTool = createWriteFileTool({ mutator });
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(basePath, id)),
            }),
        );
        // No workingDir: the read seam defaults to the analysis root, matching
        // the session-scoped mutator's write prefix.
        const editTool = createEditFileTool({
            mutator,
            workspaceFilesystem: fs,
            intents: { put: () => okAsync(undefined), get: () => okAsync(null) },
        });
        const ctx = { ...makeToolContext().ctx, session: chatSession };

        const written = (await writeTool.execute({ path: "notes/draft.md", content: "alpha beta\n" }, ctx))._unsafeUnwrap();
        expect(written.status).toBe("ok");
        const foldWritten = writeTool.foldCallRecord?.bind(writeTool);
        if (foldWritten === undefined) throw new Error("the write tool folds no call record");
        foldWritten(readToolCallRecord(written), { model: "test-model" }, ctx.session, "test-tool-call");

        const edited = (
            await editTool.execute({ path: "notes/draft.md", old_string: "beta", new_string: "gamma", replace_all: false, regex: false }, ctx)
        )._unsafeUnwrap();
        expect(edited.status).toBe("ok");
        const foldEdited = editTool.foldCallRecord?.bind(editTool);
        if (foldEdited === undefined) throw new Error("the edit tool folds no call record");
        foldEdited(readToolCallRecord(edited), { model: "test-model" }, ctx.session, "test-tool-call");
        expect(readFileSync(join(basePath, "analysis-001", "notes", "draft.md"), "utf8")).toBe("alpha gamma\n");

        expect(events.map((event) => (event.type === "write-file" ? event.tool : event.type))).toEqual(["write_file", "edit_file"]);
        const editEvent = presentAt(events, 1);
        if (editEvent.type === "write-file") {
            expect(editEvent.hash).toBe(computeSha256(Buffer.from("alpha gamma\n", "utf8")));
            expect(editEvent.size).toBe(Buffer.byteLength("alpha gamma\n", "utf8"));
            // The tools forward their context's invocationId into the session event.
            expect(editEvent.invocationId).toBe("test-tool-call");
        }
    });
});
