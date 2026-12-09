/**
 * The owner of the catalog of an agent. The role decides the level of the content: a chat and an analogy belong to the
 * person of the thread, and each other role belongs to the analysis, because its output belongs to the analysis.
 */

import type { AgentCatalog, AgentCatalogs, AgentRole, CatalogOwner } from "./types.js";

/** Where an agent runs: the analysis, the thread owner for a personal role, and the run of a run role. */
export type OwnerScope = {
    readonly analysisId: string;
    /** The thread owner. Only a personal role reads it. */
    readonly userId?: string;
    readonly runId?: string;
};

const PERSONAL_ROLES: ReadonlySet<AgentRole> = new Set(["chat", "analogy"]);

export function isPersonalRole(role: AgentRole): boolean {
    return PERSONAL_ROLES.has(role);
}

export function ownerOf(role: AgentRole, scope: OwnerScope): CatalogOwner {
    if (!isPersonalRole(role)) {
        return scope.runId === undefined
            ? { kind: "analysis", analysisId: scope.analysisId }
            : { kind: "analysis", analysisId: scope.analysisId, runId: scope.runId };
    }
    if (scope.userId === undefined) throw new Error(`the role ${role} needs the thread owner`);
    return { kind: "user", userId: scope.userId, analysisId: scope.analysisId };
}

/** The key of the credentials of an owner: the person, or the analysis. A connection of one key never serves another. */
export function credentialOwnerKey(owner: CatalogOwner): string {
    return owner.kind === "user" ? `user:${owner.userId}` : `analysis:${owner.analysisId}`;
}

/** The owner of a credential as a host names it in a pause: the person, or the project of the analysis. */
export function credentialOwnerLevel(owner: CatalogOwner): "user" | "project" {
    return owner.kind === "user" ? "user" : "project";
}

/** A host with one catalog for each owner, for example the CLI or a test. */
export function singleCatalog(catalog: AgentCatalog): AgentCatalogs {
    return { for: () => catalog };
}
