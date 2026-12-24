/** The verdict of the verification of a bundle. The meaning of each code is in `vectors/README.md`, "The relations of a bundle", and that of the old format in `SPEC.md`, "The verdict of an old export". */

export const QUESTIONS = ["inclusion", "authorship", "completeness", "freshness", "bytes", "receipts"] as const;
export type Question = (typeof QUESTIONS)[number];

/**
 * From the mildest state to the worst one. `not checked`: evidence is absent, or the verifier cannot read or trust it.
 * `declared reset`: a record of the operator explains why the log does not continue a receipt. `conflict`: two parts that are
 * there do not agree. `fork`: a key of the log signed two trees of one size.
 */
export const SEVERITY = ["pass", "not checked", "declared reset", "conflict", "fork"] as const;
export type State = (typeof SEVERITY)[number];

const STATES = {
    FORMAT_UNSUPPORTED: "not checked",
    FILE_UNREADABLE: "not checked",
    LIMIT: "not checked",
    NO_CHECKPOINT: "not checked",
    NO_HISTORY: "not checked",
    NO_PROOF: "not checked",
    NO_HEAD_CLAIM: "not checked",
    SUBJECT_ABSENT: "not checked",
    LEAVES_ABSENT: "not checked",
    PAYLOAD_ABSENT: "not checked",
    PAYLOAD_REMOVED_DECLARED: "not checked",
    RECORD_UNKNOWN: "not checked",
    LOG_KEY_UNKNOWN: "not checked",
    LOG_KEY_COMPROMISED: "not checked",
    SIGNER_NOT_BOUND: "not checked",
    KEY_STATE_NOT_SHOWN: "not checked",
    KEY_COMPROMISE_WINDOW: "not checked",
    PART_ABSENT: "not checked",
    ORDER_HOLE: "not checked",
    NEEDS_INCLUSION: "not checked",
    NO_DOCUMENT: "not checked",
    DOCUMENT_BEHIND_HEAD: "not checked",
    TRANSFORMED_COPY: "not checked",
    FOLD_VERSION_UNKNOWN: "not checked",
    FOLD_REFUSED: "not checked",
    HISTORY_NOT_COMPLETE: "not checked",
    SNAPSHOT_NOT_SIGNED: "not checked",
    NO_RECEIPT: "not checked",
    NO_CONSISTENCY_PROOF: "not checked",
    RECEIPT_UNREADABLE: "not checked",
    RECEIPT_OTHER_LOG: "not checked",
    LEGACY_FORMAT: "not checked",
    DECLARED_LOSS: "declared reset",
    DECLARED_SUCCESSOR: "declared reset",
    SIGNATURE_WRONG: "conflict",
    CHAIN_BROKEN: "conflict",
    COMMITMENT_WRONG: "conflict",
    PROOF_WRONG: "conflict",
    LEAF_KIND: "conflict",
    LEAF_SUBJECT: "conflict",
    LEAF_ORIGIN: "conflict",
    LEAF_AFTER_CLOSE: "conflict",
    REDACT_RANGE: "conflict",
    SNAPSHOT_LEAF: "conflict",
    REPLAY_RANGE: "conflict",
    KEY_REVOKED: "conflict",
    KEY_TWO_OWNERS: "conflict",
    EVENT_TWICE: "conflict",
    EVENT_PARTS_DIFFER: "conflict",
    ORDER_TWICE: "conflict",
    HEAD_NOT_NEWEST: "conflict",
    HEAD_CLAIM_WRONG: "conflict",
    RECOVERY_RANGE: "conflict",
    DOCUMENT_DIFFERS: "conflict",
    SNAPSHOT_DIFFERS: "conflict",
    CONSISTENCY_WRONG: "conflict",
    SUCCESSOR_ROOT: "conflict",
    LEGACY_DIFFERS: "conflict",
    TWO_ROOTS: "fork",
} as const satisfies Record<string, Exclude<State, "pass">>;

export type ReasonCode = keyof typeof STATES;

const CHAIN_CONFLICTS: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["CHAIN_BROKEN", "PROOF_WRONG"]);

/**
 * `folder` is the path of the chain folder, empty for the analysis. `first` is the `subjectSeq` of the first leaf with the
 * problem, or `null` for a file. For the receipts, it is the place of the first one in the list of the caller, from 0.
 * `origin` is the log of these receipts when it is not the log of the bundle. `isBeyondLoss` is `true` when no declared loss can
 * explain any of them.
 */
export type Reason = { code: ReasonCode; folder: string; count: number; first: number | null; origin?: string; isBeyondLoss?: true };

/** A good record of the operator. `replayed` is there for a `replay`: the count of the entries of this analysis in its range, when the log proves them. */
export type OperatorRecord = { type: string; leafIndex: number; replayed?: number };

