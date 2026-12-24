import { type Hash, parseTlogProof, TlogError, verifyInclusion } from "@inflexa-ai/tlog";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { err, ok, okAsync, Result, ResultAsync, safeTry } from "neverthrow";
import { z } from "zod";

import { isWhole, parseCanonical } from "./canonical.js";
import { type CheckedSignature, checkSignatures, decodeText, type Envelope, holdsStatement, MAX_ENVELOPE, parseEnvelope } from "./dsse.js";
import { textCost } from "./fold.js";
import { advanceHead, computeCommitment, computeSubjectKey, type LeafKind, leafRecordHash, parseLeafRecord, type SubjectHead } from "./leaf_record.js";
import { count, hash, readHeadClaim, readStatement, type ReadStatement, subjectIdOf } from "./predicates.js";
import type { TrustedKey } from "./public_key.js";
import type { ProvSigningError } from "./signing.js";
import { createReasons, type ReasonCode, type Reasons, SEVERITY, type State, stateOf, worstOf } from "./verdict.js";

/** One chain folder of a bundle: its history, its proof, and its head claim. The layout is in `vectors/README.md`, "The bundle". */

/** The files of a bundle. `read` stops after `limit` + 1 bytes, thus a small archive cannot become a large file in memory. */
export type BundleFiles<E> = { read(path: string, limit: number): ResultAsync<Uint8Array | null, E> };

/** An estimate of the bytes that the verifier can still keep in memory. Each step takes from it what it keeps. */
export type Memory = { left: number };

/** The files of a bundle, and the count of the bytes that all reads together can still take. */
export type Reader<E> = { files: BundleFiles<E>; left: number; memory: Memory };

/** A checkpoint that a key of the trust file signed. */
export type Checkpoint = { origin: string; size: number; root: Hash; note: string };

/** A key that signs records. `refusals` gives each reason to refuse its record at an index of the log. `folderState` is the state of its key folders. */
export type Signer = { key: TrustedKey; refusals(leafIndex: number): ReasonCode[]; folderState: State };
export type Signers = ReadonlyMap<string, Signer>;

/** `keyid` names the key whose good signature counts, or it is `null`. */
export type FolderRecord = { statement: ReadStatement; leafIndex: number; subjectSeq: number; keyid: string | null };

export type FolderOpts<E> = {
    reader: Reader<E>;
    checkpoint: Checkpoint;
    /** The keys of the trust file, for a record and for a head claim. */
    log: { records: Signers; claims: Signers };
    /** The keys that sign an `entry`, a `snapshot`, and a `gap`. */
    recorders: Signers;
    path: string;
    kinds: readonly LeafKind[];
    isSubject: (subjectId: string) => boolean;
    onRecord: (record: FolderRecord, reasons: Reasons) => void;
};

export type EntryLeaf = { subjectSeq: number; leafIndex: number };

export type Folder = {
    isAbsent: boolean;
    /** The log holds each leaf of the folder: its history, its chain, and its proof have no reason. */
    isProven: boolean;
    reasons: Reasons;
    subjectId: string | null;
    /** The leaf hash of each `subjectSeq`. */
    hashes: ReadonlyMap<number, string>;
    last: SubjectHead | null;
    /** The leaves of the kind `entry`, also one with no payload. */
    entries: readonly EntryLeaf[];
    /** The signers whose own folder has a reason, and that a record needs. */
    notShown: Set<string>;
};

const KIB = 1024;
export const MAX_SMALL_FILE = 64 * KIB;
const MAX_PAGE = 4 * KIB * KIB;
const SIGNATURES_AT_ONE_TIME = 16;
/** The bytes that one leaf needs in memory: its hash and its place. */
const LEAF_MEMORY = 280;

export const ANALYSIS_KINDS: readonly LeafKind[] = ["entry", "snapshot", "gap", "redact"];
const LOG_KINDS: ReadonlySet<LeafKind> = new Set<LeafKind>(["key", "redact", "operator"]);

const utf8 = new TextEncoder();
const lineSchema = z
    .object({ leaf: z.string(), leafIndex: count, subjectSeq: count, envelope: z.string().optional(), nonce: hash.optional() })
    .refine(({ envelope, nonce }) => (envelope === undefined) === (nonce === undefined));
const subjectSchema = z.object({ salt: hash, subjectId: z.string() });

