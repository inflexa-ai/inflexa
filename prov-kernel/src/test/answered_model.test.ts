import { describe, expect, test } from "bun:test";

import { createProvDocumentModel, defaultProvDigest, PROV_UNIFY_OPTIONS } from "../document.js";
import { applyProvEvent, type ProvEvent } from "../events.js";
import { deriveLineageModel, type LineageActivityNode } from "../lineage.js";
import { parseProvJson, relationRecords } from "./prov-json.js";

/** The model that answered an act, the model that the request asked for, and an act whose model nobody recorded. */

const asked = "vendor/large";
const answered = "vendor/small";
const later = "vendor/huge";
type StepModels = Extract<ProvEvent, { type: "step_completed" }>;
const base = { analysisId: "a1", actor: { kind: "system", label: "host", version: "1.0.0" } } as const;
const step = { runId: "r1", stepId: "s1" };
const call = { tool: "write_file", invocationId: "i1", threadId: "t1" };
const file = { path: "x.csv", hash: "h1", size: 3, producer: "file_tool" } as const;
const block = { threadId: "t1", blockId: "b1", blockKind: "text" };

/** Each act of an agent, with the part of the name of its activity. */
const ACTS: readonly (readonly [string, string, (model: `${string}/${string}` | null, askedModel?: `${string}/${string}`) => ProvEvent])[] = [
    [
        "a command",
        "cmd-",
        (model, askedModel) => ({
            type: "command_executed",
            ...base,
            model,
            askedModel,
            step,
            command: { kind: "command", command: "ls", exitCode: 0, inputs: [], outputs: [] },
        }),
    ],
    ["a file of a call", "call-", (model, askedModel) => ({ type: "file_written", ...base, model, askedModel, file, generation: "call", call })],
    [
        "a read",
        "call-",
        (model, askedModel) => ({ type: "file_read", ...base, model, askedModel, call, input: { path: "x.csv", hash: "h1", source: "input" } }),
    ],
    [
        "a script",
        "script-",
        (model, askedModel) => ({
            type: "script_run",
            ...base,
            model,
            askedModel,
            script: { invocationId: "i1", threadId: "t1", tools: [], reads: [], writes: [], ok: true },
        }),
    ],
    [
        "a download",
        "download-",
        (model, askedModel) => ({ type: "files_downloaded", ...base, model, askedModel, download: { invocationId: "i1", threadId: "t1", files: [] } }),
    ],
    ["a block of a report", "action-", (model, askedModel) => ({ type: "report_block_added", ...base, model, askedModel, block })],
    [
        "a session of an agent",
        "action-",
        (model, askedModel) => ({ type: "session_created", ...base, model, askedModel, session: { threadId: "t1", kind: "conversation" } }),
    ],
    [
        "a step",
        "step-",
        (model, askedModel) => ({ type: "step_completed", ...base, model: [model], askedModel, outcome: { ...step, status: "completed", completedAtMs: 0 } }),
    ],
];

function documentOf(...events: readonly ProvEvent[]): string {
    const model = createProvDocumentModel({ mintActionId: () => "one", now: () => new Date(0) });
    const doc = model.freshDocument({ analysisId: "a1" });
    for (const event of events) applyProvEvent(model, doc, event);
    return doc.unified(PROV_UNIFY_OPTIONS).serialize("json");
}
const activityOf = (json: string, prefix: string): unknown => {
    const found = Object.entries(parseProvJson(json).activity ?? {}).filter(([id]) => id.startsWith(`inflexa:${prefix}`));
    expect(found).toHaveLength(1);
    return found[0]?.[1];
};
const modelAgentsOf = (json: string): string[] => Object.keys(parseProvJson(json).agent ?? {}).filter((id) => id.startsWith("inflexa:agent-model-"));
const lineageActivityOf = (json: string, prefix: string): LineageActivityNode => {
    const node = deriveLineageModel(json)
        ._unsafeUnwrap()
        .nodes.find(({ qn }) => qn.startsWith(`inflexa:${prefix}`));
    if (node?.kind !== "activity") throw new Error(`the lineage needs the activity ${prefix}`);
    return node;
};

