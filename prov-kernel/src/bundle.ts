import { openCheckpoint, TlogError, type Vkey } from "@inflexa-ai/tlog";
import { err, ok, type Result, ResultAsync, safeTry } from "neverthrow";

import {
    type BundleFiles,
    type Checkpoint,
    type Folder,
    type FolderRecord,
    MAX_SMALL_FILE,
    type Reader,
    readFolder,
    readText,
    type Signer,
    type Signers,
} from "./chain_folder.js";
import { keyIdOf, trustedKey, type TrustedKey } from "./public_key.js";
import type { ProvStatement } from "./predicates.js";
import type { ProvSigningError } from "./signing.js";
import { logKeysOf, type TrustFile } from "./trust_file.js";
import { type BundleVerdict, createReasons, emptyVerdict, type ReasonCode, type Reasons, requireInclusion } from "./verdict.js";

/** The verification of a proof bundle. The rules are in `vectors/README.md`, "The relations of a bundle". */

const MANIFEST = '{"format":"inflexa.ai/prov/bundle/v1"}';

/** The bounds of what a bundle can make the verifier read and keep. */
export type BundleLimits = {
    /** The bytes of all files together. */
    bytes: number;
    keyFolders: number;
    /** The event ids and the `order` numbers of the analysis. */
    eventValues: number;
};
export const BUNDLE_LIMITS: BundleLimits = { bytes: 2 ** 29, keyFolders: 1000, eventValues: 2_000_000 };

export type VerifyBundleOpts = { trustFile: TrustFile; limits?: BundleLimits };

async function openNote(note: string, keys: Vkey[]): Promise<Result<Omit<Checkpoint, "note">, ReasonCode>> {
    try {
        return ok(await openCheckpoint(note, keys));
    } catch (error) {
        if (!(error instanceof TlogError)) throw error;
        if (error.code === "SIGNATURE_MISSING") return err("LOG_KEY_UNKNOWN");
        return err(error.code === "SIGNATURE_INVALID" ? "SIGNATURE_WRONG" : "FILE_UNREADABLE");
    }
}

/** A checkpoint counts only with a good signature of a key that is not `compromised`. If no such key signed it, a signature of a `compromised` key gives the reason. */
async function readCheckpoint(note: string, trustFile: TrustFile): Promise<Result<Checkpoint, ReasonCode>> {
    const keys = logKeysOf(trustFile, note.slice(0, note.indexOf("\n")));
    if (keys.isErr()) return err("FILE_UNREADABLE");
    const good = keys.value.filter(({ status }) => status !== "compromised");
    const opened = await openNote(
        note,
        good.map(({ vkey }) => vkey),
    );
    if (opened.isOk()) return ok({ ...opened.value, note });
    if (opened.error !== "LOG_KEY_UNKNOWN") return err(opened.error);
    const named = await openNote(
        note,
        keys.value.map(({ vkey }) => vkey),
    );
    return err(named.isErr() && named.error === "LOG_KEY_UNKNOWN" ? "LOG_KEY_UNKNOWN" : "LOG_KEY_COMPROMISED");
}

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

function refusalsOf(state: KeyState, leafIndex: number): ReasonCode[] {
    // A reason of the folder can hide a `revoke`, thus no other rule of the key applies.
    if (state.folders.some(({ reasons }) => !reasons.isEmpty())) return ["KEY_STATE_NOT_SHOWN"];
    const codes: ReasonCode[] = [];
    if (state.bind === null || state.bind.leafIndex >= leafIndex) codes.push("SIGNER_NOT_BOUND");
    if (state.hasTwoOwners) codes.push("KEY_TWO_OWNERS");
    if (state.revokedAt < leafIndex) codes.push("KEY_REVOKED");
    if (state.untrustedFrom <= leafIndex) codes.push("KEY_COMPROMISE_WINDOW");
    return codes;
}

/** `parts` has one bit for each part that is there. A `Set` for each event adds about 200 bytes for each leaf. */
type StoredEvent = { first: number; scope: string; order: number; parts: bigint; count: number; total: number };

