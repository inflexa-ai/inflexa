/**
 * The report of a run, and the comparison of two reports: a baseline and a candidate of one prompt. A report holds one
 * line for each case. The full record of each trial goes to a local file beside it.
 */

import { appendFile, rm, writeFile } from "node:fs/promises";

import { z } from "zod";

import type { CaseSet, EvalCase } from "./case.js";
import type { TrialResult } from "./run.js";
import { pairedMean, passHatK, rateDifference, wilson, type Interval } from "./stats.js";

const CaseReportSchema = z.object({
    id: z.string(),
    passed: z.number(),
    /** The graded trials. A trial that failed with an error is not graded, and it does not count. */
    trials: z.number(),
    /** The trials that failed with an error. Absent: none. */
    errors: z.number().optional(),
    /** The mean token volume of the graded trials ({@link volumeOf}). Absent when no trial recorded its usage. */
    tokens: z.number().optional(),
    /** The model requests of the longest graded trial. A loop shows here, also when each trial passed. */
    requests: z.number().optional(),
    /** Why the first trial that did not pass failed, in one sentence. Absent when each trial passed. */
    reason: z.string().optional(),
});

export const ReportSchema = z.object({
    model: z.string(),
    /** The version of the harness that ran. `-dirty`: with changes that no commit holds. */
    harness: z.string(),
    /** Absent for a commit that `origin/main` does not hold, because a reader cannot find it. */
    commit: z.string().optional(),
    date: z.string(),
    /** The digest of the system prompt and the tool definitions. */
    promptDigest: z.string(),
    /** False while the run goes on, and in the report of a run that stopped: the report holds only the trials that finished. */
    complete: z.boolean().optional(),
    /** What the numbers do not show, for example that the report joins more than one run. */
    note: z.string().optional(),
    cases: z.array(CaseReportSchema),
});

export type Report = z.infer<typeof ReportSchema>;
export type CaseReport = z.infer<typeof CaseReportSchema>;
export type ReportMeta = Omit<Report, "cases">;

const REASON_CHARS = 200;

/** The first sentence of a grade or of an error, with no list of the calls, the files, or the scripts: the record of the trial holds them. */
function sentenceOf(text: string): string {
    const line = text.replace(/ ?\((report )?(calls|files|scripts): [^)]*\)/g, "").replace(/\s+/g, " ").trim();
    const sentence = /^.*?[.!?](?= |$)/.exec(line)?.[0] ?? line;
    return sentence.length > REASON_CHARS ? `${sentence.slice(0, REASON_CHARS)}…` : sentence;
}

/**
 * The token volume of a trial: each input token, plus five times each output token. The weight of the cache moves with
 * the state of the cache between two runs, and that noise was larger than the effect of a change, thus the volume
 * ignores the cache.
 */
function volumeOf({ inputTokens = 0, outputTokens = 0 }: { readonly inputTokens?: number; readonly outputTokens?: number }): number {
    return inputTokens + 5 * outputTokens;
}

function caseReport(id: string, results: readonly TrialResult[]): CaseReport {
    const graded = results.filter((result) => result.kind === "graded");
    const volumes = graded.flatMap(({ usage }) => (usage?.inputTokens === undefined && usage?.outputTokens === undefined ? [] : [volumeOf(usage)]));
    const errors = results.length - graded.length;
    const [failed] = results.flatMap((result) => (result.kind === "error" ? ["the trial ended with an error"] : result.pass ? [] : [result.detail]));
    return {
        id,
        passed: graded.filter((result) => result.pass).length,
        trials: graded.length,
        ...(errors === 0 ? {} : { errors }),
        ...(volumes.length === 0 ? {} : { tokens: Math.round(volumes.reduce((sum, volume) => sum + volume, 0) / volumes.length) }),
        ...(graded.length === 0 ? {} : { requests: Math.max(...graded.map((result) => result.stepFinishes.length)) }),
        ...(failed === undefined ? {} : { reason: sentenceOf(failed) }),
    };
}

