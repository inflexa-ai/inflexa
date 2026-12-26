/**
 * Unit test for the cloud-free `createNoopArtifactRegistry`: `register` returns
 * a zero-failure result with no external ids for any input, and `sync`
 * resolves. No disk, no DB, no external artifact store.
 */

import { describe, expect, test } from "bun:test";

import { ProvenanceCollector } from "../../provenance/collector.js";
import type { ArtifactManifestEntry } from "../../schemas/artifact-manifest.js";
import type { AgentSession } from "../../auth/types.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { createNoopArtifactRegistry } from "../noop-artifact-registry.js";

// The noop registry ignores the session; a minimal valid one suffices.
const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
    provenance: { agentId: "x", callPath: ["x"] },
    auth: makeLocalAuth(),
};

const ROOTS = { resolveWorkspaceRoot: () => Promise.reject(new Error("no disk")), resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW) };

const artifacts: ArtifactManifestEntry[] = [
    { stepId: "tmm", runId: "run-001", path: "scripts/tmm.py", size: 200, type: "script", hash: "h1" },
    { stepId: "tmm", runId: "run-001", path: "output/tmm.csv", size: 4096, type: "output", hash: "h2" },
];

describe("createNoopArtifactRegistry", () => {
    test("register reports zero failures and no external ids", async () => {
        const registry = createNoopArtifactRegistry(ROOTS);

        const result = await registry.register(
            {
                resourceId: "a1",
                runId: "run-001",
                stepId: "tmm",
                artifacts,
                collector: new ProvenanceCollector({ stepId: "tmm", runId: "run-001" }),
            },
            session,
        );

        expect(result._unsafeUnwrap()).toEqual({ registered: [], failed: [], failedCount: 0 });
    });

    test("sync gives ok without effect", async () => {
        const registry = createNoopArtifactRegistry(ROOTS);

        expect((await registry.sync({ resourceId: "a1", runId: "run-001", stepId: "tmm" }, session)).isOk()).toBe(true);
    });
});
