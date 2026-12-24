import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex, hexToBytes } from "@noble/hashes/utils.js";
import { err, ok, okAsync, type Result, ResultAsync, safeTry } from "neverthrow";

import { createDocumentCheck, MAX_DOCUMENT } from "./bundle_document.js";
import {
    ANALYSIS_KINDS,
    type BundleFiles,
    type EntryLeaf,
    type Folder,
    type FolderRecord,
    MAX_SMALL_FILE,
    type Memory,
    type Reader,
    readFolder,
    readText,
    type Signer,
    type Signers,
} from "./chain_folder.js";
import { textCost } from "./fold.js";
import { checkReceipts, type Declarations, readCheckpoint } from "./checkpoint.js";
import { keyIdOf, trustedKey, type TrustedKey } from "./public_key.js";
import { analysisIdSchema, type ProvStatement } from "./predicates.js";
import type { ProvSigningError } from "./signing.js";
import type { TrustFile } from "./trust_file.js";
import {
    type BundleVerdict,
    createReasons,
    emptyVerdict,
    type OperatorRecord,
    QUESTIONS,
    type ReasonCode,
    type Reasons,
    requireInclusion,
    stateOf,
} from "./verdict.js";
import type { ProvAttestation } from "./verify.js";

/** The verification of a proof bundle. The rules are in `vectors/README.md`, "The relations of a bundle". */

const MANIFEST = '{"format":"inflexa.ai/prov/bundle/v1"}';

/** The bounds of what a bundle can make the verifier read and keep. */
export type BundleLimits = {
    /** The bytes of all files together. The document needs a second read of the history, and that read has the same limit. */
    bytes: number;
    keyFolders: number;
    /**
     * An estimate of the bytes that the verifier keeps: the leaves, the subjects of the folders, the keys, the events, the
     * records of the operator, and the document.
     * It is one limit, because the sum of all of them must stay in the memory of a browser tab. The process needs some times this number,
     * because an engine also holds what it did not collect.
     */
    memory: number;
};
export const BUNDLE_LIMITS: BundleLimits = { bytes: 2 ** 29, keyFolders: 1000, memory: 2 ** 28 };

/** `receipts` has the exact bytes of each checkpoint that the caller kept. */
export type VerifyBundleOpts = { trustFile: TrustFile; receipts?: readonly Uint8Array[]; limits?: BundleLimits };

type Bind = Extract<Extract<ProvStatement, { kind: "key" }>["predicate"], { action: "bind" }>;

/** The records of one signer key, in the order of the log. */
type KeyState = {
    publicKey: Bind["publicKey"];
    /** The first `bind` before each `revoke`. A `bind` after a `revoke` has no effect. */
    bind: { leafIndex: number; role: string; owner?: string } | null;
    hasTwoOwners: boolean;
    revokedAt: number;
    untrustedFrom: number;
    folders: Folder[];
};

/** The bytes that the state of one key needs in memory. The key of the runtime is most of it. */
const KEY_MEMORY = 1500;

/** The bytes that a record of the operator needs in memory, with its texts. */
const OPERATOR_MEMORY = 820;

const newKeyState = (publicKey: Bind["publicKey"]): KeyState => ({
    publicKey,
    bind: null,
    hasTwoOwners: false,
    revokedAt: Infinity,
    untrustedFrom: Infinity,
    folders: [],
});

function applyKeyRecord(state: KeyState, record: Extract<ProvStatement, { kind: "key" }>["predicate"], leafIndex: number, origin: string): void {
    if (record.action === "revoke") {
        const { reason, untrusted } = record;
        state.revokedAt = Math.min(state.revokedAt, leafIndex);
        if (untrusted?.origin === origin) state.untrustedFrom = Math.min(state.untrustedFrom, untrusted.fromLeaf);
        else if (reason === "compromise") state.untrustedFrom = 0;
        return;
    }
    if (state.revokedAt !== Infinity) return;
    const { role, owner } = record;
    if (state.bind === null) state.bind = { leafIndex, role, owner };
    else if (state.bind.role !== role || state.bind.owner !== owner) state.hasTwoOwners = true;
}

