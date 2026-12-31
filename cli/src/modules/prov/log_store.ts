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
    signHeadClaim,
    signStatement,
    trustedKey,
    type EnvelopeError,
    type ProvPublicKeyJwk,
    type ProvSigner,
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
    formatTlogProof,
    formatVkey,
    leafHash,
    openCheckpoint,
    proveInclusion,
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
import { appendProvLog, deleteAnalysis, openProvLog, writeProvLogDocument, type ExpectedProvenance, type NewProvLogLeaf } from "../../db/primary_mutation.ts";
import {
    getAnalysis,
    getOpenProvLog,
    getProvLogCheckpoint,
    getProvLogCheckpointAt,
    getProvLogSubject,
    getProvenanceVersion,
    listProvLogHashes,
    listProvLogLeaves,
    listProvLogParts,
    type ProvLog,
    type ProvLogCheckpoint,
    type ProvLogPart,
    type ProvLogSubject,
} from "../../db/primary_query.ts";
import { flushCommits } from "../../db/util.ts";
import { messageOf } from "../../lib/cause.ts";
import { env } from "../../lib/env.ts";
import { isAbsence, mkdirResult, readFileResult, renameResult, rmResult, statResult, syncFileResult, writeFileResult, type FsError } from "../../lib/fs.ts";
import { sha256Of } from "../../lib/hash.ts";
import { getLogger } from "../../lib/log.ts";
import { present } from "../../lib/present.ts";
import { isProvenanceStored } from "./prov.ts";
import { damagedKeyMessage, loadOrGenerateKeypair, type ImportedKeypair } from "./signing.ts";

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

type Sealed = { readonly envelope: string; readonly nonce: Uint8Array<ArrayBuffer>; readonly commitment: string };
type Entry = Identity & Sealed;
/** The record of an erase. It has no event, thus no other entry can be the same one. */
type Redact = Sealed & { readonly kind: "redact"; readonly event: null; readonly expected: ExpectedProvenance };

type Keys = {
    readonly author: TrustedKey;
    readonly publicKey: ProvPublicKeyJwk;
    readonly entrySigner: ProvSigner;
    readonly signer: NoteSigner;
    readonly verifier: Vkey;
};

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

/** The end of one try. `moved`: another process changed the log first. `unflushed`: the commit is good, and a loss of power can take it back. */
type Attempt = "settled" | "moved" | { readonly unflushed: ProvLogRetry };

/** The parts of an event that the log has, or that an earlier entry of the request brings. */
type KnownEvent = { readonly parts: number; readonly contents: Map<number, string> };

/**
 * The end of a delete. `absent`: the database has nothing of the analysis. `unflushed`: the analysis is deleted, and a loss of
 * power can bring it back, for the reason in the text.
 */
export type AnalysisDelete = "deleted" | "absent" | { readonly unflushed: string };

/** What an export of the history of an analysis has. The delete refuses when the database has something newer. */
export type ExportedHistory = {
    /** The leaf hash of the newest entry, or `null` when the log had no entry of the analysis. */
    readonly exportedHead: string | null;
    /** The chain hash of the document from before the log, or `null` when no signed one was there. */
    readonly chainHash: string | null;
};

/** What a caller did with the history of an analysis before its delete. `given-up`: the person deletes the history too. */
export type HistoryExport = ExportedHistory | "given-up";

/** The delete of an analysis, which is an append of the log when the log has its entries. */
export type AnalysisEraser = {
    /**
     * Whether the log takes the erase of the analysis now: it does the full delete and takes it back. The steps of a delete before its last
     * one cannot go back, thus a caller asks before the first one. An analysis with nothing in the log needs no key. For another
     * one, it makes the key when the person has none.
     */
    readonly checkErase: (analysisId: string) => ResultAsync<void, ProvLogError>;
    /**
     * Deletes the analysis and each row that hangs on it. The entries of an analysis with a history in the log go away with a signed
     * `redact`, in the same transaction. An entry, a document, or a record in memory that is newer than the export refuses the delete.
     */
    readonly deleteAnalysis: (analysisId: string, history: HistoryExport) => ResultAsync<AnalysisDelete, ProvLogError>;
};

