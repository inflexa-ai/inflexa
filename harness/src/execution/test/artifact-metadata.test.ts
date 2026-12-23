import { mkdtemp, mkdir, writeFile } from "node:fs/promises";
import { textOf } from "../../lib/unknown-text.js";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "bun:test";
import type { LanguageModelV4CallOptions, LanguageModelV4ToolResultPart } from "@ai-sdk/provider";
import type { ModelMessage } from "ai";
import { ok, okAsync } from "neverthrow";
import { z } from "zod";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import type { AgentSession } from "../../auth/types.js";
import type { LlmUsageRecord } from "../../billing/usage-recorder.js";
import { isSyntheticUserMessage } from "../../memory/ai-sdk-message-storage.js";
import type { AgentDefinition } from "../../loop/types.js";
import type { ChatProvider } from "../../providers/types.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { callTools, reply, scriptedModel, text, toolCall, type ScriptedReply } from "../../testing.js";
import { defineTool, type Tool } from "../../tools/define-tool.js";
import { createFileMetadataCell, createSubmitFileMetadataTool } from "../../tools/sandbox/submit-file-metadata.js";
import { createGrepTool, createReadFileTool } from "../../tools/workspace/index.js";
import { createWorkspaceFilesystem } from "../../workspace/filesystem.js";

import { generateFileMetadata, scanOutputs, type GenerateFileMetadataOptions, type OutputFile } from "../artifact-metadata.js";
import { presentAt, presentFind } from "../../lib/present.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { diskReads } from "../../workspace/__fixtures__/read-access.js";

/** A reply that calls `submit_file_metadata` with `notes`. */
function submitCall(id: string, notes: unknown[]): ScriptedReply {
    return callTools(toolCall(id, "submit_file_metadata", { notes }));
}

/** A terminal text reply (the model stops calling tools). */
function stopTurn(value = "done"): ScriptedReply {
    return reply([text(value)]);
}

/** A reply that calls `read_file` on a path. */
function readFileCall(id: string, path: string): ScriptedReply {
    return callTools(toolCall(id, "read_file", { path }));
}

function toolResults(call: LanguageModelV4CallOptions): LanguageModelV4ToolResultPart[] {
    return call.prompt.flatMap((message) => (message.role === "tool" ? message.content : [])).flatMap((part) => (part.type === "tool-result" ? [part] : []));
}

/** A note on one file. */
function desc(path: string, description = `desc ${path}`) {
    return { target: { kind: "file", path, title: `title ${path}` }, description, kind: "result-table" };
}

const files = (...paths: string[]): OutputFile[] => paths.map((path) => ({ path, size: 10 }));

const FILES_3 = files("a.csv", "results/b.tsv", "c.json");
const NOTES_3 = [desc("a.csv"), desc("results/b.tsv"), desc("c.json")];

/** The outputs of a clustering step: 40 equal plots, a table, an object, and a log. */
const PLOTS = Array.from({ length: 40 }, (_, i) => `figures/umap_g${String(i).padStart(2, "0")}.png`);
const CLUSTER_FILES = files(...PLOTS, "output/markers.csv", "output/clustered.h5ad", "logs/run.log");

const TRANSCRIPT: ModelMessage[] = [
    { role: "user", content: "Produce a count matrix under output/." },
    { role: "assistant", content: [{ type: "text", text: "Wrote the count matrix." }] },
];

/** A step agent with `tools`, then the output tool bound to the returned cell. */
function stepAgent(tools: readonly Tool[] = []): Pick<GenerateFileMetadataOptions, "agent" | "cell"> {
    const cell = createFileMetadataCell();
    const agent: AgentDefinition = {
        id: "test-step-agent",
        systemPrompt: "You are a test step agent.",
        model: "claude-opus-4-7",
        tools: [...tools, createSubmitFileMetadataTool(cell)],
        maxIterations: 30,
    };
    return { agent, cell };
}

/** The options of one run of the describer over `outputs`, with the default step agent. */
function options(provider: ChatProvider, outputs: readonly OutputFile[], over: Partial<GenerateFileMetadataOptions> = {}): GenerateFileMetadataOptions {
    return {
        provider,
        session: makeSession(),
        files: outputs,
        resourceId: "r-1",
        transcript: TRANSCRIPT,
        ...stepAgent(),
        ...over,
    };
}

