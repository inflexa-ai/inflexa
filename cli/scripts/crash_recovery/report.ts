import {
    computeExpectedLaunchWindowMissingQNames,
    PERMITTED_PROV_DIFFERENCES,
    type PermittedProvDifference,
    type ProvComparison,
} from "./prov_compare.ts";

/** Measurements from the uninterrupted baseline multi-step analysis run. */
export type BaselineResult = {
    /** Fixed analysis id shared across baseline and crash trials. */
    readonly analysisId: string;
    /** Fixed run id shared across baseline and crash trials. */
    readonly runId: string;
    /** Terminal run status observed in `cortex_runs`. */
    readonly finalStatus: string;
    /** Total wall-clock time of the run from launch to completion (ms). */
    readonly wallClockMs: number;
    /** Total LLM requests observed by the parent mock server. */
    readonly llmCalls: number;
    /** Total prompt + completion tokens observed by the parent mock server. */
    readonly llmTokens: number;
    /** Number of normalized PROV QNames in the stored SQLite document. */
    readonly qnameCount: number;
    /** Sorted normalized QNames in the baseline PROV document (for exact known-divergence verification). */
    readonly baselineQNames?: readonly string[];
    /** Whether `verifyAnalysisIntegrity` returned `valid`. */
    readonly integrityValid: boolean;
    /** Raw `verifyAnalysisIntegrity` status text. */
    readonly integrityStatus: string;
    /** Optional failure detail returned by `verifyAnalysisIntegrity`. */
    readonly integrityDetail?: string | null;
};

/** Measurements from one `SIGKILL` step-boundary trial. */
export type TrialResult = {
    /** Stable trial identifier (e.g. `launch-window`, `step-a:mid-llm`). */
    readonly id: string;
    /** Human-readable description of the sampled kill boundary. */
    readonly boundary: string;
    /** Whether `SIGKILL` was delivered to the launch child process. */
    readonly killed: boolean;
    /** OS signal observed on the exited launch child (expected `"SIGKILL"`). */
    readonly killSignal: string | null;
    /** Whether post-kill Postgres inspection proved the kill landed inside its intended window. */
    readonly windowVerified: boolean;
    /** Diagnostic detail when `windowVerified` is false, or summary of observed post-kill state. */
    readonly windowDetail: string;
    /** True when Postgres showed `cortex_runs` present and `dbos.workflow_status` absent right after `SIGKILL`. */
    readonly inLaunchWindow: boolean;
    /** Run status in `cortex_runs` after the recovery process finished its bounded wait. */
    readonly finalStatus: string;
    /** True when the recovered run reached a terminal non-running state under the original `runId`. */
    readonly resumedToTerminal: boolean;
    /** Total wall-clock duration across launch + kill + recovery (ms). */
    readonly wallClockMs: number;
    /** Total LLM requests observed by the parent mock server across launch and recovery. */
    readonly llmCalls: number;
    /** Total prompt + completion tokens observed across launch and recovery. */
    readonly llmTokens: number;
    /** Exact repeated LLM calls observed by request-identity multiplicity in the mock server. */
    readonly repeatedLlmCalls?: number;
    /** Exact repeated LLM tokens observed by request-identity multiplicity in the mock server. */
    readonly repeatedLlmTokens?: number;
    /** Whether `verifyAnalysisIntegrity` returned `valid` after recovery. */
    readonly integrityValid: boolean;
    /** Raw `verifyAnalysisIntegrity` status text after recovery. */
    readonly integrityStatus: string;
    /** Optional failure detail returned by `verifyAnalysisIntegrity`. */
    readonly integrityDetail?: string | null;
    /** Optional DBOS workflow error message captured from `dbos.workflow_status`. */
    readonly dbosError?: string | null;
    /** Optional Postgres inspection error observed during poll/window classification. */
    readonly inspectionError?: string | null;
    /** Count of rows in `cortex_runs` after recovery (expected `1` under the original `runId`). */
    readonly runRowCount?: number | null;
    /** Whether the recovery worker confirmed the run settled under the original `runId`. */
    readonly recoveredRunIdMatches?: boolean;
    /** Comparison against the uninterrupted baseline PROV document, or `null` if parsing/read failed. */
    readonly prov: ProvComparison | null;
    /** Non-null when PROV could not be read or parsed. */
    readonly provError: string | null;
};