/** The proof of the newest leaf of an analysis: the small files of its bundle, all for one tree. */
export type HistoryProof = {
    /** The key that signed the checkpoint and the head claim. */
    readonly publicKey: ProvPublicKeyJwk;
    /** The text of the key for other tools. */
    readonly verifierKey: string;
    readonly checkpoint: string;
    readonly inclusion: string;
    readonly headClaim: string;
    readonly subject: { readonly salt: string; readonly subjectId: string };
    readonly head: { readonly subjectSeq: number; readonly leafHash: string };
};

/** What the writer of a bundle takes from the log. */
export type HistoryProver = {
    /** The proof of the newest leaf, or `null` for an analysis with no entry, which needs no key. It changes neither the log nor the anchor. */
    readonly proveHistory: (analysisId: string) => ResultAsync<HistoryProof | null, ProvLogError>;
};

/** The text of an error of the {@link AnalysisEraser} for the person, with its period. */
export function eraseReason(error: ProvLogError): string {
    const text = error.type === "retry" ? messageOf(error.cause) : error.reason;
    return text.endsWith(".") ? text : `${text}.`;
}

const NEWER_THAN_EXPORT = new Error("a record of the analysis came after its export, thus the export does not have it.");
const newerThanExport = (): ProvLogRetry => ({ type: "retry", cause: NEWER_THAN_EXPORT });

/**
 * Whether a delete stopped because the export is not the newest history. This is proof that the delete wrote nothing. Another error is no
 * proof: a commit that failed can still be on the disk after a loss of power.
 */
export const isNewerThanExport = (error: ProvLogError): boolean => error.type === "retry" && error.cause === NEWER_THAN_EXPORT;

