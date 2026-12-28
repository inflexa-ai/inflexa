/**
 * The report of a run (JSON plus a short table), and the comparison of two
 * reports: a baseline and a candidate of one prompt.
 */

import { writeFile } from "node:fs/promises";

import { z } from "zod";

import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import type { CaseSet, EvalCase } from "./case.js";
import type { ProviderIdentity } from "./provider.js";
import type { TrialResult } from "./run.js";
import { pairedMean, passHatK, rateDifference, wilson, type Interval } from "./stats.js";

const IntervalSchema = z.object({ low: z.number(), high: z.number() });

const CaseReportSchema = z.object({
    id: z.string(),
    set: z.enum(["dev", "held-out"]),
    source: z.string(),
    /** The graded trials. A trial that failed with an error is not graded, and it does not count. */
    trials: z.number(),
    passes: z.number(),
    errors: z.number(),
    rate: z.number(),
    interval: IntervalSchema,
    passHatK: z.number().optional(),
    results: z.array(z.json()),
});

const ProviderSchema = z.object({ kind: z.string(), baseURL: z.string().optional(), model: z.string(), reasoning: z.string().optional() });

export const ReportSchema = z.object({
    version: z.literal(1),
    startedAt: z.string(),
    commit: z.string().optional(),
    /** The digest of the system prompt and the tool definitions. */
    promptDigest: z.string(),
    provider: ProviderSchema,
    /** The provider of the sandbox cases, when it differs from `provider`. */
    sandboxProvider: ProviderSchema.optional(),
    /** How the commands of the sandbox cases ran, and the image of a real run. Absent: scripted. */
    exec: z.object({ mode: z.enum(["scripted", "docker"]), image: z.string().optional() }).optional(),
    trialsPerCase: z.number(),
    k: z.number(),
    /** False while the run goes on, and in the report of a run that stopped: the report holds only the trials that finished. */
    complete: z.boolean().optional(),
    cases: z.array(CaseReportSchema),
});

export type Report = z.infer<typeof ReportSchema>;
export type CaseReport = z.infer<typeof CaseReportSchema>;

export type ReportMeta = {
    readonly startedAt: string;
    readonly commit?: string;
    readonly promptDigest: string;
    readonly provider: ProviderIdentity;
    readonly sandboxProvider?: ProviderIdentity;
    readonly exec?: { readonly mode: "scripted" | "docker"; readonly image?: string };
    readonly trialsPerCase: number;
    readonly k: number;
    readonly complete?: boolean;
};

/** The longest text that a failed call keeps of its error. */
const FAILED_CALL_CHARS = 300;

type GradedTrial = Extract<TrialResult, { kind: "graded" }>;

/**
 * A trial of a report keeps its grade with the reason, its usage, the names of its calls, and the error of each call that
 * failed. A name ends with `!` when its call gave an error result. The full record of a failed trial goes to the local
 * file of {@link failedTrialsPath}, because a report is committed.
 */
function trialRecord(result: TrialResult):
    | Extract<TrialResult, { kind: "error" }>
    | (Pick<GradedTrial, "kind" | "pass" | "detail" | "finishReason" | "capped" | "usage" | "servedModels" | "durationMs" | "answerChars"> & {
          readonly tools: readonly string[];
          readonly failedCalls?: readonly { readonly tool: string; readonly error: string }[];
      }) {
    if (result.kind === "error") return result;
    const failed = result.calls.filter((call) => call.ok === false).map((call) => ({ tool: call.tool, error: (call.error ?? "").slice(0, FAILED_CALL_CHARS) }));
    return {
        kind: result.kind,
        pass: result.pass,
        detail: result.detail,
        finishReason: result.finishReason,
        capped: result.capped,
        usage: result.usage,
        durationMs: result.durationMs,
        answerChars: result.answerChars,
        servedModels: result.servedModels,
        tools: result.calls.map((call) => `${nameOf(call)}${call.ok === false ? "!" : ""}`),
        ...(failed.length === 0 ? {} : { failedCalls: failed }),
    };
}

/** The name of a call in a report. A read of a skill keeps the file that it read, which shows the knowledge that the agent used. */
function nameOf(call: GradedTrial["calls"][number]): string {
    const input = call.input;
    if (call.tool !== "skill_read" || typeof input !== "object" || input === null || !("skill" in input) || !("path" in input)) return call.tool;
    return typeof input.skill === "string" && typeof input.path === "string" ? `skill_read(${input.skill}/${input.path})` : call.tool;
}

function caseReport(evalCase: EvalCase, results: readonly TrialResult[], k: number): CaseReport {
    const graded = results.filter((result) => result.kind === "graded");
    const passes = graded.filter((result) => result.pass).length;
    return {
        id: evalCase.id,
        set: evalCase.set,
        source: evalCase.source,
        trials: graded.length,
        passes,
        errors: results.length - graded.length,
        rate: graded.length === 0 ? 0 : passes / graded.length,
        interval: wilson(passes, graded.length),
        passHatK: passHatK(passes, graded.length, k),
        results: results.map((result) => parseJsonAs(JSON.stringify(trialRecord(result)), z.json())),
    };
}

