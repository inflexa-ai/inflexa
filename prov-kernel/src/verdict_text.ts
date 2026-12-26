import {
    type BundleVerdict,
    type OperatorRecord,
    type Question,
    QUESTIONS,
    type Reason,
    type ReasonCode,
    type State,
    stateOf,
    bundleSummaryOf,
} from "./verdict.js";

/**
 * The text of a verdict for a person. Each host shows the same lines. A line has only numbers, codes, key ids, words, the origin,
 * and the analysis id. A free text of a bundle can start a new line and forge an answer, thus no line has one.
 */

const MAX_ROWS = 20;

const REASONS: Record<ReasonCode, string> = {
    FORMAT_UNSUPPORTED: "This verifier does not know the version of the format.",
    FILE_UNREADABLE: "A file is not in its format.",
    LIMIT: "A limit of this verifier stopped the check.",
    NO_CHECKPOINT: "The bundle has no checkpoint of a log.",
    NO_HISTORY: "The bundle has no history.",
    NO_PROOF: "The proof that the log holds the last record is absent, or it is for another record or another checkpoint.",
    NO_HEAD_CLAIM: "The statement about the newest record is absent, or it is for another checkpoint or another history.",
    SUBJECT_ABSENT: "The file that names the subject of the records is absent. An erasure removes it.",
    LEAVES_ABSENT: "Records are not in this bundle.",
    PAYLOAD_ABSENT: "The content of a record is not in this bundle.",
    PAYLOAD_REMOVED_DECLARED: "The content of a record is not in this bundle. The operator of the log declared its removal.",
    RECORD_UNKNOWN: "This verifier cannot read a record. It can be a record of a later version.",
    LOG_KEY_UNKNOWN: "No signature is of a log key in your trust file. The trust file can be older than a change of the log key.",
    LOG_KEY_COMPROMISED: "The signature is of a log key that your trust file calls compromised.",
    SIGNER_NOT_BOUND: "The bundle does not show that the log bound the key of the signer before the record.",
    KEY_STATE_NOT_SHOWN: "The bundle does not show the newest state of the key of the signer.",
    KEY_COMPROMISE_WINDOW: "The operator of the log declared that another person can hold the key of the signer at this place.",
    PART_ABSENT: "A part of an event is not in this bundle. The recorder can send it later.",
    ORDER_HOLE: "An event is absent, and no record declares its loss. The recorder can send it later.",
    NEEDS_INCLUSION: "This question needs a pass of the inclusion.",
    NO_DOCUMENT: "The bundle has no document.",
    DOCUMENT_BEHIND_HEAD: "The history has entries after the last record of the document.",
    TRANSFORMED_COPY: "The document is a copy with no personal data. The history cannot give this copy.",
    FOLD_VERSION_UNKNOWN: "Another version of the software made the document from the history. This verifier does not have that version.",
    FOLD_REFUSED: "This verifier cannot make the document, because it does not accept the content of a record.",
    HISTORY_NOT_COMPLETE: "The history gives another document, but the bundle does not show each event. The document can hold an event that is absent here.",
    SNAPSHOT_NOT_SIGNED: "The record of a snapshot names this document, and the history gives another one. No good signature is on that record.",
    NO_RECEIPT: "You gave no receipt.",
    NO_CONSISTENCY_PROOF: "The bundle has no proof that connects the receipt and the checkpoint.",
    RECEIPT_UNREADABLE: "The receipt is damaged, or it is not a checkpoint. It shows nothing about the log.",
    RECEIPT_OTHER_LOG: "The receipt is of another log.",
    LEGACY_FORMAT: "The old format has no log, and its key is in the attestation itself.",
    DECLARED_LOSS: "The operator of the log declared the loss of the last record of the receipt.",
    DECLARED_SUCCESSOR: "The operator of the log declared that this log replaces the log of the receipt.",
    SIGNATURE_WRONG: "A signature of a known key is not valid.",
    CHAIN_BROKEN: "Two records that come one after the other do not agree.",
    COMMITMENT_WRONG: "The content of a record is not the content that the log holds.",
    PROOF_WRONG: "The proof does not connect the last record and the checkpoint.",
    LEAF_KIND: "The content of a record is of another kind than its place permits.",
    LEAF_SUBJECT: "The bundle names another subject than the log.",
    LEAF_ORIGIN: "A record names another log.",
    LEAF_AFTER_CLOSE: "The log has records after the record that closed it.",
    REDACT_RANGE: "The record of a removal and the history before it do not agree.",
    SNAPSHOT_LEAF: "The record of a snapshot and the record that it names do not agree.",
    REPLAY_RANGE: "The record of an import names a record after itself.",
    RECOVERY_RANGE: "The record of a recovery names a size that the log did not have at that place.",
    KEY_REVOKED: "The operator of the log ended the key of the signer before the record.",
    KEY_TWO_OWNERS: "The log gives two roles or two owners to the key of the signer.",
    EVENT_TWICE: "The history has one event two times.",
    EVENT_PARTS_DIFFER: "Two parts of one event do not agree.",
    ORDER_TWICE: "Two events have one place in the order of the events.",
    HEAD_NOT_NEWEST: "The log has a later record of this history. The bundle can be an old export.",
    HEAD_CLAIM_WRONG: "The statement about the newest record and the bundle do not agree.",
    DOCUMENT_DIFFERS: "The history gives another document.",
    SNAPSHOT_DIFFERS: "The record of a snapshot names this document, and the history gives another one.",
    CONSISTENCY_WRONG: "The proof does not connect the receipt and the checkpoint.",
    SUCCESSOR_ROOT: "The operator of the log declared another last state of the log of the receipt.",
    LEGACY_DIFFERS: "The document and its attestation do not agree.",
    TWO_ROOTS: "The receipt and another signed checkpoint of the same size have two different histories.",
};

