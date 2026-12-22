/**
 * workspace_search: the search over the file index of the project, within the view of the session.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): the pool, the `EmbeddingProvider`, and the
 * `ReadAccess` are captured at construction; `execute` closes over them — no ambient lookups, no global pool accessor.
 *
 * An analysis session reads its own rows, the rows of each other analysis of its project, and the rows of the index
 * roots of its view. An index root session reads the rows of its index root. `ReadAccess` decides each hit with no byte
 * read: it asks the port for the analyses of the hits that the list of the view does not name, it drops each hit whose
 * analysis the view does not name, and it gives the marker of a hit of another analysis.
 */

import { ok, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { LogFields, Logger } from "../../lib/logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import {
    FILE_INDEX_SEARCH_BOUND,
    FILE_INDEX_TYPES,
    searchFileIndex,
    type FileIndexHit,
    type FileIndexMatch,
    type FileIndexReach,
    type FileIndexType,
} from "../../state/file-index.js";
import type { ProjectViewFailure } from "../../workspace/project-view.js";
import { PROJECT_ROOT, type FromAnalysis, type ReadAccess, type ReadTarget } from "../../workspace/read-access.js";
import { defineTool, type Tool } from "../define-tool.js";
import { downloadSourcesOf, projectFileOf } from "./download-sources.js";

/** The types whose rows describe a pattern over many files, never one file. */
const PATTERN_TYPES: ReadonlySet<FileIndexType> = new Set(["input-group", "input-dimension", "input-kind"]);

/** One hit as the agent reads it: the facts of a row, never its embedded text. */
export type WorkspaceSearchHit = {
    /** The path that the read tools take. Absent on a pattern. */
    readonly path?: string;
    /** The key of a pattern over many files, with the analysis or the index root of its profile. */
    readonly pattern?: string;
    readonly analysisId?: string;
    readonly indexRootId?: string;
    readonly type: FileIndexType;
    readonly match: FileIndexMatch;
    readonly score: number;
    readonly description: string;
    readonly bundleTitle?: string;
    readonly runId?: string;
    readonly stepId?: string;
    readonly stepTitle?: string;
    readonly sizeBytes?: number;
    readonly dataType?: string;
    readonly format?: string;
    /** Where a downloaded file came from. */
    readonly source?: string;
    /** Present on a hit of another analysis. */
    readonly fromAnalysis?: FromAnalysis;
    /** The facts of a pattern: its count, its path pattern, its slots. */
    readonly facts?: Readonly<Record<string, unknown>>;
};

/** A hit that the view holds, with its decision. */
type DecidedHit = { readonly hit: FileIndexHit; readonly decided: ReadTarget };

type WorkspaceSearchOutput = { results: WorkspaceSearchHit[] };

const WorkspaceSearchInputSchema = z.object({
    query: z.string().trim().min(1).describe("What to search for: what the data is, in natural language, or a part of a path, or a column name"),
    type: z
        .enum(FILE_INDEX_TYPES)
        .optional()
        .describe(
            'Restrict results to one entry type: "input-group" (a group of input files that the profiler declared, with its count, display pattern, and slots), ' +
                '"input-dimension" (something that varies across the dataset, with its observations), "input" (one input file that the profiler annotated), ' +
                '"output" (a file that a step produced), "summary" (the summary of a step), "synthesis" (the synthesis of a run), and "input-kind" (a repeating set, on an older profile).',
        ),
    includeRaw: z
        .boolean()
        .optional()
        .describe("Also give raw files, for example logs and serialized objects. The search leaves them out unless you set this."),
    limit: z.number().int().min(1).max(50).default(8).describe("Maximum number of results to return"),
});

/** The rows that the view of a session holds. */
function reachOf(readAccess: ReadAccess, session: AgentSession): ResultAsync<FileIndexReach, ProjectViewFailure> {
    const scope = session.scope;
    if (scope.kind === "index_root") return okAsync({ kind: "index_root", indexRootId: scope.indexRootId });
    return readAccess.view(session).map((view) => ({
        kind: "analysis",
        projectId: scope.projectId,
        analysisId: scope.analysisId,
        indexRootIds: view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
    }));
}

/** The owner of the rows of a reach, as the fields of a log record. */
function reachFields(reach: FileIndexReach): LogFields {
    return reach.kind === "index_root" ? { indexRootId: reach.indexRootId } : { projectId: reach.projectId, analysisId: reach.analysisId };
}

/** The path that decides a hit: the file of a row, or the root of the owner of a pattern. */
function decidedPathOf(hit: FileIndexHit): string {
    const root = hit.owner.kind === "analysis" ? `/${hit.owner.analysisId}` : `${PROJECT_ROOT}/${hit.owner.indexRootId}`;
    return PATTERN_TYPES.has(hit.type) ? root : `${root}/${hit.entry}`;
}

