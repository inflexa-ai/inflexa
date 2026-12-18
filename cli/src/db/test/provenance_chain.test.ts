import { beforeEach, describe, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { freshDb } from "../../test_support/db.ts";
import { asStr256 } from "../../lib/types.ts";
import { db } from "../primary.ts";
import {
    appendPendingProvenanceEvent,
    commitProvenanceChainLink,
    deleteAnalysis,
    insertAnalysis,
    insertAnchor,
    insertProvenanceDrop,
} from "../primary_mutation.ts";
import {
    countPendingProvenanceEvents,
    countProvenanceDrops,
    getAnalysisRecorderSnapshot,
    getAnalysisVerificationSnapshot,
    getProvenanceChainHashAt,
    getProvenanceChainHead,
    getProvenanceFlushSnapshot,
    listAnalysesWithPendingProvenance,
    listPendingProvenanceEvents,
    listProvenanceChain,
    listProvenanceDrops,
} from "../primary_query.ts";

function sharedConn(): Database {
    return db()._unsafeUnwrap();
}

function seedAnalysis(id: string): void {
    insertAnalysis(
        {
            id,
            createdAt: 1000,
            updatedAt: 1000,
            name: asStr256(id),
            slug: id,
            anchorId: "anc",
        },
        { type: "named", projectId: "prj" },
    )._unsafeUnwrap();
}

beforeEach(() => {
    freshDb();
    sharedConn().run("INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id) VALUES ('prj', 1, 1, 'Default', NULL, '', NULL)");
    insertAnchor({
        id: "anc",
        createdAt: 1,
        updatedAt: 1,
        cachedPath: "/tmp/x",
        markerWritten: true,
        lastSeen: 1,
    })._unsafeUnwrap();
    seedAnalysis("a1");
    seedAnalysis("a2");
});

describe("pending provenance event spool", () => {
    test("appends events with strictly monotonic ids, lists per analysis, counts, and lists analyses with pending rows", () => {
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(listPendingProvenanceEvents("a1")._unsafeUnwrap()).toEqual([]);
        expect(listAnalysesWithPendingProvenance()._unsafeUnwrap()).toEqual([]);

        const id1 = appendPendingProvenanceEvent("a2", '{"delta":1}', 10)._unsafeUnwrap();
        const id2 = appendPendingProvenanceEvent("a1", '{"delta":2}', 11)._unsafeUnwrap();
        const id3 = appendPendingProvenanceEvent("a1", '{"delta":3}', 12)._unsafeUnwrap();

        expect(id1).toBeGreaterThan(0);
        expect(id2).toBeGreaterThan(id1);
        expect(id3).toBeGreaterThan(id2);

        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(2);
        expect(countPendingProvenanceEvents("a2")._unsafeUnwrap()).toBe(1);
        expect(countPendingProvenanceEvents("ghost")._unsafeUnwrap()).toBe(0);

        expect(listPendingProvenanceEvents("a1")._unsafeUnwrap()).toEqual([
            { id: id2, createdAt: 11, deltaJson: '{"delta":2}', analysisId: "a1" },
            { id: id3, createdAt: 12, deltaJson: '{"delta":3}', analysisId: "a1" },
        ]);
        expect(listAnalysesWithPendingProvenance()._unsafeUnwrap()).toEqual(["a1", "a2"]);
    });

    test("AUTOINCREMENT never reuses drained ids after the spool empties", () => {
        const id1 = appendPendingProvenanceEvent("a1", '{"prefix":{}}', 10)._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            createdAt: 20,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: id1,
        })._unsafeUnwrap();

        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        const id2 = appendPendingProvenanceEvent("a1", '{"prefix":{}}', 30)._unsafeUnwrap();
        expect(id2).toBeGreaterThan(id1);
    });

    test("appendPendingProvenanceEvent for an unknown analysis fails with foreign_key violation", () => {
        const error = appendPendingProvenanceEvent("ghost", "{}")._unsafeUnwrapErr();
        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key", op: "appendPendingProvenanceEvent" });
    });
});

