import { describe, expect, test } from "bun:test";

import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import type { EvalCase } from "../lib/case.js";
import {
    buildReport,
    compareReports,
    familyTable,
    keptResult,
    partialReport,
    regressions,
    reportText,
    ReportSchema,
    trialsPath,
    type CaseReport,
    type Report,
    type ReportMeta,
} from "../lib/report.js";
import type { TrialResult } from "../lib/run.js";

function caseReport(id: string, passed: number, trials: number): CaseReport {
    return { id, passed, trials };
}

function report(promptDigest: string, cases: readonly CaseReport[]): Report {
    return { model: "m", harness: "1.2.3", date: "2026-10-27", promptDigest, cases: [...cases] };
}

function graded(pass: boolean, detail: string, stepFinishes: readonly string[] = ["stop"]): TrialResult {
    return {
        kind: "graded",
        pass,
        detail,
        calls: [{ step: 1, tool: "read_table", input: { path: "a.csv" }, refused: false, ok: true, value: { rows: ["VALUE"] } }],
        asks: [],
        text: "the reply",
        usage: { inputTokens: 1_000, outputTokens: pass ? 100 : 300 },
        servedModels: { "claude-opus-5-5": 2 },
        durationMs: 1200,
        finishReason: "stop",
        stepFinishes,
        capped: false,
    };
}

const META: ReportMeta = { model: "m", harness: "1.2.3", commit: "abc", date: "2026-12-28", promptDigest: "d" };
const CASE: EvalCase = { id: "c", set: "dev", source: "test", user: "hi", maxSteps: 1, grade: () => ({ pass: true, detail: "ok" }) };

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
        const candidate = report("b", [errored, { ...caseReport("lost", 0, 0), errors: 5 }]);

        expect(regressions(compareReports(baseline, candidate))).toEqual([
            "case lost is not graded in both reports",
            "case kept has 4 trials that failed with an error",
            "case lost has 5 trials that failed with an error",
        ]);
    });
});

describe("familyTable", () => {
    test("lists each case that only one model passes in full, and not a case that both pass or both fail", () => {
        const failing = (id: string): CaseReport => ({ ...caseReport(id, 1, 3), requests: 9, reason: "no reply." });
        const claude = { ...report("a", [caseReport("both", 3, 3), caseReport("one", 3, 3), failing("none"), caseReport("alone", 3, 3)]), model: "claude-x" };
        const openai = { ...report("a", [caseReport("both", 1, 1), failing("one"), failing("none")]), model: "gpt-x" };
        const lines = familyTable(claude, openai).split("\n");
        expect(lines[0]).toBe("claude-x · gpt-x");
        expect(lines.slice(3).map((line) => line.split(/\s{2,}/))).toEqual([["one", "3/3", "1/3", "-/9", "no reply."], ["in one report only: alone"]]);
    });
});

test("familyTable lists a case whose trials ended with errors in one report", () => {
    const claude = { ...report("a", [caseReport("some", 2, 2), caseReport("each", 3, 3)]), model: "claude-x" };
    const openai = { ...report("a", [{ ...caseReport("some", 1, 1), errors: 2 }, { ...caseReport("each", 0, 0), errors: 3 }]), model: "gpt-x" };
    const text = familyTable(claude, openai);
    expect(text).toMatch(/some\s+2\/2\s+1\/1 \+ 2 errors/);
    expect(text).toMatch(/each\s+3\/3\s+0\/0 \+ 3 errors/);
});

describe("the cost of a comparison", () => {
    test("gates a set whose token volume rises across the cases", () => {
        const costed = (from: number) => report("a", ["a", "b", "c", "d"].map((id, i) => ({ ...caseReport(id, 3, 3), tokens: from + i * 1_000 })));
        const dearer = compareReports(costed(100_000), costed(130_000));
        expect(dearer.cases[0]?.cost).toEqual({ baseline: 100_000, candidate: 130_000 });
        expect(regressions(dearer)).toEqual(["set dev cost rose"]);
        expect(regressions(compareReports(costed(100_000), costed(70_000)))).toEqual([]);
    });
});

