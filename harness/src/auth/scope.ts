/**
 * The rules of a `Scope` that the harness takes from a host: its stored shape, and the ids that it refuses.
 */

import { z } from "zod";

import { isSafeId } from "../workspace/paths.js";
import type { Scope } from "./types.js";

/** `/project` is the root of the project files, thus no analysis and no index root can be the id `project`. */
export const RESERVED_RESOURCE_ID = "project";

/** The stored shape of a `Scope`: an analysis scope names its project, and an index root scope names its index root. */
export const ScopeSchema = z.discriminatedUnion("kind", [
    z.object({ kind: z.literal("analysis"), analysisId: z.string(), projectId: z.string(), threadId: z.string().optional() }),
    z.object({ kind: z.literal("index_root"), indexRootId: z.string() }),
]);

/**
 * Why the harness refuses a `Scope` from a host, or `undefined` for a scope that it takes. Each id must be a safe id,
 * and the analysis id and the index root id must not be the reserved id.
 */
export function scopeRefusal(scope: Scope): string | undefined {
    const ids: readonly (readonly [string, string | undefined])[] =
        scope.kind === "analysis"
            ? [
                  ["analysisId", scope.analysisId],
                  ["projectId", scope.projectId],
                  ["threadId", scope.threadId],
              ]
            : [["indexRootId", scope.indexRootId]];
    for (const [label, value] of ids) {
        if (value !== undefined && !isSafeId(value)) return `the ${label} of the scope is not a safe id`;
    }
    const resourceId = scope.kind === "analysis" ? scope.analysisId : scope.indexRootId;
    if (resourceId === RESERVED_RESOURCE_ID) return `the id ${RESERVED_RESOURCE_ID} is reserved for the project files`;
    return undefined;
}
