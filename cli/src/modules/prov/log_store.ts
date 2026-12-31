import { dirname } from "node:path";

import type { ProvLogError, ProvLogRetry, ProvLogStore } from "@inflexa-ai/harness";
import {
    advanceHead,
    computeCommitment,
    computeSubjectKey,
    createKeypairSigner,
    formatLeafRecord,
    leafRecordHash,
    nextLeafRecord,
    openStatement,
    readStatement,
    trustedKey,
    type EnvelopeError,
    type LeafRecordError,
    type ProvSigningError,
    type ReadStatement,
    type StatementError,
    type SubjectHead,
    type TrustedKey,
} from "@inflexa-ai/prov-kernel";
import { canonicalText } from "@inflexa-ai/prov-kernel/canonical";
import { parseEnvelope } from "@inflexa-ai/prov-kernel/dsse";
import {
    ed25519Signer,
    formatCheckpoint,
    leafHash,
    signNote,
    storedHashes,
    storedHashIndex,
    treeHash,
    type Hash,
    type HashReader,
    type NoteSigner,
} from "@inflexa-ai/tlog";
import { err, ok, okAsync, Result, ResultAsync } from "neverthrow";
import PQueue from "p-queue";

import type { DbError } from "../../db/errors.ts";
import { appendProvLog, openProvLog, writeProvLogDocument, type NewProvLogLeaf } from "../../db/primary_mutation.ts";
import {
    getOpenProvLog,
    getProvLogCheckpoint,
    getProvLogSubject,
    listProvLogHashes,
    listProvLogLeaves,
    listProvLogParts,
    type ProvLog,
    type ProvLogCheckpoint,
    type ProvLogLeafRow,
    type ProvLogPart,
} from "../../db/primary_query.ts";
import { flushCommits } from "../../db/util.ts";
import { messageOf } from "../../lib/cause.ts";
import { env } from "../../lib/env.ts";
import { sha256Of } from "../../lib/hash.ts";
import { getLogger } from "../../lib/log.ts";
import { present } from "../../lib/present.ts";
import type { ImportedKeypair } from "./signing.ts";

/**
 * The provenance log of this database, for the recorder of the harness: an RFC 6962 tree whose leaves are the signed
 * entries of each analysis, with a checkpoint for each size. The kernel owns the formats, and tlog owns the tree.
 */

/** The bytes of the entries in one page of a read. */
const PAGE_BYTES = 4 * 1024 * 1024;

/**
 * How often an append makes its leaves again because another process appended first. 64 entries of 45 KB beside two
 * processes at full speed needed at most 11 tries.
 */
const MAX_TRIES = 100;

const logger = getLogger("prov:log");
const utf8 = new TextEncoder();
const random32 = (): Uint8Array<ArrayBuffer> => crypto.getRandomValues(new Uint8Array(32));
const subjectOf = (analysisId: string): string => `analysis:${analysisId}`;

const retry = (message: string, cause?: unknown): ProvLogRetry => ({ type: "retry", cause: new Error(message, { cause }) });
const reasonOf = (error: DbError): string => ("message" in error ? error.message : messageOf(error.cause));
/** The reason is in the text, because the log of the CLI prints the message of a cause and not the fields of a `DbError`. */
const databaseFailed = (error: DbError): ProvLogRetry => retry(`the database of the provenance log failed: ${error.type}: ${reasonOf(error)}`, error);

/**
 * The answer is a `retry`, because `refused` is for a defect of an entry, and the recorder answers it with a gap for the same analysis.
 * It is no failure of the disk, thus it gives no ERROR and does not hide one.
 */
const noAnalysis = (): ProvLogRetry => retry("the database has no such analysis, thus the provenance log takes nothing of it");

/** What identifies a signed entry in the log, and what the log compares. Each field comes from the signed predicate. */
type Identity = {
    readonly kind: "entry" | "snapshot" | "gap";
    readonly event: string;
    readonly part: number;
    readonly parts: number;
    /** The canonical text of the predicate without `writer`. */
    readonly content: string;
};

