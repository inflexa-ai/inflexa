/** What the log keeps of a script outside a step: one entry with its files, or each read of a script that is not saved. */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

import { ok, okAsync, ResultAsync } from "neverthrow";
import type { Pool } from "pg";
import { z } from "zod";

import { silentLogger } from "../../../__tests__/setup/logger.js";
import { withSchema } from "../../../__tests__/setup/postgres.js";
import { HostOutage } from "../../../catalog/sign-in.js";
import { createTurnFiles } from "../../../execution/turn-files.js";
import { computeSha256 } from "../../../lib/fs-helpers.js";
import { buildPdf } from "../../../lib/test/pdf-fixture.js";
import { isFatalToolError } from "../../../loop/tool-adapter.js";
import type { ProvFact } from "../../../provenance/event-map.js";
import type { ProvFactKeeper } from "../../../provenance/recorder.js";
import type { WorkspaceRead } from "../../../provenance/workspace-reads.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { diskReads } from "../../../workspace/__fixtures__/read-access.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { conversationSessionDir } from "../../../workspace/paths.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { type SyncSessionFile, withSessionItems } from "../../../workspace/session-files.js";
import type { Querier } from "../../../state/db.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { defineTool, readToolCallRecord, type Tool, type ToolContext, withToolCallRecord } from "../../define-tool.js";
import { createReadFileTool } from "../../workspace/read-file.js";
import { createSessionWorkspaceMutator } from "../../workspace/mutator.js";
import { createWriteFileTool } from "../../workspace/write-file.js";
import { createReadScriptTools, createScriptFileTools } from "../file-tools.js";
import { createRunScriptTool, type RefuseScript } from "../run-script.js";
import { createScriptScratch } from "../scratch.js";

const A = "aaaaaaaa-0000-4000-8000-000000000001";
const DIR = conversationSessionDir("t-1");
const TABLE = "gene,padj\nTP53,0.001\nFLT3,0.2\n";
const session = makeSession({ scope: { kind: "analysis", analysisId: A, projectId: "p1", threadId: "t-1" } });

let pool: Pool;
let drop: () => Promise<void>;
let root: string;
let facts: ProvFact[];
let stop: AbortController;
/** Set by a test that holds back the end of each write of a derived file. */
let onSync: SyncSessionFile | undefined;
let landed = Promise.withResolvers<undefined>();
/** Ends each call of `read_late`. */
let readEnd = Promise.withResolvers<undefined>();
let marks: number;
/** Sees each frame of a script. */
let onFrame: ((...frame: Parameters<ToolContext["emit"]>) => void) | undefined;

beforeAll(async () => {
    ({ pool, drop } = await withSchema("script-facts"));
});
beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), "script-facts-"));
    mkdirSync(join(root, "data"));
    writeFileSync(join(root, "data/de.csv"), TABLE);
    writeFileSync(join(root, "data/notes.md"), "a note");
    facts = [];
    stop = new AbortController();
    onSync = undefined;
    onFrame = undefined;
    marks = 0;
    landed = Promise.withResolvers();
    readEnd = Promise.withResolvers();
});
afterEach(async () => {
    rmSync(root, { recursive: true, force: true });
    await pool.query("TRUNCATE cortex_outputs CASCADE");
});
afterAll(async () => {
    await drop();
});

/** A script tool with no input. */
const hook = (id: string, execute: () => Promise<void>, reads?: readonly WorkspaceRead[]): Tool =>
    defineTool({
        id,
        description: "A tool of the test.",
        inputSchema: z.object({}),
        concurrent: true,
        view: "none",
        describeCall: "none",
        execute: async () => {
            await execute();
            return ok(reads === undefined ? {} : withToolCallRecord({}, { reads }));
        },
    });

const hooks = [
    hook("stop", () => {
        stop.abort();
        return Promise.resolve();
    }),
    hook("mark", () => {
        marks += 1;
        return Promise.resolve();
    }),
    hook("vault", () => Promise.reject(new HostOutage("the vault does not answer"))),
    hook("until_landed", async () => {
        await landed.promise;
    }),
    hook(
        "read_late",
        async () => {
            await readEnd.promise;
        },
        [{ path: "data/late.csv", hash: null, size: undefined, read: { version: "v1", size: 1, part: {} } }],
    ),
];

