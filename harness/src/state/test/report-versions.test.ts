/**
 * The report version store, against the Postgres test schema.
 *
 * Each test names its own analysis and thread, thus the cases do not disturb one
 * another inside the one shared schema. The analysis id has a foreign key to
 * `cortex_analysis_state`, so every recording test seeds that row first.
 */

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { randomUUID } from "node:crypto";
import { okAsync } from "neverthrow";
import type { Pool } from "pg";

import { countingQuerier } from "../../__tests__/setup/counting-querier.js";
import { withSchema } from "../../__tests__/setup/postgres.js";
import type { ReportDocument } from "../../contracts/report-blocks.js";
import type { ReportView, ReportViewTable } from "../../contracts/report-view.js";
import { canPassLater, type TransactionQuerier, tryQuery } from "../../lib/db-result.js";
import { nullProtoRecord } from "../../lib/null-proto.js";
import type { ReportSnapshot } from "../../report-model/reference-resolver.js";
import { upsertAnalysis } from "../analyses.js";
import { createReportVersionStore, type RecordedVersionRef, type RecordVersionInput, type ReportVersionStore } from "../report-versions.js";
import { presentAt } from "../../lib/present.js";
import { makeNotes, notesOf, REFUSED, transactionsOf, writeNote, writeNoteAndFail } from "./__fixtures__/act-notes.js";
import { begin, blockedBehind, impatientPool, limitsOf, strictPool } from "./__fixtures__/locks.js";
import { citedSnapshot, validDocument } from "./__fixtures__/report-docs.js";

// The table has its own type, because a property named `constructor` gets no contextual type from the record.
const table: ReportViewTable = {
    type: "table",
    columns: [{ name: "gene", label: "Gene", kind: "identifier", filter: "text" }],
    rows: [["TP\u000053"], [null]],
    total: 2,
};

/** A view with a cell that holds `\u0000`, and a block whose id is a member name of each plain object. */
const recordedView: ReportView = {
    version: 1,
    document: validDocument,
    values: { constructor: table },
    citations: {},
    sources: [],
    markers: { constructor: [1] },
};

const amendedView: ReportView = { ...recordedView, values: { m1: { type: "metric", text: "2" } }, markers: {} };

