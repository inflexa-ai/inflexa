/** What a step keeps of the reads of its tools for the provenance log (`provenance/workspace-reads.ts`). */

import { expect, test } from "bun:test";

import type { ReadTarget } from "../../workspace/read-access.js";
import { ProvenanceCollector } from "../collector.js";
import { createWorkspaceReadLineage, type WorkspaceRead } from "../workspace-reads.js";

const own: ReadTarget = { kind: "ok", root: { kind: "own" }, relative: "data/x.csv", canonical: "/A/data/x.csv" };
const ofProject: ReadTarget = { kind: "ok", root: { kind: "index_root", indexRootId: "s1" }, relative: "raw/y.csv", canonical: "/project/s1/raw/y.csv" };

test("each read keeps the version and the size of the whole file, and a record from before the log has none", () => {
    const collector = new ProvenanceCollector({ stepId: "s", runId: "r" });
    const lineage = createWorkspaceReadLineage({ analysisId: "A", collector });
    const reads: WorkspaceRead[] = [
        lineage.readOf({ target: own, version: "v1", size: 9 }, null),
        lineage.readOf({ target: ofProject, version: "v2", size: 3 }, Buffer.from("abc")),
        { path: "data/old.csv", hash: null },
    ];

    lineage.track(reads);

    expect(collector.getActs()).toEqual([
        { kind: "tool_read", path: "data/x.csv", version: "v1", size: 9 },
        { kind: "tool_read", path: "/project/s1/raw/y.csv", version: "v2", size: 3 },
        { kind: "tool_read", path: "data/old.csv", version: null, size: null },
    ]);
});