export function createProvLogStore(loadKeypair: () => Promise<Result<ImportedKeypair, ProvSigningError>>): ProvLogStore & AnalysisEraser & HistoryProver {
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
        if (pair.isErr())
            return err(
                retry(
                    pair.error.type === "keypair_corrupt" ? damagedKeyMessage(pair.error) : `the key of the provenance log failed: ${pair.error.type}`,
                    pair.error,
                ),
            );
        const entrySigner = createKeypairSigner(pair.value);
        const publicKey = await entrySigner.exportPublicKeyJwk();
        if (publicKey.isErr()) return err(retry(`the key of the provenance log failed: ${publicKey.error.type}`, publicKey.error));
        const author = await trustedKey(publicKey.value ?? {});
        if (author.isErr()) return err(retry(`the key of the provenance log failed: ${author.error.type}`, author.error));
        return ok({
            author: author.value,
            publicKey: present(publicKey.value, "the public key that `trustedKey` accepted"),
            entrySigner,
            signer: await ed25519Signer(origin, pair.value),
            verifier: await verifierOf(origin, pair.value.publicKey),
        });
    }

    async function append(analysisId: string, envelopes: readonly string[]): Promise<Result<void, ProvLogError>> {
        const open = getOpenProvLog();
        if (open.isErr()) return err(databaseFailed(open.error));
        const log = open.value;
        if (log === null) return err(retry("the database has no provenance log. The first request for the origin makes it"));
        const { origin } = log;
        const keys = await keysOf(origin);
        if (keys.isErr()) return err(keys.error);
        const { author } = keys.value;
        const entries = await ResultAsync.combine(
            envelopes.map((envelope, at) =>
                openStatement(utf8.encode(envelope), [author])
                    .mapErr((error) => failureOf(error, at))
                    .andThen((statement) => entryOf(statement, envelope, { origin, analysisId }, at)),
            ),
        );
        if (entries.isErr()) return err(entries.error);
        return untilSettled(async () => {
            const attempt = await tryAppend(log, keys.value, analysisId, () => Promise.resolve(planAppend(log, analysisId, entries.value)));
            return attempt.andThen((end) => {
                if (end === "moved") return ok(end);
                return end === "settled" ? ok(undefined) : err(end.unflushed);
            });
        });
    }

    /**
     * The one way to an answer that the recorder keeps for all time: a success, or a refusal that a stored entry proves. An anchor ahead of
     * its log stops the log for all time. Thus it moves after the flush, and only to `newest`, a checkpoint from before the flush.
     */
    async function settle(log: ProvLog, verifier: Vkey, newest: ProvLogCheckpoint | null, seen: ProvAnchorVerdict): Promise<Result<void, ProvLogRetry>> {
        const flushed = flush();
        if (flushed.isOk() && newest !== null) await moveAnchor(log, verifier, newest, seen);
        return flushed;
    }

    /** The verdict about the anchor before a signature. A conflict is an error, because a checkpoint of a second tree must not exist. */
    async function anchorBefore(log: ProvLog, verifier: Vkey): Promise<Result<ProvAnchorVerdict, ProvLogRetry>> {
        const checked = await anchorOf(log, [verifier]);
        if (checked.isErr()) return err(checked.error);
        const verdict = checked.value;
        if (verdict.state === "conflict") {
            reportAnchor("error", verdict.message);
            return err(retry(verdict.message));
        }
        const isNew = verdict.state === "not checked" && verdict.file === "absent" && verdict.logSize === 0;
        if (verdict.state === "not checked" && !isNew) reportAnchor("warn", verdict.message, verdict.cause);
        return ok(verdict);
    }

    /**
     * One try to put the leaves of a plan on the log. A trial does each step of it but the commit, and the anchor stays. Thus it finds what
     * the commit finds, but for a disk that takes no page: SQLite writes the pages only at the commit.
     */
    async function tryAppend(
        log: ProvLog,
        { signer, verifier }: Keys,
        analysisId: string,
        plan: () => Promise<Result<Plan | null, ProvLogError>>,
        { isTrial = false }: { isTrial?: boolean } = {},
    ): Promise<Result<Attempt, ProvLogError>> {
        const verdict = await anchorBefore(log, verifier);
        if (verdict.isErr()) return err(verdict.error);
        const planned = await plan();
        if (planned.isErr()) {
            const { error } = planned;
            if (error.type !== "refused") return err(error);
            // The recorder never sends a refused entry again, and the stored entry of the refusal can be one whose flush failed.
            const stored = getProvLogCheckpoint(log.id);
            if (stored.isErr()) return err(databaseFailed(stored.error));
            return (await settle(log, verifier, stored.value, verdict.value)).andThen(() => err(error));
        }
        if (planned.value === null) return ok("moved");
        const { root, checkpoint, ...rows } = planned.value;
        let newest = checkpoint;
        if (rows.leaves.length > 0) {
            const size = checkpoint?.treeSize ?? 0;
            const treeSize = size + rows.leaves.length;
            const note = await signNote(checkpointText(log.origin, treeSize, root), [signer]);
            const redact = rows.leaves.find((leaf) => leaf.kind === "redact");
            if (redact !== undefined && isNewerInMemory(analysisId, redact.expected)) return err(newerThanExport());
            const written = appendProvLog({ ...rows, size, logId: log.id, subject: subjectOf(analysisId), note }, { isTrial });
            if (written.isErr()) return err(writeFailed(written.error));
            switch (written.value) {
                case "no-analysis":
                    return err(noAnalysis());
                case "moved":
                    return ok("moved");
                case "changed":
                    return err(newerThanExport());
                case "appended":
                    newest = { treeSize, note };
                    break;
                default: {
                    const unhandled: never = written.value;
                    throw new Error(`unhandled: ${JSON.stringify(unhandled)}`);
                }
            }
        }
        if (isTrial) return flush().map(() => "settled");
        // Also for a request with no new leaf: the append that wrote its entries can be the one whose flush failed.
        const settled = await settle(log, verifier, newest, verdict.value);
        return ok(settled.isErr() ? { unflushed: settled.error } : "settled");
    }

    /** The proof of the newest leaf of an analysis. It makes the checks of an append before it signs, because its notes are evidence too. */
    function prove(analysisId: string): Promise<Result<HistoryProof | null, ProvLogError>> {
        return untilSettled(async (): Promise<Result<HistoryProof | null | "moved", ProvLogError>> => {
            const found = historyOf(analysisId);
            if (found.isErr()) return err(found.error);
            const log = found.value;
            if (log === null) return ok(null);
            const keys = await keysOf(log.origin);
            if (keys.isErr()) return err(keys.error);
            const { publicKey, entrySigner, signer, verifier } = keys.value;
            const verdict = await anchorBefore(log, verifier);
            if (verdict.isErr()) return err(verdict.error);
            const read = readTree(log, analysisId);
            if (read.isErr()) return err(databaseFailed(read.error));
            const { checkpoint, subject } = read.value;
            if (checkpoint === null || subject === null || isPastTheTree(read.value)) return ok("moved");
            // The proof leaves the database. When a loss of power takes the tree back, another tree of the same size gets a signature.
            const flushed = flush();
            if (flushed.isErr()) return err(flushed.error);
            const { treeSize } = checkpoint;
            return chainOf(analysisId, subject)
                .andThen((chain) => leavesOf(log, [], { ...chain, checkpoint, known: new Map() }).map(({ root }) => ({ ...chain, root })))
                .andThen((made) => withTree(log, new Map(), (hashes) => ok({ ...made, path: proveInclusion(treeSize, made.head.leafIndex, hashes) })))
                .asyncAndThen(({ subjectKey, head, root, path }) => {
                    const { subjectSeq, leafIndex, leafHash: lastHash } = head;
                    const claim = {
                        origin: log.origin,
                        treeSize,
                        rootHash: Buffer.from(root).toString("hex"),
                        subjectKey,
                        subjectSeq,
                        leafIndex,
                        leafHash: lastHash,
                    };
                    // The stored note has the signature of the key that made it. A person has only the key of today.
                    return ResultAsync.fromSafePromise(signNote(checkpointText(log.origin, treeSize, root), [signer])).andThen((note) =>
                        signHeadClaim(entrySigner, claim)
                            .mapErr(({ type }) => retry(`the head claim has no signature: ${type}`))
                            .map((headClaim): HistoryProof => ({
                                publicKey,
                                verifierKey: formatVkey(verifier),
                                checkpoint: note,
                                inclusion: formatTlogProof({ index: leafIndex, proof: path, checkpoint: note }),
                                headClaim,
                                subject: { salt: Buffer.from(subject.salt).toString("hex"), subjectId: subjectOf(analysisId) },
                                head: { subjectSeq, leafHash: lastHash },
                            })),
                    );
                });
        });
    }

    /** The delete of an analysis, or its trial. */
    function erase(analysisId: string, history: HistoryExport, opts: { isTrial: boolean }): Promise<Result<AnalysisDelete, ProvLogError>> {
        return untilSettled(async (): Promise<Result<AnalysisDelete | "moved", ProvLogError>> => {
            const found = historyOf(analysisId);
            if (found.isErr()) return err(found.error);
            if (found.value === null) {
                // The log has no part in this delete.
                if (opts.isTrial) return ok("deleted");
                if (history !== "given-up" && history.exportedHead !== null)
                    return getProvenanceVersion(analysisId)
                        .mapErr(databaseFailed)
                        .andThen((row) =>
                            row === null ? ok("absent" as const) : err(retry("the provenance log does not have the exported entry of the analysis now")),
                        );
                const expected = expectedOf(history);
                if (isNewerInMemory(analysisId, expected)) return err(newerThanExport());
                const deleted = deleteAnalysis(analysisId, expected);
                if (deleted.isOk()) return deleted.value === "changed" ? err(newerThanExport()) : ok(deleted.value);
                // The first entry of the analysis came after the look.
                if (deleted.error.type === "constraint_violation" && deleted.error.constraint === "foreign_key") return ok("moved");
                return err(databaseFailed(deleted.error));
            }
            const log = found.value;
            const keys = await keysOf(log.origin);
            if (keys.isErr()) return err(keys.error);
            const attempt = await tryAppend(log, keys.value, analysisId, () => planErase(log, analysisId, history, keys.value.entrySigner), opts);
            return attempt.map((end) => {
                if (end === "moved") return end;
                return end === "settled" ? "deleted" : { unflushed: eraseReason(end.unflushed) };
            });
        });
    }

    /** Runs one after the other. WebCrypto throws for a key that it cannot use. */
    const inTurn = <T>(run: () => Promise<Result<T, ProvLogError>>): ResultAsync<T, ProvLogError> =>
        ResultAsync.fromPromise(appends.add(run), (cause): ProvLogError => retry("the append to the provenance log failed", cause)).andThen((done) => done);

    return {
        originOf: () =>
            // An origin names one tree, thus it is random: no other database has it.
            getOpenProvLog()
                .andThen((log) => (log === null ? openProvLog(`inflexa.ai/prov/install/${Buffer.from(random32()).toString("hex")}`) : ok(log)))
                .mapErr(databaseFailed)
                .map(({ origin }) => origin)
                .asyncAndThen((origin) => okAsync(origin)),
        append: (analysisId, envelopes) => inTurn(() => append(analysisId, envelopes)),
        checkErase: (analysisId) => inTurn(() => erase(analysisId, "given-up", { isTrial: true })).map(() => undefined),
        deleteAnalysis: (analysisId, history) => inTurn(() => erase(analysisId, history, { isTrial: false })),
        proveHistory: (analysisId) => inTurn(() => prove(analysisId)),
        read: (analysisId, afterSeq) =>
            getOpenProvLog()
                .andThen((log) => (log === null ? ok({ leaves: [], headSeq: -1 }) : listProvLogLeaves(log.id, subjectOf(analysisId), afterSeq, PAGE_BYTES)))
                // The row comes after the page. An erase between the two gives an empty page, and the page looks like a full history.
                .andThen((page) => getAnalysis(analysisId).map((analysis) => ({ ...page, analysis })))
                .mapErr(databaseFailed)
                .andThen(({ analysis, ...page }) => (analysis === null ? err(noAnalysis()) : ok(page)))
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
                          .mapErr(writeFailed)
                          .andThen((answer) => (answer === "no-analysis" ? err(noAnalysis()) : ok(undefined)))
                    : err(retry(`the document of a snapshot has the digest ${digest}, and not ${sha256}`));
            return written.asyncAndThen(() => okAsync(undefined));
        },
    };
}

