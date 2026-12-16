/**
 * `workspace_search` over the file index of the project, within the view of the session: the reach of the view, the
 * exact match first, the raw rows out by default, the ask of the port for the analyses of the hits, the drop of each
 * hit whose analysis the view does not name, the marker of a hit of another analysis, and the hit shape.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../../__tests__/setup/postgres.js";
import { createCapturingLogger, silentLogger } from "../../../__tests__/setup/logger.js";
import type { AgentSession, Scope } from "../../../auth/types.js";
import { presentFirst } from "../../../lib/present.js";
import type { EmbeddingProvider } from "../../../providers/types.js";
import { makeSession } from "../../../providers/__fixtures__/session.js";
import { moveFileIndexOfAnalysis, upsertFileIndexRows, type FileIndexOwner, type FileIndexRow } from "../../../state/file-index.js";
import type { ProjectView, ProjectViewAsk, ReadableSet, ViewSession } from "../../../workspace/project-view.js";
import { createReadAccess } from "../../../workspace/read-access.js";
import type { ToolContext } from "../../define-tool.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceSearchTool, type WorkspaceSearchHit, type WorkspaceSearchOpts } from "../workspace-search.js";

let pool: Pool;
let drop: () => Promise<void>;

beforeEach(async () => {
    ({ pool, drop } = await withSchema("workspace-search"));
    // The index rows of a source reference the profile row of the source.
    await pool.query("INSERT INTO cortex_source_profiles (source_id, status) VALUES ('src1', 'pending'), ('src2', 'pending')");
});

afterEach(async () => {
    await drop();
});

/** The analyses of each project, with their names, as the embedder holds them. */
const PROJECTS: Readonly<Record<string, Readonly<Record<string, string>>>> = {
    P: { A: "Own analysis", B: "Cohort ‮B", C: "Cohort C" },
    Q: { D: "Other project", E: "Moved into Q" },
};

/** The view that the port gives a test: the readable set, the listed siblings, and the sources. */
type ViewOf = { readonly readable: ReadableSet; readonly listed?: readonly string[]; readonly sources?: readonly string[]; readonly project?: boolean };

/**
 * The port of an embedder: it lists the siblings of the test, and it names each asked analysis of the project of the
 * session that the readable set holds. An analysis that left the project is never named.
 */
function portOf(viewOf: ViewOf, asks: ProjectViewAsk[] = []) {
    return (session: ViewSession, ask?: ProjectViewAsk): Promise<ProjectView> => {
        if (ask !== undefined) asks.push(ask);
        const scope = session.scope;
        if (scope.kind === "source") {
            return Promise.resolve({
                project: { sources: [{ sourceId: scope.sourceId, name: scope.sourceId, root: { hostPath: `/sources/${scope.sourceId}` } }] },
                siblings: [],
                readable: { kind: "only", analysisIds: [] },
            });
        }
        const analyses = PROJECTS[scope.projectId] ?? {};
        const holds = (id: string): boolean =>
            viewOf.readable.kind === "all"
                ? true
                : viewOf.readable.kind === "allExcept"
                  ? !viewOf.readable.analysisIds.includes(id)
                  : viewOf.readable.analysisIds.includes(id);
        const named = [...(viewOf.listed ?? []), ...(ask?.analysisIds ?? [])].filter(
            (id) => id !== scope.analysisId && analyses[id] !== undefined && holds(id),
        );
        return Promise.resolve({
            project:
                viewOf.project === false
                    ? undefined
                    : { sources: (viewOf.sources ?? []).map((sourceId) => ({ sourceId, name: sourceId, root: { hostPath: `/sources/${sourceId}` } })) },
            siblings: [...new Set(named)].map((analysisId) => ({ analysisId, name: analyses[analysisId] ?? analysisId })),
            readable: viewOf.readable,
        });
    };
}

