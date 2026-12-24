import { sha256 } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { ok, type ResultAsync, safeTry } from "neverthrow";

import { type Folder, type FolderRecord, type Reader, readBytes, readEntriesAgain } from "./chain_folder.js";
import { createFoldV1, FOLD_V1 } from "./fold.js";
import type { ReadStatement } from "./predicates.js";
import type { BundleVerdict, ReasonCode, Reasons } from "./verdict.js";

/** The document of a bundle and the fold of its history. The rules are in `vectors/README.md`, "The document". */

export const MAX_DOCUMENT = 2 ** 28;

/** `problem` is the reason why this verifier cannot make the document that the `snapshot` names. */
type NamedDocument = { seq: number; through: number; isSigned: boolean; problem: ReasonCode | null };

export type DocumentCheck = {
    /**
     * Takes each record of the analysis. A `snapshot` also selects the leaf with no good signature. Else the removal of a key folder
     * changes the leaf, and an absent part then brings a conflict.
     */
    add(record: FolderRecord): void;
    check<E>(opts: DocumentOpts<E>): ResultAsync<void, E>;
};

export type DocumentOpts<E> = {
    reader: Reader<E>;
    /** The reader for the second read of the history. Its bytes are not a part of the bytes that `reader` can take. */
    again: Reader<E>;
    root: Pick<Folder, "hashes" | "entries">;
    /** The `subjectSeq` of the last leaf of the root. */
    last: number;
    /** An event or a part of an event is absent, or the verifier did not examine each event. */
    hasHole: boolean;
    verdict: BundleVerdict;
    reasons: Reasons;
};

const problemOf = ({ transform, fold }: Extract<ReadStatement, { kind: "snapshot" }>["predicate"]): ReasonCode | null => {
    if (transform !== "none") return "TRANSFORMED_COPY";
    return fold === FOLD_V1 ? null : "FOLD_VERSION_UNKNOWN";
};

export function createDocumentCheck(): DocumentCheck {
    const named = new Map<string, NamedDocument>();
    let hasUnknownFold = false;

    return {
        add({ statement, subjectSeq, keyid }) {
            if (statement.kind !== "snapshot") return;
            const { sha256: digest, throughSeq: through, fold } = statement.predicate;
            const problem = problemOf(statement.predicate);
            hasUnknownFold ||= fold !== FOLD_V1;
            const known = named.get(digest);
            const isSameUse = known !== undefined && (known.problem === null) === (problem === null);
            if (known === undefined || (isSameUse ? through > known.through : problem === null))
                named.set(digest, { seq: subjectSeq, through, isSigned: keyid !== null, problem });
        },

        check({ reader, again, root, last, hasHole, verdict, reasons }) {
            return safeTry(async function* () {
                // The bytes of the file are in memory beside all that the verifier keeps.
                const maximum = Math.min(MAX_DOCUMENT, again.memory.left);
                const file = yield* readBytes(reader, "document.prov.json", maximum, "NO_DOCUMENT").map((read) =>
                    read.map((bytes) => bytesToHex(sha256(bytes))),
                );
                const note = (code: ReasonCode, first: number | null = null, count = 1): void => reasons.note(["bytes"], code, first, count);
                if (file.isErr()) {
                    note(file.error);
                    return ok(undefined);
                }
                const snapshot = named.get(file.value);
                if (snapshot !== undefined && snapshot.problem !== null) {
                    note(snapshot.problem, snapshot.seq);
                    return ok(undefined);
                }
                const through = snapshot?.through ?? last;
                const fold = createFoldV1();
                const unread = yield* readEntriesAgain(again, root.hashes, through, (entry) => {
                    fold.add(entry);
                    return fold.kept() > again.memory.left ? "LIMIT" : null;
                });
                if (unread !== null) {
                    note(unread);
                    return ok(undefined);
                }
                const folded = fold.digest();
                if (folded.isErr()) {
                    note("FOLD_REFUSED");
                    return ok(undefined);
                }
                const { sha256: digest, amended } = folded.value;
                if (digest !== file.value) {
                    if (snapshot !== undefined) note(snapshot.isSigned ? "SNAPSHOT_DIFFERS" : "SNAPSHOT_NOT_SIGNED", snapshot.seq);
                    else if (hasHole) note("HISTORY_NOT_COMPLETE");
                    else note(hasUnknownFold ? "FOLD_VERSION_UNKNOWN" : "DOCUMENT_DIFFERS");
                    return ok(undefined);
                }
                verdict.documentThrough = through;
                verdict.amended = amended.length;
                const later = root.entries.filter(({ subjectSeq }) => subjectSeq > through);
                if (later.length > 0) note("DOCUMENT_BEHIND_HEAD", later[0].subjectSeq, later.length);
                return ok(undefined);
            });
        },
    };
}
