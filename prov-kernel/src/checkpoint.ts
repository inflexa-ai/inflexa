import { type Hash, openCheckpoint, TlogError, verifyConsistency, type Vkey } from "@inflexa-ai/tlog";
import { bytesToHex } from "@noble/hashes/utils.js";
import { err, ok, okAsync, type Result, ResultAsync, safeTry } from "neverthrow";

import { decodeBase64 } from "./base64.js";
import { type Checkpoint, MAX_SMALL_FILE, proofLength, type Reader, readText } from "./chain_folder.js";
import { decodeText } from "./dsse.js";
import type { ProvSigningError } from "./signing.js";
import { logKeysOf, type TrustFile } from "./trust_file.js";
import type { ReasonCode, Reasons } from "./verdict.js";

/** The signed notes of a log: the checkpoint of a bundle, and the receipts that a caller kept. */

async function openNote(note: string, keys: Vkey[]): Promise<Result<Omit<Checkpoint, "note">, ReasonCode>> {
    try {
        return ok(await openCheckpoint(note, keys));
    } catch (error) {
        if (!(error instanceof TlogError)) throw error;
        if (error.code === "SIGNATURE_MISSING") return err("LOG_KEY_UNKNOWN");
        return err(error.code === "SIGNATURE_INVALID" ? "SIGNATURE_WRONG" : "FILE_UNREADABLE");
    }
}