/** The embedding of a text: the query and each row share one direction, thus the cosine rank is a tie that the exact match orders. */
const embedding: EmbeddingProvider = { dimensions: 3, embed: (texts) => okAsync(texts.map(() => [1, 0, 0])) };

function toolFor(viewOf: ViewOf, asks?: ProjectViewAsk[], opts?: WorkspaceSearchOpts) {
    const readAccess = createReadAccess({
        resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
        resolveProjectView: portOf(viewOf, asks),
        logger: silentLogger,
    });
    return createWorkspaceSearchTool(pool, embedding, readAccess, opts);
}

function contextOf(scope: Scope = { kind: "analysis", analysisId: "A", projectId: "P" }): ToolContext {
    const session: AgentSession = makeSession({ scope });
    return { ...makeToolContext().ctx, session };
}

async function search(
    viewOf: ViewOf,
    input: { query: string; includeRaw?: boolean; type?: FileIndexRow["type"]; limit?: number },
    scope?: Scope,
    asks?: ProjectViewAsk[],
    opts?: WorkspaceSearchOpts,
): Promise<WorkspaceSearchHit[]> {
    const tool = toolFor(viewOf, asks, opts);
    const result = await tool.execute({ limit: 8, ...input }, contextOf(scope));
    return result._unsafeUnwrap().results;
}

const analysis = (analysisId: string, projectId: string): FileIndexOwner => ({ kind: "analysis", analysisId, projectId });

function output(entry: string, more: Partial<FileIndexRow> = {}): FileIndexRow {
    return { type: "output", entry, ownerKind: "run", runId: "r1", stepId: "de", embedding: [1, 0, 0], ...more };
}

async function write(owner: FileIndexOwner, rows: readonly FileIndexRow[]): Promise<void> {
    (await upsertFileIndexRows(pool, owner, rows))._unsafeUnwrap();
}

const DE = "runs/r1/de/output/de.csv";