/** The rules of a key for its records. The folders are complete here, thus their state is the same for each record. */
function signerOf(key: TrustedKey, { bind, hasTwoOwners, revokedAt, untrustedFrom, folders }: KeyState): Signer {
    const folderState = stateOf(folders.flatMap(({ reasons, isProven }) => reasons.codes(isProven)));
    // A reason of the folder can hide a `revoke`, thus no other rule of the key applies.
    if (folders.some(({ reasons }) => !reasons.isEmpty())) return { key, refusals: () => ["KEY_STATE_NOT_SHOWN"], folderState };
    const refusals = (leafIndex: number): ReasonCode[] => {
        const codes: ReasonCode[] = [];
        if (bind === null || bind.leafIndex >= leafIndex) codes.push("SIGNER_NOT_BOUND");
        if (hasTwoOwners) codes.push("KEY_TWO_OWNERS");
        if (revokedAt < leafIndex) codes.push("KEY_REVOKED");
        if (untrustedFrom <= leafIndex) codes.push("KEY_COMPROMISE_WINDOW");
        return codes;
    };
    return { key, refusals, folderState };
}

/** `parts` has one bit for each part that is there. A `Set` for each event adds about 200 bytes for each leaf. */
type StoredEvent = { first: number; scope: Scope; order: number; parts: bigint; count: number; total: number };

/**
 * The orders of one scope: each number with an `entry`, and `null` for one that a `gap` declares. `highest` has also the numbers of a
 * `gap` with no good signature. An event keeps this and not the name, because each record has its own copy of the text.
 */
type Scope = { first: number; highest: number; orders: Map<number, string | null> };

/**
 * The bytes that each of these needs in memory, without its text. `id` and `order` are those of a `gap`. An id of a `gap` counts three
 * times: one record can hold thousands of them, and Bun then needs more memory for each byte that the verifier keeps.
 */
const EVENT_MEMORY = { event: 400, scope: 460, id: 270, order: 80 };

/** The relations of the events of one analysis. `finish` gives the reasons that need each record. */
function createEvents(reasons: Reasons, memory: Memory): { add: (record: FolderRecord) => void; finish: () => void } {
    const events = new Map<string, StoredEvent>();
    const others = new Set<string>();
    const scopes = new Map<string, Scope>();
    const declared = new Set<string>();

    function scopeOf(name: string, seq: number): Scope {
        const known = scopes.get(name);
        if (known !== undefined) return known;
        memory.left -= EVENT_MEMORY.scope + textCost(name);
        const scope: Scope = { first: seq, highest: -1, orders: new Map() };
        scopes.set(name, scope);
        return scope;
    }

    function addOrder(scope: Scope, order: number, seq: number, eventId: string | null, isDeclared = true): void {
        scope.highest = Math.max(scope.highest, order);
        const holder = scope.orders.get(order) ?? eventId;
        if (eventId !== null && holder !== eventId) reasons.note(["completeness"], "ORDER_TWICE", seq);
        if (isDeclared) scope.orders.set(order, holder);
    }

    function addEntry(entry: Extract<ProvStatement, { kind: "entry" }>["predicate"], seq: number): void {
        const { eventId, order } = entry;
        const scope = scopeOf(entry.scope, seq);
        const [part, total] = (entry.part ?? "1/1").split("/").map(Number);
        const known = events.get(eventId);
        const event = known ?? { first: seq, scope, order, parts: 0n, count: 0, total };
        events.set(eventId, event);
        const bit = 1n << BigInt(part);
        if ((event.parts & bit) !== 0n) reasons.note(["completeness"], "EVENT_TWICE", seq);
        else {
            event.parts |= bit;
            if (part <= event.total) event.count++;
            if (event.scope !== scope || event.order !== order || event.total !== total) reasons.note(["completeness"], "EVENT_PARTS_DIFFER", seq);
        }
        addOrder(scope, order, seq, eventId);
    }

    return {
        add({ statement, subjectSeq, keyid }) {
            if (statement.kind !== "entry" && statement.kind !== "snapshot" && statement.kind !== "gap") return;
            memory.left -= EVENT_MEMORY.event + textCost(statement.predicate.eventId);
            if (statement.kind === "gap") {
                const { orders = [], eventIds = [] } = statement.predicate;
                memory.left -= orders.length * EVENT_MEMORY.order + eventIds.length * EVENT_MEMORY.id;
                for (const id of eventIds) memory.left -= 3 * textCost(id);
            }
            if (statement.kind === "entry") {
                addEntry(statement.predicate, subjectSeq);
                return;
            }
            const name = `${statement.kind} ${statement.predicate.eventId}`;
            if (others.has(name)) reasons.note(["completeness"], "EVENT_TWICE", subjectSeq);
            others.add(name);
            if (statement.kind === "snapshot") return;
            const isSigned = keyid !== null;
            const { eventId, eventIds, count, scope, orders } = statement.predicate;
            if (isSigned) for (const id of eventIds ?? (count === 1 ? [eventId] : [])) declared.add(id);
            if (scope !== undefined) for (const order of orders ?? []) addOrder(scopeOf(scope, subjectSeq), order, subjectSeq, null, isSigned);
        },
        finish() {
            if (memory.left < 0) {
                reasons.note(["completeness"], "LIMIT");
                return;
            }
            for (const [eventId, { first, count, total }] of events)
                if (count < total && !declared.has(eventId)) reasons.note(["completeness"], "PART_ABSENT", first);
            for (const { first, highest, orders } of scopes.values()) if (highest >= orders.size) reasons.note(["completeness"], "ORDER_HOLE", first);
        },
    };
}

