/**
 * The search over the files that a session can read, for the tool of an agent and for a route of a host.
 *
 * An analysis session reads its own files, the files of each other analysis of its project, and the files of the index
 * roots of its view. A session of a project reads the same with no own analysis, and an index root session reads its
 * index root. The port decides each analysis of the project before the search, and `ReadAccess` decides each hit with no
 * byte read.
 */

import { err, errAsync, ok, okAsync, Result, ResultAsync } from "neverthrow";
import { z } from "zod";

import type { ReadScope } from "../auth/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { clampLimit, decodeCursor, encodeCursor, type InvalidCursor } from "../lib/cursor.js";
import type { DbError } from "../lib/db-result.js";
import type { FsError } from "../lib/fs-result.js";
import type { LogFields, Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import {
    FILE_SEARCH_BOUND,
    POSITION_RANKS,
    queryProjectAnalysisIds,
    searchFiles,
    type FileHit,
    type FileHitType,
    type FileSearchPosition,
    type FileSearchReach,
} from "../state/file-search.js";
import { queryUnreadIndexRoots, type UnreadIndexRootReason } from "../state/index-root-profiles.js";
import { needleOf, searchWordsOf, type SearchWord, type TooManyWords } from "../state/search-words.js";
import { cleanDisplayName } from "./project-view.js";
import { PROJECT_ROOT, type DecisionSession, type ReadAccess, type ReadTarget, type SessionReader } from "./read-access.js";

const MAX_SEARCH_LIMIT = 100;

/**
 * With `vector`, the embedding of the text, the notes that are near in meaning come after the matches by words, and half of
 * the limit is theirs. `minSimilarity` is the value of the provider that made the vector: a note below it is no hit by
 * meaning. With `null`, for a provider with no value, at most the 5 nearest notes are.
 * Without `vector`, the search calls no model, and its hits come in pages.
 */
export type ReadableFileQuery = {
    /** The words that a file must hold in its path, its columns, or its note. A text with no word gives no hit by words. */
    readonly text: string;
    /** Only hits of these types. Absent: each type. */
    readonly types?: readonly FileHitType[];
    /** The most hits, as a whole number from 1 to 100. */
    readonly limit: number;
} & (
    | { readonly vector: readonly number[]; readonly minSimilarity: number | null; readonly cursor?: undefined }
    | { readonly vector?: undefined; readonly minSimilarity?: undefined; readonly cursor?: string }
);

/** A hit that the session can read. The target of a group or a dimension is the root of its owner. */
export type ReadableFileHit = {
    readonly hit: FileHit;
    readonly target: ReadTarget;
    /** The name of the analysis or of the index root of the hit. `null` for the own analysis of the session, which the view does not name. */
    readonly ownerName: string | null;
};

/** An index root of the view whose files the search did not have, or did not have since its last index. */
export type UnreadIndexRoot = { readonly indexRootId: string; readonly name: string; readonly reason: UnreadIndexRootReason };

/** A protected index root of the view: the search reads the names and the paths of its files, and no note and no column. */
export type NamesOnlyIndexRoot = { readonly indexRootId: string; readonly name: string };

export type ReadableFilePage = {
    readonly hits: readonly ReadableFileHit[];
    /** Empty: the search had the files of each index root of the view. */
    readonly unread: readonly UnreadIndexRoot[];
    /** Empty: the view has no protected index root. */
    readonly namesOnly: readonly NamesOnlyIndexRoot[];
    /** The cursor of the next page, or `null` when no match is left. */
    readonly nextCursor: string | null;
};

export type FileSearchFailure = DbError | FsError | InvalidCursor | TooManyAnalyses | TooManyWords;

export type ReadableFileSearchDeps = {
    readonly pool: Querier;
    readonly readAccess: Pick<ReadAccess, "reader">;
    readonly logger?: Logger;
    /**
     * The most files that one search reads with no warning. Absent: {@link FILE_SEARCH_BOUND}, the bound of the spec.
     * No embedder sets it: a test sets a small bound to cross it with a few files.
     */
    readonly itemBound?: number;
};

/** A hit of a group or of a dimension stands for many files, thus it has no path. */
export function isPattern(hit: FileHit): boolean {
    return hit.facts !== null;
}

/** The root of the owner of a hit, as an agent names it. */
export function rootOf(hit: FileHit): string {
    return hit.owner.kind === "analysis" ? `/${hit.owner.analysisId}` : `${PROJECT_ROOT}/${hit.owner.indexRootId}`;
}

function decidedPathOf(hit: FileHit): string {
    return isPattern(hit) ? rootOf(hit) : `${rootOf(hit)}/${hit.entry}`;
}

const PositionSchema = z.tuple([
    z.enum(["0", "1", "2", "3", "4"]).transform(Number).pipe(z.literal(POSITION_RANKS)),
    z.enum(["analysis", "index_root"]),
    z.enum(["item", "group", "dimension"]),
    z.string().min(1),
    z.string().min(1),
]);

/** The key comes last, because only it can hold a colon: an owner has a safe id. */
function cursorOf({ rank, ownerKind, scope, ownerId, key }: FileSearchPosition): string {
    return encodeCursor([rank, ownerKind, scope, ownerId, key].join(":"));
}

function positionOf(cursor: string): FileSearchPosition | null {
    const [rank, ownerKind, scope, ownerId, ...key] = decodeCursor(cursor)?.split(":") ?? [];
    const parsed = PositionSchema.safeParse([rank, ownerKind, scope, ownerId, key.join(":")]);
    if (!parsed.success) return null;
    const [parsedRank, parsedOwnerKind, parsedScope, parsedOwnerId, parsedKey] = parsed.data;
    return { rank: parsedRank, ownerKind: parsedOwnerKind, scope: parsedScope, ownerId: parsedOwnerId, key: parsedKey };
}

/** The most analyses of a project that a search reads. Past it the search fails, because a cut list hides files with no word. */
const MAX_SEARCHED_ANALYSES = 2_000;

export type TooManyAnalyses = { readonly type: "too_many_analyses"; readonly limit: number; readonly message: string };

/** What a search reads, and the reader that gave it and that decides its hits. */
type Readable = { readonly reach: FileSearchReach; readonly reader: SessionReader };

/**
 * The files that the session can read. The port decides each analysis of the project before the search, thus no row of
 * an analysis that the session cannot read reaches a hit, a limit, or a cursor.
 */
async function readableOf({ pool, readAccess }: ReadableFileSearchDeps, session: DecisionSession): Promise<Result<Readable, FileSearchFailure>> {
    const scope = session.scope;
    const recorded = scope.kind === "index_root" ? ok([]) : await queryProjectAnalysisIds(pool, scope.projectId, MAX_SEARCHED_ANALYSES + 1);
    if (recorded.isErr()) return err(recorded.error);
    if (recorded.value.length > MAX_SEARCHED_ANALYSES) {
        const message = `the project has more than ${MAX_SEARCHED_ANALYSES} analyses, the limit of a search`;
        return err({ type: "too_many_analyses", limit: MAX_SEARCHED_ANALYSES, message });
    }
    const opened = await readAccess.reader(session, recorded.value);
    if (opened.isErr()) return err({ type: "read_failed", op: "fileSearch.view", cause: opened.error });
    const reader = opened.value;
    const { project, output, outputsProtected, siblings } = reader.view;
    const named = new Set(siblings.map((sibling) => sibling.analysisId));
    const own = scope.kind === "analysis" ? [{ analysisId: scope.analysisId, output, outputsProtected }] : [];
    const analysisIds = new Set([...own.map(({ analysisId }) => analysisId), ...recorded.value.filter((id) => named.has(id))]);
    const searched = [...own, ...siblings].filter(({ analysisId }) => analysisIds.has(analysisId));
    const openIds = new Set(project.indexRoots.filter((indexRoot) => !indexRoot.protected).map(({ indexRootId }) => indexRootId));
    const reach: FileSearchReach = {
        ownAnalysisId: scope.kind === "analysis" ? scope.analysisId : null,
        analysisIds: [...analysisIds],
        indexRootIds: project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
        outputs: searched.flatMap(({ analysisId, output: place }) => (place === null ? [] : [{ analysisId, ...place }])),
        namesOnly: {
            analysisIds: searched
                // The view can name no index root for a place. Its state is then not known, thus the outputs are protected.
                .filter((analysis) => analysis.outputsProtected || (analysis.output !== null && !openIds.has(analysis.output.indexRootId)))
                .map(({ analysisId }) => analysisId),
            indexRootIds: project.indexRoots.filter((indexRoot) => indexRoot.protected).map(({ indexRootId }) => indexRootId),
        },
    };
    return ok({ reach, reader });
}

/** The owner of the files of a scope, as the fields of a log record. */
function scopeFields(scope: ReadScope): LogFields {
    switch (scope.kind) {
        case "index_root":
            return { indexRootId: scope.indexRootId };
        case "project":
            return { projectId: scope.projectId };
        case "analysis":
            return { projectId: scope.projectId, analysisId: scope.analysisId };
        default: {
            const exhaustive: never = scope;
            return exhaustive;
        }
    }
}

/** The part of a query that ranks by meaning. An empty vector is no embedding. */
function meaningOf(query: ReadableFileQuery): { readonly vector: readonly number[]; readonly minSimilarity: number | null } | null {
    return query.vector === undefined || query.vector.length === 0 ? null : { vector: query.vector, minSimilarity: query.minSimilarity };
}

async function search(
    deps: ReadableFileSearchDeps,
    session: DecisionSession,
    query: ReadableFileQuery,
    words: readonly SearchWord[],
    after: FileSearchPosition | undefined,
): Promise<Result<ReadableFilePage, FileSearchFailure>> {
    const readable = await readableOf(deps, session);
    if (readable.isErr()) return err(readable.error);
    const { reach, reader } = readable.value;
    const matched = meaningOf(query) ?? { vector: null, after };
    const limit = clampLimit(query.limit, MAX_SEARCH_LIMIT);
    // Before the search: an index that saves its files between the two reads then gives a reason too many, not a missing file.
    const unread = await queryUnreadIndexRoots(deps.pool, reach.indexRootIds);
    if (unread.isErr()) return err(unread.error);
    const searched = await searchFiles(deps.pool, { reach, words, phrase: needleOf(query.text), limit, types: query.types, ...matched });
    if (searched.isErr()) return err(searched.error);
    const { hits, items, last } = searched.value;
    const itemBound = deps.itemBound ?? FILE_SEARCH_BOUND;
    if (items > itemBound) {
        (deps.logger ?? createNoopLogger()).warn(`a search reads more files than the bound of ${itemBound}`, { items, ...scopeFields(session.scope) });
    }
    const { indexRoots } = reader.view.project;
    const rootNames = new Map(indexRoots.map(({ indexRootId, name }) => [indexRootId, cleanDisplayName(name)]));
    return reader.decide(hits.map(decidedPathOf)).map((decisions) => ({
        hits: hits.flatMap((hit, index) => {
            const target = decisions[index];
            if (target?.kind !== "ok") return [];
            const ownerName = hit.owner.kind === "index_root" ? rootNames.get(hit.owner.indexRootId) : target.fromAnalysis?.name;
            return [{ hit, target, ownerName: ownerName ?? null }];
        }),
        unread: [...rootNames].flatMap(([indexRootId, name]) => {
            const reason = unread.value.get(indexRootId);
            return reason === undefined ? [] : [{ indexRootId, name, reason }];
        }),
        namesOnly: indexRoots.flatMap((indexRoot) =>
            indexRoot.protected ? [{ indexRootId: indexRoot.indexRootId, name: cleanDisplayName(indexRoot.name) }] : [],
        ),
        nextCursor: last === null ? null : cursorOf(last),
    }));
}

/** The files that the session can read and that match the query, with the decision of each one. */
export function searchReadableFiles(
    deps: ReadableFileSearchDeps,
    session: DecisionSession,
    query: ReadableFileQuery,
): ResultAsync<ReadableFilePage, FileSearchFailure> {
    const after = query.cursor === undefined ? undefined : positionOf(query.cursor);
    if (after === null) return errAsync({ type: "invalid_cursor" });
    const words = searchWordsOf(query.text);
    if (words.isErr()) return errAsync(words.error);
    if (words.value.length === 0 && meaningOf(query) === null) return okAsync({ hits: [], unread: [], namesOnly: [], nextCursor: null });
    return new ResultAsync(search(deps, session, query, words.value, after));
}