/** One explicitly tracked known divergence annotated with its GitHub issue. */
export type KnownDivergenceSpec = {
    /** Exact trial id to match. */
    readonly trialId: string;
    /** Tracking issue reference (e.g. `inflexa#623`). */
    readonly issue: string;
    /** Compact table label (e.g. `known (#623)`). */
    readonly label: string;
    /** Exact failure-signature predicate so unrelated regressions in the same trial still fail. */
    readonly matches: (baseline: BaselineResult, trial: TrialResult) => boolean;
};

const ANALYSIS_CREATED_QNAME_COUNT = 6;

function arraysEqual(a: readonly string[], b: readonly string[]): boolean {
    if (a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
        if (a[i] !== b[i]) return false;
    }
    return true;
}

/**
 * Explicit known-divergence registry. Remove an entry when its tracking issue lands so
 * the suite becomes strict for that boundary with no CLI flag.
 */
export const KNOWN_DIVERGENCES: readonly KnownDivergenceSpec[] = [
    {
        trialId: "launch-window",
        issue: "inflexa#623",
        label: "known (#623)",
        matches: (baseline, trial) => {
            if (
                !trial.killed ||
                trial.killSignal !== "SIGKILL" ||
                !trial.windowVerified ||
                !trial.inLaunchWindow ||
                trial.finalStatus !== "running" ||
                trial.resumedToTerminal ||
                !trial.integrityValid ||
                trial.llmCalls !== 0 ||
                trial.llmTokens !== 0 ||
                (trial.dbosError !== undefined && trial.dbosError !== null) ||
                (trial.inspectionError !== undefined && trial.inspectionError !== null) ||
                (trial.runRowCount !== undefined && trial.runRowCount !== null && trial.runRowCount !== 1) ||
                trial.recoveredRunIdMatches === false ||
                trial.provError !== null ||
                trial.prov === null
            ) {
                return false;
            }
            const prov = trial.prov;
            if (
                prov.specViolations.length !== 0 ||
                prov.extraQNames.length !== 0 ||
                prov.recordDiffs.length !== 0 ||
                prov.candidateQNameCount !== ANALYSIS_CREATED_QNAME_COUNT
            ) {
                return false;
            }
            // Compare the complete expected missing QName set whenever baseline QNames are known.
            if (baseline.baselineQNames !== undefined) {
                const expectedMissing = computeExpectedLaunchWindowMissingQNames(baseline.baselineQNames, baseline.analysisId);
                return expectedMissing.length > 0 && arraysEqual(prov.missingQNames, expectedMissing);
            }
            const expectedMissingCount = baseline.qnameCount - ANALYSIS_CREATED_QNAME_COUNT;
            return (
                expectedMissingCount > 0 &&
                prov.missingQNames.length === expectedMissingCount &&
                prov.missingQNames.includes(`activity:inflexa:run-${baseline.runId}`) &&
                prov.missingQNames.includes(`activity:inflexa:step-${baseline.runId}-step-a`) &&
                prov.missingQNames.includes(`activity:inflexa:step-${baseline.runId}-step-b`) &&
                prov.missingQNames.every((q) => !q.startsWith(`entity:inflexa:analysis-${baseline.analysisId}`))
            );
        },
    },
];

/** Verdict of one boundary trial after applying {@link KNOWN_DIVERGENCES}. */
export type TrialEvaluation = {
    /** Underlying trial measurements. */
    readonly trial: TrialResult;
    /** Outcome classification. */
    readonly outcome: "pass" | "known-divergence" | "fail";
    /** Short label printed in the summary table (`ok`, `known (#623)`, or `DIVERGED`). */
    readonly verdictLabel: string;
    /** Tracking issue if `outcome === "known-divergence"`. */
    readonly knownIssue: string | null;
    /** Exact list of divergence or error reasons (empty on `pass`). */
    readonly reasons: readonly string[];
    /** Repeated LLM calls observed by request-identity multiplicity (or net delta above baseline). */
    readonly repeatedLlmCalls: number;
    /** Repeated LLM tokens observed by request-identity multiplicity (or net delta above baseline). */
    readonly repeatedLlmTokens: number;
    /** Wall-clock overhead vs baseline in ms. */
    readonly wallClockOverheadMs: number;
    /** Wall-clock overhead vs baseline in percent. */
    readonly wallClockOverheadPct: number;
};

