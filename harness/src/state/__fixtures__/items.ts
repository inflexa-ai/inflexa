import type { FolderShape } from "../../input-scan/datasets.js";
import type { Querier } from "../db.js";
import { upsertSessionOutput, upsertStepOutputs, type OutputOf } from "../outputs.js";

const PROJECT_ID = "p1";

/** Write the item of one file of a step. `path` starts with `runs/{runId}/{stepId}/`. */
export async function seedStepItem(q: Querier, analysisId: string, path: string, origin: Partial<OutputOf<"step">["origin"]> = {}): Promise<void> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    const item: OutputOf<"step"> = {
        path,
        sizeBytes: 128,
        format: null,
        columns: null,
        kind: "file",
        origin: {
            by: "step",
            runId,
            stepId,
            stepTitle: stepId,
            role: "output",
            hash: "sha256:aaa",
            artifactType: "output",
            template: null,
            linkTarget: null,
            ...origin,
        },
    };
    (await upsertStepOutputs(q, { kind: "analysis", analysisId, projectId: PROJECT_ID }, [item]))._unsafeUnwrap();
}

/** Write the item of a folder dataset of a step, with three members. `path` starts with `runs/{runId}/{stepId}/`. */
export async function seedDataset(q: Querier, analysisId: string, path: string, shape: FolderShape, hash = "sha256:d"): Promise<void> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    const origin = { by: "step", runId, stepId, stepTitle: stepId, role: "output", hash, artifactType: "output", template: null, linkTarget: null } as const;
    const dataset = { ...shape, kind: "dataset", members: 3, path, sizeBytes: 30, format: null, columns: null, origin } as const;
    (await upsertStepOutputs(q, { kind: "analysis", analysisId, projectId: PROJECT_ID }, [dataset]))._unsafeUnwrap();
}

/** Write the item of one file that a chat wrote. */
export async function seedSessionItem(q: Querier, analysisId: string, path: string, threadId: string, hash = "sha256:aaa"): Promise<void> {
    const item: OutputOf<"thread"> = { path, sizeBytes: 1, format: null, columns: null, origin: { by: "thread", threadId, hash } };
    (await upsertSessionOutput(q, { kind: "analysis", analysisId, projectId: PROJECT_ID }, item))._unsafeUnwrap();
}
