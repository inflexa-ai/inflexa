import { dirname, join } from "node:path";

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
    openCheckpoint,
    signNote,
    storedHashes,
    storedHashIndex,
    TlogError,
    treeHash,
    vkey,
    type Hash,
    type HashReader,
    type NoteSigner,
    type Vkey,
} from "@inflexa-ai/tlog";
import { randomUUIDv7 } from "bun";
import { err, ok, okAsync, Result, ResultAsync } from "neverthrow";
import PQueue from "p-queue";

import type { DbError } from "../../db/errors.ts";
import { appendProvLog, openProvLog, writeProvLogDocument, type NewProvLogLeaf } from "../../db/primary_mutation.ts";
import {
    getOpenProvLog,
    getProvLogCheckpoint,
    getProvLogCheckpointAt,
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
import { isAbsence, mkdirResult, readFileResult, renameResult, rmResult, statResult, syncFileResult, writeFileResult, type FsError } from "../../lib/fs.ts";
import { sha256Of } from "../../lib/hash.ts";
import { getLogger } from "../../lib/log.ts";
import { present } from "../../lib/present.ts";
import type { ImportedKeypair } from "./signing.ts";

/**
 * The provenance log of this database, for the recorder of the harness: an RFC 6962 tree whose leaves are the signed
 * entries of each analysis, with a checkpoint for each size. The kernel owns the formats, and tlog owns the tree.
 *
 * The anchor of a log is a text file outside the data folder with its newest checkpoint. It shows when an older copy of the
 * database came back.
 */

/** The bytes of the entries in one page of a read. */
const PAGE_BYTES = 4 * 1024 * 1024;

/**
 * How often an append makes its leaves again because another process appended first. 64 entries of 45 KB beside two
 * processes at full speed needed at most 11 tries.
 */
const MAX_TRIES = 100;

/** Above the size of each checkpoint. A larger file is a damage, and nobody reads it into memory. */
const MAX_ANCHOR_BYTES = 64 * 1024;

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

type Keys = { readonly author: TrustedKey; readonly signer: NoteSigner; readonly verifier: Vkey };

/** What the anchor says about the log, in the words of a verdict of the kernel. */
export type ProvAnchorVerdict =
    | {
          readonly state: "pass";
          /** The log can be larger. A rollback to a size from `anchorSize` to `logSize` does not show. */
          readonly anchorSize: number;
          readonly logSize: number;
      }
    | {
          readonly state: "not checked";
          readonly reason: "UNANCHORED";
          /** `damaged`: no later read can use the file. `unread`: it can hold a checkpoint that nobody could read or test. */
          readonly file: "absent" | "damaged" | "unread";
          readonly logSize: number;
          readonly message: string;
          readonly cause?: unknown;
      }
    | {
          /** Also for two trees of one size: only a verification that has the two notes can say `fork`. */
          readonly state: "conflict";
          readonly reason: "ANCHOR_NOT_IN_LOG";
          readonly anchorSize: number;
          readonly logSize: number;
          readonly message: string;
      };

type Plan = {
    /** The newest checkpoint before the append. */
    readonly checkpoint: ProvLogCheckpoint | null;
    readonly salt: Uint8Array;
    readonly leaves: NewProvLogLeaf[];
    readonly hashes: Map<number, Hash>;
    readonly root: Hash;
};

/** The parts of an event that the log has, or that an earlier entry of the request brings. */
type KnownEvent = { readonly parts: number; readonly contents: Map<number, string> };

export function createProvLogStore(loadKeypair: () => Promise<Result<ImportedKeypair, ProvSigningError>>): ProvLogStore {
    // The size keeps the log correct without this queue, but then each append signs again for each one that commits first.
    const appends = new PQueue({ concurrency: 1 });
    let failureReported = false;
    /** What the log of the CLI says about the anchor already. */
    const reported = new Set<string>();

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

    /** The recorder tries again and again, thus a text about the anchor comes one time until an anchor is good again. */
    function reportAnchor(level: "warn" | "error", message: string, cause?: unknown): void {
        if (!reported.has(message)) logger[level]({ err: cause }, message);
        reported.add(message);
    }

    /**
     * Puts `newest`, a checkpoint that is on the disk, into the anchor. `seen` is the verdict from before the append. A failure is a
     * WARN: the log has the entries, and the next append tries again.
     */
    async function moveAnchor(log: ProvLog, verifier: Vkey, newest: ProvLogCheckpoint, seen: ProvAnchorVerdict): Promise<void> {
        const op = "moveAnchor";
        if (seen.state === "pass" && seen.anchorSize >= newest.treeSize) {
            reported.clear();
            return;
        }
        const path = anchorPathOf(log.origin);
        // Each append that another process ends between the comparison and the rename goes away from the anchor. Thus the slow
        // flush comes before the two.
        const temporary = `${path}.${randomUUIDv7()}.tmp`;
        const written = mkdirResult(dirname(path), op)
            .andThen(() => writeFileResult(temporary, newest.note, op, { mode: 0o600 }))
            .andThen(() => syncFileResult(temporary, op));
        const moved = written.isOk() ? await replaceAnchor(log, verifier, newest.treeSize, temporary) : err(written.error);
        const removed = rmResult(temporary, op);
        moved
            .andThen(() => removed)
            .match(
                () => undefined,
                ({ cause }) => {
                    reportAnchor("warn", `${path} did not take the newest checkpoint of the provenance log. The next entry tries again.`, cause);
                },
            );
    }

    /** Compares the anchor again, because another process can move it at each time, and renames `temporary` to it when the anchor is older. */
    async function replaceAnchor(log: ProvLog, verifier: Vkey, treeSize: number, temporary: string): Promise<Result<void, { cause: unknown }>> {
        const op = "replaceAnchor";
        const path = anchorPathOf(log.origin);
        const checked = await anchorOf(log, [verifier]);
        if (checked.isErr()) return err(checked.error);
        const verdict = checked.value;
        if (verdict.state === "conflict") {
            reportAnchor("error", verdict.message);
            return ok(undefined);
        }
        if (verdict.state === "not checked" && verdict.file !== "absent") reportAnchor("warn", verdict.message, verdict.cause);
        // Nobody writes over a checkpoint that nobody read: it can be evidence.
        if (verdict.state === "not checked" && verdict.file === "unread") return ok(undefined);
        const isNewer = verdict.state === "pass" && verdict.anchorSize >= treeSize;
        const isDamaged = verdict.state === "not checked" && verdict.file === "damaged";
        const cleared: Result<void, FsError> = isDamaged ? renameResult(path, `${path}.damaged`, op) : ok(undefined);
        return cleared
            .andThen(() => (isNewer ? ok(undefined) : renameResult(temporary, path, op)))
            .map(() => {
                reported.clear();
            });
    }

    async function keysOf(origin: string): Promise<Result<Keys, ProvLogRetry>> {
        const pair = await loadKeypair();
        if (pair.isErr()) return err(retry(`the key of the provenance log failed: ${pair.error.type}`, pair.error));
        const author = await createKeypairSigner(pair.value)
            .exportPublicKeyJwk()
            .andThen((jwk) => trustedKey(jwk ?? {}));
        if (author.isErr()) return err(retry(`the key of the provenance log failed: ${author.error.type}`, author.error));
        return ok({ author: author.value, signer: await ed25519Signer(origin, pair.value), verifier: await verifierOf(origin, pair.value.publicKey) });
    }

    async function append(analysisId: string, envelopes: readonly string[]): Promise<Result<void, ProvLogError>> {
        const open = getOpenProvLog();
        if (open.isErr()) return err(databaseFailed(open.error));
        const log = open.value;
        if (log === null) return err(retry("the database has no provenance log. The first request for the origin makes it"));
        const { origin } = log;
        const keys = await keysOf(origin);
        if (keys.isErr()) return err(keys.error);
        const { author, signer, verifier } = keys.value;
        const entries = await ResultAsync.combine(
            envelopes.map((envelope, at) =>
                openStatement(utf8.encode(envelope), [author])
                    .mapErr((error) => failureOf(error, at))
                    .andThen((statement) => entryOf(statement, envelope, { origin, analysisId }, at)),
            ),
        );
        if (entries.isErr()) return err(entries.error);
        for (let tries = 0; tries < MAX_TRIES; tries++) {
            // Before each signature: a checkpoint of a second tree must not exist.
            const checked = await anchorOf(log, [verifier]);
            if (checked.isErr()) return err(checked.error);
            const verdict = checked.value;
            if (verdict.state === "conflict") {
                reportAnchor("error", verdict.message);
                return err(retry(verdict.message));
            }
            const isNew = verdict.state === "not checked" && verdict.file === "absent" && verdict.logSize === 0;
            if (verdict.state === "not checked" && !isNew) reportAnchor("warn", verdict.message, verdict.cause);
            const planned = planAppend(log, analysisId, entries.value);
            // The recorder never sends a refused entry again, and the stored entry of the refusal can be one whose flush failed.
            if (planned.isErr()) return planned.error.type === "refused" ? flush().andThen(() => err(planned.error)) : err(planned.error);
            if (planned.value === null) continue;
            const { root, checkpoint, ...plan } = planned.value;
            let newest = checkpoint;
            if (plan.leaves.length > 0) {
                const size = checkpoint?.treeSize ?? 0;
                const treeSize = size + plan.leaves.length;
                const note = await signNote(checkpointText(origin, treeSize, root), [signer]);
                const written = appendProvLog({ ...plan, size, logId: log.id, subject: subjectOf(analysisId), note });
                if (written.isErr()) return err(writeFailed(written.error));
                if (written.value === "no-analysis") return err(noAnalysis());
                if (written.value === "moved") continue;
                newest = { treeSize, note };
            }
            // Also for a request with no new leaf: the append that wrote its entries can be the one whose flush failed.
            const flushed = flush();
            // An anchor ahead of its log stops the log for all time. Thus it moves after the flush, and only to a checkpoint from before it.
            if (flushed.isOk() && newest !== null) await moveAnchor(log, verifier, newest, verdict);
            return flushed;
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

const verifierOf = async (origin: string, publicKey: CryptoKey): Promise<Vkey> => vkey(origin, new Uint8Array(await crypto.subtle.exportKey("raw", publicKey)));

const anchorPathOf = (origin: string): string => join(env.provAnchorDir, `${sha256Of(origin)}.txt`);

/** What the anchor says about the log now, for a verification. It changes neither of the two. `null`: the person has no key. */
export function checkProvAnchor(publicKey: CryptoKey | null): ResultAsync<ProvAnchorVerdict, ProvLogRetry> {
    return getOpenProvLog()
        .mapErr(databaseFailed)
        .asyncAndThen((log) => {
            if (log === null) return okAsync(unanchored("absent", 0, "The database has no provenance log."));
            return ResultAsync.fromPromise(publicKey === null ? Promise.resolve([]) : verifierOf(log.origin, publicKey).then((key) => [key]), (cause) =>
                retry("the key of the provenance log failed", cause),
            ).andThen((keys) => new ResultAsync(anchorOf(log, keys)));
        });
}

const unanchored = (file: "absent" | "damaged" | "unread", logSize: number, message: string, cause?: unknown): ProvAnchorVerdict => ({
    state: "not checked",
    reason: "UNANCHORED",
    file,
    logSize,
    message,
    cause,
});

/** The one place that compares the log with its anchor. It writes nothing. */
async function anchorOf(log: ProvLog, keys: Vkey[]): Promise<Result<ProvAnchorVerdict, ProvLogRetry>> {
    const op = "anchorOf";
    const path = anchorPathOf(log.origin);
    // The anchor comes before the log. The log only grows, thus an append of another process between the two is no rollback.
    const read = statResult(path, op).andThen((file): Result<string, FsError> => {
        // The read of a pipe waits for all time.
        if (!file.isFile()) return err({ type: "io_failed", op, cause: new Error(`${path} is not a file`) });
        return file.size > MAX_ANCHOR_BYTES ? ok("") : readFileResult(path, op);
    });
    const text = read.unwrapOr("");
    const stored = getProvLogCheckpointAt(log.id, Number(text.split("\n", 2)[1])).andThen((same) =>
        getProvLogCheckpoint(log.id).map((newest) => ({ same, logSize: newest?.treeSize ?? 0 })),
    );
    if (stored.isErr()) return err(databaseFailed(stored.error));
    const { same, logSize } = stored.value;
    if (read.isErr())
        return ok(
            isAbsence(read.error.cause)
                ? unanchored(
                      "absent",
                      logSize,
                      `The provenance log has no anchor ${path}, thus nothing shows if an older copy of the log came back. The next entry makes it.`,
                  )
                : unanchored(
                      "unread",
                      logSize,
                      `${path} cannot be read, thus nothing shows if an older copy of the provenance log came back. Correct its permissions, or move it away.`,
                      read.error.cause,
                  ),
        );
    // The comparison covers each byte of the file, thus no signature is necessary, and a new key changes nothing.
    if (same?.note === text) return ok({ state: "pass", anchorSize: same.treeSize, logSize });
    try {
        const { size: anchorSize, root } = await openCheckpoint(text, keys);
        // The log has this tree, and the text has one more signature, for example of a witness.
        if (same?.note.startsWith(`${checkpointText(log.origin, anchorSize, root)}\n`)) return ok({ state: "pass", anchorSize, logSize });
        const message =
            `The provenance log in ${env.dbPath} (${String(logSize)} entries) does not contain its own checkpoint of ${String(anchorSize)} entries in ${path}. ` +
            "An older copy of the database came back, two data folders have copies of one database, or the database is damaged. " +
            "New provenance waits and is not lost. Put the newer database back.";
        return ok({ state: "conflict", reason: "ANCHOR_NOT_IN_LOG", anchorSize, logSize, message });
    } catch (cause) {
        return ok(
            cause instanceof TlogError && keys.length > 0
                ? unanchored(
                      "damaged",
                      logSize,
                      `${path} is damaged, or another key signed it. The next entry moves it to ${path}.damaged and makes a new one.`,
                      cause,
                  )
                : unanchored("unread", logSize, `${path} cannot be tested, thus nothing shows if an older copy of the provenance log came back.`, cause),
        );
    }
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
            if (subject?.head && subject.head.leafIndex >= (checkpoint?.treeSize ?? 0)) return ok(null);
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
                        : leavesOf(log, entries, { checkpoint, subjectKey, head, known }).map((made) => ({ ...made, checkpoint, salt })),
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
