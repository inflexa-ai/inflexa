/**
 * The two levels of the customization. Each catalog belongs to one of them:
 *
 * - `user`: the person. The chat agent and the analogy agent read the catalog of the person of the session, because
 *   a chat belongs to the person who owns its thread.
 * - `analysis`: the analysis. The planner, the executors, the profiler, the run agent, and the reporter read the
 *   catalog of the analysis of the session, because their output belongs to the analysis. Work inside a run also
 *   names the run.
 *
 * The role of an agent selects the level, and the session gives the ids. Thus no caller names an owner by hand.
 */

import type { AgentCatalog, AgentCatalogs, AgentRole, AnalysisOwner, CatalogOwner, CatalogSession, UserOwner } from "./types.js";

/** The roles that read the catalog of the person. Each other role reads the catalog of the analysis. */
const USER_ROLES: ReadonlySet<AgentRole> = new Set(["chat", "analogy"]);

export function isUserRole(role: AgentRole): boolean {
    return USER_ROLES.has(role);
}

function userOwnerOf(session: CatalogSession): UserOwner {
    return { kind: "user", userId: session.identity.user, analysisId: session.scope.analysisId };
}

function analysisOwnerOf(session: CatalogSession): AnalysisOwner {
    const runId = session.runFrame?.runId;
    return runId === undefined ? { kind: "analysis", analysisId: session.scope.analysisId } : { kind: "analysis", analysisId: session.scope.analysisId, runId };
}

/** The owner of the catalog of `role` for the work of `session`. */
export function ownerOf(role: AgentRole, session: CatalogSession): CatalogOwner {
    return isUserRole(role) ? userOwnerOf(session) : analysisOwnerOf(session);
}

/** The owner of each level for the work of `session`. */
export function ownersOf(session: CatalogSession): { readonly user: UserOwner; readonly analysis: AnalysisOwner } {
    return { user: userOwnerOf(session), analysis: analysisOwnerOf(session) };
}

/** The key of the credentials of an owner: the person, or the analysis. A connection of one key never serves another. */
export function credentialOwnerKey(owner: CatalogOwner): string {
    return owner.kind === "user" ? `user:${owner.userId}` : `analysis:${owner.analysisId}`;
}

/** The level of the owner of a credential, as a pause names it. */
export function credentialOwnerLevel(owner: CatalogOwner): CatalogOwner["kind"] {
    return owner.kind;
}

/** A host with one catalog for each owner, for example the CLI or a test. */
export function singleCatalog(catalog: AgentCatalog): AgentCatalogs {
    return { for: () => catalog };
}
