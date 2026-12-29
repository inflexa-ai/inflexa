import { describe, expect, test } from "bun:test";

import { studyTools } from "../lib/downloads.js";
import { REAL_TOOL, evalAgents, evalKnowledgeClient, plannerTrialAgent, runnerAgent, UNSCRIPTED_ERROR, withSandboxScripts, withScriptedTools } from "../lib/agent.js";
import { callTools, reply, scriptedModel, text, toolCall } from "@inflexa-ai/harness/testing.js";
import { asked, assistantText, decides, never, plans, type ChatCase, type EvalCase } from "../lib/case.js";
import { downloadTool, readTextTable } from "../lib/downloads.js";
import { profileTool } from "../lib/project.js";
import { parseReportBriefSeed } from "@inflexa-ai/harness/contracts/report-brief.js";
import { isSyntheticRecordMessage } from "@inflexa-ai/harness/memory/ai-sdk-message-storage.js";
import { NOTIFICATION_ENVELOPE } from "@inflexa-ai/harness/inbox/kinds.js";
import { allCases } from "../cases/index.js";
import { withRunScript } from "@inflexa-ai/harness/loop/run-loop.js";
import { historyOf, promptDigest, runTrial, turnInputOf } from "../lib/run.js";
import { openSandboxTrial } from "../lib/sandbox.js";
import { ReadTableOutputSchema } from "@inflexa-ai/harness/tools/script/file-tools.js";
import type { Tool, ToolContext } from "@inflexa-ai/harness/tools/define-tool.js";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";
import { EVAL_RUN_ID, evalRun, planStep } from "../lib/runner.js";

const agents = await evalAgents();
const agent = agents.conversation;

const BASE = { id: "case", set: "dev", source: "test", maxSteps: 3, grade: never([]) } as const;
const PLANNER = { ...BASE, agent: "planner", start: { study: null, references: {}, pool: [], request: "Which genes change?" } } as const;

function evalCase(overrides: Partial<ChatCase>): ChatCase {
    return { ...BASE, user: "Run a differential expression analysis.", ...overrides };
}