type Entry = Identity & { readonly envelope: string; readonly nonce: Uint8Array<ArrayBuffer>; readonly commitment: string };

type Keys = { readonly author: TrustedKey; readonly log: NoteSigner };

type Plan = { readonly size: number; readonly salt: Uint8Array; readonly leaves: NewProvLogLeaf[]; readonly hashes: Map<number, Hash>; readonly root: Hash };

/** The parts of an event that the log has, or that an earlier entry of the request brings. */
type KnownEvent = { readonly parts: number; readonly contents: Map<number, string> };

export function createProvLogStore(loadKeypair: () => Promise<Result<ImportedKeypair, ProvSigningError>>): ProvLogStore {
    // The size keeps the log correct without this queue, but then each append signs again for each one that commits first.
    const appends = new PQueue({ concurrency: 1 });
    let failureReported = false;

    /** The commit or the flush of an append failed. The recorder tries again and again, thus the ERROR comes one time until a flush is good. */
    function writeFailed(error: DbError): ProvLogRetry {
        if (!failureReported)
            logger.error(
                { err: error.cause },
                `The provenance log in ${dirname(env.dbPath)} does not go on, because a write to its database failed: ${reasonOf(error)}. New provenance waits and is not lost.`,
            );
        failureReported = true;
        return databaseFailed(error);
    }

    /** The one way to an answer that the recorder keeps for all time: a success, or a refusal that a stored entry proves. */
    function flush(): Result<void, ProvLogRetry> {
        return flushCommits("appendProvLog")
            .map(() => {
                failureReported = false;
            })
            .mapErr(writeFailed);
    }

    async function keysOf(origin: string): Promise<Result<Keys, ProvLogRetry>> {
        const pair = await loadKeypair();
        if (pair.isErr()) return err(retry(`the key of the provenance log failed: ${pair.error.type}`, pair.error));
        const author = await createKeypairSigner(pair.value)
            .exportPublicKeyJwk()
            .andThen((jwk) => trustedKey(jwk ?? {}));
        if (author.isErr()) return err(retry(`the key of the provenance log failed: ${author.error.type}`, author.error));
        return ok({ author: author.value, log: await ed25519Signer(origin, pair.value) });
    }

    async function append(analysisId: string, envelopes: readonly string[]): Promise<Result<void, ProvLogError>> {
        const open = getOpenProvLog();
        if (open.isErr()) return err(databaseFailed(open.error));
        const log = open.value;
        if (log === null) return err(retry("the database has no provenance log. The first request for the origin makes it"));
        const { origin } = log;
        const keys = await keysOf(origin);
        if (keys.isErr()) return err(keys.error);
        const { author, log: signer } = keys.value;
        const entries = await ResultAsync.combine(
            envelopes.map((envelope, at) =>
                openStatement(utf8.encode(envelope), [author])
                    .mapErr((error) => failureOf(error, at))
                    .andThen((statement) => entryOf(statement, envelope, { origin, analysisId }, at)),
            ),
        );
        if (entries.isErr()) return err(entries.error);
        for (let tries = 0; tries < MAX_TRIES; tries++) {
            const planned = planAppend(log, analysisId, entries.value);
            // The recorder never sends a refused entry again, and the stored entry of the refusal can be one whose flush failed.
            if (planned.isErr()) return planned.error.type === "refused" ? flush().andThen(() => err(planned.error)) : err(planned.error);
            if (planned.value === null) continue;
            const { root, ...plan } = planned.value;
            if (plan.leaves.length > 0) {
                const note = await signNote(checkpointText(origin, plan.size + plan.leaves.length, root), [signer]);
                const written = appendProvLog({ ...plan, logId: log.id, subject: subjectOf(analysisId), note });
                if (written.isErr()) return err(writeFailed(written.error));
                if (written.value === "no-analysis") return err(noAnalysis());
                if (written.value === "moved") continue;
            }
            // Also for a request with no new leaf: the append that wrote its entries can be the one whose flush failed.
            return flush();
        }
        return err(retry(`another process appended before each of ${String(MAX_TRIES)} tries, or the newest checkpoint of the log is gone`));
    }

    return {
        originOf: () =>
            // An origin names one tree, thus it is random: no other database has it.
            getOpenProvLog()
                .andThen((log) => (log === null ? openProvLog(`inflexa.ai/prov/install/${Buffer.from(random32()).toString("hex")}`) : ok(log)))
                .mapErr(databaseFailed)
                .map(({ origin }) => origin)
                .asyncAndThen((origin) => okAsync(origin)),
        append: (analysisId, envelopes) =>
            // WebCrypto throws for a key that it cannot use.
            ResultAsync.fromPromise(
                appends.add(() => append(analysisId, envelopes)),
                (cause): ProvLogError => retry("the append to the provenance log failed", cause),
            ).andThen((appended) => appended),
        read: (analysisId, afterSeq) =>
            getOpenProvLog()
                .andThen((log) => (log === null ? ok({ leaves: [], headSeq: -1 }) : listProvLogLeaves(log.id, subjectOf(analysisId), afterSeq, PAGE_BYTES)))
                .mapErr(databaseFailed)
                .andThen(({ leaves, headSeq }) =>
                    Result.combine(
                        leaves.map(({ leafIndex, envelope, nonce, ...record }) =>
                            formatLeafRecord(record).map((leaf) => ({ leafIndex, leaf, envelope, nonce: Buffer.from(nonce).toString("hex") })),
                        ),
                    )
                        .map((page) => ({ leaves: page, headSeq }))
                        .mapErr(({ type }) => retry(`a leaf of the provenance log is damaged: ${type}`)),
                )
                .asyncAndThen((page) => okAsync(page)),
        writeDocument: (analysisId, sha256, document) => {
            const digest = sha256Of(document);
            const written: Result<void, ProvLogRetry> =
                digest === sha256
                    ? writeProvLogDocument(analysisId, sha256, document)
                          .mapErr(databaseFailed)
                          .andThen((answer) => (answer === "no-analysis" ? err(noAnalysis()) : ok(undefined)))
                    : err(retry(`the document of a snapshot has the digest ${digest}, and not ${sha256}`));
            return written.asyncAndThen(() => okAsync(undefined));
        },
    };
}

