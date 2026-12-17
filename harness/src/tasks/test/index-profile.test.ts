/**
 * The rows that the index of a profile writes for single files carry the deterministic facts of each file, the same
 * as the rows of the other writers: the tier by the format, and the column names of a table from its header.
 */

import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { RunSession } from "../../auth/types.js";
import type { DataProfileGroup, DataProfileResult } from "../../contracts/data-profile.js";
import { buildManifest } from "../../input-scan/scan.js";
import { claimSourceProfile } from "../../state/source-profiles.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { indexProfile } from "../data-profile.js";

const ANALYSIS_ID = "an-index-profile";

const session: RunSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
    provenance: { agentId: "data-profiler", callPath: ["data-profiler"] },
    runFrame: { runId: "data-profile", stepId: "profile" },
    auth: makeLocalAuth(),
};

function group(id: string, format: string, members: readonly { path: string; note: string }[]): DataProfileGroup {
    return {
        id,
        name: id,
        memberRepresents: `one ${id}`,
        description: `The ${id}.`,
        role: "data",
        category: "other",
        count: members.length,
        fileCount: members.length,
        totalBytes: 100,
        displayPattern: `data/inputs/${id}/<name>.${format}`,
        formats: [{ format, count: members.length }],
        memberAnnotations: [...members],
    };
}

const PROFILE: DataProfileResult = {
    summary: "Cells and their annotation tables.",
    profiledAt: "2026-12-16T00:00:00.000Z",
    groups: [
        group("cells", "h5ad", [{ path: "data/inputs/cells/x.h5ad", note: "The only matrix with raw counts." }]),
        group("sheets", "csv", [{ path: "data/inputs/sheets/s1.csv", note: "Maps each cell to its donor." }]),
    ],
    dimensions: [],
};

type FileRow = { entry: string; tier: string | null; columns: string[] | null };

const embedding = { dimensions: 3, embed: (texts: readonly string[]) => okAsync(texts.map(() => [1, 0, 0])) };

describe("the index of a profile", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let root: string;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("index_profile_file_facts"));
        root = await mkdtemp(join(tmpdir(), "harness-index-profile-"));
        await mkdir(join(root, ANALYSIS_ID, "data", "inputs", "cells"), { recursive: true });
        await mkdir(join(root, ANALYSIS_ID, "data", "inputs", "sheets"), { recursive: true });
        await writeFile(join(root, ANALYSIS_ID, "data", "inputs", "cells", "x.h5ad"), Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]));
        await writeFile(join(root, ANALYSIS_ID, "data", "inputs", "sheets", "s1.csv"), "cell_id,donor,batch\nc1,d1,b1\n");
    });
    afterAll(async () => {
        await drop();
        await rm(root, { recursive: true, force: true });
    });

    it("gives an annotated raw file the raw tier, and an annotated table its column names", async () => {
        const resolveWorkspaceRoot = (id: string) => Promise.resolve(join(root, id));
        const workspaceFs = createWorkspaceFilesystem({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot });

        await indexProfile({
            deps: { pool, embedding, workspaceFs },
            owner: { kind: "analysis", analysisId: ANALYSIS_ID, projectId: "p1" },
            root: "",
            session,
            profile: { record: PROFILE, scan: buildManifest("data/inputs", [], false) },
            logger: silentLogger,
        });

        const { rows } = await pool.query<FileRow>(
            "SELECT entry, tier, columns FROM cortex_file_index WHERE analysis_id = $1 AND type = 'input' ORDER BY entry",
            [ANALYSIS_ID],
        );
        expect(rows).toEqual([
            { entry: "data/inputs/cells/x.h5ad", tier: "raw", columns: null },
            { entry: "data/inputs/sheets/s1.csv", tier: null, columns: ["cell_id", "donor", "batch"] },
        ]);
    });

    it("gives each annotated table its column names, past any count of tables", async () => {
        const analysisId = "an-many-tables";
        const members = Array.from({ length: 300 }, (_, i) => ({ path: `data/inputs/t/t${i}.csv`, note: `Table ${i}.` }));
        await mkdir(join(root, analysisId, "data", "inputs", "t"), { recursive: true });
        for (const member of members) await writeFile(join(root, analysisId, member.path), "gene,count\nTP53,1\n");
        const resolveWorkspaceRoot = (id: string) => Promise.resolve(join(root, id));
        const workspaceFs = createWorkspaceFilesystem({ resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW), resolveWorkspaceRoot });

        await indexProfile({
            deps: { pool, embedding, workspaceFs },
            owner: { kind: "analysis", analysisId, projectId: "p1" },
            root: "",
            session: { ...session, scope: { kind: "analysis", analysisId, projectId: "p1" } },
            profile: { record: { ...PROFILE, groups: [group("tables", "csv", members)] }, scan: buildManifest("data/inputs", [], false) },
            logger: silentLogger,
        });

        const { rows } = await pool.query<{ columns: string[] | null }>("SELECT columns FROM cortex_file_index WHERE analysis_id = $1 AND type = 'input'", [
            analysisId,
        ]);
        expect(rows).toHaveLength(members.length);
        expect(rows.filter((row) => row.columns === null)).toEqual([]);
    });

    it("reads the headers of the tables of a source with one view", async () => {
        const sourceId = "src-tables";
        const hostPath = join(root, "sources", sourceId);
        const members = ["a", "b", "c"].map((name) => ({ path: `/project/${sourceId}/t/${name}.csv`, note: `Table ${name}.` }));
        await mkdir(join(hostPath, "files", "t"), { recursive: true });
        for (const name of ["a", "b", "c"]) await writeFile(join(hostPath, "files", "t", `${name}.csv`), "gene,count\nTP53,1\n");
        (await claimSourceProfile(pool, sourceId, "wf-src-tables"))._unsafeUnwrap();
        let portCalls = 0;
        const workspaceFs = createWorkspaceFilesystem({
            resolveProjectView: () => {
                portCalls++;
                return Promise.resolve({
                    project: { sources: [{ sourceId, name: "Tables", root: { hostPath } }] },
                    siblings: [],
                    readable: { kind: "only", analysisIds: [] },
                });
            },
            resolveWorkspaceRoot: () => Promise.reject(new Error("a source scope resolves no analysis root")),
        });

        await indexProfile({
            deps: { pool, embedding, workspaceFs },
            owner: { kind: "source", sourceId },
            root: `/project/${sourceId}`,
            session: { ...session, scope: { kind: "source", sourceId } },
            profile: { record: { ...PROFILE, groups: [group("tables", "csv", members)] }, scan: buildManifest(`/project/${sourceId}`, [], false) },
            logger: silentLogger,
        });

        const { rows } = await pool.query<{ entry: string; columns: string[] | null }>(
            "SELECT entry, columns FROM cortex_file_index WHERE source_id = $1 AND type = 'input' ORDER BY entry",
            [sourceId],
        );
        expect(rows).toEqual(["a", "b", "c"].map((name) => ({ entry: `t/${name}.csv`, columns: ["gene", "count"] })));
        expect(portCalls).toBe(1);
    });
});