const noRefusal = (): ReasonCode[] => [];

/** Counts the records with each name, in the order of the first one. */
function createCounts(): { add: (name: string) => void; rows: () => [name: string, records: number][] } {
    const counts = new Map<string, number>();
    return { add: (name) => counts.set(name, (counts.get(name) ?? 0) + 1), rows: () => [...counts] };
}

/** The count of the entries with an index of the log that is less than `value`. The entries are in the order of the log. */
function countBelow(entries: readonly EntryLeaf[], value: number): number {
    let [low, high] = [0, entries.length];
    while (low < high) {
        const middle = Math.floor((low + high) / 2);
        if (entries[middle].leafIndex < value) low = middle + 1;
        else high = middle;
    }
    return low;
}

/** `publicKeySchema` accepted the key before, thus a refusal here is a failure of the runtime. */
const checkedKey = (publicKey: Bind["publicKey"]): ResultAsync<TrustedKey, ProvSigningError> =>
    trustedKey(publicKey).mapErr((error) => (error.type === "public-key" ? { type: "crypto_failed", op: "verifyBundle", cause: error } : error));

/** Verifies a bundle with the keys of the trust file only. An error is a failure of the host or of the runtime, and never a fact of the bundle. */
export function verifyBundle<E>(files: BundleFiles<E>, opts: VerifyBundleOpts): ResultAsync<BundleVerdict, E | ProvSigningError> {
    const { trustFile, receipts = [], limits = BUNDLE_LIMITS } = opts;
    return safeTry<BundleVerdict, E | ProvSigningError>(async function* () {
        const verdict = emptyVerdict();
        const reasons = createReasons("");
        const stop = (code: ReasonCode): Result<BundleVerdict, never> => {
            reasons.note(["inclusion"], code);
            if (receipts.length === 0) reasons.note(["receipts"], "NO_RECEIPT");
            reasons.addTo(verdict, true);
            return ok(requireInclusion(verdict));
        };

        const memory: Memory = { left: limits.memory };
        const reader: Reader<E> = { files, left: limits.bytes, memory };
        const manifest = yield* readText(reader, "manifest.json", MAX_SMALL_FILE, "FORMAT_UNSUPPORTED");
        if (manifest.isErr() || manifest.value !== MANIFEST) return stop("FORMAT_UNSUPPORTED");

        const note = yield* readText(reader, "checkpoint.txt", MAX_SMALL_FILE, "NO_CHECKPOINT");
        if (note.isErr()) return stop(note.error);
        const opened = yield* readCheckpoint(note.value, trustFile);
        if (opened.isErr()) return stop(opened.error);
        const checkpoint = opened.value;
        verdict.log = { origin: checkpoint.origin, size: checkpoint.size };

        const records = new Map<string, Signer>();
        const claims = new Map<string, Signer>();
        for (const { publicKey, status } of trustFile.logKeys) {
            const key = yield* checkedKey(publicKey);
            records.set(key.id, { key, refusals: noRefusal, folderState: "pass" });
            claims.set(key.id, { key, refusals: status === "compromised" ? () => ["LOG_KEY_COMPROMISED"] : noRefusal, folderState: "pass" });
        }
        const recorders = new Map<string, Signer>();
        const shared = { reader, checkpoint, log: { records, claims } };
        const noRecorders: Signers = new Map();

        const states = new Map<string, KeyState>();
        for (let n = 0; ; n++) {
            const found = new Map<string, KeyState>();
            const path = `keys/${String(n)}/`;
            const isAboveLimit = n === limits.keyFolders;
            const folder = yield* readFolder({
                ...shared,
                // Only the presence of a folder above the limit counts, thus it gets no byte.
                reader: isAboveLimit ? { ...reader, left: 0 } : reader,
                recorders: noRecorders,
                path,
                kinds: ["key"],
                isSubject: (subjectId) => subjectId.startsWith("key:"),
                onRecord: ({ statement, leafIndex, keyid }) => {
                    if (statement.kind !== "key" || keyid === null) return;
                    const { predicate } = statement;
                    const id = keyIdOf(predicate.publicKey);
                    const state = found.get(id) ?? newKeyState(predicate.publicKey);
                    if (!found.has(id)) memory.left -= KEY_MEMORY;
                    found.set(id, state);
                    applyKeyRecord(state, predicate, leafIndex, checkpoint.origin);
                },
            });
            if (folder.isAbsent) break;
            if (isAboveLimit) {
                reasons.note(["authorship"], "LIMIT");
                break;
            }
            for (const [id, state] of found) {
                const known = states.get(id);
                if (known !== undefined) folder.reasons.note(["inclusion"], "FILE_UNREADABLE");
                const all = known ?? state;
                all.folders.push(folder);
                states.set(id, all);
            }
        }
        for (const [id, state] of states) recorders.set(id, signerOf(yield* checkedKey(state.publicKey), state));

        const declared: Declarations = { lost: [], retired: [] };
        const operators: { record: OperatorRecord; replay: { first: number; last: number } | null }[] = [];
        const log = yield* readFolder({
            ...shared,
            recorders: noRecorders,
            path: "log/",
            kinds: ["operator"],
            isSubject: (subjectId) => subjectId === `log:${checkpoint.origin}`,
            onRecord: ({ statement, leafIndex, subjectSeq, keyid }, found) => {
                if (statement.kind !== "operator" || keyid === null) return;
                memory.left -= OPERATOR_MEMORY;
                const operator: (typeof operators)[number] = { record: { type: statement.predicate.type, leafIndex }, replay: null };
                operators.push(operator);
                if (!statement.typeKnown) return;
                const { predicate } = statement;
                // The `time` of a `replay` can have very many digits, thus the verifier keeps only its range.
                if (predicate.type === "replay") operator.replay = { first: predicate.first, last: predicate.last };
                if (predicate.type === "successor") declared.retired.push(predicate.retired);
                if (predicate.type !== "close") return;
                if (predicate.lost !== undefined) declared.lost.push(predicate.lost);
                if (leafIndex !== checkpoint.size - 1) found.note(["inclusion"], "LEAF_AFTER_CLOSE", subjectSeq);
            },
        });

        const events = createEvents(reasons, memory);
        const document = createDocumentCheck();
        const signers = createCounts();
        const gaps = createCounts();
        const analysis = yield* readFolder({
            ...shared,
            recorders,
            path: "",
            kinds: ANALYSIS_KINDS,
            isSubject: (subjectId) => subjectId.startsWith("analysis:"),
            onRecord: (record) => {
                const { statement, keyid } = record;
                events.add(record);
                document.add(record);
                if (keyid !== null && statement.kind !== "redact") signers.add(keyid);
                if (keyid !== null && statement.kind === "gap") gaps.add(statement.predicate.reason);
            },
        });
        events.finish();
        // Each person can write leaves that the log does not prove, thus they give no fact.
        if (analysis.isProven) {
            verdict.lastRecord = analysis.last?.subjectSeq ?? null;
            const isSubject = !analysis.reasons.codes(true).includes("LEAF_SUBJECT");
            verdict.analysisId = isSubject ? (analysisIdSchema.safeParse(analysis.subjectId?.slice("analysis:".length)).data ?? null) : null;
            verdict.signers = signers.rows().map(([keyid, count]) => ({ keyid, role: states.get(keyid)?.bind?.role ?? "", records: count }));
            verdict.gaps = gaps.rows().map(([reason, count]) => ({ reason, records: count }));
        }
        const needed = new Set([...analysis.notShown].flatMap((id) => states.get(id)?.folders ?? []));
        for (const { reasons: found, isProven } of needed) found.addTo(verdict, isProven, "authorship");
        analysis.reasons.addTo(verdict, analysis.isProven);
        reasons.addTo(verdict, analysis.isProven);

        const others = createReasons("");
        // An unread record can be an `entry`, or the `snapshot` that names the document. A reason of `log/` says nothing about the two.
        if (analysis.last !== null && verdict.results.inclusion.state === "pass" && verdict.results.bytes.state === "pass")
            yield* document.check({
                reader,
                again: { files, left: limits.bytes, memory },
                root: analysis,
                last: analysis.last.subjectSeq,
                hasHole: verdict.results.completeness.reasons.some(({ code }) => stateOf([code]) === "not checked"),
                verdict,
                reasons: others,
            });

        const isLogShown = !log.isAbsent && log.isProven;
        yield* checkReceipts({ reader, checkpoint, trustFile, receipts, declared: isLogShown ? declared : { lost: [], retired: [] }, reasons: others });
        if (!log.isAbsent) log.reasons.addTo(verdict, log.isProven, "inclusion");
        const { entries, isProven } = analysis;
        if (isLogShown)
            verdict.operators = operators.map(({ record, replay }) =>
                replay === null || !isProven ? record : { ...record, replayed: countBelow(entries, replay.last + 1) - countBelow(entries, replay.first) },
            );
        others.addTo(verdict, true);
        return ok(requireInclusion(verdict));
    });
}

