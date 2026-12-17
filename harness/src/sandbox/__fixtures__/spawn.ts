import { join } from "node:path";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { SpawnSession } from "../../auth/types.js";
import type { SandboxReadMounts, SandboxSpec } from "../types.js";

export type TestSpawn = Omit<SandboxSpec, "readMounts"> & {
    readonly analysisId: string;
    readonly runId: string;
    readonly stepId: string;
    readonly readMounts?: SandboxReadMounts;
};

export function spawnSession(ids: { readonly analysisId: string; readonly runId: string; readonly stepId: string }): SpawnSession {
    return {
        identity: { user: "u-test", org: "org-test" },
        scope: { kind: "analysis", analysisId: ids.analysisId, projectId: "p1" },
        provenance: { agentId: "test-agent", callPath: ["test-agent"] },
        runFrame: { runId: ids.runId, stepId: ids.stepId },
        auth: makeLocalAuth(),
    };
}

export function splitSpawn({ analysisId, runId, stepId, readMounts, ...spec }: TestSpawn, rootsDir = "/sessions"): [SpawnSession, SandboxSpec] {
    return [
        spawnSession({ analysisId, runId, stepId }),
        { ...spec, readMounts: readMounts ?? { ownRoot: join(rootsDir, analysisId), indexRoots: [], siblings: [] } },
    ];
}