describe("commitProvenanceChainLink and chain queries", () => {
    test("drains only rows with id <= maxPendingId and leaves newer arrivals and other analyses intact", () => {
        const a1First = appendPendingProvenanceEvent("a1", '{"e":1}', 10)._unsafeUnwrap();
        const a2Only = appendPendingProvenanceEvent("a2", '{"e":9}', 11)._unsafeUnwrap();
        const a1Second = appendPendingProvenanceEvent("a1", '{"e":2}', 12)._unsafeUnwrap();
        const a1MidFlushArrival = appendPendingProvenanceEvent("a1", '{"e":3}', 13)._unsafeUnwrap();

        commitProvenanceChainLink({
            seq: 1,
            createdAt: 100,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "sig1",
            analysisId: "a1",
            maxPendingId: a1Second,
        })._unsafeUnwrap();

        expect(a1First).toBeLessThan(a1Second);
        expect(listPendingProvenanceEvents("a1")._unsafeUnwrap()).toEqual([{ id: a1MidFlushArrival, createdAt: 13, deltaJson: '{"e":3}', analysisId: "a1" }]);
        expect(listPendingProvenanceEvents("a2")._unsafeUnwrap()).toEqual([{ id: a2Only, createdAt: 11, deltaJson: '{"e":9}', analysisId: "a2" }]);
        expect(listAnalysesWithPendingProvenance()._unsafeUnwrap()).toEqual(["a1", "a2"]);

        // Committing seq = 2 with maxPendingId = null leaves a1's remaining spool row untouched.
        commitProvenanceChainLink({
            seq: 2,
            createdAt: 200,
            payloadJson: '{"prefix":{}}',
            prevChainHash: "h1",
            chainHash: "h2",
            signature: "sig2",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(1);

        const rows = listProvenanceChain("a1")._unsafeUnwrap();
        expect(rows).toEqual([
            {
                seq: 1,
                createdAt: 100,
                payloadKind: "delta",
                payloadJson: '{"prefix":{}}',
                prevChainHash: null,
                chainHash: "h1",
                signature: "sig1",
                analysisId: "a1",
            },
            {
                seq: 2,
                createdAt: 200,
                payloadKind: "delta",
                payloadJson: '{"prefix":{}}',
                prevChainHash: "h1",
                chainHash: "h2",
                signature: "sig2",
                analysisId: "a1",
            },
        ]);

        expect(getProvenanceChainHead("a1")._unsafeUnwrap()).toEqual({ seq: 2, chainHash: "h2" });
        expect(getProvenanceChainHead("a2")._unsafeUnwrap()).toBeNull();
        expect(getProvenanceChainHashAt("a1", 1)._unsafeUnwrap()).toBe("h1");
        expect(getProvenanceChainHashAt("a1", 2)._unsafeUnwrap()).toBe("h2");
        expect(getProvenanceChainHashAt("a1", 3)._unsafeUnwrap()).toBeNull();
        expect(getProvenanceChainHashAt("ghost", 1)._unsafeUnwrap()).toBeNull();
    });

    test("clearLegacyColumns atomically clears all four analyses.provenance* columns when sealing seq = 1", () => {
        sharedConn().run(`UPDATE analyses SET provenance = '{"prefix":{}}', updated_at = 555, last_activity_at = 777 WHERE id = 'a1'`);
        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()?.legacyProvenance).toBe('{"prefix":{}}');
        const pendingId = appendPendingProvenanceEvent("a1", '{"prefix":{}}', 10)._unsafeUnwrap();

        commitProvenanceChainLink({
            seq: 1,
            createdAt: 900,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: pendingId,
            clearLegacyColumns: true,
        })._unsafeUnwrap();

        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()?.legacyProvenance).toBeNull();
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(0);
        expect(
            sharedConn()
                .query<
                    {
                        updated_at: number;
                        last_activity_at: number;
                        provenance: string | null;
                        provenance_chain_hash: string | null;
                        provenance_signature: string | null;
                        provenance_prev_chain_hash: string | null;
                    },
                    []
                >(
                    "SELECT updated_at, last_activity_at, provenance, provenance_chain_hash, provenance_signature, provenance_prev_chain_hash FROM analyses WHERE id = 'a1'",
                )
                .get(),
        ).toEqual({
            updated_at: 555,
            last_activity_at: 777,
            provenance: null,
            provenance_chain_hash: null,
            provenance_signature: null,
            provenance_prev_chain_hash: null,
        });
    });

    test("concurrent seq conflict returns constraint_violation (unique) and rolls back spool delete and legacy clear", () => {
        sharedConn().run(`UPDATE analyses SET provenance = '{"prefix":{}}' WHERE id = 'a1'`);
        const pendingId = appendPendingProvenanceEvent("a1", '{"prefix":{}}', 10)._unsafeUnwrap();

        commitProvenanceChainLink({
            seq: 1,
            createdAt: 100,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1-winner",
            signature: "sig-winner",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        // Competing writer tries to commit seq = 1 again with spool drain + legacy clear.
        const errSeq1 = commitProvenanceChainLink({
            seq: 1,
            createdAt: 101,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1-loser",
            signature: "sig-loser",
            analysisId: "a1",
            maxPendingId: pendingId,
            clearLegacyColumns: true,
        })._unsafeUnwrapErr();
        expect(errSeq1).toMatchObject({ type: "constraint_violation", constraint: "unique", op: "commitProvenanceChainLink" });
        // Rollback kept both the pending spool row and legacy column intact.
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(1);
        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()?.legacyProvenance).toBe('{"prefix":{}}');

        // Same unique classification at seq = 2 when competing against an already-committed seq = 2.
        commitProvenanceChainLink({
            seq: 2,
            createdAt: 200,
            payloadJson: '{"prefix":{}}',
            prevChainHash: "h1-winner",
            chainHash: "h2-winner",
            signature: "sig2-winner",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        const errSeq2 = commitProvenanceChainLink({
            seq: 2,
            createdAt: 201,
            payloadJson: '{"prefix":{}}',
            prevChainHash: "h1-winner",
            chainHash: "h2-loser",
            signature: "sig2-loser",
            analysisId: "a1",
            maxPendingId: pendingId,
        })._unsafeUnwrapErr();
        expect(errSeq2).toMatchObject({ type: "constraint_violation", constraint: "unique", op: "commitProvenanceChainLink" });
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(1);
    });

    test("forked prevChainHash fails trigger and rolls back spool delete", () => {
        const pendingId = appendPendingProvenanceEvent("a1", '{"prefix":{}}', 10)._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();

        const error = commitProvenanceChainLink({
            seq: 2,
            payloadJson: '{"prefix":{}}',
            prevChainHash: "wrong-hash",
            chainHash: "h2",
            signature: "s2",
            analysisId: "a1",
            maxPendingId: pendingId,
        })._unsafeUnwrapErr();
        expect(error).toMatchObject({ type: "mutation_failed", op: "commitProvenanceChainLink" });
        expect(countPendingProvenanceEvents("a1")._unsafeUnwrap()).toBe(1);
    });

    test("CHECK constraints reject non-integer seq and empty strings across chain, pending, and drop mutations", () => {
        const nonIntSeq = commitProvenanceChainLink({
            seq: 1.5,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrapErr();
        expect(nonIntSeq).toMatchObject({ type: "constraint_violation", constraint: "check", op: "commitProvenanceChainLink" });

        const emptyPayload = commitProvenanceChainLink({
            seq: 1,
            payloadJson: "",
            prevChainHash: null,
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrapErr();
        expect(emptyPayload).toMatchObject({ type: "constraint_violation", constraint: "check", op: "commitProvenanceChainLink" });

        const emptyPrevAtGenesis = commitProvenanceChainLink({
            seq: 1,
            payloadJson: '{"prefix":{}}',
            prevChainHash: "",
            chainHash: "h1",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrapErr();
        expect(emptyPrevAtGenesis).toMatchObject({ type: "constraint_violation", constraint: "check", op: "commitProvenanceChainLink" });

        const emptyHash = commitProvenanceChainLink({
            seq: 1,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "",
            signature: "s1",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrapErr();
        expect(emptyHash).toMatchObject({ type: "constraint_violation", constraint: "check", op: "commitProvenanceChainLink" });

        const emptySig = commitProvenanceChainLink({
            seq: 1,
            payloadJson: '{"prefix":{}}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrapErr();
        expect(emptySig).toMatchObject({ type: "constraint_violation", constraint: "check", op: "commitProvenanceChainLink" });

        expect(appendPendingProvenanceEvent("a1", "")._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "check",
            op: "appendPendingProvenanceEvent",
        });

        expect(
            insertProvenanceDrop({ id: "", eventType: "run_started", errorMessage: "err", eventJson: "{}", analysisId: "a1" })._unsafeUnwrapErr(),
        ).toMatchObject({ type: "constraint_violation", constraint: "check", op: "insertProvenanceDrop" });
        expect(insertProvenanceDrop({ eventType: "", errorMessage: "err", eventJson: "{}", analysisId: "a1" })._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "check",
            op: "insertProvenanceDrop",
        });
        expect(insertProvenanceDrop({ eventType: "run_started", errorMessage: "", eventJson: "{}", analysisId: "a1" })._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "check",
            op: "insertProvenanceDrop",
        });
        expect(insertProvenanceDrop({ eventType: "run_started", errorMessage: "err", eventJson: "", analysisId: "a1" })._unsafeUnwrapErr()).toMatchObject({
            type: "constraint_violation",
            constraint: "check",
            op: "insertProvenanceDrop",
        });
    });
});

describe("provenance drop ledger", () => {
    test("inserts drops with minted UUIDv7 or explicit id, counts, and lists in created_at ASC, id ASC order", () => {
        expect(countProvenanceDrops("a1")._unsafeUnwrap()).toBe(0);
        expect(listProvenanceDrops("a1")._unsafeUnwrap()).toEqual([]);

        const mintedId = insertProvenanceDrop({
            createdAt: 50,
            eventType: "run_started",
            errorMessage: "builder threw",
            eventJson: '{"type":"run_started"}',
            analysisId: "a1",
        })._unsafeUnwrap();
        expect(mintedId).toHaveLength(36);
        expect(mintedId.charAt(14)).toBe("7");

        insertProvenanceDrop({
            id: "drop-b",
            createdAt: 20,
            eventType: "step_completed",
            errorMessage: "bad step",
            eventJson: '{"b":true}',
            analysisId: "a1",
        })._unsafeUnwrap();
        insertProvenanceDrop({
            id: "drop-a",
            createdAt: 20,
            eventType: "file_written",
            errorMessage: "missing call",
            eventJson: '{"a":true}',
            analysisId: "a1",
        })._unsafeUnwrap();
        insertProvenanceDrop({
            id: "drop-other",
            createdAt: 10,
            eventType: "input_added",
            errorMessage: "quarantined",
            eventJson: "{}",
            analysisId: "a2",
        })._unsafeUnwrap();

        expect(countProvenanceDrops("a1")._unsafeUnwrap()).toBe(3);
        expect(countProvenanceDrops("a2")._unsafeUnwrap()).toBe(1);
        expect(listProvenanceDrops("a1")._unsafeUnwrap()).toEqual([
            {
                id: "drop-a",
                createdAt: 20,
                eventType: "file_written",
                errorMessage: "missing call",
                eventJson: '{"a":true}',
                analysisId: "a1",
            },
            {
                id: "drop-b",
                createdAt: 20,
                eventType: "step_completed",
                errorMessage: "bad step",
                eventJson: '{"b":true}',
                analysisId: "a1",
            },
            {
                id: mintedId,
                createdAt: 50,
                eventType: "run_started",
                errorMessage: "builder threw",
                eventJson: '{"type":"run_started"}',
                analysisId: "a1",
            },
        ]);
    });

    test("insertProvenanceDrop for an unknown analysis fails with foreign_key violation", () => {
        const error = insertProvenanceDrop({
            eventType: "x",
            errorMessage: "boom",
            eventJson: "{}",
            analysisId: "ghost",
        })._unsafeUnwrapErr();
        expect(error).toMatchObject({ type: "constraint_violation", constraint: "foreign_key", op: "insertProvenanceDrop" });
    });
});

describe("single-snapshot provenance reads and cascade deletion", () => {
    test("getProvenanceFlushSnapshot handles unknown ids, empty, unsigned/partial legacy, head, anchor hash lookup, pending rows, and outer transactions", () => {
        expect(getProvenanceFlushSnapshot("ghost", null)._unsafeUnwrap()).toBeNull();
        expect(getProvenanceFlushSnapshot("ghost", 1)._unsafeUnwrap()).toBeNull();

        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()).toEqual({
            head: null,
            hashAtAnchor: null,
            pendingRows: [],
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });
        expect(getProvenanceFlushSnapshot("a1", 1)._unsafeUnwrap()).toEqual({
            head: null,
            hashAtAnchor: null,
            pendingRows: [],
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });

        // Unsigned legacy row.
        sharedConn().run(`UPDATE analyses SET provenance = '{"legacy":"unsigned"}' WHERE id = 'a1'`);
        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()).toEqual({
            head: null,
            hashAtAnchor: null,
            pendingRows: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });

        // Partial legacy row (hash + prev hash present, signature missing).
        sharedConn().run(
            `UPDATE analyses SET provenance_prev_chain_hash = 'prev-0', provenance_chain_hash = 'hash-partial', provenance_signature = NULL WHERE id = 'a1'`,
        );
        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()).toEqual({
            head: null,
            hashAtAnchor: null,
            pendingRows: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: "prev-0",
            legacyChainHash: "hash-partial",
            legacySignature: null,
        });

        const { expectedPending } = seedTwoLinkFixture();
        expect(getProvenanceFlushSnapshot("a1", null)._unsafeUnwrap()).toEqual({
            head: { seq: 2, chainHash: "h2" },
            hashAtAnchor: null,
            pendingRows: expectedPending,
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });
        expect(getProvenanceFlushSnapshot("a1", 1)._unsafeUnwrap()).toEqual({
            head: { seq: 2, chainHash: "h2" },
            hashAtAnchor: "h1",
            pendingRows: expectedPending,
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });
        expect(getProvenanceFlushSnapshot("a1", 2)._unsafeUnwrap()?.hashAtAnchor).toBe("h2");
        expect(getProvenanceFlushSnapshot("a1", 3)._unsafeUnwrap()?.hashAtAnchor).toBeNull();
        expect(sharedConn().inTransaction).toBe(false);

        // Nested inside an outer transaction: reuses the active snapshot without error or early commit.
        sharedConn().run("BEGIN");
        try {
            const nested = getProvenanceFlushSnapshot("a1", 1)._unsafeUnwrap();
            expect(nested?.head).toEqual({ seq: 2, chainHash: "h2" });
            expect(nested?.hashAtAnchor).toBe("h1");
            expect(sharedConn().inTransaction).toBe(true);
        } finally {
            sharedConn().run("ROLLBACK");
        }
        expect(sharedConn().inTransaction).toBe(false);
    });

    function seedTwoLinkFixture() {
        // Sibling analysis data must not leak into a1's snapshot.
        appendPendingProvenanceEvent("a2", '{"other":1}', 10)._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 1,
            createdAt: 50,
            payloadJson: '{"other":true}',
            prevChainHash: null,
            chainHash: "oh1",
            signature: "os1",
            analysisId: "a2",
            maxPendingId: null,
        })._unsafeUnwrap();
        // Multi-link chain + ordered pending spool rows + cleared legacy columns.
        commitProvenanceChainLink({
            seq: 1,
            createdAt: 100,
            payloadJson: '{"chunk":1}',
            prevChainHash: null,
            chainHash: "h1",
            signature: "sig-1",
            analysisId: "a1",
            maxPendingId: null,
            clearLegacyColumns: true,
        })._unsafeUnwrap();
        commitProvenanceChainLink({
            seq: 2,
            createdAt: 200,
            payloadJson: '{"chunk":2}',
            prevChainHash: "h1",
            chainHash: "h2",
            signature: "sig-2",
            analysisId: "a1",
            maxPendingId: null,
        })._unsafeUnwrap();
        const p1 = appendPendingProvenanceEvent("a1", '{"p":1}', 210)._unsafeUnwrap();
        const p2 = appendPendingProvenanceEvent("a1", '{"p":2}', 220)._unsafeUnwrap();
        return {
            expectedLinks: [
                {
                    seq: 1,
                    createdAt: 100,
                    payloadKind: "delta" as const,
                    payloadJson: '{"chunk":1}',
                    prevChainHash: null,
                    chainHash: "h1",
                    signature: "sig-1",
                    analysisId: "a1",
                },
                {
                    seq: 2,
                    createdAt: 200,
                    payloadKind: "delta" as const,
                    payloadJson: '{"chunk":2}',
                    prevChainHash: "h1",
                    chainHash: "h2",
                    signature: "sig-2",
                    analysisId: "a1",
                },
            ],
            expectedPending: [
                { id: p1, createdAt: 210, deltaJson: '{"p":1}', analysisId: "a1" },
                { id: p2, createdAt: 220, deltaJson: '{"p":2}', analysisId: "a1" },
            ],
        };
    }

    test("getAnalysisVerificationSnapshot handles unknown ids, empty, unsigned legacy, partial legacy, and multi-link chain + pending + drops", () => {
        expect(getAnalysisVerificationSnapshot("ghost")._unsafeUnwrap()).toBeNull();

        expect(getAnalysisVerificationSnapshot("a1")._unsafeUnwrap()).toEqual({
            links: [],
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
            pendingCount: 0,
            droppedCount: 0,
        });

        // Unsigned legacy row.
        sharedConn().run(`UPDATE analyses SET provenance = '{"legacy":"unsigned"}' WHERE id = 'a1'`);
        expect(getAnalysisVerificationSnapshot("a1")._unsafeUnwrap()).toEqual({
            links: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
            pendingCount: 0,
            droppedCount: 0,
        });

        // Partial legacy row (hash + prev hash present, signature missing).
        sharedConn().run(
            `UPDATE analyses SET provenance_prev_chain_hash = 'prev-0', provenance_chain_hash = 'hash-partial', provenance_signature = NULL WHERE id = 'a1'`,
        );
        expect(getAnalysisVerificationSnapshot("a1")._unsafeUnwrap()).toEqual({
            links: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: "prev-0",
            legacyChainHash: "hash-partial",
            legacySignature: null,
            pendingCount: 0,
            droppedCount: 0,
        });

        insertProvenanceDrop({ eventType: "run_started", errorMessage: "other", eventJson: "{}", analysisId: "a2" })._unsafeUnwrap();
        const { expectedLinks } = seedTwoLinkFixture();
        insertProvenanceDrop({ eventType: "step_completed", errorMessage: "boom", eventJson: '{"s":1}', analysisId: "a1" })._unsafeUnwrap();

        expect(getAnalysisVerificationSnapshot("a1")._unsafeUnwrap()).toEqual({
            links: expectedLinks,
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
            pendingCount: 2,
            droppedCount: 1,
        });
    });

    test("getAnalysisRecorderSnapshot handles unknown ids, empty, unsigned legacy, partial legacy, and multi-link chain + pending rows", () => {
        expect(getAnalysisRecorderSnapshot("ghost")._unsafeUnwrap()).toBeNull();

        const expectedAnalysis = {
            id: "a1",
            createdAt: 1000,
            updatedAt: 1000,
            name: asStr256("a1"),
            slug: "a1",
            anchorId: "anc",
            projectId: "prj",
        };

        expect(getAnalysisRecorderSnapshot("a1")._unsafeUnwrap()).toEqual({
            analysis: expectedAnalysis,
            links: [],
            pendingRows: [],
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });

        // Unsigned legacy row.
        sharedConn().run(`UPDATE analyses SET provenance = '{"legacy":"unsigned"}' WHERE id = 'a1'`);
        expect(getAnalysisRecorderSnapshot("a1")._unsafeUnwrap()).toEqual({
            analysis: expectedAnalysis,
            links: [],
            pendingRows: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });

        // Partial legacy row.
        sharedConn().run(
            `UPDATE analyses SET provenance_prev_chain_hash = 'prev-0', provenance_chain_hash = 'hash-partial', provenance_signature = NULL WHERE id = 'a1'`,
        );
        expect(getAnalysisRecorderSnapshot("a1")._unsafeUnwrap()).toEqual({
            analysis: expectedAnalysis,
            links: [],
            pendingRows: [],
            legacyProvenance: '{"legacy":"unsigned"}',
            legacyPrevChainHash: "prev-0",
            legacyChainHash: "hash-partial",
            legacySignature: null,
        });

        const { expectedLinks, expectedPending } = seedTwoLinkFixture();
        expect(getAnalysisRecorderSnapshot("a1")._unsafeUnwrap()).toEqual({
            analysis: expectedAnalysis,
            links: expectedLinks,
            pendingRows: expectedPending,
            legacyProvenance: null,
            legacyPrevChainHash: null,
            legacyChainHash: null,
            legacySignature: null,
        });
    });

    test("deleteAnalysis cascades across provenance_chain, provenance_pending_events, and provenance_drops without affecting sibling analyses", () => {
        for (const id of ["a1", "a2"]) {
            appendPendingProvenanceEvent(id, '{"prefix":{}}', 10)._unsafeUnwrap();
            commitProvenanceChainLink({
                seq: 1,
                payloadJson: '{"prefix":{}}',
                prevChainHash: null,
                chainHash: "h1",
                signature: "s1",
                analysisId: id,
                maxPendingId: null,
            })._unsafeUnwrap();
            insertProvenanceDrop({
                eventType: "run_started",
                errorMessage: "err",
                eventJson: "{}",
                analysisId: id,
            })._unsafeUnwrap();
        }

        expect(deleteAnalysis("a1")._unsafeUnwrap()).toBe(1);

        expect(listProvenanceChain("a1")._unsafeUnwrap()).toEqual([]);
        expect(listPendingProvenanceEvents("a1")._unsafeUnwrap()).toEqual([]);
        expect(listProvenanceDrops("a1")._unsafeUnwrap()).toEqual([]);

        expect(listProvenanceChain("a2")._unsafeUnwrap()).toHaveLength(1);
        expect(countPendingProvenanceEvents("a2")._unsafeUnwrap()).toBe(1);
        expect(countProvenanceDrops("a2")._unsafeUnwrap()).toBe(1);
    });
});
