import { describe, expect, it } from "bun:test";

import { credentialOwnerKey, credentialOwnerLevel, ownerOf } from "../owner.js";
import { AGENT_ROLES, type AgentRole, type CatalogOwner } from "../types.js";

describe("ownerOf", () => {
    it("gives the chat and the analogy agent the thread owner, and each other role the analysis", () => {
        const owners = Object.fromEntries(AGENT_ROLES.map((role): [AgentRole, CatalogOwner] => [role, ownerOf(role, { analysisId: "a1", userId: "u1" })]));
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

    it("names the run of a run role", () => {
        expect(ownerOf("executor", { analysisId: "a1", runId: "r1" })).toEqual({ kind: "analysis", analysisId: "a1", runId: "r1" });
    });

    it("refuses a personal role with no thread owner", () => {
        expect(() => ownerOf("chat", { analysisId: "a1" })).toThrow("the role chat needs the thread owner");
    });

    it("keys the credentials on the person, or on the analysis", () => {
        expect(credentialOwnerKey({ kind: "user", userId: "u1", analysisId: "a1" })).toBe("user:u1");
        expect(credentialOwnerKey({ kind: "analysis", analysisId: "a1", runId: "r1" })).toBe("analysis:a1");
        expect(credentialOwnerLevel({ kind: "analysis", analysisId: "a1" })).toBe("project");
    });
});