async function openWithTrust(note: string, trustFile: TrustFile): Promise<Result<Checkpoint, ReasonCode>> {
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

/** A checkpoint counts only with a good signature of a key that is not `compromised`. If no such key signed it, a signature of a `compromised` key gives the reason. */
export const readCheckpoint = (note: string, trustFile: TrustFile): ResultAsync<Result<Checkpoint, ReasonCode>, ProvSigningError> =>
    ResultAsync.fromPromise(openWithTrust(note, trustFile), (cause): ProvSigningError => ({ type: "crypto_failed", op: "verifyBundle", cause }));

/** What the good records of a proven `log/` say about a log that does not continue a receipt. */
export type Declarations = { lost: { first: number; last: number }[]; retired: { origin: string; size: number; root: string }[] };

const HASH_SIZE = 32;

/** The count of the hashes in the consistency proof between two trees (RFC 6962 section 2.1.2), with 1 <= `from` < `to`. */
export function consistencyLength(from: number, to: number): number {
    let node = from - 1;
    let last = to - 1;
    for (; node % 2 === 1; node = (node - 1) / 2) last = Math.floor(last / 2);
    // A complete subtree of the larger tree is the smaller tree itself, thus the proof does not have its root.
    return (node === 0 ? 0 : 1) + proofLength(node, last + 1);
}

function readHashes(text: string): Hash[] | null {
    const lines = text.split("\n");
    if (lines.pop() !== "") return null;
    const hashes: Hash[] = [];
    for (const line of lines) {
        const bytes = decodeBase64(line);
        if (bytes?.length !== HASH_SIZE) return null;
        hashes.push(bytes);
    }
    return hashes;
}

/** The reason why no proof shows that the smaller tree is the start of the larger one, or `null`. */
function checkContinuity<E>(reader: Reader<E>, from: Checkpoint, to: Checkpoint): ResultAsync<ReasonCode | null, E> {
    if (from.size === 0) return okAsync("NO_CONSISTENCY_PROOF");
    const path = `consistency/${String(from.size)}-${String(to.size)}.txt`;
    return readText(reader, path, MAX_SMALL_FILE, "NO_CONSISTENCY_PROOF").map((text): ReasonCode | null => {
        if (text.isErr()) return text.error;
        const proof = readHashes(text.value);
        if (proof === null) return "FILE_UNREADABLE";
        if (proof.length !== consistencyLength(from.size, to.size)) return "NO_CONSISTENCY_PROOF";
        try {
            verifyConsistency({ oldSize: from.size, newSize: to.size, oldRoot: from.root, newRoot: to.root, proof });
            return null;
        } catch (error) {
            if (!(error instanceof TlogError)) throw error;
            return "CONSISTENCY_WRONG";
        }
    });
}

export type ReceiptsOpts<E> = {
    reader: Reader<E>;
    checkpoint: Checkpoint;
    trustFile: TrustFile;
    receipts: readonly Uint8Array[];
    declared: Declarations;
    reasons: Reasons;
};

/** A tree with no note: the caller can give very many receipts, and each note can have 64 KiB. */
type Tree = { origin: string; size: number; root: string };

/** `code` is the reason why a receipt does not show that its tree is of this log. A tree of this log never gets a reason. */
type Receipt = { tree: Tree | null; isOfThisLog: boolean; code: ReasonCode | null };

// `origin` is a slice of the note, and an engine keeps the full text in memory for a slice of it. Thus the tree has a decoded copy.
const treeOf = ({ origin, size, root }: Checkpoint): Tree => ({
    origin: new TextDecoder().decode(new TextEncoder().encode(origin)),
    size,
    root: bytesToHex(root),
});
const placeOf = ({ origin, size }: Tree): string => `${String(size)} ${origin}`;

/**
 * Finds what each receipt is, then compares the trees of one origin and one size, and then gives the reasons. Thus the order of the
 * receipts changes no answer, when no limit stops a read.
 */
export function checkReceipts<E>({ reader, checkpoint, trustFile, receipts, declared, reasons }: ReceiptsOpts<E>): ResultAsync<void, E | ProvSigningError> {
    const own = treeOf(checkpoint);

    function codeOfOtherLog({ origin, size, root }: Tree): ReasonCode {
        const successors = declared.retired.filter((retired) => retired.origin === origin);
        if (successors.length === 0) return "RECEIPT_OTHER_LOG";
        return successors.some((retired) => retired.size === size && retired.root !== root) ? "SUCCESSOR_ROOT" : "DECLARED_SUCCESSOR";
    }

    const read = (bytes: Uint8Array): ResultAsync<Receipt, E | ProvSigningError> =>
        safeTry<Receipt, E | ProvSigningError>(async function* () {
            const unread = (code: ReasonCode): Result<Receipt, never> => ok({ tree: null, isOfThisLog: false, code });
            if (bytes.length > MAX_SMALL_FILE) return unread("LIMIT");
            const opened = yield* readCheckpoint(decodeText(bytes) ?? "", trustFile);
            if (opened.isErr()) {
                // A person or a mail program can damage a receipt, thus its wrong signature says nothing about the log.
                const isDamaged = opened.error === "FILE_UNREADABLE" || opened.error === "SIGNATURE_WRONG";
                return unread(isDamaged ? "RECEIPT_UNREADABLE" : opened.error);
            }
            const receipt = opened.value;
            const tree = treeOf(receipt);
            if (tree.origin !== own.origin) return ok<Receipt>({ tree, isOfThisLog: false, code: codeOfOtherLog(tree) });
            if (tree.size === own.size) return ok<Receipt>({ tree, isOfThisLog: tree.root === own.root, code: null });
            const code = yield* tree.size < own.size ? checkContinuity(reader, receipt, checkpoint) : checkContinuity(reader, checkpoint, receipt);
            return ok<Receipt>({ tree, isOfThisLog: code === null, code });
        });

    function noteReceipt({ tree, isOfThisLog, code }: Receipt, at: number, roots: ReadonlyMap<string, ReadonlySet<string>>): void {
        if (isOfThisLog) return;
        const origin = tree === null || tree.origin === own.origin ? undefined : tree.origin;
        const isLost = tree?.origin === own.origin && declared.lost.some(({ first, last }) => first < tree.size && tree.size <= last + 1);
        const rootCount = tree === null ? 0 : (roots.get(placeOf(tree))?.size ?? 0);
        // A loss explains one lost tree beside one tree of its log. An empty tree has no leaf to lose, and this log has no tree above its own size.
        const canLossExplain = tree !== null && rootCount === 2 && tree.size > 0 && (origin !== undefined || tree.size <= own.size);
        const codes = new Set<ReasonCode>();
        if (rootCount > 1) codes.add(isLost && canLossExplain ? "DECLARED_LOSS" : "TWO_ROOTS");
        // The correct proof of this log does not connect a lost tree. A limit says nothing about the tree.
        if (code !== null) codes.add(isLost && code !== "LIMIT" ? "DECLARED_LOSS" : code);
        for (const found of codes) reasons.note(["receipts"], found, at, 1, origin, found === "TWO_ROOTS" && !canLossExplain ? true : undefined);
    }

    return safeTry(async function* () {
        if (receipts.length === 0) reasons.note(["receipts"], "NO_RECEIPT");
        const found: Receipt[] = [];
        for (const bytes of receipts) found.push(yield* read(bytes));
        const roots = new Map<string, Set<string>>();
        for (const tree of [own, ...found.map((receipt) => receipt.tree)]) {
            if (tree === null) continue;
            const known = roots.get(placeOf(tree)) ?? new Set<string>();
            roots.set(placeOf(tree), known.add(tree.root));
        }
        for (const [at, receipt] of found.entries()) noteReceipt(receipt, at, roots);
        return ok(undefined);
    });
}