describe("the report file", () => {
    test("holds the header and one line for each case: the count, the token volume, and one sentence for a failure", () => {
        const other: EvalCase = { ...CASE, id: "c-held-out", set: "held-out" };
        const results = new Map([
            ["c", [graded(true, "ok"), graded(false, "no export\nof h.all.v2024 found (calls: read_file, grep). More text."), { kind: "error" as const, error: "stalled" }]],
            ["c-held-out", [graded(true, "ok")]],
        ]);
        const text = reportText(buildReport(META, [CASE, other], results));

        expect(text.split("\n").filter((line) => line.includes('"id"'))).toEqual([
            '    {"id":"c","passed":1,"trials":2,"errors":1,"tokens":2000,"requests":1,"reason":"no export of h.all.v2024 found."},',
            '    {"id":"c-held-out","passed":1,"trials":1,"tokens":1500,"requests":1}',
        ]);
        expect(parseJsonAs(text, ReportSchema)).toMatchObject(META);
    });

    test("gives no text of a provider error, because a kept report is public", () => {
        const results = new Map([["c", [{ kind: "error" as const, error: "HTTP 401 for key sk-123" }]]]);
        const text = reportText(buildReport(META, [CASE], results));
        expect(text).not.toContain("sk-123");
        expect(text).toContain('"errors":1,"reason":"the trial ended with an error"');
    });

    test("cuts a long reason", () => {
        const [line] = buildReport(META, [CASE], new Map([["c", [graded(false, "e".repeat(5_000))]]])).cases;
        expect(line?.reason).toHaveLength(201);
    });

    test("gives the requests of the longest trial, thus a loop shows", () => {
        const long = graded(true, "ok", ["tool-calls", "tool-calls", "stop"]);
        expect(buildReport(META, [CASE], new Map([["c", [graded(true, "ok"), long]]])).cases[0]?.requests).toBe(3);
    });

    test("the repository keeps one result for each model family, in the file of its model", () => {
        const kept = spawnSync("git", ["ls-files", "../results"], { cwd: import.meta.dir, encoding: "utf8" }).stdout.trim().split("\n");
        expect(kept).toEqual(["../results/claude.json", "../results/openai.json"]);
        for (const path of kept) {
            const report = parseJsonAs(readFileSync(join(import.meta.dir, path), "utf8"), ReportSchema);
            expect(report.cases.length).toBeGreaterThan(0);
            expect(`../results/${keptResult(report.model)}`).toBe(path);
        }
        expect(keptResult("a-model-of-no-family")).toBeUndefined();
        expect(keptResult("claude-x, gpt-y (sandbox)")).toBeUndefined();
    });
});

describe("partialReport", () => {
    test("writes the report and the full record of each trial as the trials end, and drops the record of an earlier run", async () => {
        const out = join(mkdtempSync(join(tmpdir(), "evals-partial-")), "report.json");
        writeFileSync(trialsPath(out), "an earlier run\n");
        const partial = partialReport(out, (finished) => buildReport({ ...META, complete: false }, [CASE], finished));

        partial.add(CASE, graded(true, "ok"));
        partial.add(CASE, { kind: "error", error: "stalled" });
        await partial.settled();

        expect(parseJsonAs(readFileSync(out, "utf8"), ReportSchema)).toMatchObject({ complete: false, cases: [{ id: "c", passed: 1, trials: 1, errors: 1 }] });
        expect(readFileSync(out, "utf8")).not.toContain("VALUE");
        expect(readFileSync(trialsPath(out), "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown)).toEqual([
            { id: "c", index: 0, trial: graded(true, "ok") },
            { id: "c", index: 1, trial: { kind: "error", error: "stalled" } },
        ]);
    });

    test("git keeps only the latest full result of each family", () => {
        const ignored = (name: string) => spawnSync("git", ["check-ignore", "-q", join(import.meta.dir, "..", "results", name)]).status === 0;
        expect(["claude.json", "openai.json", "claude.trials.jsonl", "2026-12-28T10-00-00.000Z.json"].map(ignored)).toEqual([false, false, true, true]);
    });
});
