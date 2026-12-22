import { describe, expect, test } from "bun:test";

import { leafHash, proveInclusion, storedHashes, treeHash, verifyInclusion } from "@inflexa-ai/tlog";

import { canonicalText } from "../canonical.js";
import { MAX_ENTRY_PAYLOAD } from "../dsse.js";
import { advanceHead, computeCommitment, computeSubjectKey, leafRecordHash, parseLeafRecord, type SubjectHead } from "../leaf_record.js";
import { createMemoryLog, type MemoryLog } from "../memory_log.js";
import { type ProvStatement, signStatement } from "../predicates.js";
import { ANALYSIS_ID, entry, gap, makeAuthor, ORIGIN, readEnvelope, utf8 } from "./log_entries.js";

const { signer, key, jwk } = await makeAuthor();
const stranger = await makeAuthor();
const OTHER_ANALYSIS = "018f3a5e-7c1b-7d2a-9b1e-000000000002";

const newLog = (): MemoryLog => createMemoryLog({ origin: ORIGIN, authorKeys: [key] });
const sign = async (statement: ProvStatement, by = signer): Promise<string> => (await signStatement(by, statement))._unsafeUnwrap();
const append = async (log: MemoryLog, statements: ProvStatement[], analysisId = ANALYSIS_ID) =>
    log.append(analysisId, await Promise.all(statements.map((s) => sign(s))));

/** Reads each leaf of the log again with no state of the log, and gives the root. */
function auditLog(log: MemoryLog, analysisIds: string[]): Uint8Array {
    const leaves = analysisIds.flatMap((id) => log.read(id).map((leaf) => ({ ...leaf, id }))).sort((a, b) => a.leafIndex - b.leafIndex);
    expect(leaves.map((leaf) => leaf.leafIndex)).toEqual(Array.from({ length: log.size() }, (_, i) => i));
    const heads = new Map<string, SubjectHead>();
    const hashes: Uint8Array[] = [];
    const read = (indexes: number[]) => indexes.map((index) => hashes[index]);
    for (const { id, leaf, leafIndex, envelope, nonce } of leaves) {
        const record = parseLeafRecord(leaf)._unsafeUnwrap();
        expect(record.subjectKey).toBe(computeSubjectKey(log.subjectSalt(id) ?? new Uint8Array(), `analysis:${id}`)._unsafeUnwrap());
        expect(record.commitment).toBe(computeCommitment(nonce, utf8(envelope))._unsafeUnwrap());
        heads.set(id, advanceHead(heads.get(id) ?? null, leafIndex, leaf)._unsafeUnwrap());
        hashes.push(...storedHashes(leafIndex, leafHash(utf8(leaf)), read));
    }
    return treeHash(log.size(), read);
}

