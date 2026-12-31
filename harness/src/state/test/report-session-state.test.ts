/**
 * The report session-state store, against the Postgres test schema.
 *
 * Each test names its own analysis and thread, thus the cases do not disturb one
 * another inside the one shared schema.
 */

import { setTimeout as sleep } from "node:timers/promises";

import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from "bun:test";
import { okAsync, type Result, type ResultAsync } from "neverthrow";
import { Pool, type PoolClient } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import type { ReportView } from "../../contracts/report-view.js";
import { type AlsoWrite, canPassLater, type Connectable, type DbError, type TransactionQuerier, tryQuery } from "../../lib/db-result.js";
import type { Querier } from "../db.js";
import type { DraftDocument } from "../../report-model/draft.js";
import type { ReportSnapshot } from "../../report-model/reference-resolver.js";
import { upsertAnalysis } from "../analyses.js";
import { createReportSessionStateStore, type DerivationRecord, type PersistDocumentInput, type ReportSessionStateStore } from "../report-session-state.js";
import { presentAt } from "../../lib/present.js";
import { makeNotes, notesOf, REFUSED, transactionsOf, writeNote, writeNoteAndFail } from "./__fixtures__/act-notes.js";
import { begin, holdUntilBlocked, impatientPool, limitsOf, strictPool } from "./__fixtures__/locks.js";
import { citedSnapshot, validDocument, validDraftDocument } from "./__fixtures__/report-docs.js";

const draftView: ReportView = {
    version: 1,
    document: validDocument,
    values: { m1: { type: "metric", text: "1\u0000" } },
    citations: {},
    sources: [],
    markers: {},
};

