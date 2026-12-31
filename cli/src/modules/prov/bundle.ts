import type { Stats } from "node:fs";
import { lstat, readdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";

import type { ProvLogStore } from "@inflexa-ai/harness";
import {
    BUNDLE_LIMITS,
    parseLeafRecord,
    parseTrustFile,
    readStatement,
    verifyBundle,
    type BundleVerdict,
    type ProvSigningError,
} from "@inflexa-ai/prov-kernel";
import { canonicalText } from "@inflexa-ai/prov-kernel/canonical";
import { parseEnvelope } from "@inflexa-ai/prov-kernel/dsse";
import { randomUUIDv7 } from "bun";
import { err, ok, okAsync, Result, ResultAsync, safeTry } from "neverthrow";
import { z } from "zod";

import type { DeleteExportFormat, DeleteExportOutcome } from "../../api/analyses.ts";
import type { DbError } from "../../db/errors.ts";
import { getAnalysis, getProvenanceVersion, getProvLogDocument } from "../../db/primary_query.ts";
import { messageOf } from "../../lib/cause.ts";
import { env } from "../../lib/env.ts";
import {
    freePathAsync,
    isAbsence,
    mkdirNewAsync,
    mkdirResultAsync,
    renameResultAsync,
    rmdirIfEmptyAsync,
    rmResultAsync,
    syncFolderResult,
    unlinkResultAsync,
    writeFileDurableResultAsync,
    type FsError,
} from "../../lib/fs.ts";
import { sha256Of } from "../../lib/hash.ts";
import { getLogger } from "../../lib/log.ts";
import { present } from "../../lib/present.ts";
import type { Analysis } from "../../types/analysis.ts";
import { exportAnalysisProvenance, type ExportProvenanceError } from "./export.ts";
import { eraseReason, provLog, type ExportedHistory, type HistoryProof, type HistoryProver } from "./log_store.ts";
import { flushProvenanceAsync, isProvenanceStored } from "./prov.ts";
import { damagedKeyMessage, loadPublicKey } from "./signing.ts";

/**
 * What stays of the history of an analysis after its delete. The erase of the provenance log takes the entries away for all time,
 * thus a delete that keeps the files writes them to a bundle first. `prov-kernel/vectors/README.md`, "The bundle", is the format.
 */

const MANIFEST = '{"format":"inflexa.ai/prov/bundle/v1"}';

/** The maximum of a history file in the format of a bundle. */
const HISTORY_FILE_BYTES = 4 * 1024 * 1024;

/** The maximum of the document in the format of a bundle. */
const DOCUMENT_BYTES = 256 * 1024 * 1024;

const DOCUMENT = "document.prov.json";
const GAPS = "gaps.txt";
const LEGACY_DOCUMENT = "provenance.json";
const LEGACY_FILES: readonly string[] = [LEGACY_DOCUMENT, `${LEGACY_DOCUMENT}.sig.json`];
/** What follows {@link exportName} in the two files that an older CLI wrote for a lost folder. */
const OLDER_EXPORT_SUFFIXES: readonly string[] = [".json", ".json.sig.json"];

const op = "keepHistory";
const logger = getLogger("prov:bundle");

/** What a delete that keeps the files did with the history, before its first step that cannot go back. */
export type KeptHistory = {
    readonly outcome: DeleteExportOutcome;
    /** The folder of the history when no workspace folder holds it. */
    readonly path?: string;
} & ExportedHistory;

/** The history is not on the disk, thus nothing can go away. `reason` is for the person. */
export type KeepHistoryError = { readonly type: "history_not_kept"; readonly reason: string };

/** The workspace folder that takes the history of a delete, or `null` when no folder can hold it. The history then goes to the data folder. */
export type HistoryPlace = {
    readonly workspace: string;
    /** The export of the document from before the log, for an analysis with no entry in the log. */
    readonly format: DeleteExportFormat;
} | null;

/** What a bundle reads of the log. */
type History = Pick<ProvLogStore, "read"> & HistoryProver;

const notKept = (reason: string): KeepHistoryError => ({ type: "history_not_kept", reason });
const diskRefused = ({ cause }: FsError): KeepHistoryError => notKept(`The disk did not take it: ${messageOf(cause)}.`);
const databaseRefused = (error: DbError): KeepHistoryError => notKept(`The database did not give it: ${messageOf(error.cause)}.`);

/** The folder of the history of each deleted analysis that had no folder of its own. */
export const deletedAnalysesDir = (): string => join(env.dataDir, "deleted-analyses");

/** The name of the exports of an analysis in {@link deletedAnalysesDir}. A file name has a limit of 255 bytes, and a slug can be almost that long. */
const exportName = ({ slug, id }: Analysis): string => `${slug.slice(0, 80)}-${id}`;

/** What a person gives to `inflexa prov verify-file`, when no workspace folder holds the history: the folder of a bundle, or the old document. */
export const verifiablePath = ({ path, exportedHead }: KeptHistory): string | undefined =>
    path !== undefined && exportedHead === null ? join(path, LEGACY_DOCUMENT) : path;

/**
 * Empties the recorder, and puts the full history of the analysis on the disk. A delete that keeps the files, and a prune, call it
 * before their first step that cannot go back, and the erase of the log compares the {@link ExportedHistory}.
 *
 * `absent`: the database has no row of the analysis, thus it has no history to keep.
 */
export function keepHistory(analysis: Analysis, place: HistoryPlace, log: History = provLog): ResultAsync<KeptHistory | "absent", KeepHistoryError> {
    // Another process can delete the analysis during each step, and the step then fails with a reason of its own.
    return writtenHistory(analysis, place, log).orElse((error) =>
        getAnalysis(analysis.id).match(
            (row): Result<KeptHistory | "absent", KeepHistoryError> => (row === null ? ok("absent") : err(error)),
            () => err(error),
        ),
    );
}

function writtenHistory(analysis: Analysis, place: HistoryPlace, log: History): ResultAsync<KeptHistory, KeepHistoryError> {
    return safeTry<KeptHistory, KeepHistoryError>(async function* () {
        const isFlushed = await flushProvenanceAsync().then(
            () => isProvenanceStored(analysis.id),
            (cause: unknown) => {
                logger.error({ err: cause, analysisId: analysis.id }, "the flush of the provenance failed before a delete");
                return false;
            },
        );
        const proof = yield* log.proveHistory(analysis.id).mapErr((error) => notKept(eraseReason(error)));
        // Before each read of the document: a newer one then has another hash than this, and the erase refuses.
        const version = yield* getProvenanceVersion(analysis.id).mapErr(databaseRefused);
        if (version === null) return err(notKept("The database does not have the analysis now."));
        const exported: ExportedHistory = { exportedHead: proof?.head.leafHash ?? null, chainHash: version.chainHash };
        // With a workspace folder, a client of the API can ask for no export of an analysis with no entry. With no folder, only an
        // analysis with no history gets none.
        const isNone = proof === null && (place === null ? !version.isStored : place.format === "none");
        if (isFlushed && isNone) return ok<KeptHistory>({ outcome: "none", ...exported });
        yield* loadPublicKey().mapErr((error) => notKept(damagedKeyMessage(error)));
        if (!isFlushed) return err(notKept("Its newest records are only in memory, and the database does not take them."));
        if (proof === null && place !== null) {
            const extension = place.format === "prov-n" ? "provn" : "json";
            // No flush of the folder: it stops the event loop. The delete of an analysis with no entry in the log has no flush either.
            const output = join(place.workspace, `provenance.${extension}`);
            yield* exportAnalysisProvenance(analysis, extension, output).mapErr((error) => exportFailed(error, analysis));
            return ok<KeptHistory>({ outcome: "written", ...exported });
        }
        const target =
            place === null
                ? { folder: yield* madeDeletedAnalysesDir(), name: exportName(analysis), hasId: true }
                : { folder: place.workspace, name: "provenance-bundle", hasId: false };
        const { path, written: hasGaps } = yield* writeFolder(target, (made) =>
            proof === null
                ? exportAnalysisProvenance(analysis, "json", join(made, LEGACY_DOCUMENT))
                      .map(() => false)
                      .mapErr((error) => exportFailed(error, analysis))
                : writeBundle(made, analysis, proof, { hasLegacy: version.isStored }, log),
        );
        return ok<KeptHistory>({ outcome: hasGaps ? "written_with_gaps" : "written", path: place === null ? path : undefined, ...exported });
    });
}

/**
 * Removes what {@link keepHistory} made in the data folder, after a stop before the delete of the analysis. The analysis still has its
 * history, and the next try writes it again: without this, each try would add one more copy.
 */
export async function discardHistory({ path }: KeptHistory): Promise<void> {
    if (path !== undefined) await removeMade(path).unwrapOr(undefined);
}

const removeMade = (path: string): ResultAsync<void, never> =>
    rmResultAsync(path, op).orElse(({ cause }) => {
        if (!isAbsence(cause)) logger.warn({ err: cause, path }, "an export of a history that nothing needs stays on the disk");
        return ok(undefined);
    });

const madeDeletedAnalysesDir = (): ResultAsync<string, KeepHistoryError> => {
    const folder = deletedAnalysesDir();
    return mkdirResultAsync(folder, op, 0o700)
        .mapErr(diskRefused)
        .andThen(() => synced(dirname(folder)))
        .map(() => folder);
};

/** The reason of a failed export of the document from before the log. The log of the CLI gets its cause. */
function exportFailed(error: ExportProvenanceError, analysis: Analysis): KeepHistoryError {
    // The JSON of a log line holds an `Error` only as `err` itself, and a nested one is `{}` there.
    const failure = "error" in error ? error.error : error;
    const cause = "cause" in failure ? failure.cause : failure;
    logger.error({ err: cause, analysisId: analysis.id, type: failure.type }, "could not export the provenance of an analysis before its delete");
    if (error.type === "signing") return notKept(signingReason(error.error));
    if (error.type === "serialize")
        return notKept(
            "Its document has a value that this format cannot hold, or it does not read. Try again with a PROV-JSON export, which holds each value.",
        );
    return notKept(`The disk did not take it: ${messageOf(cause)}.`);
}

const signingReason = (error: ProvSigningError): string =>
    error.type === "keypair_corrupt" ? damagedKeyMessage(error) : `The signing key did not sign it: ${error.type}.`;

/** Writes the entries of `folder` to the disk. */
const synced = (folder: string): Result<void, KeepHistoryError> => syncFolderResult(folder, op).mapErr(diskRefused);

/**
 * Makes a folder with the files of `write`: `<name>.<random id>` with `hasId`, else `<name>` or the next free name. The folder has another
 * name until `write` is good and each file is on the disk, thus no reader finds a part of an export under the name of one, and no export
 * takes the place of an older one.
 *
 * A caller that removes the folder later needs `hasId`: another process can remove the folder and make its own at a name that is free.
 */
function writeFolder<T>(
    { folder, name, hasId }: { folder: string; name: string; hasId: boolean },
    write: (made: string) => ResultAsync<T, KeepHistoryError>,
): ResultAsync<{ path: string; written: T }, KeepHistoryError> {
    const own = join(folder, `${name}.${randomUUIDv7()}`);
    let made = `${own}.tmp`;
    return safeTry<{ path: string; written: T }, KeepHistoryError>(async function* () {
        // No folder of an export is made with its parents: a workspace that went away must not come back with only the export in it.
        yield* mkdirNewAsync(made, op).mapErr(diskRefused);
        const written = yield* write(made);
        yield* synced(made);
        const path = hasId ? own : yield* freePathAsync(join(folder, name), op).mapErr(diskRefused);
        yield* renameResultAsync(made, path, op).mapErr(diskRefused);
        made = path;
        yield* synced(folder);
        return ok({ path, written });
    }).orElse((error) => removeMade(made).andThen(() => err(error)));
}

/** Writes the bundle of `proof` into the new folder `made`, and lets the verifier of the kernel read it back. Gives if the history has gaps. */
function writeBundle(
    made: string,
    analysis: Analysis,
    proof: HistoryProof,
    { hasLegacy }: { hasLegacy: boolean },
    log: History,
): ResultAsync<boolean, KeepHistoryError> {
    return writeParts(made, analysis, proof, { hasLegacy }, log)
        .andThen(() => checked(made, proof))
        .andThen((gaps) =>
            gaps === null
                ? ok(false)
                : writeFileDurableResultAsync(join(made, GAPS), gaps, op)
                      .map(() => true)
                      .mapErr(diskRefused),
        );
}

/** The files of the bundle in the new folder `made`, each one flushed. */
function writeParts(
    made: string,
    analysis: Analysis,
    proof: HistoryProof,
    { hasLegacy }: { hasLegacy: boolean },
    log: History,
): ResultAsync<void, KeepHistoryError> {
    const put = (path: string, text: string): ResultAsync<void, KeepHistoryError> =>
        writeFileDurableResultAsync(join(made, path), text, op).mapErr(diskRefused);
    const [history, legacy] = [join(made, "history"), join(made, "legacy")];
    const small = [
        ["manifest.json", MANIFEST],
        ["checkpoint.txt", proof.checkpoint],
        ["policy.txt", `log ${proof.verifierKey}\nquorum none\n`],
        ["subject.json", textOf(proof.subject)],
        ["head.tlog-proof", proof.inclusion],
        ["head.intoto.json", proof.headClaim],
    ] as const;
    return safeTry<undefined, KeepHistoryError>(async function* () {
        yield* mkdirNewAsync(history, op).mapErr(diskRefused);
        for (const [path, text] of small) yield* put(path, text);
        const digest = yield* writeHistory(put, analysis.id, proof.head.subjectSeq, log);
        yield* synced(history);
        if (digest !== null) {
            // Another document is a `conflict` for each verifier, and the history has all that the document has.
            const stored = yield* getProvLogDocument(analysis.id, digest, DOCUMENT_BYTES).mapErr(databaseRefused);
            if (stored !== null && sha256Of(stored) === digest) yield* put(DOCUMENT, stored);
            else logger.warn({ analysisId: analysis.id }, "the bundle has no document, because the stored one is not the one of the newest snapshot");
        }
        if (!hasLegacy) return ok(undefined);
        yield* mkdirNewAsync(legacy, op).mapErr(diskRefused);
        yield* exportAnalysisProvenance(analysis, "json", join(legacy, LEGACY_DOCUMENT)).mapErr((e) => exportFailed(e, analysis));
        yield* synced(legacy);
        return ok(undefined);
    });
}

/** The canonical text of a value that the CLI made. */
const textOf = (value: Parameters<typeof canonicalText>[0]): string => present(canonicalText(value), "the canonical text of a part of a bundle");

/** The name of the history file that starts at the entry `first`. */
const historyFileName = (first: number): string => `${String(first).padStart(12, "0")}.jsonl`;

/** The leaves through `headSeq`. Gives the SHA-256 that the newest `snapshot` names, or `null`. */
function writeHistory(
    put: (path: string, text: string) => ResultAsync<void, KeepHistoryError>,
    analysisId: string,
    headSeq: number,
    log: History,
): ResultAsync<string | null, KeepHistoryError> {
    let [first, next, bytes] = [0, 0, 0];
    let digest: string | null = null;
    let lines: string[] = [];
    const writeFile = (): ResultAsync<void, KeepHistoryError> => {
        const path = `history/${historyFileName(first)}`;
        const text = lines.join("");
        [first, bytes, lines] = [next, 0, []];
        return put(path, text);
    };
    return safeTry<string | null, KeepHistoryError>(async function* () {
        while (next <= headSeq) {
            const { leaves } = yield* log.read(analysisId, next - 1).mapErr((error) => notKept(eraseReason(error)));
            if (leaves.length === 0) return err(notKept(`The provenance log does not have the entry ${String(next)} of the analysis.`));
            for (const { leaf, leafIndex, envelope, nonce } of leaves.slice(0, headSeq - next + 1)) {
                const line = `${textOf({ leaf, leafIndex, subjectSeq: next, envelope, nonce })}\n`;
                const length = Buffer.byteLength(line);
                if (lines.length > 0 && bytes + length > HISTORY_FILE_BYTES) yield* writeFile();
                lines.push(line);
                bytes += length;
                next += 1;
                digest = snapshotDigest(leaf, envelope) ?? digest;
            }
        }
        return writeFile().map((): string | null => digest);
    });
}

/** The SHA-256 that the entry of a `snapshot` names. `null` for each other entry, and for a damaged one, which the verifier refuses. */
function snapshotDigest(leaf: string, envelope: string): string | null {
    const record = parseLeafRecord(leaf);
    if (record.isErr() || record.value.kind !== "snapshot") return null;
    return parseEnvelope(new TextEncoder().encode(envelope))
        .mapErr(({ type }): { type: string } => ({ type }))
        .andThen(({ payload }) => readStatement(payload))
        .match(
            (statement) => (statement.kind === "snapshot" ? statement.predicate.sha256 : null),
            () => null,
        );
}

/**
 * Lets the verifier of the kernel read the bundle back. Inclusion and freshness say that the bundle has each entry that the erase takes.
 * A hole that the recorder left is no reason to refuse, because no new try repairs it. The text about it is the answer, and `null` for a
 * complete history.
 */
function checked(made: string, { publicKey }: HistoryProof): ResultAsync<string | null, KeepHistoryError> {
    const { kty, crv, x } = publicKey;
    const since = new Date().toISOString().slice(0, 10);
    const trustFile = parseTrustFile(
        JSON.stringify({ format: "inflexa.ai/prov/trust/v1", logKeys: [{ publicKey: { kty, crv, x }, status: "active", since, custody: "software" }] }),
    ).mapErr(({ field }) => notKept(`The public key of the CLI is not a key of the format: ${field}.`));
    // The history is our own, thus its size is no attack, and a limit would make a long one impossible to delete. The document needs a
    // second fold of the history, and its SHA-256 is compared before the write.
    const limits = { ...BUNDLE_LIMITS, bytes: Number.MAX_SAFE_INTEGER, memory: Number.MAX_SAFE_INTEGER };
    const files = { read: (path: string) => (path === DOCUMENT ? okAsync(null) : readPart(join(made, path))) };
    return trustFile
        .asyncAndThen((keys) =>
            verifyBundle(files, { trustFile: keys, limits }).mapErr((error) =>
                error.type === "io_failed" ? diskRefused(error) : notKept(signingReason(error)),
            ),
        )
        .andThen(({ results }) => {
            const refusals = [...results.inclusion.reasons, ...results.freshness.reasons];
            if (refusals.length > 0) return err(notKept(`The history does not pass its check: ${reasonsOf(refusals)}.`));
            const { state, reasons } = results.completeness;
            if (reasons.length === 0) return ok(null);
            const lines = [
                "This history is possibly not complete.",
                `The check of its completeness gives "${state}": ${reasonsOf(reasons)}.`,
                "The records that are here are signed, and the log had each one.",
            ];
            return ok(lines.map((line) => `${line}\n`).join(""));
        });
}

const reasonsOf = (reasons: BundleVerdict["results"]["inclusion"]["reasons"]): string =>
    reasons.map(({ code, count, first }) => `${code}, ${String(count)} times${first === null ? "" : `, first at the record ${String(first)}`}`).join("; ");

/** The bytes of a file that the CLI wrote a moment before, or `null` for an absent one. The event loop runs between two files. */
const readPart = (path: string): ResultAsync<Uint8Array | null, FsError> =>
    ResultAsync.fromPromise(readFile(path), (cause) => cause).orElse((cause) =>
        isAbsence(cause) ? ok(null) : err<never, FsError>({ type: "io_failed", op, cause }),
    );

/** What is at `path` itself, and not at the target of a link, or `null`. */
const lookAt = (path: string): ResultAsync<Stats | null, FsError> =>
    ResultAsync.fromPromise(lstat(path), (cause) => cause).orElse((cause) =>
        isAbsence(cause) ? ok(null) : err<never, FsError>({ type: "io_failed", op, cause }),
    );

/** The files that the CLI writes into the folder of an export, for each of its folders. */
const BUNDLE_FILES: readonly { readonly folder: string; readonly isOurs: (name: string) => boolean }[] = [
    { folder: "history", isOurs: (name) => name === historyFileName(Number.parseInt(name, 10)) },
    { folder: "legacy", isOurs: (name) => LEGACY_FILES.includes(name) },
    {
        folder: "",
        isOurs: (name) =>
            ["manifest.json", "checkpoint.txt", "policy.txt", "subject.json", "head.tlog-proof", "head.intoto.json", DOCUMENT, GAPS, ...LEGACY_FILES].includes(
                name,
            ),
    },
];

const writeId = z.uuid({ version: "v7" });

/** Whether `rest`, which comes after {@link exportName}, makes a name that the CLI gave. */
function isExportRest(rest: string): boolean {
    if (OLDER_EXPORT_SUFFIXES.includes(rest)) return true;
    return rest.startsWith(".") && writeId.safeParse(rest.slice(1, rest.endsWith(".tmp") ? -".tmp".length : undefined)).success;
}

/**
 * Removes each export of the analysis from {@link deletedAnalysesDir}, for a person who deletes the history with the files. An earlier
 * try that kept the files can have made one. It takes only what the CLI wrote itself: the exact names, no link, and in a bundle the files
 * of the format one by one. A file that a person put there stays, and so does the folder around it.
 *
 * A trial removes nothing, and it finds a folder of the exports that is a link.
 */
export function removeExports(analysis: Analysis, { isTrial = false }: { isTrial?: boolean } = {}): ResultAsync<void, KeepHistoryError> {
    const removeRefused = ({ cause }: FsError): KeepHistoryError =>
        notKept(`An earlier export of its history in ${deletedAnalysesDir()} could not be removed: ${messageOf(cause)}.`);
    return safeTry<undefined, KeepHistoryError>(async function* () {
        const root = deletedAnalysesDir();
        const name = exportName(analysis);
        const exports = (yield* namesIn(root).mapErr(removeRefused)).filter((found) => found.startsWith(name) && isExportRest(found.slice(name.length)));
        if (exports.length === 0) return ok(undefined);
        if ((yield* lookAt(root).mapErr(removeRefused))?.isSymbolicLink())
            return err(notKept(`${root} is a link, and inflexa removes nothing through a link. Remove ${exports.join(", ")} there.`));
        if (isTrial) return ok(undefined);
        for (const found of exports) yield* removeExport(join(root, found)).mapErr(removeRefused);
        yield* syncFolderResult(root, op).mapErr(removeRefused);
        return ok(undefined);
    });
}

function removeExport(path: string): ResultAsync<void, FsError> {
    return safeTry<undefined, FsError>(async function* () {
        const stats = yield* lookAt(path);
        if (stats?.isFile() && path.endsWith(".json")) yield* unlinkResultAsync(path, op);
        if (!stats?.isDirectory() || path.endsWith(".json")) return ok(undefined);
        for (const { folder, isOurs } of BUNDLE_FILES) {
            const at = join(path, folder);
            if (!(yield* lookAt(at))?.isDirectory()) continue;
            for (const name of (yield* namesIn(at)).filter(isOurs)) if ((yield* lookAt(join(at, name)))?.isFile()) yield* unlinkResultAsync(join(at, name), op);
            yield* rmdirIfEmptyAsync(at, op);
        }
        return ok(undefined);
    });
}

const namesIn = (folder: string): ResultAsync<string[], FsError> =>
    ResultAsync.fromPromise(readdir(folder), (cause) => cause).orElse((cause) =>
        isAbsence(cause) ? ok([]) : err<never, FsError>({ type: "io_failed", op, cause }),
    );
