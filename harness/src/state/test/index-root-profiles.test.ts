/**
 * The rows of `cortex_index_root_profiles`: the checks of the table, the claim of a start, the start time, the end with
 * its next attempt, the status that a reader sees, the empty profile, the facts write, the reads, and the delete. Each
 * test runs against the real `dbos.workflow_status` of a launched engine.
 */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { okAsync } from "neverthrow";
import type { Pool, PoolClient } from "pg";
import { z } from "zod";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { planRecording, workOf } from "../../__tests__/setup/plan-work.js";
import { setupDbosForTests } from "../../__tests__/setup/dbos.js";
import { completeEmpty } from "../__fixtures__/index-root-profiles.js";
import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import type { DataProfileResult } from "../../contracts/data-profile.js";
import { tryMutation, withTransaction, type TransactionQuerier } from "../../lib/db-result.js";
import type { Querier } from "../db.js";
import { replaceProfileNotes, type NoteWrite, type ProfileNote } from "../file-notes.js";
import { deleteListedFiles, upsertListedFiles, type ListedFile } from "../listed-files.js";
import {
    beginIndexRootProfile,
    claimIndexRootProfile,
    claimWaitingWords,
    deleteIndexRootProfiles,
    endIndexRootProfile,
    ensureIndexRootRow,
    INDEX_ROOT_ID_PAGE_MAX,
    listIndexRootProfileIds,
    lockIndexRootProfiles,
    queryUnreadIndexRoots,
    readBoundedIndexRootProfiles,
    readIndexRootProfiles,
    readWaitingIndexRoots,
    recordIndexRootListing,
    readAttemptState,
    setIndexRootProtected,
    updateIndexRootFacts,
    type IndexRootProfile,
    type IndexRootProfileClaim,
    type IndexRootProfileEnd,
    type IndexRootProfileEnding,
    type LastProfileAttempt,
    type NotesLanding,
} from "../index-root-profiles.js";

const RESULT = profileResult([fileItem("counts.csv", null)]);

const NO_SEARCH_ROWS = { columns: [], groups: [], members: [], versions: new Map<string, string>() } as const;

/** A facts write of a refresh over the row that it saw. */
async function saveSeen(indexRootId: string, seen: IndexRootProfile | undefined, result: DataProfileResult, completeListing = true): Promise<boolean> {
    if (seen === undefined) throw new Error(`no row to see: ${indexRootId}`);
    return (await updateIndexRootFacts(pool, indexRootId, { seen, completeListing, describesAll: false }, result, NO_SEARCH_ROWS))._unsafeUnwrap();
}

let pool: Pool;
/** The workflow rows of the test, which go after it, because `dbos.workflow_status` is shared. */
const workflows = new Set<string>();

async function workflow(q: TransactionQuerier, workflowId: string, status: string): Promise<void> {
    workflows.add(workflowId);
    await q.query(
        `INSERT INTO dbos.workflow_status (workflow_uuid, status, name) VALUES ($1, $2, 'index-root-profile')
         ON CONFLICT (workflow_uuid) DO UPDATE SET status = EXCLUDED.status`,
        [workflowId, status],
    );
}

/** The claim and the workflow row in one transaction, as a launch commits them. */
function claimIn(client: TransactionQuerier, indexRootId: string, workflowId: string): ReturnType<typeof claimIndexRootProfile> {
    return claimIndexRootProfile(client, indexRootId, workflowId).andThen((claimed) =>
        claimed.kind === "requested" ? okAsync(claimed) : tryMutation("test.workflow", () => workflow(client, workflowId, "PENDING")).map(() => claimed),
    );
}

async function claim(indexRootId: string, workflowId: string): Promise<IndexRootProfileClaim> {
    return (await withTransaction(pool, "test.claim", (client) => claimIn(client, indexRootId, workflowId)))._unsafeUnwrap();
}

async function end(indexRootId: string, workflowId: string, ending: IndexRootProfileEnding): Promise<IndexRootProfileEnd> {
    return (
        await withTransaction(pool, "test.end", (client) => endIndexRootProfile(client, indexRootId, workflowId, ending, `${workflowId}-next`))
    )._unsafeUnwrap();
}

const complete = (indexRootId: string, workflowId: string, result: DataProfileResult | null = RESULT): Promise<IndexRootProfileEnd> =>
    end(indexRootId, workflowId, { status: "completed", result, attempt: null, rewritten: false });

const fail = (indexRootId: string, workflowId: string, reason: string): Promise<IndexRootProfileEnd> =>
    end(indexRootId, workflowId, { status: "failed", reason, failedListing: null });

async function read(indexRootId: string): Promise<IndexRootProfile | undefined> {
    return (await readIndexRootProfiles(pool, [indexRootId]))._unsafeUnwrap()[0];
}

async function stored(indexRootId: string): Promise<Record<string, unknown> | undefined> {
    return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_index_root_profiles WHERE index_root_id = $1", [indexRootId])).rows[0];
}

/** Wait until a statement on the profiles waits for a lock. The wait is on the server. */
async function aStatementWaits(): Promise<void> {
    for (let waited = false; !waited;) {
        const { rows } = await pool.query<{ waited: boolean }>(
            `SELECT pg_sleep(0.02) IS NOT NULL AND EXISTS (
                 SELECT FROM pg_stat_activity
                 WHERE wait_event_type = 'Lock' AND datname = current_database() AND pid <> pg_backend_pid()
                   AND query LIKE '%cortex_index_root_profiles%') AS waited`,
        );
        waited = rows[0]?.waited ?? false;
    }
}

/** Run `held` in an open transaction, start `other`, and commit only when `other` waits for a lock. */
async function behind<T>(held: (client: PoolClient) => Promise<unknown>, other: () => Promise<T>): Promise<T> {
    const client = await pool.connect();
    try {
        await client.query("BEGIN");
        await held(client);
        const waiting = other();
        await aStatementWaits();
        await client.query("COMMIT");
        return await waiting;
    } finally {
        client.release();
    }
}

/** The note of a group, as a profile writes it. */
function groupNote(key: string): NoteWrite<ProfileNote> {
    return { note: { target: "group", key, name: key, pattern: key, files: 1, note: null, header: null }, embedding: [1, 0, 0], textDigest: null };
}

/** The note of a group with words, which a write of facts keeps. */
function describedGroupNote(key: string): NoteWrite<ProfileNote> {
    return {
        note: { target: "group", key, name: key, pattern: key, files: 1, note: { description: "words", kind: "result-table" }, header: null },
        embedding: [1, 0, 0],
        textDigest: null,
    };
}

