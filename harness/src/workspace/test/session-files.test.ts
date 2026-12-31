/**
 * The item of each session file (session-file-sync spec), through the real writers of a session: the scratch
 * directory of `run_script` and the session mutator of `write_file`. Each writer receives `createNameSessionFiles, withSessionItems`, as in the
 * assembly. The test of the assembly (`runtime/test/assemble.test.ts`) drives one write through the assembled
 * conversation agent.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { searchedText } from "../../__tests__/setup/search-query.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { Querier } from "../../state/db.js";
import { searchFiles } from "../../state/file-search.js";
import { createScriptScratch } from "../../tools/script/scratch.js";
import { makeCall } from "../../tools/__fixtures__/tool-context.js";
import { createSessionWorkspaceMutator } from "../../tools/workspace/mutator.js";
import { conversationSessionDir } from "../paths.js";
import { createNameSessionFiles, type NameSessionFiles, withSessionItems, type SessionFileWrite, type SyncSessionFile } from "../session-files.js";

const ANALYSIS = "analysis-001";
const THREAD = "thread-1";

type ItemRow = {
    path: string;
    origin: string;
    thread_id: string | null;
    run_id: string | null;
    hash: string;
    size: string;
    format: string | null;
    columns: string[] | null;
    created_at: Date;
};

let pool: Pool;
let drop: () => Promise<void>;
let root: string;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("session-files"));
    root = mkdtempSync(join(tmpdir(), "session-files-"));
});

afterEach(async () => {
    rmSync(root, { recursive: true, force: true });
    await drop();
});

async function items(): Promise<ItemRow[]> {
    const { rows } = await pool.query<ItemRow>(
        `SELECT path, origin, thread_id, run_id, hash, size_bytes::text AS size, format, columns, created_at
         FROM cortex_outputs WHERE analysis_id = $1 ORDER BY path`,
        [ANALYSIS],
    );
    return rows;
}

function mutatorWith(syncSessionFile: SyncSessionFile) {
    return createSessionWorkspaceMutator({ resolveWorkspaceRoot: () => Promise.resolve(root), syncSessionFile });
}

function scratchWith(syncSessionFile: SyncSessionFile, nameSessionFiles?: NameSessionFiles) {
    return createScriptScratch({ resolveWorkspaceRoot: () => Promise.resolve(root), sessionDir: conversationSessionDir, syncSessionFile, nameSessionFiles });
}

async function writeFile(syncSessionFile: SyncSessionFile, path: string, content: string, threadId = THREAD): Promise<void> {
    const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId } });
    const mutator = mutatorWith(syncSessionFile);
    const result = await mutator.writeFile({ path, content, toolName: "write_file", ctx: makeCall("inv-1", session) });
    expect(result.status).toBe("ok");
    if (result.status === "ok") mutator.recordWrite(result.record, { model: "test-model" }, session);
}

describe("the synthesis of a run", () => {
    it("reaches the host with its run, and gets no item of a session", async () => {
        const received: SessionFileWrite[] = [];
        const sync = withSessionItems({ pool, logger: createCapturingLogger() }, (write) => {
            received.push(write);
            return okAsync(undefined);
        });
        const content = Buffer.from("{}");
        const write: SessionFileWrite = {
            session: makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } }),
            owner: { kind: "run", runId: "r1" },
            path: "runs/r1/synthesis.json",
            hash: computeSha256(content),
            size: content.length,
            content,
        };

        (await sync(write))._unsafeUnwrap();

        expect(received).toEqual([write]);
        expect(await items()).toEqual([]);
    });
});

describe("each session file is one item", () => {
    it("keeps the line of a script as the title of the script and of its derived file", async () => {
        const deps = { pool, logger: createCapturingLogger() };
        const scratch = scratchWith(withSessionItems(deps, undefined), createNameSessionFiles(deps));
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        const script = await scratch.saveScript({ ctx: makeCall("call-9", session), code: "return 1;" });
        const written = await scratch.writeDerived({ session, invocationId: "call-9", name: "top.csv", content: "gene,padj\nTP53,1\n" });
        if (script === undefined || written.status !== "written") throw new Error("the scratch directory wrote no file");

        await scratch.nameFiles({ session, paths: [script.path, written.file.path], title: "Top genes by padj" });

        const { rows } = await pool.query<{ path: string; title: string; kind: string }>(
            "SELECT path, title, kind FROM cortex_file_notes WHERE analysis_id = $1 ORDER BY path",
            [ANALYSIS],
        );
        expect(rows).toEqual([
            { path: written.file.path, title: "Top genes by padj", kind: "result-table" },
            { path: script.path, title: "Top genes by padj", kind: "code" },
        ]);
    });

    it("records a script and its derived file with no bound notice, owned by the thread of the scratch directory", async () => {
        const scratch = scratchWith(withSessionItems({ pool, logger: createCapturingLogger() }, undefined));
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });

        await scratch.saveScript({ ctx: makeCall("call-9", session), code: "return 1;" });
        const written = await scratch.writeDerived({ session, invocationId: "call-9", name: "top.csv", content: "gene,padj\nTP53,1\n" });

        expect(written.status).toBe("written");
        expect(await items()).toMatchObject([
            {
                path: `${conversationSessionDir(THREAD)}/derived/top.csv`,
                origin: "thread",
                thread_id: THREAD,
                run_id: null,
                hash: computeSha256(Buffer.from("gene,padj\nTP53,1\n")),
                size: "17",
                format: "csv",
                columns: ["gene", "padj"],
            },
            { path: `${conversationSessionDir(THREAD)}/scripts/call-9.js`, origin: "thread", thread_id: THREAD, format: "js", columns: null },
        ]);
        const { rows } = await pool.query("SELECT project_id FROM cortex_analysis_projects WHERE analysis_id = $1", [ANALYSIS]);
        expect(rows).toEqual([{ project_id: "p1" }]);
    });

    it("gives a write_file write the owner that the notice of the host receives: the thread of the chat", async () => {
        const host: SessionFileWrite[] = [];
        await writeFile(
            withSessionItems({ pool, logger: createCapturingLogger() }, (write) => {
                host.push(write);
                return okAsync(undefined);
            }),
            "notes/summary.md",
            "# notes\n",
        );

        expect(host.map((write) => [write.owner, write.path])).toEqual([[{ kind: "thread", threadId: THREAD }, "notes/summary.md"]]);
        expect(await items()).toMatchObject([{ path: "notes/summary.md", origin: "thread", thread_id: THREAD, size: "8" }]);
    });

    it("updates the hash, the size, and the owner of a write again, and keeps the first time", async () => {
        const sync = withSessionItems({ pool, logger: createCapturingLogger() }, undefined);
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        expect((await scratchWith(sync).writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");
        const [first] = await items();
        const path = `${conversationSessionDir(THREAD)}/derived/top.csv`;

        await writeFile(sync, path, "abc", "thread-2");

        expect(await items()).toEqual([
            {
                path,
                origin: "thread",
                thread_id: "thread-2",
                run_id: null,
                hash: computeSha256(Buffer.from("abc")),
                size: "3",
                format: "csv",
                columns: ["abc"],
                created_at: first?.created_at ?? new Date(0),
            },
        ]);
    });

    it("records a derived file again when the same bytes are already on disk", async () => {
        const sync = withSessionItems({ pool, logger: createCapturingLogger() }, undefined);
        const scratch = scratchWith(sync);
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        expect((await scratch.writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");
        // The state after a crash between the landed file and its item.
        await pool.query("DELETE FROM cortex_outputs WHERE analysis_id = $1", [ANALYSIS]);

        expect((await scratch.writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");

        expect(await items()).toMatchObject([{ path: `${conversationSessionDir(THREAD)}/derived/top.csv`, origin: "thread", thread_id: THREAD }]);
    });

    it("is found by a search of another chat of the analysis", async () => {
        await writeFile(withSessionItems({ pool, logger: createCapturingLogger() }, undefined), "notes/top.csv", "gene,padj\nTP53,1\n", "thread-2");

        // The reach of a search names the analysis and no thread, thus it is the same for each chat.
        const reach = {
            ownAnalysisId: null,
            analysisIds: [ANALYSIS],
            indexRootIds: [],
            outputs: [],
            namesOnly: { analysisIds: [], indexRootIds: [] },
        } as const;
        const { hits } = (await searchFiles(pool, { reach, vector: null, ...searchedText("padj"), limit: 5 }))._unsafeUnwrap();

        expect(hits.map((hit) => [hit.entry, hit.why.map(({ place }) => place), hit.origin.threadId])).toEqual([["notes/top.csv", ["column"], "thread-2"]]);
    });

    it("refuses a write_file write of a session with no thread, and lands no byte", async () => {
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } });
        const mutator = mutatorWith(withSessionItems({ pool, logger: createCapturingLogger() }, undefined));
        const write = mutator.writeFile({ path: "notes/a.md", content: "a", toolName: "write_file", ctx: makeCall("i", session) });
        await expect(write).rejects.toThrow("needs the thread");
        expect(existsSync(join(root, "notes/a.md"))).toBe(false);
    });

    it("still gives the file to the host when the write of the item fails, and logs the failure", async () => {
        const down: Querier = { query: () => Promise.reject(new Error("the database is down")) };
        const logger = createCapturingLogger();
        const host: SessionFileWrite[] = [];

        await writeFile(
            withSessionItems({ pool: down, logger }, (write) => {
                host.push(write);
                return okAsync(undefined);
            }),
            "notes/a.md",
            "a",
        );

        expect(host.map((write) => write.path)).toEqual(["notes/a.md"]);
        expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("a");
        expect(logger.records).toMatchObject([
            { level: "error", msg: "[session-files] the item of a session file did not land", fields: { path: "notes/a.md" } },
        ]);
    });
});