/** Measurements from the approval-pause `SIGKILL` arm. */
export type ApprovalArmResult = {
    /** Whether `SIGKILL` was delivered while the approval ask was pending. */
    readonly killed: boolean;
    /** OS signal observed on the killed launch child (expected `"SIGKILL"`). */
    readonly killSignal: string | null;
    /** Whether post-kill Postgres confirmed the ask was `pending` and the turn workflow was `PENDING`. */
    readonly windowVerified: boolean;
    /** Diagnostic note on post-kill Postgres state. */
    readonly windowDetail: string;
    /** Status of the interrupted ask row in `cortex_asks` after recovery wait. */
    readonly pendingAskStatus: string;
    /** Count of unresolved `pending` asks remaining for the interrupted thread after recovery. */
    readonly remainingPendingAsks: number;
    /** Count of `cortex_ask_grants` rows present for `(analysis, grant_key, user)` after recovery. */
    readonly standingGrantCount: number;
    /** Status recorded on the post-restart ask row for the granted key. */
    readonly standingAskStatus: string | null;
    /** Reply kind recorded on the post-restart ask row for the granted key (expected `"always"`). */
    readonly standingAskReply: string | null;
    /** Number of times the guarded tool executed in the recovery process without prompting. */
    readonly guardedCallsInRecovery: number;
    /** Terminal DBOS status of the interrupted Turn 2 workflow after recovery (expected `"SUCCESS"`). */
    readonly turn2FinalStatus: string | null;
    /** Total wall-clock duration of the approval-pause arm (ms). */
    readonly wallClockMs: number;
};

/** Evaluated verdict of the approval-pause arm. */
export type ApprovalArmEvaluation = {
    /** Underlying approval-arm measurements. */
    readonly result: ApprovalArmResult;
    /** True when pending ask expired, Turn 2 settled to SUCCESS, and standing grant survived. */
    readonly passed: boolean;
    /** Exact list of failed assertions (empty when `passed` is true). */
    readonly reasons: readonly string[];
};

/** Aggregate durability, provenance, and cost metrics across the full suite. */
export type AggregateMetrics = {
    /** Total `SIGKILL` boundary trials executed. */
    readonly totalTrials: number;
    /** Trials targeting checkpointed boundaries (excluding the launch-window arm). */
    readonly checkpointedTrials: number;
    /** Verified-SIGKILL trials whose kill landed inside an uncheckpointed launch window. */
    readonly launchWindowKills: number;
    /** Fraction of kills landing in an uncheckpointed launch window (`launchWindowKills / totalTrials`). */
    readonly launchWindowFraction: number;
    /** Verified-SIGKILL trials that resumed to a terminal state under the original `runId` with 1 run row. */
    readonly resumedCount: number;
    /** Overall resumption rate (`resumedCount / totalTrials`). */
    readonly resumptionRate: number;
    /** Verified-SIGKILL checkpointed trials that resumed to a terminal state under the original `runId`. */
    readonly checkpointedResumedCount: number;
    /** Checkpointed-boundary resumption rate (`checkpointedResumedCount / checkpointedTrials`). */
    readonly checkpointedResumptionRate: number;
    /** Verified-SIGKILL trials matching baseline QName set with zero spec violations. */
    readonly qnameEqualCount: number;
    /** Verified-SIGKILL trials matching baseline canonical PROV-JSON bytes with zero spec violations. */
    readonly canonicalBytesEqualCount: number;
    /** Verified-SIGKILL trials matching baseline insertion-order normalized PROV-JSON bytes. */
    readonly rawOrderBytesEqualCount: number;
    /** Verified-SIGKILL trials with `verifyAnalysisIntegrity === valid`. */
    readonly integrityValidCount: number;
    /** Sum of repeated LLM calls across all trials. */
    readonly totalRepeatedLlmCalls: number;
    /** Sum of repeated LLM tokens across all trials. */
    readonly totalRepeatedLlmTokens: number;
    /** Mean wall-clock overhead (ms) across verified-SIGKILL resumed trials relative to baseline. */
    readonly meanWallClockOverheadMs: number;
    /** Mean wall-clock overhead (%) across verified-SIGKILL resumed trials relative to baseline. */
    readonly meanWallClockOverheadPct: number;
    /** Count of trials matched by {@link KNOWN_DIVERGENCES}. */
    readonly knownDivergenceCount: number;
    /** Count of unexpected failures across baseline, boundary trials, approval arm, and cleanup. */
    readonly unexpectedFailureCount: number;
};

