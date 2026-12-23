/** The verdict of the verification of a bundle. The meaning of each code is in `vectors/README.md`, "The relations of a bundle". */

export const QUESTIONS = ["inclusion", "authorship", "completeness", "freshness"] as const;
export type Question = (typeof QUESTIONS)[number];

/**
 * `not checked`: evidence is absent, or the verifier cannot read or trust it. `conflict`: two parts that are there do not agree.
 */
export type State = "pass" | "not checked" | "conflict";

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
} as const satisfies Record<string, Exclude<State, "pass">>;

export type ReasonCode = keyof typeof STATES;

const CHAIN_CONFLICTS: ReadonlySet<ReasonCode> = new Set<ReasonCode>(["CHAIN_BROKEN", "PROOF_WRONG"]);

/** `folder` is the path of the chain folder, empty for the analysis. `first` is the `subjectSeq` of the first leaf with the problem, or `null` for a file. */
export type Reason = { code: ReasonCode; folder: string; count: number; first: number | null };

export type BundleVerdict = {
    /** `null` when no checkpoint counts. The caller compares the origin and the analysis with what it expects. */
    log: { origin: string; size: number } | null;
    analysisId: string | null;
    results: Record<Question, { state: State; reasons: Reason[] }>;
};

export function stateOf(codes: readonly ReasonCode[]): State {
    if (codes.length === 0) return "pass";
    return codes.some((code) => STATES[code] === "conflict") ? "conflict" : "not checked";
}

/** The reasons of one folder. A bundle can have a million wrong leaves, thus a code has one row with a count. */
export type Reasons = {
    note(questions: readonly Question[], code: ReasonCode, first?: number | null, count?: number): void;
    isEmpty(): boolean;
    /**
     * The codes that count. If the log does not prove the leaves of the folder, each person can be their writer. Thus only a
     * conflict that itself says that they are not proven counts.
     */
    codes(isProven: boolean): ReasonCode[];
    /** Adds each reason that counts to `verdict`, all of them for `question` when it is there. */
    addTo(verdict: Pick<BundleVerdict, "results">, isProven: boolean, question?: Question): void;
};

export function createReasons(folder: string): Reasons {
    const rows = new Map<string, { questions: readonly Question[]; reason: Reason }>();
    const counted = (isProven: boolean): { questions: readonly Question[]; reason: Reason }[] =>
        [...rows.values()].filter(({ reason: { code } }) => isProven || STATES[code] !== "conflict" || CHAIN_CONFLICTS.has(code));
    return {
        note(questions, code, first = null, count = 1) {
            const name = `${code} ${questions.join(" ")}`;
            const row = rows.get(name);
            if (row === undefined) rows.set(name, { questions, reason: { code, folder, count, first } });
            else row.reason.count += count;
        },
        isEmpty: () => rows.size === 0,
        codes: (isProven) => counted(isProven).map(({ reason }) => reason.code),
        addTo({ results }, isProven, question) {
            for (const { questions, reason } of counted(isProven)) {
                for (const target of question === undefined ? questions : [question]) {
                    const { reasons } = results[target];
                    const same = reasons.find(({ code, folder: other }) => code === reason.code && other === folder);
                    if (same === undefined) reasons.push({ ...reason });
                    else same.count += reason.count;
                    results[target].state = stateOf(reasons.map(({ code }) => code));
                }
            }
        },
    };
}

export const emptyVerdict = (): BundleVerdict => ({
    log: null,
    analysisId: null,
    results: {
        inclusion: { state: "pass", reasons: [] },
        authorship: { state: "pass", reasons: [] },
        completeness: { state: "pass", reasons: [] },
        freshness: { state: "pass", reasons: [] },
    },
});

/** A `pass` rests on inclusion: without it, a person can write a new history that no log holds. */
export function requireInclusion(verdict: BundleVerdict): BundleVerdict {
    if (verdict.results.inclusion.state === "pass") return verdict;
    const reasons = createReasons("");
    reasons.note(
        QUESTIONS.filter((question) => verdict.results[question].state === "pass"),
        "NEEDS_INCLUSION",
    );
    reasons.addTo(verdict, true);
    return verdict;
}