/** The one store of this process: the queue of its appends is in it. */
export const provLog = createProvLogStore(loadOrGenerateKeypair);

/** Runs `attempt` again each time that another process changed the log first. */
async function untilSettled<T>(attempt: () => Promise<Result<T | "moved", ProvLogError>>): Promise<Result<T, ProvLogError>> {
    for (let tries = 0; tries < MAX_TRIES; tries++) {
        const done = await attempt();
        if (done.isErr()) return err(done.error);
        if (done.value !== "moved") return ok(done.value);
    }
    return err(retry(`another process appended before each of ${String(MAX_TRIES)} tries, or the newest checkpoint of the log is gone`));
}

/** The open log when the analysis has entries in it, and else `null`. */
const historyOf = (analysisId: string): Result<ProvLog | null, ProvLogRetry> =>
    getOpenProvLog()
        .andThen((log) => (log === null ? ok(null) : getProvLogSubject(log.id, subjectOf(analysisId)).map((subject) => (subject === null ? null : log))))
        .mapErr(databaseFailed);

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
            "New provenance waits and is not lost. Put the newer database back. To go on with this copy, move the anchor file away.";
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
    return identityOf(statement, target)
        .mapErr((defect): ProvLogError =>
            defect === "kind" ? { type: "refused", entry: at, reason: "bad-entry" } : retry(`the entry ${String(at)} names another log or another analysis`),
        )
        .andThen((identity) => seal(envelope).map((sealed) => ({ ...identity, ...sealed })));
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

