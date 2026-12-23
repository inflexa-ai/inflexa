import { leafHash } from "@inflexa-ai/tlog";
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { err, ok, type Result } from "neverthrow";

/** The leaf record of the provenance log. The format is in `vectors/README.md`, "The leaf record format". */

const HEADER = "inflexa.ai/prov/leaf/v1";
const NO_HASH = "0".repeat(64);
const SECRET_SIZE = 32;
// No tag is the start of the other, and a leaf hash starts with the byte 0. Thus no value of one hash is a value of another.
const SUBJECT_TAG = "inflexa.ai/prov/subject/v1\n";
const COMMITMENT_TAG = "inflexa.ai/prov/commitment/v1\n";

export const LEAF_KINDS = ["entry", "snapshot", "gap", "key", "redact", "operator"] as const;
export type LeafKind = (typeof LEAF_KINDS)[number];

const KNOWN_KINDS: ReadonlySet<string> = new Set(LEAF_KINDS);

/** Each hash is lowercase hex. */
export type LeafRecord = {
    kind: string;
    subjectKey: string;
    subjectSeq: number;
    prevLeafIndex: number;
    prevLeafHash: string;
    commitment: string;
};

/** The newest leaf of a subject. */
export type SubjectHead = {
    kind: string;
    subjectSeq: number;
    leafIndex: number;
    leafHash: string;
};

export type LeafRecordError = { type: "lines" | "header" | "kind" | "number" | "hash" | "fields" };

const utf8 = new TextEncoder();

function parseCount(text: string): number | null {
    const value = Number(text);
    return /^(?:0|[1-9][0-9]*)$/.test(text) && Number.isSafeInteger(value) ? value : null;
}

/** Reads a record. A kind that is well-formed and not known gives `kindKnown: false`, thus a log can get a new kind. */
export function parseLeafRecord(record: string): Result<LeafRecord & { kindKnown: boolean }, LeafRecordError> {
    const lines = record.split("\n");
    if (lines.length !== 8 || lines[7] !== "") return err({ type: "lines" });
    const [header, kind, subjectKey, seqText, indexText, prevLeafHash, commitment] = lines;
    if (header !== HEADER) return err({ type: "header" });
    if (!/^[a-z](?:[a-z-]{0,62}[a-z])?$/.test(kind)) return err({ type: "kind" });
    const subjectSeq = parseCount(seqText);
    const prevLeafIndex = indexText === "-1" ? -1 : parseCount(indexText);
    if (subjectSeq === null || prevLeafIndex === null) return err({ type: "number" });
    if (![subjectKey, prevLeafHash, commitment].every((hash) => /^[0-9a-f]{64}$/.test(hash))) return err({ type: "hash" });
    const isFirst = subjectSeq === 0;
    if (isFirst !== (prevLeafIndex === -1) || isFirst !== (prevLeafHash === NO_HASH) || subjectSeq > prevLeafIndex + 1) return err({ type: "fields" });
    return ok({ kind, subjectKey, subjectSeq, prevLeafIndex, prevLeafHash, commitment, kindKnown: KNOWN_KINDS.has(kind) });
}

/** Reads a record from its bytes. */
export function readLeafRecord(record: Uint8Array): ReturnType<typeof parseLeafRecord> {
    // `ignoreBOM` keeps the byte order mark in the text. The decoder replaces a byte that is not UTF-8 with U+FFFD, and no line of a record can hold one.
    return parseLeafRecord(new TextDecoder("utf-8", { ignoreBOM: true }).decode(record));
}

/** Writes a record that {@link parseLeafRecord} accepts, with a known kind. */
export function formatLeafRecord(leaf: LeafRecord): Result<string, LeafRecordError> {
    const record = `${[HEADER, leaf.kind, leaf.subjectKey, leaf.subjectSeq, leaf.prevLeafIndex, leaf.prevLeafHash, leaf.commitment].join("\n")}\n`;
    return parseLeafRecord(record).andThen(({ kindKnown }): Result<string, LeafRecordError> => (kindKnown ? ok(record) : err({ type: "kind" })));
}

export const leafRecordHash = (record: string): string => bytesToHex(leafHash(utf8.encode(record)));

/** The leaf after `head` in the chain of its subject. A `null` head makes the first leaf. */
export function nextLeafRecord(head: Omit<SubjectHead, "kind"> | null, leaf: Pick<LeafRecord, "kind" | "subjectKey" | "commitment">): LeafRecord {
    const { kind, subjectKey, commitment } = leaf;
    if (head === null) return { kind, subjectKey, subjectSeq: 0, prevLeafIndex: -1, prevLeafHash: NO_HASH, commitment };
    return { kind, subjectKey, subjectSeq: head.subjectSeq + 1, prevLeafIndex: head.leafIndex, prevLeafHash: head.leafHash, commitment };
}

/** The head of the subject after `record`, which is the leaf at `leafIndex`. `head` is the newest leaf of the same subject before it. */
export function advanceHead(head: SubjectHead | null, leafIndex: number, record: string): Result<SubjectHead, LeafRecordError | { type: "chain" }> {
    return parseLeafRecord(record).andThen((leaf): Result<SubjectHead, LeafRecordError | { type: "chain" }> => {
        // A `redact` is the last leaf of its chain, and it covers one or more leaves.
        if (head?.kind === "redact" || (head === null && leaf.kind === "redact")) return err({ type: "chain" });
        const next = nextLeafRecord(head, leaf);
        if (leaf.subjectSeq !== next.subjectSeq || leaf.prevLeafIndex !== next.prevLeafIndex || leaf.prevLeafHash !== next.prevLeafHash)
            return err({ type: "chain" });
        if (!Number.isSafeInteger(leafIndex) || leafIndex <= leaf.prevLeafIndex) return err({ type: "chain" });
        return ok({ kind: leaf.kind, subjectSeq: leaf.subjectSeq, leafIndex, leafHash: leafRecordHash(record) });
    });
}

const saltedDigest = (tag: string, secret: Uint8Array, data: Uint8Array): string =>
    bytesToHex(sha256.create().update(utf8.encode(tag)).update(secret).update(data).digest());

/** `SHA-256(tag || salt || subject id)`. Text with a lone surrogate has no UTF-8 bytes, thus it is not a subject id. */
export function computeSubjectKey(salt: Uint8Array, subjectId: string): Result<string, { type: "salt" | "subject-id" }> {
    if (salt.length !== SECRET_SIZE) return err({ type: "salt" });
    if (subjectId === "" || /\p{Surrogate}/u.test(subjectId)) return err({ type: "subject-id" });
    return ok(saltedDigest(SUBJECT_TAG, salt, utf8.encode(subjectId)));
}

/** `SHA-256(tag || nonce || envelope)`, over the exact bytes of the envelope. */
export function computeCommitment(nonce: Uint8Array, envelope: Uint8Array): Result<string, { type: "nonce" }> {
    return nonce.length === SECRET_SIZE ? ok(saltedDigest(COMMITMENT_TAG, nonce, envelope)) : err({ type: "nonce" });
}