const checkpointText = (origin: string, size: number, root: Hash): string => formatCheckpoint({ origin, size, root, extensions: [] });

/** `refused` only for a defect of the entry itself, because the recorder replaces a refused entry with a gap for all time. */
function failureOf(error: EnvelopeError | StatementError, entry: number): ProvLogError {
    switch (error.type) {
        case "size":
            return { type: "refused", entry, reason: "too-large" };
        case "envelope":
        case "base64":
        case "payload-type":
        case "statement":
        case "kind":
        case "predicate":
            return { type: "refused", entry, reason: "bad-entry" };
        case "signature":
            return retry(`the key of the provenance log did not sign the entry ${String(entry)}`);
        case "keypair_corrupt":
        case "keypair_generation_failed":
        case "keypair_race_lost":
        case "public_key_export_failed":
        case "crypto_failed":
            return retry(`the check of a signature failed: ${error.type}`, error);
        default: {
            const unhandled: never = error;
            throw new Error(`unhandled: ${JSON.stringify(unhandled)}`);
        }
    }
}

type Target = { readonly origin: string; readonly analysisId: string };

/** `kind`: not an entry of a recorder. `target`: an entry of another log or of another analysis. */
function identityOf({ kind, predicate }: ReadStatement, { origin, analysisId }: Target): Result<Identity, "kind" | "target"> {
    if (kind !== "entry" && kind !== "snapshot" && kind !== "gap") return err("kind");
    if (predicate.origin !== origin || predicate.analysisId !== analysisId) return err("target");
    const [part = 1, parts = 1] = kind === "entry" ? (predicate.part?.split("/").map(Number) ?? []) : [];
    const content = canonicalText(Object.fromEntries(Object.entries(predicate).filter(([name]) => name !== "writer")));
    // `readStatement` gives a predicate that has a canonical form. An empty text here would make two entries equal.
    return ok({ kind, event: `${kind} ${predicate.eventId}`, part, parts, content: present(content, "the canonical text of a predicate") });
}