/** What an append reads first. The checkpoint comes before the subject: the commit refuses a plan with an old size. */
const readTree = (log: ProvLog, analysisId: string): Result<{ checkpoint: ProvLogCheckpoint | null; subject: ProvLogSubject | null }, DbError> =>
    getProvLogCheckpoint(log.id).andThen((checkpoint) => getProvLogSubject(log.id, subjectOf(analysisId)).map((subject) => ({ checkpoint, subject })));

/** Whether another process appended to the analysis between the two reads of `readTree`. */
const isPastTheTree = ({ checkpoint, subject }: { checkpoint: ProvLogCheckpoint | null; subject: ProvLogSubject | null }): boolean =>
    subject?.head ? subject.head.leafIndex >= (checkpoint?.treeSize ?? 0) : false;

/** The new leaves of the entries on the tree of this moment, and the root after them. It writes nothing. `null`: the tree grew during the reads. */
function planAppend(log: ProvLog, analysisId: string, entries: readonly Entry[]): Result<Plan | null, ProvLogError> {
    return readTree(log, analysisId)
        .andThen((tree) => (tree.subject === null ? ok([]) : listProvLogParts(tree.subject.id, entries)).map((stored) => ({ ...tree, stored })))
        .mapErr((error): ProvLogError => databaseFailed(error))
        .andThen(({ checkpoint, subject, stored }): Result<Plan | null, ProvLogError> => {
            if (isPastTheTree({ checkpoint, subject })) return ok(null);
            const known = new Map<string, KnownEvent>();
            for (const row of stored) {
                const identity = storedIdentityOf(row, { origin: log.origin, analysisId });
                if (identity.isErr()) return err(identity.error);
                const { event, part, parts, content } = identity.value;
                const { contents } = known.get(event) ?? { contents: new Map<number, string>() };
                known.set(event, { parts, contents: contents.set(part, content) });
            }
            const salt = subject?.salt ?? random32();
            const chain: Result<Chain, ProvLogRetry> =
                subject === null
                    ? computeSubjectKey(salt, subjectOf(analysisId))
                          .map((subjectKey) => ({ subjectKey, head: null }))
                          .mapErr(({ type }) => retry(`the analysis has no subject key: ${type}`))
                    : chainOf(analysisId, subject);
            return chain.andThen(({ subjectKey, head }) =>
                leavesOf(log, entries, { checkpoint, subjectKey, head, known }).map((made) => ({ ...made, checkpoint, salt })),
            );
        });
}