const OPERATOR_NOT_SHOWN = "This bundle does not show each record of the operator of that log. Such a record can declare a loss that explains this.";

/** `declared reset` and `fork` are possible for the receipts only. */
const answersOf = (verdict: BundleVerdict): Record<Question, Record<Exclude<State, "declared reset" | "fork">, string>> => {
    const { log, lastRecord, documentThrough, results } = verdict;
    const isBehind = results.bytes.reasons.some(({ code }) => code === "DOCUMENT_BEHIND_HEAD");
    return {
        inclusion: {
            pass: "Each record is in the log.",
            "not checked": "This bundle does not show that each record is in the log.",
            conflict: "A record and the log do not agree. A damaged file, a wrong proof, or a change of the history can cause this.",
        },
        authorship: {
            pass: "Each record has a valid signature of a key that can sign it. The operator of the log holds the log key and binds each other key.",
            "not checked": "This bundle does not show who signed each record.",
            conflict: "A record and its signature or the state of its key do not agree.",
        },
        completeness: {
            pass: `The bundle has each record from the first one to record ${String(lastRecord)}. This does not prove that the recorder saw each event.`,
            "not checked": "This bundle does not show a complete history.",
            conflict: "Two records say different things about one event.",
        },
        freshness: {
            pass: `Record ${String(lastRecord)} is the newest one at the size ${String(log?.size)} of the log. The operator of the log signed this statement.`,
            "not checked": "This bundle does not show that this is the newest state.",
            conflict: "The statement about the newest record and this bundle do not agree. An old export or a damaged file can cause this.",
        },
        bytes: {
            pass: `The document is the document of this history, through record ${String(documentThrough)}.`,
            "not checked": isBehind
                ? `The document is the document through record ${String(documentThrough)}. The history continues to record ${String(lastRecord)}.`
                : "This bundle does not show that the document is the document of this history.",
            conflict: "The document is not the document of this history. A change, a damaged file, or an export of another state can cause this.",
        },
        receipts: {
            pass: "Each of your receipts is of the history of this log.",
            "not checked": "This bundle does not show that a receipt that you kept is of the history of this log.",
            conflict: "A receipt and the log do not agree. A wrong proof can cause this. Ask the operator of the log for the leaf hashes.",
        },
    };
};

/** Whether a record that is not in the bundle can explain why a receipt does not agree. The records of another log are never there. */
function canDeclarationExplain({ operators, results: { inclusion } }: BundleVerdict, { code, origin, isBeyondLoss }: Reason): boolean {
    const isLogShown = operators !== null && inclusion.reasons.every(({ folder }) => folder !== "log/");
    return isBeyondLoss !== true && ["conflict", "fork"].includes(stateOf([code])) && (origin !== undefined || !isLogShown);
}

function answerOf(verdict: BundleVerdict, question: Question): string {
    const { state } = verdict.results[question];
    if (state === "declared reset")
        return "The operator of the log declared a loss or a new log, and the log does not continue a receipt. Only the operator says this. Keep the receipt.";
    return state === "fork"
        ? "Keys of one log signed two different histories of one size. The two signed checkpoints prove it. Keep the two files."
        : answersOf(verdict)[question][state];
}