function parseJson<T>(schema: z.ZodType<T>, text: string): T | null {
    const value = parseCanonical(text);
    const parsed = schema.safeParse(value);
    return parsed.success && isWhole(parsed.data, value) ? parsed.data : null;
}

export function readBytes<E>(reader: Reader<E>, path: string, maximum: number, absent: ReasonCode): ResultAsync<Result<Uint8Array, ReasonCode>, E> {
    const limit = Math.min(maximum, reader.left);
    return reader.files.read(path, limit).map((bytes): Result<Uint8Array, ReasonCode> => {
        if (bytes === null) return err(absent);
        reader.left -= Math.min(bytes.length, limit);
        return bytes.length > limit ? err("LIMIT") : ok(bytes);
    });
}

/** The text of a file, or the reason to have none. */
export function readText<E>(reader: Reader<E>, path: string, maximum: number, absent: ReasonCode): ResultAsync<Result<string, ReasonCode>, E> {
    return readBytes(reader, path, maximum, absent).map((file) =>
        file.andThen((bytes): Result<string, ReasonCode> => {
            const text = decodeText(bytes);
            return text === null ? err("FILE_UNREADABLE") : ok(text);
        }),
    );
}

const pagePath = (folder: string, seq: number): string => `${folder}history/${String(seq).padStart(12, "0")}.jsonl`;

/** The reasons to refuse the mildest signature, and its key. Another signature must not make a good record wrong. */
function judge(checked: CheckedSignature[], signers: Signers, unknown: ReasonCode, leafIndex: number): { refusals: ReasonCode[]; keyid: string | null } {
    const results = checked.map(({ keyid, isValid }) => {
        const signer = signers.get(keyid);
        if (signer === undefined) return { refusals: [unknown], state: stateOf([unknown]), keyid };
        const refusals = signer.refusals(leafIndex);
        // Each person can hold a compromised key of the log, thus its wrong signature says no more than its good one.
        const counted: ReasonCode[] = isValid || refusals.includes("LOG_KEY_COMPROMISED") ? refusals : ["SIGNATURE_WRONG"];
        // The verdict gets the reasons of the folder with the signature. Without them here, an absent part of another folder brings a conflict.
        return { refusals: counted, state: worstOf([stateOf(counted), signer.folderState]), keyid };
    });
    for (const state of SEVERITY) {
        const mildest = results.find((result) => result.state === state);
        if (mildest !== undefined) return mildest;
    }
    return { refusals: [unknown], keyid: null };
}

type Line = Omit<z.infer<typeof lineSchema>, "leaf"> & {
    record: string;
    leaf: ReturnType<typeof parseLeafRecord> extends Result<infer T, unknown> ? T : never;
};

/** The lines of a page before the first one that is not in its format, and the reason of that one. */
function readPage(text: string): { lines: Line[]; stop: ReasonCode | null } {
    const texts = text.split("\n");
    const lines: Line[] = [];
    if (texts.pop() !== "" || texts.length === 0) return { lines, stop: "FILE_UNREADABLE" };
    for (const item of texts) {
        const line = parseJson(lineSchema, item);
        if (line === null) return { lines, stop: "FILE_UNREADABLE" };
        const leaf = parseLeafRecord(line.leaf);
        if (leaf.isErr()) return { lines, stop: leaf.error.type === "header" ? "FORMAT_UNSUPPORTED" : "FILE_UNREADABLE" };
        lines.push({ ...line, record: line.leaf, leaf: leaf.value });
    }
    return { lines, stop: null };
}

type Opened = { envelope: Envelope; statement: ReadStatement };

/** The record of a line. It uses the leaf and the kinds of the folder only. */
function openLine({ leaf }: Line, envelope: Uint8Array, nonce: string, kinds: readonly LeafKind[]): Result<Opened, ReasonCode> {
    if (computeCommitment(hexToBytes(nonce), envelope).unwrapOr("") !== leaf.commitment) return err("COMMITMENT_WRONG");
    const parsed = parseEnvelope(envelope);
    if (parsed.isErr() || !holdsStatement(parsed.value)) return err("RECORD_UNKNOWN");
    const statement = readStatement(parsed.value.payload);
    if (statement.isErr()) return err(readHeadClaim(parsed.value.payload).isOk() ? "LEAF_KIND" : "RECORD_UNKNOWN");
    const { kind } = statement.value;
    return kind === leaf.kind && kinds.includes(kind) ? ok({ envelope: parsed.value, statement: statement.value }) : err("LEAF_KIND");
}

