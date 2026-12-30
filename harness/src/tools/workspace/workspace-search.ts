/**
 * workspace_search: the search over the files of the project and the notes on them, within the view of the session.
 *
 * Dependency-bearing factory (see the harness-durable-runtime spec): the pool, the `EmbeddingProvider`, and the
 * `ReadAccess` are captured at construction; `execute` closes over them — no ambient lookups, no global pool accessor.
 *
 * `searchReadableFiles` holds the reach and the access decision of each hit. The tool embeds the query and gives the hits
 * in the form that a model reads.
 */

import { ok } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../../contracts/data-profile.js";
import type { FileKind } from "../../contracts/file-notes.js";
import type { EmbeddingProvider } from "../../providers/types.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { Querier } from "../../state/db.js";
import { FILE_HIT_TYPES, type FileHit, type FileHitType, type FilePlace } from "../../state/file-search.js";
import type { DatasetKind } from "../../state/file-rows.js";
import {
    isPattern,
    rootOf,
    searchReadableFiles,
    type NamesOnlyIndexRoot,
    type ReadableFileHit,
    type ReadableFileSearchDeps,
    type UnreadIndexRoot,
} from "../../workspace/file-search.js";
import { withAnalysisId, type FromAnalysis, type ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool } from "../define-tool.js";
import { downloadFactsOf, projectFileOf, type DownloadFact } from "./download-sources.js";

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
    /** Where each word of the query is. Absent on a hit by meaning. */
    readonly why?: readonly { readonly word: string; readonly place: FilePlace; readonly text: string }[];
    /** ISO 8601. Absent on a pattern. */
    readonly fileTime?: string;
    /** Absent on a hit with no embedding to compare. */
    readonly score?: number;
    readonly description: string;
    /** Present when the description speaks for the group of the file, not for the file alone. */
    readonly descriptionOf?: "group";
    /** On a group with a word in a column: the one file whose header was read. */
    readonly columnsReadFrom?: string;
    readonly runId?: string;
    readonly stepId?: string;
    readonly stepTitle?: string;
    readonly sizeBytes?: number;
    readonly dataType?: FileKind;
    readonly format?: string;
    /** Where a downloaded file came from. */
    readonly source?: string;
    /** The reason stored when the file was downloaded. */
    readonly reason?: string;
    /** Present on a hit of another analysis. */
    readonly fromAnalysis?: FromAnalysis;
    readonly facts?: WorkspaceSearchFacts;
};

/** `notes` tell an agent which part of the search did not run. */
type WorkspaceSearchOutput = {
    results: WorkspaceSearchHit[];
    unread?: readonly UnreadIndexRoot[];
    namesOnly?: readonly NamesOnlyIndexRoot[];
    notes?: string[];
};

const NO_MEANING = "The search by meaning failed. These are only the files that hold each word of the query.";

const UNREAD =
    "The search does not have the current files of the index roots in `unread`. A file that no result shows can be in one of them: never say that it does not exist.";

const NAMES_ONLY =
    "The index roots in `namesOnly` are protected. The search finds a file in them only by the name and the path, and gives no description of it. Say so when a file that you look for can be in one of them.";

/** The search splits the whole query before it counts the words. */
const MAX_QUERY_CHARS = 1_000;