describe("the model of an act", () => {
    test.each(ACTS)("%s names the model that answered, and the asked one", (_name, prefix, event) => {
        const json = documentOf(event(answered, asked));

        expect(modelAgentsOf(json)).toEqual([`inflexa:agent-model-${defaultProvDigest(answered)}`]);
        expect(activityOf(json, prefix)).toMatchObject({ "inflexa:askedModel": asked });
        expect(activityOf(json, prefix)).not.toHaveProperty("inflexa:modelRecorded");
        expect(lineageActivityOf(json, prefix)).toMatchObject({ askedModels: [asked] });
    });

    test.each(ACTS)("%s with the asked model has the document of an act that names no asked one", (_name, prefix, event) => {
        expect(documentOf(event(asked, asked))).toBe(documentOf(event(asked)));
        expect(activityOf(documentOf(event(asked)), prefix)).not.toHaveProperty("inflexa:askedModel");
    });

    test.each(ACTS)("%s whose model nobody recorded says so, and names no model", (_name, prefix, event) => {
        const json = documentOf(event(null));

        expect(modelAgentsOf(json)).toEqual([]);
        expect(activityOf(json, prefix)).toMatchObject({ "inflexa:modelRecorded": false });
        expect(lineageActivityOf(json, prefix)).toMatchObject({ modelRecorded: false });
        // The host still did the act.
        expect(relationRecords(parseProvJson(json), "wasAssociatedWith")).toHaveLength(1);
    });

    test.each(ACTS)("%s whose model nobody recorded does not say that another model answered", (_name, prefix, event) => {
        const json = documentOf(event(null, asked));

        expect(json).toBe(documentOf(event(null)));
        expect(activityOf(json, prefix)).not.toHaveProperty("inflexa:askedModel");
    });

    const stepOf = (model: StepModels["model"], askedModel?: StepModels["askedModel"]): ProvEvent => ({
        type: "step_completed",
        ...base,
        model,
        askedModel,
        outcome: { ...step, status: "completed", completedAtMs: 0 },
    });

    test("a step names each model that it knows, and says that one is not recorded", () => {
        const json = documentOf(stepOf([null, asked, answered], asked));

        expect(modelAgentsOf(json).sort()).toEqual([asked, answered].map((model) => `inflexa:agent-model-${defaultProvDigest(model)}`).sort());
        expect(activityOf(json, "step-")).toMatchObject({ "inflexa:askedModel": asked, "inflexa:modelRecorded": false });
    });

    test.each([
        ["the asked model answered, and one reply is not recorded", [null, asked], asked, undefined],
        ["each reply came from its asked model", [asked, later], [asked, later], undefined],
        ["no model answered", [], asked, undefined],
        ["one of two asked models did not answer", [asked], [asked, later], [asked, later]],
        ["another model answered beside two asked ones", [asked, answered, later], [asked, later], [asked, later]],
        ["one of two asked models has no recorded reply", [asked, null], [asked, later], undefined],
    ] as const)("a step where %s", (_name, model, askedModel, stated) => {
        const json = documentOf(stepOf(model, askedModel));

        expect(new Map(Object.entries(activityOf(json, "step-") ?? {})).get("inflexa:askedModel")).toEqual(stated);
        expect(lineageActivityOf(json, "step-").askedModels).toEqual(stated && [...stated].sort());
    });

    test("a step that goes on with another asked model names the two", () => {
        const json = documentOf(stepOf([answered], asked), stepOf([answered], later));

        expect(activityOf(json, "step-")).toMatchObject({ "inflexa:askedModel": [asked, later] });
        expect(lineageActivityOf(json, "step-").askedModels).toEqual([later, asked].sort());
    });

    test("the lineage ignores a mark that says that the model is recorded", () => {
        const json = documentOf(ACTS[0]?.[2](null) ?? stepOf([null])).replace('"inflexa:modelRecorded":false', '"inflexa:modelRecorded":true');

        expect(json).toContain('"inflexa:modelRecorded":true');
        expect(lineageActivityOf(json, "cmd-")).not.toHaveProperty("modelRecorded");
        const mixed = json.replace('"inflexa:modelRecorded":true', '"inflexa:modelRecorded":[true,false]');
        expect(lineageActivityOf(mixed, "cmd-")).toMatchObject({ modelRecorded: false });
    });

    test("a session that a person opened, and a step with no reply, miss no model", () => {
        const opened = documentOf({ type: "session_created", ...base, session: { threadId: "t1", kind: "conversation" } });
        expect(activityOf(opened, "action-")).not.toHaveProperty("inflexa:modelRecorded");
        const early = documentOf({ type: "step_completed", ...base, model: [], outcome: { ...step, status: "failed", completedAtMs: 0 } });
        expect(activityOf(early, "step-")).not.toHaveProperty("inflexa:modelRecorded");
    });
});