type Read = { line: Line; record: Result<Opened & ReturnType<typeof judge>, ReasonCode> | null };

/** Runs `run` for each item with a fixed number at one time, and gives the results in the order of the items. */
async function inQueue<T, R>(items: T[], run: (item: T) => PromiseLike<R>): Promise<R[]> {
    const results: R[] = [];
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < items.length) {
            const index = next++;
            results[index] = await run(items[index]);
        }
    };
    await Promise.all(Array.from({ length: SIGNATURES_AT_ONE_TIME }, worker));
    return results;
}

/** The count of the hashes in the inclusion proof of a leaf (RFC 6962 section 2.1.1): one for each level where its node has a sibling. */
export function proofLength(index: number, size: number): number {
    let length = 0;
    for (let node = index, last = size - 1; last > 0; node = Math.floor(node / 2), last = Math.floor(last / 2)) if (node % 2 === 1 || node < last) length++;
    return length;
}

function checkProof(text: string, { size, root, note }: Checkpoint, { leafIndex, leafHash }: SubjectHead): ReasonCode | null {
    try {
        const { index, proof, checkpoint } = parseTlogProof(text);
        if (checkpoint !== note || index !== leafIndex || index >= size || proof.length !== proofLength(index, size)) return "NO_PROOF";
        verifyInclusion({ index, size, leaf: hexToBytes(leafHash), proof, root });
        return null;
    } catch (error) {
        if (!(error instanceof TlogError)) throw error;
        return error.code === "INCLUSION_INVALID" ? "PROOF_WRONG" : "FILE_UNREADABLE";
    }
}