/** Complete machine-readable report emitted by the suite. */
export type SuiteReport = {
    /** ISO-8601 UTC timestamp when the report was generated. */
    readonly generatedAt: string;
    /** Uninterrupted baseline run measurements. */
    readonly baseline: BaselineResult;
    /** Baseline validation failure reasons (empty when baseline is valid). */
    readonly baselineErrors: readonly string[];
    /** Evaluated step-boundary `SIGKILL` trials. */
    readonly trials: readonly TrialEvaluation[];
    /** Aggregate durability and cost metrics. */
    readonly metrics: AggregateMetrics;
    /** Evaluated approval-pause `SIGKILL` arm, or `null` if baseline failed before arms ran. */
    readonly approvalArm: ApprovalArmEvaluation | null;
    /** Cleanup failures recorded during trial teardown or container/DB removal. */
    readonly cleanupFailures: readonly string[];
    /** Permitted PROV differences normalized during comparison. */
    readonly permittedDifferences: readonly PermittedProvDifference[];
    /** Process exit code (`0` when `metrics.unexpectedFailureCount === 0`, else `1`). */
    readonly exitCode: 0 | 1;
};

function isVerifiedSigkill(trial: TrialResult): boolean {
    return trial.killed && trial.killSignal === "SIGKILL" && trial.windowVerified && (trial.inspectionError ?? null) === null;
}

function isVerifiedResumed(trial: TrialResult): boolean {
    return (
        isVerifiedSigkill(trial) &&
        trial.resumedToTerminal &&
        trial.recoveredRunIdMatches !== false &&
        (trial.runRowCount === undefined || trial.runRowCount === null || trial.runRowCount === 1)
    );
}

/** Evaluate one boundary trial against durability, provenance, and known-divergence rules. */
export function evaluateTrial(
    baseline: BaselineResult,
    trial: TrialResult,
    knownList: readonly KnownDivergenceSpec[] = KNOWN_DIVERGENCES,
): TrialEvaluation {
    const reasons: string[] = [];
    if (!trial.killed || trial.killSignal !== "SIGKILL") {
        reasons.push(`kill did not land with SIGKILL (killed=${String(trial.killed)}, signal=${String(trial.killSignal)})`);
    }
    if (trial.inspectionError !== undefined && trial.inspectionError !== null) {
        reasons.push(`post-kill Postgres inspection error: ${trial.inspectionError}`);
    }
    if (!trial.windowVerified) {
        reasons.push(`kill window unverified: ${trial.windowDetail}`);
    }
    if (trial.recoveredRunIdMatches === false) {
        reasons.push(`recovered runId did not match original ${baseline.runId}`);
    }
    if (trial.runRowCount !== undefined && trial.runRowCount !== null && trial.runRowCount !== 1) {
        reasons.push(`cortex_runs row count=${trial.runRowCount} (expected 1)`);
    }
    if (!trial.resumedToTerminal || trial.finalStatus !== baseline.finalStatus) {
        const errSuffix = trial.dbosError ? ` (${trial.dbosError})` : "";
        reasons.push(`status=${trial.finalStatus}${errSuffix} (expected ${baseline.finalStatus})`);
    }
    if (!trial.integrityValid) {
        const detail = trial.integrityDetail ? `: ${trial.integrityDetail}` : "";
        reasons.push(`integrity=${trial.integrityStatus}${detail}`);
    }
    if (trial.provError !== null) {
        reasons.push(`prov read/parse error: ${trial.provError}`);
    } else if (trial.prov === null) {
        reasons.push("missing PROV comparison result");
    } else {
        if (trial.prov.specViolations.length > 0) {
            reasons.push(`spec violations (${trial.prov.specViolations.length}): ${trial.prov.specViolations.join("; ")}`);
        }
        if (trial.prov.missingQNames.length > 0 || trial.prov.extraQNames.length > 0) {
            reasons.push(`QName mismatch (missing=${trial.prov.missingQNames.length}, extra=${trial.prov.extraQNames.length})`);
        } else if (!trial.prov.qnameEqual && trial.prov.specViolations.length === 0) {
            reasons.push("QName sets differ");
        }
        if (trial.prov.recordDiffs.length > 0) {
            reasons.push(`canonical PROV bytes differ (recordDiffs=${trial.prov.recordDiffs.length})`);
        } else if (!trial.prov.canonicalBytesEqual && trial.prov.specViolations.length === 0) {
            reasons.push(`canonical PROV bytes differ (missing=${trial.prov.missingQNames.length}, extra=${trial.prov.extraQNames.length})`);
        }
    }

    // Prefer exact request-identity retry counts from the mock server so failed trials that stop below
    // baseline totals still report repeated requests accurately (rule R8).
    const repeatedLlmCalls = Math.max(trial.repeatedLlmCalls ?? 0, Math.max(0, trial.llmCalls - baseline.llmCalls));
    const repeatedLlmTokens = Math.max(trial.repeatedLlmTokens ?? 0, Math.max(0, trial.llmTokens - baseline.llmTokens));
    const wallClockOverheadMs = trial.wallClockMs - baseline.wallClockMs;
    const wallClockOverheadPct = baseline.wallClockMs > 0 ? (wallClockOverheadMs / baseline.wallClockMs) * 100 : 0;

    if (reasons.length === 0) {
        return {
            trial,
            outcome: "pass",
            verdictLabel: "ok",
            knownIssue: null,
            reasons: [],
            repeatedLlmCalls,
            repeatedLlmTokens,
            wallClockOverheadMs,
            wallClockOverheadPct,
        };
    }

    const matchedKnown = knownList.find((spec) => spec.trialId === trial.id && spec.matches(baseline, trial));
    if (matchedKnown !== undefined) {
        return {
            trial,
            outcome: "known-divergence",
            verdictLabel: matchedKnown.label,
            knownIssue: matchedKnown.issue,
            reasons,
            repeatedLlmCalls,
            repeatedLlmTokens,
            wallClockOverheadMs,
            wallClockOverheadPct,
        };
    }

    return {
        trial,
        outcome: "fail",
        verdictLabel: "DIVERGED",
        knownIssue: null,
        reasons,
        repeatedLlmCalls,
        repeatedLlmTokens,
        wallClockOverheadMs,
        wallClockOverheadPct,
    };
}

