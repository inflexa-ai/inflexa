import type { Database } from "bun:sqlite";

import { computeCommitment, createKeypairSigner, formatLeafRecord, signStatement, type ProvStatement } from "@inflexa-ai/prov-kernel";
import {
    leafHash,
    openCheckpoint,
    proveConsistency,
    storedHashes,
    storedHashIndex,
    treeHash,
    verifyConsistency,
    vkey,
    type Hash,
    type HashReader,
} from "@inflexa-ai/tlog";

import { provLog } from "../modules/prov/log_store.ts";
import { loadOrGenerateKeypair } from "../modules/prov/signing.ts";
import { awaitOk } from "./result.ts";

type EntryFields = {
    origin: string;
    analysisId: string;
    eventId: string;
    order: number;
    part?: string;
    writer?: string;
    delta?: Record<string, unknown>;
};

/** A signed entry of the scope `run:r1`, whose delta names the event when the caller gives none. */
export function signedEntry(keypair: CryptoKeyPair, fields: EntryFields): Promise<string> {
    return signedRecord(keypair, { kind: "entry", predicate: { scope: "run:r1", delta: { entity: { [`inflexa:${fields.eventId}`]: {} } }, ...fields } });
}

export function signedRecord(keypair: CryptoKeyPair, statement: ProvStatement): Promise<string> {
    return awaitOk(signStatement(createKeypairSigner(keypair), statement));
}

/** One entry of the analysis in the provenance log of the open database, with the signing key of the process. */
export async function appendTestEntry(analysisId: string): Promise<void> {
    const keypair = await awaitOk(loadOrGenerateKeypair());
    const origin = await awaitOk(provLog.originOf(analysisId));
    await awaitOk(provLog.append(analysisId, [await signedEntry(keypair, { origin, analysisId, eventId: "e0", order: 0 })]));
}

type StoredLeaf = {
    leaf_index: number;
    kind: string;
    subject_key: Uint8Array;
    subject_seq: number;
    prev_leaf_index: number;
    prev_leaf_hash: Uint8Array;
    commitment: Uint8Array;
    /** 1 for a leaf before the `redact` of a subject whose text is gone. */
    is_erased: number;
} & ({ envelope: string; nonce: Uint8Array } | { envelope: null; nonce: null });

const hex = (bytes: Uint8Array): string => Buffer.from(bytes).toString("hex");

/**
 * Verify the log of `conn` from its rows, as a stranger with the public key does: each leaf commits its entry, the stored
 * hashes are the ones of the leaves, and each checkpoint has a good signature and is a start of the newest one. Only a leaf of
 * an erased subject can have no entry. It throws at the first defect, and gives the count of the leaves and the sizes of the
 * checkpoints.
 */
export async function verifiedLog(conn: Database, { publicKey }: Pick<CryptoKeyPair, "publicKey">): Promise<{ leaves: number; sizes: number[] }> {
    const leaves = conn
        .query<StoredLeaf, []>(
            `SELECT l.*, p.envelope, p.nonce, s.subject IS NULL AND EXISTS (
               SELECT 1 FROM prov_log_leaves WHERE log_id = l.log_id AND subject_key = l.subject_key AND kind = 'redact' AND leaf_index > l.leaf_index
             ) AS is_erased FROM prov_log_leaves l
             JOIN prov_log_subjects s USING (log_id, subject_key)
             LEFT JOIN prov_log_payloads p USING (log_id, leaf_index) ORDER BY l.leaf_index`,
        )
        .all();
    const hashes: Hash[] = [];
    const computed: HashReader = (indexes) => indexes.flatMap((index) => hashes[index] ?? []);
    for (const [index, row] of leaves.entries()) {
        const record = {
            kind: row.kind,
            subjectKey: hex(row.subject_key),
            subjectSeq: row.subject_seq,
            prevLeafIndex: row.prev_leaf_index,
            prevLeafHash: hex(row.prev_leaf_hash),
            commitment: hex(row.commitment),
        };
        if (row.leaf_index !== index) throw new Error(`the leaf ${String(row.leaf_index)} is at the place ${String(index)}`);
        if (row.envelope === null) {
            if (row.is_erased === 0) throw new Error(`the leaf ${String(index)} has no entry`);
        } else if (computeCommitment(row.nonce, Buffer.from(row.envelope))._unsafeUnwrap() !== record.commitment)
            throw new Error(`the leaf ${String(index)} has another entry`);
        if (record.subjectSeq > 0) {
            const before = hashes[storedHashIndex(0, record.prevLeafIndex)];
            if (before === undefined || hex(before) !== record.prevLeafHash) throw new Error(`the leaf ${String(index)} follows no leaf`);
        }
        hashes.push(...storedHashes(index, leafHash(Buffer.from(formatLeafRecord(record)._unsafeUnwrap())), computed));
    }
    const stored = conn.query<{ hash: Uint8Array }, []>("SELECT hash FROM prov_log_hashes ORDER BY hash_index").all();
    if (Buffer.concat(stored.map(({ hash }) => hash)).compare(Buffer.concat(hashes)) !== 0) throw new Error("the stored hashes are not the ones of the leaves");
    const { origin } = conn.query<{ origin: string }, []>("SELECT origin FROM prov_logs").get() ?? { origin: "" };
    const key = vkey(origin, new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));
    const newest = { size: leaves.length, root: treeHash(leaves.length, computed) };
    const notes = conn.query<{ tree_size: number; note: string }, []>("SELECT tree_size, note FROM prov_log_checkpoints ORDER BY tree_size").all();
    for (const { tree_size, note } of notes) {
        const { size, root } = await openCheckpoint(note, [key]);
        if (size !== tree_size) throw new Error(`the checkpoint ${String(tree_size)} says ${String(size)}`);
        verifyConsistency({ oldSize: size, newSize: newest.size, oldRoot: root, newRoot: newest.root, proof: proveConsistency(size, newest.size, computed) });
    }
    return { leaves: leaves.length, sizes: notes.map(({ tree_size }) => tree_size) };
}
