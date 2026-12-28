import { describe, expect, test } from "bun:test";

import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import type { EvalCase } from "../lib/case.js";
import {
    buildReport,
    compareReports,
    failedTrialsPath,
    partialReport,
    regressions,
    ReportSchema,
    type CaseReport,
    type Report,
    type ReportMeta,
} from "../lib/report.js";
import type { TrialResult } from "../lib/run.js";
import { wilson } from "../lib/stats.js";

function caseReport(id: string, passes: number, trials: number, set: CaseReport["set"] = "dev"): CaseReport {
    return { id, set, source: "test", trials, passes, errors: 0, rate: passes / trials, interval: wilson(passes, trials), results: [] };
}

function report(digest: string, cases: readonly CaseReport[]): Report {
    return {
        version: 1,
        startedAt: "2026-10-27T00:00:00.000Z",
        promptDigest: digest,
        provider: { kind: "anthropic", model: "m" },
        trialsPerCase: 10,
        k: 3,
        cases: [...cases],
    };
}

describe("compareReports", () => {
    test("pairs the cases by id, and marks only a difference whose interval leaves zero", () => {
        const baseline = report("a", [caseReport("kept", 9, 10), caseReport("broken", 10, 10), caseReport("gone", 5, 10)]);
        const candidate = report("b", [caseReport("kept", 8, 10), caseReport("broken", 0, 10), caseReport("new", 5, 10)]);
        const comparison = compareReports(baseline, candidate);
        expect(comparison.cases.map((c) => [c.id, c.regressed])).toEqual([
            ["kept", false],
            ["broken", true],
        ]);
        expect([...comparison.unpaired].sort()).toEqual(["gone", "new"]);
        expect(comparison.sets.dev?.estimate).toBeCloseTo(-0.55, 10);
    });

    test("the gate names a regressed case, and a set whose small drops add up below zero", () => {
        const ids = ["a", "b", "c", "d", "e", "f"];
        const baseline = report(
            "a",
            ids.map((id) => caseReport(id, 10, 10)),
        );
        const smallDrops = compareReports(
            baseline,
            report(
                "b",
                ids.map((id) => caseReport(id, 8, 10)),
            ),
        );
        expect(smallDrops.cases.some((c) => c.regressed)).toBe(false);
        expect(regressions(smallDrops)).toEqual(["set dev regressed"]);

        const oneBroken = compareReports(
            baseline,
            report(
                "b",
                ids.map((id) => caseReport(id, id === "a" ? 0 : 10, 10)),
            ),
        );
        expect(regressions(oneBroken)).toEqual(["case a regressed"]);

        expect(regressions(compareReports(baseline, baseline))).toEqual([]);
    });

    test("the gate fails a candidate whose trials failed with an error, and a case that only one report grades", () => {
        const baseline = report("a", [caseReport("kept", 5, 5), caseReport("lost", 5, 5)]);
        const errored: CaseReport = { ...caseReport("kept", 1, 1), errors: 4 };
        const candidate = report("b", [errored, { ...caseReport("lost", 0, 1), trials: 0, passes: 0, rate: 0, errors: 5 }]);

        expect(regressions(compareReports(baseline, candidate))).toEqual([
            "case lost is not graded in both reports",
            "case kept has 4 trials that failed with an error",
            "case lost has 5 trials that failed with an error",
        ]);
    });
});

describe("the cost of a comparison", () => {
    /** A case whose graded trials each used `input` input tokens and `output` output tokens. */
    function costed(id: string, input: number, output: number): CaseReport {
        const trial = { kind: "graded", pass: true, usage: { inputTokens: input, outputTokens: output } };
        return { ...caseReport(id, 3, 3), results: [trial, trial, trial] };
    }

    test("gives each case its mean token volume, and gates a set whose cost rises across the cases", () => {
        const ids = ["a", "b", "c", "d"];
        const baseline = report(
            "a",
            ids.map((id) => costed(id, 90_000, 2_000)),
        );
        const dearer = compareReports(
            baseline,
            report(
                "b",
                ids.map((id, i) => costed(id, 120_000 + i * 1_000, 2_000)),
            ),
        );
        expect(dearer.cases[0]?.cost).toEqual({ baseline: 100_000, candidate: 130_000 });
        expect(regressions(dearer)).toEqual(["set dev cost rose"]);

        const cheaper = compareReports(
            baseline,
            report(
                "b",
                ids.map((id, i) => costed(id, 60_000 + i * 1_000, 2_000)),
            ),
        );
        expect(regressions(cheaper)).toEqual([]);
        expect(cheaper.costs.dev?.estimate).toBeLessThan(0);
    });
});