/** Evaluate the approval-pause `SIGKILL` arm (rule R9). */
export function evaluateApprovalArm(result: ApprovalArmResult): ApprovalArmEvaluation {
    const reasons: string[] = [];
    if (!result.killed || result.killSignal !== "SIGKILL") {
        reasons.push(`approval child did not exit with SIGKILL (killed=${String(result.killed)}, signal=${String(result.killSignal)})`);
    }
    if (!result.windowVerified) {
        reasons.push(`approval pause window unverified: ${result.windowDetail}`);
    }
    if (result.pendingAskStatus !== "expired") {
        reasons.push(`interrupted pending ask status=${result.pendingAskStatus} (expected expired)`);
    }
    if (result.remainingPendingAsks !== 0) {
        reasons.push(`remaining pending asks=${result.remainingPendingAsks} (expected 0)`);
    }
    if (result.turn2FinalStatus !== "SUCCESS") {
        reasons.push(`interrupted Turn 2 workflow status=${String(result.turn2FinalStatus)} (expected SUCCESS)`);
    }
    if (result.standingGrantCount < 1) {
        reasons.push(`standing grants after restart=${result.standingGrantCount} (expected >= 1)`);
    }
    if (result.standingAskStatus !== "resolved" || result.standingAskReply !== "always") {
        reasons.push(`post-restart granted ask=${String(result.standingAskStatus)}/${String(result.standingAskReply)} (expected resolved/always)`);
    }
    if (result.guardedCallsInRecovery !== 1) {
        reasons.push(`guarded calls in recovery=${result.guardedCallsInRecovery} (expected 1)`);
    }
    return { result, passed: reasons.length === 0, reasons };
}

