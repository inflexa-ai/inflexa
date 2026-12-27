/** The project of an analysis follows the project of the scope that a host gives. The move changes one record, and no item and no note. */

import { errAsync, type ResultAsync } from "neverthrow";

import { scopeRefusal } from "../auth/scope.js";
import type { AnalysisScope } from "../auth/types.js";
import { describeDbError, type DbError } from "../lib/db-result.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import { setAnalysisProject } from "../state/outputs.js";

export type AnalysisProjectMove = { readonly analysisId: string; readonly projectId: string };

/** Why {@link moveAnalysisToProject} moved nothing: an id that a scope refuses ({@link scopeRefusal}), or the store. */
export type AnalysisProjectMoveRefusal = { readonly kind: "invalid"; readonly reason: string } | { readonly kind: "store_failed"; readonly cause: DbError };

/**
 * Move the analysis to the project at once. Gives `true` when the project of the analysis changed, also for its first
 * record, and `false` when the analysis has that project already. An embedder calls it when it moves an analysis to
 * another project outside a turn: the open of a turn, the approval of a plan, and a retry make the same move, but only
 * at their next call. A writer that started under the old project does not move the analysis back.
 */
export function moveAnalysisToProject(pool: Querier, move: AnalysisProjectMove): ResultAsync<boolean, AnalysisProjectMoveRefusal> {
    const reason = scopeRefusal({ kind: "analysis", analysisId: move.analysisId, projectId: move.projectId });
    if (reason !== undefined) return errAsync({ kind: "invalid", reason });
    return setAnalysisProject(pool, move.analysisId, move.projectId).mapErr((cause): AnalysisProjectMoveRefusal => ({ kind: "store_failed", cause }));
}

/** Move the analysis of a scope to the project of the scope. A failure is logged, and it never fails the caller. */
export async function followScopeProject(pool: Querier, scope: AnalysisScope, logger: Logger): Promise<void> {
    const { analysisId, projectId } = scope;
    const log = logger.with({ analysisId, projectId });
    (await setAnalysisProject(pool, analysisId, projectId)).match(
        (moved) => {
            if (moved) log.info("the analysis moved to the project of the scope");
        },
        (error) => log.warn("the analysis did not move to the project of the scope", { reason: describeDbError(error) }),
    );
}
