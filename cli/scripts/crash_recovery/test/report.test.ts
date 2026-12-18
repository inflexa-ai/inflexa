import { describe, expect, test } from "bun:test";

import type { ProvComparison } from "../prov_compare.ts";
import {
    buildSuiteReport,
    evaluateApprovalArm,
    evaluateTrial,
    KNOWN_DIVERGENCES,
    renderMarkdownReport,
    type ApprovalArmResult,
    type BaselineResult,
    type KnownDivergenceSpec,
    type TrialResult,
} from "../report.ts";

function makeLaunchWindowMissingQNames(): string[] {
    const core = [
        "activity:inflexa:run-01950000-0000-7000-8000-000000000001",
        "activity:inflexa:step-01950000-0000-7000-8000-000000000001-step-a",
        "activity:inflexa:step-01950000-0000-7000-8000-000000000001-step-b",
    ];
    while (core.length < 58) {
        core.push(`entity:inflexa:file-missing-${String(core.length).padStart(2, "0")}`);
    }
    return core.sort();
}

const ANALYSIS_CREATED_QNAMES = [
    "activity:inflexa:action-<N1>",
    "agent:inflexa:agent-anonymous",
    "entity:inflexa:analysis-analysis-fixed",
    "wasAssociatedWith:_:{a}",
    "wasAttributedTo:_:{b}",
    "wasGeneratedBy:_:{c}",
];

const BASELINE_QNAMES = [...ANALYSIS_CREATED_QNAMES, ...makeLaunchWindowMissingQNames()].sort();

const BASELINE: BaselineResult = {
    analysisId: "analysis-fixed",
    runId: "01950000-0000-7000-8000-000000000001",
    finalStatus: "completed",
    wallClockMs: 5000,
    llmCalls: 15,
    llmTokens: 1875,
    qnameCount: BASELINE_QNAMES.length,
    baselineQNames: BASELINE_QNAMES,
    integrityValid: true,
    integrityStatus: "valid",
    integrityDetail: null,
};

const MATCHING_PROV: ProvComparison = {
    qnameEqual: true,
    canonicalBytesEqual: true,
    rawOrderBytesEqual: true,
    baselineQNameCount: 64,
    candidateQNameCount: 64,
    missingQNames: [],
    extraQNames: [],
    recordDiffs: [],
    specViolations: [],
};

function makeLaunchWindowProv(overrides?: Partial<ProvComparison>): ProvComparison {
    return {
        qnameEqual: false,
        canonicalBytesEqual: false,
        rawOrderBytesEqual: false,
        baselineQNameCount: 64,
        candidateQNameCount: 6,
        missingQNames: makeLaunchWindowMissingQNames(),
        extraQNames: [],
        recordDiffs: [],
        specViolations: [],
        ...overrides,
    };
}

function makeTrial(overrides?: Partial<TrialResult>): TrialResult {
    return {
        id: "step-a:exec",
        boundary: "after step-a execute_command",
        killed: true,
        killSignal: "SIGKILL",
        windowVerified: true,
        windowDetail: "target step committed before downstream step",
        inLaunchWindow: false,
        finalStatus: "completed",
        resumedToTerminal: true,
        wallClockMs: 7000,
        llmCalls: 15,
        llmTokens: 1875,
        repeatedLlmCalls: 0,
        repeatedLlmTokens: 0,
        integrityValid: true,
        integrityStatus: "valid",
        integrityDetail: null,
        dbosError: null,
        inspectionError: null,
        runRowCount: 1,
        recoveredRunIdMatches: true,
        prov: MATCHING_PROV,
        provError: null,
        ...overrides,
    };
}

function makeApproval(overrides?: Partial<ApprovalArmResult>): ApprovalArmResult {
    return {
        killed: true,
        killSignal: "SIGKILL",
        windowVerified: true,
        windowDetail: "ask=pending wf=PENDING",
        pendingAskStatus: "expired",
        remainingPendingAsks: 0,
        standingGrantCount: 1,
        standingAskStatus: "resolved",
        standingAskReply: "always",
        guardedCallsInRecovery: 1,
        turn2FinalStatus: "SUCCESS",
        wallClockMs: 4200,
        ...overrides,
    };
}

const FIXTURE_KNOWN_SPEC: KnownDivergenceSpec = {
    trialId: "launch-window",
    issue: "inflexa#9999",
    label: "known (#9999)",
    matches: (baseline, trial) => {
        if (!trial.killed || trial.killSignal !== "SIGKILL" || !trial.windowVerified || !trial.inLaunchWindow || !trial.integrityValid || trial.prov === null) {
            return false;
        }
        if (trial.prov.recordDiffs.length !== 0 || trial.prov.candidateQNameCount !== 6 || baseline.baselineQNames === undefined) {
            return false;
        }
        const expectedMissing = baseline.baselineQNames.filter((q) => !ANALYSIS_CREATED_QNAMES.includes(q)).sort();
        return (
            trial.prov.missingQNames.length === expectedMissing.length &&
            trial.prov.missingQNames.every((qn, idx) => qn === expectedMissing[idx])
        );
    },
};