function toolOf(isSaved = true, db: Querier = pool, refuseScript?: RefuseScript): Tool {
    const record: ProvFactKeeper["record"] = (some) => {
        facts.push(...some);
        return okAsync(undefined);
    };
    const resolveWorkspaceRoot = () => Promise.resolve(root);
    const workspaceFs = createWorkspaceFilesystem(diskReads({ resolveWorkspaceRoot, resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) }));
    const turnFiles = createTurnFiles({ provRecorder: { record }, readAccess: workspaceFs.readAccess, pool: db, logger: silentLogger });
    if (!isSaved)
        return createRunScriptTool([...createReadScriptTools({ workspaceFs }), createReadFileTool(workspaceFs), ...hooks], {}, { turnFiles, refuseScript });
    const syncSessionFile = withSessionItems({ pool, logger: silentLogger }, (file) =>
        file.path.includes("/derived/") && onSync ? onSync(file) : okAsync(undefined),
    );
    const scratch = createScriptScratch({
        resolveWorkspaceRoot,
        sessionDir: conversationSessionDir,
        provRecorder: { record },
        syncSessionFile,
    });
    const write = createWriteFileTool({ mutator: createSessionWorkspaceMutator({ resolveWorkspaceRoot, provRecorder: { record }, syncSessionFile }) });
    return createRunScriptTool(
        [...createScriptFileTools({ workspaceFs, scratch }), write, ...hooks],
        {},
        { scratch, turnFiles, refuseScript, isFatal: isFatalToolError },
    );
}

const run = (code: string, tool = toolOf(), invocationId = "c1") => {
    const emit: ToolContext["emit"] = (frame) => onFrame?.(frame);
    const ctx = { ...makeToolContext(stop.signal).ctx, emit, invocationId, session, turn: { turnId: "turn-1", atMs: 7 } };
    return tool.execute({ description: "A script.", code }, ctx);
};

/** The entries of the scripts, with the path of each file. */
const scripts = () =>
    facts.flatMap((fact) =>
        fact.type !== "script_run"
            ? []
            : [
                  {
                      callId: fact.callId,
                      script: fact.script?.path,
                      reads: fact.reads.map(({ path }) => path),
                      writes: fact.writes.map(({ path }) => path),
                      tools: fact.tools,
                      ok: fact.ok,
                  },
              ],
    );
const entry: ReturnType<typeof scripts>[number] = { callId: "c1", script: `${DIR}/scripts/c1.js`, reads: [], writes: [], tools: [], ok: true };
const READ = 'await tools.read_table({ path: "data/de.csv" });';
const DERIVE = 'await tools.write_derived({ name: "top.csv", rows: [{ gene: "TP53" }] });';

