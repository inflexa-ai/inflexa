/**

 * The command line of the decision evals.
 *
 *   bun run evals run [--provider <file> | --model <id>] [--set dev|held-out|all] [--case <id>]... [--trials 5] [--k 3]
 *                     [--concurrency 4] [--timeout 180] [--exposure base] [--sandbox-agent <agent-id>] [--exec docker|scripted] [--out <file>]
 *   bun run evals compare <baseline.json> <candidate.json> [--fail-on-regression]
 *   bun run evals families <a.json> <b.json>
 *
 * Each trial makes real model calls, thus the evals never run under `bun test`.
 */

// The CLI installs its global extensions (`JSON.parseWith`, `Promise.sleep`) at its entry point, and the
// CLI modules that the agent holds call them.
import "../cli/src/extensions/index.ts";

import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";

import { createConsoleLogger, createNoopLogger } from "@inflexa-ai/harness/lib/console-logger.js";
import { parseJsonAs } from "@inflexa-ai/harness/lib/parse-json.js";
import harnessPackage from "../harness/package.json" with { type: "json" };
import { allCases } from "./cases/index.js";
import { evalRun } from "./lib/runner.js";
import { evalAgents, exposed, runnerAgent, TOOL_EXPOSURES, type StaticAgentKind, type ToolExposure } from "./lib/agent.js";
import type { EvalCase } from "./lib/case.js";
import { cliProvider, identityOf, pictureRefusal, providerOf, readProviderFile } from "./lib/provider.js";
import { buildReport, compareReports, comparisonTable, regressions, reportTable, reportText, ReportSchema, trialsPath, partialReport, familyTable, keptResult, type Report, type ReportMeta } from "./lib/report.js";
import { promptDigest, runCases } from "./lib/run.js";
import { openSandboxTrial } from "./lib/sandbox.js";
import { overrideAgentIds, overrideSandboxAgent, type OverriddenCase } from "./lib/sandbox-agent.js";
import { assertSandboxImage } from "./lib/docker-exec.js";
import type { AgentDefinition } from "@inflexa-ai/harness/loop/types.js";
import { okAsync } from "neverthrow";

/** The system prompt and the tools of the run agent are the same for each run, thus any run gives its digest. */
const DIGEST_RUN = evalRun({ planSummary: "", brief: { goal: "digest", matters: [], limits: [], latitude: "fixed" }, steps: [] });

const USAGE = `usage:
  bun run evals run [--provider <file> | --model <id>] [--set dev|held-out|all] [--case <id>]... [--trials 5] [--k 3] [--concurrency 4] [--timeout 180] [--exposure base|read-both|read-write-both|read-script] [--sandbox-agent <agent-id>] [--exec docker|scripted] [--out <file>]
  bun run evals compare <baseline.json> <candidate.json> [--fail-on-regression]
  bun run evals families <a.json> <b.json>

With no --provider, the run uses the conversation model that the CLI configures.
--sandbox-agent runs each selected step case (not a case of the data profiler) with that step agent.
--exec docker (the default) runs each command of a sandbox case in a container of the sandbox image, with no network, over a farm of the package store.
--exec scripted answers each command from the rules of the case, with no container. A case with scriptedOnly runs scripted in each mode.
The report is written again after each trial, thus a run that stops keeps a partial report of the trials that finished.
compare refuses two reports of different models. families lists the cases that one model passes in each trial and the other does not.
A provider file holds an AiSdkProviderConfig: kind, model, baseURL, reasoning, imageToolResults, and apiKey or apiKeyEnv.
A chat case and a report case need a connection with \`imageToolResults\`, because their agents look at pictures.`;

function fail(message: string): never {
    process.stderr.write(`${message}\n\n${USAGE}\n`);
    process.exit(2);
}

function positiveInt(value: string | undefined, fallback: number, name: string): number {
    if (value === undefined) return fallback;
    const parsed = Number(value);
    if (!Number.isInteger(parsed) || parsed < 1) fail(`--${name} must be a positive integer`);
    return parsed;
}

function git(...args: string[]): string | undefined {
    try {
        return execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
    } catch {
        return undefined;
    }
}

/** The code of a run: the version of the harness, and the commit when `origin/main` holds it. */
function codeOf(): Pick<ReportMeta, "harness" | "commit"> {
    // An untracked file runs only through a tracked import, which shows as a change, thus it does not mark the run.
    if (git("status", "--porcelain", "--untracked-files=no") !== "") return { harness: `${harnessPackage.version}-dirty` };
    const commit = git("merge-base", "--is-ancestor", "HEAD", "origin/main") === undefined ? undefined : git("rev-parse", "--short", "HEAD");
    return { harness: harnessPackage.version, commit };
}

