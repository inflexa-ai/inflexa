/**
 * The levels of the customization. Each catalog belongs to one of them:
 *
 * - `user`: the person in one organization. The chat agent and the analogy agent read the catalog of the person of the
 *   session, because a chat belongs to the person who owns its thread.
 * - `analysis`: the analysis. The planner, the executors, the profiler, the run agent, and the reporter read the
 *   catalog of the analysis of the session, because their output belongs to the analysis. Work inside a run also
 *   names the run.
 * - `index_root`: the index root. The profiler of an index root reads the catalog of its index root, because its profile belongs to
 *   no analysis and to no person.
 *
 * The role of an agent selects the level, and the session gives the ids. Thus no caller names an owner by hand.
 */

import { analysisScopeOf } from "../auth/types.js";
import type { CredentialOwnerLevel } from "../contracts/chat-parts.js";
import { CredentialRefused } from "./sign-in.js";
import type { AgentCatalog, AgentCatalogs, AgentRole, AnalysisOwner, CatalogOwner, CatalogSession, UserOwner } from "./types.js";

/** The roles that read the catalog of the person. Each other role reads the catalog of the analysis. */
const USER_ROLES: ReadonlySet<AgentRole> = new Set(["chat", "analogy"]);

export function isUserRole(role: AgentRole): boolean {
    return USER_ROLES.has(role);
}

function userOwnerOf(session: CatalogSession): UserOwner {
    const { analysisId } = analysisScopeOf(session.scope);
    const { user: userId, org: orgId } = session.identity;
    // Two organizations with no name would share the connections and the tokens of the person. Only a session with no
    // credential names none, thus the work waits for a credential.
    if (orgId.trim() === "") throw new CredentialRefused("the session names no organization");
    return { kind: "user", orgId, userId, analysisId };
}

function analysisOwnerOf(session: CatalogSession): AnalysisOwner {
    const { analysisId } = analysisScopeOf(session.scope);
    const runId = session.runFrame?.runId;
    return runId === undefined ? { kind: "analysis", analysisId } : { kind: "analysis", analysisId, runId };
}

/** The owner of the catalog of `role` for the work of `session`. The profile of an index root reads the catalog of its index root. */
export function ownerOf(role: AgentRole, session: CatalogSession): CatalogOwner {
    if (session.scope.kind === "index_root") return { kind: "index_root", indexRootId: session.scope.indexRootId };
    return isUserRole(role) ? userOwnerOf(session) : analysisOwnerOf(session);
}

/** The owner of each level for the work of `session`. */
export function ownersOf(session: CatalogSession): { readonly user: UserOwner; readonly analysis: AnalysisOwner } {
    return { user: userOwnerOf(session), analysis: analysisOwnerOf(session) };
}

/** The key of the credentials of an owner: the person in an organization, the analysis, or the index root. A connection of one key never serves another. */
export function credentialOwnerKey(owner: CatalogOwner): string {
    switch (owner.kind) {
        case "user":
            return JSON.stringify(["user", owner.orgId, owner.userId]);
        case "analysis":
            return JSON.stringify(["analysis", owner.analysisId]);
        case "index_root":
            return JSON.stringify(["index_root", owner.indexRootId]);
        default: {
            const exhaustive: never = owner;
            throw new Error(`unknown catalog owner: ${String(exhaustive)}`);
        }
    }
}

/**
 * The level of the owner of a credential, as a pause names it. The profile of an index root runs as background work of the
 * organization, thus its credential is a credential of the organization.
 */
export function credentialOwnerLevel(owner: CatalogOwner): CredentialOwnerLevel {
    return owner.kind === "index_root" ? "org" : owner.kind;
}

/** A host with one catalog for each owner, for example the CLI or a test. */
export function singleCatalog(catalog: AgentCatalog): AgentCatalogs {
    return { for: () => catalog };
}
