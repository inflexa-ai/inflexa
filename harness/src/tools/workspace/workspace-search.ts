/**
 * workspace_search: the search over the files of the project and the notes on them, within the view of the session.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): the pool, the `EmbeddingProvider`, and the
 * `ReadAccess` are captured at construction; `execute` closes over them — no ambient lookups, no global pool accessor.
 *
 * An analysis session reads its own files, the files of each other analysis of its project, and the files of the index
 * roots of its view. An index root session reads its index root. `ReadAccess` decides each hit with no byte read: it
 * asks the port for the analyses of the hits that the list of the view does not name, it drops each hit whose analysis
 * the view does not name, and it gives the marker of a hit of another analysis.
 */

import { ok, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { AgentSession } from "../../auth/types.js";
import type { DataProfileVariationPlace } from "../../contracts/data-profile.js";
import type { FileKind } from "../../contracts/file-notes.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import type { LogFields, Logger } from "../../lib/logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import {
    FILE_HIT_TYPES,
    FILE_SEARCH_BOUND,
    searchFiles,
    type FileHit,
    type FileHitMatch,
    type FileHitType,
    type FileSearchReach,
    type OutputPlace,
} from "../../state/file-search.js";
import type { DatasetKind } from "../../state/items.js";
import type { ProjectViewFailure } from "../../workspace/project-view.js";
import { PROJECT_ROOT, type FromAnalysis, type ReadAccess, type ReadTarget } from "../../workspace/read-access.js";
import { defineTool, type Tool } from "../define-tool.js";
import { downloadSourcesOf, projectFileOf } from "./download-sources.js";

/** The facts of a hit that stands for more than one file. */
export type WorkspaceSearchFacts =
    | { readonly name: string; readonly pathPattern: string; readonly count: number }
    | { readonly name: string; readonly seenIn: readonly DataProfileVariationPlace[] }
    | { readonly dataset: DatasetKind; readonly count: number };

/** One hit as the agent reads it: the facts of a file and the words of a note, never the embedded text. */
export type WorkspaceSearchHit = {
    /** The path that the read tools take. Absent on a pattern. */
    readonly path?: string;
    /** The key of a pattern over many files, with the analysis or the index root that has it. */
    readonly pattern?: string;
    readonly analysisId?: string;
    readonly indexRootId?: string;
    readonly type: FileHitType;
    readonly match: FileHitMatch;
    /** Absent on a hit with no embedding to compare. */
    readonly score?: number;
    readonly description: string;
    /** Present when the description speaks for the group of the file, not for the file alone. */
    readonly descriptionOf?: "group";
    /** On a column match of a group: the one file whose header was read. */
    readonly columnsReadFrom?: string;
    readonly runId?: string;
    readonly stepId?: string;
    readonly stepTitle?: string;
    readonly sizeBytes?: number;
    readonly dataType?: FileKind;
    readonly format?: string;
    /** Where a downloaded file came from. */
    readonly source?: string;
    /** Present on a hit of another analysis. */
    readonly fromAnalysis?: FromAnalysis;
    readonly facts?: WorkspaceSearchFacts;
};

/** A hit that the view holds, with its decision. */
type DecidedHit = { readonly hit: FileHit; readonly decided: ReadTarget };

/** `note` tells an agent that a part of the search did not run. */
type WorkspaceSearchOutput = { results: WorkspaceSearchHit[]; note?: string };

const NO_MEANING = "The search by meaning failed. These are only the files whose path or column name matches the query.";

const WorkspaceSearchInputSchema = z.object({
    query: z.string().trim().min(1).describe("What to search for: what the data is, in natural language, or a part of a path, or a column name"),
    type: z
        .enum(FILE_HIT_TYPES)
        .optional()
        .describe(
            'Restrict results to one type: "project-file-group" (a group of files of the project, with its count, its path pattern, and what varies in the names), ' +
                '"dimension" (something that varies across the data, with each column or file name that shows it), "project-file" (one file of the project), ' +
                '"output" (a file that a step or a chat produced), "output-group" (equal files that a step produced), "summary" (the summary of a step), and "synthesis" (the synthesis of a run).',
        ),
    limit: z.number().int().min(1).max(50).default(8).describe("Maximum number of results to return"),
});

/** The files that the view of a session holds. */
function reachOf(readAccess: ReadAccess, session: AgentSession): ResultAsync<FileSearchReach, ProjectViewFailure> {
    const scope = session.scope;
    if (scope.kind === "index_root") return okAsync({ kind: "index_root", indexRootId: scope.indexRootId });
    return readAccess.view(session).map((view) => ({
        kind: "analysis",
        projectId: scope.projectId,
        analysisId: scope.analysisId,
        indexRootIds: view.project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
        outputs: [{ analysisId: scope.analysisId, output: view.output }, ...view.siblings].flatMap(({ analysisId, output }) =>
            output === null ? [] : [{ analysisId, ...output }],
        ),
    }));
}

/** The owner of the files of a reach, as the fields of a log record. */
function reachFields(reach: FileSearchReach): LogFields {
    return reach.kind === "index_root" ? { indexRootId: reach.indexRootId } : { projectId: reach.projectId, analysisId: reach.analysisId };
}

function rootOf(hit: FileHit): string {
    return hit.owner.kind === "analysis" ? `/${hit.owner.analysisId}` : `${PROJECT_ROOT}/${hit.owner.indexRootId}`;
}

/** A hit of a group or of a dimension stands for many files, thus it has no path. */
function isPattern(hit: FileHit): boolean {
    return hit.facts !== null;
}

/** The path that decides a hit: its file, or the root of the owner of a pattern. */
function decidedPathOf(hit: FileHit): string {
    return isPattern(hit) ? rootOf(hit) : `${rootOf(hit)}/${hit.entry}`;
}

/** The output places of the other analyses that the first search did not know. */
function newPlacesOf(hits: readonly DecidedHit[], known: readonly OutputPlace[]): OutputPlace[] {
    const seen = new Set(known.map((place) => place.analysisId));
    return hits.flatMap(({ hit, decided }) => {
        if (hit.owner.kind !== "analysis" || decided.output === undefined || seen.has(hit.owner.analysisId)) return [];
        seen.add(hit.owner.analysisId);
        return [{ analysisId: hit.owner.analysisId, ...decided.output }];
    });
}

/** Whether a hit is a file of a drive in one of the places, thus possibly the copy of an output that a hit gives too. */
function isInPlace(hit: FileHit, places: readonly OutputPlace[]): boolean {
    const { owner, entry } = hit;
    if (owner.kind !== "index_root" || isPattern(hit)) return false;
    return places.some((place) => place.indexRootId === owner.indexRootId && (place.folder === "" || entry.startsWith(`${place.folder}/`)));
}

function factsOf({ facts, shape }: FileHit): WorkspaceSearchFacts | undefined {
    if (facts === null) return shape?.kind === "dataset" ? { dataset: shape.dataset, count: shape.members } : undefined;
    return facts.kind === "group" ? { name: facts.name, pathPattern: facts.pattern, count: facts.files } : { name: facts.name, seenIn: facts.seenIn };
}

function hitView({ hit, decided }: DecidedHit, source: string | undefined): WorkspaceSearchHit {
    const place: Pick<WorkspaceSearchHit, "path" | "pattern" | "analysisId" | "indexRootId"> = !isPattern(hit)
        ? { path: decided.canonical }
        : hit.owner.kind === "analysis"
          ? { pattern: hit.entry, analysisId: hit.owner.analysisId }
          : { pattern: hit.entry, indexRootId: hit.owner.indexRootId };
    return {
        ...place,
        type: hit.type,
        match: hit.match,
        score: hit.score ?? undefined,
        description: hit.words,
        descriptionOf: hit.descriptionOf === "group" && !isPattern(hit) ? "group" : undefined,
        columnsReadFrom: hit.headerPath === null ? undefined : `${rootOf(hit)}/${hit.headerPath}`,
        runId: hit.origin.runId ?? undefined,
        stepId: hit.origin.stepId ?? undefined,
        stepTitle: hit.origin.stepTitle ?? undefined,
        sizeBytes: hit.sizeBytes ?? undefined,
        dataType: hit.kind ?? undefined,
        format: hit.format ?? undefined,
        source,
        fromAnalysis: decided.fromAnalysis,
        facts: factsOf(hit),
    };
}

export type WorkspaceSearchOpts = {
    readonly logger?: Logger;
    /**
     * The most files that one search reads with no warning. Absent: {@link FILE_SEARCH_BOUND}, the bound of the spec.
     * No embedder sets it: a test sets a small bound to cross it with a few files.
     */
    readonly itemBound?: number;
};

export function createWorkspaceSearchTool(
    pool: Querier,
    embedding: EmbeddingProvider,
    readAccess: ReadAccess,
    opts: WorkspaceSearchOpts = {},
): Tool<z.infer<typeof WorkspaceSearchInputSchema>, WorkspaceSearchOutput> {
    const logger = (opts.logger ?? createNoopLogger()).named("workspace-search");
    const itemBound = opts.itemBound ?? FILE_SEARCH_BOUND;
    const viewsOf = async (hits: readonly DecidedHit[]): Promise<WorkspaceSearchHit[]> => {
        const sources = await downloadSourcesOf(
            pool,
            hits.map(({ hit, decided }) => (hit.version === null ? undefined : projectFileOf(decided, hit.version))),
        );
        return hits.map((decidedHit, index) => hitView(decidedHit, sources[index]));
    };
    return defineTool({
        id: "workspace_search",
        concurrent: true,
        description:
            "Search the files that you can read: the files of this analysis, the outputs of the other analyses of the project, and the project files. " +
            "A column name of a table (`match`: `column`) or a query that is a part of a path (`match`: `path`) comes first, then the nearest notes by meaning (`match`: `semantic`), up to `limit`. " +
            "Each hit gives the facts of a file: its description, type, size, and the run and step that made it; read the file separately to see its contents. " +
            "`score` is the cosine similarity, and a low score on a semantic hit is a weak match, not a hit. " +
            "A hit with `fromAnalysis` is an output of another analysis, and `source` names where a downloaded file came from. " +
            "A hit with a `path` is a file, or a dataset of many files when `facts` names a `dataset`. A hit without one is a pattern over many files (a group, a dimension): use its facts, then list the tree for its members. " +
            "`descriptionOf`: `group` means that the description speaks for all files of the group of this file. " +
            "`columnsReadFrom` names the one file of a group whose header was read: open another file of the group before you rely on its columns. " +
            "Most files have no description of their own: find them by a part of the path, by a column name, or through their group.",
        inputSchema: WorkspaceSearchInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: ({ query, type }) => (type === undefined ? query : `${query} (${type})`),
        execute: async ({ query, type, limit }, ctx) => {
            const embedded = await embedding.embed([query], ctx.session);
            const vector = embedded.isOk() ? (embedded.value[0] ?? null) : null;
            if (vector === null) logger.warn("the query has no embedding", { reason: embedded.isErr() ? embedded.error.message : "no vector" });
            const outputOf = async (hits: readonly DecidedHit[]): Promise<WorkspaceSearchOutput> => {
                const results = await viewsOf(hits);
                return vector === null ? { results, note: NO_MEANING } : { results };
            };

            const reach = unwrapOrThrow(await reachOf(readAccess, ctx.session));
            const search = { vector, text: query, limit, types: type === undefined ? undefined : [type] };
            const first = unwrapOrThrow(await searchFiles(pool, { reach, ...search }));
            if (first.items > itemBound) {
                logger.warn(`a search reads more files than the bound of ${itemBound}`, { items: first.items, ...reachFields(reach) });
            }
            const decide = async (hits: readonly FileHit[]): Promise<{ readonly held: DecidedHit[]; readonly dropped: FileHit[] }> => {
                const decisions = unwrapOrThrow(await readAccess.allows(ctx.session, hits.map(decidedPathOf)));
                const held: DecidedHit[] = [];
                const dropped: FileHit[] = [];
                for (const [index, hit] of hits.entries()) {
                    const decided = decisions[index];
                    if (decided?.kind === "ok") held.push({ hit, decided });
                    else dropped.push(hit);
                }
                return { held, dropped };
            };
            const { held, dropped } = await decide(first.hits);
            if (reach.kind === "index_root") return ok(await outputOf(held));

            // A second search, and no third, for two facts that only the decision of the hits gives: an analysis that the
            // session cannot read takes no place of a hit, and the copy of an output in a drive is no second hit.
            const unreadable = new Set(
                dropped.flatMap((hit) =>
                    hit.owner.kind === "analysis" && hit.owner.analysisId !== reach.analysisId && !hit.entry.startsWith(".") ? [hit.owner.analysisId] : [],
                ),
            );
            const places = newPlacesOf(held, reach.outputs);
            const isShort = unreadable.size > 0 && first.hits.length === limit;
            if (!isShort && !first.hits.some((hit) => isInPlace(hit, places))) return ok(await outputOf(held));
            const second = unwrapOrThrow(
                await searchFiles(pool, { reach: { ...reach, outputs: [...reach.outputs, ...places] }, ...search, excludeAnalysisIds: [...unreadable] }),
            );
            return ok(await outputOf((await decide(second.hits)).held));
        },
    });
}