function selectCases(set: string, ids: readonly string[]): EvalCase[] {
    if (ids.length > 0) {
        const unknown = ids.filter((id) => !allCases.some((c) => c.id === id));
        if (unknown.length > 0) fail(`unknown case: ${unknown.join(", ")}`);
        return allCases.filter((c) => ids.includes(c.id));
    }
    if (set === "all") return [...allCases];
    if (set !== "dev" && set !== "held-out") fail(`--set must be dev, held-out, or all`);
    return allCases.filter((c) => c.set === set);
}

async function run(args: readonly string[]): Promise<void> {
    const { values } = parseArgs({
        args: [...args],
        options: {
            provider: { type: "string" },
            model: { type: "string" },
            set: { type: "string", default: "dev" },
            case: { type: "string", multiple: true, default: [] },
            trials: { type: "string" },
            k: { type: "string" },
            concurrency: { type: "string" },
            timeout: { type: "string" },
            out: { type: "string" },
            exposure: { type: "string", default: "base" },
            "sandbox-agent": { type: "string" },
            exec: { type: "string", default: "docker" },
        },
    });
    const exposure = TOOL_EXPOSURES.find((name) => name === values.exposure);
    if (exposure === undefined) fail(`--exposure must be one of ${TOOL_EXPOSURES.join(", ")}`);
    const trials = positiveInt(values.trials, 5, "trials");
    const k = positiveInt(values.k, Math.min(3, trials), "k");
    if (k > trials) fail("--k cannot be above --trials");
    const selected = selectCases(values.set, values.case);
    const override = values["sandbox-agent"];
    if (override !== undefined && !overrideAgentIds().includes(override)) fail(`--sandbox-agent must be one of ${overrideAgentIds().join(", ")}`);
    const exec = values.exec === "docker" ? "docker" : values.exec === "scripted" ? "scripted" : fail("--exec must be scripted or docker");
    const cases = override !== undefined ? reported(await overrideSandboxAgent(selected, override), override) : selected;
    if (exec === "docker" && cases.some((c) => c.agent === "sandbox" && c.sandbox.scriptedOnly !== true)) await assertSandboxImage();

    // EVALS_LOG=1 shows the log of the harness, for example the retries of a provider that stalls.
    const logger = process.env["EVALS_LOG"] === "1" ? createConsoleLogger() : createNoopLogger();
    const { provider, identity } =
        values.provider === undefined
            ? await cliProvider(logger, "conversation", values.model)
            : await readProviderFile(values.provider).then((file) => ({ provider: providerOf(file, process.env, logger), identity: identityOf(file) }));
    const refusal = pictureRefusal(cases, provider);
    if (refusal !== undefined) fail(refusal);
    // A sandbox case runs on the sandbox model of the CLI. A provider file serves each case.
    const sandboxCases = cases.filter((c) => c.agent === "sandbox");
    const sandbox = sandboxCases.length === 0 || values.provider !== undefined ? undefined : await cliProvider(logger, "sandbox", values.model);
    const agents = await evalAgents();
    const startedAt = new Date().toISOString();
    // The code loads at the start, thus the code of the start is the code that ran.
    const code = codeOf();
    const digest = promptDigest(
        exposedAgents(agents, exposure),
        [...(await sandboxAgentsOf(sandboxCases)), await runnerAgent(DIGEST_RUN)].map((agent) => exposed(agent, exposure)),
    );

    process.stderr.write(
        `${cases.length} cases x ${trials} trials on ${identity.model}${sandbox === undefined ? "" : ` (sandbox ${sandbox.identity.model})`}, prompt ${digest}\n`,
    );
    const models = [identity.model, ...(sandbox === undefined || sandbox.identity.model === identity.model ? [] : [`${sandbox.identity.model} (sandbox)`])];
    const meta: ReportMeta = { model: models.join(", "), ...code, date: startedAt.slice(0, 10), promptDigest: digest };
    // Only a production run of each case replaces the kept result. Each other file in `results/` is local.
    const full = cases.length === allCases.length && exec === "docker" && exposure === "base" && override === undefined;
    const kept = full ? keptResult(meta.model) : undefined;
    const out = values.out ?? join(import.meta.dirname, "results", `${startedAt.replaceAll(":", "-")}.json`);
    await mkdir(dirname(out), { recursive: true });
    const partial = partialReport(out, (finished) => buildReport({ ...meta, complete: false }, cases.filter((c) => finished.has(c.id)), finished));
    const results = await runCases(cases, {
        agents,
        provider,
        sandboxProvider: sandbox?.provider,
        trials,
        concurrency: positiveInt(values.concurrency, 4, "concurrency"),
        trialTimeoutMs: positiveInt(values.timeout, 180, "timeout") * 1000,
        exposure,
        exec,
        onTrial: (evalCase, result) => {
            process.stderr.write(result.kind === "error" ? "E" : result.pass ? "." : "F");
            partial.add(evalCase, result);
        },
    });
    process.stderr.write("\n");
    await partial.settled();

    const report = buildReport(meta, cases, results);
    await writeFile(out, reportText(report));
    // The kept result changes only now, thus a run that stops leaves it whole.
    if (kept !== undefined) await writeFile(join(import.meta.dirname, "results", kept), reportText(report));
    process.stdout.write(`${reportTable(report, k)}\n\nreport: ${out}\ntrials (local, not for a commit): ${trialsPath(out)}\n`);
}

