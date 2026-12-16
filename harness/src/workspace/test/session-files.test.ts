/**
 * The ledger row of each session file, through the real writers of a session: the scratch directory of `run_script`
 * and the session mutator of `write_file`. Each writer receives `withSessionLedger`, as in the assembly. The test of the
 * assembly (`runtime/test/assemble.test.ts`) drives one write through the assembled conversation agent.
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
import { upsertArtifacts } from "../../state/artifacts.js";
import type { Querier } from "../../state/db.js";
import { createScriptScratch } from "../../tools/script/scratch.js";
import { createSessionWorkspaceMutator } from "../../tools/workspace/mutator.js";
import { conversationSessionDir } from "../paths.js";
import { withSessionLedger, type SessionFileWrite, type SyncSessionFile } from "../session-files.js";

const ANALYSIS = "analysis-001";
const THREAD = "thread-1";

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
        const scratch = scratchWith(withSessionLedger(pool, createCapturingLogger(), undefined));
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
            withSessionLedger(pool, createCapturingLogger(), (write) => {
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
        const sync = withSessionLedger(pool, createCapturingLogger(), undefined);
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
        const sync = withSessionLedger(pool, createCapturingLogger(), undefined);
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

        await writeFile(withSessionLedger(pool, createCapturingLogger(), undefined), "runs/r1/s1/output/a.csv", "changed");

        expect(await ledger()).toEqual(before);
        expect(before).toMatchObject([{ role: "step_output", source_run: "r1", source_step: "s1", owner_kind: "run", hash: "sha256:step", size: "4" }]);
    });

    it("still gives the file to the host when the ledger write fails, and logs the failure", async () => {
        const down: Querier = { query: () => Promise.reject(new Error("the database is down")) };
        const logger = createCapturingLogger();
        const host: SessionFileWrite[] = [];

        await writeFile(
            withSessionLedger(down, logger, (write) => {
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
        ]);
    });
});
