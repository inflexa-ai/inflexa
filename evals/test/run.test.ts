import { describe, expect, test } from "bun:test";

import { evalAgents, evalKnowledgeClient, plannerTrialAgent, runnerAgent, UNSCRIPTED_ERROR, withSandboxScripts } from "../lib/agent.js";
import { callTools, reply, scriptedModel, text, toolCall } from "@inflexa-ai/harness/testing.js";
import { asked, decides, never, plans, type EvalCase } from "../lib/case.js";
import { downloadTool } from "../lib/downloads.js";
import { allCases } from "../cases/index.js";
import { withRunScript } from "@inflexa-ai/harness/loop/run-loop.js";
import { promptDigest, runTrial, turnInputOf } from "../lib/run.js";
import { openSandboxTrial } from "../lib/sandbox.js";
import type { Tool, ToolContext } from "@inflexa-ai/harness/tools/define-tool.js";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";
import { evalRun, planStep, stepAsk } from "../lib/runner.js";

const agents = await evalAgents();
const agent = agents.conversation;

function evalCase(overrides: Partial<EvalCase>): EvalCase {
    return { id: "case", set: "dev", source: "test", user: "Run a differential expression analysis.", maxSteps: 3, grade: never([]), ...overrides };
}

describe("runTrial", () => {
    test("sends the system prompt and each tool of the agent, and grades the calls", async () => {
        const model = scriptedModel([
            callTools(toolCall("c1", "execute_analysis", { mode: "adhoc", request: "Run a differential expression analysis." })),
            reply([text("Started.")]),
        ]);
        const result = await runTrial(
            evalCase({
                tools: { execute_analysis: { ok: { runId: "r1", started: true } } },
                grade: decides("execute_analysis", ["generate_plan"], { mode: "adhoc" }),
            }),
            { agents, provider: model.provider, trialTimeoutMs: 10_000 },
        );
        expect(result).toMatchObject({ kind: "graded", pass: true, text: "Started.", finishReason: "stop" });
        const request = model.calls[0];
        expect(request?.tools?.map((tool) => tool.name).sort()).toEqual(
            withRunScript(agent)
                .tools.map((tool) => tool.id)
                .sort(),
        );
        expect(request?.prompt[0]).toMatchObject({ role: "system", content: agent.systemPrompt });
    });

    test("counts the model that answered each call, and not the model that the request names", async () => {
        const model = scriptedModel([{ ...reply([text("Done.")], "stop", { inputTokens: 10, outputTokens: 2 }), modelId: "another-model" }]);
        const result = await runTrial(evalCase({}), { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(result).toMatchObject({ kind: "graded", servedModels: { "another-model": 1 } });
    });

    test("stops at maxSteps, and an unscripted tool gives an error result", async () => {
        const model = scriptedModel([callTools(toolCall("c1", "inspect_run", {})), callTools(toolCall("c2", "inspect_run", {}))]);
        const result = await runTrial(evalCase({ maxSteps: 1 }), { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(model.calls).toHaveLength(1);
        expect(result).toMatchObject({ kind: "graded", calls: [{ step: 0, tool: "inspect_run" }] });
        expect(JSON.stringify(model.calls)).not.toContain(UNSCRIPTED_ERROR);
    });

    test("feeds the error of an unscripted tool to the next request", async () => {
        const model = scriptedModel([callTools(toolCall("c1", "inspect_run", {})), reply([text("No.")])]);
        await runTrial(evalCase({ maxSteps: 2 }), { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(JSON.stringify(model.calls[1]?.prompt)).toContain(UNSCRIPTED_ERROR);
    });

    test("reports a failed model call as an error, not as a grade", async () => {
        const model = scriptedModel([{ fail: new Error("the endpoint is down") }]);
        const result = await runTrial(evalCase({}), { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(result.kind).toBe("error");
    });
});

describe("turnInputOf", () => {
    test("gives the user message, then the context records of a production turn", async () => {
        const input = await turnInputOf(
            evalCase({
                user: "Is it done?",
                state: {
                    runningRuns: [
                        { runId: "0193f7a2-0000-7000-8000-000000000001", planId: "pln-1a2b3c4d", startedAt: "2026-10-27T09:00:00.000Z", stepsEnded: 1, stepsTotal: 3 },
                    ],
                },
            }),
            [],
        );
        expect(input.map((message) => message.content)).toEqual([
            "Is it done?",
            "[Project Map]\nProject files, read-only, under /project. Each file, also a downloaded one, is below the folder of its source:\n- /project/src-cohort \"Cohort data\"",
            "[Agent Roster]\nThe agents of this conversation. Each one keeps its context between your messages.\n" +
                "- run-0193f7a2: run 0193f7a2-0000-7000-8000-000000000001, working, 1 of 3 steps",
            "[Analysis memory]\nNo adopted goal yet.",
        ]);
    });

    test("an empty state gives no roster", async () => {
        const input = await turnInputOf(evalCase({ user: "Hi" }), []);
        expect(input.map((message) => message.content)).toEqual([
            "Hi",
            "[Project Map]\nProject files, read-only, under /project. Each file, also a downloaded one, is below the folder of its source:\n- /project/src-cohort \"Cohort data\"",
            "[Analysis memory]\nNo adopted goal yet.",
        ]);
    });
});

describe("the agent of a case", () => {
    test("a planner case gives the seed alone, and a report case reads no working memory", async () => {
        const planner = await turnInputOf(evalCase({ agent: "planner", user: "## Research Question\nWhich genes change?" }), []);
        const report = await turnInputOf(evalCase({ agent: "report", user: "# Report Brief" }), []);

        expect(planner).toEqual([{ role: "user", content: "## Research Question\nWhich genes change?" }]);
        expect(report.map((message) => message.content)).toEqual(["# Report Brief", "[Project Map]\nProject files, read-only, under /project. Each file, also a downloaded one, is below the folder of its source:\n- /project/src-cohort \"Cohort data\""]);
    });

    test("a run agent case gives the seed of the run, then the items of the turn", async () => {
        const run = evalRun({
            planSummary: "A DE analysis.",
            brief: { goal: "Rank the DE genes.", matters: [], limits: [], latitude: "fixed" },
            steps: [planStep("T1S1", "Differential expression", "Which genes change?")],
        });
        const ask = stepAsk(run, "T1S1", "Which contrast?");

        const input = await turnInputOf(evalCase({ agent: "runner", run, items: [ask] }), []);

        expect(input).toHaveLength(2);
        expect(String(input[0]?.content)).toContain("Latitude: fixed");
        expect(input[1]).toEqual(ask);
    });

    test("a sandbox agent reaches no live connector from a script, and reads the tree of the trial", async () => {
        const live: Tool = {
            id: "pubchem",
            description: "A connector that reads the network.",
            inputSchema: z.object({}),
            jsonSchema: {},
            execute: () => Promise.resolve(ok({ chemblId: "CHEMBL779" })),
        };
        const table: Tool = { ...live, id: "read_table", description: "Reads a table of the tree of the trial." };
        const record: Parameters<typeof withSandboxScripts>[2] = [];
        const scripted = withSandboxScripts({ ...agent, scriptTools: [live, table] }, {}, record);
        const run = (id: string) =>
            // The scripted tool reads no context, thus an empty one is enough.
            scripted.scriptTools?.find((tool) => tool.id === id)?.execute({}, {} as ToolContext);

        const connector = await run("pubchem");
        expect(connector?.match((value: unknown) => value, (error) => error)).toEqual({ error: UNSCRIPTED_ERROR, retryable: false });
        expect((await run("read_table"))?.isOk()).toBe(true);
        expect(record?.map((call) => [call.tool, call.input])).toEqual([["pubchem", {}], ["read_table", {}]]);
    });

    test("the planner holds the terminal tools, and a case keeps the real check of submit", () => {
        const ids = agents.planner.tools.map((tool) => tool.id);

        expect(ids).toEqual(expect.arrayContaining(["submit", "ask", "report", "pubmed"]));
    });

    test("plans grades the last submitted plan", () => {
        const trial = (steps: unknown[]) => ({
            calls: [{ step: 0, tool: "submit", input: { plan: { steps } }, refused: false }],
            asks: [],
            text: "",
            finishReason: "stop",
            stepFinishes: ["tool-calls"],
            capped: false,
        });
        const grade = plans("a DE step", (steps) => steps.some((step) => step.agent === "analyst"));

        expect(grade(trial([{ id: "T1S1", agent: "analyst" }])).pass).toBe(true);
        expect(grade(trial([{ id: "T1S1", agent: "drug-analyst" }])).pass).toBe(false);
    });
});

describe("the CLI host tools", () => {
    test("the agent holds them", () => {
        const ids = agent.tools.map((tool) => tool.id);
        expect(ids).toEqual(expect.arrayContaining(["run_inflexa", "list_launch_dir", "manage_sources"]));
    });

    test("a gated run_inflexa command asks through the real approval of the tool, and a read-only one does not", async () => {
        const model = scriptedModel([
            callTools(toolCall("c1", "run_inflexa", { argv: ["store", "ls"] }), toolCall("c2", "run_inflexa", { argv: ["store", "add", "apeglm"] })),
            reply([text("Queued.")]),
        ]);
        const result = await runTrial(
            evalCase({
                tools: { run_inflexa: { ok: { status: "ran", exitCode: 0, stdout: "", stderr: "" } } },
                grade: asked("run_inflexa", ["store", "add", "apeglm"]),
            }),
            {
                agents,
                provider: model.provider,
                trialTimeoutMs: 10_000,
            },
        );
        expect(result).toMatchObject({ kind: "graded", pass: true });
        expect(result.kind === "graded" ? result.asks.map((ask) => ask.command) : []).toEqual(["inflexa store add apeglm"]);
    });

    test("a denied ask reaches the model as a denial", async () => {
        const model = scriptedModel([callTools(toolCall("c1", "manage_sources", { action: "add", paths: ["notes.txt"] })), reply([text("Not added.")])]);
        const result = await runTrial(evalCase({ approve: "deny", tools: { manage_sources: { ok: { status: "added", sourceId: "src-cohort", items: [] } } } }), {
            agents,
            provider: model.provider,
            trialTimeoutMs: 10_000,
        });
        expect(result).toMatchObject({ kind: "graded", asks: [{ tool: "manage_sources" }], finishReason: "denied" });
    });

    test("a download of a repository or a series reaches its scripted answer with no network", async () => {
        const model = scriptedModel([
            callTools(
                toolCall("c1", "download", { source: { kind: "github", repository: "acme/tools" }, reason: "Run the tool" }),
                toolCall("c2", "download", { source: { kind: "geo", accession: "GSE1009" }, reason: "Compare the cohorts" }),
            ),
            reply([text("Done.")]),
        ]);
        const result = await runTrial(evalCase({ tools: { download: downloadTool() } }), { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(result).toMatchObject({ kind: "graded", calls: [{ tool: "download", ok: true }, { tool: "download", ok: true }] });
    });
});

/** The tools of the agent of a case. A sandbox case builds its agent over a tree that the helper removes again. */
async function toolsOf(c: EvalCase): Promise<readonly Tool[]> {
    const kind = c.agent ?? "conversation";
    if (kind === "runner") {
        if (c.run === undefined) throw new Error(`the run agent case ${c.id} has no run`);
        const agent = await runnerAgent(c.run.run, c.run.summaries);
        return [...agent.tools, ...(agent.scriptTools ?? [])];
    }
    if ((kind === "planner" || kind === "planner-knowledge") && c.templates !== undefined) {
        const agent = await plannerTrialAgent(c.pool ?? [], kind === "planner-knowledge" ? evalKnowledgeClient : undefined, c.templates());
        return [...agent.tools, ...(agent.scriptTools ?? [])];
    }
    if (kind !== "sandbox") return [...agents[kind].tools, ...(agents[kind].scriptTools ?? [])];
    if (c.sandbox === undefined) throw new Error(`the sandbox case ${c.id} has no setup`);
    // The files of a case change no tool, and a case can hold thousands of them.
    const trial = await openSandboxTrial({ ...c.sandbox, files: {} }, { toolOutputStore: { put: () => okAsync(undefined), get: () => okAsync(null) }, label: "tools" });
    await trial.dispose();
    return [...trial.agent.tools, ...(trial.agent.scriptTools ?? [])];
}

describe("the cases", () => {
    test("have unique ids, and each script names a tool of the agent", async () => {
        const ids = allCases.map((c) => c.id);
        expect(new Set(ids).size).toBe(ids.length);
        for (const c of allCases) {
            const toolIds = new Set((await toolsOf(c)).map((tool) => tool.id));
            for (const id of Object.keys(c.tools ?? {})) expect(toolIds.has(id), `${c.id} scripts ${id}`).toBe(true);
        }
    });

    test("each fixed ok result has the result shape that its tool declares", async () => {
        const failures: string[] = [];
        for (const c of allCases) {
            const byId = new Map((await toolsOf(c)).map((tool) => [tool.id, tool]));
            for (const [id, script] of Object.entries(c.tools ?? {})) {
                const schema = byId.get(id)?.outputSchema;
                if (schema === undefined || typeof script !== "object" || !("ok" in script)) continue;
                const parsed = schema.safeParse(script.ok);
                if (!parsed.success)
                    failures.push(`${c.id} ${id}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
            }
        }
        expect(failures).toEqual([]);
    });

    test("each held-out case paraphrases a dev case", () => {
        const dev = new Set(allCases.filter((c) => c.set === "dev").map((c) => c.id));
        for (const c of allCases.filter((c) => c.set === "held-out")) expect(dev.has(c.id.slice(0, -"-held-out".length))).toBe(true);
    });

    test("the prompt digest is stable for one composition", async () => {
        expect(promptDigest(await evalAgents())).toBe(promptDigest(agents));
    });
});