/** Build the full suite report and compute aggregate metrics and exit code. */
export function buildSuiteReport(
    baseline: BaselineResult,
    trials: readonly TrialResult[],
    approvalArmResult: ApprovalArmResult | null,
    knownList: readonly KnownDivergenceSpec[] = KNOWN_DIVERGENCES,
    generatedAt: string = new Date().toISOString(),
    cleanupFailures: readonly string[] = [],
    extraBaselineErrors: readonly string[] = [],
): SuiteReport {
    const evaluatedTrials = trials.map((t) => evaluateTrial(baseline, t, knownList));
    const approvalArm = approvalArmResult !== null ? evaluateApprovalArm(approvalArmResult) : null;

    const baselineErrors: string[] = [...extraBaselineErrors];
    if (baseline.finalStatus !== "completed") {
        baselineErrors.push(`baseline status=${baseline.finalStatus} (expected completed)`);
    }
    if (!baseline.integrityValid) {
        const detail = baseline.integrityDetail ? `: ${baseline.integrityDetail}` : "";
        baselineErrors.push(`baseline integrity=${baseline.integrityStatus}${detail}`);
    }

    const totalTrials = evaluatedTrials.length;
    const launchWindowKills = evaluatedTrials.filter((e) => isVerifiedSigkill(e.trial) && e.trial.inLaunchWindow).length;
    const checkpointed = evaluatedTrials.filter((e) => e.trial.id !== "launch-window" && !e.trial.inLaunchWindow);
    const checkpointedTrials = checkpointed.length;

    // Only verified SIGKILL trials count toward resumption, integrity, and PROV equality aggregates (rules R1, R7).
    const verifiedResumed = evaluatedTrials.filter((e) => isVerifiedResumed(e.trial));
    const resumedCount = verifiedResumed.length;
    const checkpointedResumedCount = checkpointed.filter((e) => isVerifiedResumed(e.trial)).length;

    const qnameEqualCount = evaluatedTrials.filter((e) => isVerifiedSigkill(e.trial) && e.trial.prov?.qnameEqual === true).length;
    const canonicalBytesEqualCount = evaluatedTrials.filter((e) => isVerifiedSigkill(e.trial) && e.trial.prov?.canonicalBytesEqual === true).length;
    const rawOrderBytesEqualCount = evaluatedTrials.filter((e) => isVerifiedSigkill(e.trial) && e.trial.prov?.rawOrderBytesEqual === true).length;
    const integrityValidCount = evaluatedTrials.filter((e) => isVerifiedSigkill(e.trial) && e.trial.integrityValid).length;

    const totalRepeatedLlmCalls = evaluatedTrials.reduce((sum, e) => sum + e.repeatedLlmCalls, 0);
    const totalRepeatedLlmTokens = evaluatedTrials.reduce((sum, e) => sum + e.repeatedLlmTokens, 0);

    const meanWallClockOverheadMs =
        verifiedResumed.length > 0 ? verifiedResumed.reduce((sum, e) => sum + e.wallClockOverheadMs, 0) / verifiedResumed.length : 0;
    const meanWallClockOverheadPct =
        verifiedResumed.length > 0 ? verifiedResumed.reduce((sum, e) => sum + e.wallClockOverheadPct, 0) / verifiedResumed.length : 0;

    const knownDivergenceCount = evaluatedTrials.filter((e) => e.outcome === "known-divergence").length;
    const unexpectedFailureCount =
        (baselineErrors.length > 0 ? 1 : 0) +
        evaluatedTrials.filter((e) => e.outcome === "fail").length +
        (approvalArm !== null && !approvalArm.passed ? 1 : 0) +
        cleanupFailures.length;

    const metrics: AggregateMetrics = {
        totalTrials,
        checkpointedTrials,
        launchWindowKills,
        launchWindowFraction: totalTrials > 0 ? launchWindowKills / totalTrials : 0,
        resumedCount,
        resumptionRate: totalTrials > 0 ? resumedCount / totalTrials : 0,
        checkpointedResumedCount,
        checkpointedResumptionRate: checkpointedTrials > 0 ? checkpointedResumedCount / checkpointedTrials : 0,
        qnameEqualCount,
        canonicalBytesEqualCount,
        rawOrderBytesEqualCount,
        integrityValidCount,
        totalRepeatedLlmCalls,
        totalRepeatedLlmTokens,
        meanWallClockOverheadMs,
        meanWallClockOverheadPct,
        knownDivergenceCount,
        unexpectedFailureCount,
    };

    return {
        generatedAt,
        baseline,
        baselineErrors,
        trials: evaluatedTrials,
        metrics,
        approvalArm,
        cleanupFailures: [...cleanupFailures],
        permittedDifferences: PERMITTED_PROV_DIFFERENCES,
        exitCode: unexpectedFailureCount === 0 ? 0 : 1,
    };
}

function pct(ratio: number): string {
    return `${(ratio * 100).toFixed(1)}%`;
}