describe("evaluateTrial and known-divergence signature matching (rules R1, R6, R7, R8, R10)", () => {
    test("passes a clean SIGKILL recovery and computes repeated LLM tokens and wall-clock overhead", () => {
        const evaluated = evaluateTrial(
            BASELINE,
            makeTrial({ id: "step-a:mid-llm", llmCalls: 16, llmTokens: 2000, repeatedLlmCalls: 1, repeatedLlmTokens: 125, wallClockMs: 7500 }),
        );
        expect(evaluated.outcome).toBe("pass");
        expect(evaluated.verdictLabel).toBe("ok");
        expect(evaluated.repeatedLlmCalls).toBe(1);
        expect(evaluated.repeatedLlmTokens).toBe(125);
        expect(evaluated.wallClockOverheadMs).toBe(2500);
        expect(evaluated.wallClockOverheadPct).toBeCloseTo(50, 5);
    });

    test("fails when SIGKILL did not land, window was unverified, inspection failed, or runId/row count diverged", () => {
        const notKilled = evaluateTrial(BASELINE, makeTrial({ killed: false, killSignal: null }));
        expect(notKilled.outcome).toBe("fail");
        expect(notKilled.reasons[0]).toContain("SIGKILL");

        const badWindow = evaluateTrial(BASELINE, makeTrial({ windowVerified: false, windowDetail: "mark-complete already committed" }));
        expect(badWindow.outcome).toBe("fail");
        expect(badWindow.reasons[0]).toContain("window unverified");

        const dbErr = evaluateTrial(BASELINE, makeTrial({ inspectionError: "connection terminated" }));
        expect(dbErr.outcome).toBe("fail");
        expect(dbErr.reasons).toContain("post-kill Postgres inspection error: connection terminated");

        const wrongRun = evaluateTrial(BASELINE, makeTrial({ recoveredRunIdMatches: false, runRowCount: 2 }));
        expect(wrongRun.outcome).toBe("fail");
        expect(wrongRun.reasons).toContain(`recovered runId did not match original ${BASELINE.runId}`);
        expect(wrongRun.reasons).toContain("cortex_runs row count=2 (expected 1)");
    });

    test("surfaces integrityDetail, provError, null prov, and specViolations independently (rule R6)", () => {
        const badSig = evaluateTrial(
            BASELINE,
            makeTrial({ integrityValid: false, integrityStatus: "tampered", integrityDetail: "chain hash mismatch" }),
        );
        expect(badSig.outcome).toBe("fail");
        expect(badSig.reasons).toContain("integrity=tampered: chain hash mismatch");

        const parseErr = evaluateTrial(BASELINE, makeTrial({ prov: null, provError: "invalid_json: bad token" }));
        expect(parseErr.reasons).toContain("prov read/parse error: invalid_json: bad token");

        const nullProv = evaluateTrial(BASELINE, makeTrial({ prov: null, provError: null }));
        expect(nullProv.reasons).toContain("missing PROV comparison result");

        const specViol = evaluateTrial(
            BASELINE,
            makeTrial({
                prov: { ...MATCHING_PROV, qnameEqual: false, canonicalBytesEqual: false, specViolations: ["candidate: forbidden formal time"] },
            }),
        );
        expect(specViol.reasons).toEqual(["spec violations (1): candidate: forbidden formal time"]);
    });

    test("default KNOWN_DIVERGENCES is empty and fails an unresumed launch-window trial strictly", () => {
        expect(KNOWN_DIVERGENCES).toEqual([]);
        const strict = evaluateTrial(
            BASELINE,
            makeTrial({
                id: "launch-window",
                inLaunchWindow: true,
                finalStatus: "running",
                resumedToTerminal: false,
                llmCalls: 0,
                llmTokens: 0,
                prov: makeLaunchWindowProv(),
            }),
        );
        expect(strict.outcome).toBe("fail");
        expect(strict.verdictLabel).toBe("DIVERGED");
    });

    test("annotates a custom known divergence only when the complete expected missing QName set and runtime signature match", () => {
        const expected = evaluateTrial(
            BASELINE,
            makeTrial({
                id: "launch-window",
                inLaunchWindow: true,
                finalStatus: "running",
                resumedToTerminal: false,
                llmCalls: 0,
                llmTokens: 0,
                prov: makeLaunchWindowProv(),
            }),
            [FIXTURE_KNOWN_SPEC],
        );
        expect(expected.outcome).toBe("known-divergence");
        expect(expected.verdictLabel).toBe("known (#9999)");
        expect(expected.knownIssue).toBe("inflexa#9999");

        // Swapping one missing QName (same cardinality 58, different set) MUST NOT match the custom spec.
        const swappedMissing = [...makeLaunchWindowMissingQNames().slice(0, 57), "entity:inflexa:unexpected-other"].sort();
        const cases: Partial<TrialResult>[] = [
            { integrityValid: false, integrityStatus: "tampered" },
            { prov: makeLaunchWindowProv({ recordDiffs: [{ key: "prefix", baseline: "{}", candidate: "{}" }] }) },
            { prov: makeLaunchWindowProv({ missingQNames: swappedMissing }) },
            { prov: makeLaunchWindowProv({ candidateQNameCount: 0, missingQNames: [`entity:inflexa:analysis-${BASELINE.analysisId}`] }) },
        ];
        for (const mutation of cases) {
            const mutated = evaluateTrial(
                BASELINE,
                makeTrial({
                    id: "launch-window",
                    inLaunchWindow: true,
                    finalStatus: "running",
                    resumedToTerminal: false,
                    llmCalls: 0,
                    llmTokens: 0,
                    prov: makeLaunchWindowProv(),
                    ...mutation,
                }),
                [FIXTURE_KNOWN_SPEC],
            );
            expect(mutated.outcome).toBe("fail");
            expect(mutated.verdictLabel).toBe("DIVERGED");
        }
    });

    test("reports repeated LLM calls and tokens via request-identity counts even when an interrupted trial ends below baseline totals (rule R8)", () => {
        const lowTotalRetry = evaluateTrial(
            BASELINE,
            makeTrial({
                id: "step-a:mid-llm",
                finalStatus: "running",
                resumedToTerminal: false,
                llmCalls: 4,
                llmTokens: 500,
                repeatedLlmCalls: 2,
                repeatedLlmTokens: 250,
            }),
        );
        expect(lowTotalRetry.repeatedLlmCalls).toBe(2);
        expect(lowTotalRetry.repeatedLlmTokens).toBe(250);
    });
});