function hitView({ hit, decided }: DecidedHit, source: string | undefined): WorkspaceSearchHit {
    const pattern = PATTERN_TYPES.has(hit.type);
    const place: Pick<WorkspaceSearchHit, "path" | "pattern" | "analysisId" | "indexRootId"> = !pattern
        ? { path: decided.canonical }
        : hit.owner.kind === "analysis"
          ? { pattern: hit.entry, analysisId: hit.owner.analysisId }
          : { pattern: hit.entry, indexRootId: hit.owner.indexRootId };
    return {
        ...place,
        type: hit.type,
        match: hit.match,
        score: hit.score,
        description: hit.description,
        bundleTitle: hit.bundleTitle ?? undefined,
        runId: hit.runId ?? undefined,
        stepId: hit.stepId ?? undefined,
        stepTitle: hit.stepTitle ?? undefined,
        sizeBytes: hit.sizeBytes ?? undefined,
        dataType: hit.dataType ?? undefined,
        format: hit.format ?? undefined,
        source,
        fromAnalysis: decided.fromAnalysis,
        facts: pattern ? (hit.details ?? undefined) : undefined,
    };
}

export type WorkspaceSearchOpts = {
    readonly logger?: Logger;
    /**
     * The most rows that one search ranks with no warning. Absent: {@link FILE_INDEX_SEARCH_BOUND}, the bound of the spec.
     * No embedder sets it: a test sets a small bound to cross it with a few rows.
     */
    readonly rowBound?: number;
};

export function createWorkspaceSearchTool(
    pool: Querier,
    embedding: EmbeddingProvider,
    readAccess: ReadAccess,
    opts: WorkspaceSearchOpts = {},
): Tool<z.infer<typeof WorkspaceSearchInputSchema>, WorkspaceSearchOutput> {
    const logger = (opts.logger ?? createNoopLogger()).named("workspace-search");
    const rowBound = opts.rowBound ?? FILE_INDEX_SEARCH_BOUND;
    const viewsOf = async (hits: readonly DecidedHit[]): Promise<WorkspaceSearchHit[]> => {
        const sources = await downloadSourcesOf(
            pool,
            hits.map(({ hit, decided }) => (PATTERN_TYPES.has(hit.type) ? undefined : projectFileOf(decided))),
        );
        return hits.map((decidedHit, index) => hitView(decidedHit, sources[index]));
    };
    return defineTool({
        id: "workspace_search",
        concurrent: true,
        description:
            "Search the files that you can read: the files of this analysis, the outputs of the other analyses of the project, and the project files. " +
            "A query that is a part of a path (`match`: `path`) or a column name of a table (`match`: `column`) comes first, then the nearest entries by meaning (`match`: `semantic`), up to `limit`. " +
            "Each hit gives the facts of a file: its description, type, size, and the run and step that made it; read the file separately to see its contents. " +
            "`score` is the cosine similarity, and a low score on a semantic hit is a weak match, not a hit. An empty result means that nothing of that type is indexed yet. " +
            "A hit with `fromAnalysis` is an output of another analysis, and `source` names where a downloaded file came from. Raw files are left out unless you set `includeRaw`. " +
            "A hit with a `path` is a file. A hit without one is a pattern over many files (a group, a dimension): use its facts, then list the tree for its members. " +
            "Most input files have no entry of their own: find them through their group and the listing tools.",
        inputSchema: WorkspaceSearchInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: ({ query, type }) => (type === undefined ? query : `${query} (${type})`),
        execute: async ({ query, type, includeRaw, limit }, ctx) => {
            const [vector] = unwrapOrThrow(await embedding.embed([query], ctx.session));
            if (!vector) return ok({ results: [] });

            const reach = unwrapOrThrow(await reachOf(readAccess, ctx.session));
            const ownAnalysisId = reach.kind === "analysis" ? reach.analysisId : undefined;
            const types = type === undefined ? undefined : [type];
            const first = unwrapOrThrow(await searchFileIndex(pool, { reach, vector, text: query, limit, includeRaw, types }));
            if (first.ranked > rowBound) {
                logger.warn(`a search ranks more rows than the bound of ${rowBound}`, { rows: first.ranked, ...reachFields(reach) });
            }
            const firstDecisions = unwrapOrThrow(await readAccess.allows(ctx.session, first.hits.map(decidedPathOf)));
            const firstResults: DecidedHit[] = [];
            const unavailableSiblings = new Set<string>();
            for (let index = 0; index < first.hits.length; index++) {
                const hit = first.hits[index];
                const decided = firstDecisions[index];
                if (hit === undefined) continue;
                if (decided?.kind === "ok") {
                    firstResults.push({ hit, decided });
                } else if (
                    decided?.kind === "out_of_scope" &&
                    hit.owner.kind === "analysis" &&
                    hit.owner.analysisId !== ownAnalysisId &&
                    !hit.entry.startsWith(".")
                ) {
                    unavailableSiblings.add(hit.owner.analysisId);
                }
            }
            if (firstResults.length === first.hits.length || first.hits.length < limit || unavailableSiblings.size === 0) {
                return ok({ results: await viewsOf(firstResults) });
            }
            // At most one refill excluding unavailable sibling analyses so a single search stays bounded to two queries.
            const refilled = unwrapOrThrow(
                await searchFileIndex(pool, { reach, vector, text: query, limit, includeRaw, types, excludeAnalysisIds: [...unavailableSiblings] }),
            );
            const refilledDecisions = unwrapOrThrow(await readAccess.allows(ctx.session, refilled.hits.map(decidedPathOf)));
            const refilledResults = refilled.hits.flatMap((hit, index): DecidedHit[] => {
                const decided = refilledDecisions[index];
                return decided?.kind === "ok" ? [{ hit, decided }] : [];
            });
            return ok({ results: await viewsOf(refilledResults) });
        },
    });
}