const WorkspaceSearchInputSchema = z.object({
    query: z
        .string()
        .trim()
        .min(1)
        .max(MAX_QUERY_CHARS)
        .describe(
            "What to search for: what the data is, in natural language, or words of a path, a column name, or a description. Words in double quotes must be next to each other",
        ),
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

function factsOf({ facts, shape }: FileHit): WorkspaceSearchFacts | undefined {
    if (facts === null) return shape?.kind === "dataset" ? { dataset: shape.dataset, count: shape.members } : undefined;
    return facts.kind === "group" ? { name: facts.name, pathPattern: facts.pattern, count: facts.files } : { name: facts.name, seenIn: facts.seenIn };
}

function hitView({ hit, target }: ReadableFileHit, download: DownloadFact | undefined): WorkspaceSearchHit {
    const place: Pick<WorkspaceSearchHit, "path" | "pattern" | "analysisId" | "indexRootId"> = !isPattern(hit)
        ? { path: target.canonical }
        : hit.owner.kind === "analysis"
          ? { pattern: hit.entry, analysisId: hit.owner.analysisId }
          : { pattern: hit.entry, indexRootId: hit.owner.indexRootId };
    return {
        ...place,
        type: hit.type,
        why: hit.why.length === 0 ? undefined : hit.why.map(({ word, place, text }) => ({ word, place, text })),
        fileTime: hit.fileTime ?? undefined,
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
        source: download?.source,
        reason: download?.reason,
        fromAnalysis: target.fromAnalysis,
        facts: factsOf(hit),
    };
}

export type WorkspaceSearchOpts = Pick<ReadableFileSearchDeps, "logger" | "itemBound">;

export function createWorkspaceSearchTool(
    pool: Querier,
    embedding: EmbeddingProvider,
    readAccess: ReadAccess,
    opts: WorkspaceSearchOpts = {},
): Tool<z.infer<typeof WorkspaceSearchInputSchema>, WorkspaceSearchOutput> {
    const logger = (opts.logger ?? createNoopLogger()).named("workspace-search");
    const viewsOf = async (hits: readonly ReadableFileHit[]): Promise<WorkspaceSearchHit[]> => {
        const downloads = await downloadFactsOf(
            pool,
            hits.map(({ hit, target }) => (hit.version === null ? undefined : projectFileOf(target, hit.version))),
        );
        return hits.map((readable, index) => hitView(readable, downloads[index]));
    };
    return defineTool({
        id: "workspace_search",
        concurrent: true,
        description:
            "Search the files that you can read: the files of this analysis, the outputs of the other analyses of the project, and the project files. " +
            "First come the files that hold each word of the query in the name, the path, a column name, or the description, and `why` says where each word is. Then come the nearest descriptions by meaning, with no `why`. When there are more of both than `limit`, each kind gets half of the places. The search gives only the nearest matches by meaning, thus there can be few or none. " +
            "Each hit gives the facts of a file: its description, type, size, and the run and step that made it; read the file separately to see its contents. " +
            "`score` is the cosine similarity. Its scale depends on the embedding model, thus compare it only between the hits of one search, and judge a hit with no `why` by its description. " +
            "A hit with `fromAnalysis` is an output of another analysis, and `source` and `reason` describe a downloaded file. " +
            "A hit with a `path` is a file, or a dataset of many files when `facts` names a `dataset`. A hit without one is a pattern over many files (a group, a dimension): use its facts, then list the tree for its members. " +
            "`descriptionOf`: `group` means that the description speaks for all files of the group of this file. " +
            "`columnsReadFrom` names the one file of a group whose header was read: open another file of the group before you rely on its columns. " +
            "Most files have no description of their own: find them by words of the path, by a column name, or through their group.",
        inputSchema: WorkspaceSearchInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => ({ ...result, results: result.results.map(withAnalysisId) }),
            error: true,
        },
        describeCall: ({ query, type }) => (type === undefined ? query : `${query} (${type})`),
        execute: async ({ query, type, limit }, ctx) => {
            const embedded = await embedding.embed([query], ctx.session, ctx.signal);
            ctx.signal.throwIfAborted();
            const vector = embedded.isOk() ? (embedded.value[0] ?? []) : [];
            const hasMeaning = vector.length > 0;
            if (!hasMeaning) logger.warn("the query has no embedding", { reason: embedded.isErr() ? embedded.error.message : "no vector" });
            const { hits, unread, namesOnly } = unwrapOrThrow(
                await searchReadableFiles({ pool, readAccess, logger, itemBound: opts.itemBound }, ctx.session, {
                    text: query,
                    types: type === undefined ? undefined : [type],
                    limit,
                    vector,
                    minSimilarity: embedding.minSimilarity ?? null,
                }),
            );
            const results = await viewsOf(hits);
            const notes = [...(hasMeaning ? [] : [NO_MEANING]), ...(unread.length > 0 ? [UNREAD] : []), ...(namesOnly.length > 0 ? [NAMES_ONLY] : [])];
            return ok({
                results,
                unread: unread.length > 0 ? unread : undefined,
                namesOnly: namesOnly.length > 0 ? namesOnly : undefined,
                notes: notes.length > 0 ? notes : undefined,
            });
        },
    });
}
