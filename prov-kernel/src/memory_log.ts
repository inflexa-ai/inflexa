import { type HashReader, leafHash, storedHashes } from "@inflexa-ai/tlog";
import { err, errAsync, ok, type Result, ResultAsync } from "neverthrow";

import { canonicalText } from "./canonical.js";
import type { EnvelopeError } from "./dsse.js";
import { advanceHead, computeCommitment, computeSubjectKey, formatLeafRecord, nextLeafRecord, type SubjectHead } from "./leaf_record.js";
import { type OpenedStatement, openStatement, type StatementError, subjectIdOf } from "./predicates.js";
import type { TrustedKey } from "./public_key.js";
import type { ProvSigningError } from "./signing.js";

/**
 * An in-memory provenance log for tests. It has the bounds and the identity rule of the append route of the log service,
 * and the refusal codes for an entry and for a request. It has no code for the state of a log or of a key, for example a
 * revoked key.
 */

const MAX_ENTRIES = 64;
const MAX_REQUEST_SIZE = 4 * 1024 * 1024;

export type AppendResult = {
    eventId: string;
    leafIndex: number;
    subjectSeq: number;
    leafHash: string;
    duplicate: boolean;
};

/** `entry` is the index of the refused entry in the request. */
export type AppendError =
    | { type: "too_many_entries" | "request_too_large" }
    | { type: "bad_entry" | "entry_too_large" | "key_unknown" | "bad_signature" | "wrong_target" | "event_conflict"; entry: number }
    | ProvSigningError;

export type StoredEntry = {
    leafIndex: number;
    subjectSeq: number;
    leafHash: string;
    leaf: string;
    envelope: string;
    nonce: Uint8Array;
};

export type MemoryLog = {
    origin: string;
    /** Appends each entry of the analysis, or none. An append with no entry gives the origin. */
    append(analysisId: string, envelopes: string[]): ResultAsync<{ origin: string; results: AppendResult[] }, AppendError>;
    /** The entries of the analysis with a `subjectSeq` above `afterSeq`. */
    read(analysisId: string, afterSeq?: number): StoredEntry[];
    subjectSalt(analysisId: string): Uint8Array | undefined;
    size(): number;
    /** The stored hashes for the tree functions of tlog. */
    readHashes: HashReader;
};

type RecorderStatement = Extract<OpenedStatement, { kind: "entry" | "snapshot" | "gap" }>;
type PendingEntry = { eventId: string; event: string; part: string; parts: string; content: string; statement: RecorderStatement; envelope: string };
type StoredPart = { parts: string; content: string; result: AppendResult };
type Subject = { salt: Uint8Array; head: SubjectHead | null; events: Map<string, Map<string, StoredPart>>; entries: StoredEntry[] };

const utf8 = new TextEncoder();
const random = (): Uint8Array => crypto.getRandomValues(new Uint8Array(32));

function refusalOf(error: EnvelopeError | StatementError, entry: number): AppendError {
    switch (error.type) {
        case "signature":
            return { type: error.keyNamed ? "bad_signature" : "key_unknown", entry };
        case "size":
            return { type: "entry_too_large", entry };
        case "envelope":
        case "base64":
        case "payload-type":
        case "statement":
        case "kind":
        case "predicate":
            return { type: "bad_entry", entry };
        default:
            return error;
    }
}