describe("the ledger of the index root profiles", () => {
    let drop: () => Promise<void>;

    beforeEach(async () => {
        const rig = await setupDbosForTests("index_root_profiles");
        pool = rig.pool;
        drop = () => rig.drop();
    });

    afterEach(async () => {
        await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = ANY($1)", [[...workflows]]);
        workflows.clear();
        await drop();
    });

    describe("the checks of the table", () => {
        it.each([["a/b"], [".."], ["."], ["project"], [""], ["a b"]])("refuses the index root id %p", async (indexRootId) => {
            const claimed = await withTransaction(pool, "test.claim", (client) => claimIn(client, indexRootId, "wf-1"));
            expect(claimed._unsafeUnwrapErr()).toMatchObject({ type: "constraint_violation", constraint: "cortex_index_root_profiles_index_root_id_check" });
        });

        it("takes an index root id with each character of a safe id", async () => {
            expect(await claim("Src_1.v-2", "wf-1")).toEqual({ kind: "claimed", deadWorkflowId: null });
        });

        it("refuses a running row with no workflow, a completed row with no completion time, and an unknown state", async () => {
            const insert = (values: string): Promise<unknown> =>
                pool.query(`INSERT INTO cortex_index_root_profiles (index_root_id, status, workflow_id, completed_at) VALUES ${values}`);
            await expect(insert("('s1', 'running', NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_index_root_profiles_running_check" });
            await expect(insert("('s1', 'completed', NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_index_root_profiles_completed_check" });
            await expect(insert("('s1', 'queued', NULL, NULL)")).rejects.toMatchObject({ constraint: "cortex_index_root_profiles_status_check" });
        });

        it("refuses an attempt digest with no count, a negative count, and an attempt error with the count 0", async () => {
            const insert = (values: string): Promise<unknown> =>
                pool.query(`INSERT INTO cortex_index_root_profiles (index_root_id, status, attempt_digest, attempt_failures, attempt_at, attempt_error)
                            VALUES ${values}`);
            const refusal = { constraint: "cortex_index_root_profiles_attempt_check" };
            await expect(insert("('s1', 'pending', 'a', NULL, now(), NULL)")).rejects.toMatchObject(refusal);
            await expect(insert("('s1', 'pending', 'a', NULL, NULL, NULL)")).rejects.toMatchObject(refusal);
            await expect(insert("('s1', 'pending', NULL, 1, NULL, NULL)")).rejects.toMatchObject(refusal);
            await expect(insert("('s1', 'pending', 'a', -1, now(), NULL)")).rejects.toMatchObject(refusal);
            await expect(insert("('s1', 'pending', 'a', 0, now(), 'boom')")).rejects.toMatchObject(refusal);
        });
    });

    describe("the claim", () => {
        it("makes a running row with no times, and keeps the earlier result at the next claim", async () => {
            expect(await claim("s1", "wf-1")).toEqual({ kind: "claimed", deadWorkflowId: null });
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-1", requested: false, startedAt: null, completedAt: null });

            await fail("s1", "wf-1", "boom");
            await claim("s1", "wf-2");
            await complete("s1", "wf-2");
            await claim("s1", "wf-3");
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-3", error: null, result: RESULT, completedAt: null });
        });

        it("gives one claim and 7 requests to 8 claims of an absent row at one time", async () => {
            const claims = await Promise.all(Array.from({ length: 8 }, (_, n) => claim("s1", `wf-${n}`)));

            expect(claims.filter((made) => made.kind === "claimed")).toHaveLength(1);
            expect(claims.filter((made) => made.kind === "requested")).toHaveLength(7);
            expect(await read("s1")).toMatchObject({ status: "running", requested: true });
        });

        it("waits for the commit of an open claim of an absent row", async () => {
            const second = await behind(
                async (client) => (await claimIn(client, "s1", "wf-1"))._unsafeUnwrap(),
                () => claim("s1", "wf-2"),
            );

            expect(second).toEqual({ kind: "requested" });
            expect(await read("s1")).toMatchObject({ workflowId: "wf-1", requested: true });
        });
    });

    describe("the start time", () => {
        it("is written one time, and only on the row of its own attempt", async () => {
            await claim("s1", "wf-1");
            (await beginIndexRootProfile(pool, "s1", "wf-other"))._unsafeUnwrap();
            expect((await read("s1"))?.startedAt).toBeNull();

            (await beginIndexRootProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            const startedAt = (await read("s1"))?.startedAt ?? "";
            expect(new Date(startedAt).toISOString()).toBe(startedAt);

            (await beginIndexRootProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            expect((await read("s1"))?.startedAt).toBe(startedAt);
        });
    });

    describe("the end", () => {
        it("writes the result with the times that it gives, and a failure keeps the earlier result", async () => {
            await claim("s1", "wf-1");
            (await beginIndexRootProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            const ended = await complete("s1", "wf-1");
            const row = await read("s1");
            expect(ended).toEqual({ kind: "ended", startedAt: row?.startedAt ?? "", completedAt: row?.completedAt ?? "" });
            expect(row).toMatchObject({ status: "completed", result: RESULT, error: null, workflowId: "wf-1" });

            await claim("s1", "wf-2");
            const failed = await fail("s1", "wf-2", "boom");
            expect(failed.kind === "ended" && failed.startedAt === failed.completedAt).toBe(true);
            expect(await read("s1")).toMatchObject({ status: "failed", error: "boom", result: RESULT });
        });

        it("makes the row the claim of the next attempt when a request came, and a second end of the first is lost", async () => {
            await claim("s1", "wf-1");
            (await beginIndexRootProfile(pool, "s1", "wf-1"))._unsafeUnwrap();
            await claim("s1", "wf-2");

            expect((await complete("s1", "wf-1")).kind).toBe("next");
            await workflow(pool, "wf-1-next", "ENQUEUED");
            expect(await read("s1")).toMatchObject({
                status: "running",
                workflowId: "wf-1-next",
                requested: false,
                startedAt: null,
                completedAt: null,
                result: RESULT,
            });
            expect(await complete("s1", "wf-1")).toEqual({ kind: "lost" });
            expect(await complete("gone", "wf-1")).toEqual({ kind: "lost" });
        });

        it("sees the request of a claim that holds the row, and a claim that waits for it starts after it", async () => {
            await claim("s1", "wf-1");
            const ended = await behind(
                async (client) => (await claimIn(client, "s1", "wf-2"))._unsafeUnwrap(),
                () => complete("s1", "wf-1"),
            );
            expect(ended.kind).toBe("next");

            await claim("s2", "wf-3");
            const after = await behind(
                async (client) =>
                    (
                        await endIndexRootProfile(client, "s2", "wf-3", { status: "completed", result: null, attempt: null, rewritten: false }, "wf-4")
                    )._unsafeUnwrap(),
                () => claim("s2", "wf-5"),
            );
            expect(after).toEqual({ kind: "claimed", deadWorkflowId: null });
        });

        it("never reads as failed to a reader beside the end and the end of its workflow", async () => {
            const seen = new Set<string>();
            for (let round = 0; round < 25; round++) {
                await claim("s1", `wf-${round}`);
                const stop = new AbortController();
                const reader = (async () => {
                    while (!stop.signal.aborted) seen.add((await read("s1"))?.status ?? "absent");
                })();
                await complete("s1", `wf-${round}`);
                await workflow(pool, `wf-${round}`, "SUCCESS");
                stop.abort();
                await reader;
            }
            expect([...seen].filter((status) => status !== "running" && status !== "completed")).toEqual([]);
        });
    });

    describe("the last attempt", () => {
        let attempts = 0;

        /** Claim `s1` and end the attempt. */
        async function attempt(ending: IndexRootProfileEnding): Promise<void> {
            const workflowId = `wf-${++attempts}`;
            await claim("s1", workflowId);
            await end("s1", workflowId, ending);
        }

        const LISTED_AT = "2026-12-01 10:00:00.123456+00";

        const failed = (digest: string, reason = "boom", listedAt = LISTED_AT): IndexRootProfileEnding => ({
            status: "failed",
            reason,
            failedListing: { digest, listedAt },
        });

        const completed = (succeeded: boolean, digest = RESULT.inputSignature.digest, listedAt = LISTED_AT): IndexRootProfileEnding => ({
            status: "completed",
            result: RESULT,
            attempt: { digest, listedAt, succeeded },
            rewritten: false,
        });

        const state = async ({ digest = "a", outputFolders = [] }: { readonly digest?: string; readonly outputFolders?: readonly string[] } = {}) =>
            (await readAttemptState(pool, "s1", { digest, outputFolders, workflowId: "wf-asking" }))._unsafeUnwrap();

        const last = async (): Promise<LastProfileAttempt | null> => (await state()).last;

        const columns = async (): Promise<unknown> =>
            (
                await pool.query(
                    `SELECT attempt_digest AS digest, attempt_failures AS failures, attempt_at::timestamptz = $1::timestamptz AS at_listing,
                            attempt_error AS error
                     FROM cortex_index_root_profiles WHERE index_root_id = 's1'`,
                    [LISTED_AT],
                )
            ).rows[0];

        const NONE = { digest: null, failures: null, at_listing: null, error: null };

        it("gives the time of the database with no row and with no attempt", async () => {
            const bare = await state();
            expect(bare.last).toBeNull();
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            const pending = await state();
            expect(pending.last).toBeNull();

            const { rows } = await pool.query<{ ordered: boolean }>("SELECT $1::timestamptz < $2::timestamptz AS ordered", [bare.now, pending.now]);
            expect(rows).toEqual([{ ordered: true }]);
        });

        it("holds the time of the listing and the error after each kind of end", async () => {
            await attempt(failed("a"));
            expect(await columns()).toEqual({ digest: "a", failures: 1, at_listing: true, error: "boom" });

            await attempt({ status: "unchanged" });
            expect(await columns()).toEqual({ digest: "a", failures: 1, at_listing: true, error: "boom" });

            await attempt({ status: "failed", reason: "outage", failedListing: null });
            expect(await columns()).toEqual({ digest: "a", failures: 1, at_listing: true, error: "boom" });

            await attempt(completed(false, "a"));
            expect(await columns()).toEqual({ digest: "a", failures: 2, at_listing: true, error: null });

            await attempt(completed(true, "a"));
            expect(await columns()).toEqual({ digest: "a", failures: 0, at_listing: true, error: null });

            await attempt({ status: "completed", result: null, attempt: null, rewritten: false });
            expect(await columns()).toEqual(NONE);
        });

        /** Write the listed items of `s1`: a file, or a dataset for a path in `datasets`. */
        async function items(paths: readonly string[], version = "v1", datasets: readonly string[] = []): Promise<void> {
            const listed = paths.map((path): ListedFile => {
                const file = { path, sizeBytes: 1, format: null, columns: null, version, modifiedAt: "2026-12-01T00:00:00.000Z", fileKey: null };
                return datasets.includes(path) ? { ...file, kind: "dataset", dataset: "zarr", members: 2 } : { ...file, kind: "file" };
            });
            (await upsertListedFiles(pool, "s1", listed))._unsafeUnwrap();
        }

        /** A success whose listing is the items of now. */
        async function succeed(): Promise<void> {
            await attempt(completed(true, "a", (await state()).now));
        }

        const newer = async (outputFolders: readonly string[] = []): Promise<boolean | undefined> => (await state({ outputFolders })).last?.hasNewerItem;

        it("has no newer item right after a listing, also when a write gives the same version again", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await items(["a.csv", "b.csv"]);
            await succeed();
            await items(["a.csv", "b.csv"]);

            expect(await newer()).toBe(false);
        });

        it("has a newer item for one that was deleted and written again", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await items(["a.csv"]);
            await succeed();

            (await deleteListedFiles(pool, "s1", ["a.csv"], []))._unsafeUnwrap();
            expect(await newer()).toBe(false);
            await items(["a.csv"]);

            expect(await newer()).toBe(true);
        });

        it("has a newer item for a new version", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await items(["a.csv"]);
            await succeed();

            await items(["a.csv"], "v2");

            expect(await newer()).toBe(true);
        });

        it("does not count a new item in an output folder, or a dataset whose path is the folder", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await succeed();

            await items(["out/a1/table.csv", "out/b_%"], "v1", ["out/b_%"]);

            expect(await newer(["out/a1", "out/b_%"])).toBe(false);
            expect(await newer(["out/a1"])).toBe(true);
        });

        it("counts an item of a sibling folder with the same prefix", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await succeed();

            await items(["out/a10/table.csv"]);

            expect(await newer(["out/a1"])).toBe(true);
        });

        it("asks for no newer item after a success over another digest", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await attempt(completed(true, "a"));
            await items(["new.csv"]);

            expect((await state({ digest: "b" })).last).toMatchObject({ digest: "a", failures: 0, hasNewerItem: false });
        });

        it("has a newer item also after a failed attempt over the digest of the listing", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            await items(["a.csv"]);
            await attempt(failed("a", "boom", (await state()).now));
            expect((await state({ digest: "a" })).last).toMatchObject({ digest: "a", failures: 1, hasNewerItem: false });

            await items(["new.csv"]);

            expect((await state({ digest: "a" })).last).toMatchObject({ digest: "a", failures: 1, hasNewerItem: true });
        });

        it("tells a failed attempt apart from a completion that did not succeed", async () => {
            await attempt(failed("a"));
            expect(await last()).toMatchObject({ failures: 1, failed: true });

            await attempt(completed(false, "a"));
            expect(await last()).toMatchObject({ failures: 2, failed: false });
        });

        it("counts the failures in a row over one digest, and a success gives 0", async () => {
            expect(await last()).toBeNull();

            await attempt(failed("a"));
            await attempt(failed("a"));
            expect(await last()).toMatchObject({ digest: "a", failures: 2 });

            await attempt(failed("b"));
            expect(await last()).toMatchObject({ digest: "b", failures: 1 });

            await attempt(completed(true, "b"));
            expect(await last()).toMatchObject({ digest: "b", failures: 0 });
        });

        it("puts back the earlier error after a failure, and the result after a success", async () => {
            await attempt(failed("a", "first"));
            await attempt({ status: "unchanged" });
            expect(await read("s1")).toMatchObject({ status: "failed", error: "first" });
            expect(await last()).toMatchObject({ digest: "a", failures: 1 });

            await attempt(completed(true));
            await attempt({ status: "unchanged" });
            expect(await read("s1")).toMatchObject({ status: "completed", error: null, result: RESULT });
        });

        it("counts a completion that did not succeed with no error", async () => {
            await attempt(completed(false));
            expect(await last()).toMatchObject({ failures: 1 });

            await attempt({ status: "unchanged" });
            expect(await read("s1")).toMatchObject({ status: "completed", error: null });
        });

        it("keeps the attempt at a failure that says nothing about the files", async () => {
            await attempt(failed("a"));
            await attempt({ status: "failed", reason: "outage", failedListing: null });

            expect(await read("s1")).toMatchObject({ status: "failed", error: "outage" });
            expect(await last()).toMatchObject({ digest: "a", failures: 1 });
        });
    });

    describe("a dead workflow", () => {
        it.each([["MAX_RECOVERY_ATTEMPTS_EXCEEDED"], ["ERROR"], ["CANCELLED"], ["SUCCESS"], [null]])(
            "reads a running row whose workflow is %p as failed, changes no row, and lets the next claim take it",
            async (status) => {
                await claim("s1", "wf-1");
                await complete("s1", "wf-1");
                await claim("s1", "wf-2");
                if (status === null) await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'wf-2'");
                else await workflow(pool, "wf-2", status);
                const before = await stored("s1");

                const row = await read("s1");
                expect(row).toMatchObject({ status: "failed", result: RESULT });
                expect(row?.error).toContain("stopped before");
                expect((await readBoundedIndexRootProfiles(pool, ["s1"], 1, [{ indexRootId: "s1", protected: false }]))._unsafeUnwrap()[0]).toMatchObject({
                    status: "failed",
                    error: row?.error,
                });
                expect(await stored("s1")).toEqual(before);
                expect(await claim("s1", "wf-3")).toEqual({ kind: "claimed", deadWorkflowId: "wf-2" });
            },
        );

        it.each([["PENDING"], ["ENQUEUED"], ["DELAYED"], ["SUSPENDED"]])("reads a running row whose workflow is %s as running", async (status) => {
            await claim("s1", "wf-1");
            await workflow(pool, "wf-1", status);

            expect((await read("s1"))?.status).toBe("running");
            expect(await claim("s1", "wf-2")).toEqual({ kind: "requested" });
        });

        it("keeps the row and its workflow under a facts write, which changes the result and the times, and the next claim gives the id", async () => {
            await claim("s1", "wf-1");
            await claim("s1", "wf-2");
            await workflow(pool, "wf-1", "ERROR");
            const before = await stored("s1");
            expect(before).toMatchObject({ status: "running", requested: true, started_at: null, completed_at: null });

            expect(await saveSeen("s1", await read("s1"), RESULT)).toBe(true);

            const after = await stored("s1");
            const ofWrite = { started_at: after?.["started_at"], completed_at: after?.["completed_at"], notes_generation: after?.["notes_generation"] };
            expect(after).toEqual({ ...before, result: RESULT, ...ofWrite });
            expect(after?.["started_at"]).toBeInstanceOf(Date);
            expect(after?.["completed_at"]).toBeInstanceOf(Date);
            const row = await read("s1");
            expect(row).toMatchObject({ status: "failed", result: RESULT, workflowId: "wf-1" });
            expect(row?.error).toContain("stopped before");
            expect(await claim("s1", "wf-3")).toEqual({ kind: "claimed", deadWorkflowId: "wf-1" });
        });

        it.each([["ERROR"], [null]])("completes an empty index root over a workflow that is %p, and gives its id one time", async (status) => {
            await claim("s1", "wf-1");
            if (status === null) await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid = 'wf-1'");
            else await workflow(pool, "wf-1", status);

            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: "wf-1" });

            expect(await read("s1")).toMatchObject({ status: "completed", error: null, workflowId: null, result: null, requested: false });
            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
            expect(await claim("s1", "wf-2")).toEqual({ kind: "claimed", deadWorkflowId: null });
        });
    });

    describe("a write beside an open claim", () => {
        it("changes nothing after the commit of the claim, for a facts write that saw a pending row", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            const seen = await read("s1");

            const written = await behind(
                async (client) => (await claimIn(client, "s1", "wf-1"))._unsafeUnwrap(),
                () => saveSeen("s1", seen, RESULT),
            );

            expect(written).toBe(false);
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-1", result: null });
        });

        it("changes nothing after the commit of the claim, for a write of an empty index root", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();

            const written = await behind(
                async (client) => (await claimIn(client, "s1", "wf-1"))._unsafeUnwrap(),
                async () => (await completeEmpty(pool, "s1"))._unsafeUnwrap(),
            );

            expect(written).toEqual({ kind: "held" });
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-1" });
        });
    });

    describe("the empty profile", () => {
        it("gives absent for an index root with no row, and makes none", async () => {
            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "absent" });
            expect(await stored("s1")).toBeUndefined();
        });

        it("completes a pending row, and a settled row, with no workflow and no result", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
            const row = await read("s1");
            expect(row).toMatchObject({ status: "completed", workflowId: null, result: null, requested: false });
            expect(row?.startedAt).toBe(row?.completedAt ?? "");

            await claim("s2", "wf-1");
            await fail("s2", "wf-1", "boom");
            expect((await completeEmpty(pool, "s2"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
            expect(await read("s2")).toMatchObject({ status: "completed", error: null, workflowId: null });
        });

        it("deletes the notes of the index root in the same transaction as the empty profile, and keeps the rows of another index root", async () => {
            for (const indexRootId of ["s1", "s2"]) {
                await claim(indexRootId, `wf-${indexRootId}`);
                const row = groupNote("group/g");
                (await replaceProfileNotes(pool, indexRootId, [[row]]))._unsafeUnwrap();
                await complete(indexRootId, `wf-${indexRootId}`, RESULT);
            }

            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });

            const { rows } = await pool.query<{ index_root_id: string }>("SELECT index_root_id FROM cortex_group_notes ORDER BY index_root_id");
            expect(rows).toEqual([{ index_root_id: "s2" }]);
        });

        it("keeps the notes and the result when the caller says so, and an older replace that ends later writes nothing", async () => {
            await claim("s1", "wf-1");
            (await replaceProfileNotes(pool, "s1", [[groupNote("group/g")]]))._unsafeUnwrap();
            await complete("s1", "wf-1", RESULT);
            async function* late(): AsyncGenerator<NoteWrite<ProfileNote>[]> {
                expect((await completeEmpty(pool, "s1", true))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
                yield [groupNote("group/late")];
            }

            (await replaceProfileNotes(pool, "s1", late()))._unsafeUnwrap();

            expect(await read("s1")).toMatchObject({ status: "completed", error: null, workflowId: null, result: RESULT });
            const { rows } = await pool.query("SELECT key FROM cortex_group_notes WHERE index_root_id = 's1'");
            expect(rows).toEqual([{ key: "group/g" }]);
        });

        it("keeps the notes of a running attempt, because it completes nothing", async () => {
            await claim("s1", "wf-1");
            const row = groupNote("group/g");
            (await replaceProfileNotes(pool, "s1", [[row]]))._unsafeUnwrap();

            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "held" });

            expect((await pool.query("SELECT 1 FROM cortex_group_notes WHERE index_root_id = 's1'")).rowCount).toBe(1);
        });

        it("leaves the rows of a later profile alone, and rejects the page of an earlier replace that ends after the completion", async () => {
            await claim("s1", "wf-1");
            let release: () => void = () => undefined;
            const held = new Promise<void>((resolve) => {
                release = resolve;
            });
            let reached: () => void = () => undefined;
            const atFirstPage = new Promise<void>((resolve) => {
                reached = resolve;
            });
            async function* earlier(): AsyncGenerator<NoteWrite<ProfileNote>[]> {
                yield [groupNote("group/a")];
                reached();
                await held;
                yield [groupNote("group/b")];
            }
            const replace = replaceProfileNotes(pool, "s1", earlier());
            await atFirstPage;
            // The row of the earlier attempt settles with a failure, then the index root has no file and completes empty.
            await fail("s1", "wf-1", "orphan");
            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
            release();
            (await replace)._unsafeUnwrap();

            const { rows } = await pool.query<{ key: string }>("SELECT key FROM cortex_group_notes WHERE index_root_id = 's1'");
            expect(rows).toEqual([]);
        });

        it("deletes the row of a page that commits while the completion waits for the profile row", async () => {
            await claim("s1", "wf-1");
            await complete("s1", "wf-1", RESULT);

            // A page of a replace: it holds the share lock of the profile row, and its row is not committed.
            const page = await pool.connect();
            try {
                await page.query("BEGIN");
                await page.query("SELECT 1 FROM cortex_index_root_profiles WHERE index_root_id = 's1' FOR SHARE");
                await page.query(
                    `INSERT INTO cortex_group_notes (owner_kind, owner_id, target, key, name, pattern, files, embedding, generation)
                     VALUES ('index_root', 's1', 'group', 'group/g', 'g', 'g', 1, '[1,0,0]', nextval('cortex_notes_generation'))`,
                );

                const completion = completeEmpty(pool, "s1");
                // The wait is on the server (`pg_sleep`), and it ends when a statement of the completion waits for a lock.
                for (let waited = false; !waited;) {
                    const { rows } = await pool.query<{ waited: boolean }>(
                        `SELECT pg_sleep(0.02) IS NOT NULL AND EXISTS (
                             SELECT FROM pg_stat_activity
                             WHERE wait_event_type = 'Lock' AND pid <> pg_backend_pid() AND query LIKE '%cortex_index_root_profiles%') AS waited`,
                    );
                    waited = rows[0]?.waited ?? false;
                }
                await page.query("COMMIT");
                expect((await completion)._unsafeUnwrap()).toEqual({ kind: "completed", deadWorkflowId: null });
            } finally {
                page.release();
            }

            expect((await pool.query("SELECT 1 FROM cortex_group_notes WHERE index_root_id = 's1'")).rowCount).toBe(0);
        });

        it("clears the last attempt", async () => {
            await claim("s1", "wf-1");
            await end("s1", "wf-1", { status: "failed", reason: "boom", failedListing: { digest: "a", listedAt: "2026-12-01 10:00:00+00" } });

            (await completeEmpty(pool, "s1"))._unsafeUnwrap();

            expect((await readAttemptState(pool, "s1", { digest: "a", outputFolders: [], workflowId: "wf-asking" }))._unsafeUnwrap().last).toBeNull();
            expect(await stored("s1")).toMatchObject({ attempt_digest: null, attempt_failures: null, attempt_at: null, attempt_error: null });
        });

        it("leaves a running row to its attempt", async () => {
            await claim("s1", "wf-1");

            expect((await completeEmpty(pool, "s1"))._unsafeUnwrap()).toEqual({ kind: "held" });
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-1" });
        });
    });

    describe("the facts write", () => {
        const FACTS: DataProfileResult = { ...RESULT, overview: null, items: [] };
        const NEWER: DataProfileResult = profileResult([fileItem("newer.csv", null)]);

        /** Write `FACTS` over the row that the caller saw, and give whether the write changed the row. */
        const writeFacts = (indexRootId: string, seen: IndexRootProfile | undefined, result: DataProfileResult = FACTS): Promise<boolean> =>
            saveSeen(indexRootId, seen, result);

        /** A `pending` row of `s1`, as a caller reads it before it reads the files. */
        async function pending(): Promise<IndexRootProfile | undefined> {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            return read("s1");
        }

        /** A completed profile of `s1`, as a caller reads it before it reads the files. */
        async function completed(workflowId = "wf-1"): Promise<IndexRootProfile | undefined> {
            await claim("s1", workflowId);
            await complete("s1", workflowId, RESULT);
            return read("s1");
        }

        it("writes over the pending row that the caller saw", async () => {
            expect(await writeFacts("s1", await pending())).toBe(true);

            const row = await read("s1");
            expect(row).toMatchObject({ status: "completed", error: null, result: FACTS, workflowId: null, requested: false });
            expect(row?.startedAt).not.toBeNull();
            expect(row?.completedAt).not.toBeNull();
        });

        it("writes over the revision that the caller saw, also one with microseconds, and keeps its attempt, its start, and its notes", async () => {
            await claim("s1", "wf-1");
            (await replaceProfileNotes(pool, "s1", [[describedGroupNote("group/g")]]))._unsafeUnwrap();
            await complete("s1", "wf-1", RESULT);
            await pool.query("UPDATE cortex_index_root_profiles SET completed_at = '2026-01-02 03:04:05.678999+00' WHERE index_root_id = 's1'");
            const seen = await read("s1");
            expect(seen?.completedAt).toBe("2026-01-02T03:04:05.678Z");

            expect(await writeFacts("s1", seen)).toBe(true);

            const after = await read("s1");
            expect(after).toMatchObject({ status: "completed", result: FACTS, workflowId: "wf-1", startedAt: seen?.startedAt });
            expect(after?.completedAt).not.toBe(seen?.completedAt);
            expect((await pool.query("SELECT 1 FROM cortex_group_notes WHERE index_root_id = 's1'")).rowCount).toBe(1);
        });

        it("writes nothing over a newer completion", async () => {
            const seen = await completed();
            await claim("s1", "wf-2");
            await complete("s1", "wf-2", NEWER);
            const after = await read("s1");

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await read("s1")).toEqual(after);
        });

        it("writes nothing over a newer empty completion", async () => {
            const seen = await completed();
            (await completeEmpty(pool, "s1"))._unsafeUnwrap();
            const after = await read("s1");

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await read("s1")).toEqual(after);
            expect(after?.result).toBeNull();
        });

        it("writes nothing over a newer failed attempt that kept its result", async () => {
            const seen = await completed();
            await claim("s1", "wf-2");
            await fail("s1", "wf-2", "boom");
            const after = await read("s1");
            expect(after?.result).toEqual(seen?.result ?? null);

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await read("s1")).toEqual(after);
        });

        it("leaves a running row as it is, also for a caller that saw it run", async () => {
            const seen = await completed();
            await claim("s1", "wf-2");
            const before = await read("s1");

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await writeFacts("s1", before)).toBe(false);
            expect(await read("s1")).toEqual(before);
        });

        it("makes no row for an index root whose row a removal deleted after the read", async () => {
            const seen = await completed();
            (await deleteIndexRootProfiles(pool, ["s1"]))._unsafeUnwrap();

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await read("s1")).toBeUndefined();
        });

        it("keeps the status and the error of a failed row that did not change, and gives it the new result and a new revision", async () => {
            await claim("s1", "wf-1");
            await fail("s1", "wf-1", "boom");
            const seen = await read("s1");

            expect(await writeFacts("s1", seen)).toBe(true);
            const after = await read("s1");
            expect(after).toMatchObject({ status: "failed", error: "boom", result: FACTS, startedAt: seen?.startedAt });
            expect(after?.completedAt).not.toBe(seen?.completedAt);
            expect(await writeFacts("s1", seen, NEWER)).toBe(false);
        });

        /** A failed attempt of `s1` over `digest`, and the row as a caller then reads it. */
        async function failedOver(digest: string): Promise<IndexRootProfile | undefined> {
            await claim("s1", "wf-1");
            await end("s1", "wf-1", { status: "failed", reason: "boom", failedListing: { digest, listedAt: "2026-12-01 10:00:00+00" } });
            return read("s1");
        }

        const attemptColumns = ["attempt_digest", "attempt_failures", "attempt_at", "attempt_error"] as const;

        const attemptOf = async (): Promise<unknown[]> => {
            const row = await stored("s1");
            return attemptColumns.map((column) => row?.[column]);
        };

        it("keeps the attempt at a write with the same digest", async () => {
            const seen = await failedOver(FACTS.inputSignature.digest);
            const before = await attemptOf();

            expect(await writeFacts("s1", seen)).toBe(true);
            expect(await attemptOf()).toEqual(before);
        });

        it("clears the attempt at a write with another digest", async () => {
            const seen = await failedOver("another");

            expect(await writeFacts("s1", seen)).toBe(true);
            expect(await attemptOf()).toEqual([null, null, null, null]);
        });

        it("keeps the attempt of a row that runs, also at a write with another digest", async () => {
            const seen = await failedOver("another");
            await claim("s1", "wf-2");
            const before = await attemptOf();

            expect(await writeFacts("s1", seen)).toBe(false);
            expect(await attemptOf()).toEqual(before);
        });

        it("lets a claim follow, and the attempt reads the facts as its earlier result", async () => {
            await writeFacts("s1", await pending());

            expect((await claim("s1", "wf-1")).kind).toBe("claimed");
            expect(await read("s1")).toMatchObject({ status: "running", workflowId: "wf-1", result: FACTS });
        });

        it("lets one of two writes at the same time win, for a pending row and for one revision", async () => {
            const bare = await pending();
            const first = await Promise.all([writeFacts("s1", bare), writeFacts("s1", bare, NEWER)]);
            expect(first.filter(Boolean)).toHaveLength(1);

            const seen = await read("s1");
            const second = await Promise.all([writeFacts("s1", seen), writeFacts("s1", seen, NEWER)]);
            expect(second.filter(Boolean)).toHaveLength(1);
        });
    });

    describe("the text of a result", () => {
        // A cut at a count of UTF-16 units splits a surrogate pair, and a text of a file can hold NUL.
        const noted = (description: string): DataProfileResult => profileResult([fileItem("counts.csv", { description, kind: "result-table" })]);
        const unstorable = noted(`a${String.fromCharCode(0)}b${String.fromCharCode(0xd800)}`);
        const kept = noted("ab");

        it("is stored by the terminal write without NUL and with no lone surrogate", async () => {
            await claim("s1", "wf-1");

            expect((await complete("s1", "wf-1", unstorable)).kind).toBe("ended");
            expect((await read("s1"))?.result).toEqual(kept);
        });

        it("is stored by the facts write without NUL and with no lone surrogate", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            expect(await saveSeen("s1", await read("s1"), unstorable)).toBe(true);
            expect((await read("s1"))?.result).toEqual(kept);
        });
    });

    describe("the words that wait for a rewrite", () => {
        type Entry = { readonly path: string; readonly group: string | null };
        const entries = (group: string | null, ...paths: string[]): Entry[] => paths.map((path) => ({ path, group }));

        /** List each path with the path as its key, and with the group of its entry. */
        async function list(indexRootId: string, listed: readonly Entry[]): Promise<void> {
            const files = listed.map(({ path }): ListedFile => {
                return {
                    kind: "file",
                    path,
                    sizeBytes: 1,
                    format: null,
                    columns: null,
                    version: "v",
                    modifiedAt: "2026-12-01T00:00:00.000Z",
                    fileKey: path,
                };
            });
            (await upsertListedFiles(pool, indexRootId, files))._unsafeUnwrap();
            await pool.query(
                `UPDATE cortex_listed_files l SET group_key = r.key_of_group FROM json_to_recordset($2::json) AS r(path text, key_of_group text)
                 WHERE l.index_root_id = $1 AND l.path = r.path`,
                [
                    indexRootId,
                    JSON.stringify(
                        listed.map(({ path, group }) => ({
                            path,
                            key_of_group: group,
                        })),
                    ),
                ],
            );
        }

        /** The paths leave `src` and arrive in the index root `to`. */
        async function move(paths: readonly string[], to = "clinic"): Promise<void> {
            (await deleteListedFiles(pool, "src", paths, []))._unsafeUnwrap();
            await list(to, entries(null, ...paths));
        }

        async function protect(indexRootId: string, isProtected = true): Promise<void> {
            (await setIndexRootProtected(pool, indexRootId, isProtected))._unsafeUnwrap();
        }

        async function claimWords(workflowId: string): Promise<{ groups: string[] | "all" } | null> {
            const waiting = (await claimWaitingWords(pool, "src", workflowId))._unsafeUnwrap();
            if (waiting === null) return null;
            return {
                groups: waiting.groups === "all" ? "all" : [...waiting.groups].sort(),
            };
        }

        const wordsWait = async (indexRootId = "src"): Promise<boolean | undefined> => (await read(indexRootId))?.wordsWait;

        /** The waiting words as the last success over the files `a` sees them. */
        const waitsAtRest = async (): Promise<boolean | undefined> =>
            (
                await readAttemptState(pool, "src", {
                    digest: "a",
                    outputFolders: [],
                    workflowId: "wf-asking",
                })
            )._unsafeUnwrap().last?.wordsWait;

        async function notes(): Promise<string[]> {
            const { rows } = await pool.query<{ key: string }>("SELECT key FROM cortex_group_notes WHERE owner_id = 'src' ORDER BY key");
            return rows.map((row) => row.key);
        }

        async function leftKeys(): Promise<string[]> {
            const { rows } = await pool.query<{ file_key: string }>("SELECT file_key FROM cortex_left_files ORDER BY file_key");
            return rows.map((row) => row.file_key);
        }

        function dimensionNote(key: string): NoteWrite<ProfileNote> {
            return {
                note: { target: "dimension", key, name: key, seenIn: [] },
                embedding: [1, 0, 0],
                textDigest: null,
            };
        }

        const NOTES = ["dimension/site", "group/reads", "group/tables"];

        const writeNotes = async (keys: readonly string[], keepsOlder = false): Promise<void> => {
            const writes = keys.map((key) => (key.startsWith("dimension/") ? dimensionNote(key) : groupNote(key)));
            (await replaceProfileNotes(pool, "src", [writes], { keepsOlder }))._unsafeUnwrap();
        };

        const endWith = (workflowId: string, rewritten: boolean): Promise<IndexRootProfileEnd> =>
            end("src", workflowId, {
                status: "completed",
                result: RESULT,
                attempt: { digest: "a", listedAt: "2026-12-01 10:00:00+00", succeeded: true },
                rewritten,
            });

        /** `src` with a success over the files `a`, two groups, and a dimension. `clinic` is protected. */
        beforeEach(async () => {
            await claim("src", "wf-0");
            (await ensureIndexRootRow(pool, "clinic"))._unsafeUnwrap();
            (await ensureIndexRootRow(pool, "other"))._unsafeUnwrap();
            await list("src", [...entries("group/reads", "r1", "r2"), ...entries("group/tables", "t1"), ...entries(null, "solo")]);
            await writeNotes(NOTES);
            await end("src", "wf-0", {
                status: "completed",
                result: RESULT,
                attempt: {
                    digest: "a",
                    listedAt: "2026-12-01 10:00:00+00",
                    succeeded: true,
                },
                rewritten: false,
            });
            await protect("clinic");
        });

        it("makes no row for an index root that has none, and changes only the protection of a row", async () => {
            await protect("new", true);
            expect(await stored("new")).toBeUndefined();

            const before = await stored("src");
            await protect("src");
            expect(await stored("src")).toEqual({ ...before, protected: true });
        });

        it("waits only while a protected index root lists the key, and only for an open index root", async () => {
            await move(["r1"], "other");
            expect([await wordsWait(), await waitsAtRest(), await claimWords("wf-1")]).toEqual([false, false, null]);

            await protect("other");
            expect([await wordsWait(), await waitsAtRest()]).toEqual([true, true]);

            await protect("src");
            expect([await wordsWait(), await waitsAtRest(), await claimWords("wf-1")]).toEqual([false, false, null]);

            await protect("src", false);
            await protect("other", false);
            expect([await wordsWait(), await claimWords("wf-1")]).toEqual([false, null]);
        });

        it("gives the groups of the waiting files, no group for a file alone, and `all` for a file of any group", async () => {
            await move(["solo"]);
            await pool.query("UPDATE cortex_left_files SET any_group = false");
            expect(await claimWords("wf-1")).toEqual({ groups: [] });

            await move(["r1", "t1"]);
            expect(await claimWords("wf-2")).toEqual({
                groups: ["group/reads", "group/tables"],
            });

            await pool.query("UPDATE cortex_left_files SET any_group = true WHERE file_key = 'solo'");
            expect(await claimWords("wf-3")).toEqual({ groups: "all" });
        });

        it("gives the same answer to the same workflow, and keeps a file that left after the claim for the next one", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");
            expect(await claimWords("wf-1")).toEqual({
                groups: ["group/reads"],
            });

            await move(["t1"]);
            expect(await claimWords("wf-1")).toEqual({
                groups: ["group/reads"],
            });
            await writeNotes(["group/reads"]);
            await endWith("wf-1", true);

            expect(await leftKeys()).toEqual(["t1"]);
            expect(await wordsWait()).toBe(true);
            expect(await notes()).toEqual(["group/reads"]);
        });

        it("deletes the left files of the rewrite and the older notes that they shut, also after a cut listing", async () => {
            await move(["r1", "r2"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await writeNotes(["dimension/visit"], true);

            await endWith("wf-1", true);

            expect(await leftKeys()).toEqual([]);
            expect(await notes()).toEqual(["dimension/visit", "group/tables"]);
            expect([await wordsWait(), await waitsAtRest()]).toEqual([false, false]);
        });

        it("deletes each older group note for a file of any group", async () => {
            await move(["r1"]);
            await pool.query("UPDATE cortex_left_files SET any_group = true");
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await writeNotes(["group/new"], true);

            await endWith("wf-1", true);

            expect(await notes()).toEqual(["group/new"]);
        });

        it.each([
            [
                "a success that wrote no words",
                {
                    status: "completed",
                    result: RESULT,
                    attempt: null,
                    rewritten: false,
                },
            ],
            ["a failed end", { status: "failed", reason: "boom", failedListing: null }],
            ["an unchanged end", { status: "unchanged" }],
        ] as const)("keeps the left files and the notes after %s", async (_name, ending) => {
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await writeNotes([], true);

            await end("src", "wf-1", ending);

            expect([await leftKeys(), await notes(), await wordsWait()]).toEqual([["r1"], NOTES, true]);
        });

        const failedEnd = (workflowId: string, counted: boolean): Promise<IndexRootProfileEnd> =>
            end("src", workflowId, {
                status: "failed",
                reason: "boom",
                failedListing: counted ? { digest: "a", listedAt: "2026-12-02 10:00:00+00" } : null,
            });

        it.each([
            ["counts", true, false],
            ["does not count", false, true],
        ])("says after a failure that %s whether the claimed words wait", async (_name, counted, waits) => {
            await move(["r1"]);
            expect(await waitsAtRest()).toBe(true);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            expect(await waitsAtRest()).toBe(false);

            await failedEnd("wf-1", counted);

            expect(await waitsAtRest()).toBe(waits);
            expect(await leftKeys()).toEqual(["r1"]);
        });

        it("says that words wait after a counted failure, for a file that left after the claim", async () => {
            await claim("src", "wf-1");
            await failedEnd("wf-1", true);
            expect(await waitsAtRest()).toBe(false);

            await move(["r1"]);

            expect(await waitsAtRest()).toBe(true);
        });

        it("gives back the claims of a dead workflow at the next claim of the row", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await workflow(pool, "wf-1", "ERROR");

            expect(await claim("src", "wf-2")).toEqual({ kind: "claimed", deadWorkflowId: "wf-1" });

            expect(await waitsAtRest()).toBe(true);
        });

        it("keeps the claims of a workflow that runs at a claim that only sets the request flag", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");

            expect(await claim("src", "wf-2")).toEqual({ kind: "requested" });

            expect(await waitsAtRest()).toBe(false);
        });

        it("gives back the claims of a dead workflow at an empty completion that keeps the notes", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await workflow(pool, "wf-1", "ERROR");

            (await completeEmpty(pool, "src", true))._unsafeUnwrap();

            const { rows } = await pool.query("SELECT file_key, rewrite_id FROM cortex_left_files");
            expect(rows).toEqual([{ file_key: "r1", rewrite_id: null }]);
        });

        it("keeps the left files at the end of another workflow", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            await writeNotes([], true);

            expect(await endWith("wf-other", true)).toEqual({ kind: "lost" });
            await endWith("wf-1", false);
            await claim("src", "wf-2");
            await endWith("wf-2", true);

            expect([await leftKeys(), await notes()]).toEqual([["r1"], NOTES]);
        });

        it.each([
            [
                "a completed end with no result",
                async () => {
                    await claim("src", "wf-1");
                    await end("src", "wf-1", { status: "completed", result: null, attempt: null, rewritten: true });
                },
            ],
            [
                "an empty completion that keeps no notes",
                async () => {
                    (await completeEmpty(pool, "src", false))._unsafeUnwrap();
                },
            ],
        ])("deletes each left file of the index root after %s", async (_name, endWithNoResult) => {
            await move(["r1"]);
            await move(["t1"], "other");

            await endWithNoResult();

            expect([await leftKeys(), await wordsWait()]).toEqual([[], false]);
        });

        it("keeps the left files after an end with no result whose older notes did not go", async () => {
            await move(["r1"]);
            await claim("src", "wf-1");

            await end("src", "wf-1", { status: "completed", result: null, attempt: null, rewritten: false });

            expect([await leftKeys(), await wordsWait()]).toEqual([["r1"], true]);
        });

        it("keeps the left files after an empty completion that keeps the result", async () => {
            await move(["r1"]);

            (await completeEmpty(pool, "src", true))._unsafeUnwrap();

            expect([await leftKeys(), await wordsWait()]).toEqual([["r1"], true]);
        });

        const wordsOf = (words: string): DataProfileResult =>
            profileResult([groupItem("reads", "r{n}", { description: words, kind: "result-table" })], { overview: overview({ summary: words }) });

        it.each([
            [
                "wrote the words again",
                (): Promise<unknown> => end("src", "wf-1", { status: "completed", result: wordsOf("new words"), attempt: null, rewritten: true }),
            ],
            ["left no words", (): Promise<unknown> => end("src", "wf-1", { status: "completed", result: null, attempt: null, rewritten: true })],
            [
                "found no file",
                async (): Promise<unknown> => {
                    await workflow(pool, "wf-1", "ERROR");
                    return (await completeEmpty(pool, "src"))._unsafeUnwrap();
                },
            ],
        ])("gives the words of a profile only with the rights of that profile: one that %s", async (_name, ends) => {
            await pool.query("UPDATE cortex_index_root_profiles SET result = $1::jsonb WHERE index_root_id = 'src'", [JSON.stringify(wordsOf("shut words"))]);
            await move(["r1"]);
            await claim("src", "wf-1");
            await claimWords("wf-1");
            const viewRoots = [
                { indexRootId: "src", protected: false },
                { indexRootId: "clinic", protected: true },
            ];
            const readWith = async (q: Querier): Promise<string> =>
                JSON.stringify((await readBoundedIndexRootProfiles(q, ["src"], 1, viewRoots))._unsafeUnwrap());
            expect(await readWith(pool)).not.toContain("shut words");

            let ended: Promise<unknown> | undefined;
            const endsAfterTheFirstStatement: Querier = {
                query: async (...args) => {
                    const answer = await pool.query(...args);
                    ended ??= ends();
                    await ended;
                    return answer;
                },
            };

            expect(await readWith(endsAfterTheFirstStatement)).not.toContain("shut words");
            expect(ended).toBeDefined();
        });

        it("fails and gives no words when it finds no stable profile", async () => {
            const changesAfterEachStatement: Querier = {
                query: async (...args) => {
                    const answer = await pool.query(...args);
                    await pool.query("UPDATE cortex_index_root_profiles SET listed_at = clock_timestamp() WHERE index_root_id = 'src'");
                    return answer;
                },
            };

            const read = await readBoundedIndexRootProfiles(changesAfterEachStatement, ["src"], 1, [{ indexRootId: "src", protected: false }]);

            expect(read._unsafeUnwrapErr()).toMatchObject({ type: "query_failed", op: "indexRootProfiles.readBounded" });
        });

        it("gives no row for a removed profile", async () => {
            let removed: Promise<unknown> | undefined;
            const removesAfterTheFirstStatement: Querier = {
                query: async (...args) => {
                    const answer = await pool.query(...args);
                    removed ??= (async () => (await deleteIndexRootProfiles(pool, ["src"]))._unsafeUnwrap())();
                    await removed;
                    return answer;
                },
            };

            const read = await readBoundedIndexRootProfiles(removesAfterTheFirstStatement, ["src"], 1, [{ indexRootId: "src", protected: false }]);

            expect(read._unsafeUnwrap()).toEqual([]);
        });

        describe("the notes that an end writes", () => {
            const endLanding = (workflowId: string, land: NotesLanding) =>
                withTransaction(pool, "test.end", (client) =>
                    endIndexRootProfile(
                        client,
                        "src",
                        workflowId,
                        {
                            status: "completed",
                            result: wordsOf("new words"),
                            attempt: { digest: "a", listedAt: "2026-12-01 10:00:00+00", succeeded: true },
                            rewritten: true,
                        },
                        `${workflowId}-next`,
                        land,
                    ),
                );
            const landing =
                (whole: boolean): NotesLanding =>
                (client) =>
                    replaceProfileNotes(client, "src", [[groupNote("group/new")]]).map(() => whole);

            beforeEach(async () => {
                await move(["r1"]);
                await claim("src", "wf-1");
                await claimWords("wf-1");
            });

            it("are there with the result", async () => {
                expect((await endLanding("wf-1", landing(true)))._unsafeUnwrap().kind).toBe("ended");

                expect([await notes(), await leftKeys(), (await read("src"))?.result]).toEqual([["group/new"], [], wordsOf("new words")]);
            });

            it("go with the result when one of them fails, and the row stays as it was", async () => {
                const before = await stored("src");
                const fails: NotesLanding = (client) =>
                    landing(true)(client).andThen(() => tryMutation("test.land", () => client.query("SELECT 1 / 0")).map(() => true));

                expect((await endLanding("wf-1", fails))._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", op: "test.land" });

                expect([await notes(), await leftKeys(), await stored("src")]).toEqual([NOTES, ["r1"], before]);
            });

            it("count as no success and keep the words shut when they need a repair", async () => {
                (await endLanding("wf-1", landing(false)))._unsafeUnwrap();

                expect(await stored("src")).toMatchObject({ status: "completed", attempt_failures: 1 });
                expect(await leftKeys()).toEqual(["r1"]);
            });

            it("are not written by an attempt that lost its row", async () => {
                expect((await endLanding("wf-other", landing(true)))._unsafeUnwrap()).toEqual({ kind: "lost" });

                expect(await notes()).toEqual(NOTES);
            });
        });

        it("takes 1,000 files of an index root that the host protects later, in one claim", async () => {
            const paths = Array.from({ length: 1000 }, (_, n) => `many/${n}`);
            await list("src", entries("group/reads", ...paths));
            await move(paths, "other");
            expect(await wordsWait()).toBe(false);

            await protect("other");
            expect(await wordsWait()).toBe(true);
            await claim("src", "wf-1");
            const counted = countingQuerier(pool);
            expect((await claimWaitingWords(counted.querier, "src", "wf-1"))._unsafeUnwrap()).toEqual({ groups: new Set(["group/reads"]) });
            expect(counted.calls()).toBe(1);
            await writeNotes([], true);
            await endWith("wf-1", true);

            expect([await leftKeys(), await notes(), await wordsWait()]).toEqual([[], ["group/tables"], false]);
        });
    });

    describe("the read and the delete", () => {
        it("locks the rows in the order of the ids, with their stored status", async () => {
            await claim("s2", "wf-2");
            await workflow(pool, "wf-2", "ERROR");
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();

            const locked = await withTransaction(pool, "test.lock", (client) => lockIndexRootProfiles(client, ["s2", "missing", "s1"]));

            expect(locked._unsafeUnwrap()).toEqual([
                { indexRootId: "s1", status: "pending", workflowId: null },
                { indexRootId: "s2", status: "running", workflowId: "wf-2" },
            ]);
        });

        it("reads 100 index roots in one statement that reads each workflow by its key", async () => {
            const ids = Array.from({ length: 100 }, (_, n) => `r${n}`);
            await pool.query(
                `INSERT INTO cortex_index_root_profiles (index_root_id, status, workflow_id)
                 SELECT 'r' || n, 'running', 'plan-wf-' || n FROM generate_series(0, 99) AS n`,
            );
            await pool.query(
                `INSERT INTO dbos.workflow_status (workflow_uuid, status, name)
                 SELECT 'plan-wf-' || n, 'PENDING', 'index-root-profile' FROM generate_series(0, 99) AS n`,
            );
            // An automatic vacuum after the deletes of earlier tests leaves statistics of a few rows, and the planner then reads the whole index.
            await pool.query("ANALYZE dbos.workflow_status");
            const client = await pool.connect();
            try {
                const sent: unknown[] = [];
                // The wrapper forwards every `query` call to the client, and the read only calls `query`.
                const capture: Querier = {
                    query: (...args) => {
                        sent.push(args[0]);
                        return client.query(...args);
                    },
                };

                const rows = (await readIndexRootProfiles(capture, ids))._unsafeUnwrap();

                expect(rows.map((row) => row.status)).toEqual(ids.map(() => "running"));
                expect(sent).toHaveLength(1);
                // A small table makes a scan of the whole table the cheapest plan. Without the other plans, the
                // condition on the key shows only when the join can use the index.
                await client.query("BEGIN; SET LOCAL enable_seqscan = off; SET LOCAL enable_hashjoin = off; SET LOCAL enable_mergejoin = off");
                const { rows: plan } = await client.query<{ "QUERY PLAN": string }>(`EXPLAIN ${z.object({ text: z.string() }).parse(sent[0]).text}`, [ids]);
                const text = plan.map((line) => line["QUERY PLAN"]).join("\n");
                expect(text).toContain("Index Cond: (workflow_uuid = p.workflow_id)");
            } finally {
                await client.query("ROLLBACK");
                client.release();
                await pool.query("DELETE FROM dbos.workflow_status WHERE workflow_uuid LIKE 'plan-wf-%'");
            }
        });

        it("reads the rows of a set of index roots in one statement, and skips an index root with no row", async () => {
            await claim("s2", "wf-2");
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            (await completeEmpty(pool, "s1"))._unsafeUnwrap();

            const rows = (await readIndexRootProfiles(pool, ["s2", "missing", "s1"]))._unsafeUnwrap();
            expect(rows.map((row) => [row.indexRootId, row.status])).toEqual([
                ["s1", "completed"],
                ["s2", "running"],
            ]);
            expect((await readIndexRootProfiles(pool, []))._unsafeUnwrap()).toEqual([]);
        });

        it("deletes the rows of a set of index roots, a second delete finds none, and an empty set deletes nothing", async () => {
            for (const indexRootId of ["s1", "s2", "s3"]) await claim(indexRootId, `wf-${indexRootId}`);

            expect((await deleteIndexRootProfiles(pool, ["s1", "s3", "missing"]))._unsafeUnwrap()).toBe(2);
            expect((await deleteIndexRootProfiles(pool, ["s1"]))._unsafeUnwrap()).toBe(0);
            expect((await deleteIndexRootProfiles(pool, []))._unsafeUnwrap()).toBe(0);
            expect((await readIndexRootProfiles(pool, ["s1", "s2", "s3"]))._unsafeUnwrap().map((row) => row.indexRootId)).toEqual(["s2"]);
        });
    });

    describe("the index roots that a search did not read", () => {
        async function unread(...indexRootIds: string[]): Promise<[string, string][]> {
            return [...(await queryUnreadIndexRoots(pool, indexRootIds))._unsafeUnwrap()];
        }

        /** As text, because a JS `Date` drops the microseconds of the column. */
        async function databaseTime(): Promise<string> {
            const { rows } = await pool.query<{ now: string }>("SELECT clock_timestamp()::text AS now");
            return rows[0]?.now ?? "";
        }

        /** Record a listing that began at `began`, or now. */
        async function listed(indexRootId: string, began?: string): Promise<void> {
            (await recordIndexRootListing(pool, indexRootId, began ?? (await databaseTime())))._unsafeUnwrap();
        }

        async function begin(indexRootId: string, workflowId: string): Promise<void> {
            (await beginIndexRootProfile(pool, indexRootId, workflowId))._unsafeUnwrap();
        }

        async function item(indexRootId: string): Promise<void> {
            await pool.query(
                `INSERT INTO cortex_listed_files (index_root_id, path, shape, size_bytes, version, modified_at)
                 VALUES ($1, 'a.csv', 'file', 1, '1', now())`,
                [indexRootId],
            );
        }

        it("gives an index root with no row as not_indexed, and sends no statement for no id", async () => {
            expect(await unread("s1")).toEqual([["s1", "not_indexed"]]);

            const { querier, calls } = countingQuerier(pool);
            expect((await queryUnreadIndexRoots(querier, []))._unsafeUnwrap().size).toBe(0);
            expect(calls()).toBe(0);
        });

        it("never gives a completed index root, with or with no time of a listing", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            (await completeEmpty(pool, "s1"))._unsafeUnwrap();
            await claim("s2", "wf-2");
            await complete("s2", "wf-2");
            await listed("s2");

            expect(await unread("s1", "s2")).toEqual([]);
        });

        it("gives a pending and a running index root only with no listing and no item", async () => {
            for (const indexRootId of ["p-bare", "p-listed", "p-items"]) (await ensureIndexRootRow(pool, indexRootId))._unsafeUnwrap();
            for (const indexRootId of ["r-bare", "r-listed", "r-items"]) await claim(indexRootId, `wf-${indexRootId}`);
            await listed("p-listed");
            await listed("r-listed");
            await item("p-items");
            await item("r-items");

            const found = await unread("p-bare", "p-listed", "p-items", "r-bare", "r-listed", "r-items");

            expect(found.sort()).toEqual([
                ["p-bare", "not_indexed"],
                ["r-bare", "indexing"],
            ]);
        });

        it("gives a failed index root with no listing since its start, also one with items", async () => {
            for (const indexRootId of ["never", "before", "after", "no-start"]) await claim(indexRootId, `wf-${indexRootId}`);
            await listed("before");
            await listed("no-start");
            await item("before");
            for (const indexRootId of ["never", "before", "after"]) await begin(indexRootId, `wf-${indexRootId}`);
            await listed("after");
            for (const indexRootId of ["never", "before", "after"]) await fail(indexRootId, `wf-${indexRootId}`, "boom");
            // An end always writes a start, thus only a write of the row gives a failed row with none.
            await pool.query("UPDATE cortex_index_root_profiles SET status = 'failed' WHERE index_root_id = 'no-start'");

            const found = await unread("never", "before", "after", "no-start");

            expect(found.sort()).toEqual([
                ["before", "failed"],
                ["never", "failed"],
                ["no-start", "failed"],
            ]);
        });

        it("gives a failed index root whose listing began before its start and ended after it", async () => {
            await claim("s1", "wf-1");
            const began = await databaseTime();
            await begin("s1", "wf-1");
            await listed("s1", began);
            await fail("s1", "wf-1", "boom");

            expect(await unread("s1")).toEqual([["s1", "failed"]]);
        });

        it("keeps the later time of two listings that end in the other order", async () => {
            (await ensureIndexRootRow(pool, "s1"))._unsafeUnwrap();
            const older = "2026-12-01T00:00:00.000Z";
            const newer = "2026-12-02T00:00:00.000Z";

            await listed("s1", newer);
            await listed("s1", older);

            const { rows } = await pool.query<{ kept: boolean }>(
                "SELECT listed_at = $1::timestamptz AS kept FROM cortex_index_root_profiles WHERE index_root_id = 's1'",
                [newer],
            );
            expect(rows).toEqual([{ kept: true }]);
        });

        it("changes nothing for a listing of an index root with no row", async () => {
            await listed("s1");

            expect(await stored("s1")).toBeUndefined();
        });

        it("reads a running index root with a dead workflow as failed", async () => {
            for (const indexRootId of ["dead", "dead-listed"]) {
                await claim(indexRootId, `wf-${indexRootId}`);
                await begin(indexRootId, `wf-${indexRootId}`);
            }
            await listed("dead-listed");
            await workflow(pool, "wf-dead", "ERROR");
            await workflow(pool, "wf-dead-listed", "ERROR");

            expect(await unread("dead", "dead-listed")).toEqual([["dead", "failed"]]);
        });

        it.each<[string, boolean, [string, string][]]>([
            ["complete", true, []],
            ["truncated", false, [["s1", "failed"]]],
        ])("counts the last complete listing for a facts write after a %s one over a dead attempt that never started", async (_, completeListing, found) => {
            await claim("s1", "wf-1");
            await workflow(pool, "wf-1", "ERROR");
            const seen = await read("s1");

            // A truncated listing records no time, thus this one is then of an earlier listing.
            await listed("s1");
            expect(await saveSeen("s1", seen, RESULT, completeListing)).toBe(true);

            expect((await read("s1"))?.status).toBe("failed");
            expect(await unread("s1")).toEqual(found);
        });
    });

    describe("the page of the ids", () => {
        it("gives the ids after a cursor in the order of the key, in one statement for each page, for a row of each status", async () => {
            (await ensureIndexRootRow(pool, "s3"))._unsafeUnwrap();
            await claim("s1", "wf-1");
            (await ensureIndexRootRow(pool, "s2"))._unsafeUnwrap();
            (await completeEmpty(pool, "s2"))._unsafeUnwrap();
            (await ensureIndexRootRow(pool, "S4"))._unsafeUnwrap();
            const all = (await readIndexRootProfiles(pool, ["s1", "s2", "s3", "S4"]))._unsafeUnwrap().map((row) => row.indexRootId);
            const { querier, calls } = countingQuerier(pool);

            const first = (await listIndexRootProfileIds(querier, null, 3))._unsafeUnwrap();
            const second = (await listIndexRootProfileIds(querier, first.at(-1) ?? null, 3))._unsafeUnwrap();

            expect([...first, ...second]).toEqual(all);
            expect([first.length, second.length]).toEqual([3, 1]);
            expect(calls()).toBe(2);
        });

        it("clamps the limit to 1 to INDEX_ROOT_ID_PAGE_MAX", async () => {
            await pool.query(
                `INSERT INTO cortex_index_root_profiles (index_root_id, status)
                 SELECT 'r' || lpad(n::text, 5, '0'), 'pending' FROM generate_series(1, $1::int) AS n`,
                [INDEX_ROOT_ID_PAGE_MAX + 1],
            );

            expect((await listIndexRootProfileIds(pool, null, 0))._unsafeUnwrap()).toEqual(["r00001"]);
            expect((await listIndexRootProfileIds(pool, null, -5))._unsafeUnwrap()).toEqual(["r00001"]);
            expect((await listIndexRootProfileIds(pool, null, 2.9))._unsafeUnwrap()).toEqual(["r00001", "r00002"]);
            const page = (await listIndexRootProfileIds(pool, null, INDEX_ROOT_ID_PAGE_MAX * 10))._unsafeUnwrap();
            expect(page).toHaveLength(INDEX_ROOT_ID_PAGE_MAX);
            expect((await listIndexRootProfileIds(pool, page.at(-1) ?? null, INDEX_ROOT_ID_PAGE_MAX))._unsafeUnwrap()).toEqual(["r01001"]);
        });

        it("reads the same rows for each id over all the pages at two sizes, with no statistics", async () => {
            await pool.query("ALTER TABLE cortex_index_root_profiles SET (autovacuum_enabled = false)");
            const rows: number[] = [];
            let filled = 0;
            for (const count of [30_000, 60_000]) {
                await pool.query(
                    `INSERT INTO cortex_index_root_profiles (index_root_id, status)
                     SELECT 'r' || lpad(n::text, 6, '0'), 'pending' FROM generate_series($1::int, $2::int) AS n`,
                    [filled + 1, count],
                );
                filled = count;
                const { querier, statements } = planRecording(pool);
                let given = 0;
                let after: string | null = null;
                for (;;) {
                    const page: string[] = (await listIndexRootProfileIds(querier, after, INDEX_ROOT_ID_PAGE_MAX))._unsafeUnwrap();
                    given += page.length;
                    after = page.at(-1) ?? null;
                    if (page.length < INDEX_ROOT_ID_PAGE_MAX) break;
                }
                // The rig starts with the rows of its own index roots.
                expect(given).toBeGreaterThanOrEqual(count);
                rows.push(workOf(statements).rows / count);
            }

            const [small, large] = rows;
            expect(large).toBeLessThanOrEqual(1.5 * (small ?? 0));
        }, 60_000);

        it("gives an empty page for a table with no row", async () => {
            expect((await listIndexRootProfileIds(pool, null, 10))._unsafeUnwrap()).toEqual([]);
        });
    });

    describe("the index roots whose words wait for a protected one", () => {
        async function protect(...indexRootIds: string[]): Promise<void> {
            for (const indexRootId of indexRootIds) (await setIndexRootProtected(pool, indexRootId, true))._unsafeUnwrap();
        }

        /** A listed file for each key, at the path of the key. */
        async function hold(indexRootId: string, keys: readonly string[]): Promise<void> {
            await pool.query(
                `INSERT INTO cortex_listed_files (index_root_id, path, file_key, version, size_bytes, shape, modified_at)
                 SELECT $1, k, k, 'v', 1, 'file', now() FROM unnest($2::text[]) AS k`,
                [indexRootId, keys],
            );
        }

        async function left(indexRootId: string, fileKey: string, rewriteId: string | null = null): Promise<void> {
            await pool.query("INSERT INTO cortex_left_files (index_root_id, file_key, any_group, rewrite_id) VALUES ($1, $2, false, $3)", [
                indexRootId,
                fileKey,
                rewriteId,
            ]);
        }

        const waiting = async (indexRootId: string): Promise<string[]> => (await readWaitingIndexRoots(pool, indexRootId))._unsafeUnwrap();

        beforeEach(async () => {
            for (const id of ["src1", "src2", "clinic", "vault"]) (await ensureIndexRootRow(pool, id))._unsafeUnwrap();
        });

        it("names each open index root that a key of the protected one left, one time, in the order of the ids", async () => {
            await protect("clinic");
            await hold("clinic", ["a", "b", "c"]);
            await left("src2", "a");
            await left("src1", "b");
            await left("src1", "c");

            expect(await waiting("clinic")).toEqual(["src1", "src2"]);
        });

        it("gives nothing for an index root that is not protected, or that has no row", async () => {
            await protect("vault");
            await hold("clinic", ["a"]);
            await hold("vault", ["a"]);
            await left("src1", "a");

            expect(await waiting("clinic")).toEqual([]);
            expect(await waiting("absent")).toEqual([]);
        });

        it("leaves out an index root whose words an attempt claimed, and one that is protected", async () => {
            await protect("clinic", "vault");
            await hold("clinic", ["a", "b"]);
            await left("src1", "a", "wf-1");
            await left("vault", "b");

            expect(await waiting("clinic")).toEqual([]);

            await left("src1", "b");
            expect(await waiting("clinic")).toEqual(["src1"]);
        });

        it("reads each page of the listed files, at the same rows for each file at two sizes", async () => {
            await protect("clinic");
            for (const table of ["cortex_listed_files", "cortex_left_files", "cortex_index_root_profiles"])
                await pool.query(`ALTER TABLE ${table} SET (autovacuum_enabled = false)`);
            const sizes = [30_000, 60_000] as const;
            const perFile: number[] = [];
            let filled = 0;
            for (const size of sizes) {
                const keys = Array.from({ length: size - filled }, (_, i) => `k${String(filled + i).padStart(6, "0")}`);
                await hold("clinic", keys);
                // Left files of other keys, which the read must not walk.
                await pool.query(
                    "INSERT INTO cortex_left_files (index_root_id, file_key, any_group) SELECT 'src2', 'gone-' || k, false FROM unnest($1::text[]) AS k",
                    [keys],
                );
                await left("src1", keys.at(-1) ?? "");
                filled = size;

                const { querier, statements } = planRecording(pool);
                expect((await readWaitingIndexRoots(querier, "clinic"))._unsafeUnwrap()).toEqual(["src1"]);
                expect(statements).toHaveLength(Math.floor(size / 1000) + 1);
                perFile.push(workOf(statements).rows / size);
            }

            expect(perFile[1]).toBeLessThanOrEqual(1.5 * (perFile[0] ?? 0));
            expect(Math.max(...perFile)).toBeLessThanOrEqual(4);
        }, 120_000);
    });
});
