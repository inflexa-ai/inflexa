/**
 * The settle notice of the data-profile deps, driven through the workflow body
 * against a real ledger (data-profile-observation spec): one call for each
 * settled claim, none for a refused stamp, and a failed notice leaves the row.
 * The empty profile of an analysis also deletes the notes and the items of its earlier inputs.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { errAsync, okAsync } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { makeFakeSandboxClient } from "../../agents/sandbox/__fixtures__/deps.js";
import { silentLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import { createInMemoryCatalog, testCatalogServices } from "../../catalog/memory.js";
import type { RunSession } from "../../auth/types.js";
import { defaultKindRegistry } from "../../inbox/kinds.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import { fakeLeases, leaseOverClient } from "../../sandbox/__fixtures__/leases.js";
import type { BoundLease } from "../../sandbox/leases.js";
import { loadDataProfileStatus, tryStartDataProfile } from "../../state/data-profile.js";
import { replaceProfileNotes, upsertNotes } from "../../state/file-notes.js";
import { upsertListedItems, upsertStepItems } from "../../state/items.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";
import { runDataProfileBody, type DataProfileDeps, type DataProfileSettlement, type NotifyDataProfileSettled } from "../data-profile.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";

const inputSummary = { count: 1, totalBytes: 30, signature: { count: 1, digest: "d1" } };
const emptySummary = { count: 0, totalBytes: 0, signature: { count: 0, digest: "d0" } };

function runSession(analysisId: string): RunSession {
    return {
        identity: { user: "u-1", org: "org-1" },
        scope: { kind: "analysis", analysisId, projectId: "p1" },
        provenance: { agentId: "data-profiler", callPath: ["data-profiler"] },
        runFrame: { runId: "data-profile", stepId: "profile" },
        auth: makeLocalAuth(),
    };
}

describe("the settle notice of the data profile", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let root: string;
    let counter = 0;

    beforeAll(async () => {
        ({ pool, drop } = await withSchema("profile_settle_notice"));
    });
    afterAll(async () => {
        await drop();
    });
    beforeEach(async () => {
        root = await mkdtemp(join(tmpdir(), "harness-profile-settle-"));
    });
    afterEach(async () => {
        await rm(root, { recursive: true, force: true });
    });

    /** A seeded analysis whose profile row is `running`, or `failed` when the claim is not taken. */
    async function seedAnalysis(claim: boolean): Promise<string> {
        const analysisId = `an-settle-${counter++}`;
        const now = new Date().toISOString();
        await pool.query({
            text: `INSERT INTO cortex_analysis_state (analysis_id, status, data_profile_status, seed_input_count, created_at, updated_at)
                   VALUES ($1, 'active', 'pending', 1, $2, $2)`,
            values: [analysisId, now],
        });
        if (claim) (await tryStartDataProfile(pool, analysisId))._unsafeUnwrap();
        else await pool.query("UPDATE cortex_analysis_state SET data_profile_status = 'failed' WHERE analysis_id = $1", [analysisId]);
        const inputDir = join(root, analysisId, "data", "inputs", "f1");
        await mkdir(inputDir, { recursive: true });
        // An HDF5 input makes the body acquire before its agent, thus a refused grant fails the profile.
        await writeFile(join(inputDir, "cells.h5ad"), Buffer.from([0x89, 0x48, 0x44, 0x46, 0x0d, 0x0a, 0x1a, 0x0a]));
        return analysisId;
    }

    function depsWith(lease: BoundLease, notifyDataProfileSettled: NotifyDataProfileSettled | undefined): DataProfileDeps {
        return {
            logger: silentLogger,
            // The profile body reaches the provider only inside the sandbox agent loop, which no case here enters.
            provider: unusedChatProvider(),
            pool,
            leases: fakeLeases(lease),
            workspaceFs: createWorkspaceFilesystem(
                diskReads({
                    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                    resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id)),
                }),
            ),
            resolveWorkspaceRoot: (id) => Promise.resolve(join(root, id)),
            model: "test-model",
            runAuthorizer: {
                authorize: () => {
                    throw new Error("the body never authorizes");
                },
                revoke: () => okAsync(undefined),
                revokeByMandateId: () => okAsync(undefined),
                suspend: () => okAsync(undefined),
                renew: () => okAsync(undefined),
            },
            services: testCatalogServices(createInMemoryCatalog()),
            // The embedder is read only when the body indexes a profile, which no case here reaches.
            embedding: { dimensions: 3, embed: () => okAsync([]) },
            notifyDataProfileSettled,
        };
    }

    const machine = { sandboxId: "sb-test", host: "127.0.0.1", port: 8765, backend: "docker" as const };
    // The body acquires its lease before it fails, thus only the grant matters.
    const refusingSandbox = leaseOverClient(makeFakeSandboxClient(), machine, { grant: () => ({ kind: "refused", reason: "labels_unavailable" }) });
    // The empty-manifest path settles before any acquire, thus the lease is never read.
    const unusedSandbox = leaseOverClient(makeFakeSandboxClient(), machine);

    function recordingNotice(): { notify: NotifyDataProfileSettled; settlements: DataProfileSettlement[] } {
        const settlements: DataProfileSettlement[] = [];
        return {
            settlements,
            notify: (settlement) => {
                settlements.push(settlement);
                return okAsync(undefined);
            },
        };
    }

    it("sends one settlement of a completed claim, with the stamped time", async () => {
        const analysisId = await seedAnalysis(true);
        const { notify, settlements } = recordingNotice();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, depsWith(unusedSandbox, notify));

        const row = (await loadDataProfileStatus(pool, analysisId))._unsafeUnwrap();
        expect(row?.status).toBe("completed");
        const completedAt = row?.completedAt;
        if (typeof completedAt !== "string") throw new Error("the row carries a stamped time");
        expect(settlements).toEqual([{ analysisId, status: "completed", completedAt }]);
    });

    it("deletes the notes and the items of the earlier inputs when the analysis has no input file, and keeps those of a step", async () => {
        const analysisId = await seedAnalysis(true);
        const owner = { kind: "analysis" as const, analysisId, projectId: "p1" };
        const input = {
            path: "data/inputs/a.csv",
            sizeBytes: 1,
            format: "csv",
            columns: null,
            kind: "file",
            version: "1",
            modifiedAt: "2026-12-01T00:00:00.000Z",
        } as const;
        (await upsertListedItems(pool, owner, [input]))._unsafeUnwrap();
        const origin = { by: "step", runId: "r1", stepId: "de", stepTitle: "DE", role: "output", hash: "h", artifactType: "output", template: null } as const;
        const output = "runs/r1/de/output/de.csv";
        (await upsertStepItems(pool, owner, [{ path: output, sizeBytes: 1, format: "csv", columns: null, kind: "file", origin }]))._unsafeUnwrap();
        const note = { description: "d", kind: "result-table" } as const;
        const group = { target: "group", key: "group/reads", name: "reads", pattern: "{}", files: 2, note, header: null } as const;
        (await replaceProfileNotes(pool, owner, [[{ note: group, embedding: null }]]))._unsafeUnwrap();
        (await upsertNotes(pool, owner, [{ note: { target: "item", path: output, note }, embedding: null }]))._unsafeUnwrap();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, depsWith(unusedSandbox, undefined));

        const keysOf = async (statement: string): Promise<string[]> => (await pool.query<{ key: string }>(statement, [analysisId])).rows.map((row) => row.key);
        expect(await keysOf("SELECT key FROM cortex_file_notes WHERE owner_id = $1")).toEqual([output]);
        expect(await keysOf("SELECT path AS key FROM cortex_items WHERE owner_id = $1")).toEqual([output]);
    });

    it("sends one settlement of a failed claim, with the stamped time", async () => {
        const analysisId = await seedAnalysis(true);
        const { notify, settlements } = recordingNotice();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary }, depsWith(refusingSandbox, notify));

        const row = (await loadDataProfileStatus(pool, analysisId))._unsafeUnwrap();
        expect(row?.status).toBe("failed");
        const completedAt = row?.completedAt;
        if (typeof completedAt !== "string") throw new Error("the row carries a stamped time");
        expect(settlements).toEqual([{ analysisId, status: "failed", completedAt }]);
    });

    it("sends nothing when the guard refuses the stamp", async () => {
        const analysisId = await seedAnalysis(false);
        const { notify, settlements } = recordingNotice();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, depsWith(unusedSandbox, notify));

        expect(settlements).toEqual([]);
        expect((await loadDataProfileStatus(pool, analysisId))._unsafeUnwrap()?.status).toBe("failed");
    });

    it("keeps the settled row when the notice gives an err", async () => {
        const analysisId = await seedAnalysis(true);
        let calls = 0;
        const failing: NotifyDataProfileSettled = () => {
            calls += 1;
            return errAsync({ reason: "the store is down" });
        };

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, depsWith(unusedSandbox, failing));

        expect(calls).toBe(1);
        expect((await loadDataProfileStatus(pool, analysisId))._unsafeUnwrap()?.status).toBe("completed");
    });

    /** The deps of a profile whose end goes to the inbox of its thread, and the threads that its end woke. */
    function depsWithItems(): { deps: DataProfileDeps; woken: string[] } {
        const woken: string[] = [];
        const wake = (threadId: string): Promise<void> => {
            woken.push(threadId);
            return Promise.resolve();
        };
        return { deps: { ...depsWith(unusedSandbox, undefined), profileItems: { pool, kinds: defaultKindRegistry(), wake } }, woken };
    }

    it("puts profile.ended into the thread of the trigger, and wakes it", async () => {
        const analysisId = await seedAnalysis(true);
        const { deps, woken } = depsWithItems();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary, threadId: `chat-${analysisId}` }, deps);

        const { rows } = await pool.query<{ kind: string; wake: boolean; payload: Record<string, unknown> }>(
            "SELECT kind, wake, payload FROM cortex_inbox_items WHERE thread_id = $1",
            [`chat-${analysisId}`],
        );
        expect(rows).toEqual([
            {
                kind: "profile.ended",
                wake: true,
                payload: { analysisId, profileId: "data-profile", state: "ready", summary: "The analysis has no input files." },
            },
        ]);
        expect(woken).toEqual([`chat-${analysisId}`]);
    });

    it("puts no item when the guard refuses the stamp", async () => {
        const analysisId = await seedAnalysis(false);
        const { deps, woken } = depsWithItems();

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary, threadId: `chat-${analysisId}` }, deps);

        const { rows } = await pool.query("SELECT 1 FROM cortex_inbox_items WHERE thread_id = $1", [`chat-${analysisId}`]);
        expect(rows).toEqual([]);
        expect(woken).toEqual([]);
    });

    it("puts no item for a profile with no thread", async () => {
        const analysisId = await seedAnalysis(true);
        const deps: DataProfileDeps = {
            ...depsWith(unusedSandbox, undefined),
            profileItems: { pool, kinds: defaultKindRegistry(), wake: () => Promise.reject(new Error("no thread to wake")) },
        };

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, deps);

        const { rows } = await pool.query("SELECT 1 FROM cortex_inbox_items WHERE kind = 'profile.ended' AND payload->>'analysisId' = $1", [analysisId]);
        expect(rows).toEqual([]);
    });

    it("settles as before when the deps bind no notice", async () => {
        const analysisId = await seedAnalysis(true);

        await runDataProfileBody({ analysisId, runSession: runSession(analysisId), inputSummary: emptySummary }, depsWith(unusedSandbox, undefined));

        expect((await loadDataProfileStatus(pool, analysisId))._unsafeUnwrap()?.status).toBe("completed");
    });
});