describe("evaluateApprovalArm (rule R9)", () => {
    test("passes when pending ask expires, Turn 2 settles to SUCCESS, and standing grant survives", () => {
        const verdict = evaluateApprovalArm(makeApproval());
        expect(verdict.passed).toBe(true);
        expect(verdict.reasons).toEqual([]);
    });

    test("reports exact failure reason for every approval-arm invariant including null and non-SUCCESS Turn 2 statuses", () => {
        expect(evaluateApprovalArm(makeApproval({ killed: false, killSignal: null })).reasons).toEqual([
            "approval child did not exit with SIGKILL (killed=false, signal=null)",
        ]);
        expect(evaluateApprovalArm(makeApproval({ windowVerified: false, windowDetail: "ask=missing wf=null" })).reasons).toEqual([
            "approval pause window unverified: ask=missing wf=null",
        ]);
        expect(evaluateApprovalArm(makeApproval({ pendingAskStatus: "pending" })).reasons).toEqual([
            "interrupted pending ask status=pending (expected expired)",
        ]);
        expect(evaluateApprovalArm(makeApproval({ remainingPendingAsks: 1 })).reasons).toEqual([
            "remaining pending asks=1 (expected 0)",
        ]);
        for (const badStatus of [null, "PENDING", "ERROR", "CANCELLED", "ENQUEUED"] as const) {
            expect(evaluateApprovalArm(makeApproval({ turn2FinalStatus: badStatus })).reasons).toEqual([
                `interrupted Turn 2 workflow status=${String(badStatus)} (expected SUCCESS)`,
            ]);
        }
        expect(evaluateApprovalArm(makeApproval({ standingGrantCount: 0 })).reasons).toEqual([
            "standing grants after restart=0 (expected >= 1)",
        ]);
        expect(evaluateApprovalArm(makeApproval({ standingAskStatus: "pending", standingAskReply: null })).reasons).toEqual([
            "post-restart granted ask=pending/null (expected resolved/always)",
        ]);
        expect(evaluateApprovalArm(makeApproval({ guardedCallsInRecovery: 0 })).reasons).toEqual([
            "guarded calls in recovery=0 (expected 1)",
        ]);
    });
});