describe("createReportVersionStore", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportVersionStore;

    beforeAll(async () => {
        const ctx = await withSchema("report_versions");
        pool = ctx.pool;
        drop = ctx.drop;
        store = createReportVersionStore({ pool });
    });

    afterAll(async () => {
        await drop();
    });

    /** Seed the `cortex_analysis_state` row the version foreign key needs. */
    async function seedAnalysis(analysisId: string): Promise<void> {
        (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
    }

    it("records a version and reads the triple back by its id", async () => {
        const analysisId = "analysis-round-trip";
        await seedAnalysis(analysisId);
        const threadId = "thread-round-trip";

        const ref = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: "conv-anchor",
                parentSeq: 7,
            })
        )._unsafeUnwrap();
        expect(ref.outcome).toBe("created");

        const version = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        expect(version).not.toBeNull();
        expect(version?.document).toEqual(validDocument);
        expect(version?.snapshot).toEqual(citedSnapshot);
        expect(version?.analysisId).toBe(analysisId);
        expect(version?.threadId).toBe(threadId);
        expect(version?.parentThreadId).toBe("conv-anchor");
        expect(version?.parentSeq).toBe(7);
        expect(version?.parentVersionId).toBeNull();
        expect(version?.createdAt).toBeInstanceOf(Date);
    });

    it("replaces the triple of one thread on a later record, and holds one row", async () => {
        const analysisId = "analysis-one-per-thread";
        await seedAnalysis(analysisId);
        const threadId = "thread-one-per-thread";

        const first = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: "first-anchor",
                parentSeq: 1,
            })
        )._unsafeUnwrap();

        const amendedDocument: ReportDocument = {
            title: "An amended report",
            sections: [
                {
                    kind: "section",
                    id: "s1",
                    title: "Findings",
                    blocks: [{ kind: "text", id: "t1", content: { prose: "An amended finding." } }],
                },
            ],
        };
        const amendedSnapshot: ReportSnapshot = { artifacts: { "runs/r2/output/de.csv": { hash: "def456", fileType: "output" } } };

        const second = (
            await store.record({
                view: recordedView,
                document: amendedDocument,
                snapshot: amendedSnapshot,
                analysisId,
                threadId,
                parentThreadId: "second-anchor",
                parentSeq: 9,
            })
        )._unsafeUnwrap();

        // The replace lands on the row that stood, thus the version keeps its name.
        expect(second.versionId).toBe(first.versionId);
        expect(second.outcome).toBe("replaced");

        // The whole triple carries the second record: the document, the snapshot: citedSnapshot, and the anchor.
        const version = (await store.getThreadVersion(threadId))._unsafeUnwrap();
        expect(version).not.toBeNull();
        expect(version?.versionId).toBe(first.versionId);
        expect(version?.document).toEqual(amendedDocument);
        expect(version?.snapshot).toEqual(amendedSnapshot);
        expect(version?.parentThreadId).toBe("second-anchor");
        expect(version?.parentSeq).toBe(9);

        const { rows } = await pool.query<{ n: number }>({
            text: "SELECT COUNT(*)::int AS n FROM cortex_report_versions WHERE thread_id = $1",
            values: [threadId],
        });
        expect(presentAt(rows, 0).n).toBe(1);
    });

    it("names a creation, then a replacement, on the two records of one thread", async () => {
        const analysisId = "analysis-record-outcome";
        await seedAnalysis(analysisId);
        const threadId = "thread-record-outcome";

        const first = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        expect(first.outcome).toBe("created");

        const second = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        expect(second.outcome).toBe("replaced");
        expect(second.versionId).toBe(first.versionId);
    });

    it("keeps the record time of the first record across a replace", async () => {
        const analysisId = "analysis-replace-time";
        await seedAnalysis(analysisId);
        const threadId = "thread-replace-time";

        const ref = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        const stored = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        if (stored === null) throw new Error("the stored version is absent");
        const created = stored.createdAt;

        (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        // The row keeps the time of its first record, thus the column reads as its name states.
        const replacedRow = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        if (replacedRow === null) throw new Error("the replaced version is absent");
        const replaced = replacedRow.createdAt;
        expect(replaced.getTime()).toBe(created.getTime());
    });

    it("records the first version of each of two threads, and reads each back", async () => {
        const analysisId = "analysis-two-threads";
        await seedAnalysis(analysisId);
        const threadA = "thread-two-a";
        const threadB = "thread-two-b";

        const refA = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: threadA,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        const refB = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: threadB,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        const versionA = (await store.getThreadVersion(threadA))._unsafeUnwrap();
        expect(versionA?.versionId).toBe(refA.versionId);
        expect(versionA?.threadId).toBe(threadA);

        const versionB = (await store.getThreadVersion(threadB))._unsafeUnwrap();
        expect(versionB?.versionId).toBe(refB.versionId);
        expect(versionB?.threadId).toBe(threadB);
    });

    it("nulls the parent link when the parent row goes", async () => {
        const analysisId = "analysis-parent-null";
        await seedAnalysis(analysisId);
        const parentThread = "thread-parent-null-parent";
        const childThread = "thread-parent-null-child";

        const parent = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: parentThread,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        const child = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: childThread,
                parentThreadId: null,
                parentSeq: null,
                parentVersionId: parent.versionId,
            })
        )._unsafeUnwrap();

        const linked = (await store.getVersion(child.versionId))._unsafeUnwrap();
        expect(linked?.parentVersionId).toBe(parent.versionId);

        await pool.query({ text: "DELETE FROM cortex_report_versions WHERE version_id = $1", values: [parent.versionId] });

        const unlinked = (await store.getVersion(child.versionId))._unsafeUnwrap();
        expect(unlinked).not.toBeNull();
        expect(unlinked?.parentVersionId).toBeNull();
    });

    it("leaves the version when the thread row is deleted", async () => {
        const analysisId = "analysis-survive-thread";
        await seedAnalysis(analysisId);
        const threadId = "thread-survive";
        // A real thread row to delete. The versions table has no foreign key to it.
        await pool.query({
            text: `INSERT INTO cortex_analysis_threads (thread_id, analysis_id, title, user_id) VALUES ($1, $2, 'a thread', 'u-1')`,
            values: [threadId, analysisId],
        });

        const ref = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        await pool.query({ text: "DELETE FROM cortex_analysis_threads WHERE thread_id = $1", values: [threadId] });

        const version = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        expect(version).not.toBeNull();
        expect(version?.versionId).toBe(ref.versionId);
    });

    it("refuses a malformed document with no row", async () => {
        const analysisId = "analysis-malformed";
        await seedAnalysis(analysisId);
        const threadId = "thread-malformed";

        const failure = (
            await store.record({
                view: recordedView,
                document: { notReport: true },
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrapErr();
        expect(failure.type).toBe("malformed_document");
        if (failure.type === "malformed_document") {
            expect(failure.issues.length).toBeGreaterThan(0);
        }

        const version = (await store.getThreadVersion(threadId))._unsafeUnwrap();
        expect(version).toBeNull();
    });

    it("refuses a malformed snapshot with no row", async () => {
        const analysisId = "analysis-malformed-snapshot";
        await seedAnalysis(analysisId);
        const threadId = "thread-malformed-snapshot";

        // The rows cell type admits `null` (the resolver reads one as an absent
        // cell), but the store's snapshot parse refuses it — a lawful value of the
        // declared type that is malformed at the boundary it reaches.
        const failure = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: { artifacts: { "runs/r1/output/bad.csv": { hash: "broken-snapshot", rows: [{ broken: null }] } } },
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrapErr();
        expect(failure.type).toBe("malformed_snapshot");
        if (failure.type === "malformed_snapshot") {
            expect(failure.issues.length).toBeGreaterThan(0);
        }

        const version = (await store.getThreadVersion(threadId))._unsafeUnwrap();
        expect(version).toBeNull();
    });

    it("keeps the stored snapshot after a later ledger write", async () => {
        const analysisId = "analysis-snapshot-frozen";
        await seedAnalysis(analysisId);
        const threadId = "thread-snapshot-frozen";
        const pinned: ReportSnapshot = { artifacts: { "runs/r1/output/a.csv": { hash: "pinned-hash", fileType: "output" } } };

        const ref = (
            await store.record({ view: recordedView, document: validDocument, snapshot: pinned, analysisId, threadId, parentThreadId: null, parentSeq: null })
        )._unsafeUnwrap();

        // A later ledger write must not reach a recorded snapshot.
        await pool.query({
            text: `INSERT INTO cortex_outputs (analysis_id, path, origin, shape, size_bytes, hash, run_id, step_id, step_title, role, artifact_type)
                   VALUES ($1, 'runs/r2/output/b.csv', 'step', 'file', 1, 'later-hash', 'r2', 's1', 's1', 'output', 'output')`,
            values: [analysisId],
        });

        const version = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        expect(version?.snapshot).toEqual(pinned);
    });

    it("keeps a `__proto__` artifact key an ordinary snapshot entry across the round trip", async () => {
        const analysisId = "analysis-proto";
        await seedAnalysis(analysisId);
        const threadId = "thread-proto";
        // The ledger accepts any path. A null-prototype map keeps `__proto__` an own
        // key, thus the stored snapshot carries it and the read gives it back.
        const artifacts = nullProtoRecord<{ hash: string; fileType: string }>();
        artifacts["__proto__"] = { hash: "sha256:eee", fileType: "output" };
        const withProto: ReportSnapshot = { artifacts };

        const ref = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: withProto,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        const version = (await store.getVersion(ref.versionId))._unsafeUnwrap();
        if (version === null) throw new Error("the recorded version is absent");
        expect(Object.hasOwn(version.snapshot.artifacts, "__proto__")).toBe(true);
        expect(version.snapshot.artifacts["__proto__"]).toEqual({ hash: "sha256:eee", fileType: "output" });
    });

    it("reads a corrupted row as a typed error", async () => {
        const analysisId = "analysis-corrupt";
        await seedAnalysis(analysisId);
        const docThread = "thread-corrupt-doc";
        const snapThread = "thread-corrupt-snapshot";

        const badDoc = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: docThread,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        await pool.query({ text: `UPDATE cortex_report_versions SET document = '{"bad":true}'::jsonb WHERE version_id = $1`, values: [badDoc.versionId] });

        const docFailure = (await store.getVersion(badDoc.versionId))._unsafeUnwrapErr();
        expect(docFailure.type).toBe("corrupt_version");
        if (docFailure.type === "corrupt_version") {
            expect(docFailure.versionId).toBe(badDoc.versionId);
            expect(docFailure.part).toBe("document");
            expect(docFailure.issues.length).toBeGreaterThan(0);
        }

        const badSnap = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId: snapThread,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        await pool.query({
            text: `UPDATE cortex_report_versions SET snapshot = '{"artifacts":"nope"}'::jsonb WHERE version_id = $1`,
            values: [badSnap.versionId],
        });

        const snapFailure = (await store.getVersion(badSnap.versionId))._unsafeUnwrapErr();
        expect(snapFailure.type).toBe("corrupt_version");
        if (snapFailure.type === "corrupt_version") {
            expect(snapFailure.part).toBe("snapshot");
        }
    });

    it("refuses a parent from a different analysis with no row", async () => {
        const analysisOwner = "analysis-parent-owner";
        const analysisOther = "analysis-parent-other";
        await seedAnalysis(analysisOwner);
        await seedAnalysis(analysisOther);
        const ownerThread = "thread-parent-owner";
        const otherThread = "thread-parent-other";

        const owned = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId: analysisOwner,
                threadId: ownerThread,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        const failure = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId: analysisOther,
                threadId: otherThread,
                parentThreadId: null,
                parentSeq: null,
                parentVersionId: owned.versionId,
            })
        )._unsafeUnwrapErr();
        expect(failure.type).toBe("parent_analysis_mismatch");
        if (failure.type === "parent_analysis_mismatch") {
            expect(failure.analysisId).toBe(analysisOther);
            expect(failure.parentAnalysisId).toBe(analysisOwner);
        }

        const version = (await store.getThreadVersion(otherThread))._unsafeUnwrap();
        expect(version).toBeNull();
    });

    it("refuses an unknown parent id through the foreign key", async () => {
        const analysisId = "analysis-unknown-parent";
        await seedAnalysis(analysisId);
        const threadId = "thread-unknown-parent";

        const failure = (
            await store.record({
                view: recordedView,
                document: validDocument,
                snapshot: citedSnapshot,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
                parentVersionId: randomUUID(),
            })
        )._unsafeUnwrapErr();
        expect(failure.type).toBe("constraint_violation");

        const version = (await store.getThreadVersion(threadId))._unsafeUnwrap();
        expect(version).toBeNull();
    });

    /** Record one version of a new live report thread, with `recordedView`. */
    async function recordThread(name: string): Promise<{ analysisId: string; threadId: string; versionId: string }> {
        const analysisId = `analysis-${name}`;
        await seedAnalysis(analysisId);
        const threadId = `thread-${name}`;
        await pool.query({
            text: "INSERT INTO cortex_analysis_threads (thread_id, analysis_id, thread_type, user_id) VALUES ($1, $2, 'report', 'u-1')",
            values: [threadId, analysisId],
        });
        const ref = (
            await store.record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: recordedView,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();
        return { analysisId, threadId, versionId: ref.versionId };
    }

    it("reads the recorded view back, with a NUL cell and a block id that is `constructor`", async () => {
        const { analysisId, threadId, versionId } = await recordThread("view-round-trip");

        const read = (await store.getThreadView(threadId, analysisId))._unsafeUnwrap();
        expect(read?.view).toEqual(recordedView);
        expect(read?.version.versionId).toBe(versionId);
        expect(read?.version.document).toEqual(validDocument);
    });

    it("gives no view for a thread of a different analysis", async () => {
        const { analysisId, threadId, versionId } = await recordThread("view-owner");
        await seedAnalysis("analysis-view-other");

        expect((await store.getThreadView(threadId, "analysis-view-other"))._unsafeUnwrap()).toBeNull();
        expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()?.version.versionId).toBe(versionId);
    });

    for (const [state, name, change] of [
        ["an archived", "view-archived", "UPDATE cortex_analysis_threads SET deleted_at = now() WHERE thread_id = $1"],
        ["an absent", "view-no-thread", "DELETE FROM cortex_analysis_threads WHERE thread_id = $1"],
    ] as const) {
        it(`gives no view for ${state} thread whose version row survives`, async () => {
            const { analysisId, threadId, versionId } = await recordThread(name);
            expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()?.version.versionId).toBe(versionId);

            expect((await pool.query({ text: change, values: [threadId] })).rowCount).toBe(1);

            expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()).toBeNull();
            expect((await store.getVersion(versionId))._unsafeUnwrap()?.threadId).toBe(threadId);
        });
    }

    for (const [name, replacementAnalysisId, threadType] of [
        ["view-reused-analysis", "analysis-view-replacement", "report"],
        ["view-reused-conversation", "analysis-view-reused-conversation", "conversation"],
    ] as const) {
        it(`gives no view after thread ID reuse (${name})`, async () => {
            const { analysisId, threadId, versionId } = await recordThread(name);
            expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()?.version.versionId).toBe(versionId);

            await seedAnalysis(replacementAnalysisId);
            await pool.query({ text: "DELETE FROM cortex_analysis_threads WHERE thread_id = $1", values: [threadId] });
            await pool.query({
                text: "INSERT INTO cortex_analysis_threads (thread_id, analysis_id, thread_type, user_id) VALUES ($1, $2, $3, 'u-1')",
                values: [threadId, replacementAnalysisId, threadType],
            });

            expect((await store.getVersion(versionId))._unsafeUnwrap()?.threadId).toBe(threadId);
            expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()).toBeNull();
        });
    }

    for (const view of ["[]", '"view"', "1", "null"]) {
        it(`refuses the stored view ${view}, because it is not an object`, async () => {
            const { threadId } = await recordThread(`check-view-${view}`);
            await expect(
                pool.query({ text: "UPDATE cortex_report_versions SET view = $2::json WHERE thread_id = $1", values: [threadId, view] }),
            ).rejects.toMatchObject({ code: "23514", constraint: "cortex_report_versions_view_check" });
        });
    }

    it("takes the new view on a replace", async () => {
        const { analysisId, threadId } = await recordThread("view-replace");

        (
            await store.record({
                document: validDocument,
                snapshot: citedSnapshot,
                view: amendedView,
                analysisId,
                threadId,
                parentThreadId: null,
                parentSeq: null,
            })
        )._unsafeUnwrap();

        expect((await store.getThreadView(threadId, analysisId))._unsafeUnwrap()?.view).toEqual(amendedView);
    });

    it("gives the version and a null view for a row with no view", async () => {
        const { analysisId, threadId, versionId } = await recordThread("view-absent");
        await pool.query({ text: "UPDATE cortex_report_versions SET view = NULL WHERE thread_id = $1", values: [threadId] });

        const read = (await store.getThreadView(threadId, analysisId))._unsafeUnwrap();
        expect(read?.view).toBeNull();
        expect(read?.version.versionId).toBe(versionId);
    });

    it("refuses a stored view that the schema refuses as a corrupt version", async () => {
        const { analysisId, threadId, versionId } = await recordThread("view-corrupt");
        await pool.query({ text: `UPDATE cortex_report_versions SET view = '{"version":2}'::json WHERE thread_id = $1`, values: [threadId] });

        const failure = (await store.getThreadView(threadId, analysisId))._unsafeUnwrapErr();
        expect(failure.type).toBe("corrupt_version");
        if (failure.type === "corrupt_version") {
            expect(failure.versionId).toBe(versionId);
            expect(failure.part).toBe("view");
            expect(failure.issues.length).toBeGreaterThan(0);
        }
    });

    it("reads a version whose stored view is not valid, because the read selects no view", async () => {
        const { threadId, versionId } = await recordThread("view-unread");
        await pool.query({ text: `UPDATE cortex_report_versions SET view = '{"version":2}'::json WHERE thread_id = $1`, values: [threadId] });

        expect((await store.getThreadVersion(threadId))._unsafeUnwrap()?.versionId).toBe(versionId);
        expect((await store.getVersion(versionId))._unsafeUnwrap()?.document).toEqual(validDocument);
    });

    it("gives an absence of the view for a thread with no version", async () => {
        expect((await store.getThreadView("thread-with-no-version", "analysis-with-no-version"))._unsafeUnwrap()).toBeNull();
    });

    it("gives an absence for a version id that no row holds", async () => {
        const version = (await store.getVersion(randomUUID()))._unsafeUnwrap();
        expect(version).toBeNull();
    });

    it("gives an absence for a thread with no version", async () => {
        const version = (await store.getThreadVersion("thread-with-no-version"))._unsafeUnwrap();
        expect(version).toBeNull();
    });
});

