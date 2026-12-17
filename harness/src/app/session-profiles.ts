/**
 * The data profiles that a session reads: the profiles of the sources of its view, else the profile of its analysis.
 *
 * Each reader of a profile (the planner, the step seed, the run agent, and `inspect_data_profile`) reads through here.
 * A view with its project part gives the rows of its sources in one statement, in the order of the view. The analysis
 * profile is the fallback while no source of the view holds a result, thus a first profile of a source in flight does
 * not hide it. A session of a source scope reads the row of its own source only, with no fallback, because the check of
 * its view keeps that source alone.
 *
 * A source outside the view is never read: the ids of the statement come from the view, also when a caller names a
 * source.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import type { DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { loadDataProfileStatus, type DataProfileStatus } from "../state/data-profile.js";
import { readBoundedIndexRootProfiles, type BoundedIndexRootProfile } from "../state/index-root-profiles.js";
import { cleanDisplayName, type ProjectView, type ProjectViewFailure, type ViewSession } from "../workspace/project-view.js";

/** An index root of the view with its profile row. */
export type ProfiledIndexRoot = BoundedIndexRootProfile & {
    /** The name of the index root in the view, cleaned for an agent. */
    readonly name: string;
};

export type SessionProfiles =
    /** The rows of the index roots of the view, in its order. An index root with no row is absent. */
    | { readonly kind: "index_roots"; readonly indexRoots: readonly ProfiledIndexRoot[] }
    /** The profile of the analysis of the session: no index root of the view holds a result. */
    | { readonly kind: "analysis"; readonly analysisId: string; readonly status: DataProfileStatus | null };

export type SessionProfilesFailure = { readonly kind: "view"; readonly failure: ProjectViewFailure } | { readonly kind: "db"; readonly error: DbError };

export type SessionProfilesDeps = {
    readonly pool: Querier;
    /** The checked view of a session. */
    readonly viewOf: (session: ViewSession) => ResultAsync<ProjectView, ProjectViewFailure>;
};

export type SessionProfilesOptions = {
    /** How many index roots give their full result, the first ones of the view that hold one. Each other index root gives its file count. */
    readonly fullResults: number;
    /** Read this index root only, and never the analysis profile. An index root that the view does not hold gives no row. */
    readonly indexRootId?: string;
};

function dbFailure(error: DbError): SessionProfilesFailure {
    return { kind: "db", error };
}

/** Read the profiles of a session. */
export function readSessionProfiles(
    deps: SessionProfilesDeps,
    session: ViewSession,
    options: SessionProfilesOptions,
): ResultAsync<SessionProfiles, SessionProfilesFailure> {
    return deps
        .viewOf(session)
        .mapErr((failure): SessionProfilesFailure => ({ kind: "view", failure }))
        .andThen((view) => {
            const asked = view.project.indexRoots.filter((indexRoot) => options.indexRootId === undefined || indexRoot.indexRootId === options.indexRootId);
            const names = new Map(asked.map((indexRoot) => [indexRoot.indexRootId, cleanDisplayName(indexRoot.name)]));
            return readBoundedIndexRootProfiles(
                deps.pool,
                asked.map((indexRoot) => indexRoot.indexRootId),
                options.fullResults,
            )
                .mapErr(dbFailure)
                .andThen((rows): ResultAsync<SessionProfiles, SessionProfilesFailure> => {
                    const indexRoots = rows.map((row) => ({ ...row, name: names.get(row.indexRootId) ?? row.indexRootId }));
                    const scope = session.scope;
                    // An index root that completed with no staged file has a profile with no result, and it ends the fallback the same as a result.
                    const profiled = indexRoots.some((indexRoot) => indexRoot.hasResult || indexRoot.status === "completed");
                    if (scope.kind === "index_root" || options.indexRootId !== undefined || profiled) {
                        return okAsync({ kind: "index_roots", indexRoots });
                    }
                    return loadDataProfileStatus(deps.pool, scope.analysisId)
                        .mapErr(dbFailure)
                        .map((status): SessionProfiles => ({ kind: "analysis", analysisId: scope.analysisId, status }));
                });
        });
}