describe("buildSuiteReport and renderMarkdownReport (rules R1, R7, R8, R10)", () => {
    test("exits 0 when only an injected known divergence occurs and renders Turn 2 status and every missing QName without truncation", () => {
        const launchMissing = makeLaunchWindowMissingQNames();
        const report = buildSuiteReport(
            BASELINE,
            [
                makeTrial({
                    id: "launch-window",
                    boundary: "after insertRun, before DBOS launch",
                    inLaunchWindow: true,
                    finalStatus: "running",
                    resumedToTerminal: false,
                    llmCalls: 0,
                    llmTokens: 0,
                    prov: makeLaunchWindowProv({ missingQNames: launchMissing }),
                }),
                makeTrial({ id: "step-a:mid-llm", llmCalls: 16, llmTokens: 2000, repeatedLlmCalls: 1, repeatedLlmTokens: 125, wallClockMs: 7000 }),
            ],
            makeApproval(),
            [FIXTURE_KNOWN_SPEC],
        );

        expect(report.exitCode).toBe(0);
        expect(report.metrics.totalTrials).toBe(2);
        expect(report.metrics.checkpointedTrials).toBe(1);
        expect(report.metrics.launchWindowKills).toBe(1);
        expect(report.metrics.launchWindowFraction).toBeCloseTo(0.5, 5);
        expect(report.metrics.resumptionRate).toBeCloseTo(0.5, 5);
        expect(report.metrics.checkpointedResumptionRate).toBeCloseTo(1, 5);
        expect(report.metrics.totalRepeatedLlmCalls).toBe(1);
        expect(report.metrics.totalRepeatedLlmTokens).toBe(125);
        expect(report.metrics.knownDivergenceCount).toBe(1);
        expect(report.metrics.unexpectedFailureCount).toBe(0);

        const md = renderMarkdownReport(report);
        expect(md).toContain("## Step-Boundary SIGKILL Battery");
        expect(md).toContain("known (#9999)");
        expect(md).toContain("## Aggregate Metrics");
        expect(md).toContain("Kills in uncheckpointed launch window | 1/2 (50.0%)");
        expect(md).toContain("## Approval-Pause SIGKILL Arm");
        expect(md).toContain("| Turn 2 workflow after expiry | `SUCCESS` | `SUCCESS` |");
        expect(md).toContain("## Divergence Details");
        const lastMissing = launchMissing.at(-1) ?? "";
        expect(lastMissing.length).toBeGreaterThan(0);
        expect(md).toContain(lastMissing);
        expect(md).not.toContain("more)");
        expect(md).toContain("## Permitted PROV-JSON Differences");
    });

    test("excludes missed kills, mismatched runIds, duplicate run rows, and failed launch-window trials from positive aggregate counters", () => {
        const report = buildSuiteReport(
            BASELINE,
            [
                makeTrial({ id: "launch-window", killed: false, killSignal: null, inLaunchWindow: false }),
                makeTrial({ id: "step-a:write_file", killed: false, killSignal: null }),
                makeTrial({ id: "step-a:execute_command", recoveredRunIdMatches: false, runRowCount: 2 }),
            ],
            makeApproval(),
        );
        expect(report.exitCode).toBe(1);
        expect(report.metrics.checkpointedTrials).toBe(2);
        expect(report.metrics.resumedCount).toBe(0);
        expect(report.metrics.checkpointedResumedCount).toBe(0);
        expect(report.metrics.qnameEqualCount).toBe(1);
        expect(report.metrics.canonicalBytesEqualCount).toBe(1);
        expect(report.metrics.integrityValidCount).toBe(1);
    });

    test("exits 1 and renders structured baseline errors, recordDiffs values, cleanup failures, and skipped approval arm cleanly", () => {
        const badBaseline: BaselineResult = {
            ...BASELINE,
            finalStatus: "failed",
            integrityValid: false,
            integrityStatus: "tampered",
            integrityDetail: "bad sig",
        };
        const report = buildSuiteReport(
            badBaseline,
            [],
            null,
            undefined,
            "2026-12-17T00:00:00.000Z",
            ['DROP DATABASE "crash_rec_x": object_in_use'],
            ["baseline PROV missing cross-step `used` edge"],
        );
        expect(report.exitCode).toBe(1);
        expect(report.metrics.unexpectedFailureCount).toBe(2);

        const md = renderMarkdownReport(report);
        expect(md).toContain("**baseline** (FAILED): baseline PROV missing cross-step `used` edge");
        expect(md).toContain("**baseline** (FAILED): baseline status=failed (expected completed)");
        expect(md).toContain("baseline integrity=tampered: bad sig");
        expect(md).toContain("_Skipped because uninterrupted baseline failed._");
        expect(md).toContain('**cleanup** (FAILED): DROP DATABASE "crash_rec_x": object_in_use');
    });
});
