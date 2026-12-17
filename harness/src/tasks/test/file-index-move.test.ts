/**
 * The move of the per-analysis table of an earlier release into the file index of the project, against the real
 * engine: the mapped rows stay findable with their stored text, the old table goes, a second start moves nothing, a
 * row of another analysis whose id gives the same old table stays for the move of that analysis, and a row that a
 * writer of this release wrote stays.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { DBOS } from "@dbos-inc/dbos-sdk";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { setupDbosForTests, type DbosTestRig } from "../../__tests__/setup/dbos.js";
import { createCapturingLogger, silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RunAuthorizer } from "../../execution/run-authorizer.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { oldSearchTableExists, searchFileIndex, upsertFileIndexRows } from "../../state/file-index.js";
import { createVectorStore } from "../../state/vector-store.js";
import { makeToolContext } from "../../tools/__fixtures__/tool-context.js";
import { createWorkspaceSearchTool, type WorkspaceSearchHit } from "../../tools/workspace/workspace-search.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { createReadAccess } from "../../workspace/read-access.js";
import { searchIndexName } from "../../workspace/search-config.js";
import {
    FILE_INDEX_MOVE_ATTEMPTS,
    fileIndexMoveWorkflowId,
    fileIndexScopeMove,
    moveFileIndexToProject,
    runFileIndexMoveBody,
    type FileIndexMoveDeps,
    type FileIndexMoveInput,
    type FileIndexMoveOutcome,
    type FileIndexMoveWorkflow,
    type MoveFileIndexToScope,
} from "../file-index-move.js";

// Reopen the registration window if an earlier test file already launched the shared DBOS engine.
if (DBOS.isInitialized()) {
    await DBOS.shutdown();
}

let deps: FileIndexMoveDeps | undefined;

const workflow: FileIndexMoveWorkflow = DBOS.registerWorkflow(
    (input: FileIndexMoveInput) => {
        if (deps === undefined) throw new Error("the deps are built before a move starts");
        return runFileIndexMoveBody(deps, input);
    },
    { name: "file-index-move-test" },
);

/** Each text that the embedding got, in the order of the requests. */
const embedded: string[] = [];
const embedding: EmbeddingProvider = {
    dimensions: 3,
    embed: (texts) => {
        embedded.push(...texts);
        return okAsync(texts.map(() => [1, 0, 0]));
    },
};

const authorized: string[] = [];
const revoked: string[] = [];
const runAuthorizer: RunAuthorizer = {
    authorize: ({ auth, scope, provenance, frame }) => {
        authorized.push(scope.kind === "analysis" ? scope.analysisId : scope.sourceId);
        return okAsync({ identity: { user: "u-1", org: "org-1" }, scope, provenance, runFrame: frame, auth });
    },
    revoke: (_session, reason) => {
        revoked.push(reason);
        return okAsync(undefined);
    },
    revokeByMandateId: () => okAsync(undefined),
    suspend: () => okAsync(undefined),
    renew: () => okAsync(undefined),
};

const logger = createCapturingLogger();

let rig: DbosTestRig;
let pool: Pool;
let moveToScope: MoveFileIndexToScope;

beforeAll(async () => {
    rig = await setupDbosForTests("file_index_move");
    pool = rig.pool;
    deps = { pool, embedding, runAuthorizer, logger };
    moveToScope = fileIndexScopeMove({ pool, runAuthorizer, workflow, logger: silentLogger });
    if (!DBOS.isInitialized()) await DBOS.launch();
});

afterAll(async () => {
    await rig.drop();
});

function sessionOf(analysisId: string, projectId = "P") {
    return { identity: { user: "u-1", org: "org-1" }, auth: makeLocalAuth(), scope: { kind: "analysis" as const, analysisId, projectId } };
}

type OldRow = { readonly id: string; readonly metadata: Record<string, unknown> };

/** The old table of an analysis, as the writers of the earlier release made it. */
async function oldTable(analysisId: string, rows: readonly OldRow[]): Promise<void> {
    const store = createVectorStore(pool);
    const indexName = searchIndexName(analysisId);
    (await store.createIndex({ indexName, dimension: 3 }))._unsafeUnwrap();
    (
        await store.upsert({ indexName, ids: rows.map((row) => row.id), vectors: rows.map(() => [0, 1, 0]), metadata: rows.map((row) => row.metadata) })
    )._unsafeUnwrap();
}