export type BundleVerdict = {
    /** `null` when no checkpoint counts. The caller compares the origin and the analysis with what it expects. */
    log: { origin: string; size: number } | null;
    analysisId: string | null;
    /** The `subjectSeq` of the last leaf of the history. */
    lastRecord: number | null;
    /** The `subjectSeq` of the last leaf that the document holds, when the document is the fold through it. */
    documentThrough: number | null;
    /** The count of the attributes of the document for which a later entry gave another value. */
    amended: number | null;
    /** Each key that signed a record that passes authorship, with the count of these records. */
    signers: { keyid: string; role: string; records: number }[];
    /** The count of the good `gap` records with each reason. */
    gaps: { reason: string; records: number }[];
    /** `null` when the bundle does not show the records of the operator. The log can then have one. */
    operators: OperatorRecord[] | null;
    results: Record<Question, { state: State; reasons: Reason[] }>;
};

export const worstOf = (states: readonly State[]): State =>
    states.reduce<State>((worst, state) => (SEVERITY.indexOf(state) > SEVERITY.indexOf(worst) ? state : worst), "pass");
export const stateOf = (codes: readonly ReasonCode[]): State => worstOf(codes.map((code) => STATES[code]));

/** The reasons of one folder. A bundle can have a million wrong leaves, thus a code has one row with a count. */
export type Reasons = {
    note(questions: readonly Question[], code: ReasonCode, first?: number | null, count?: number, origin?: string, isBeyondLoss?: true): void;
    isEmpty(): boolean;
    /**
     * The codes that count. If the log does not prove the leaves of the folder, each person can be their writer. Thus only a
     * conflict that itself says that they are not proven counts.
     */
    codes(isProven: boolean): ReasonCode[];
    /** Adds each reason that counts to `verdict`, all of them for `question` when it is there. */
    addTo(verdict: Pick<BundleVerdict, "results">, isProven: boolean, question?: Question): void;
};

const rowOf = ({ code, folder, origin }: Reason): string => `${code} ${folder} ${origin ?? ""}`;

export function createReasons(folder: string): Reasons {
    const rows = new Map<string, { questions: readonly Question[]; reason: Reason }>();
    const counted = (isProven: boolean): { questions: readonly Question[]; reason: Reason }[] =>
        [...rows.values()].filter(({ reason: { code } }) => isProven || STATES[code] !== "conflict" || CHAIN_CONFLICTS.has(code));
    return {
        note(questions, code, first = null, count = 1, origin, isBeyondLoss) {
            const name = `${code} ${questions.join(" ")} ${origin ?? ""}`;
            const row = rows.get(name);
            if (row === undefined) rows.set(name, { questions, reason: { code, folder, count, first, origin, isBeyondLoss } });
            else {
                row.reason.count += count;
                // One place that a loss can explain is sufficient for the row.
                row.reason.isBeyondLoss &&= isBeyondLoss;
            }
        },
        isEmpty: () => rows.size === 0,
        codes: (isProven) => counted(isProven).map(({ reason }) => reason.code),
        addTo({ results }, isProven, question) {
            const found = counted(isProven);
            for (const target of question === undefined ? QUESTIONS : [question]) {
                const result = results[target];
                const known = new Map(result.reasons.map((reason) => [rowOf(reason), reason]));
                for (const { questions, reason } of found) {
                    if (question === undefined && !questions.includes(target)) continue;
                    const same = known.get(rowOf(reason));
                    if (same !== undefined) same.count += reason.count;
                    else {
                        const row = { ...reason };
                        known.set(rowOf(row), row);
                        result.reasons.push(row);
                    }
                }
                result.state = stateOf(result.reasons.map(({ code }) => code));
            }
        },
    };
}

export const emptyVerdict = (): BundleVerdict => ({
    log: null,
    analysisId: null,
    lastRecord: null,
    documentThrough: null,
    amended: null,
    signers: [],
    gaps: [],
    operators: null,
    results: {
        inclusion: { state: "pass", reasons: [] },
        authorship: { state: "pass", reasons: [] },
        completeness: { state: "pass", reasons: [] },
        freshness: { state: "pass", reasons: [] },
        bytes: { state: "pass", reasons: [] },
        receipts: { state: "pass", reasons: [] },
    },
});

/** A `pass` rests on inclusion: without it, a person can write a new history that no log holds. A receipt rests on the checkpoint only. */
export function requireInclusion(verdict: BundleVerdict): BundleVerdict {
    if (verdict.results.inclusion.state === "pass") return verdict;
    const reasons = createReasons("");
    reasons.note(
        QUESTIONS.filter((question) => (question !== "receipts" || verdict.log === null) && verdict.results[question].state === "pass"),
        "NEEDS_INCLUSION",
    );
    reasons.addTo(verdict, true);
    return verdict;
}

export type BundleSummary = "confirmed" | "cannot confirm" | "failed";

/** A person who keeps no receipt still gets a `confirmed`, and the text then says that no receipt was compared. */
export function bundleSummaryOf({ results }: BundleVerdict): BundleSummary {
    const worst = worstOf(QUESTIONS.map((question) => results[question].state));
    if (worst === "conflict" || worst === "fork") return "failed";
    const isConfirmed = QUESTIONS.every(
        (question) => results[question].state === "pass" || (question === "receipts" && results.receipts.reasons.every(({ code }) => code === "NO_RECEIPT")),
    );
    return isConfirmed ? "confirmed" : "cannot confirm";
}
