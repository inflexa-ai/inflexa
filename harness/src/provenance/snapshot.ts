/**
 * The document of an analysis from the leaves of its log. A snapshot of a wrong document is a conflict in each later export, and
 * nobody can remove it. Thus the kernel examines each leaf here, and one defect ends the work.
 */

import { createHash } from "node:crypto";
import { setImmediate as nextTurn } from "node:timers/promises";

import {
    advanceHead,
    computeCommitment,
    createFoldV1,
    FOLD_V1,
    type FoldEntry,
    parseLeafRecord,
    readStatement,
    type SubjectHead,
} from "@inflexa-ai/prov-kernel";
import { holdsStatement, parseEnvelope } from "@inflexa-ai/prov-kernel/dsse";
import { err, ok, type Result } from "neverthrow";

/** The version of the PROV dialect in a snapshot: the lower end of the range of the kernel in `package.json`, thus each host gives one value. */
export const PROV_DIALECT = "0.17.0";

/** The document has two bytes at most for each byte that the fold counts, and the format takes a document of 256 MiB. */
const MAX_FOLD_BYTES = 128 * 1024 * 1024;

/** One leaf of an analysis, as the log has it. */
export type ProvLogLeaf = {
    readonly leafIndex: number;
    /** The exact leaf record, with its last line feed. */
    readonly leaf: string;
    /** The exact text that `append` got. */
    readonly envelope: string;
    /** The nonce of the commitment, in lowercase hex. */
    readonly nonce: string;
};

export type ProvLogPage = {
    readonly leaves: readonly ProvLogLeaf[];
    /** The `subjectSeq` of the newest leaf of the analysis, or -1. */
    readonly headSeq: number;
};

type LogDocument = {
    readonly document: string;
    readonly sha256: string;
    readonly fold: typeof FOLD_V1;
    /** The last entry that the document holds. */
    readonly throughSeq: number;
    readonly throughLeafHash: string;
};

type Subject = { readonly analysisId: string; readonly origin: string };

type Head = SubjectHead & { readonly subjectKey: string };

/** The head of the analysis after `line`, and the entry of `line` when it has one. */
function openLeaf({ analysisId, origin }: Subject, head: Head | null, line: ProvLogLeaf): Result<{ head: Head; entry?: FoldEntry }, Error> {
    const at = `the leaf ${String((head?.subjectSeq ?? -1) + 1)} of the analysis`;
    const envelope = Buffer.from(line.envelope, "utf8");
    const next = advanceHead(head, line.leafIndex, line.leaf);
    const record = parseLeafRecord(line.leaf);
    if (next.isErr() || record.isErr()) return err(new Error(`${at} does not follow the one before it`));
    const { subjectKey, commitment } = record.value;
    // Else a last leaf with a wrong key gives a snapshot that names a leaf of no log, because no next leaf refuses it.
    if (head !== null && subjectKey !== head.subjectKey) return err(new Error(`${at} has another subject key than the one before it`));
    if (computeCommitment(Buffer.from(line.nonce, "hex"), envelope).unwrapOr("") !== commitment) return err(new Error(`${at} does not commit its envelope`));
    const opened = parseEnvelope(envelope);
    if (opened.isErr() || !holdsStatement(opened.value)) return err(new Error(`${at} has an envelope with no statement`));
    const statement = readStatement(opened.value.payload);
    if (statement.isErr()) return err(new Error(`${at} has a record that is not readable: ${statement.error.type}`));
    const { kind, predicate } = statement.value;
    // Only these kinds have a known meaning for the document. A `redact` says that the analysis is erased.
    if (kind !== "entry" && kind !== "snapshot" && kind !== "gap") return err(new Error(`${at} has a record of the kind ${kind}`));
    if (kind !== record.value.kind || predicate.origin !== origin || predicate.analysisId !== analysisId)
        return err(new Error(`${at} has a record of another kind, log, or analysis`));
    const newest = { ...next.value, subjectKey };
    return ok(kind === "entry" ? { head: newest, entry: predicate } : { head: newest });
}

/**
 * The fold of each entry through the newest leaf at the first page, or `undefined` for a log with no entry. The first page fixes the
 * end, else a writer that appends during the read moves it for all time.
 */
export async function foldLog(
    subject: Subject,
    read: (afterSeq: number) => Promise<Result<ProvLogPage, unknown>>,
    maxBytes = MAX_FOLD_BYTES,
): Promise<Result<LogDocument | undefined, unknown>> {
    const fold = createFoldV1();
    let head: Head | null = null;
    let last: SubjectHead | undefined;
    let end: number | undefined;
    for (;;) {
        const seq: number = head?.subjectSeq ?? -1;
        const page: Result<ProvLogPage, unknown> = await read(seq);
        if (page.isErr()) return err(page.error);
        const { leaves, headSeq } = page.value;
        // A host can pass on JSON with no `headSeq`, and a read with no end asks the host for all time. The log took a fact
        // before the read, thus -1 is a defect too.
        if (!Number.isSafeInteger(headSeq) || headSeq < 0) return err(new Error(`the log gives ${String(headSeq)} as the number of its newest leaf`));
        end ??= headSeq;
        if (seq < end && leaves.length === 0) return err(new Error(`the log has no leaf after ${String(seq)}, and its newest leaf is ${String(end)}`));
        for (const leaf of leaves.slice(0, end - seq)) {
            const opened = openLeaf(subject, head, leaf);
            if (opened.isErr()) return err(opened.error);
            head = opened.value.head;
            if (opened.value.entry === undefined) continue;
            fold.add(opened.value.entry);
            last = head;
            if (fold.kept() > maxBytes) return err(new Error(`the document needs more than ${String(maxBytes)} bytes of memory`));
        }
        if ((head?.subjectSeq ?? -1) >= end) break;
        // A host that answers from memory gives the event loop no turn, and the facts of the other analyses wait.
        await nextTurn();
    }
    if (last === undefined) return ok(undefined);
    const { subjectSeq: throughSeq, leafHash: throughLeafHash } = last;
    return fold
        .result()
        .map(({ document }): LogDocument => ({
            document,
            sha256: createHash("sha256").update(document, "utf8").digest("hex"),
            fold: FOLD_V1,
            throughSeq,
            throughLeafHash,
        }))
        .mapErr(({ type }) => new Error(`the fold refused an entry: ${type}`));
}