async function oldRowCount(analysisId: string): Promise<number> {
    const { rows } = await pool.query<{ n: number }>(`SELECT count(*)::int AS n FROM "${searchIndexName(analysisId)}"`);
    return rows[0]?.n ?? 0;
}

/** The project that the record of an analysis names. */
async function projectOf(analysisId: string): Promise<string | undefined> {
    const { rows } = await pool.query<{ project_id: string }>("SELECT project_id FROM cortex_file_index_projects WHERE analysis_id = $1", [analysisId]);
    return rows[0]?.project_id;
}

async function moved(analysisId: string): Promise<FileIndexMoveOutcome> {
    return DBOS.retrieveWorkflow<FileIndexMoveOutcome>(fileIndexMoveWorkflowId(analysisId, 1)).getResult();
}

/** Open the analysis while the body of a move throws before its first step, thus the attempt `attempt` ends in ERROR. */
async function failedMove(analysisId: string, attempt: number): Promise<void> {
    const kept = deps;
    deps = undefined;
    try {
        await moveToScope(sessionOf(analysisId));
        await expect(DBOS.retrieveWorkflow(fileIndexMoveWorkflowId(analysisId, attempt)).getResult()).rejects.toThrow(
            "the deps are built before a move starts",
        );
    } finally {
        deps = kept;
    }
}

/** A search of the analysis through the tool, with the view of a person who reads no other analysis. */
async function searchOf(analysisId: string, query: string): Promise<WorkspaceSearchHit[]> {
    const readAccess = createReadAccess({
        resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
        resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
        logger: silentLogger,
    });
    const tool = createWorkspaceSearchTool(pool, embedding, readAccess);
    const ctx = { ...makeToolContext().ctx, session: makeSession({ scope: { kind: "analysis", analysisId, projectId: "P" } }) };
    return (await tool.execute({ query, limit: 20 }, ctx))._unsafeUnwrap().results;
}

const DE_TEXT = "Differential expression of treated against control";
const ANNOTATION_TEXT = "data/inputs/vcf/s1.vcf.gz — the calls of subject 1. In Variant calls, where one member is a subject.";