describe("the notes of a step on its output files", () => {
    it("asks nothing for a step with no output", async () => {
        const { provider, calls } = scriptedModel([]);
        expect(await generateFileMetadata(options(provider, []))).toEqual({ notes: [], messages: [] });
        expect(calls).toHaveLength(0);
    });

    it("equal plots get one note, and an object gets one too", async () => {
        const plots = presentFind(scanOutputs(CLUSTER_FILES).menu.sets, (set) => set.memberCount === 40);
        const { provider, calls } = scriptedModel([
            submitCall("t1", [
                {
                    target: { kind: "group", name: "UMAP of a gene", members: [{ kind: "set", setId: plots.id }] },
                    description: "The UMAP colored by one gene.",
                    kind: "figure",
                },
                desc("output/markers.csv", "The markers of each cluster."),
                { ...desc("output/clustered.h5ad", "The cells with their clusters."), kind: "single-cell", watchOut: "X is log-normalized." },
            ]),
            stopTurn(),
        ]);

        const { notes } = await generateFileMetadata(options(provider, CLUSTER_FILES));

        expect(notes).toHaveLength(3);
        expect(notes[0]).toMatchObject({ target: { kind: "group", name: "UMAP of a gene", pattern: plots.pathTemplate }, note: { kind: "figure" } });
        expect(notes[0]?.paths).toEqual(PLOTS);
        expect(notes[2]).toEqual({
            target: { kind: "item" },
            paths: ["output/clustered.h5ad"],
            note: {
                title: "title output/clustered.h5ad",
                description: "The cells with their clusters.",
                kind: "single-cell",
                watchOut: "X is log-normalized.",
            },
        });
        // The request lists the 40 plots on one line, and no format is out.
        const asked = JSON.stringify(presentAt(calls, 0).prompt.at(-1));
        expect(asked).toContain(`set ${plots.id}: 40 files`);
        expect(asked).not.toContain(PLOTS[20] ?? "");
        expect(asked).toContain("output/clustered.h5ad");
    });

    it.each(["file", "dataset"] as const)("a store is one line of the request, and a target of the kind %s gives its item one note", async (kind) => {
        const store: OutputFile = { path: "output/cells.zarr", size: 5000, dataset: { kind: "zarr", members: 501 } };
        const { provider, calls } = scriptedModel([
            submitCall("t1", [
                { ...desc("", "The cells with their clusters."), target: { kind, path: "output/cells.zarr", title: "Cells" }, kind: "single-cell" },
            ]),
            stopTurn(),
        ]);

        const { notes } = await generateFileMetadata(options(provider, [store, ...files("output/de.csv")]));

        expect(notes).toEqual([
            {
                target: { kind: "item" },
                paths: ["output/cells.zarr"],
                note: { title: "Cells", description: "The cells with their clusters.", kind: "single-cell" },
            },
        ]);
        expect(JSON.stringify(presentAt(calls, 0).prompt.at(-1))).toContain("`output/cells.zarr`: one zarr dataset of 501 files");
    });

    it("a folder that no metadata proves as a dataset gives a group with the name of its title", async () => {
        const parts = Array.from({ length: 3 }, (_, i) => `output/model/part_${i}.bin`);
        const target = { kind: "dataset", path: "output/model", title: "Fitted model, all donors" };
        const { provider } = scriptedModel([submitCall("t1", [{ target, description: "The parts of the model.", kind: "model" }]), stopTurn()]);

        const { notes } = await generateFileMetadata(options(provider, files(...parts)));

        expect(notes).toEqual([
            {
                target: { kind: "group", id: "dataset/output/model", name: "Fitted model, all donors", pattern: "output/model/" },
                paths: parts,
                note: { description: "The parts of the model.", kind: "model" },
            },
        ]);
    });

    it("continues the conversation of the step agent and returns only the messages of the exchange", async () => {
        const { provider, calls } = scriptedModel([submitCall("t1", NOTES_3), stopTurn()]);
        const step = stepAgent();

        const out = await generateFileMetadata(options(provider, FILES_3, step));

        const first = presentAt(calls, 0);
        expect(first.prompt[0]).toMatchObject({ role: "system", content: "You are a test step agent." });
        expect(first.tools?.map((t) => t.name)).toEqual(step.agent.tools.map((t) => t.id));
        expect(first.prompt.slice(1, 1 + TRANSCRIPT.length)).toMatchObject([
            { role: "user", content: [{ type: "text", text: "Produce a count matrix under output/." }] },
            { role: "assistant", content: [{ type: "text", text: "Wrote the count matrix." }] },
        ]);
        expect(out.messages.map((m) => m.role)).toEqual(["user", "assistant", "tool", "assistant"]);
        expect(isSyntheticUserMessage(presentAt(out.messages, 0))).toBe(true);
        expect(textOf(presentAt(out.messages, 0).content)).toContain("results/b.tsv");
    });

    it("accepts a note on one file only, because a file with no note keeps its facts", async () => {
        const { provider, calls } = scriptedModel([submitCall("t1", [desc("a.csv")]), stopTurn()]);

        const { notes } = await generateFileMetadata(options(provider, FILES_3));

        expect(notes.map((entry) => entry.paths)).toEqual([["a.csv"]]);
        const result = presentFind(toolResults(presentAt(calls, 1)), (part) => part.toolCallId === "t1");
        expect(result.output).toEqual({ type: "json", value: { accepted: true } });
    });

    it("gives back a path that the step did not write, and takes the corrected submission", async () => {
        const { provider, calls } = scriptedModel([
            submitCall("t1", [desc("a.csv", "first"), desc("ghost.csv")]),
            submitCall("t2", [desc("a.csv", "second")]),
            stopTurn(),
        ]);

        const { notes } = await generateFileMetadata(options(provider, FILES_3));

        const result = presentFind(toolResults(presentAt(calls, 1)), (part) => part.toolCallId === "t1");
        expect(JSON.stringify(result.output)).toContain('"accepted":false');
        expect(JSON.stringify(result.output)).toContain("ghost.csv");
        expect(notes.map((entry) => entry.note.description)).toEqual(["second"]);
    });

    it("keeps the last accepted submission over a later one with a fault, and no note of a submission that was not accepted", async () => {
        const later = scriptedModel([submitCall("t1", [desc("a.csv", "accepted")]), submitCall("t2", [desc("a.csv", "later"), desc("ghost.csv")]), stopTurn()]);
        const never = scriptedModel([submitCall("t1", [desc("a.csv", "good"), desc("ghost.csv")]), stopTurn()]);

        const kept = await generateFileMetadata(options(later.provider, FILES_3));
        const refused = await generateFileMetadata(options(never.provider, FILES_3));

        expect(kept.notes.map((entry) => entry.note.description)).toEqual(["accepted"]);
        expect(refused.notes).toEqual([]);
    });

    it("reads a persisted file before it submits", async () => {
        const base = await mkdtemp(join(tmpdir(), "artifact-meta-"));
        const stepDir = join(base, "analysis-001", "runs", "run-1", "step-1");
        await mkdir(join(stepDir, "output"), { recursive: true });
        await writeFile(join(stepDir, "output", "a.csv"), "gene,count\nTP53,42\n");
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(base, id)),
            }),
        );
        const { provider, calls } = scriptedModel([readFileCall("r1", "output/a.csv"), submitCall("t1", [desc("output/a.csv")]), stopTurn()]);
        const step = stepAgent([createReadFileTool(fs, "/analysis-001/runs/run-1/step-1"), createGrepTool(fs, "/analysis-001/runs/run-1/step-1")]);

        const { notes } = await generateFileMetadata(options(provider, files("output/a.csv"), { resourceId: "analysis-001", ...step }));

        expect(JSON.stringify(presentAt(calls, 1).prompt)).toContain("TP53");
        expect(notes).toHaveLength(1);
    });

    it("refuses a tool outside the mask, and the refusal names the four tools that can run", async () => {
        let ran = false;
        const execProbe = defineTool({
            id: "execute_command",
            description: "Run a command.",
            inputSchema: z.object({ command: z.array(z.string()) }),
            view: "none",
            describeCall: "none",
            execute: () => {
                ran = true;
                return Promise.resolve(ok({ exitCode: 0 }));
            },
        });
        const { provider, calls } = scriptedModel([callTools(toolCall("x1", "execute_command", { command: ["ls"] })), submitCall("t1", NOTES_3), stopTurn()]);

        await generateFileMetadata(options(provider, FILES_3, stepAgent([execProbe])));

        const refusal = presentFind(toolResults(presentAt(calls, 1)), (part) => part.toolCallId === "x1");
        expect(refusal.output.type).toBe("error-text");
        expect(JSON.stringify(refusal)).toContain("The tools that can run now: submit_file_metadata, read_file, grep, read_tool_output.");
        expect(ran).toBe(false);
    });

    it("gives no note when the model never calls the tool, and says so in the log", async () => {
        const { provider } = scriptedModel([stopTurn("I cannot help")]);
        const logger = createCapturingLogger();

        const out = await generateFileMetadata(options(provider, FILES_3, { logger }));

        expect(out.notes).toEqual([]);
        expect(logger.records.filter((r) => r.level === "warn").map((r) => r.fields)).toMatchObject([{ fileCount: 3 }]);
    });

    it("an agent with no output tool falls back to no note, with one warn and no model call", async () => {
        const { provider, calls } = scriptedModel([]);
        const logger = createCapturingLogger();
        const { agent } = stepAgent();

        const out = await generateFileMetadata(options(provider, FILES_3, { agent: { ...agent, tools: [] }, logger }));

        expect(calls).toHaveLength(0);
        expect(out).toEqual({ notes: [], messages: [] });
        expect(logger.records.filter((r) => r.level === "warn").map((r) => r.fields)).toMatchObject([{ agentId: "test-step-agent", fileCount: 3 }]);
    });

    it("records each call under the accounting id file-metadata-describer and the step of the session", async () => {
        const { provider } = scriptedModel([{ ...submitCall("t1", NOTES_3), usage: { inputTokens: 10, outputTokens: 2 } }, stopTurn()]);
        const records: LlmUsageRecord[] = [];
        const session: AgentSession = { ...makeSession(), runFrame: { runId: "run-1", stepId: "T1S1" } };

        await generateFileMetadata(
            options(provider, FILES_3, {
                session,
                usageRecorder: {
                    record: (record) => {
                        records.push(record);
                        return okAsync(undefined);
                    },
                },
            }),
        );

        expect(records).toHaveLength(1);
        expect(records[0]).toMatchObject({ agentId: "file-metadata-describer", runId: "run-1", stepId: "T1S1" });
        expect(presentAt(records, 0).recordKey).toBe("run-1:T1S1:conversation-agent>file-metadata-describer:response-0");
    });
});