export function buildReport(meta: ReportMeta, cases: readonly EvalCase[], results: ReadonlyMap<string, readonly TrialResult[]>): Report {
    return { ...meta, cases: cases.map(({ id }) => caseReport(id, results.get(id) ?? [])) };
}

/** The text of a report file: the header, then one line for each case, thus the diff of two runs shows the cases that moved. */
export function reportText({ cases, ...header }: Report): string {
    const lines = cases.map((c) => `    ${JSON.stringify(c)}`).join(",\n");
    return `${JSON.stringify(header, null, 2).slice(0, -2)},\n  "cases": [\n${lines}\n  ]\n}\n`;
}

function setOf(id: string): CaseSet {
    return id.endsWith("-held-out") ? "held-out" : "dev";
}

function rateOf({ passed, trials }: CaseReport): number {
    return trials === 0 ? 0 : passed / trials;
}

function percent(value: number): string {
    return `${Math.round(value * 100)}%`;
}

function interval(value: Interval): string {
    return `${percent(value.low)}-${percent(value.high)}`;
}

function signed(value: number): string {
    const rounded = Math.round(value * 100);
    return `${rounded > 0 ? "+" : ""}${rounded}`;
}

function kilo(tokens: number): string {
    return `${Math.round(tokens / 1000)}k`;
}

function table(header: readonly string[], rows: readonly (readonly string[])[]): string {
    const widths = header.map((cell, index) => Math.max(cell.length, ...rows.map((row) => (row[index] ?? "").length)));
    const line = (row: readonly string[]): string =>
        row
            .map((cell, index) => cell.padEnd(widths[index] ?? 0))
            .join("  ")
            .trimEnd();
    return [line(header), line(widths.map((width) => "-".repeat(width))), ...rows.map(line)].join("\n");
}

export function reportTable(report: Report, k: number): string {
    const rows = report.cases.map((c) => {
        const all = passHatK(c.passed, c.trials, k);
        return [c.id, setOf(c.id), `${c.passed}/${c.trials}`, percent(rateOf(c)), interval(wilson(c.passed, c.trials)), all === undefined ? "-" : percent(all), String(c.requests ?? ""), String(c.errors ?? "")];
    });
    const head = `${report.model} · harness ${report.harness} · prompt ${report.promptDigest}${report.commit === undefined ? "" : ` · ${report.commit}`}`;
    return `${head}\n${table(["case", "set", "pass", "rate", "95% CI", `pass^${k}`, "requests", "errors"], rows)}`;
}

export type CaseComparison = {
    readonly id: string;
    readonly set: CaseSet;
    readonly baseline: number;
    readonly candidate: number;
    /** The trials that failed with an error, which the rates do not count. */
    readonly errors: { readonly baseline: number; readonly candidate: number };
    readonly difference: Interval & { readonly estimate: number };
    /** The interval of the difference is below zero. */
    readonly regressed: boolean;
    readonly improved: boolean;
    /** The mean token volume of each side ({@link volumeOf}), when both recorded it. */
    readonly cost?: { readonly baseline: number; readonly candidate: number };
};

export type Comparison = {
    readonly cases: readonly CaseComparison[];
    /** The mean of the per-case differences of each set, paired by case. */
    readonly sets: Readonly<Record<string, Interval & { readonly estimate: number }>>;
    /** The mean of the relative cost changes of each set, paired by case: 0.1 is 10 % dearer. */
    readonly costs: Readonly<Record<string, Interval & { readonly estimate: number }>>;
    /** The cases of one report that the other report does not hold. */
    readonly unpaired: readonly string[];
    /** The cases of the candidate with a trial that failed with an error, thus with fewer graded trials than the run asked for. */
    readonly incomplete: readonly { readonly id: string; readonly errors: number }[];
};