export function buildReport(meta: ReportMeta, cases: readonly EvalCase[], results: ReadonlyMap<string, readonly TrialResult[]>): Report {
    return {
        version: 1,
        ...meta,
        provider: { ...meta.provider },
        cases: cases.map((evalCase) => caseReport(evalCase, results.get(evalCase.id) ?? [], meta.k)),
    };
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

export function reportTable(report: Report): string {
    const rows = report.cases.map((c) => [
        c.id,
        c.set,
        `${c.passes}/${c.trials}`,
        percent(c.rate),
        interval(c.interval),
        c.passHatK === undefined ? "-" : percent(c.passHatK),
        c.errors === 0 ? "" : String(c.errors),
    ]);
    const head = `${report.provider.model} · prompt ${report.promptDigest}${report.commit === undefined ? "" : ` · ${report.commit}`}`;
    return `${head}\n${table(["case", "set", "pass", "rate", "95% CI", `pass^${report.k}`, "errors"], rows)}`;
}

const TrialUsageSchema = z.object({ usage: z.object({ inputTokens: z.number().optional(), outputTokens: z.number().optional() }) });

/**
 * The mean token volume of the graded trials of a case: each input token, plus five times each output token. The
 * weight of the cache moves with the state of the cache between two runs, and that noise was larger than the effect of
 * a change, thus the volume ignores the cache. Absent when no trial recorded its usage.
 */
export function meanCost(c: CaseReport): number | undefined {
    const costs = c.results.flatMap((result) => {
        const parsed = TrialUsageSchema.safeParse(result);
        return parsed.success ? [(parsed.data.usage.inputTokens ?? 0) + 5 * (parsed.data.usage.outputTokens ?? 0)] : [];
    });
    return costs.length === 0 ? undefined : costs.reduce((sum, cost) => sum + cost, 0) / costs.length;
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
    /** The mean token volume of each side ({@link meanCost}), when both recorded it. */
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
        const difference = rateDifference({ passes: base.passes, trials: base.trials }, { passes: c.passes, trials: c.trials });
        const baseCost = meanCost(base);
        const candidateCost = meanCost(c);
        cases.push({
            id: c.id,
            set: c.set,
            baseline: base.rate,
            candidate: c.rate,
            errors: { baseline: base.errors, candidate: c.errors },
            difference,
            regressed: difference.high < 0,
            improved: difference.low > 0,
            ...(baseCost === undefined || candidateCost === undefined || baseCost === 0 ? {} : { cost: { baseline: baseCost, candidate: candidateCost } }),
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
    const incomplete = candidate.cases.filter((c) => c.errors > 0).map((c) => ({ id: c.id, errors: c.errors }));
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
    const head = `baseline ${baseline.promptDigest} (${baseline.provider.model}) -> candidate ${candidate.promptDigest} (${candidate.provider.model})`;
    const sets = Object.entries(comparison.sets).map(
        ([set, d]) => `${set}: mean difference ${signed(d.estimate)} points, 95% CI ${signed(d.low)}..${signed(d.high)}`,
    );
    const costs = Object.entries(comparison.costs).map(
        ([set, d]) => `${set}: mean token change ${signed(d.estimate)} %, 95% CI ${signed(d.low)}..${signed(d.high)}`,
    );
    const unpaired = comparison.unpaired.length === 0 ? [] : [`unpaired cases: ${comparison.unpaired.join(", ")}`];
    return [head, table(["case", "set", "base", "cand", "diff", "95% CI", "errors", "tokens", ""], rows), ...sets, ...costs, ...unpaired].join("\n");
}

/** The local file beside a report with the full record of each failed trial. Git ignores it. */
export function failedTrialsPath(out: string): string {
    return `${out.replace(/\.json$/, "")}.failed.json`;
}

/**
 * The report of a run that has not ended, written again after each trial, with the file of the failed trials. A run
 * that stops keeps the trials that finished. A write that starts while one runs waits for it, and only the newest state
 * is written.
 */
export function partialReport(out: string, build: (finished: ReadonlyMap<string, readonly TrialResult[]>) => Report) {
    const finished = new Map<string, TrialResult[]>();
    let writing: Promise<void> = Promise.resolve();
    let queued = false;
    return {
        add(evalCase: EvalCase, result: TrialResult): void {
            finished.set(evalCase.id, [...(finished.get(evalCase.id) ?? []), result]);
            if (queued) return;
            queued = true;
            writing = writing.then(async () => {
                queued = false;
                await writeFile(out, `${JSON.stringify(build(finished), null, 2)}\n`);
                const failed = [...finished].flatMap(([id, results]) =>
                    results.flatMap((trial, index) => (trial.kind === "graded" && !trial.pass ? [{ id, index, trial }] : [])),
                );
                if (failed.length > 0) await writeFile(failedTrialsPath(out), `${JSON.stringify(failed, null, 2)}\n`);
            });
        },
        settled: (): Promise<void> => writing,
    };
}