describe("append", () => {
    test("an empty request gives the origin", async () => {
        const log = newLog();
        expect((await log.append(ANALYSIS_ID, []))._unsafeUnwrap()).toEqual({ origin: ORIGIN, results: [] });
        expect(log.subjectSalt(ANALYSIS_ID)).toBeUndefined();
    });

    test("each entry gets the next index and the next number of its analysis, and the answer has the hash of its leaf", async () => {
        const log = newLog();
        (await append(log, [entry({ analysisId: OTHER_ANALYSIS })], OTHER_ANALYSIS))._unsafeUnwrap();
        const { results } = (await append(log, [entry({ eventId: "a" }), entry({ eventId: "b" })]))._unsafeUnwrap();
        const stored = log.read(ANALYSIS_ID);
        expect(results).toEqual([
            { eventId: "a", leafIndex: 1, subjectSeq: 0, leafHash: leafRecordHash(stored[0].leaf), duplicate: false },
            { eventId: "b", leafIndex: 2, subjectSeq: 1, leafHash: leafRecordHash(stored[1].leaf), duplicate: false },
        ]);
        expect(stored.map(({ leafHash: hash }) => hash)).toEqual(results.map(({ leafHash: hash }) => hash));
        expect(log.read(ANALYSIS_ID, 0).map((leaf) => leaf.leafIndex)).toEqual([2]);
        expect(log.read("no such analysis")).toEqual([]);
    });

    test("a retry gives the first result, also with another writer, and adds no leaf", async () => {
        const log = newLog();
        const [first] = (await append(log, [entry({ writer: "pod-1" })]))._unsafeUnwrap().results;
        expect((await append(log, [entry({ writer: "pod-2" }), entry({ eventId: "next" })]))._unsafeUnwrap().results).toMatchObject([
            { ...first, duplicate: true },
            { eventId: "next", leafIndex: 1, subjectSeq: 1, duplicate: false },
        ]);
        expect(log.size()).toBe(2);
    });

    test("one event two times in one request is one leaf", async () => {
        const log = newLog();
        const { results } = (await append(log, [entry(), entry()]))._unsafeUnwrap();
        expect(results.map(({ leafIndex, duplicate }) => ({ leafIndex, duplicate }))).toEqual([
            { leafIndex: 0, duplicate: false },
            { leafIndex: 0, duplicate: true },
        ]);
        expect(log.size()).toBe(1);
    });

    test("the parts of one event are different entries, and each one names one count of parts", async () => {
        const log = newLog();
        expect((await append(log, [entry({ part: "1/2" }), entry({ part: "2/2", delta: { b: 1 } })])).isOk()).toBe(true);
        expect((await append(log, [entry({ part: "1/3" })]))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 0 });
        expect((await append(log, [entry({ part: "3/3" })]))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 0 });
        expect((await append(log, [entry()]))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 0 });
    });

    test("other content for one event is a conflict, and a gap with that event id gets a leaf one time", async () => {
        const log = newLog();
        (await append(log, [entry()]))._unsafeUnwrap();
        expect((await append(log, [entry({ delta: { other: 1 } })]))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 0 });
        expect((await append(log, [gap()]))._unsafeUnwrap().results[0]).toMatchObject({ leafIndex: 1, duplicate: false });
        expect((await append(log, [gap()]))._unsafeUnwrap().results[0]).toMatchObject({ leafIndex: 1, duplicate: true });
        expect((await append(log, [gap({ reason: "too-large" })]))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 0 });
        expect(log.size()).toBe(2);
    });

    test("a refused entry changes nothing", async () => {
        const log = newLog();
        (await append(log, [entry({ eventId: "stored" })]))._unsafeUnwrap();
        const request = [entry({ eventId: "new" }), entry({ eventId: "stored", delta: { other: 1 } })];
        expect((await append(log, request))._unsafeUnwrapErr()).toEqual({ type: "event_conflict", entry: 1 });
        expect((await append(log, [entry({ eventId: "new" }), entry({ eventId: "new", delta: {} })]))._unsafeUnwrapErr()).toEqual({
            type: "event_conflict",
            entry: 1,
        });
        expect(log.size()).toBe(1);
        expect((await append(log, [entry({ eventId: "new", delta: {} })]))._unsafeUnwrap().results[0]).toMatchObject({ leafIndex: 1, duplicate: false });
    });

    test("the refusals of one entry", async () => {
        const log = newLog();
        const good = await sign(entry());
        const refusal = async (envelope: string) => (await log.append(ANALYSIS_ID, [good, envelope]))._unsafeUnwrapErr();
        const forged = readEnvelope(await sign(entry(), stranger.signer));
        forged.signatures[0].keyid = key.id;
        const large = readEnvelope(good);
        large.payload = Buffer.alloc(MAX_ENTRY_PAYLOAD + 1, " ").toString("base64");

        expect(await refusal("{}")).toEqual({ type: "bad_entry", entry: 1 });
        expect(await refusal(await sign({ kind: "key", predicate: { action: "revoke", publicKey: jwk, reason: "lost" } }))).toEqual({
            type: "bad_entry",
            entry: 1,
        });
        expect(await refusal(await sign(entry(), stranger.signer))).toEqual({ type: "key_unknown", entry: 1 });
        expect(await refusal(canonicalText(forged) ?? "")).toEqual({ type: "bad_signature", entry: 1 });
        expect(await refusal(await sign(entry({ origin: `${ORIGIN}0` })))).toEqual({ type: "wrong_target", entry: 1 });
        expect(await refusal(await sign(entry({ analysisId: OTHER_ANALYSIS })))).toEqual({ type: "wrong_target", entry: 1 });
        expect(await refusal(canonicalText(large) ?? "")).toEqual({ type: "entry_too_large", entry: 1 });
        const padded = { ...readEnvelope(good), signatures: [...readEnvelope(good).signatures, { keyid: "x".repeat(1.5 * 1024 * 1024), sig: "" }] };
        expect(await refusal(canonicalText(padded) ?? "")).toEqual({ type: "entry_too_large", entry: 1 });
        expect(log.size()).toBe(0);
    });

    test("the bounds of a request", async () => {
        const log = newLog();
        const envelopes = await Promise.all(Array.from({ length: 65 }, (_, i) => sign(entry({ eventId: `e${String(i)}` }))));
        expect((await log.append(ANALYSIS_ID, envelopes))._unsafeUnwrapErr()).toEqual({ type: "too_many_entries" });
        expect((await log.append(ANALYSIS_ID, envelopes.slice(1)))._unsafeUnwrap().results.length).toBe(64);
        // 14 is the size of `{"entries":[` and `]}`, and 2 is the size of the quotes.
        const room = 4 * 1024 * 1024 - 14 - 2;
        expect((await log.append(ANALYSIS_ID, ["x".repeat(room)]))._unsafeUnwrapErr()).toEqual({ type: "entry_too_large", entry: 0 });
        expect((await log.append(ANALYSIS_ID, ["x".repeat(room + 1)]))._unsafeUnwrapErr()).toEqual({ type: "request_too_large" });
    });
});

describe("the tree", () => {
    test("appends at one time give one chain for each analysis, and the stored hashes give the root of the records", async () => {
        const log = newLog();
        const requests = Array.from({ length: 12 }, (_, i) => {
            const analysisId = i % 3 === 0 ? OTHER_ANALYSIS : ANALYSIS_ID;
            // Each second request repeats an event of the request before it.
            const statements = [entry({ analysisId, eventId: `e${String(i)}` }), entry({ analysisId, eventId: `e${String(i - (i % 2))}` })];
            return append(log, statements, analysisId);
        });
        expect((await Promise.all(requests)).every((result) => result.isOk())).toBe(true);

        const root = auditLog(log, [ANALYSIS_ID, OTHER_ANALYSIS]);
        expect(treeHash(log.size(), log.readHashes)).toEqual(root);
        const [stored] = log.read(OTHER_ANALYSIS, 1);
        const proof = proveInclusion(log.size(), stored.leafIndex, log.readHashes);
        verifyInclusion({ index: stored.leafIndex, size: log.size(), leaf: leafHash(utf8(stored.leaf)), proof, root });
    });
});