export function compareReports(baseline: Report, candidate: Report): Comparison {
    const byId = new Map(baseline.cases.map((c) => [c.id, c]));
    const candidateIds = new Set(candidate.cases.map((c) => c.id));
    const cases: CaseComparison[] = [];
    for (const c of candidate.cases) {
        const base = byId.get(c.id);
        if (base === undefined || base.trials === 0 || c.trials === 0) continue;
        const difference = rateDifference({ passes: base.passed, trials: base.trials }, { passes: c.passed, trials: c.trials });
        cases.push({
            id: c.id,
            set: setOf(c.id),
            baseline: rateOf(base),
            candidate: rateOf(c),
            errors: { baseline: base.errors ?? 0, candidate: c.errors ?? 0 },
            difference,
            regressed: difference.high < 0,
            improved: difference.low > 0,
            ...(base.tokens === undefined || c.tokens === undefined || base.tokens === 0 ? {} : { cost: { baseline: base.tokens, candidate: c.tokens } }),
        });
    }
    const sets: Record<string, Interval & { readonly estimate: number }> = {};
    for (const set of new Set(cases.map((c) => c.set))) {
        sets[set] = pairedMean(cases.filter((c) => c.set === set).map((c) => c.difference.estimate));
    }
    const costs: Record<string, Interval & { readonly estimate: number }> = {};
    for (const set of new Set(cases.filter((c) => c.cost !== undefined).map((c) => c.set))) {
        costs[set] = pairedMean(cases.flatMap((c) => (c.set === set && c.cost !== undefined ? [c.cost.candidate / c.cost.baseline - 1] : [])));
    }
    const paired = new Set(cases.map((c) => c.id));
    const unpaired = [...new Set([...byId.keys(), ...candidateIds])].filter((id) => !paired.has(id));
    const incomplete = candidate.cases.flatMap(({ id, errors = 0 }) => (errors > 0 ? [{ id, errors }] : []));
    return { cases, sets, costs, unpaired, incomplete };
}

/**
 * Why a candidate fails the gate of a step: each case that regressed, each set whose paired mean difference is below
 * zero, each set whose paired cost change is above zero, each case of the baseline that the candidate did not grade,
 * and each case with a trial that failed with an error. A set catches a small drop over many cases that no single case shows. An error is no measurement, thus a run
 * with errors gates nothing, whatever its rates say.
 */
export function regressions(comparison: Comparison): string[] {
    const cases = comparison.cases.filter((c) => c.regressed).map((c) => `case ${c.id} regressed`);
    const sets = Object.entries(comparison.sets)
        .filter(([, d]) => d.high < 0)
        .map(([set]) => `set ${set} regressed`);
    const costs = Object.entries(comparison.costs)
        .filter(([, d]) => d.low > 0)
        .map(([set]) => `set ${set} cost rose`);
    const unpaired = comparison.unpaired.map((id) => `case ${id} is not graded in both reports`);
    const incomplete = comparison.incomplete.map((c) => `case ${c.id} has ${c.errors} trials that failed with an error`);
    return [...cases, ...sets, ...costs, ...unpaired, ...incomplete];
}

export function comparisonTable(comparison: Comparison, baseline: Report, candidate: Report): string {
    const rows = comparison.cases.map((c) => [
        c.id,
        c.set,
        percent(c.baseline),
        percent(c.candidate),
        signed(c.difference.estimate),
        `${signed(c.difference.low)}..${signed(c.difference.high)}`,
        c.errors.baseline === 0 && c.errors.candidate === 0 ? "" : `${c.errors.baseline}/${c.errors.candidate}`,
        c.cost === undefined ? "" : `${kilo(c.cost.baseline)}->${kilo(c.cost.candidate)}`,
        c.regressed ? "REGRESSED" : c.improved ? "improved" : "",
    ]);
    const head = `baseline ${baseline.promptDigest} (${baseline.model}) -> candidate ${candidate.promptDigest} (${candidate.model})`;
    const sets = Object.entries(comparison.sets).map(
        ([set, d]) => `${set}: mean difference ${signed(d.estimate)} points, 95% CI ${signed(d.low)}..${signed(d.high)}`,
    );
    const costs = Object.entries(comparison.costs).map(
        ([set, d]) => `${set}: mean token change ${signed(d.estimate)} %, 95% CI ${signed(d.low)}..${signed(d.high)}`,
    );
    const unpaired = comparison.unpaired.length === 0 ? [] : [`unpaired cases: ${comparison.unpaired.join(", ")}`];
    return [head, table(["case", "set", "base", "cand", "diff", "95% CI", "errors", "tokens", ""], rows), ...sets, ...costs, ...unpaired].join("\n");
}