function entryOf(statement: ReadStatement, envelope: string, target: Target, at: number): Result<Entry, ProvLogError> {
    const nonce = random32();
    return identityOf(statement, target)
        .mapErr((defect): ProvLogError =>
            defect === "kind" ? { type: "refused", entry: at, reason: "bad-entry" } : retry(`the entry ${String(at)} names another log or another analysis`),
        )
        .andThen((identity) =>
            computeCommitment(nonce, utf8.encode(envelope))
                .map((commitment) => ({ ...identity, envelope, nonce, commitment }))
                .mapErr(({ type }): ProvLogError => retry(`the entry ${String(at)} has no commitment: ${type}`)),
        );
}

/**
 * What the log says about a stored entry. The commitment of its leaf proves the text, and the text gives the rest. A difference
 * from the columns is a damage and never another content, because `refused` is for all time.
 */
function storedIdentityOf({ envelope, nonce, commitment, ...columns }: ProvLogPart, target: Target): Result<Identity, ProvLogRetry> {
    const bytes = utf8.encode(envelope);
    return computeCommitment(nonce, bytes)
        .andThen((computed) => (computed === commitment ? parseEnvelope(bytes) : err({ type: "commitment" as const })))
        .andThen(({ payload }) => readStatement(payload))
        .mapErr(({ type }) => type)
        .andThen((statement) => identityOf(statement, target))
        .andThen((identity) =>
            identity.event === columns.event && identity.part === columns.part && identity.parts === columns.parts ? ok(identity) : err("columns" as const),
        )
        .mapErr((defect) => retry(`an entry of the provenance log is damaged: ${defect}`));
}

/** The new leaves of the entries on the tree of this moment, and the root after them. It writes nothing. `null`: the tree grew during the reads. */
function planAppend(log: ProvLog, analysisId: string, entries: readonly Entry[]): Result<Plan | null, ProvLogError> {
    // The checkpoint comes first. Another process can append between two reads, and the commit refuses a plan with an old size.
    return getProvLogCheckpoint(log.id)
        .andThen((checkpoint) => getProvLogSubject(log.id, subjectOf(analysisId)).map((subject) => ({ checkpoint, subject })))
        .andThen(({ checkpoint, subject }) =>
            (subject === null ? ok([]) : listProvLogParts(subject.id, entries)).map((stored) => ({ checkpoint, subject, stored })),
        )
        .mapErr((error): ProvLogError => databaseFailed(error))
        .andThen(({ checkpoint, subject, stored }): Result<Plan | null, ProvLogError> => {
            const size = checkpoint?.treeSize ?? 0;
            if (subject?.head && subject.head.leafIndex >= size) return ok(null);
            const known = new Map<string, KnownEvent>();
            for (const row of stored) {
                const identity = storedIdentityOf(row, { origin: log.origin, analysisId });
                if (identity.isErr()) return err(identity.error);
                const { event, part, parts, content } = identity.value;
                const { contents } = known.get(event) ?? { contents: new Map<number, string>() };
                known.set(event, { parts, contents: contents.set(part, content) });
            }
            const salt = subject?.salt ?? random32();
            return Result.combine([computeSubjectKey(salt, subjectOf(analysisId)), subject?.head ? headOf(subject.head) : ok(null)])
                .mapErr(({ type }): ProvLogError => retry(`the last leaf of the analysis in the provenance log is damaged: ${type}`))
                .andThen(([subjectKey, head]) =>
                    // `leavesOf` proves the newest leaf with the tree, and that leaf has the key that the salt must give.
                    subject !== null && subject.head?.subjectKey !== subjectKey
                        ? err(retry("the subject of the analysis in the provenance log is damaged: its salt does not give the key of its newest leaf"))
                        : leavesOf(log, entries, { checkpoint, subjectKey, head, known }).map((made) => ({ ...made, size, salt })),
                );
        });
}