describe("the entry of a saved script", () => {
    test("names the script, its reads, its derived files, and its tools, and the reads have no entry of their own (scenario: A derived table)", async () => {
        (await run(`${READ} ${DERIVE} return 1;`))._unsafeUnwrap();

        expect(scripts()).toEqual([{ ...entry, reads: ["data/de.csv"], writes: [`${DIR}/derived/top.csv`], tools: ["read_table", "write_derived"] }]);
        expect(facts).toHaveLength(1);
        expect(facts[0]).toMatchObject({ reads: [{ read: { digest: computeSha256(Buffer.from(TABLE)) } }] });
    });

    test("is there for a script with no file (scenario: A script with no file)", async () => {
        (await run("return 1;"))._unsafeUnwrap();
        expect(scripts()).toEqual([entry]);
    });

    test("of a failed script has what it did before", async () => {
        const result = (await run(`${READ} throw new Error("no");`))._unsafeUnwrap();

        expect(result).toMatchObject({ ok: false });
        expect(scripts()).toEqual([{ ...entry, reads: ["data/de.csv"], tools: ["read_table"], ok: false }]);
    });

    test("comes before a stop goes on (scenario: A script that a person stops)", async () => {
        const stopped = run(`${READ} ${DERIVE} await tools.stop({}); while (true) { await tools.read_table({ path: "data/de.csv" }); }`);

        await expect(stopped).rejects.toThrow();
        const [{ tools, ...rest } = entry, ...others] = scripts();
        expect(rest).toEqual({ callId: "c1", script: entry.script, reads: ["data/de.csv"], writes: [`${DIR}/derived/top.csv`], ok: false });
        expect(tools.slice(0, 3)).toEqual(["read_table", "write_derived", "stop"]);
        expect(others).toEqual([]);
    });

    test("comes before an outage of the host goes on, also when the script catches it", async () => {
        await expect(run(`${READ} try { await tools.vault({}); } catch {} return 1;`)).rejects.toMatchObject({ name: "HostOutage" });
        expect(scripts()).toEqual([{ ...entry, reads: ["data/de.csv"], tools: ["read_table", "vault"], ok: false }]);
    });

    test("names a derived file that the script did not wait for, after the end of its write (scenario: A derived file with no wait)", async () => {
        let isSynced = false;
        onSync = () => {
            landed.resolve(undefined);
            return ResultAsync.fromSafePromise(sleep(300)).map(() => {
                isSynced = true;
            });
        };
        const code = DERIVE.replace("await ", "").replace(");", ").catch(() => undefined);");
        (await run(`${code} await tools.until_landed({}); return 1;`))._unsafeUnwrap();

        expect(isSynced).toBe(true);
        expect(scripts()).toMatchObject([{ writes: [`${DIR}/derived/top.csv`], ok: true }]);
    });

    test("names the file of a read that ends before the script, also of a tool that gives a part of a file", async () => {
        readEnd.resolve(undefined);
        (await run("await tools.read_late({}); return 1;"))._unsafeUnwrap();
        expect(scripts()).toMatchObject([{ reads: ["data/late.csv"] }]);
    });

    test("of a script that must not run again has no call, and the log has a gap for the run that did not end", async () => {
        const code = "await tools.mark({}); return 1;";
        await expect(run(code.replace("return 1", "await tools.stop({})"))).rejects.toThrow();
        facts = [];
        stop = new AbortController();
        const refusal = { error: "the first run changed the report", retryable: false };

        const again = await run(
            code.replace("return 1", "await tools.stop({})"),
            toolOf(true, pool, () => Promise.resolve(refusal)),
        );

        expect(again._unsafeUnwrapErr()).toEqual(refusal);
        expect(marks).toBe(1);
        expect(facts).toMatchObject([{ type: "call_interrupted", callId: "c1" }, { type: "script_run" }]);
        expect(scripts()).toEqual([{ ...entry, ok: false }]);
    });

    test("of a script that the host could not start is the one of the run that started later", async () => {
        const answers = [{ error: "the database does not answer", retryable: true }, undefined];
        const tool = toolOf(true, pool, () => Promise.resolve(answers.shift()));
        (await run("return 1;", tool))._unsafeUnwrapErr();
        expect(scripts()).toEqual([]);

        (await run("return 1;", tool))._unsafeUnwrap();

        expect(scripts()).toMatchObject([{ ok: true }]);
    });

    test("has the pages that it got of a PDF, also after a read of a page after the end", async () => {
        writeFileSync(join(root, "data/paper.pdf"), buildPdf(1));
        const read = (page: number): string => `await tools.read_pdf({ path: "data/paper.pdf", firstPage: ${String(page)} });`;
        (await run(`${read(1)} ${read(9)} return 1;`))._unsafeUnwrap();

        expect(facts).toMatchObject([{ reads: [{ path: "data/paper.pdf", read: { ranges: { unit: "pages", spans: [[1, 1]] } } }] }]);
    });

    test("does not name the file of a read that ends while the script waits for its last write, because the script never got it", async () => {
        const closed = Promise.withResolvers<undefined>();
        onFrame = (frame) => {
            if (frame.type === "tool-finished" && frame.toolUseId === "c1:1") closed.resolve(undefined);
        };
        onSync = () => {
            landed.resolve(undefined);
            return ResultAsync.fromSafePromise(
                closed.promise.then(async () => {
                    readEnd.resolve(undefined);
                    await sleep(0);
                }),
            );
        };
        const code = DERIVE.replace("await ", "").replace(");", ").catch(() => undefined);");
        (await run(`tools.read_late({}).catch(() => undefined); ${code} await tools.until_landed({}); return 1;`))._unsafeUnwrap();

        expect(scripts()).toMatchObject([{ reads: [], writes: [`${DIR}/derived/top.csv`], ok: true }]);
    });

    test("does not name a file of write_file, which has its own entry with the id of the nested call", async () => {
        (await run('await tools.write_file({ path: "a.csv", content: "a" }); return 1;'))._unsafeUnwrap();

        expect(scripts()).toEqual([{ ...entry, tools: ["write_file"] }]);
        expect(facts).toMatchObject([{ type: "turn_file_written", callId: "c1:1", file: { path: "a.csv" } }, { type: "script_run" }]);
    });

    test("names the file of a refused read whose reason names its columns, and the old record of the script does not", async () => {
        const result = (
            await run('try { await tools.read_table({ path: "data/de.csv", columns: ["pvalue"] }); } catch (e) { return e.message; }')
        )._unsafeUnwrap();

        expect(JSON.stringify(result)).toContain("padj");
        expect(scripts()).toEqual([{ ...entry, reads: ["data/de.csv"], tools: ["read_table"] }]);
        expect(readToolCallRecord(result)).toMatchObject({ run: { reads: [] } });
    });
});