describe("runTrial", () => {
    test("sends the system prompt and each tool of the agent, and grades the calls", async () => {
        const model = scriptedModel([
            callTools(toolCall("c1", "execute_analysis", { mode: "adhoc", request: "Run a differential expression analysis." })),
            reply([text("Started.")]),
        ]);
        const result = await runTrial(
            evalCase({
                tools: { execute_analysis: { ok: { runId: "r1", agent: "run-r1", status: "in_progress" } } },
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

    test("reports a script that gives a value of the wrong shape as an error, not as a grade", async () => {
        const model = scriptedModel([callTools(toolCall("c1", "search_geo_datasets", { query: "sepsis" })), callTools(toolCall("c2", "report", { reason: "No dataset." })), reply([text("None.")])]);
        const tools = { search_geo_datasets: () => ({ ok: { found: 0 } }), report: REAL_TOOL } as const;
        const result = await runTrial({ ...PLANNER, tools }, { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(result).toMatchObject({ kind: "error" });
        expect(result.kind === "error" ? result.error : "").toContain("the script of search_geo_datasets gives a value that the tool cannot give");
    });

    test("a planner that ends on prose gets the one more request of production, which permits only its terminal tools", async () => {
        const model = scriptedModel([reply([text("Here is my plan in prose.")]), callTools(toolCall("c1", "report", { reason: "No counts." })), reply([text("Reported.")])]);
        const result = await runTrial({ ...PLANNER, tools: { report: REAL_TOOL }, maxSteps: 5 }, { agents, provider: model.provider, trialTimeoutMs: 10_000 });
        expect(result).toMatchObject({ kind: "graded", calls: [{ tool: "report", ok: true }] });
        expect(JSON.stringify(model.calls[1]?.prompt)).toContain("You ended without a terminal outcome.");
    });

    test("a planner reads each file and the profile that its seed names", async () => {
        const starts = allCases.flatMap((c) => ((c.agent === "planner" || c.agent === "planner-knowledge") && c.start.study !== null ? [{ id: c.id, ...c.start, study: c.start.study }] : []));
        const written = new Map<string, string>();
        const unread = starts.flatMap(({ id, study, references, outputs }) => {
            const { read_file: read, inspect_data_profile: profile } = studyTools(study, references, outputs);
            if (typeof read !== "function" || typeof profile !== "function") return [id];
            const paths = [...study.files.map((file) => `/project/src-cohort/${file.path}`), ...Object.keys(outputs ?? {})];
            return [...paths.map((path) => read({ path, headLines: 3 }, written)), profile({ scope: "items" }, written)].some((result) => "error" in result) ? [id] : [];
        });
        expect(starts.length).toBeGreaterThan(0);
        expect(unread).toEqual([]);
    });

    test("a scripted agent declares each tool as the real agent does, with the result types in the catalog of run_script", () => {
        const declared = (a: typeof agent) => withRunScript(a).tools.map(({ id, description, jsonSchema }) => ({ id, description, jsonSchema }));
        for (const real of Object.values(agents)) {
            expect(declared(withScriptedTools(real, {}))).toEqual(declared(real));
            expect(declared(withSandboxScripts(real, {}))).toEqual(declared(real));
        }
    });

    test("a read of a report table gives the page and the columns that the call asks for", () => {
        const script = allCases.find(({ id }) => id === "report-binds-chart")?.tools?.read_table;
        const path = "runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv";
        const page = typeof script === "function" ? script({ path, limit: 2, offset: 1, columns: ["symbol"] }, new Map()) : undefined;
        expect(page).toMatchObject({ ok: { columns: ["symbol"], rowCount: 2, totalRows: 610 } });
        expect(readTextTable("runs/r/T1S1/summary.md", "# Summary", {})).toEqual({ error: expect.stringContaining("has no table format") });
    });

    test("a profile lookup of an index root that the project does not hold gives no profile", () => {
        const study = { summary: "s", files: [], organism: { scientificName: "Homo sapiens", taxonId: "9606", source: "metadata", confidence: "high" } } as const;
        expect(profileTool(study)({ indexRootId: "another-root" }).ok).toMatchObject({ state: "absent" });
    });

    test("each table that a report case gives has the shape of a real read", () => {
        const tables = ["runs/0193f7a2-6c1e-7a00-9b1a-2f4c8d9e0a11/differential-expression/work/de_results.csv", "report-sessions/thread-r/derived/direction.csv"];
        const wrong = allCases.flatMap(({ id, agent: kind, tools }) => {
            const script = tools?.read_table;
            if (kind !== "report" || typeof script !== "function") return [];
            const values = tables.map((path) => script({ path }, new Map())).flatMap((result) => ("ok" in result ? [result.ok] : []));
            return values.length > 0 && values.every((value) => ReadTableOutputSchema.safeParse(value).success) ? [] : [id];
        });
        expect(wrong).toEqual([]);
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
    test("a planner case gives the seed alone, and its later turn gives the message of the chat after the seed and the calls", async () => {
        const next = { calls: [assistantText("Submitted.")], message: "Add an enrichment." };

        const [seed, ...rest] = await turnInputOf(PLANNER, []);
        const [message] = await turnInputOf({ ...PLANNER, next }, []);

        expect(String(seed?.content)).toContain("## Research Question\nWhich genes change?");
        expect(rest).toEqual([]);
        expect(historyOf(PLANNER)).toEqual([]);
        expect(historyOf({ ...PLANNER, next })).toEqual([seed!, ...next.calls]);
        expect(String(message?.content)).toContain("Add an enrichment.");
    });

    test("a report case opens with the record of its brief, then the message of the person, and it reads no working memory", async () => {
        const brief = { title: "Response", objective: "Report the response.", audience: ["The lab"], findings: [], exclusions: [], openQuestions: [] };
        const c: EvalCase = { ...BASE, agent: "report", brief, user: "Draft the report." };

        const [record, ...earlier] = historyOf(c);
        const report = await turnInputOf(c, historyOf(c));

        expect(record !== undefined && isSyntheticRecordMessage(record)).toBe(true);
        expect(parseReportBriefSeed(String(record?.content))).toEqual(brief);
        expect(earlier).toEqual([]);
        expect(report.map((message) => message.content)).toEqual(["Draft the report.", "[Project Map]\nProject files, read-only, under /project. Each file, also a downloaded one, is below the folder of its source:\n- /project/src-cohort \"Cohort data\""]);
    });

    test("a run agent case gives the seed of the run, then the items of the turn", async () => {
        const run = evalRun({
            planSummary: "A DE analysis.",
            brief: { goal: "Rank the DE genes.", matters: [], limits: [], latitude: "fixed" },
            steps: [planStep("T1S1", "Differential expression", "Which genes change?")],
        });

        const input = await turnInputOf({ ...BASE, agent: "runner", run, turn: { ask: "Which contrast?", stepId: "T1S1" } }, []);

        expect(input).toHaveLength(2);
        expect(String(input[0]?.content)).toContain("Latitude: fixed");
        expect(String(input[1]?.content)).toContain("Which contrast?");
    });

    test("the submit of a run agent takes an output file of its run, and refuses a file that the run does not have", async () => {
        const run = evalRun({
            planSummary: "A DE analysis.",
            brief: { goal: "Rank the DE genes.", matters: [], limits: [], latitude: "fixed" },
            steps: [planStep("T1S1", "Differential expression", "Which genes change?")],
            summaries: [{ stepId: "T1S1", agentId: "analyst", markdown: "412 genes change." }],
            files: { "T1S1/output/de.csv": "gene,padj\nISG15,0.001\n" },
        });
        const submitted = async (file: string) => {
            const finding = { stepId: "T1S1", title: "412 genes change", description: "412 genes at padj < 0.05.", verdict: "supported", confidence: "medium", confirmation: "padj < 0.05", references: [], files: [], deliverables: [`runs/${EVAL_RUN_ID}/${file}`] };
            const model = scriptedModel([callTools(toolCall("c1", "submit", { synthesis: { findings: [finding], limitations: [] } })), reply([text("Done.")])]);
            const result = await runTrial({ ...BASE, agent: "runner", run, turn: "steps ended", tools: { submit: REAL_TOOL } }, { agents, provider: model.provider, trialTimeoutMs: 10_000 });
            return result.kind === "graded" ? result.calls[0]?.value : result.error;
        };

        expect(await submitted("T1S1/output/de.csv")).toEqual({ accepted: true });
        expect(await submitted("T1S1/output/none.csv")).toMatchObject({ accepted: false, issues: [{ path: "synthesis.findings[0].deliverables[0]" }] });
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
    if (c.agent === "runner") {
        const agent = await runnerAgent(c.run);
        return [...agent.tools, ...(agent.scriptTools ?? [])];
    }
    if ((c.agent === "planner" || c.agent === "planner-knowledge") && c.templates !== undefined) {
        const agent = await plannerTrialAgent(c.start.pool, c.agent === "planner-knowledge" ? evalKnowledgeClient : undefined, c.templates());
        return [...agent.tools, ...(agent.scriptTools ?? [])];
    }
    if (c.agent !== "sandbox") {
        const agent = agents[c.agent ?? "conversation"];
        return [...agent.tools, ...(agent.scriptTools ?? [])];
    }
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

    test("an agent instance gets its items with no envelope of a notification, and a chat gets the envelope", async () => {
        const texts = async (c: EvalCase): Promise<string> => JSON.stringify(await turnInputOf(c, []));
        const instances = allCases.filter((c) => c.agent === "runner" || ((c.agent === "planner" || c.agent === "planner-knowledge") && c.next !== undefined));
        const wakes = allCases.filter((c) => (c.agent === undefined || c.agent === "conversation") && c.items !== undefined);
        expect(instances.length).toBeGreaterThan(0);
        expect(wakes.length).toBeGreaterThan(0);
        for (const c of instances) expect(await texts(c), c.id).not.toContain(NOTIFICATION_ENVELOPE);
        for (const c of wakes) expect(await texts(c), c.id).toContain(NOTIFICATION_ENVELOPE);
    });

    test("each held-out case paraphrases a dev case", () => {
        const dev = new Set(allCases.filter((c) => c.set === "dev").map((c) => c.id));
        for (const c of allCases.filter((c) => c.set === "held-out")) expect(dev.has(c.id.slice(0, -"-held-out".length))).toBe(true);
    });

    test("the prompt digest is stable for one composition", async () => {
        expect(promptDigest(await evalAgents())).toBe(promptDigest(agents));
    });
});
