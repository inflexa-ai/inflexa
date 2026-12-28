import { gzipSync } from "node:zlib";

import { expect, it } from "bun:test";

import type { AgentSession } from "../../auth/types.js";
import { detectSets } from "../../input-scan/detect-sets.js";
import { listTree, scanListing } from "../../input-scan/scan.js";
import { memoryWorkspace } from "../../workspace/__fixtures__/read-access.js";
import { columnKey, readColumns } from "../profile-columns.js";

const SESSION: AgentSession = {
    identity: { user: "columns-test", org: "org-1" },
    scope: { kind: "analysis", analysisId: "a1", projectId: "p1" },
    provenance: { agentId: "columns-test", callPath: [] },
    auth: {},
};

// With one column, only the format of the name gives the delimiter.
const TABLE = "chain id\nA\nB\n";

it.each<[name: string, content: string | Uint8Array]>([
    ["whose header starts as another format", TABLE],
    ["whose compression is not in its name", gzipSync(TABLE)],
])("reads the column of a table that the listing did not reach, %s", async (_name, content) => {
    const { fs } = memoryWorkspace({ "in/readme.txt": "x", "late/chains.csv": content });
    const args = { session: SESSION, fs, root: "in" };
    const unlisted = [{ path: "late/chains.csv", size: content.length, version: "1", fileKey: null }];
    const { files } = await scanListing(args, { ...(await listTree(args)), truncated: true, unlisted });
    const named = { path: "late/chains.csv", column: "chain id" };

    const reads = await readColumns({ fs, session: SESSION, detected: detectSets(files) }, [named]);

    expect(reads.get(columnKey(named))).toEqual({ kind: "values", values: { distinct: 2, sample: ["A", "B"], wholeFile: true } });
});
