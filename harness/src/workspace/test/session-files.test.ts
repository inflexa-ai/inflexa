/**
 * The ledger row and the file index row of each session file, through the real writers of a session: the scratch
 * directory of `run_script` and the session mutator of `write_file`. Each writer receives `withSessionLedger`, as in the
 * assembly. The test of the assembly (`runtime/test/assemble.test.ts`) drives one write through the assembled
 * conversation agent.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import { computeSha256 } from "../../lib/fs-helpers.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { deleteSessionArtifacts, deleteSessionArtifactsUnder, upsertArtifacts } from "../../state/artifacts.js";
import type { Querier } from "../../state/db.js";
import { searchFileIndex, upsertFileIndexRows } from "../../state/file-index.js";
import { createScriptScratch } from "../../tools/script/scratch.js";
import { createSessionWorkspaceMutator } from "../../tools/workspace/mutator.js";
import { conversationSessionDir } from "../paths.js";
import { withSessionLedger, type SessionFileWrite, type SyncSessionFile } from "../session-files.js";

const ANALYSIS = "analysis-001";
const THREAD = "thread-1";

/** Each text gets the same vector, thus a search ranks the rows by its exact match first. */
const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };

type LedgerRow = {
    path: string;
    hash: string;
    size: string;
    role: string;
    source_run: string | null;
    source_step: string | null;
    owner_kind: string;
    owner_id: string | null;
    created_at: string;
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

async function ledger(): Promise<LedgerRow[]> {
    const { rows } = await pool.query<LedgerRow>(
        "SELECT path, hash, size::text AS size, role, source_run, source_step, owner_kind, owner_id, created_at FROM cortex_artifacts WHERE analysis_id = $1 ORDER BY path",
        [ANALYSIS],
    );
    return rows;
}

function mutatorWith(syncSessionFile: SyncSessionFile) {
    return createSessionWorkspaceMutator({ resolveWorkspaceRoot: () => Promise.resolve(root), syncSessionFile });
}

function scratchWith(syncSessionFile: SyncSessionFile) {
    return createScriptScratch({ resolveWorkspaceRoot: () => Promise.resolve(root), sessionDir: conversationSessionDir, syncSessionFile });
}

async function writeFile(syncSessionFile: SyncSessionFile, path: string, content: string): Promise<void> {
    const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
    const mutator = mutatorWith(syncSessionFile);
    const result = await mutator.writeFile({ path, content, toolName: "write_file", invocationId: "inv-1", session });
    expect(result.status).toBe("ok");
    if (result.status === "ok") mutator.recordWrite(result.record);
}

describe("each session file has a ledger row", () => {
    it("records a script and its derived file with no bound notice, owned by the thread of the scratch directory", async () => {
        const scratch = scratchWith(withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined));
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });

        await scratch.saveScript({ session, invocationId: "call-9", code: "return 1;" });
        const written = await scratch.writeDerived({ session, invocationId: "call-9", name: "top.csv", content: "gene\nTP53\n" });

        expect(written.status).toBe("written");
        const rows = await ledger();
        expect(
            rows.map(({ path, role, source_run, source_step, owner_kind, owner_id }) => ({ path, role, source_run, source_step, owner_kind, owner_id })),
        ).toEqual([
            {
                path: `${conversationSessionDir(THREAD)}/derived/top.csv`,
                role: "step_output",
                source_run: null,
                source_step: null,
                owner_kind: "thread",
                owner_id: THREAD,
            },
            {
                path: `${conversationSessionDir(THREAD)}/scripts/call-9.js`,
                role: "step_output",
                source_run: null,
                source_step: null,
                owner_kind: "thread",
                owner_id: THREAD,
            },
        ]);
        expect(rows[0]).toMatchObject({ hash: computeSha256(Buffer.from("gene\nTP53\n")), size: "10" });
    });

    it("gives a write_file write the owner that the notice of the host receives: the analysis", async () => {
        const host: SessionFileWrite[] = [];
        await writeFile(
            withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, (write) => {
                host.push(write);
                return okAsync(undefined);
            }),
            "notes/summary.md",
            "# notes\n",
        );

        expect(host.map((write) => [write.owner, write.path])).toEqual([[{ kind: "analysis" }, "notes/summary.md"]]);
        expect(await ledger()).toMatchObject([{ path: "notes/summary.md", role: "step_output", owner_kind: "analysis", owner_id: null, size: "8" }]);
    });

    it("updates the hash, the size, and the owner of a write again, and keeps the first time", async () => {
        const sync = withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined);
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        expect((await scratchWith(sync).writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");
        const [first] = await ledger();
        const path = `${conversationSessionDir(THREAD)}/derived/top.csv`;

        await writeFile(sync, path, "abc");

        expect(await ledger()).toEqual([
            {
                path,
                hash: computeSha256(Buffer.from("abc")),
                size: "3",
                role: "step_output",
                source_run: null,
                source_step: null,
                owner_kind: "analysis",
                owner_id: null,
                created_at: first?.created_at ?? "",
            },
        ]);
    });

    it("records a derived file again when the same bytes are already on disk", async () => {
        const sync = withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined);
        const scratch = scratchWith(sync);
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        expect((await scratch.writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");
        // The state after a crash between the landed file and its ledger write.
        await pool.query("DELETE FROM cortex_artifacts WHERE analysis_id = $1", [ANALYSIS]);

        expect((await scratch.writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "a" })).status).toBe("written");

        expect(await ledger()).toMatchObject([{ path: `${conversationSessionDir(THREAD)}/derived/top.csv`, owner_kind: "thread", owner_id: THREAD }]);
    });

    it("leaves a run row of the same path as it is", async () => {
        (
            await upsertArtifacts(pool, [
                {
                    resourceId: ANALYSIS,
                    path: "runs/r1/s1/output/a.csv",
                    hash: "sha256:step",
                    size: 4,
                    role: "step_output",
                    sourceStep: "s1",
                    sourceRun: "r1",
                    fileType: null,
                    template: null,
                },
            ])
        )._unsafeUnwrap();
        const before = await ledger();

        await writeFile(withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined), "runs/r1/s1/output/a.csv", "changed");

        expect(await ledger()).toEqual(before);
        expect(before).toMatchObject([{ role: "step_output", source_run: "r1", source_step: "s1", owner_kind: "run", hash: "sha256:step", size: "4" }]);
    });

    it("still gives the file to the host when the ledger write and the index write fail, and logs each failure", async () => {
        const down: Querier = { query: () => Promise.reject(new Error("the database is down")) };
        const logger = createCapturingLogger();
        const host: SessionFileWrite[] = [];

        await writeFile(
            withSessionLedger({ pool: down, embedding, logger }, (write) => {
                host.push(write);
                return okAsync(undefined);
            }),
            "notes/a.md",
            "a",
        );

        expect(host.map((write) => write.path)).toEqual(["notes/a.md"]);
        expect(readFileSync(join(root, "notes/a.md"), "utf8")).toBe("a");
        expect(logger.records).toMatchObject([
            { level: "error", msg: "[session-ledger] the ledger row of a session file did not land", fields: { path: "notes/a.md" } },
            { level: "warn", msg: "[session-ledger] indexing failed", fields: { entry: "notes/a.md" } },
            { level: "warn", msg: "[session-ledger] indexed with failures", fields: { indexed: 0, failed: 1 } },
        ]);
    });
});

