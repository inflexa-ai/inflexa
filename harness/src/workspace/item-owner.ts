import { analysisScopeOf, type Scope } from "../auth/types.js";
import type { AnalysisOwner } from "../state/file-rows.js";

/** The owner of the items and the notes that a session of an analysis writes. */
export function analysisOwnerOf(scope: Scope): AnalysisOwner {
    const { analysisId, projectId } = analysisScopeOf(scope);
    return { kind: "analysis", analysisId, projectId };
}