describe("buildReport", () => {
    test("keeps the grade, the names of the calls, and the short error of each failed call, and no input, value, or text", () => {
        const trial = (pass: boolean): TrialResult => ({
            kind: "graded",
            pass,
            detail: pass ? "ok" : "no export",
            calls: [
                { step: 1, tool: "read_table", input: { path: "a.csv" }, refused: false, ok: true, value: { rows: ["VALUE"] } },
                { step: 2, tool: "grep", input: { pattern: "x" }, refused: false, ok: false, error: "e".repeat(5_000) },
                { step: 3, tool: "skill_read", input: { skill: "enrichment", path: "SKILL.md" }, refused: false, ok: true },
            ],
            asks: [],
            text: "the reply",
            servedModels: { "claude-opus-5-5": 2 },
            durationMs: 1200,
            finishReason: "stop",
            stepFinishes: ["tool-calls", "stop"],
            capped: false,
        });
        const report = buildReport(
            { startedAt: "2026-10-29T00:00:00Z", promptDigest: "d", provider: { kind: "anthropic", model: "m" }, trialsPerCase: 2, k: 1 },
            [{ id: "c", set: "dev", source: "test", user: "hi", maxSteps: 1, grade: () => ({ pass: true, detail: "ok" }) }],
            new Map([["c", [trial(true), trial(false), { kind: "error", error: "stalled" }]]]),
        );

        const kept = (pass: boolean) => ({
            kind: "graded",
            pass,
            detail: pass ? "ok" : "no export",
            finishReason: "stop",
            capped: false,
            servedModels: { "claude-opus-5-5": 2 },
            durationMs: 1200,
            tools: ["read_table", "grep!", "skill_read(enrichment/SKILL.md)"],
            failedCalls: [{ tool: "grep", error: "e".repeat(300) }],
        });
        expect(report.cases[0]?.results).toEqual([kept(true), kept(false), { kind: "error", error: "stalled" }]);
    });
});

describe("partialReport", () => {
    test("writes the trials that finished after each trial, thus a run that stops keeps them", async () => {
        const out = join(mkdtempSync(join(tmpdir(), "evals-partial-")), "report.json");
        const evalCase: EvalCase = { id: "c", set: "dev", source: "test", user: "hi", maxSteps: 1, grade: () => ({ pass: true, detail: "ok" }) };
        const meta: ReportMeta = {
            startedAt: "2026-12-09T00:00:00Z",
            promptDigest: "d",
            provider: { kind: "anthropic", model: "m" },
            trialsPerCase: 3,
            k: 1,
            complete: false,
        };
        const partial = partialReport(out, (finished) => buildReport(meta, [evalCase], finished));

        partial.add(evalCase, { kind: "error", error: "stalled" });
        partial.add(evalCase, { kind: "error", error: "stalled" });
        await partial.settled();

        const written = parseJsonAs(readFileSync(out, "utf8"), ReportSchema);
        expect(written.complete).toBe(false);
        expect(written.cases[0]?.errors).toBe(2);
    });

    test("writes the full record of each failed trial to the local file beside the report, which git ignores", async () => {
        const out = join(mkdtempSync(join(tmpdir(), "evals-failed-")), "report.json");
        const evalCase: EvalCase = { id: "c", set: "dev", source: "test", user: "hi", maxSteps: 1, grade: () => ({ pass: true, detail: "ok" }) };
        const trial = (pass: boolean): TrialResult => ({
            kind: "graded",
            pass,
            detail: "d",
            calls: [{ step: 1, tool: "read_table", input: { path: "a.csv" }, refused: false, ok: true, value: { rows: ["VALUE"] } }],
            asks: [],
            text: "the reply",
            servedModels: { "claude-opus-5-5": 2 },
            durationMs: 1200,
            finishReason: "stop",
            stepFinishes: ["stop"],
            capped: false,
        });
        const meta: ReportMeta = { startedAt: "2026-12-22T00:00:00Z", promptDigest: "d", provider: { kind: "anthropic", model: "m" }, trialsPerCase: 2, k: 1 };
        const partial = partialReport(out, (finished) => buildReport(meta, [evalCase], finished));

        partial.add(evalCase, trial(true));
        await partial.settled();
        expect(existsSync(failedTrialsPath(out))).toBe(false);
        partial.add(evalCase, trial(false));
        await partial.settled();

        expect(readFileSync(out, "utf8")).not.toContain("VALUE");
        expect(JSON.parse(readFileSync(failedTrialsPath(out), "utf8"))).toEqual([{ id: "c", index: 1, trial: trial(false) }]);
        const committed = join(import.meta.dir, "..", "results", "a.json");
        expect(spawnSync("git", ["check-ignore", "-q", failedTrialsPath(committed)]).status).toBe(0);
        expect(spawnSync("git", ["check-ignore", "-q", committed]).status).toBe(1);
    });
});