/**
 * The verdict of a document of the old format. Its key is in the attestation itself, thus a person who changes the two files passes the
 * check, and no result is a `pass`. An error is a failure of the runtime.
 */
export function verifyLegacyCopy(document: string, { publicKey, payloadDigest, signature }: ProvAttestation): ResultAsync<BundleVerdict, ProvSigningError> {
    const verdictOf = (code: ReasonCode): BundleVerdict => {
        const verdict = emptyVerdict();
        const reasons = createReasons("");
        reasons.note(
            QUESTIONS.filter((question) => question !== "bytes"),
            "LEGACY_FORMAT",
        );
        reasons.note(["bytes"], code);
        reasons.addTo(verdict, true);
        return verdict;
    };
    // A character has one byte or more, thus this document is above the limit before its encoding.
    if (document.length > MAX_DOCUMENT) return okAsync(verdictOf("LIMIT"));
    if (!/^[0-9a-f]{64}$/.test(payloadDigest) || !/^[0-9a-f]{128}$/.test(signature)) return okAsync(verdictOf("FILE_UNREADABLE"));
    const bytes = new TextEncoder().encode(document);
    if (bytes.length > MAX_DOCUMENT) return okAsync(verdictOf("LIMIT"));
    const digest = sha256(bytes);
    const check = async (key: TrustedKey): Promise<boolean> => bytesToHex(digest) === payloadDigest && (await key.verify(digest, hexToBytes(signature)));
    return trustedKey(publicKey)
        .andThen((key) => ResultAsync.fromPromise(check(key), (cause): ProvSigningError => ({ type: "crypto_failed", op: "verifyLegacyCopy", cause })))
        .map((isGood) => verdictOf(isGood ? "LEGACY_FORMAT" : "LEGACY_DIFFERS"))
        .orElse((error) => (error.type === "public-key" ? ok(verdictOf("FILE_UNREADABLE")) : err(error)));
}