function headOf({ leafIndex, ...record }: ProvLogLeafRow): Result<SubjectHead, LeafRecordError> {
    return formatLeafRecord(record).map((text) => ({ kind: record.kind, subjectSeq: record.subjectSeq, leafIndex, leafHash: leafRecordHash(text) }));
}

function leavesOf(
    log: ProvLog,
    entries: readonly Entry[],
    tree: { checkpoint: ProvLogCheckpoint | null; subjectKey: string; head: SubjectHead | null; known: Map<string, KnownEvent> },
): Result<Pick<Plan, "leaves" | "hashes" | "root">, ProvLogError> {
    const { checkpoint, subjectKey, known } = tree;
    let { head } = tree;
    const size = checkpoint?.treeSize ?? 0;
    const leaves: NewProvLogLeaf[] = [];
    const hashes = new Map<number, Hash>();
    return withTree(log, hashes, (read): Result<Pick<Plan, "leaves" | "hashes" | "root">, ProvLogError> => {
        // A signature on a damaged tree makes the damage a part of the log for all time.
        if (checkpoint !== null && !checkpoint.note.startsWith(`${checkpointText(log.origin, size, treeHash(size, read))}\n`))
            return err(retry("the tree of the provenance log is damaged: its newest checkpoint has another root"));
        if (head !== null && Buffer.from(present(read([storedHashIndex(0, head.leafIndex)])[0])).toString("hex") !== head.leafHash)
            return err(retry("the last leaf of the analysis in the provenance log is damaged: the tree has another hash"));
        for (const [at, { kind, event, part, parts, content, envelope, nonce, commitment }] of entries.entries()) {
            const same = known.get(event) ?? { parts, contents: new Map<number, string>() };
            const stored = same.contents.get(part);
            if (stored === content) continue;
            if (stored !== undefined || same.parts !== parts) return err({ type: "refused", entry: at, reason: "replay-differs" });
            known.set(event, same);
            same.contents.set(part, content);
            const leafIndex = size + leaves.length;
            const before = head;
            const record = nextLeafRecord(before, { kind, subjectKey, commitment });
            const made = formatLeafRecord(record).andThen((text) => advanceHead(before, leafIndex, text).map((next) => ({ text, next })));
            if (made.isErr()) return err(retry(`no leaf can come after the last leaf of the analysis: ${made.error.type}`));
            const { text, next } = made.value;
            head = next;
            leaves.push({ ...record, leafIndex, event, part, parts, envelope, nonce });
            const first = storedHashIndex(0, leafIndex);
            for (const [i, hash] of storedHashes(leafIndex, leafHash(utf8.encode(text)), read).entries()) hashes.set(first + i, hash);
        }
        return ok({ leaves, hashes, root: treeHash(size + leaves.length, read) });
    });
}

/** Gives `make` a reader of the tree hashes: the ones in `made`, and else the stored ones. */
function withTree<T, E>(log: ProvLog, made: ReadonlyMap<number, Hash>, make: (read: HashReader) => Result<T, E>): Result<T, E | ProvLogRetry> {
    let failed: DbError | undefined;
    // tlog takes no error from a reader. It refuses an answer that is too short, and the `catch` below then gives the error of the database.
    const read: HashReader = (indexes) =>
        listProvLogHashes(
            log.id,
            indexes.filter((index) => !made.has(index)),
        ).match(
            (stored) => {
                const rest = stored.values();
                return indexes.flatMap((index) => made.get(index) ?? rest.next().value ?? []);
            },
            (error) => {
                failed = error;
                return [];
            },
        );
    try {
        return make(read);
    } catch (cause) {
        return err(failed === undefined ? retry("the tree of the provenance log is damaged", cause) : databaseFailed(failed));
    }
}
