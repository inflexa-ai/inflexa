import { describe, expect, it } from "bun:test";
import { ok } from "neverthrow";
import { z } from "zod";

import { defineTool } from "../../tools/define-tool.js";
import { computeDetail } from "../../loop/tool-detail.js";
import { createNoopLogger } from "../../lib/console-logger.js";
import { createEditFileTool, type EditIntentStore } from "../../tools/workspace/edit-file.js";
import { createWriteFileTool } from "../../tools/workspace/write-file.js";
import type { WorkspaceMutator } from "../../tools/workspace/mutator.js";
import { makeFakeWorkspaceFs } from "../../agents/sandbox/__fixtures__/deps.js";
import { ChatPartSchema } from "../../contracts/schemas/chat-parts.js";
import { activityForTool, applyTreeDelta, buildFileTree, sandboxTreeDelta, stepPartId, synthesisEmission, toolProgressOf } from "../sandbox-step-translate.js";

describe("stepPartId", () => {
    it("pins the id shape the run-stream fold reconciles on", () => {
        expect(stepPartId("step-activity", "run-1", "qc")).toBe("step-activity-run-1-qc");
        expect(stepPartId("step-file-tree", "run-1", "qc")).toBe("step-file-tree-run-1-qc");
        expect(stepPartId("step-summary", "run-1", "qc")).toBe("step-summary-run-1-qc");
        expect(stepPartId("step-output", "run-1", "qc")).toBe("step-output-run-1-qc");
        expect(stepPartId("step-blocked", "run-1", "qc")).toBe("step-blocked-run-1-qc");
    });

    it("gives every step of a run its own id, and every run its own", () => {
        expect(stepPartId("step-activity", "run-1", "qc")).not.toBe(stepPartId("step-activity", "run-1", "cluster"));
        expect(stepPartId("step-activity", "run-1", "qc")).not.toBe(stepPartId("step-activity", "run-2", "qc"));
    });

    it("keeps the two reconciling kinds of one step apart", () => {
        expect(stepPartId("step-activity", "run-1", "qc")).not.toBe(stepPartId("step-file-tree", "run-1", "qc"));
    });

    it("is a pure function of its three arguments", () => {
        expect(stepPartId("step-activity", "data-profile", "profile")).toBe(stepPartId("step-activity", "data-profile", "profile"));
        expect(stepPartId("step-activity", "data-profile", "profile")).toBe("step-activity-data-profile-profile");
    });
});

describe("activityForTool", () => {
    // The real sandbox mutate tools, so this covers the hooks a step actually calls.
    const notDrivenIntents: EditIntentStore = {
        put: () => {
            throw new Error("intents.put: not driven by this test");
        },
        get: () => {
            throw new Error("intents.get: not driven by this test");
        },
    };
    const notDrivenMutator: WorkspaceMutator = {
        writeFile: () => {
            throw new Error("mutator.writeFile: not driven by this test");
        },
        recordWrite: () => {
            throw new Error("mutator.recordWrite: not driven by this test");
        },
        keepEarlierRun: () => {
            throw new Error("mutator.keepEarlierRun: not driven by this test");
        },
    };
    const tools = [
        createWriteFileTool({ mutator: notDrivenMutator }),
        createEditFileTool({
            mutator: notDrivenMutator,
            workspaceFilesystem: makeFakeWorkspaceFs(),
            workingDir: "/a/runs/r1/s1",
            intents: notDrivenIntents,
        }),
        // Deliberately NOT a real tool id. The fallback needs a hookless tool to exercise, and
        // borrowing a shipped name would assert that tool is hookless — a claim that goes stale the
        // moment it gains one, while the test keeps passing on the fabricated stand-in.
        defineTool({
            id: "hookless_probe",
            description: "Declares no hook, so the fallback is what it exercises.",
            inputSchema: z.object({ dir: z.string() }),
            describeCall: "none",
            view: "none",
            execute: () => Promise.resolve(ok({})),
        }),
    ];
    // The detail that the loop puts on the event of a call: the hook of the tool, run on the input of the call.
    const phrase = (name: string, input: unknown): string => {
        const tool = tools.find((candidate) => candidate.id === name);
        return activityForTool(name, tool === undefined ? undefined : computeDetail(tool, input, createNoopLogger()));
    };

    it("phrases a call as the tool's name plus its own hook's description", () => {
        expect(phrase("write_file", { path: "scripts/run.py", content: "" })).toBe("write_file scripts/run.py");
        expect(phrase("edit_file", { path: "output/sub/result.csv", old_string: "a", new_string: "b" })).toBe("edit_file output/sub/result.csv");
    });

    // This phrase renders alone, with no tool name beside it — so a bare detail would make a write and
    // an edit of the same path indistinguishable, which is the very confusion the hook exists to end.
    it("keeps a write and an edit of the same path apart", () => {
        const path = { path: "output/result.csv" };
        const write = phrase("write_file", { ...path, content: "" });
        const edit = phrase("edit_file", { ...path, old_string: "a", new_string: "b" });
        expect(write).not.toBe(edit);
    });

    it("names the tool when it declares no hook", () => {
        expect(phrase("hookless_probe", { dir: "output" })).toBe("hookless_probe");
    });

    it("names the tool when the event has no detail", () => {
        expect(activityForTool("write_file")).toBe("write_file");
        expect(activityForTool("list_available_packages")).toBe("list_available_packages");
    });

    it("names the tool for a call that has no detail", () => {
        // Absent from the list.
        expect(phrase("execute_command", { command: ["python", "run.py"] })).toBe("execute_command");
        // Present, but the input does not satisfy its schema.
        expect(phrase("write_file", { pathname: "scripts/run.py" })).toBe("write_file");
    });
});