function reported(overridden: readonly OverriddenCase[], replacement: string): EvalCase[] {
    for (const { evalCase, dropped } of overridden)
        if (dropped.length > 0) process.stderr.write(`${evalCase.id}: ${replacement} holds no ${dropped.join(", ")}, thus the case drops their scripts\n`);
    return overridden.map(({ evalCase }) => evalCase);
}

/** The static agents as a trial of `exposure` holds them, for the prompt digest. */
function exposedAgents(agents: Readonly<Record<StaticAgentKind, AgentDefinition>>, exposure: ToolExposure): Readonly<Record<StaticAgentKind, AgentDefinition>> {
    return {
        conversation: exposed(agents.conversation, exposure),
        planner: exposed(agents.planner, exposure),
        "planner-knowledge": exposed(agents["planner-knowledge"], exposure),
        report: exposed(agents.report, exposure),
        analogy: exposed(agents.analogy, exposure),
    };
}

/** One composition of each sandbox agent that a case names, for the prompt digest. */
async function sandboxAgentsOf(cases: readonly EvalCase[]): Promise<AgentDefinition[]> {
    const setups = new Map(cases.flatMap((c) => (c.agent === "sandbox" ? [[c.sandbox.agentId, c.sandbox] as const] : [])));
    const agents: AgentDefinition[] = [];
    for (const setup of setups.values()) {
        const trial = await openSandboxTrial(setup, { toolOutputStore: { put: () => okAsync(undefined), get: () => okAsync(null) }, label: "digest" });
        await trial.dispose();
        agents.push(trial.agent);
    }
    return agents;
}

async function readReport(path: string): Promise<Report> {
    return parseJsonAs(await readFile(path, "utf8"), ReportSchema);
}

async function compare(args: readonly string[]): Promise<void> {
    const { values, positionals } = parseArgs({
        args: [...args],
        allowPositionals: true,
        options: { "fail-on-regression": { type: "boolean", default: false } },
    });
    const [baselinePath, candidatePath] = positionals;
    if (baselinePath === undefined || candidatePath === undefined) fail("compare needs a baseline report and a candidate report");
    const baseline = await readReport(baselinePath);
    const candidate = await readReport(candidatePath);
    if (baseline.model !== candidate.model) fail(`compare takes two reports of one model, not ${baseline.model} and ${candidate.model}: use families`);
    for (const [name, report] of [["baseline", baseline], ["candidate", candidate]] as const)
        if (report.complete === false) process.stdout.write(`the ${name} is a partial report: its run stopped before each trial ran\n`);
    const comparison = compareReports(baseline, candidate);
    process.stdout.write(`${comparisonTable(comparison, baseline, candidate)}\n`);
    const failures = regressions(comparison);
    if (failures.length > 0) process.stdout.write(`\n${failures.join("\n")}\n`);
    if (values["fail-on-regression"] && failures.length > 0) process.exit(1);
}

async function families(paths: readonly string[]): Promise<void> {
    const [a, b] = paths;
    if (a === undefined || b === undefined) fail("families needs two reports");
    process.stdout.write(`${familyTable(await readReport(a), await readReport(b))}\n`);
}

const [command, ...rest] = process.argv.slice(2);
switch (command) {
    case "run":
        await run(rest);
        break;
    case "compare":
        await compare(rest);
        break;
    case "families":
        await families(rest);
        break;
    default:
        fail(command === undefined ? "a command is required" : `unknown command: ${command}`);
}