describe("a function that a record of a version runs in its transaction", () => {
    const input: RecordVersionInput = {
        versionId: "version-1",
        document: validDocument,
        snapshot: citedSnapshot,
        view: recordedView,
        analysisId: "analysis-also",
        threadId: "thread-also",
        parentThreadId: null,
        parentSeq: null,
    };
    const later: RecordVersionInput = { ...input, versionId: "version-2", document: { ...validDocument, title: "A later report" } };

    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportVersionStore;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("report_versions_also"));
        await makeNotes(pool);
        store = createReportVersionStore({ pool });
        for (const analysisId of [input.analysisId, "analysis-other"]) (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop();
    });

    async function rowsOfVersions(): Promise<unknown[]> {
        return (await pool.query<Record<string, unknown>>("SELECT * FROM cortex_report_versions ORDER BY version_id")).rows;
    }

    describe.each([
        { outcome: "created", earlier: [], record: input, title: "A report" },
        { outcome: "replaced", earlier: [input], record: later, title: "A later report" },
    ] as const)("$outcome", ({ outcome, earlier, record, title }) => {
        beforeEach(async () => {
            for (const version of earlier) (await store.record(version))._unsafeUnwrap();
        });

        it("gets the ref of the row that this record wrote, and commits with the row", async () => {
            const landed = await store.record(record, (client, ref) =>
                tryQuery("test.seen", async () => {
                    const { rows } = await client.query<{ title: string }>(
                        "SELECT document->>'title' AS title FROM cortex_report_versions WHERE version_id = $1",
                        [ref.versionId],
                    );
                    return presentAt(rows, 0).title;
                }).andThen((seen) => writeNote(client, `${ref.outcome} ${ref.versionId}: ${seen}`)),
            );

            expect(landed._unsafeUnwrap()).toEqual({ versionId: "version-1", outcome });
            expect(await notesOf(pool)).toEqual([`${outcome} version-1: ${title}`]);
            expect(await transactionsOf(pool, ["cortex_report_versions", "notes"])).toBe(1);
        });

        it("rolls the row back when it fails, the record gives its error, and a later run records", async () => {
            const before = await rowsOfVersions();

            expect((await store.record(record, (client) => writeNoteAndFail(client, "lost")))._unsafeUnwrapErr()).toBe(REFUSED);

            expect(await rowsOfVersions()).toEqual(before);
            expect(await notesOf(pool)).toEqual([]);
            expect((await store.record(record, (client) => writeNote(client, "kept")))._unsafeUnwrap().outcome).toBe(outcome);
            expect(await notesOf(pool)).toEqual(["kept"]);
        });
    });

    it("is READ COMMITTED with limits for a lock and for a silence, on a host whose default is REPEATABLE READ", async () => {
        const limits: unknown[] = [];

        const landed = await createReportVersionStore({ pool: strictPool(pool) }).record(input, (client) => limitsOf(client).map((of) => void limits.push(of)));

        expect(landed._unsafeUnwrap().outcome).toBe("created");
        expect(limits).toEqual([{ level: "read committed", lock: "10s", idle: "30s" }]);
    });

    it("fails with an error that can pass later when the lock of the row does not come", async () => {
        (await store.record(input))._unsafeUnwrap();
        const holder = await begin(pool);
        try {
            await holder.client.query("SELECT FROM cortex_report_versions FOR UPDATE");

            const failure = (await createReportVersionStore({ pool: impatientPool(pool) }).record(later, () => okAsync(undefined)))._unsafeUnwrapErr();

            expect(failure).toMatchObject({ type: "mutation_failed", op: "report-versions.record.write", cause: { code: "55P03" } });
            if (failure.type === "mutation_failed") expect(canPassLater(failure)).toBe(true);
        } finally {
            holder.client.release(true);
        }
    });

    it.each([
        [
            "with a function",
            (client: TransactionQuerier, ref: RecordedVersionRef) => writeNote(client, `${ref.outcome} ${ref.versionId}`),
            ["created version-1"],
        ],
        ["with none", undefined, []],
    ] as const)("gives the one version to two first runs of one record at the same time, the second one %s", async (_name, also, notes) => {
        const first = await begin(pool);
        try {
            // The row of the first run gets its thread late, thus the second run finds no version of the thread and waits at the primary key.
            await first.client.query(
                "INSERT INTO cortex_report_versions (version_id, analysis_id, thread_id, document, snapshot) VALUES ($1, $2, 'thread-late', '{}', '{}')",
                [input.versionId, input.analysisId],
            );
            const second = store.record(input, also);
            await blockedBehind(pool, first.pid, 1);
            await first.client.query("UPDATE cortex_report_versions SET thread_id = $1", [input.threadId]);
            await first.client.query("COMMIT");

            expect((await second)._unsafeUnwrap()).toEqual({ versionId: "version-1", outcome: "created" });
        } finally {
            first.client.release(true);
        }
        expect(await rowsOfVersions()).toHaveLength(1);
        expect(await notesOf(pool)).toEqual([...notes]);
    });

    it.each<[string, Partial<RecordVersionInput>, object]>([
        ["a malformed document", { document: { notReport: true } }, { type: "malformed_document" }],
        ["a malformed snapshot", { snapshot: { artifacts: { "a.csv": { hash: "h", rows: [{ broken: null }] } } } }, { type: "malformed_snapshot" }],
        ["a parent of another analysis", { parentVersionId: "version-1", analysisId: "analysis-other" }, { type: "parent_analysis_mismatch" }],
        ["an unknown parent", { parentVersionId: "version-none" }, { type: "constraint_violation", cause: { code: "23503" } }],
    ])("does not run for %s", async (_name, over, refusal) => {
        (await store.record(input))._unsafeUnwrap();
        const before = await rowsOfVersions();

        expect((await store.record({ ...later, ...over }, (client) => writeNote(client, "no act")))._unsafeUnwrapErr()).toMatchObject(refusal);

        expect(await notesOf(pool)).toEqual([]);
        expect(await rowsOfVersions()).toEqual(before);
    });

    it("costs nothing when it is absent: the record is one statement on the pool", async () => {
        const counted = countingQuerier(pool);
        const away = Object.assign(counted.pool, { connect: () => Promise.reject(new Error("no connection")) });

        expect((await createReportVersionStore({ pool: away }).record(input))._unsafeUnwrap().outcome).toBe("created");

        expect(counted.calls()).toBe(1);
    });
});