describe("sandboxTreeDelta", () => {
    const part = (event: unknown) => ({ type: "data-sandbox-event", data: { execId: "e", event } });

    it("extracts the tree from a file-tree sandbox event", () => {
        const tree = { added: ["output/a.csv"], modified: [], removed: [] };
        expect(sandboxTreeDelta(part({ kind: "file-tree", tree }))).toEqual(tree);
    });

    it("returns null for non-file-tree sandbox events and other parts", () => {
        expect(sandboxTreeDelta(part({ kind: "phase" }))).toBeNull();
        expect(sandboxTreeDelta(part({ kind: "file-tree" }))).toBeNull(); // no tree
        expect(sandboxTreeDelta({ type: "data-step-activity" })).toBeNull();
    });
});

describe("toolProgressOf", () => {
    it("gives the call and the text of a progress part, and null for another part or a malformed one", () => {
        const data = { id: "progress-tu", toolUseId: "tu", text: "a.txt: 1 B of 2 B" };
        expect(toolProgressOf({ type: "data-tool-progress", data })).toEqual({ toolUseId: "tu", text: "a.txt: 1 B of 2 B" });
        expect(toolProgressOf({ type: "data-tool-progress", data: { id: "progress-tu", text: "x" } })).toBeNull();
        expect(toolProgressOf({ type: "data-step-activity", data })).toBeNull();
    });
});

describe("applyTreeDelta", () => {
    it("folds added/modified/removed deltas across execs into one cumulative set", () => {
        const files = new Set<string>();
        // exec 1 writes two files
        applyTreeDelta(files, { added: ["scripts/run.R", "output/a.csv"] });
        // exec 2 modifies one, adds a log, removes a temp
        applyTreeDelta(files, {
            added: ["logs/run.log", "tmp/scratch"],
            modified: ["output/a.csv"],
        });
        applyTreeDelta(files, { removed: ["tmp/scratch"] });

        expect([...files].sort()).toEqual(["logs/run.log", "output/a.csv", "scripts/run.R"]);
    });
});

describe("buildFileTree", () => {
    it("nests the paths into named nodes, each level in code-point order", () => {
        const tree = buildFileTree([
            { path: "scripts/run.R", size: 120 },
            { path: "output/figures/umap.png", size: 9000 },
            { path: "README.md" },
            { path: "output/a.csv", size: 30 },
        ]);

        expect(tree).toEqual([
            { name: "README.md", type: "file" },
            {
                name: "output",
                type: "directory",
                children: [
                    { name: "a.csv", type: "file", size: 30 },
                    { name: "figures", type: "directory", children: [{ name: "umap.png", type: "file", size: 9000 }] },
                ],
            },
            { name: "scripts", type: "directory", children: [{ name: "run.R", type: "file", size: 120 }] },
        ]);
    });

    it("gives a tree that the part schema accepts", () => {
        const part = { type: "data-step-file-tree" as const, id: "t", runId: "r", stepId: "s", files: buildFileTree([{ path: "output/a/b.csv", size: 1 }]) };
        expect(ChatPartSchema.parse(part)).toEqual(part);
    });

    it("keeps a directory when a stale path names the same node as a file", () => {
        expect(buildFileTree([{ path: "output" }, { path: "output/a.csv" }])).toEqual([
            { name: "output", type: "directory", children: [{ name: "a.csv", type: "file" }] },
        ]);
        expect(buildFileTree([{ path: "output/a.csv" }, { path: "output" }])).toEqual([
            { name: "output", type: "directory", children: [{ name: "a.csv", type: "file" }] },
        ]);
    });

    it("ignores empty and dot segments, and gives an empty tree for no files", () => {
        expect(buildFileTree([{ path: "./output//a.csv" }])).toEqual([{ name: "output", type: "directory", children: [{ name: "a.csv", type: "file" }] }]);
        expect(buildFileTree([])).toEqual([]);
    });
});

describe("synthesisEmission", () => {
    it("gives the reconciling progress part and one history entry under the synthesis step", () => {
        const at = "2026-10-12T10:00:00.000Z";
        const { progress, entry } = synthesisEmission("r1", "synthesis", 2, "researching", "Reviewing the literature", at, {});

        expect(progress).toEqual({
            type: "data-synthesis-progress",
            id: "synthesis-progress-r1",
            runId: "r1",
            phase: "researching",
            activity: "Reviewing the literature",
            at,
        });
        expect(entry).toEqual({
            type: "data-activity-entry",
            id: `${stepPartId("activity-entry", "r1", "synthesis")}-2`,
            runId: "r1",
            stepId: "synthesis",
            phase: "researching",
            activity: "Reviewing the literature",
            at,
        });
        expect(ChatPartSchema.parse(progress)).toEqual(progress);
        expect(ChatPartSchema.parse(entry)).toEqual(entry);
    });

    it("gives each report of one synthesis its own entry id", () => {
        const first = synthesisEmission("r1", "synthesis", 0, "starting", "Beginning", "2026-10-12T10:00:00.000Z", {});
        const second = synthesisEmission("r1", "synthesis", 1, "complete", "Ready", "2026-10-12T10:00:01.000Z", {});
        expect(first.entry.id).not.toBe(second.entry.id);
        expect(first.progress.id).toBe(second.progress.id);
    });
});
