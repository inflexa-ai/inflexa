import { describe, expect, it } from "bun:test";

import { credentialOwnerKey, credentialOwnerLevel, ownerOf, ownersOf } from "../owner.js";
import { AGENT_ROLES, type AgentRole, type CatalogOwner, type CatalogSession } from "../types.js";

const session: CatalogSession = { identity: { user: "u1", org: "org-1" }, scope: { kind: "analysis", analysisId: "a1", projectId: "p1" }, auth: {} };

describe("ownerOf", () => {
    it("gives the chat and the analogy agent the person of the session, and each other role the analysis", () => {
        const owners = Object.fromEntries(AGENT_ROLES.map((role): [AgentRole, CatalogOwner] => [role, ownerOf(role, session)]));
        expect(owners).toEqual({
            chat: { kind: "user", userId: "u1", analysisId: "a1" },
            analogy: { kind: "user", userId: "u1", analysisId: "a1" },
            planner: { kind: "analysis", analysisId: "a1" },
            executor: { kind: "analysis", analysisId: "a1" },
            profiler: { kind: "analysis", analysisId: "a1" },
            run: { kind: "analysis", analysisId: "a1" },
            reporter: { kind: "analysis", analysisId: "a1" },
        });
    });

    it("names the run of the session for an analysis role, and not for a user role", () => {
        const inRun: CatalogSession = { ...session, runFrame: { runId: "r1", stepId: "s1" } };
        expect(ownerOf("executor", inRun)).toEqual({ kind: "analysis", analysisId: "a1", runId: "r1" });
        expect(ownerOf("analogy", inRun)).toEqual({ kind: "user", userId: "u1", analysisId: "a1" });
    });

    it("gives the owner of each level, the same as ownerOf", () => {
        expect(ownersOf(session)).toEqual({ user: { kind: "user", userId: "u1", analysisId: "a1" }, analysis: { kind: "analysis", analysisId: "a1" } });
    });

    it("keys the credentials on the person, or on the analysis, and names the level of each", () => {
        expect(credentialOwnerKey({ kind: "user", userId: "u1", analysisId: "a1" })).toBe("user:u1");
        expect(credentialOwnerKey({ kind: "analysis", analysisId: "a1", runId: "r1" })).toBe("analysis:a1");
        expect(credentialOwnerLevel({ kind: "analysis", analysisId: "a1" })).toBe("analysis");
        expect(credentialOwnerLevel({ kind: "user", userId: "u1", analysisId: "a1" })).toBe("user");
    });
});
