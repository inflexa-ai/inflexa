/**
 * The data profiles that a session reads: the profiles of the index roots of its view.
 *
 * Each reader of a profile (the planner, the step seed, the run agent, and `inspect_data_profile`) reads through here. One
 * statement gives the rows, in the order of the view. An index root outside the view is never read: the ids of the
 * statement come from the view, also when a caller names an index root. A file of a protected index root of the view has
 * its name only.
 */

import type { ResultAsync } from "neverthrow";

import type { DbError } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { readBoundedIndexRootProfiles, type BoundedIndexRootProfile } from "../state/index-root-profiles.js";
import { cleanDisplayName, type ProjectView, type ProjectViewFailure, type ViewSession } from "../workspace/project-view.js";

/** An index root of the view with its profile row. */
export type ProfiledIndexRoot = BoundedIndexRootProfile & {
    /** The name of the index root in the view, cleaned for an agent. */
    readonly name: string;
};

export type SessionProfilesFailure = { readonly kind: "view"; readonly failure: ProjectViewFailure } | { readonly kind: "db"; readonly error: DbError };

export type SessionProfilesDeps = {
    readonly pool: Querier;
    /** The checked view of a session. */
    readonly viewOf: (session: ViewSession) => ResultAsync<ProjectView, ProjectViewFailure>;
};

export type SessionProfilesOptions = {
    /** How many index roots give their full result, the first ones of the view that hold one. Each other index root gives its file count. */
    readonly fullResults: number;
    /** Read this index root only. An index root that the view does not hold gives no row. */
    readonly indexRootId?: string;
};

/** The rows of the index roots of the view of a session, in its order. An index root with no row is absent. */
export function readSessionProfiles(
    deps: SessionProfilesDeps,
    session: ViewSession,
    options: SessionProfilesOptions,
): ResultAsync<ProfiledIndexRoot[], SessionProfilesFailure> {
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
                view.project.indexRoots,
            )
                .map((rows) => rows.map((row) => ({ ...row, name: names.get(row.indexRootId) ?? row.indexRootId })))
                .mapErr((error): SessionProfilesFailure => ({ kind: "db", error }));
        });
}