function signedMs(ms: number): string {
    const rounded = Math.round(ms);
    return rounded >= 0 ? `+${rounded}ms` : `${rounded}ms`;
}

function signedPct(value: number): string {
    return value >= 0 ? `+${value.toFixed(1)}%` : `${value.toFixed(1)}%`;
}

function yesNo(value: boolean | undefined): string {
    if (value === undefined) return "n/a";
    return value ? "yes" : "NO";
}

function escapeCell(text: string): string {
    return text.replaceAll("|", "\\|").replaceAll("\n", " ");
}

/** Render the structured Markdown summary report printed to stdout and optionally written to `--md`. */
export function renderMarkdownReport(report: SuiteReport): string {
    const { baseline, baselineErrors, trials, metrics, approvalArm, cleanupFailures, permittedDifferences } = report;
    const lines: string[] = [];

    lines.push("# SIGKILL Crash-Recovery & PROV Byte-Equality Summary");
    lines.push("");
    lines.push(
        `Baseline: \`${baseline.analysisId}\` / \`${baseline.runId}\` — status=\`${baseline.finalStatus}\`, ` +
            `wall=${Math.round(baseline.wallClockMs)}ms, llmCalls=${baseline.llmCalls}, llmTokens=${baseline.llmTokens}, ` +
            `qnames=${baseline.qnameCount}, integrity=\`${baseline.integrityStatus}\``,
    );
    lines.push("");
    lines.push("## Step-Boundary SIGKILL Battery");
    lines.push("");
    lines.push(
        "| Trial | Boundary | SIGKILL | Window | Launch Win | Status | QNames | Canonical | Raw Order | Integrity | +Calls | +Tokens | Overhead | Verdict | Detail |",
    );
    lines.push("| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |");

    for (const entry of trials) {
        const t = entry.trial;
        const detail = entry.reasons.length === 0 ? "—" : entry.reasons.join("; ");
        const overhead = isVerifiedResumed(t)
            ? `${signedMs(entry.wallClockOverheadMs)} (${signedPct(entry.wallClockOverheadPct)})`
            : "n/a";
        lines.push(
            `| ${escapeCell(t.id)} | ${escapeCell(t.boundary)} | ${yesNo(t.killed && t.killSignal === "SIGKILL")} | ${yesNo(t.windowVerified)} | ${yesNo(t.inLaunchWindow)} | ${escapeCell(t.finalStatus)} | ${yesNo(t.prov?.qnameEqual)} | ${yesNo(t.prov?.canonicalBytesEqual)} | ${yesNo(t.prov?.rawOrderBytesEqual)} | ${yesNo(t.integrityValid)} | +${entry.repeatedLlmCalls} | +${entry.repeatedLlmTokens} | ${overhead} | ${escapeCell(entry.verdictLabel)} | ${escapeCell(detail)} |`,
        );
    }

    lines.push("");
    lines.push("## Aggregate Metrics");
    lines.push("");
    lines.push("| Metric | Value |");
    lines.push("| --- | --- |");
    lines.push(`| Resumption rate (all trials) | ${metrics.resumedCount}/${metrics.totalTrials} (${pct(metrics.resumptionRate)}) |`);
    lines.push(
        `| Resumption rate (checkpointed boundaries) | ${metrics.checkpointedResumedCount}/${metrics.checkpointedTrials} (${pct(metrics.checkpointedResumptionRate)}) |`,
    );
    lines.push(
        `| PROV QName-set equality | ${metrics.qnameEqualCount}/${metrics.totalTrials} (${pct(metrics.totalTrials > 0 ? metrics.qnameEqualCount / metrics.totalTrials : 0)}) |`,
    );
    lines.push(
        `| Canonical PROV-JSON byte equality | ${metrics.canonicalBytesEqualCount}/${metrics.totalTrials} (${pct(metrics.totalTrials > 0 ? metrics.canonicalBytesEqualCount / metrics.totalTrials : 0)}) |`,
    );
    lines.push(
        `| Raw-order normalized byte equality | ${metrics.rawOrderBytesEqualCount}/${metrics.totalTrials} (${pct(metrics.totalTrials > 0 ? metrics.rawOrderBytesEqualCount / metrics.totalTrials : 0)}) |`,
    );
    lines.push(`| PROV integrity valid | ${metrics.integrityValidCount}/${metrics.totalTrials} |`);
    lines.push(`| Repeated LLM calls / tokens | +${metrics.totalRepeatedLlmCalls} calls / +${metrics.totalRepeatedLlmTokens} tokens |`);
    lines.push(`| Mean wall-clock overhead (resumed trials) | ${signedMs(metrics.meanWallClockOverheadMs)} (${signedPct(metrics.meanWallClockOverheadPct)}) |`);
    lines.push(
        `| Kills in uncheckpointed launch window | ${metrics.launchWindowKills}/${metrics.totalTrials} (${pct(metrics.launchWindowFraction)}) |`,
    );
    lines.push(`| Known divergences | ${metrics.knownDivergenceCount} |`);
    lines.push(`| Unexpected failures | ${metrics.unexpectedFailureCount} |`);

    lines.push("");
    lines.push("## Approval-Pause SIGKILL Arm");
    lines.push("");
    if (approvalArm === null) {
        lines.push("_Skipped because uninterrupted baseline failed._");
    } else {
        lines.push("| Check | Observed | Expected |");
        lines.push("| --- | --- | --- |");
        const a = approvalArm.result;
        lines.push(`| Host terminated by SIGKILL | ${yesNo(a.killed && a.killSignal === "SIGKILL")} (${String(a.killSignal)}) | yes (SIGKILL) |`);
        lines.push(`| Pending pause window verified | ${yesNo(a.windowVerified)} (${escapeCell(a.windowDetail)}) | yes |`);
        lines.push(`| Interrupted pending ask after recovery | \`${escapeCell(a.pendingAskStatus)}\` | \`expired\` |`);
        lines.push(`| Remaining pending asks | ${a.remainingPendingAsks} | 0 |`);
        lines.push(`| Turn 2 workflow after expiry | \`${escapeCell(String(a.turn2FinalStatus))}\` | \`SUCCESS\` |`);
        lines.push(`| Surviving standing grants | ${a.standingGrantCount} | >= 1 |`);
        lines.push(`| Post-restart granted ask resolution | \`${String(a.standingAskStatus)}\` / \`${String(a.standingAskReply)}\` | \`resolved\` / \`always\` |`);
        lines.push(`| Guarded tool calls in recovery process | ${a.guardedCallsInRecovery} | 1 |`);
        lines.push(`| Approval-arm verdict | ${approvalArm.passed ? "ok" : `FAILED (${escapeCell(approvalArm.reasons.join("; "))})`} | ok |`);
    }

    const diverged = trials.filter((e) => e.outcome !== "pass");
    if (baselineErrors.length > 0 || diverged.length > 0 || cleanupFailures.length > 0) {
        lines.push("");
        lines.push("## Divergence Details");
        lines.push("");
        for (const errMsg of baselineErrors) {
            lines.push(`- **baseline** (FAILED): ${errMsg}`);
        }
        for (const entry of diverged) {
            lines.push(`- **${entry.trial.id}** (${entry.verdictLabel}): ${entry.reasons.join("; ")}`);
            if (entry.trial.prov !== null) {
                if (entry.trial.prov.missingQNames.length > 0) {
                    lines.push(`  - Missing QNames (${entry.trial.prov.missingQNames.length}): ${entry.trial.prov.missingQNames.join(", ")}`);
                }
                if (entry.trial.prov.extraQNames.length > 0) {
                    lines.push(`  - Extra QNames (${entry.trial.prov.extraQNames.length}): ${entry.trial.prov.extraQNames.join(", ")}`);
                }
                if (entry.trial.prov.recordDiffs.length > 0) {
                    lines.push(`  - Differing records (${entry.trial.prov.recordDiffs.length}):`);
                    for (const diff of entry.trial.prov.recordDiffs) {
                        lines.push(`    - \`${diff.key}\`: baseline=\`${diff.baseline}\` candidate=\`${diff.candidate}\``);
                    }
                }
            }
        }
        for (const failure of cleanupFailures) {
            lines.push(`- **cleanup** (FAILED): ${failure}`);
        }
    }

    lines.push("");
    lines.push("## Permitted PROV-JSON Differences (`prov-kernel/SPEC.md`)");
    lines.push("");
    for (const item of permittedDifferences) {
        lines.push(`- **${item.name}:** ${item.rule}`);
    }

    return `${lines.join("\n")}\n`;
}
