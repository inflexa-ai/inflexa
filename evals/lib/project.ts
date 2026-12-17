/**
 * The project of every eval: the analysis `analysis-001`, one source of staged files, and one other analysis. The
 * layout is the one of the project boundary: the files of a source are at `/project/{sourceId}/...`, and the
 * output of another analysis is at `/{analysisId}/...`.
 */

import type { ProfiledIndexRoot, SessionProfiles } from "@inflexa-ai/harness/app/session-profiles.js";
import type { DataProfileResult } from "@inflexa-ai/harness/contracts/data-profile.js";
import type { Scope } from "@inflexa-ai/harness/auth/types.js";
import type { ProjectIndexRoot, ProjectSibling, ProjectView } from "@inflexa-ai/harness/workspace/project-view.js";
import { renderProjectMap } from "@inflexa-ai/harness/workspace/project-map.js";

export const ANALYSIS_ID = "analysis-001";
export const PROJECT_ID = "project-001";

/** The index root that holds the data of the cases. */
export const SOURCE_ID = "src-cohort";
export const SOURCE_NAME = "Cohort data";

export const analysisScope: Scope = { kind: "analysis", analysisId: ANALYSIS_ID, projectId: PROJECT_ID };

/** The view of the eval session. `hostPath` is the root of the index root on the host, which only a sandbox trial reads. */
export function evalProjectView(
    hostPath = "/eval/index-roots/src-cohort",
    siblings: readonly ProjectSibling[] = [],
    otherIndexRoots: readonly Pick<ProjectIndexRoot, "indexRootId" | "name">[] = [],
): ProjectView {
    const indexRoot: ProjectIndexRoot = { indexRootId: SOURCE_ID, name: SOURCE_NAME, root: { hostPath } };
    const others = otherIndexRoots.map((other) => ({ ...other, root: { hostPath: `/eval/index-roots/${other.indexRootId}` } }));
    return { project: { indexRoots: [indexRoot, ...others] }, siblings };
}

/** The project map of the first message of a chat turn. The default view has no other analysis. */
export function evalProjectMap(view: ProjectView = evalProjectView()): string {
    return renderProjectMap(view);
}

/** The completed profile row of the index root of the cases, as the session of the run reads it. */
export function profiledSourceOf(result: DataProfileResult): ProfiledIndexRoot {
    return {
        indexRootId: SOURCE_ID,
        name: SOURCE_NAME,
        status: "completed",
        error: null,
        startedAt: result.profiledAt,
        completedAt: result.profiledAt,
        hasResult: true,
        result,
        fileCount: result.files?.length ?? null,
    };
}

/** The profiles that the session of a run reads when the one index root of the cases holds `result`. */
export function sourceProfiles(result: DataProfileResult): SessionProfiles {
    return { kind: "index_roots", indexRoots: [profiledSourceOf(result)] };
}