const expectedOf = (history: HistoryExport): ExpectedProvenance => (history === "given-up" ? "any" : history);

/**
 * Whether the recorder holds a record of the analysis that is in no table. No comparison of the database finds it, and with the row gone
 * nothing takes it. A record can come during each `await`, thus a caller asks in the same step as its commit.
 */
const isNewerInMemory = (analysisId: string, expected: ExpectedProvenance): boolean => expected !== "any" && !isProvenanceStored(analysisId);

/** The `redact` that ends the chain of the analysis, on the tree of this moment. It writes nothing. `null`: another process changed the log. */
async function planErase(log: ProvLog, analysisId: string, history: HistoryExport, signer: ProvSigner): Promise<Result<Plan | null, ProvLogError>> {
    const read = readTree(log, analysisId);
    if (read.isErr()) return err(databaseFailed(read.error));
    const { checkpoint, subject } = read.value;
    if (subject === null || isPastTheTree(read.value)) return ok(null);
    return chainOf(analysisId, subject)
        .andThen((chain) => (history === "given-up" || history.exportedHead === chain.head.leafHash ? ok(chain) : err(newerThanExport())))
        .asyncAndThen(({ subjectKey, head }) =>
            signStatement(signer, {
                kind: "redact",
                predicate: { origin: log.origin, subjectKey, throughSeq: head.subjectSeq, throughLeafHash: head.leafHash, reason: "analysis-deleted" },
            })
                .mapErr(({ type }): ProvLogError => retry(`the record of the erase has no signature: ${type}`))
                .andThen((envelope) => seal(envelope))
                .andThen((sealed) =>
                    leavesOf(log, [{ ...sealed, kind: "redact", event: null, expected: expectedOf(history) }], {
                        checkpoint,
                        subjectKey,
                        head,
                        known: new Map(),
                    }),
                ),
        )
        .map((made) => ({ ...made, checkpoint, salt: subject.salt }));
}

