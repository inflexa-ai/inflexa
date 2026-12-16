import { afterEach, expect, test } from "bun:test";

import { readFileReference } from "../../../modules/harness/chat_printer.ts";
import { fakeClient } from "../../../test_support/fake_client.ts";
import { openArtifact, openArtifactFolder } from "../artifacts.ts";
import { __resetNoticesForTest } from "../notice.ts";

afterEach(() => __resetNoticesForTest());

test("a file of another analysis resolves in the open analysis by its '/<analysisId>/' path, thus the project of the open analysis decides it", async () => {
    const client = fakeClient(() => ({ status: 500, body: { error: "internal", message: "none" } }));

    const card = readFileReference({
        type: "data-file-reference",
        id: "g",
        files: [{ path: "runs/r/de.csv", fromAnalysis: { analysisId: "a2", name: "qc" } }, { path: "own.csv" }],
    });
    for (const entry of card.entries) openArtifact("a1", entry, client.opts);
    await Promise.sleep(10);

    expect(client.requests.map((r) => [r.path, r.body])).toEqual([
        ["/api/v1/analyses/a1/artifacts/resolve", { entries: [{ kind: "workspace-file", path: "/a2/runs/r/de.csv" }], materialize: true }],
        ["/api/v1/analyses/a1/artifacts/resolve", { entries: [{ kind: "workspace-file", path: "own.csv" }], materialize: true }],
    ]);
});

test("the containing folder of a sibling gallery resolves in the open analysis by its '/<analysisId>/' path", async () => {
    const client = fakeClient(() => ({ status: 500, body: { error: "internal", message: "none" } }));

    const card = readFileReference({
        type: "data-file-reference",
        id: "g",
        files: [
            { path: "runs/r/a.png", fromAnalysis: { analysisId: "a2", name: "qc" } },
            { path: "runs/r/b.png", fromAnalysis: { analysisId: "a2", name: "qc" } },
        ],
    });
    expect(card.folderPath).toBe("/a2/runs/r");
    if (card.folderPath !== undefined) openArtifactFolder("a1", card.folderPath, client.opts);
    await Promise.sleep(10);

    expect(client.requests.map((r) => [r.path, r.body])).toEqual([
        ["/api/v1/analyses/a1/artifacts/resolve", { entries: [{ kind: "workspace-file", path: "/a2/runs/r" }], materialize: true }],
    ]);
});