export function readFolder<E>(opts: FolderOpts<E>): ResultAsync<Folder, E | ProvSigningError> {
    const { reader, checkpoint, log, recorders, path, kinds, isSubject, onRecord } = opts;
    const reasons = createReasons(path);
    const notShown = new Set<string>();
    const hashes = new Map<number, string>();
    const entries: EntryLeaf[] = [];
    const absentPayloads: number[] = [];
    const chain: { head: SubjectHead | null; subjectKey: string | null; isProven: boolean; isRedacted: boolean } = {
        head: null,
        subjectKey: null,
        isProven: true,
        isRedacted: false,
    };
    let subjectId: string | null = null;

    function breakChain(code: ReasonCode, first: number | null, absent?: number): void {
        chain.isProven = false;
        reasons.note(["inclusion"], code, first, absent);
    }

    const folderOf = (isAbsent: boolean): Folder => ({ isAbsent, isProven: chain.isProven, reasons, subjectId, hashes, last: chain.head, entries, notShown });

    const nextSeq = (): number => (chain.head === null ? 0 : chain.head.subjectSeq + 1);

    function advance({ leaf, record, leafIndex, subjectSeq }: Line): SubjectHead {
        const expected = nextSeq();
        const isHole = leaf.subjectSeq > expected && chain.head?.kind !== "redact";
        if (isHole) breakChain("LEAVES_ABSENT", expected, leaf.subjectSeq - expected);
        // After a hole, the leaf is compared with the head that it claims itself.
        const before = isHole ? { kind: "", subjectSeq: leaf.subjectSeq - 1, leafIndex: leaf.prevLeafIndex, leafHash: leaf.prevLeafHash } : chain.head;
        const next = advanceHead(before, leafIndex, record);
        chain.subjectKey ??= leaf.subjectKey;
        if (next.isErr() || subjectSeq !== leaf.subjectSeq || leaf.subjectKey !== chain.subjectKey) breakChain("CHAIN_BROKEN", leaf.subjectSeq);
        return next.unwrapOr({ kind: leaf.kind, subjectSeq: leaf.subjectSeq, leafIndex, leafHash: leafRecordHash(record) });
    }

    /** The relations of a record with its own leaf and with an earlier leaf. The log commits them, thus they need no signature. */
    function compare(statement: ReadStatement, { leaf, leafIndex }: Line): ReasonCode[] {
        const { predicate } = statement;
        const recordId = subjectIdOf(statement);
        const codes: ReasonCode[] = [];
        if (subjectId !== null && recordId !== null && recordId !== subjectId) codes.push("LEAF_SUBJECT");
        if ("origin" in predicate && predicate.origin !== checkpoint.origin) codes.push("LEAF_ORIGIN");
        if (statement.kind === "redact") {
            const { subjectKey: key, throughSeq, throughLeafHash } = statement.predicate;
            if (key !== leaf.subjectKey || throughSeq !== leaf.subjectSeq - 1 || throughLeafHash !== leaf.prevLeafHash) codes.push("REDACT_RANGE");
        }
        if (statement.kind === "snapshot") {
            const { throughSeq, throughLeafHash } = statement.predicate;
            // For an absent leaf this conflict does not count: its hole makes the leaves of the folder not proven.
            if (hashes.get(throughSeq) !== throughLeafHash) codes.push("SNAPSHOT_LEAF");
        }
        if (statement.kind === "operator" && statement.typeKnown && statement.predicate.type === "replay" && statement.predicate.last >= leafIndex)
            codes.push("REPLAY_RANGE");
        if (statement.kind === "operator" && statement.typeKnown && statement.predicate.type === "recovery" && statement.predicate.sizeAfter > leafIndex)
            codes.push("RECOVERY_RANGE");
        return codes;
    }

    const readLine = (line: Line): ResultAsync<Read, ProvSigningError> => {
        const { envelope, nonce } = line;
        if (envelope === undefined || nonce === undefined) return okAsync({ line, record: null });
        const opened = openLine(line, utf8.encode(envelope), nonce, kinds);
        if (opened.isErr()) return okAsync({ line, record: err(opened.error) });
        const isOfLog = LOG_KINDS.has(opened.value.statement.kind);
        const signers = isOfLog ? log.records : recorders;
        return checkSignatures(opened.value.envelope, (keyid) => signers.get(keyid)?.key).map((checked) => ({
            line,
            record: ok({ ...opened.value, ...judge(checked, signers, isOfLog ? "LOG_KEY_UNKNOWN" : "SIGNER_NOT_BOUND", line.leafIndex) }),
        }));
    };

    function place({ line, record }: Read): void {
        reader.memory.left -= LEAF_MEMORY;
        const head = advance(line);
        const { subjectSeq, leafHash } = head;
        chain.head = head;
        if (record === null) absentPayloads.push(subjectSeq);
        else if (record.isErr()) {
            reasons.note(record.error === "RECORD_UNKNOWN" ? ["authorship", "completeness", "bytes"] : ["inclusion"], record.error, subjectSeq);
        } else {
            const { statement, refusals, keyid } = record.value;
            for (const code of compare(statement, line)) reasons.note(["inclusion"], code, subjectSeq);
            for (const code of refusals) reasons.note(["authorship"], code, subjectSeq);
            if (keyid !== null && refusals.includes("KEY_STATE_NOT_SHOWN")) notShown.add(keyid);
            const isSigned = refusals.length === 0;
            if (statement.kind === "redact" && isSigned) chain.isRedacted = true;
            onRecord({ statement, leafIndex: line.leafIndex, subjectSeq, keyid: isSigned ? keyid : null }, reasons);
        }
        hashes.set(subjectSeq, leafHash);
        if (line.leaf.kind === "entry") entries.push({ subjectSeq, leafIndex: line.leafIndex });
    }

    function checkClaim(text: string, last: SubjectHead): ResultAsync<ReasonCode[], ProvSigningError> {
        const parsed = parseEnvelope(utf8.encode(text));
        if (parsed.isErr()) return okAsync(["FILE_UNREADABLE"]);
        const envelope = parsed.value;
        return checkSignatures(envelope, (keyid) => log.claims.get(keyid)?.key).map((checked): ReasonCode[] => {
            const { refusals } = judge(checked, log.claims, "LOG_KEY_UNKNOWN", last.leafIndex);
            if (refusals.length > 0) return refusals;
            const read = readHeadClaim(envelope.payload);
            if (read.isErr() || !holdsStatement(envelope)) return ["FILE_UNREADABLE"];
            const claim = read.value;
            if (claim.origin !== checkpoint.origin || claim.treeSize !== checkpoint.size || claim.subjectKey !== chain.subjectKey) return ["NO_HEAD_CLAIM"];
            if (claim.rootHash !== bytesToHex(checkpoint.root) || claim.subjectSeq < last.subjectSeq) return ["HEAD_CLAIM_WRONG"];
            if (claim.subjectSeq > last.subjectSeq) return [chain.isProven ? "HEAD_NOT_NEWEST" : "LEAVES_ABSENT"];
            return claim.leafIndex === last.leafIndex && claim.leafHash === last.leafHash ? [] : ["HEAD_CLAIM_WRONG"];
        });
    }

    return safeTry<Folder, E | ProvSigningError>(async function* () {
        const nextPage = (): ResultAsync<Result<string, ReasonCode>, E> => readText(reader, pagePath(path, nextSeq()), MAX_PAGE, "NO_HISTORY");
        let page = yield* nextPage();
        if (page.isErr() && page.error === "NO_HISTORY") {
            breakChain("NO_HISTORY", null);
            return ok(folderOf(true));
        }
        const subjectText = yield* readText(reader, `${path}subject.json`, MAX_SMALL_FILE, "SUBJECT_ABSENT");
        const subject = subjectText.andThen((text): Result<z.infer<typeof subjectSchema>, ReasonCode> => {
            const value = parseJson(subjectSchema, text);
            return value !== null && isSubject(value.subjectId) ? ok(value) : err("FILE_UNREADABLE");
        });
        if (subject.isErr()) reasons.note(["inclusion"], subject.error);
        else {
            ({ subjectId } = subject.value);
            reader.memory.left -= textCost(subjectId);
        }

        while (page.isOk() || page.error !== "NO_HISTORY") {
            const { lines, stop } = page.isOk() ? readPage(page.value) : { lines: [], stop: page.error };
            const before = nextSeq();
            for (const read of yield* Result.combine(await inQueue(lines, readLine))) place(read);
            const end = reader.memory.left < 0 ? "LIMIT" : stop;
            if (end !== null) breakChain(end, nextSeq());
            // After a page that goes back, the next page can be the same one again.
            if (end !== null || nextSeq() <= before) break;
            page = yield* nextPage();
        }

        for (const seq of absentPayloads)
            reasons.note(["inclusion", "authorship", "completeness"], chain.isRedacted ? "PAYLOAD_REMOVED_DECLARED" : "PAYLOAD_ABSENT", seq);
        const last = chain.head;
        if (last === null) return ok(folderOf(false));
        if (subject.isOk() && computeSubjectKey(hexToBytes(subject.value.salt), subject.value.subjectId).unwrapOr("") !== chain.subjectKey)
            reasons.note(["inclusion"], "LEAF_SUBJECT");

        const proof = yield* readText(reader, `${path}head.tlog-proof`, MAX_SMALL_FILE, "NO_PROOF");
        const proofReason = proof.isOk() ? checkProof(proof.value, checkpoint, last) : proof.error;
        if (proofReason !== null) breakChain(proofReason, last.subjectSeq);

        const claim = yield* readText(reader, `${path}head.intoto.json`, MAX_ENVELOPE, "NO_HEAD_CLAIM");
        for (const code of claim.isOk() ? yield* checkClaim(claim.value, last) : [claim.error]) reasons.note(["freshness"], code, last.subjectSeq);
        return ok(folderOf(false));
    });
}