type IndexRow = {
    entry: string;
    project_id: string;
    owner_kind: string;
    run_id: string | null;
    tier: string | null;
    data_type: string | null;
    format: string | null;
    columns: string[] | null;
    description: string;
};

async function indexRows(): Promise<IndexRow[]> {
    const { rows } = await pool.query<IndexRow>(
        `SELECT f.entry, p.project_id, f.owner_kind, f.run_id, f.tier, f.data_type, f.format, f.columns, f.description
         FROM cortex_file_index f JOIN cortex_file_index_projects p ON p.analysis_id = f.analysis_id
         WHERE f.analysis_id = $1 ORDER BY f.entry`,
        [ANALYSIS],
    );
    return rows;
}

describe("each session file has a row in the file index of the project of its session", () => {
    it("indexes a derived table of a script under the thread with its column names, and a search finds it by a column name", async () => {
        const scratch = scratchWith(withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined));
        const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId: THREAD } });
        const path = `${conversationSessionDir(THREAD)}/derived/top.csv`;

        await scratch.saveScript({ session, invocationId: "call-1", code: "return 1;" });
        const written = await scratch.writeDerived({ session, invocationId: "call-1", name: "top.csv", content: "gene,log2FoldChange,padj\nTP53,2.1,0.001\n" });

        expect(written.status).toBe("written");
        expect(await indexRows()).toEqual([
            {
                entry: path,
                project_id: "p1",
                owner_kind: "thread",
                run_id: null,
                tier: null,
                data_type: "output",
                format: "csv",
                columns: ["gene", "log2FoldChange", "padj"],
                description: "",
            },
            {
                entry: `${conversationSessionDir(THREAD)}/scripts/call-1.js`,
                project_id: "p1",
                owner_kind: "thread",
                run_id: null,
                tier: "supporting",
                data_type: "script",
                format: "js",
                columns: null,
                description: "",
            },
        ]);
        const hits = (
            await searchFileIndex(pool, {
                reach: { kind: "analysis", projectId: "p1", analysisId: ANALYSIS, readable: { kind: "only", analysisIds: [] }, sourceIds: [] },
                vector: [1, 0, 0],
                text: "padj",
                limit: 5,
            })
        )._unsafeUnwrap().hits;
        expect(hits[0]).toMatchObject({ entry: path, match: "column", ownerKind: "thread", type: "output" });
    });

    it("indexes a write_file write under the analysis, and leaves the index row of a file of a run as it is", async () => {
        const runFile = "runs/r1/s1/output/a.csv";
        (
            await upsertFileIndexRows(pool, { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" }, [
                { type: "output", entry: runFile, ownerKind: "run", runId: "r1", stepId: "s1", description: "The counts of the step.", embedding: [0, 1, 0] },
            ])
        )._unsafeUnwrap();
        const sync = withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined);

        await writeFile(sync, runFile, "gene,count\n");
        await writeFile(sync, "notes/summary.md", "# notes\n");

        expect(await indexRows()).toEqual([
            {
                entry: "notes/summary.md",
                project_id: "p1",
                owner_kind: "analysis",
                run_id: null,
                tier: null,
                data_type: "output",
                format: "md",
                columns: null,
                description: "",
            },
            {
                entry: runFile,
                project_id: "p1",
                owner_kind: "run",
                run_id: "r1",
                tier: null,
                data_type: null,
                format: null,
                columns: null,
                description: "The counts of the step.",
            },
        ]);
    });
});