/** The nonce and the commitment of a new entry. */
function seal(envelope: string): Result<Sealed, ProvLogRetry> {
    const nonce = random32();
    return computeCommitment(nonce, utf8.encode(envelope))
        .map((commitment) => ({ envelope, nonce, commitment }))
        .mapErr(({ type }) => retry(`an entry has no commitment: ${type}`));
}

/** Where the next leaf of an analysis goes. `head` is `null` for its first one. */
type Chain<Head extends SubjectHead | null = SubjectHead | null> = { readonly subjectKey: string; readonly head: Head };

/** The chain of a stored subject. `leavesOf` proves its newest leaf with the tree, and that leaf has the key that the salt must give. */
function chainOf(analysisId: string, { salt, head }: ProvLogSubject): Result<Chain<SubjectHead>, ProvLogRetry> {
    return computeSubjectKey(salt, subjectOf(analysisId))
        .mapErr(({ type }) => retry(`the subject of the analysis in the provenance log is damaged: ${type}`))
        .andThen((subjectKey) => {
            if (head?.subjectKey !== subjectKey)
                return err(retry("the subject of the analysis in the provenance log is damaged: its salt does not give the key of its newest leaf"));
            const { leafIndex, ...record } = head;
            return formatLeafRecord(record)
                .mapErr(({ type }) => retry(`the last leaf of the analysis in the provenance log is damaged: ${type}`))
                .map((text) => ({ subjectKey, head: { kind: record.kind, subjectSeq: record.subjectSeq, leafIndex, leafHash: leafRecordHash(text) } }));
        });
}

function leavesOf(
    log: ProvLog,
    entries: readonly (Entry | Redact)[],
    tree: Chain & { checkpoint: ProvLogCheckpoint | null; known: Map<string, KnownEvent> },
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
        for (const [at, entry] of entries.entries()) {
            const { kind, envelope, nonce, commitment } = entry;
            let columns: Pick<NewProvLogLeaf, "event" | "part" | "parts"> = { event: null, part: null, parts: null };
            if (entry.event !== null) {
                const { event, part, parts, content } = entry;
                const same = known.get(event) ?? { parts, contents: new Map<number, string>() };
                const stored = same.contents.get(part);
                if (stored === content) continue;
                if (stored !== undefined || same.parts !== parts) return err({ type: "refused", entry: at, reason: "replay-differs" });
                known.set(event, same);
                same.contents.set(part, content);
                columns = { event, part, parts };
            }
            const leafIndex = size + leaves.length;
            const before = head;
            const record = nextLeafRecord(before, { kind, subjectKey, commitment });
            const made = formatLeafRecord(record).andThen((text) => advanceHead(before, leafIndex, text).map((next) => ({ text, next })));
            if (made.isErr()) return err(retry(`no leaf can come after the last leaf of the analysis: ${made.error.type}`));
            const { text, next } = made.value;
            head = next;
            const row = { ...record, leafIndex, ...columns, envelope, nonce };
            leaves.push(entry.kind === "redact" ? { ...row, kind: entry.kind, expected: entry.expected } : { ...row, kind: entry.kind });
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