describe("the move of an old per-analysis table", () => {
    it("moves an old output and an old profile annotation with their stored text as the description, and drops the old table", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [
            {
                id: `/${a}/runs/r1/de/output/de.csv`,
                metadata: {
                    text: DE_TEXT,
                    type: "output",
                    role: "step_output",
                    dataType: "table",
                    format: "csv",
                    producerRun: "r1",
                    producerStep: "de",
                    path: "runs/r1/de/output/de.csv",
                },
            },
            {
                id: `/${a}/runs/r1/de/output/summary.md`,
                metadata: { text: "The step found 120 genes.", type: "summary", runId: "r1", stepId: "de", path: "runs/r1/de/output/summary.md" },
            },
            {
                id: `/${a}/runs/r1/synthesis.json`,
                metadata: { text: "The run supports the hypothesis.", type: "synthesis", runId: "r1", path: "runs/r1/synthesis.json" },
            },
            {
                id: `/${a}/group/variant-calls`,
                metadata: { text: "Variant calls — one member is a subject.", type: "input-group", group: "variant-calls", count: 2 },
            },
            {
                id: `/${a}/data/inputs/vcf/s1.vcf.gz`,
                metadata: { text: ANNOTATION_TEXT, type: "input", path: "data/inputs/vcf/s1.vcf.gz", group: "variant-calls", format: "vcf" },
            },
            { id: `/${a}/profile`, metadata: { text: "An early profile.", type: "profile" } },
            { id: `/${a}/entity/S1`, metadata: { text: "subject S1 — input data for this subject.", type: "input", entity: "S1", axis: "subject" } },
        ]);

        await moveToScope(sessionOf(a));

        expect(await moved(a)).toEqual({ moved: 5, droppedType: 2, unembedded: 0, refused: 0, superseded: 0, unprefixed: 0, foreign: 0, tableDropped: true });
        expect((await oldSearchTableExists(pool, a))._unsafeUnwrap()).toBe(false);
        expect(revoked.filter((reason) => reason === "file-index-move-done")).not.toHaveLength(0);

        const hits = await searchOf(a, "differential expression");
        expect(hits.find((hit) => hit.path === `/${a}/runs/r1/de/output/de.csv`)).toMatchObject({
            type: "output",
            description: DE_TEXT,
            runId: "r1",
            stepId: "de",
            dataType: "table",
            format: "csv",
        });
        expect(hits.find((hit) => hit.path === `/${a}/data/inputs/vcf/s1.vcf.gz`)).toMatchObject({ type: "input", description: ANNOTATION_TEXT });
        expect(hits.find((hit) => hit.pattern === "group/variant-calls")).toMatchObject({ type: "input-group", facts: { group: "variant-calls", count: 2 } });
        expect(hits.map((hit) => hit.type).sort()).toEqual(["input", "input-group", "output", "summary", "synthesis"]);

        // The embedded text is composed from the columns: the path, the facts, and the stored text, with no stand-in.
        expect(embedded).toContain(`runs/r1/de/output/de.csv | table | csv | ${DE_TEXT}`);
        expect(embedded).toContain("Variant calls — one member is a subject.");
    });

    it("moves nothing at a second start of the same analysis", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [{ id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } }]);
        await moveToScope(sessionOf(a));
        const first = await moved(a);
        const starts = authorized.filter((id) => id === a).length;

        // A table of the same name comes back, and the analysis is opened again.
        await oldTable(a, [{ id: `/${a}/runs/r2/de/output/late.csv`, metadata: { text: "A late row.", type: "output", path: "runs/r2/de/output/late.csv" } }]);
        await moveToScope(sessionOf(a));
        const again = await DBOS.startWorkflow(workflow, { workflowID: fileIndexMoveWorkflowId(a, 1) })({
            analysisId: a,
            projectId: "P",
            runSession: { ...sessionOf(a), provenance: { agentId: "t", callPath: ["t"] }, runFrame: { runId: "t" } },
        });

        expect(await again.getResult()).toEqual(first);
        expect(authorized.filter((id) => id === a)).toHaveLength(starts);
        expect(await oldRowCount(a)).toBe(1);
        expect((await searchOf(a, "late")).map((hit) => hit.path)).toEqual([`/${a}/runs/r1/de/output/de.csv`]);
    });

    it("leaves the rows of another analysis of the same old table for its own move, and counts a row that names no analysis", async () => {
        const a = rig.nextWorkflowId("an-");
        const twin = a.replaceAll("-", "_");
        expect(searchIndexName(twin)).toBe(searchIndexName(a));
        await oldTable(a, [
            { id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } },
            { id: `/${twin}/runs/r1/qc/output/qc.csv`, metadata: { text: "Quality of the reads.", type: "output", path: "runs/r1/qc/output/qc.csv" } },
            { id: "runs/r0/old/output/old.csv", metadata: { text: "A row of an early writer.", type: "output", path: "runs/r0/old/output/old.csv" } },
        ]);

        await moveToScope(sessionOf(a));

        expect(await moved(a)).toEqual({ moved: 2, droppedType: 0, unembedded: 0, refused: 0, superseded: 0, unprefixed: 1, foreign: 1, tableDropped: false });
        expect(logger.records.find((record) => record.level === "warn" && record.fields.analysisId === a)).toMatchObject({
            msg: "[file-index-move] the old index of the analysis moved with exceptions",
            fields: { unprefixed: 1, foreign: 1 },
        });
        expect(await oldRowCount(a)).toBe(1);
        expect((await searchOf(a, "x")).map((hit) => hit.path).sort()).toEqual([`/${a}/runs/r0/old/output/old.csv`, `/${a}/runs/r1/de/output/de.csv`]);

        await moveToScope(sessionOf(twin));

        expect(await moved(twin)).toEqual({
            moved: 1,
            droppedType: 0,
            unembedded: 0,
            refused: 0,
            superseded: 0,
            unprefixed: 0,
            foreign: 0,
            tableDropped: true,
        });
        expect((await oldSearchTableExists(pool, a))._unsafeUnwrap()).toBe(false);
        expect((await searchOf(twin, "quality")).map((hit) => hit.path)).toEqual([`/${twin}/runs/r1/qc/output/qc.csv`]);
    });

    it("keeps the row of a key that a writer wrote before the move, with its description, and counts the old row as superseded", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [
            { id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: "The text of an earlier release.", type: "output", path: "runs/r1/de/output/de.csv" } },
            { id: `/${a}/runs/r1/de/output/other.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/other.csv" } },
        ]);
        (
            await upsertFileIndexRows(pool, { kind: "analysis", analysisId: a, projectId: "P" }, [
                {
                    type: "output",
                    entry: "runs/r1/de/output/de.csv",
                    ownerKind: "run",
                    runId: "r1",
                    stepId: "de",
                    description: "The text of this release.",
                    embedding: [1, 0, 0],
                },
            ])
        )._unsafeUnwrap();

        await moveToScope(sessionOf(a));

        expect(await moved(a)).toEqual({ moved: 1, droppedType: 0, unembedded: 0, refused: 0, superseded: 1, unprefixed: 0, foreign: 0, tableDropped: true });
        const { rows } = await pool.query<{ entry: string; description: string }>(
            "SELECT entry, description FROM cortex_file_index WHERE analysis_id = $1 ORDER BY entry",
            [a],
        );
        expect(rows).toEqual([
            { entry: "runs/r1/de/output/de.csv", description: "The text of this release." },
            { entry: "runs/r1/de/output/other.csv", description: DE_TEXT },
        ]);
    });

    it("counts a row whose path is not a staged path as refused, and moves the other rows of its page", async () => {
        const a = rig.nextWorkflowId("an-");
        const unusual = `runs/r1/de/output/a${String.fromCodePoint(0x202e)}b.csv`;
        await oldTable(a, [
            { id: `/${a}/${unusual}`, metadata: { text: "An unusual name.", type: "output", path: unusual } },
            { id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } },
        ]);

        await moveToScope(sessionOf(a));

        expect(await moved(a)).toEqual({ moved: 1, droppedType: 0, unembedded: 0, refused: 1, superseded: 0, unprefixed: 0, foreign: 0, tableDropped: true });
        const { rows } = await pool.query<{ entry: string }>("SELECT entry FROM cortex_file_index WHERE analysis_id = $1", [a]);
        expect(rows).toEqual([{ entry: "runs/r1/de/output/de.csv" }]);
    });

    it("starts a new move at the next open after a move that failed, and the search finds the old file", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [{ id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } }]);
        await failedMove(a, 1);

        await moveToScope(sessionOf(a));

        expect(await DBOS.retrieveWorkflow<FileIndexMoveOutcome>(fileIndexMoveWorkflowId(a, 2)).getResult()).toMatchObject({ moved: 1, tableDropped: true });
        expect((await searchOf(a, "treated")).map((hit) => hit.path)).toEqual([`/${a}/runs/r1/de/output/de.csv`]);
    });

    it("starts no move after the last attempt failed", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [{ id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } }]);
        for (let attempt = 1; attempt <= FILE_INDEX_MOVE_ATTEMPTS; attempt += 1) await failedMove(a, attempt);
        const starts = authorized.filter((id) => id === a).length;

        await moveToScope(sessionOf(a));

        expect(authorized.filter((id) => id === a)).toHaveLength(starts);
        expect(await DBOS.getWorkflowStatus(fileIndexMoveWorkflowId(a, FILE_INDEX_MOVE_ATTEMPTS + 1))).toBeNull();
        expect(await oldRowCount(a)).toBe(1);
    });

    it("starts the move under the first attempt id that no workflow holds, also when an earlier id is gone", async () => {
        const a = rig.nextWorkflowId("an-");
        await oldTable(a, [{ id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } }]);
        const kept = deps;
        deps = undefined;
        try {
            const second = await DBOS.startWorkflow(workflow, { workflowID: fileIndexMoveWorkflowId(a, 2) })({
                analysisId: a,
                projectId: "P",
                runSession: { ...sessionOf(a), provenance: { agentId: "t", callPath: ["t"] }, runFrame: { runId: "t" } },
            });
            await expect(second.getResult()).rejects.toThrow("the deps are built before a move starts");
        } finally {
            deps = kept;
        }

        await moveToScope(sessionOf(a));

        expect(await DBOS.retrieveWorkflow<FileIndexMoveOutcome>(fileIndexMoveWorkflowId(a, 1)).getResult()).toMatchObject({ moved: 1, tableDropped: true });
    });

    it("moves the analysis to the project of the scope, and starts no move for an analysis with no old table", async () => {
        const a = rig.nextWorkflowId("an-");
        (
            await upsertFileIndexRows(pool, { kind: "analysis", analysisId: a, projectId: "P-earlier" }, [
                { type: "output", entry: "runs/r1/de/output/de.csv", embedding: [1, 0, 0] },
            ])
        )._unsafeUnwrap();

        await moveToScope(sessionOf(a, "P"));

        expect(await projectOf(a)).toBe("P");
        expect(await DBOS.getWorkflowStatus(fileIndexMoveWorkflowId(a, 1))).toBeNull();
        expect(authorized).not.toContain(a);
    });
});

describe("the move of the file index to a project that an embedder names", () => {
    /** The analyses whose rows a search of the project gives, for a reader of each analysis of the project. */
    async function ownersIn(projectId: string): Promise<string[]> {
        const hits = (
            await searchFileIndex(pool, {
                reach: { kind: "analysis", projectId, analysisId: `reader-of-${projectId}`, readable: { kind: "all" }, sourceIds: [] },
                vector: [1, 0, 0],
                text: "",
                limit: 50,
            })
        )._unsafeUnwrap().hits;
        return [...new Set(hits.flatMap((hit) => (hit.owner.kind === "analysis" ? [hit.owner.analysisId] : [])))];
    }

    it("moves the analysis at once: a search of the new project gives its rows, and a search of the old project gives none", async () => {
        const a = rig.nextWorkflowId("an-");
        const [before, after] = [rig.nextWorkflowId("p-"), rig.nextWorkflowId("p-")];
        (
            await upsertFileIndexRows(pool, { kind: "analysis", analysisId: a, projectId: before }, [
                { type: "output", entry: "runs/r1/de/output/de.csv", embedding: [1, 0, 0] },
                { type: "summary", entry: "runs/r1/de/output/summary.md", embedding: [1, 0, 0] },
            ])
        )._unsafeUnwrap();
        expect(await ownersIn(before)).toEqual([a]);

        const moved = await moveFileIndexToProject(pool, { analysisId: a, projectId: after });

        expect(moved._unsafeUnwrap()).toBe(true);
        expect(await ownersIn(after)).toEqual([a]);
        expect(await ownersIn(before)).toEqual([]);
        expect((await moveFileIndexToProject(pool, { analysisId: a, projectId: after }))._unsafeUnwrap()).toBe(false);
    });

    it("keeps the project of the embedder when the move of an old table that started under the old project writes its rows", async () => {
        const a = rig.nextWorkflowId("an-");
        const [before, after] = [rig.nextWorkflowId("p-"), rig.nextWorkflowId("p-")];
        await oldTable(a, [{ id: `/${a}/runs/r1/de/output/de.csv`, metadata: { text: DE_TEXT, type: "output", path: "runs/r1/de/output/de.csv" } }]);
        const scope = { kind: "analysis" as const, analysisId: a, projectId: before };
        const runSession = (
            await runAuthorizer.authorize({ auth: makeLocalAuth(), scope, provenance: { agentId: "test", callPath: ["test"] }, frame: { runId: "test" } })
        )._unsafeUnwrap();
        (await moveFileIndexToProject(pool, { analysisId: a, projectId: after }))._unsafeUnwrap();

        const outcome = await (
            await DBOS.startWorkflow(workflow, { workflowID: fileIndexMoveWorkflowId(a, 1) })({ analysisId: a, projectId: before, runSession })
        ).getResult();

        expect(outcome).toMatchObject({ moved: 1, tableDropped: true });
        expect(await projectOf(a)).toBe(after);
        expect(await ownersIn(after)).toEqual([a]);
        expect(await ownersIn(before)).toEqual([]);
    });

    it.each([
        ["an unsafe analysis id", (_a: string) => ({ analysisId: "../a", projectId: "p" }), "the analysisId of the scope is not a safe id"],
        ["an unsafe project id", (a: string) => ({ analysisId: a, projectId: "p/q" }), "the projectId of the scope is not a safe id"],
        ["the reserved analysis id", (_a: string) => ({ analysisId: "project", projectId: "p" }), "the id project is reserved for the project files"],
    ])("refuses %s as invalid, and moves no row", async (_label, moveOf, reason) => {
        const a = rig.nextWorkflowId("an-");
        const before = rig.nextWorkflowId("p-");
        (
            await upsertFileIndexRows(pool, { kind: "analysis", analysisId: a, projectId: before }, [{ type: "output", entry: "x.csv", embedding: [1, 0, 0] }])
        )._unsafeUnwrap();

        const refused = await moveFileIndexToProject(pool, moveOf(a));

        expect(refused._unsafeUnwrapErr()).toEqual({ kind: "invalid", reason });
        expect(await ownersIn(before)).toEqual([a]);
    });
});
