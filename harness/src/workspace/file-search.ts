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

import { createNoopLogger } from "../lib/console-logger.js";
import { clampLimit, decodeCursor, encodeCursor, type InvalidCursor } from "../lib/cursor.js";
import type { DbError } from "../lib/db-result.js";
import type { FsError } from "../lib/fs-result.js";
import type { LogFields, Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import {
    FILE_SEARCH_BOUND,
    queryProjectAnalysisIds,
    searchFiles,
    type FileHit,
    type FileHitType,
    type FileSearchPosition,
    type FileSearchReach,
} from "../state/file-search.js";
import type { ReadScope } from "./project-view.js";
import { PROJECT_ROOT, type DecisionSession, type ReadAccess, type ReadTarget, type SessionReader } from "./read-access.js";

const MAX_SEARCH_LIMIT = 100;

/**
 * With `vector`, the embedding of the text, the notes that are near in meaning fill the limit after the exact matches.
 * Without it, the search calls no model, and its hits come in pages.
 */
export type ReadableFileQuery = {
    /** A part of a path or a column name. An empty text gives no hit. */
    readonly text: string;
    /** Only hits of these types. Absent: each type. */
    readonly types?: readonly FileHitType[];
    /** The most hits, as a whole number from 1 to 100. */
    readonly limit: number;
} & ({ readonly vector: readonly number[]; readonly cursor?: undefined } | { readonly vector?: undefined; readonly cursor?: string });

/** A hit that the session can read. The target of a group or a dimension is the root of its owner. */
export type ReadableFileHit = { readonly hit: FileHit; readonly target: ReadTarget };

export type ReadableFilePage = {
    readonly hits: readonly ReadableFileHit[];
    /** The cursor of the next page, or `null` when no match is left. */
    readonly nextCursor: string | null;
};

export type FileSearchFailure = DbError | FsError | InvalidCursor | TooManyAnalyses;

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
    z.enum(["0", "1"]).transform((rank) => (rank === "0" ? 0 : 1)),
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
    const { project, output, siblings } = reader.view;
    const named = new Set(siblings.map((sibling) => sibling.analysisId));
    const own = scope.kind === "analysis" ? [{ analysisId: scope.analysisId, output }] : [];
    const analysisIds = new Set([...own.map(({ analysisId }) => analysisId), ...recorded.value.filter((id) => named.has(id))]);
    const reach: FileSearchReach = {
        analysisIds: [...analysisIds],
        indexRootIds: project.indexRoots.map((indexRoot) => indexRoot.indexRootId),
        outputs: [...own, ...siblings].flatMap(({ analysisId, output: place }) =>
            place === null || !analysisIds.has(analysisId) ? [] : [{ analysisId, ...place }],
        ),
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

async function search(
    deps: ReadableFileSearchDeps,
    session: DecisionSession,
    query: ReadableFileQuery,
    after: FileSearchPosition | undefined,
): Promise<Result<ReadableFilePage, FileSearchFailure>> {
    const readable = await readableOf(deps, session);
    if (readable.isErr()) return err(readable.error);
    const { reach, reader } = readable.value;
    const matched = query.vector === undefined ? { vector: null, after } : { vector: query.vector };
    const found = await searchFiles(deps.pool, { reach, text: query.text, limit: clampLimit(query.limit, MAX_SEARCH_LIMIT), types: query.types, ...matched });
    if (found.isErr()) return err(found.error);
    const { hits, items, last } = found.value;
    const itemBound = deps.itemBound ?? FILE_SEARCH_BOUND;
    if (items > itemBound) {
        (deps.logger ?? createNoopLogger()).warn(`a search reads more files than the bound of ${itemBound}`, { items, ...scopeFields(session.scope) });
    }
    return reader.decide(hits.map(decidedPathOf)).map((decisions) => ({
        hits: hits.flatMap((hit, index) => {
            const target = decisions[index];
            return target?.kind === "ok" ? [{ hit, target }] : [];
        }),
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
    if (query.text === "" && query.vector === undefined) return okAsync({ hits: [], nextCursor: null });
    return new ResultAsync(search(deps, session, query, after));
}