/** The model families whose full result the repository keeps, by the name of the model. */
const FAMILIES = [
    ["claude", /^claude-[^,]*$/],
    ["openai", /^gpt-[^,]*$/],
] as const;

/** The file in `results/` that keeps a full run of `model`. Absent for a model of no family, and for a run on two models. */
export function keptResult(model: string): string | undefined {
    const family = FAMILIES.find(([, pattern]) => pattern.test(model));
    return family === undefined ? undefined : `${family[0]}.json`;
}

/** The passed trials of a case, and its errors: a trial with an error has no grade. */
function countOf({ passed, trials, errors = 0 }: CaseReport): string {
    return `${passed}/${trials}${errors === 0 ? "" : ` + ${errors} errors`}`;
}

function passesInFull(c: CaseReport): boolean {
    return c.errors === undefined && rateOf(c) === 1;
}

/** The cases that one report passes in each trial and the other does not, with the reason of the failure, then the cases that only one report holds. */
export function familyTable(a: Report, b: Report): string {
    const other = new Map(b.cases.map((c) => [c.id, c]));
    const pairs = a.cases.flatMap((left) => {
        const right = other.get(left.id);
        return right === undefined ? [] : [{ left, right }];
    });
    const rows = pairs
        .filter(({ left, right }) => passesInFull(left) !== passesInFull(right))
        .map(({ left, right }) => [left.id, countOf(left), countOf(right), `${left.requests ?? "-"}/${right.requests ?? "-"}`, left.reason ?? right.reason ?? ""]);
    const paired = new Set(pairs.map(({ left }) => left.id));
    const single = [...new Set([...a.cases, ...b.cases].map((c) => c.id))].filter((id) => !paired.has(id));
    const lines = [`${a.model} · ${b.model}`, table(["case", "first", "second", "requests", "reason"], rows)];
    return [...lines, ...(single.length === 0 ? [] : [`in one report only: ${single.join(", ")}`])].join("\n");
}

/** The local file beside a report with the full record of each trial, one line for each. Git ignores it. */
export function trialsPath(out: string): string {
    return `${out.replace(/\.json$/, "")}.trials.jsonl`;
}

/**
 * The files of a run that goes on. The report is written again after each trial, thus a run that stops keeps the trials
 * that finished. The full record of a trial is large, thus it is added to its file one time. A write that starts while
 * one runs waits for it.
 */
export function partialReport(out: string, build: (finished: ReadonlyMap<string, readonly TrialResult[]>) => Report) {
    const finished = new Map<string, TrialResult[]>();
    let writing: Promise<void> = rm(trialsPath(out), { force: true });
    return {
        add(evalCase: EvalCase, trial: TrialResult): void {
            const earlier = finished.get(evalCase.id) ?? [];
            finished.set(evalCase.id, [...earlier, trial]);
            const text = reportText(build(finished));
            writing = writing.then(async () => {
                await appendFile(trialsPath(out), `${JSON.stringify({ id: evalCase.id, index: earlier.length, trial })}\n`);
                await writeFile(out, text);
            });
        },
        settled: (): Promise<void> => writing,
    };
}