test("a file has the name of its maker for a later script, before the host stores it", async () => {
    (await run(`${DERIVE} await tools.write_file({ path: "a.csv", content: "a\\n1\\n" }); return 1;`))._unsafeUnwrap();
    (
        await run(`await tools.read_table({ path: "${DIR}/derived/top.csv" }); await tools.read_table({ path: "a.csv" }); return 1;`, toolOf(), "c2")
    )._unsafeUnwrap();

    const nameOf = ({ path, identity }: { path: string; identity: object }): object => ({ path, identity });
    const [written, derived, later] = facts;
    if (written?.type !== "turn_file_written" || derived?.type !== "script_run" || later?.type !== "script_run") throw new Error("other facts");
    expect(later.reads.map(nameOf)).toEqual([...derived.writes, written.file].map(nameOf));
});

describe("a script that is not saved", () => {
    test("has one entry for each nested read, with the id of its own call (scenario: A script of a planner)", async () => {
        const code = `${READ} await tools.read_file({ path: "data/notes.md", headLines: 1 }); return 1;`;
        (await run(code, toolOf(false)))._unsafeUnwrap();

        expect(facts).toMatchObject([
            { type: "turn_file_read", callId: "c1:1", tool: "read_table", file: { path: "data/de.csv" } },
            { type: "turn_file_read", callId: "c1:2", tool: "read_file", file: { path: "data/notes.md" } },
        ]);
        expect(facts).toHaveLength(2);
    });

    test("has no entry for a read that ends after the script, because the script never got it", async () => {
        (await run(`tools.read_late({}).catch(() => undefined); ${READ} return 1;`, toolOf(false)))._unsafeUnwrap();
        const atTheResult = facts.length;
        readEnd.resolve(undefined);
        await sleep(200);

        expect(facts).toMatchObject([{ callId: "c1:2", file: { path: "data/de.csv" } }]);
        expect(atTheResult).toBe(1);
    });
});

test.each([
    ["saved", true, [{ ...entry, ok: false }]],
    ["not saved", false, []],
])("a stop during the question for the start of a script starts no nested call (X14): %s", async (_name, isSaved, entries) => {
    const asked = Promise.withResolvers<undefined>();
    const silent: Querier = {
        query: () => {
            asked.resolve(undefined);
            return new Promise(() => undefined);
        },
    };
    const running = run("await tools.mark({}); return 1;", toolOf(isSaved, silent));
    await asked.promise;
    stop.abort();

    await expect(running).rejects.toThrow();
    expect(scripts()).toEqual(entries);
    expect(facts).toHaveLength(entries.length);
    expect(marks).toBe(0);
});