/**
 * Reads the root a second time, from the first leaf to the leaf `through`, and gives each `entry` to `add` until that gives a reason.
 * `hashes` has the leaves of the first read, and each of them had a good record. Thus a leaf that differs here is a failure of the
 * host, and not of the bundle.
 */
export function readEntriesAgain<E>(
    reader: Reader<E>,
    hashes: ReadonlyMap<number, string>,
    through: number,
    add: (entry: Extract<ReadStatement, { kind: "entry" }>["predicate"]) => ReasonCode | null,
): ResultAsync<ReasonCode | null, E> {
    return safeTry<ReasonCode | null, E>(async function* () {
        for (let seq = 0; seq <= through;) {
            const page = yield* readText(reader, pagePath("", seq), MAX_PAGE, "FILE_UNREADABLE");
            if (page.isErr()) return ok(page.error);
            const { lines } = readPage(page.value);
            if (lines.length === 0) return ok<ReasonCode>("FILE_UNREADABLE");
            for (const line of lines.slice(0, through - seq + 1)) {
                const { envelope, nonce, record } = line;
                if (envelope === undefined || nonce === undefined || leafRecordHash(record) !== hashes.get(seq)) return ok<ReasonCode>("FILE_UNREADABLE");
                const opened = openLine(line, utf8.encode(envelope), nonce, ANALYSIS_KINDS);
                if (opened.isErr()) return ok<ReasonCode>("FILE_UNREADABLE");
                const { statement } = opened.value;
                const code = statement.kind === "entry" ? add(statement.predicate) : null;
                if (code !== null) return ok(code);
                seq++;
            }
        }
        return ok<null>(null);
    });
}
