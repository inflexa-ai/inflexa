import { join } from "node:path";

import { makeLocalAuth, searchReadableFiles, type EmbeddingProvider, type ReadableFileHit, type ReadableFileQuery } from "@inflexa-ai/harness";
import { modelFailureClass } from "@inflexa-ai/harness/providers/errors.js";
import { searchWordsOf } from "@inflexa-ai/harness/state/search-words.js";
import type { ReadAccess } from "@inflexa-ai/harness/workspace/read-access.js";
import { Hono, type Context } from "hono";
import { err, ok, type Result } from "neverthrow";

import type { FileSearchHit, FileSearchOwner, FileSearchPage } from "../../api/file_search.ts";
import type { DbError } from "../../db/errors.ts";
import { findProjectByRef, listAskedSiblings } from "../../db/primary_query.ts";
import { getLogger, harnessLogger } from "../../lib/log.ts";
import { isAsciiDigits, withoutPrefix } from "../../lib/text.ts";
import { withinDeadline } from "../../lib/timer.ts";
import { defaultOutputSubdir } from "../../modules/analysis/output.ts";
import { DEFAULT_AGENT_PATH_OPTS, originalPathsOf } from "../../modules/harness/artifact_open.ts";
import { SOURCE_KIND_NAMES } from "../../types/source.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, holdConnection, internalError, requireRuntime, type PoolRuntime, type ServerEnv } from "../http.ts";

const MAX_QUERY_CHARS = 500;
const MAX_HITS = 50;

/** The part of the runtime handle that the search reads. */
export type FileSearchRuntime = PoolRuntime & { readonly embedding: Pick<EmbeddingProvider, "embed" | "minSimilarity"> };

/** The reads of the search. A test replaces each one. */
export type FileSearchRouteOpts = {
    readonly search: typeof searchReadableFiles;
    readonly readAccess: Pick<ReadAccess, "reader">;
    /** The longest wait for the embedding of the text. */
    readonly embedDeadlineMs: number;
};

/** The production {@link FileSearchRouteOpts}. */
export const DEFAULT_FILE_SEARCH_ROUTE_OPTS: FileSearchRouteOpts = {
    search: searchReadableFiles,
    readAccess: DEFAULT_AGENT_PATH_OPTS.readAccess,
    embedDeadlineMs: 20_000,
};

/** The route `GET /api/v1/projects/:projectId/files/search`. */
export function fileSearchRoutes<R extends FileSearchRuntime>(
    boot: ServerBoot<R>,
    opts: FileSearchRouteOpts = DEFAULT_FILE_SEARCH_ROUTE_OPTS,
): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/search", requireRuntime(boot), async (c) => {
        const project = findProjectByRef(c.req.param("projectId") ?? "");
        if (project.isErr()) return internalError(c, project.error, "read the project");
        if (project.value === null) return apiError(c, "not_found", "Project not found.");

        const text = (c.req.query("q") ?? "").trim();
        if (text === "" || text.length > MAX_QUERY_CHARS) return invalid(c, "q", `must have 1 to ${MAX_QUERY_CHARS} characters`);
        // The search refuses these texts too, but it runs after the embedding, whose failure would hide this answer.
        const words = searchWordsOf(text);
        if (words.isErr()) return invalid(c, "q", `must have at most ${words.error.limit} words`);
        const by = c.req.query("by");
        if (by !== "words" && by !== "meaning") return invalid(c, "by", "must be `words` or `meaning`");
        const cursor = c.req.query("cursor");
        if (by === "meaning" && cursor !== undefined) return invalid(c, "cursor", "is only for `by=words`");
        const limit = limitOf(c.req.query("limit"));

        const projectId = project.value.id;
        // An embedding, and a search over many files, can run for longer than 10 s.
        holdConnection(c);
        const session = {
            identity: { user: "local", org: "local" },
            auth: makeLocalAuth(),
            scope: { kind: "project", projectId },
            provenance: { agentId: "file-search", callPath: ["file-search"] },
        } as const;
        const deps = { pool: c.get("runtime").reads, readAccess: opts.readAccess, logger: harnessLogger("server") };
        let query: ReadableFileQuery = { text, cursor, limit };
        if (by === "meaning") {
            const { embedding } = c.get("runtime");
            const cancel = new AbortController();
            // The local provider starts its server before the request, and the signal does not end that start, thus the wait
            // needs its own deadline.
            const embedded = await withinDeadline(
                embedding.embed([text], session, cancel.signal).match(
                    ([vector]) => ({ vector, reason: "no vector" }),
                    (e) => ({ vector: undefined, reason: modelFailureClass(e) }),
                ),
                opts.embedDeadlineMs,
            );
            if (embedded.kind === "timeout") cancel.abort();
            const { vector, reason } = embedded.kind === "settled" ? embedded.value : { vector: undefined, reason: "timeout" };
            if (vector === undefined || vector.length === 0) {
                getLogger("server").warn({ reason, projectId }, "the text of a search has no embedding");
                return apiError(c, "embedding_unavailable", "The search by meaning did not work, because the text got no embedding.");
            }
            // The matches by words can take half of the limit of the harness, and this answer drops them.
            query = { text, vector, minSimilarity: embedding.minSimilarity ?? null, limit: limit * 2 };
        }
        const found = await opts.search(deps, session, query);
        if (found.isErr()) {
            const { error } = found;
            if (error.type === "invalid_cursor") return invalid(c, "cursor", "is not valid");
            return internalError(c, error, "search the files of the project");
        }
        const { hits, unread, namesOnly, nextCursor } = found.value;
        const views = hitViews(projectId, by === "meaning" ? hits.filter(({ hit }) => hit.why.length === 0).slice(0, limit) : hits);
        if (views.isErr()) return internalError(c, views.error, "read the places of the files");
        const body: FileSearchPage = {
            hits: views.value,
            unread: unread.map((root) => ({ ...root })),
            namesOnly: namesOnly.map((root) => ({ ...root })),
            nextCursor,
        };
        return c.json(body);
    });

    return routes;
}