function placeOf(question: Question, { folder, first, count, origin }: Reason): string {
    // A person counts the receipts from 1. The number of a record is its `subjectSeq`, thus a person can find it in the bundle.
    const place = question === "receipts" ? `receipt ${String((first ?? 0) + 1)}` : `record ${String(first)}`;
    return [
        folder === "" ? [] : [folder],
        first === null ? [] : [place],
        count === 1 ? [] : [`${String(count)} in all`],
        origin === undefined ? [] : [`log ${origin}`],
    ]
        .flat()
        .map((part) => `, ${part}`)
        .join("");
}

function linesOf(verdict: BundleVerdict, question: Question): string[] {
    const { state, reasons } = verdict.results[question];
    const name = question.slice(0, 1).toUpperCase() + question.slice(1);
    const lines = [`${name}: ${state}. ${answerOf(verdict, question)}`];
    const counts = new Map<ReasonCode, number>();
    for (const reason of reasons) {
        const count = (counts.get(reason.code) ?? 0) + 1;
        counts.set(reason.code, count);
        if (count > MAX_ROWS) continue;
        const hint = question === "receipts" && canDeclarationExplain(verdict, reason) ? ` ${OPERATOR_NOT_SHOWN}` : "";
        lines.push(`- ${REASONS[reason.code]}${hint} [${reason.code}${placeOf(question, reason)}]`);
    }
    for (const [code, count] of counts) if (count > MAX_ROWS) lines.push(`- ${String(count - MAX_ROWS)} more places have this reason. [${code}]`);
    return lines;
}

/** The first rows of a list that a bundle can make very long, and the count of the others. */
const rowsOf = <T>(items: readonly T[], name: string, line: (item: T) => string): string[] => [
    ...items.slice(0, MAX_ROWS).map((item) => `${name}: ${line(item)}.`),
    ...(items.length > MAX_ROWS ? [`${name}: ${String(items.length - MAX_ROWS)} more.`] : []),
];

function operatorLine({ type, leafIndex, replayed }: OperatorRecord): string {
    const line = `${type}, at the index ${String(leafIndex)} of the log`;
    return replayed === undefined || replayed === 0
        ? line
        : `${line}, entries of this history that it names as an import of an older document: ${String(replayed)}`;
}

function factsOf({ log, analysisId, signers, gaps, amended, operators, results }: BundleVerdict): string[] {
    if (log === null) return [];
    return [
        `Log: ${log.origin}, at the size ${String(log.size)}.`,
        `Analysis: ${analysisId ?? "not known"}.`,
        ...rowsOf(signers, "Signer", ({ keyid, role, records }) => `${keyid}, role ${role}, records: ${String(records)}`),
        ...rowsOf(gaps, "Gap", ({ reason, records }) => `the recorder declared absent events, reason ${reason}, records: ${String(records)}`),
        ...(amended === null || amended === 0 ? [] : [`Document: attributes with a new value from a later entry: ${String(amended)}.`]),
        ...(operators === null || operators.length === 0
            ? ["Operator: this bundle shows no record of the operator of the log. The log can have one."]
            : rowsOf(operators, "Operator", operatorLine)),
        "Limit: the log proves an order, not a time.",
        "Limit: this verifier examines no signature of a witness.",
        ...(results.receipts.reasons.some(({ code }) => code === "NO_RECEIPT")
            ? ["Limit: without a receipt that you kept, the operator of the log can show another history."]
            : []),
    ];
}

function summaryLine(verdict: BundleVerdict): string {
    const { bytes, receipts } = verdict.results;
    switch (bundleSummaryOf(verdict)) {
        case "failed":
            return "Failed. Two parts that must agree do not agree.";
        case "confirmed":
            return receipts.state === "pass" ? "Confirmed." : "Confirmed. No receipt was compared.";
        case "cannot confirm":
            return bytes.reasons.some(({ code }) => code === "LEGACY_FORMAT")
                ? "Cannot confirm. Integrity only, legacy format, key not bound. The document agrees with the attestation beside it. A person who changes the two files passes this check."
                : "Cannot confirm. The answer to one or more questions is not a pass.";
    }
}

/** The text of a verdict, one line for each item. The first line is the summary. */
export const formatBundleVerdict = (verdict: BundleVerdict): string =>
    [summaryLine(verdict), ...QUESTIONS.flatMap((question) => linesOf(verdict, question)), ...factsOf(verdict)].join("\n");