describe("createReportSessionStateStore", () => {
    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportSessionStateStore;

    beforeAll(async () => {
        const ctx = await withSchema("report_session_state");
        pool = ctx.pool;
        drop = ctx.drop;
        store = createReportSessionStateStore({ pool });
    });

    afterAll(async () => {
        await drop();
    });

    /** Seed the `cortex_analysis_state` row the session-state foreign key needs. */
    async function seedAnalysis(analysisId: string): Promise<void> {
        (await upsertAnalysis(pool, analysisId))._unsafeUnwrap();
    }

    it("takes two first writes at the same time for an analysis with no row, and keeps one row", async () => {
        const input = { threadId: "thread-first", analysisId: "analysis-first", snapshot: citedSnapshot };

        const first = store.writeSnapshot(input);
        const second = store.writeSnapshot(input);

        expect((await first)._unsafeUnwrap()).toEqual((await second)._unsafeUnwrap());
        const { rows } = await pool.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = $1", [input.analysisId]);
        expect(rows).toHaveLength(1);
    });

    it("keeps no row of the analysis when the write of the session state fails", async () => {
        // Postgres refuses the character U+0000 in a jsonb value.
        const snapshot: ReportSnapshot = { artifacts: { "data/\u0000.csv": { hash: "sha256:aa" } } };

        const failed = await store.writeSnapshot({ threadId: "thread-refused", analysisId: "analysis-refused", snapshot });

        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "mutation_failed", cause: { code: "22P05" } });
        const { rows } = await pool.query("SELECT 1 FROM cortex_analysis_state WHERE analysis_id = 'analysis-refused'");
        expect(rows).toHaveLength(0);
    });

    it("keeps the snapshot and the document across two store instances", async () => {
        const analysisId = "analysis-durable";
        await seedAnalysis(analysisId);
        const threadId = "thread-durable";

        const writer = createReportSessionStateStore({ pool });
        const created = (await writer.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        // The pin writes the snapshot first, thus the document is absent at creation.
        expect(created.snapshot).toEqual(citedSnapshot);
        expect(created.document).toBeNull();
        expect(created.analysisId).toBe(analysisId);
        expect(created.createdAt).toBeInstanceOf(Date);

        // A fresh row holds a null document, thus the prior document of the persist is null.
        expect((await writer.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");

        // A second store instance reads the same durable row.
        const reader = createReportSessionStateStore({ pool });
        const state = (await reader.readState(threadId))._unsafeUnwrap();
        expect(state).not.toBeNull();
        expect(state?.document).toEqual(validDraftDocument);
        expect(state?.snapshot).toEqual(citedSnapshot);
    });

    it("keeps the citation records of a pin, and reads a pin with no record map as it stands", async () => {
        const analysisId = "analysis-citation-records";
        await seedAnalysis(analysisId);
        const withRecords = "thread-citation-records";
        const legacy = "thread-citation-legacy";

        const pinned: ReportSnapshot = {
            ...citedSnapshot,
            citationRecords: { "pmid:12345": { citation: "Smith 2020", description: "The primary paper." } },
        };
        (await store.writeSnapshot({ threadId: withRecords, analysisId, snapshot: pinned }))._unsafeUnwrap();
        const read = (await store.readState(withRecords))._unsafeUnwrap();
        expect(read?.snapshot).toEqual(pinned);

        // A stored pin that predates the map carries the key list alone. It loads with no map, thus each
        // reader falls back to the bare key.
        (await store.writeSnapshot({ threadId: legacy, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        await pool.query({
            text: `UPDATE cortex_report_session_state SET snapshot = $2::jsonb WHERE thread_id = $1`,
            values: [legacy, JSON.stringify({ artifacts: citedSnapshot.artifacts, citations: ["pmid:12345"] })],
        });

        const legacyState = (await store.readState(legacy))._unsafeUnwrap();
        if (legacyState === null) throw new Error("the legacy state row is absent");
        const legacySnapshot = legacyState.snapshot;
        if (legacySnapshot === null) throw new Error("legacySnapshot is absent");
        expect(legacySnapshot.citations).toEqual(["pmid:12345"]);
        expect(legacySnapshot.citationRecords).toBeUndefined();
    });

    it("keeps the first row when a second write runs on the same thread", async () => {
        const analysisId = "analysis-insert-if-absent";
        await seedAnalysis(analysisId);
        const threadId = "thread-insert-if-absent";

        const first: ReportSnapshot = { artifacts: { "runs/r1/output/a.csv": { hash: "first-hash", fileType: "output" } } };
        const second: ReportSnapshot = { artifacts: { "runs/r2/output/b.csv": { hash: "second-hash", fileType: "output" } } };

        const created = (await store.writeSnapshot({ threadId, analysisId, snapshot: first }))._unsafeUnwrap();
        expect(created.snapshot).toEqual(first);

        (await store.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap();

        // The second write is insert-if-absent. The row already exists, thus the
        // winner keeps its snapshot and its document, and the store reads that row back.
        const again = (await store.writeSnapshot({ threadId, analysisId, snapshot: second }))._unsafeUnwrap();
        expect(again.snapshot).toEqual(first);
        expect(again.document).toEqual(validDraftDocument);

        // The thread still holds exactly one row.
        const { rows } = await pool.query<{ n: number }>({
            text: "SELECT COUNT(*)::int AS n FROM cortex_report_session_state WHERE thread_id = $1",
            values: [threadId],
        });
        expect(presentAt(rows, 0).n).toBe(1);
    });

    it("refuses the second of two interleaved persists, and keeps the first landing", async () => {
        const analysisId = "analysis-cas";
        await seedAnalysis(analysisId);
        const threadId = "thread-cas";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        // Two turns read the fresh row, thus both hold the null prior document.
        const secondLanding: DraftDocument = {
            title: "A different report",
            sections: [{ kind: "section", id: "s2", title: "Summary", blocks: [{ kind: "text", id: "t2", content: { prose: "Another finding." } }] }],
        };

        const first = (await store.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap();
        expect(first).toBe("persisted");

        // The second turn still holds the null prior document, but the row now holds the
        // first landing, thus the compare-and-swap refuses.
        const second = (await store.persistDocument({ threadId, document: secondLanding, expected: null }))._unsafeUnwrap();
        expect(second).toBe("conflict");

        // The row holds the first landing, and the second turn did not overwrite it.
        const state = (await store.readState(threadId))._unsafeUnwrap();
        expect(state?.document).toEqual(validDraftDocument);
    });

    it("lands a second persist that carries the prior document as its token", async () => {
        const analysisId = "analysis-cas-chain";
        await seedAnalysis(analysisId);
        const threadId = "thread-cas-chain";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        // The first persist lands against the null prior document.
        expect((await store.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap()).toBe("persisted");

        // The next turn reads the stored document, thus its token is the first landing. The prior document
        // still holds, thus the compare-and-swap against the parsed token lands.
        const read = (await store.readState(threadId))._unsafeUnwrap();
        const nextDoc: DraftDocument = {
            title: "A second landing",
            sections: [{ kind: "section", id: "s3", title: "Notes", blocks: [{ kind: "text", id: "t3", content: { prose: "More." } }] }],
        };
        expect((await store.persistDocument({ threadId, document: nextDoc, expected: read?.document ?? null }))._unsafeUnwrap()).toBe("persisted");

        const after = (await store.readState(threadId))._unsafeUnwrap();
        expect(after?.document).toEqual(nextDoc);
    });

    it("gives an absence for a persist against a thread with no row", async () => {
        const outcome = (await store.persistDocument({ threadId: "thread-persist-absent", document: validDraftDocument, expected: null }))._unsafeUnwrap();
        expect(outcome).toBe("absent");
    });

    it("gives an absence for a thread with no row", async () => {
        const state = (await store.readState("thread-with-no-row"))._unsafeUnwrap();
        expect(state).toBeNull();
    });

    it("reads a corrupted row as a typed error", async () => {
        const analysisId = "analysis-corrupt";
        await seedAnalysis(analysisId);
        const docThread = "thread-corrupt-doc";
        const snapThread = "thread-corrupt-snapshot";

        (await store.writeSnapshot({ threadId: docThread, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        await pool.query({ text: `UPDATE cortex_report_session_state SET document = '{"bad":true}'::jsonb WHERE thread_id = $1`, values: [docThread] });

        const docFailure = (await store.readState(docThread))._unsafeUnwrapErr();
        expect(docFailure.type).toBe("corrupt_session_state");
        if (docFailure.type === "corrupt_session_state") {
            expect(docFailure.threadId).toBe(docThread);
            expect(docFailure.part).toBe("document");
            expect(docFailure.issues.length).toBeGreaterThan(0);
        }

        (await store.writeSnapshot({ threadId: snapThread, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        await pool.query({
            text: `UPDATE cortex_report_session_state SET snapshot = '{"artifacts":"nope"}'::jsonb WHERE thread_id = $1`,
            values: [snapThread],
        });

        const snapFailure = (await store.readState(snapThread))._unsafeUnwrapErr();
        expect(snapFailure.type).toBe("corrupt_session_state");
        if (snapFailure.type === "corrupt_session_state") {
            expect(snapFailure.part).toBe("snapshot");
        }
    });

    it("removes the row when the analysis is purged", async () => {
        const analysisId = "analysis-purge-cascade";
        await seedAnalysis(analysisId);
        const threadId = "thread-purge-cascade";

        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        (
            await store.appendDerivation(threadId, {
                outputPath: `report-sessions/${threadId}/derived/a.csv`,
                outputHash: "sha256:aaaaaa",
                sources: [{ path: "runs/r1/output/de.csv", hash: "abc123" }],
                scriptHash: "sha256:bbbbbb",
                script: "import pandas\n",
            })
        )._unsafeUnwrap();
        expect((await store.readState(threadId))._unsafeUnwrap()).not.toBeNull();

        // The analysis_id foreign key cascades. A purge removes the analysis-state row,
        // thus the session-state row and the derivations that it holds go with it.
        await pool.query({ text: "DELETE FROM cortex_analysis_state WHERE analysis_id = $1", values: [analysisId] });

        expect((await store.readState(threadId))._unsafeUnwrap()).toBeNull();
    });

    /** A pool that runs each statement on one client. The append and the stamp call `query` alone. */
    function onClient(client: PoolClient): Querier & Connectable {
        const forward = client.query.bind(client);
        const query: Querier["query"] = (textOrConfig, values) => forward(textOrConfig, values);
        return { query, connect: () => pool.connect() };
    }

    /** Make one new live report thread, and its session-state row. */
    async function seedThread(name: string): Promise<string> {
        const analysisId = `analysis-${name}`;
        await seedAnalysis(analysisId);
        const threadId = `thread-${name}`;
        await pool.query({
            text: "INSERT INTO cortex_analysis_threads (thread_id, analysis_id, thread_type, user_id) VALUES ($1, $2, 'report', 'u-1')",
            values: [threadId, analysisId],
        });
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
        return threadId;
    }

    it("keeps the entry of each of two charts that stamp at the same time", async () => {
        const threadId = await seedThread("seen-concurrent");

        // The first stamp holds the row lock while the second one runs. The second one must merge into the
        // map of the first one, and not into the map that stood when its statement started.
        const first = await pool.connect();
        const second = await pool.connect();
        try {
            await first.query("BEGIN");
            expect((await createReportSessionStateStore({ pool: onClient(first) }).stampSeenChart(threadId, "c1", "hash-1"))._unsafeUnwrap()).toBe("stamped");
            const blocked = createReportSessionStateStore({ pool: onClient(second) }).stampSeenChart(threadId, "c2", "hash-2");
            await waitForBlockedWrite();
            await first.query("COMMIT");
            expect((await blocked)._unsafeUnwrap()).toBe("stamped");
        } finally {
            first.release();
            second.release();
        }

        expect((await store.readState(threadId))._unsafeUnwrap()?.seenCharts).toEqual({ c1: "hash-1", c2: "hash-2" });
    });

    it("replaces the hash of one chart on a second stamp, and keeps each other chart", async () => {
        const threadId = await seedThread("seen-again");
        (await store.stampSeenChart(threadId, "__proto__", "hash-proto"))._unsafeUnwrap();
        (await store.stampSeenChart(threadId, "c1", "hash-old"))._unsafeUnwrap();
        (await store.stampSeenChart(threadId, "c1", "hash-new"))._unsafeUnwrap();

        const seen = (await store.readState(threadId))._unsafeUnwrap()?.seenCharts ?? {};
        expect(Object.entries(seen).sort()).toEqual([
            ["__proto__", "hash-proto"],
            ["c1", "hash-new"],
        ]);
        expect(seen["constructor"]).toBeUndefined();
    });

    it("reads the draft with its saved view, keeps the view past a change of the draft, and replaces view and hash together", async () => {
        const threadId = await seedThread("draft-view");
        const analysisId = "analysis-draft-view";
        const fresh = (await store.readDraft(threadId, analysisId))._unsafeUnwrap();
        const state = (await store.readState(threadId))._unsafeUnwrap();
        if (state === null) throw new Error("the state row is absent");
        expect(fresh?.state).toEqual(state);
        expect(fresh?.rendered).toBeNull();

        expect((await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, null))._unsafeUnwrap()).toBe("stamped");
        const first = (await store.readDraft(threadId, analysisId))._unsafeUnwrap();
        expect(first?.rendered).toEqual({ hash: "hash-1", view: draftView });
        expect(first?.state.renderedDocumentHash).toBe("hash-1");

        (await store.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap();
        const changed = (await store.readDraft(threadId, analysisId))._unsafeUnwrap();
        expect(changed?.state.document).toEqual(validDraftDocument);
        expect(changed?.rendered).toEqual({ hash: "hash-1", view: draftView });

        const nextView: ReportView = { ...draftView, values: { m1: { type: "metric", text: "2" } } };
        expect((await store.saveRenderedView(threadId, { hash: "hash-2", view: nextView }, validDraftDocument))._unsafeUnwrap()).toBe("stamped");
        const second = (await store.readDraft(threadId, analysisId))._unsafeUnwrap();
        expect(second?.rendered).toEqual({ hash: "hash-2", view: nextView });
        expect(second?.state.renderedDocumentHash).toBe("hash-2");
    });

    it("refuses a stale save after another persist, and keeps the earlier view and hash", async () => {
        const threadId = await seedThread("draft-view-stale");
        const analysisId = "analysis-draft-view-stale";
        (await store.persistDocument({ threadId, document: validDraftDocument, expected: null }))._unsafeUnwrap();
        expect((await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, validDraftDocument))._unsafeUnwrap()).toBe("stamped");

        // A render reads the draft, and another turn persists a new draft before the render saves its view.
        const nextDocument: DraftDocument = { ...validDraftDocument, title: "A later draft" };
        expect((await store.persistDocument({ threadId, document: nextDocument, expected: validDraftDocument }))._unsafeUnwrap()).toBe("persisted");

        const staleView: ReportView = { ...draftView, values: { m1: { type: "metric", text: "stale" } } };
        expect((await store.saveRenderedView(threadId, { hash: "hash-stale", view: staleView }, validDraftDocument))._unsafeUnwrap()).toBe("conflict");
        expect((await store.saveRenderedView(threadId, { hash: "hash-stale", view: staleView }, null))._unsafeUnwrap()).toBe("conflict");

        const draft = (await store.readDraft(threadId, analysisId))._unsafeUnwrap();
        expect(draft?.state.document).toEqual(nextDocument);
        expect(draft?.state.renderedDocumentHash).toBe("hash-1");
        expect(draft?.rendered).toEqual({ hash: "hash-1", view: draftView });
    });

    it("gives no draft for a thread of a different analysis", async () => {
        const threadId = await seedThread("draft-owner");
        await seedAnalysis("analysis-draft-other");
        (await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, null))._unsafeUnwrap();

        expect((await store.readDraft(threadId, "analysis-draft-other"))._unsafeUnwrap()).toBeNull();
        expect((await store.readDraft(threadId, "analysis-draft-owner"))._unsafeUnwrap()?.state.threadId).toBe(threadId);
    });

    for (const [state, name, change] of [
        ["an archived", "draft-archived", "UPDATE cortex_analysis_threads SET deleted_at = now() WHERE thread_id = $1"],
        ["an absent", "draft-no-thread", "DELETE FROM cortex_analysis_threads WHERE thread_id = $1"],
    ] as const) {
        it(`gives no draft for ${state} thread whose session-state row survives`, async () => {
            const threadId = await seedThread(name);
            const analysisId = `analysis-${name}`;
            (await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, null))._unsafeUnwrap();
            expect((await store.readDraft(threadId, analysisId))._unsafeUnwrap()?.rendered?.hash).toBe("hash-1");

            expect((await pool.query({ text: change, values: [threadId] })).rowCount).toBe(1);

            expect((await store.readDraft(threadId, analysisId))._unsafeUnwrap()).toBeNull();
            expect((await store.readState(threadId))._unsafeUnwrap()?.renderedDocumentHash).toBe("hash-1");
        });
    }

    for (const [name, replacementAnalysisId, threadType] of [
        ["draft-reused-analysis", "analysis-draft-replacement", "report"],
        ["draft-reused-conversation", "analysis-draft-reused-conversation", "conversation"],
    ] as const) {
        it(`gives no draft after thread ID reuse (${name})`, async () => {
            const threadId = await seedThread(name);
            const analysisId = `analysis-${name}`;
            (await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, null))._unsafeUnwrap();
            expect((await store.readDraft(threadId, analysisId))._unsafeUnwrap()?.rendered?.hash).toBe("hash-1");

            await seedAnalysis(replacementAnalysisId);
            await pool.query({ text: "DELETE FROM cortex_analysis_threads WHERE thread_id = $1", values: [threadId] });
            await pool.query({
                text: "INSERT INTO cortex_analysis_threads (thread_id, analysis_id, thread_type, user_id) VALUES ($1, $2, $3, 'u-1')",
                values: [threadId, replacementAnalysisId, threadType],
            });

            expect((await store.readState(threadId))._unsafeUnwrap()?.renderedDocumentHash).toBe("hash-1");
            expect((await store.readDraft(threadId, analysisId))._unsafeUnwrap()).toBeNull();
        });
    }

    for (const view of ["[]", '"view"', "1", "null"]) {
        it(`refuses the rendered view ${view} with a hash, because it is not an object`, async () => {
            const threadId = await seedThread(`check-view-${view}`);
            await expect(
                pool.query({
                    text: "UPDATE cortex_report_session_state SET rendered_document_hash = 'hash-1', rendered_view = $2::json WHERE thread_id = $1",
                    values: [threadId, view],
                }),
            ).rejects.toMatchObject({ code: "23514", constraint: "cortex_report_session_state_rendered_view_check" });
        });
    }

    it("refuses an object as the rendered view of a row with no hash", async () => {
        const threadId = await seedThread("check-view-hash");
        await expect(
            pool.query({ text: "UPDATE cortex_report_session_state SET rendered_view = '{}'::json WHERE thread_id = $1", values: [threadId] }),
        ).rejects.toMatchObject({ code: "23514", constraint: "cortex_report_session_state_rendered_view_hash_check" });
    });

    it("refuses seen charts that are not an object", async () => {
        const threadId = await seedThread("check-seen-object");
        await expect(
            pool.query({ text: "UPDATE cortex_report_session_state SET seen_charts = '[]'::jsonb WHERE thread_id = $1", values: [threadId] }),
        ).rejects.toMatchObject({ code: "23514", constraint: "cortex_report_session_state_seen_charts_check" });
    });

    // An array of strings is a case of its own, because a jsonpath in lax mode unwraps an array.
    for (const value of ["1", "null", "true", "{}", '["hash"]']) {
        it(`refuses seen charts with the value ${value} beside a string`, async () => {
            const threadId = await seedThread(`check-seen-value-${value}`);
            await expect(
                pool.query({
                    text: "UPDATE cortex_report_session_state SET seen_charts = $2::jsonb WHERE thread_id = $1",
                    values: [threadId, `{"c1":"hash-1","c2":${value}}`],
                }),
            ).rejects.toMatchObject({ code: "23514", constraint: "cortex_report_session_state_seen_charts_strings_check" });
        });
    }

    it("gives a null rendered view for a row with a rendered hash and no saved view", async () => {
        const threadId = await seedThread("draft-view-legacy");
        await pool.query({ text: "UPDATE cortex_report_session_state SET rendered_document_hash = 'hash-1' WHERE thread_id = $1", values: [threadId] });

        const draft = (await store.readDraft(threadId, "analysis-draft-view-legacy"))._unsafeUnwrap();
        expect(draft?.state.renderedDocumentHash).toBe("hash-1");
        expect(draft?.rendered).toBeNull();
    });

    it("reads the state of a row whose stored draft view is not valid, and refuses the draft read", async () => {
        const threadId = await seedThread("draft-view-corrupt");
        (await store.saveRenderedView(threadId, { hash: "hash-1", view: draftView }, null))._unsafeUnwrap();
        await pool.query({ text: `UPDATE cortex_report_session_state SET rendered_view = '{"version":2}'::json WHERE thread_id = $1`, values: [threadId] });

        expect((await store.readState(threadId))._unsafeUnwrap()?.renderedDocumentHash).toBe("hash-1");
        const failure = (await store.readDraft(threadId, "analysis-draft-view-corrupt"))._unsafeUnwrapErr();
        expect(failure.type).toBe("corrupt_session_state");
        if (failure.type === "corrupt_session_state") {
            expect(failure.part).toBe("view");
            expect(failure.issues.length).toBeGreaterThan(0);
        }
    });

    it("gives an absence for a stamp, a save, and a draft read against a thread with no row", async () => {
        expect((await store.stampSeenChart("thread-stamp-absent", "c1", "h"))._unsafeUnwrap()).toBe("absent");
        expect((await store.saveRenderedView("thread-stamp-absent", { hash: "h", view: draftView }, null))._unsafeUnwrap()).toBe("absent");
        expect((await store.saveRenderedView("thread-stamp-absent", { hash: "h", view: draftView }, validDraftDocument))._unsafeUnwrap()).toBe("absent");
        expect((await store.readDraft("thread-stamp-absent", "analysis-stamp-absent"))._unsafeUnwrap()).toBeNull();
    });

    /** One derivation record. Each test names its own output path, thus the name rule reads one case. */
    function derivation(output: string, sourcePath = "runs/r1/output/de.csv"): DerivationRecord {
        return {
            outputPath: `report-sessions/thread-x/derived/${output}`,
            outputHash: `sha256:${output}`,
            sources: [{ path: sourcePath, hash: "abc123" }],
            scriptHash: "sha256:script",
            script: "import pandas\n",
        };
    }

    it("appends each derivation, and the read gives them in the order that they landed", async () => {
        const analysisId = "analysis-derivations";
        await seedAnalysis(analysisId);
        const threadId = "thread-derivations";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        // A fresh row holds no list at all, thus the read gives an empty list.
        const empty = (await store.readState(threadId))._unsafeUnwrap();
        if (empty === null) throw new Error("the state row is absent");
        expect(empty.derivations).toEqual([]);

        const first = derivation("a.csv");
        const second = derivation("b.csv", "runs/r1/output/counts.csv");
        expect((await store.appendDerivation(threadId, first))._unsafeUnwrap()).toBe("appended");
        expect((await store.appendDerivation(threadId, second))._unsafeUnwrap()).toBe("appended");

        // A second store instance reads the same durable list, with each record whole.
        const read = (await createReportSessionStateStore({ pool }).readState(threadId))._unsafeUnwrap();
        if (read === null) throw new Error("the state row is absent");
        expect(read.derivations).toEqual([first, second]);
        // The record carries what a second run needs: the script, the sources, and the output hash.
        const landed = presentAt(read.derivations, 0, "the first derivation");
        expect(landed.script).toBe("import pandas\n");
        expect(landed.sources).toEqual([{ path: "runs/r1/output/de.csv", hash: "abc123" }]);
    });

    it("refuses a second record that holds an output path of the list", async () => {
        const analysisId = "analysis-derivation-name";
        await seedAnalysis(analysisId);
        const threadId = "thread-derivation-name";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        const landed = derivation("yield.csv");
        expect((await store.appendDerivation(threadId, landed))._unsafeUnwrap()).toBe("appended");

        // The output path is unique across the list, thus a second record of that path refuses.
        const repeated: DerivationRecord = { ...landed, outputHash: "sha256:different", script: "import numpy\n" };
        expect((await store.appendDerivation(threadId, repeated))._unsafeUnwrap()).toBe("duplicate");

        // The stored list keeps the first record, thus the refusal changed nothing.
        const read = (await store.readState(threadId))._unsafeUnwrap();
        expect(read?.derivations).toEqual([landed]);
    });

    /**
     * Wait until a backend blocks on a lock over the session-state table.
     *
     * A concurrency case must know that the second write reached the row lock before the first one
     * commits. A `pg_stat_activity` read is that signal, thus the case drives a real wait and never a sleep
     * that a slow machine turns into a pass.
     */
    async function waitForBlockedWrite(): Promise<void> {
        for (let attempt = 0; attempt < 200; attempt += 1) {
            const { rows } = await pool.query<{ waiting: number }>({
                text: `SELECT COUNT(*)::int AS waiting FROM pg_stat_activity
                        WHERE datname = current_database() AND wait_event_type = 'Lock'
                          AND query LIKE '%cortex_report_session_state%'`,
            });
            if ((rows[0]?.waiting ?? 0) > 0) return;
            await sleep(10);
        }
        throw new Error("the second write never blocked on the row lock");
    }

    it("lands one of two concurrent appends of the same output path", async () => {
        const analysisId = "analysis-derivation-race";
        await seedAnalysis(analysisId);
        const threadId = "thread-derivation-race";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        // Two sessions, each on its own connection and inside its own transaction. The first append holds
        // the row lock while the second one runs, thus the second one must re-read the list of the first
        // before it decides. A name rule that read a snapshot of the list would let both records land.
        const first = await pool.connect();
        const second = await pool.connect();
        try {
            const firstStore = createReportSessionStateStore({ pool: onClient(first) });
            const secondStore = createReportSessionStateStore({ pool: onClient(second) });
            const record = derivation("race.csv");

            await first.query("BEGIN");
            await second.query("BEGIN");

            expect((await firstStore.appendDerivation(threadId, record))._unsafeUnwrap()).toBe("appended");
            // The second append blocks on the row that the first one holds. It settles after the commit.
            const blocked = secondStore.appendDerivation(threadId, { ...record, outputHash: "sha256:second" });
            await waitForBlockedWrite();
            await first.query("COMMIT");
            expect((await blocked)._unsafeUnwrap()).toBe("duplicate");
            await second.query("COMMIT");
        } finally {
            first.release();
            second.release();
        }

        // The thread holds the record of the winner, and it holds it one time.
        const read = (await store.readState(threadId))._unsafeUnwrap();
        expect(read?.derivations).toEqual([derivation("race.csv")]);
    });

    it("gives an absence for an append against a thread with no row", async () => {
        expect((await store.appendDerivation("thread-derivation-absent", derivation("a.csv")))._unsafeUnwrap()).toBe("absent");
    });

    it("reads a row whose list predates the column as an empty list", async () => {
        const analysisId = "analysis-derivation-legacy";
        await seedAnalysis(analysisId);
        const threadId = "thread-derivation-legacy";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        // A row written before the column existed carries SQL NULL. The read gives an empty list, and it
        // gives no error, because a session that derived nothing holds none.
        await pool.query({ text: "UPDATE cortex_report_session_state SET derivations = NULL WHERE thread_id = $1", values: [threadId] });
        const read = (await store.readState(threadId))._unsafeUnwrap();
        expect(read?.derivations).toEqual([]);
        expect(read?.snapshot).toEqual(citedSnapshot);
    });

    it("reads a corrupted derivation list as a typed error", async () => {
        const analysisId = "analysis-derivation-corrupt";
        await seedAnalysis(analysisId);
        const threadId = "thread-derivation-corrupt";
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();

        await pool.query({
            text: `UPDATE cortex_report_session_state SET derivations = '[{"outputPath":1}]'::jsonb WHERE thread_id = $1`,
            values: [threadId],
        });

        const failure = (await store.readState(threadId))._unsafeUnwrapErr();
        expect(failure.type).toBe("corrupt_session_state");
        if (failure.type === "corrupt_session_state") {
            expect(failure.part).toBe("derivations");
            expect(failure.issues.length).toBeGreaterThan(0);
        }
    });
});

describe("a function that an act of a report session runs in its transaction", () => {
    const threadId = "thread-also";
    const analysisId = "analysis-also";
    const table: DerivationRecord = {
        outputPath: "report-sessions/thread-also/derived/a.csv",
        outputHash: "sha256:a",
        sources: [{ path: "runs/r1/output/de.csv", hash: "abc123" }],
        scriptHash: "sha256:script",
        script: "import pandas\n",
    };
    const rendered = { hash: "hash-1", view: draftView };

    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportSessionStateStore;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("report_session_also"));
        await makeNotes(pool);
        store = createReportSessionStateStore({ pool });
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop();
    });

    type Act = (also?: AlsoWrite, of?: ReportSessionStateStore) => ResultAsync<string, DbError>;

    const persist = (key: string, over: Partial<PersistDocumentInput> = {}): Act => {
        return (also, of = store) =>
            of.persistDocument({ threadId, document: validDraftDocument, expected: null, call: { key, result: { landed: 1 }, also }, ...over });
    };
    const append =
        (thread = threadId): Act =>
        (also, of = store) =>
            of.appendDerivation(thread, table, also);
    /** A record of a run that has the claim of its script. */
    const appendOfScript: Act = (also, of = store) =>
        store
            .claimScript(threadId, "turn-1:c1", "run-1")
            .andThen(() => of.appendDerivation(threadId, table, also, { key: "turn-1:c1", run: "run-1", changes: ["derive a table"] }));
    const save =
        (thread = threadId): Act =>
        (also, of = store) =>
            of.saveRenderedView(thread, rendered, null, also);

    /** The row of the session with the key of each stored result. */
    async function rowsOfSession(): Promise<unknown[]> {
        const { rows } = await pool.query<Record<string, unknown>>(
            "SELECT s.*, (SELECT array_agg(call_key) FROM cortex_authoring_results) AS call_keys FROM cortex_report_session_state s ORDER BY thread_id",
        );
        return rows;
    }

    describe.each([
        {
            name: "persistDocument",
            act: persist("turn-1:c1"),
            done: "persisted",
            tables: ["cortex_report_session_state", "cortex_authoring_results"],
            seen: "SELECT s.document->>'title' || ' of ' || r.call_key AS seen FROM cortex_report_session_state s JOIN cortex_authoring_results r USING (thread_id)",
            change: "A report of turn-1:c1",
            timeout: { type: "query_failed", op: "report-session-state.persistDocument.lock" },
        },
        {
            name: "appendDerivation",
            act: append(),
            done: "appended",
            tables: ["cortex_report_session_state"],
            seen: "SELECT derivations->0->>'outputPath' AS seen FROM cortex_report_session_state",
            change: table.outputPath,
            timeout: { type: "mutation_failed", op: "report-session-state.appendDerivation" },
        },
        {
            name: "saveRenderedView",
            act: save(),
            done: "stamped",
            tables: ["cortex_report_session_state"],
            seen: "SELECT rendered_document_hash AS seen FROM cortex_report_session_state",
            change: rendered.hash,
            timeout: { type: "mutation_failed", op: "report-session-state.saveRenderedView" },
        },
    ])("$name", ({ act, done, tables, seen, change, timeout }) => {
        it("sees the change of the act, and commits with it", async () => {
            const outcome = await act((client) =>
                tryQuery("test.seen", async () => String(presentAt((await client.query<{ seen: string | null }>(seen)).rows, 0).seen)).andThen((value) =>
                    writeNote(client, value),
                ),
            );

            expect(outcome._unsafeUnwrap()).toBe(done);
            expect(await notesOf(pool)).toEqual([change]);
            expect(await transactionsOf(pool, [...tables, "notes"])).toBe(1);
        });

        it("rolls the act back when it fails, the act gives its error, and a later run does the act", async () => {
            const before = await rowsOfSession();

            expect((await act((client) => writeNoteAndFail(client, "lost")))._unsafeUnwrapErr()).toBe(REFUSED);

            expect(await rowsOfSession()).toEqual(before);
            expect(await notesOf(pool)).toEqual([]);
            expect((await act((client) => writeNote(client, "kept")))._unsafeUnwrap()).toBe(done);
            expect(await notesOf(pool)).toEqual(["kept"]);
        });

        it("is READ COMMITTED with limits for a lock and for a silence, on a host whose default is REPEATABLE READ", async () => {
            const limits: unknown[] = [];

            const outcome = await act(
                (client) => limitsOf(client).map((of) => void limits.push(of)),
                createReportSessionStateStore({ pool: strictPool(pool) }),
            );

            expect(outcome._unsafeUnwrap()).toBe(done);
            expect(limits).toEqual([{ level: "read committed", lock: "10s", idle: "30s" }]);
        });

        it("fails with an error that can pass later when the lock of the row does not come", async () => {
            const holder = await begin(pool);
            try {
                await holder.client.query("SELECT FROM cortex_report_session_state FOR UPDATE");

                const failure = (await act(() => okAsync(undefined), createReportSessionStateStore({ pool: impatientPool(pool) })))._unsafeUnwrapErr();

                expect(failure).toMatchObject({ ...timeout, cause: { code: "55P03" } });
                expect(canPassLater(failure)).toBe(true);
            } finally {
                holder.client.release(true);
            }
        });
    });

    it.each([
        ["a persist whose draft changed", "conflict", persist("turn-1:c2")],
        ["a persist with no row", "absent", persist("turn-1:c2", { threadId: "thread-none" })],
        ["a second run of the call of a persist", "replayed", persist("turn-1:c1", { expected: validDraftDocument })],
        ["a second record of one output path", "duplicate", append()],
        ["a record with no row", "absent", append("thread-none")],
        ["a view whose draft changed", "conflict", save()],
        ["a view with no row", "absent", save("thread-none")],
    ] as const)("does not run for %s: %s", async (_name, outcome, act) => {
        expect((await persist("turn-1:c1")())._unsafeUnwrap()).toBe("persisted");
        expect((await append()())._unsafeUnwrap()).toBe("appended");
        const before = await rowsOfSession();

        expect((await act((client) => writeNote(client, "no act")))._unsafeUnwrap()).toBe(outcome);

        expect(await notesOf(pool)).toEqual([]);
        expect(await rowsOfSession()).toEqual(before);
    });

    it.each([
        ["two runs of one persist", ["persisted", "replayed"], persist("turn-1:c1"), persist("turn-1:c1")],
        ["the persists of two calls", ["conflict", "persisted"], persist("turn-1:c1"), persist("turn-1:c2")],
        ["two runs of one appendDerivation", ["appended", "duplicate"], append(), append()],
    ] as const)("runs one time for %s at the same time, and the second one waits until it ended", async (_name, outcomes, one, other) => {
        // The second run must see what the first one committed, also where the default level hides it.
        const strict = createReportSessionStateStore({ pool: strictPool(pool) });
        const waitForTheOther: AlsoWrite = (client) => holdUntilBlocked(pool, client).andThen(() => writeNote(client, "one of two"));

        const run = async (act: Act) => (await act(waitForTheOther, strict))._unsafeUnwrap();

        expect((await Promise.all([run(one), run(other)])).sort()).toEqual([...outcomes]);

        expect(await notesOf(pool)).toEqual(["one of two"]);
    });

    it.each([
        ["a persist with no call", "persisted", persist("", { call: undefined }), { connects: 0, statements: 1 }],
        ["a record", "appended", append(), { connects: 0, statements: 1 }],
        ["a view", "stamped", save(), { connects: 0, statements: 1 }],
        // The transaction of the stored result: BEGIN, the lock, the document, the result, and COMMIT.
        ["a persist with a call", "persisted", persist("turn-1:c1"), { connects: 1, statements: 5 }],
        // The transaction of the line of the script: BEGIN, the record, the line, and COMMIT.
        ["a record of a script", "appended", appendOfScript, { connects: 1, statements: 4 }],
    ] as const)("costs nothing when it is absent: %s", async (_name, outcome, act, asks) => {
        const asked = { connects: 0, statements: 0 };
        const counted = (querier: Querier): Querier => ({
            query: (...args) => {
                asked.statements += 1;
                return querier.query(...args);
            },
        });
        const countingPool: Querier & Connectable = {
            ...counted(pool),
            connect: async () => {
                asked.connects += 1;
                const client = await pool.connect();
                return { ...counted(client), release: (destroy) => client.release(destroy) };
            },
        };

        expect((await act(undefined, createReportSessionStateStore({ pool: countingPool })))._unsafeUnwrap()).toBe(outcome);

        expect(asked).toEqual(asks);
    });
});

describe("the runs of a script of a report session", () => {
    const threadId = "thread-script";
    const analysisId = "analysis-script";
    const KEY = "turn-1:c1";

    let pool: Pool;
    let drop: () => Promise<void>;
    let store: ReportSessionStateStore;

    beforeEach(async () => {
        ({ pool, drop } = await withSchema("report_session_script"));
        await makeNotes(pool);
        store = createReportSessionStateStore({ pool });
        (await store.writeSnapshot({ threadId, analysisId, snapshot: citedSnapshot }))._unsafeUnwrap();
    });

    afterEach(async () => {
        await drop();
    });

    type Act = (run: string, name: string, also?: AlsoWrite, of?: ReportSessionStateStore) => Promise<Result<string, DbError>>;

    /** Give the draft the title `name`, as the run reads it now. */
    const edit: Act = async (run, name, also, of = store) => {
        const expected = (await store.readState(threadId))._unsafeUnwrap()?.document ?? null;
        return of.persistDocument({
            threadId,
            document: { ...validDraftDocument, title: name },
            expected,
            call: { key: KEY, run, changes: [`edit ${name}`], also },
        });
    };

    const derive: Act = async (run, name, also, of = store) => {
        const record: DerivationRecord = { outputPath: name, outputHash: "sha256:a", sources: [], scriptHash: "sha256:script", script: "import pandas\n" };
        return of.appendDerivation(threadId, record, also, { key: KEY, run, changes: [`derive ${name}`] });
    };

    const claim = async (run: string, of = store): Promise<readonly string[]> => (await of.claimScript(threadId, KEY, run))._unsafeUnwrap();

    /** What the acts of the scripts left: the title, the derived tables, and the stored rows. */
    async function left() {
        const state = (await store.readState(threadId))._unsafeUnwrap();
        const { rows } = await pool.query<{ result: unknown }>("SELECT result FROM cortex_authoring_results ORDER BY call_key");
        return { title: state?.document?.title, tables: state?.derivations.map(({ outputPath }) => outputPath), stored: rows.map(({ result }) => result) };
    }

    /** A store whose transactions stay open before their `COMMIT` until a different backend waits for them. `start` makes that backend. */
    function heldOpen(start: () => void): ReportSessionStateStore {
        const connect: Connectable["connect"] = async () => {
            const client = await pool.connect();
            const query: TransactionQuerier["query"] = async (text, values) => {
                if (text === "COMMIT") (await holdUntilBlocked(pool, client, start))._unsafeUnwrap();
                return client.query(text, values);
            };
            return { query, release: (destroy) => client.release(destroy) };
        };
        return createReportSessionStateStore({ pool: Object.assign(new Pool(), { connect }) });
    }

    it("gives no changes to the first run, and each landed change to each later run, in the order of the landings", async () => {
        expect(await claim("run-1")).toEqual([]);
        expect((await edit("run-1", "one"))._unsafeUnwrap()).toBe("persisted");
        expect((await derive("run-1", "a.csv"))._unsafeUnwrap()).toBe("appended");
        expect((await edit("run-1", "two"))._unsafeUnwrap()).toBe("persisted");

        const changes = ["edit one", "derive a.csv", "edit two"];
        expect(await claim("run-2")).toEqual(changes);
        expect(await claim("run-3")).toEqual(changes);

        expect((await store.claimScript(threadId, "turn-1:c2", "run-4"))._unsafeUnwrap()).toEqual([]);
        expect((await left()).stored).toEqual([
            { run: "run-3", changes },
            { run: "run-4", changes: [] },
        ]);
    });

    describe.each([
        { name: "an edit", act: edit, done: "persisted", change: "edit" },
        { name: "a derived table", act: derive, done: "appended", change: "derive" },
    ])("$name", ({ act, done, change }) => {
        it.each([
            ["with a function in its transaction", (client: TransactionQuerier) => writeNote(client, "landed")],
            ["alone", undefined],
        ] as const)("lands nothing for a run that lost its claim, %s", async (_name, also) => {
            await claim("run-1");
            expect((await act("run-1", "kept", also))._unsafeUnwrap()).toBe(done);
            await claim("run-2");
            const [before, notes] = [await left(), await notesOf(pool)];

            expect((await act("run-1", "lost", also))._unsafeUnwrap()).toBe("taken-over");

            expect([await left(), await notesOf(pool)]).toEqual([before, notes]);
            expect((await act("run-2", "lost", also))._unsafeUnwrap()).toBe(done);
            expect(await claim("run-3")).toEqual([`${change} kept`, `${change} lost`]);
        });

        it("lands nothing for a run that has no claim", async () => {
            const before = await left();

            expect((await act("run-1", "lost"))._unsafeUnwrap()).toBe("taken-over");

            expect(await left()).toEqual(before);
        });

        it("keeps no change when the function in its transaction fails", async () => {
            await claim("run-1");
            const before = await left();

            expect((await act("run-1", "lost", (client) => writeNoteAndFail(client, "lost")))._unsafeUnwrapErr()).toBe(REFUSED);

            expect([await left(), await notesOf(pool)]).toEqual([before, []]);
            expect((await act("run-1", "kept"))._unsafeUnwrap()).toBe(done);
            expect(await claim("run-2")).toEqual([`${change} kept`]);
        });

        it("is in the list of a claim that started while it was open", async () => {
            const strict = createReportSessionStateStore({ pool: strictPool(pool) });
            await claim("run-1");
            const claims: Promise<readonly string[]>[] = [];

            const landed = await act("run-1", "open", (client) => holdUntilBlocked(pool, client, () => claims.push(claim("run-2", strict))));

            expect(landed._unsafeUnwrap()).toBe(done);
            expect(await Promise.all(claims)).toEqual([[`${change} open`]]);
        });

        it("lands nothing when it waited for the claim of a later run", async () => {
            const strict = createReportSessionStateStore({ pool: strictPool(pool) });
            await claim("run-1");
            const before = await left();
            const late: ReturnType<Act>[] = [];

            const changes = await claim(
                "run-2",
                heldOpen(() => late.push(act("run-1", "late", (client) => writeNote(client, "late"), strict))),
            );

            expect(changes).toEqual([]);
            expect((await Promise.all(late)).map((outcome) => outcome._unsafeUnwrap())).toEqual(["taken-over"]);
            expect([await left(), await notesOf(pool)]).toEqual([{ ...before, stored: [{ run: "run-2", changes: [] }] }, []]);
        });
    });

    it.each([
        [
            "an edit whose draft changed",
            "conflict",
            () => store.persistDocument({ threadId, document: validDraftDocument, expected: null, call: ofRun("edit stale") }),
        ],
        ["a second record of one output path", "duplicate", () => derive("run-1", "a.csv")],
        [
            "an edit of an absent thread",
            "absent",
            () => store.persistDocument({ threadId: "thread-none", document: validDraftDocument, expected: null, call: ofRun("edit none") }),
        ],
    ] as const)("keeps no change for %s: %s", async (_name, outcome, act) => {
        await claim("run-1");
        (await edit("run-1", "one"))._unsafeUnwrap();
        (await derive("run-1", "a.csv"))._unsafeUnwrap();
        const before = await left();

        expect((await act())._unsafeUnwrap()).toBe(outcome);

        expect(await left()).toEqual(before);
    });

    function ofRun(change: string) {
        return { key: KEY, run: "run-1", changes: [change] };
    }

    it("gives the session to the last one of two runs that start at the same time", async () => {
        const claims: Promise<readonly string[]>[] = [];
        const strict = createReportSessionStateStore({ pool: strictPool(pool) });

        expect(
            await claim(
                "run-1",
                heldOpen(() => claims.push(claim("run-2", strict))),
            ),
        ).toEqual([]);

        expect(await Promise.all(claims)).toEqual([[]]);
        expect((await edit("run-1", "first"))._unsafeUnwrap()).toBe("taken-over");
        expect((await edit("run-2", "second"))._unsafeUnwrap()).toBe("persisted");
    });

    it("gives an empty list and keeps no claim for a thread with no row", async () => {
        expect((await store.claimScript("thread-none", KEY, "run-1"))._unsafeUnwrap()).toEqual([]);

        expect((await left()).stored).toEqual([]);
    });

    it("refuses a claim of the stored result of a direct call, and keeps that result", async () => {
        const call = { key: KEY, result: { landed: 1 } };
        (await store.persistDocument({ threadId, document: validDraftDocument, expected: null, call }))._unsafeUnwrap();

        const failure = (await store.claimScript(threadId, KEY, "run-1"))._unsafeUnwrapErr();

        expect(failure).toMatchObject({ type: "mutation_failed", op: "report-session-state.claimScript", cause: { name: "ZodError" } });
        expect(canPassLater(failure)).toBe(false);
        expect((await left()).stored).toEqual([call.result]);
    });

    it("fails with an error that can pass later when an open edit does not end", async () => {
        const holder = await begin(pool);
        try {
            await holder.client.query("SELECT FROM cortex_report_session_state FOR UPDATE");

            const failure = (await createReportSessionStateStore({ pool: impatientPool(pool) }).claimScript(threadId, KEY, "run-1"))._unsafeUnwrapErr();

            expect(failure).toMatchObject({ type: "mutation_failed", op: "report-session-state.claimScript", cause: { code: "55P03" } });
            expect(canPassLater(failure)).toBe(true);
        } finally {
            holder.client.release(true);
        }
    });
});