describe("workspace_search over the view of the session", () => {
    it("finds the output of another analysis of the project, with its canonical path and the marker of that analysis", async () => {
        await write(analysis("B", "P"), [output(DE, { description: "Differential expression of treated against control" })]);
        const asks: ProjectViewAsk[] = [];

        const hits = await search({ readable: { kind: "all" } }, { query: "differential expression" }, undefined, asks);

        expect(hits).toHaveLength(1);
        // B is not listed, thus the search asks the port for it, and the name of the marker is cleaned.
        expect(presentFirst(hits)).toMatchObject({ path: `/B/${DE}`, fromAnalysis: { analysisId: "B", name: "Cohort B" } });
        expect(asks).toEqual([{ analysisIds: ["B"] }]);
    });

    it("gives the free text of a hit with no control or bidi character", async () => {
        await write(analysis("B", "P"), [
            output(DE, { description: "Treated\u202e against\u0007 control\u2028", bundleTitle: "DE\u2066 results", stepTitle: "Step\u0000 one" }),
        ]);

        const hit = presentFirst(await search({ readable: { kind: "all" } }, { query: "treated" }));

        expect(hit).toMatchObject({ description: "Treated against control", bundleTitle: "DE results", stepTitle: "Step one" });
    });

    it("gives an own hit no marker, and no hit holds the embedded text, the column names, or the embedding", async () => {
        await write(analysis("A", "P"), [
            output(DE, {
                stepTitle: "Differential expression",
                bundleTitle: "DE results",
                description: "Differential expression of treated against control",
                dataType: "table",
                format: "csv",
                sizeBytes: 2048,
                columns: ["gene", "log2FoldChange", "padj"],
            }),
        ]);

        const hit = presentFirst(await search({ readable: { kind: "all" } }, { query: "treated" }));

        const { score, ...facts } = hit;
        expect(score).toBeCloseTo(1);
        expect(facts).toEqual({
            path: `/A/${DE}`,
            type: "output",
            match: "semantic",
            description: "Differential expression of treated against control",
            bundleTitle: "DE results",
            runId: "r1",
            stepId: "de",
            stepTitle: "Differential expression",
            sizeBytes: 2048,
            dataType: "table",
            format: "csv",
        });
        expect(hit.fromAnalysis).toBeUndefined();
        const json = JSON.stringify(hit);
        expect(json).not.toContain("log2FoldChange");
        expect(json).not.toContain(" | ");
        expect(json).not.toContain("embedding");
    });

    it("does not reach an analysis that the readable set leaves out", async () => {
        await write(analysis("C", "P"), [output(DE)]);

        expect(await search({ readable: { kind: "allExcept", analysisIds: ["C"] } }, { query: "de" })).toEqual([]);
    });

    it("does not reach an analysis of another project", async () => {
        await write(analysis("D", "Q"), [output(DE)]);

        expect(await search({ readable: { kind: "all" } }, { query: "de" })).toEqual([]);
    });

    it("drops a hit of an analysis that the port does not name after the ask, for example an analysis that left the project", async () => {
        // The record of E still names P: no host opened E since the embedder moved it to Q.
        await write(analysis("E", "P"), [output(DE)]);
        await write(analysis("B", "P"), [output(DE)]);
        const asks: ProjectViewAsk[] = [];

        const hits = await search({ readable: { kind: "all" } }, { query: "de" }, undefined, asks);

        expect(hits.map((hit) => hit.path)).toEqual([`/B/${DE}`]);
        expect(asks).toHaveLength(1);
        expect([...presentFirst(asks).analysisIds].sort()).toEqual(["B", "E"]);
    });

    it("gives no hit of a moved analysis in its old project, and gives its rows in its new project", async () => {
        await write(analysis("E", "P"), [output(DE)]);
        (await moveFileIndexOfAnalysis(pool, "E", "Q"))._unsafeUnwrap();

        expect(await search({ readable: { kind: "all" } }, { query: "de" })).toEqual([]);
        const inQ = await search({ readable: { kind: "all" } }, { query: "de" }, { kind: "analysis", analysisId: "D", projectId: "Q" });
        expect(inQ).toMatchObject([{ path: `/E/${DE}`, fromAnalysis: { analysisId: "E", name: "Moved into Q" } }]);
    });

    it("keeps a moved analysis in its new project when a writer that started in the old project writes its rows", async () => {
        await write(analysis("E", "P"), [output(DE)]);
        (await moveFileIndexOfAnalysis(pool, "E", "Q"))._unsafeUnwrap();
        await write(analysis("E", "P"), [output("runs/r1/de/output/late.csv")]);

        expect(await search({ readable: { kind: "all" } }, { query: "de" })).toEqual([]);
        const inQ = await search({ readable: { kind: "all" } }, { query: "de" }, { kind: "analysis", analysisId: "D", projectId: "Q" });
        expect(inQ.map((hit) => hit.path).sort()).toEqual([`/E/${DE}`, "/E/runs/r1/de/output/late.csv"]);
    });

    it("finds the profile rows and the files of the sources of the view", async () => {
        await write({ kind: "source", sourceId: "src1" }, [
            {
                type: "input-group",
                entry: "group/raw-fastq",
                description: "Raw reads, one file for each sample",
                details: { count: 4, pathPattern: "raw/{sample}.fastq" },
                embedding: [1, 0, 0],
            },
            { type: "input", entry: "raw/s1.fastq", format: "fastq", embedding: [1, 0, 0] },
        ]);

        const hits = await search({ readable: { kind: "only", analysisIds: [] }, sources: ["src1"] }, { query: "raw reads" });

        expect(hits.find((hit) => hit.pattern !== undefined)).toMatchObject({
            pattern: "group/raw-fastq",
            sourceId: "src1",
            description: "Raw reads, one file for each sample",
            facts: { count: 4, pathPattern: "raw/{sample}.fastq" },
        });
        expect(hits.find((hit) => hit.path !== undefined)).toMatchObject({ path: "/project/src1/raw/s1.fastq", format: "fastq" });
        expect(hits.every((hit) => hit.fromAnalysis === undefined)).toBe(true);
    });

    it("reads the rows of its source only in a session of a source scope", async () => {
        await write({ kind: "source", sourceId: "src1" }, [{ type: "input", entry: "raw/s1.fastq", embedding: [1, 0, 0] }]);
        await write({ kind: "source", sourceId: "src2" }, [{ type: "input", entry: "raw/s2.fastq", embedding: [1, 0, 0] }]);
        await write(analysis("A", "P"), [output(DE)]);

        const hits = await search({ readable: { kind: "all" } }, { query: "fastq" }, { kind: "source", sourceId: "src1" });

        expect(hits.map((hit) => hit.path)).toEqual(["/project/src1/raw/s1.fastq"]);
    });

    it("gives the table with a column equal to the query first, with the match kind column", async () => {
        await write(analysis("A", "P"), [
            output("runs/r1/de/output/notes.txt", { description: "padj is discussed here" }),
            output(DE, { columns: ["gene", "padj"] }),
        ]);

        const hits = await search({ readable: { kind: "all" } }, { query: "padj" });

        expect(presentFirst(hits)).toMatchObject({ path: `/A/${DE}`, match: "column" });
    });

    it("matches the column name of a query that the model wraps in spaces", async () => {
        await write(analysis("A", "P"), [output("runs/r1/de/output/notes.txt"), output(DE, { columns: ["gene", "padj"] })]);
        const tool = toolFor({ readable: { kind: "all" } });

        const hits = (await tool.execute(tool.inputSchema.parse({ query: " padj\n", limit: 8 }), contextOf()))._unsafeUnwrap().results;

        expect(presentFirst(hits)).toMatchObject({ path: `/A/${DE}`, match: "column" });
    });

    it("leaves out a raw file unless the call asks for raw files", async () => {
        await write(analysis("A", "P"), [output("runs/r1/de/logs/run.log", { tier: "raw" }), output(DE)]);

        expect((await search({ readable: { kind: "all" } }, { query: "run log" })).map((hit) => hit.path)).toEqual([`/A/${DE}`]);
        const withRaw = await search({ readable: { kind: "all" } }, { query: "run log", includeRaw: true });
        expect(withRaw.map((hit) => hit.path)).toContain("/A/runs/r1/de/logs/run.log");
    });

    it("drops a hit under the hidden directory of an analysis", async () => {
        await write(analysis("A", "P"), [output(".sandbox/exec-records/x.json"), output(DE)]);

        expect((await search({ readable: { kind: "all" } }, { query: "x" })).map((hit) => hit.path)).toEqual([`/A/${DE}`]);
    });
});

describe("workspace_search past the bound of the rows that one search ranks", () => {
    async function writeRanked(): Promise<void> {
        await write(analysis("A", "P"), [output(DE), output("runs/r1/de/output/b.csv")]);
        await write(analysis("B", "P"), [output(DE)]);
    }

    it("gives its hits, and logs one warning with the count of the rows, the project, and the analysis", async () => {
        await writeRanked();
        const logger = createCapturingLogger();

        const hits = await search({ readable: { kind: "all" } }, { query: "de", limit: 1 }, undefined, undefined, { logger, rowBound: 2 });

        expect(hits).toHaveLength(1);
        expect(logger.records).toEqual([
            {
                level: "warn",
                msg: "[workspace-search] a search ranks more rows than the bound of 2",
                fields: { rows: 3, projectId: "P", analysisId: "A" },
            },
        ]);
    });

    it("logs nothing when the search ranks no more rows than the bound", async () => {
        await writeRanked();
        const logger = createCapturingLogger();

        const hits = await search({ readable: { kind: "all" } }, { query: "de" }, undefined, undefined, { logger, rowBound: 3 });

        expect(hits).toHaveLength(3);
        expect(logger.records).toEqual([]);
    });
});