function invalid(c: Context, field: string, rule: string): Response {
    return apiError(c, "validation_error", `\`${field}\` ${rule}.`, { formErrors: [], fieldErrors: { [field]: [rule] } });
}

function limitOf(value: string | undefined): number {
    if (value === undefined || !isAsciiDigits(withoutPrefix(value, "-"))) return MAX_HITS;
    return Math.min(Math.max(Number(value), 1), MAX_HITS);
}

/**
 * The wire form of the hits. The paths come from SQLite, one read for the analyses and one for the Local files. No
 * marker of an analysis folder is read, because a folder on a hung mount must not hold the search.
 */
function hitViews(projectId: string, hits: readonly ReadableFileHit[]): Result<FileSearchHit[], DbError> {
    const analysisIds = new Set<string>();
    const entries = new Map<string, string[]>();
    for (const { hit, target } of hits) {
        if (hit.facts !== null) continue;
        if (hit.owner.kind === "analysis") {
            analysisIds.add(hit.owner.analysisId);
            continue;
        }
        const relatives = entries.get(hit.owner.indexRootId) ?? [];
        relatives.push(target.relative);
        entries.set(hit.owner.indexRootId, relatives);
    }
    const analyses = listAskedSiblings(projectId, null, [...analysisIds]);
    if (analyses.isErr()) return err(analyses.error);
    const workspaces = new Map<string, string>(analyses.value.map(({ id, slug, anchorPath }) => [id, join(anchorPath, defaultOutputSubdir(slug))]));
    const originals = new Map<string, ReadonlyMap<string, string>>();
    for (const [indexRootId, relatives] of entries) {
        const paths = originalPathsOf(indexRootId, relatives);
        if (paths.isErr()) return err(paths.error);
        originals.set(indexRootId, paths.value);
    }

    return ok(
        hits.map(({ hit, target }): FileSearchHit => {
            const { owner, type, entry, title, words, descriptionOf, why, fileTime, kind, format, sizeBytes, facts, origin } = hit;
            let place: { owner: FileSearchOwner; path: string | null };
            if (owner.kind === "analysis") {
                const { analysisId } = owner;
                const root = workspaces.get(analysisId);
                place = {
                    owner: { kind: "analysis", analysisId, name: target.fromAnalysis?.name ?? "" },
                    path: root === undefined ? null : join(root, target.relative),
                };
            } else {
                const { indexRootId } = owner;
                place = {
                    owner: { kind: "indexRoot", indexRootId, name: SOURCE_KIND_NAMES.local },
                    path: originals.get(indexRootId)?.get(target.relative) ?? null,
                };
            }
            return {
                owner: place.owner,
                type,
                entry,
                title,
                words,
                descriptionOf,
                why: why.map((match) => ({ ...match })),
                fileTime,
                kind,
                format,
                sizeBytes,
                facts: factsOf(facts),
                runId: origin.runId,
                stepId: origin.stepId,
                threadId: origin.threadId,
                path: facts === null ? place.path : null,
            };
        }),
    );
}

function factsOf(facts: ReadableFileHit["hit"]["facts"]): FileSearchHit["facts"] {
    if (facts === null) return null;
    return facts.kind === "group" ? { kind: "group", name: facts.name, pattern: facts.pattern, files: facts.files } : { kind: "dimension", name: facts.name };
}