describe("a delete of a session file deletes its row in the file index", () => {
    function sessionOf(threadId: string) {
        return makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1", threadId } });
    }

    async function hitEntries(): Promise<string[]> {
        const hits = (
            await searchFileIndex(pool, {
                reach: { kind: "analysis", projectId: "p1", analysisId: ANALYSIS, readable: { kind: "only", analysisIds: [] }, sourceIds: [] },
                vector: [1, 0, 0],
                text: "",
                limit: 50,
            })
        )._unsafeUnwrap().hits;
        return hits.map((hit) => hit.entry).sort();
    }

    it("gives no hit of a session file that the delete of its path removes", async () => {
        const scratch = scratchWith(withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined));
        const gone = `${conversationSessionDir(THREAD)}/derived/gone.csv`;
        const kept = `${conversationSessionDir(THREAD)}/derived/kept.csv`;
        for (const name of ["gone.csv", "kept.csv"]) {
            expect((await scratch.writeDerived({ session: sessionOf(THREAD), invocationId: "call-1", name, content: "gene\nTP53\n" })).status).toBe("written");
        }
        expect(await hitEntries()).toEqual([gone, kept]);

        (await deleteSessionArtifacts(pool, ANALYSIS, [gone]))._unsafeUnwrap();

        expect(await hitEntries()).toEqual([kept]);
        expect((await ledger()).map((row) => row.path)).toEqual([kept]);
    });

    it("gives no hit of a session file under a removed folder, and keeps the hit of each file outside the folder", async () => {
        const sync = withSessionLedger({ pool, embedding, logger: createCapturingLogger() }, undefined);
        const sibling = `${THREAD}0`;
        for (const threadId of [THREAD, sibling]) {
            const written = await scratchWith(sync).writeDerived({ session: sessionOf(threadId), invocationId: "call-1", name: "a.csv", content: "x" });
            expect(written.status).toBe("written");
        }
        await writeFile(sync, "notes/summary.md", "# notes\n");
        const outside = [`${conversationSessionDir(sibling)}/derived/a.csv`, "notes/summary.md"];

        (await deleteSessionArtifactsUnder(pool, ANALYSIS, [conversationSessionDir(THREAD)]))._unsafeUnwrap();

        expect(await hitEntries()).toEqual(outside);
        expect((await ledger()).map((row) => row.path)).toEqual(outside);
    });
});