export function createMemoryLog(opts: { origin: string; authorKeys: TrustedKey[] }): MemoryLog {
    const { origin, authorKeys } = opts;
    const subjects = new Map<string, Subject>();
    const hashes: Uint8Array[] = [];
    let size = 0;

    const readHashes: HashReader = (indexes) => indexes.map((index) => hashes[index]);

    function check(analysisId: string, envelope: string, opened: OpenedStatement, entry: number): Result<PendingEntry, AppendError> {
        if (opened.kind !== "entry" && opened.kind !== "snapshot" && opened.kind !== "gap") return err({ type: "bad_entry", entry });
        const { predicate } = opened;
        if (predicate.origin !== origin || predicate.analysisId !== analysisId) return err({ type: "wrong_target", entry });
        const content = canonicalText(Object.fromEntries(Object.entries(predicate).filter(([name]) => name !== "writer"))) ?? "";
        const [part, parts] = (opened.kind === "entry" ? (opened.predicate.part ?? "1/1") : "1/1").split("/");
        const { eventId } = predicate;
        return ok({
            eventId,
            event: `${opened.kind} ${eventId}`,
            part,
            parts,
            content,
            statement: opened,
            envelope,
        });
    }

    /** Runs with no `await`, thus no other append sees a part of a request. A refused request leaves `subjects` as it was. */
    function place(analysisId: string, pending: PendingEntry[]): Result<AppendResult[], AppendError> {
        const stored = subjects.get(analysisId);
        const subject: Subject = {
            salt: stored?.salt ?? random(),
            head: stored?.head ?? null,
            events: new Map(stored?.events),
            entries: [...(stored?.entries ?? [])],
        };
        const added: StoredEntry[] = [];
        const results: AppendResult[] = [];
        for (const [entry, { eventId, event, part, parts, content, statement, envelope }] of pending.entries()) {
            const known = subject.events.get(event) ?? new Map<string, StoredPart>();
            const same = known.get(part);
            if ([...known.values()].some((other) => other.parts !== parts) || (same !== undefined && same.content !== content))
                return err({ type: "event_conflict", entry });
            if (same !== undefined) {
                results.push({ ...same.result, duplicate: true });
                continue;
            }
            const leaf = makeLeaf(subject, statement, envelope, size + added.length);
            const result = { eventId, leafIndex: leaf.leafIndex, subjectSeq: leaf.subjectSeq, leafHash: leaf.leafHash, duplicate: false };
            subject.head = { ...leaf, kind: statement.kind };
            subject.entries.push(leaf);
            subject.events.set(event, new Map(known).set(part, { parts, content, result }));
            added.push(leaf);
            results.push(result);
        }
        for (const { leaf } of added) hashes.push(...storedHashes(size++, leafHash(utf8.encode(leaf)), readHashes));
        if (added.length > 0) subjects.set(analysisId, subject);
        return ok(results);
    }

    function makeLeaf({ salt, head }: Subject, statement: RecorderStatement, envelope: string, leafIndex: number): StoredEntry {
        const nonce = random();
        return (
            computeSubjectKey(salt, subjectIdOf(statement) ?? "")
                .andThen((subjectKey) =>
                    computeCommitment(nonce, utf8.encode(envelope)).map((commitment) => nextLeafRecord(head, { kind: statement.kind, subjectKey, commitment })),
                )
                .andThen(formatLeafRecord)
                .andThen((leaf) =>
                    advanceHead(head, leafIndex, leaf).map(({ subjectSeq, leafHash: hash }) => ({
                        leafIndex,
                        subjectSeq,
                        leafHash: hash,
                        leaf,
                        envelope,
                        nonce,
                    })),
                )
                // The inputs are correct here: `check` read the analysis id, `random` gives 32 bytes, and the head is that of the subject.
                ._unsafeUnwrap()
        );
    }

    return {
        origin,
        append: (analysisId, envelopes) => {
            if (utf8.encode(JSON.stringify({ entries: envelopes })).length > MAX_REQUEST_SIZE) return errAsync({ type: "request_too_large" });
            if (envelopes.length > MAX_ENTRIES) return errAsync({ type: "too_many_entries" });
            const entries = envelopes.map((envelope, entry) =>
                openStatement(utf8.encode(envelope), authorKeys)
                    .mapErr((error) => refusalOf(error, entry))
                    .andThen((opened) => check(analysisId, envelope, opened, entry)),
            );
            return ResultAsync.combine(entries)
                .andThen((pending) => place(analysisId, pending))
                .map((results) => ({ origin, results }));
        },
        read: (analysisId, afterSeq = -1) => (subjects.get(analysisId)?.entries ?? []).slice(afterSeq + 1),
        subjectSalt: (analysisId) => subjects.get(analysisId)?.salt,
        size: () => size,
        readHashes,
    };
}
