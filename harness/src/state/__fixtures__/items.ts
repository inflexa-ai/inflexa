import type { Querier } from "../db.js";
import { upsertSessionItem, upsertStepItems, type ItemOf } from "../items.js";

const PROJECT_ID = "p1";

/** Write the item of one file of a step. `path` starts with `runs/{runId}/{stepId}/`. */
export async function seedStepItem(q: Querier, analysisId: string, path: string, origin: Partial<ItemOf<"step">["origin"]> = {}): Promise<void> {
    const [, runId = "r1", stepId = "s1"] = path.split("/");
    const item: ItemOf<"step"> = {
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
    (await upsertStepItems(q, { kind: "analysis", analysisId, projectId: PROJECT_ID }, [item]))._unsafeUnwrap();
}

/** Write the item of one file that a chat wrote. */
export async function seedSessionItem(q: Querier, analysisId: string, path: string, threadId: string, hash = "sha256:aaa"): Promise<void> {
    const item: ItemOf<"thread"> = { path, sizeBytes: 1, format: null, columns: null, origin: { by: "thread", threadId, hash } };
    (await upsertSessionItem(q, { kind: "analysis", analysisId, projectId: PROJECT_ID }, item))._unsafeUnwrap();
}