/** The relations of the events of one analysis. `finish` gives the reasons that need each record. */
function createEvents(reasons: Reasons, limit: number): { add: (record: FolderRecord) => void; finish: () => void } {
    const events = new Map<string, StoredEvent>();
    const others = new Set<string>();
    /** `orders` has each number with an `entry`, and `null` for one that a `gap` declares. `highest` has also the numbers of a `gap` with no good signature. */
    const scopes = new Map<string, { first: number; highest: number; orders: Map<number, string | null> }>();
    const declared = new Set<string>();
    let values = 0;

    function addOrder(scope: string, order: number, seq: number, eventId: string | null, isDeclared = true): void {
        const known = scopes.get(scope) ?? { first: seq, highest: -1, orders: new Map<number, string | null>() };
        scopes.set(scope, known);
        known.highest = Math.max(known.highest, order);
        const holder = known.orders.get(order) ?? eventId;
        if (eventId !== null && holder !== eventId) reasons.note(["completeness"], "ORDER_TWICE", seq);
        if (isDeclared) known.orders.set(order, holder);
    }

    function addEntry(entry: Extract<ProvStatement, { kind: "entry" }>["predicate"], seq: number): void {
        const { eventId, scope, order } = entry;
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
        add({ statement, subjectSeq, isSigned }) {
            if (statement.kind !== "entry" && statement.kind !== "snapshot" && statement.kind !== "gap") return;
            values += 2 + (statement.kind === "gap" ? (statement.predicate.orders?.length ?? 0) + (statement.predicate.eventIds?.length ?? 0) : 0);
            if (values > limit) return;
            if (statement.kind === "entry") {
                addEntry(statement.predicate, subjectSeq);
                return;
            }
            const name = `${statement.kind} ${statement.predicate.eventId}`;
            if (others.has(name)) reasons.note(["completeness"], "EVENT_TWICE", subjectSeq);
            others.add(name);
            if (statement.kind === "snapshot") return;
            const { eventId, eventIds, count, scope, orders } = statement.predicate;
            if (isSigned) for (const id of eventIds ?? (count === 1 ? [eventId] : [])) declared.add(id);
            if (scope !== undefined) for (const order of orders ?? []) addOrder(scope, order, subjectSeq, null, isSigned);
        },
        finish() {
            if (values > limit) {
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

/** `publicKeySchema` accepted the key before, thus a refusal here is a failure of the runtime. */
const checkedKey = (publicKey: Bind["publicKey"]): ResultAsync<TrustedKey, ProvSigningError> =>
    trustedKey(publicKey).mapErr((error) => (error.type === "public-key" ? { type: "crypto_failed", op: "verifyBundle", cause: error } : error));

/** Verifies a bundle with the keys of the trust file only. An error is a failure of the host or of the runtime, and never a fact of the bundle. */
export function verifyBundle<E>(files: BundleFiles<E>, opts: VerifyBundleOpts): ResultAsync<BundleVerdict, E | ProvSigningError> {
    const { trustFile, limits = BUNDLE_LIMITS } = opts;
    return safeTry<BundleVerdict, E | ProvSigningError>(async function* () {
        const verdict = emptyVerdict();
        const reasons = createReasons("");
        const stop = (code: ReasonCode): Result<BundleVerdict, never> => {
            reasons.note(["inclusion"], code);
            reasons.addTo(verdict, true);
            return ok(requireInclusion(verdict));
        };

        const reader: Reader<E> = { files, left: limits.bytes };
        const manifest = yield* readText(reader, "manifest.json", MAX_SMALL_FILE, "FORMAT_UNSUPPORTED");
        if (manifest.isErr() || manifest.value !== MANIFEST) return stop("FORMAT_UNSUPPORTED");

        const note = yield* readText(reader, "checkpoint.txt", MAX_SMALL_FILE, "NO_CHECKPOINT");
        if (note.isErr()) return stop(note.error);
        const opened = yield* ResultAsync.fromPromise(readCheckpoint(note.value, trustFile), (cause): ProvSigningError => ({
            type: "crypto_failed",
            op: "verifyBundle",
            cause,
        }));
        if (opened.isErr()) return stop(opened.error);
        const checkpoint = opened.value;
        verdict.log = { origin: checkpoint.origin, size: checkpoint.size };

        const records = new Map<string, Signer>();
        const claims = new Map<string, Signer>();
        for (const { publicKey, status } of trustFile.logKeys) {
            const key = yield* checkedKey(publicKey);
            records.set(key.id, { key, refusals: noRefusal, ofFolder: [] });
            claims.set(key.id, { key, refusals: status === "compromised" ? () => ["LOG_KEY_COMPROMISED"] : noRefusal, ofFolder: [] });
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
                reader: isAboveLimit ? { files, left: 0 } : reader,
                recorders: noRecorders,
                path,
                kinds: ["key"],
                isSubject: (subjectId) => subjectId.startsWith("key:"),
                onRecord: ({ statement, leafIndex, isSigned }) => {
                    if (statement.kind !== "key" || !isSigned) return;
                    const { predicate } = statement;
                    const id = keyIdOf(predicate.publicKey);
                    const state = found.get(id) ?? newKeyState(predicate.publicKey);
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
        for (const [id, state] of states) {
            const key = yield* checkedKey(state.publicKey);
            const ofFolder = state.folders.flatMap(({ reasons: found, isProven }) => found.codes(isProven));
            recorders.set(id, { key, refusals: (leafIndex) => refusalsOf(state, leafIndex), ofFolder });
        }

        const log = yield* readFolder({
            ...shared,
            recorders: noRecorders,
            path: "log/",
            kinds: ["operator"],
            isSubject: (subjectId) => subjectId === `log:${checkpoint.origin}`,
            onRecord: ({ statement, leafIndex, subjectSeq, isSigned }, found) => {
                if (statement.kind !== "operator" || !statement.typeKnown || statement.predicate.type !== "close" || !isSigned) return;
                if (leafIndex !== checkpoint.size - 1) found.note(["inclusion"], "LEAF_AFTER_CLOSE", subjectSeq);
            },
        });
        if (!log.isAbsent) log.reasons.addTo(verdict, log.isProven, "inclusion");

        const events = createEvents(reasons, limits.eventValues);
        const analysis = yield* readFolder({
            ...shared,
            recorders,
            path: "",
            kinds: ["entry", "snapshot", "gap", "redact"],
            isSubject: (subjectId) => subjectId.startsWith("analysis:"),
            onRecord: events.add,
        });
        events.finish();
        verdict.analysisId = analysis.subjectId?.slice("analysis:".length) ?? null;
        const needed = new Set([...analysis.notShown].flatMap((id) => states.get(id)?.folders ?? []));
        for (const { reasons: found, isProven } of needed) found.addTo(verdict, isProven, "authorship");
        analysis.reasons.addTo(verdict, analysis.isProven);
        reasons.addTo(verdict, analysis.isProven);
        return ok(requireInclusion(verdict));
    });
}
