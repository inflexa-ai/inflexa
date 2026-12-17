import { describe, expect, it } from "bun:test";

import { makeSession } from "../../providers/__fixtures__/session.js";
import { analysisScopeOf, forSubAgent, scopeResource, scopeWorkloadId, type Scope } from "../types.js";

describe("scope coordinate derivation", () => {
    it("analysis scope derives the analysis resource + tag", () => {
        const scope: Scope = { kind: "analysis", analysisId: "analysis-xyz", projectId: "p1" };
        expect(scopeResource(scope)).toEqual({
            resourceType: "analysis",
            resourceId: "analysis-xyz",
        });
        expect(scopeWorkloadId(scope)).toBe("analysis-xyz");
    });

    it("threadId lives only on the analysis variant", () => {
        const scope: Scope = { kind: "analysis", analysisId: "analysis-xyz", projectId: "p1", threadId: "thread-1" };
        expect(analysisScopeOf(scope).threadId).toBe("thread-1");
    });

    it("an analysis scope names its project", () => {
        // @ts-expect-error -- an analysis scope without a projectId does not compile.
        const scope: Scope = { kind: "analysis", analysisId: "analysis-xyz" };
        expect(scope.kind).toBe("analysis");
    });

    it("an index root scope resolves to an index root resource", () => {
        const scope: Scope = { kind: "index_root", indexRootId: "ir1" };
        expect(scopeResource(scope)).toEqual({ resourceType: "index_root", resourceId: "ir1" });
        expect(scopeWorkloadId(scope)).toBe("ir1");
    });

    it("analysisScopeOf refuses an index root scope", () => {
        expect(() => analysisScopeOf({ kind: "index_root", indexRootId: "ir1" })).toThrow(
            "this path runs only in an analysis scope, and the scope is the index root ir1",
        );
    });
});

describe("forSubAgent", () => {
    it("appends to callPath and sets agentId without mutating the parent", () => {
        const parent = makeSession({
            agentId: "conversation-agent",
            callPath: ["conversation-agent"],
        });

        const child = forSubAgent(parent, "literature-reviewer");

        expect(child.provenance.agentId).toBe("literature-reviewer");
        expect(child.provenance.callPath).toEqual(["conversation-agent", "literature-reviewer"]);

        // Parent is untouched.
        expect(parent.provenance.agentId).toBe("conversation-agent");
        expect(parent.provenance.callPath).toEqual(["conversation-agent"]);
        expect(child).not.toBe(parent);
        expect(child.provenance).not.toBe(parent.provenance);
    });

    it("carries identity, scope, and auth through unchanged", () => {
        const parent = makeSession({
            user: "user-xyz",
            scope: {
                kind: "analysis",
                analysisId: "analysis-9",
                projectId: "p1",
                threadId: "thread-9",
            },
        });

        const child = forSubAgent(parent, "sub-agent");

        expect(child.identity).toBe(parent.identity);
        expect(child.scope).toBe(parent.scope);
        expect(child.auth).toBe(parent.auth);
    });

    it("composes — a grandchild appends a third hop", () => {
        const root = makeSession({ callPath: ["conversation-agent"] });
        const grandchild = forSubAgent(forSubAgent(root, "literature-reviewer"), "deep-search");

        expect(grandchild.provenance.callPath).toEqual(["conversation-agent", "literature-reviewer", "deep-search"]);
        expect(grandchild.provenance.agentId).toBe("deep-search");
        expect(root.provenance.callPath).toEqual(["conversation-agent"]);
    });
});
