import { describe, expect, it } from "bun:test";

import type { PlanRowQuerier } from "../../../state/plans.js";
import { EMPTY_TOOL_OUTPUT_STORE } from "../../__fixtures__/tool-outputs.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createShowFileTool } from "../show-file.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { createShowPlanTool } from "../show-plan.js";
import { createReadPlanTool } from "../read-plan.js";
import { createShowUserTool } from "../../display/show-user.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { diskReads, readAccessOver, refusingReadAccess } from "../../../workspace/__fixtures__/read-access.js";

const showUserTool = createShowUserTool({ toolOutputStore: EMPTY_TOOL_OUTPUT_STORE, readAccess: refusingReadAccess });

const showFileTool = createShowFileTool({ readAccess: readAccessOver("/roots/analysis-001") });

/** The emitted chat event, checked: the type string and the data record, or a failed test. */
function emittedEvent(emitted: unknown[]): { type: string; data: Record<string, unknown> } {
    const event = parseUnknownRecord(emitted[0]);
    if (event === undefined) throw new Error("the tool emitted no event");
    const data = parseUnknownRecord(event.data);
    if (data === undefined) throw new Error("the event carries no data record");
    if (typeof event.type !== "string") throw new Error("the event carries no type string");
    return { type: event.type, data };
}

/** The record a payload field holds, or a failed test. */
function recordOf(value: unknown): Record<string, unknown> {
    const parsed = parseUnknownRecord(value);
    if (parsed === undefined) throw new Error("the payload field holds no record");
    return parsed;
}

/** Narrows a `show_user` result to the shown variant, failing the test otherwise. */
function shownId(result: { shown: false; reason: string } | { id: string }): string {
    if (!("id" in result)) throw new Error(`show_user showed nothing: ${result.reason}`);
    return result.id;
}

describe("showUser", () => {
    it("emits a data-presentation event with the content payload", async () => {
        const { ctx, emitted } = makeToolContext();
        const result = (await showUserTool.execute({ kind: "markdown", title: "Findings", body: "## Hello" }, ctx))._unsafeUnwrap();

        expect(emitted).toHaveLength(1);
        const event = emittedEvent(emitted);
        expect(event.type).toBe("data-presentation");
        expect(event.data.id).toBe(shownId(result));
        expect(event.data.title).toBe("Findings");
        expect(recordOf(event.data.content).kind).toBe("markdown");
        expect(recordOf(event.data.content).body).toBe("## Hello");
    });

    it("derives a stable id — identical content emits the same id", async () => {
        const a = makeToolContext();
        const b = makeToolContext();
        const r1 = (await showUserTool.execute({ kind: "code", code: "x <- 1" }, a.ctx))._unsafeUnwrap();
        const r2 = (await showUserTool.execute({ kind: "code", code: "x <- 1" }, b.ctx))._unsafeUnwrap();
        expect(shownId(r1)).toBe(shownId(r2));
    });
});

describe("showFile", () => {
    it("emits a data-file-reference event and derives runId from the path", async () => {
        const { ctx, emitted } = makeToolContext();
        const result = (await showFileTool.execute({ files: [{ path: "runs/run-abc/step-1/figures/volcano.png" }] }, ctx))._unsafeUnwrap();

        expect(result.shown).toBe(true);
        const event = emittedEvent(emitted);
        expect(event.type).toBe("data-file-reference");
        const files = event.data.files;
        if (!Array.isArray(files)) throw new Error("the file-reference event carries the files");
        const first = parseUnknownRecord(files[0]);
        if (first === undefined) throw new Error("the files carry the shown entry");
        expect(first.runId).toBe("run-abc");
    });

    it("returns the invalid_path variant for a traversal path and does not emit", async () => {
        const { ctx, emitted } = makeToolContext();
        const result = (await showFileTool.execute({ files: [{ path: "../../etc/passwd" }] }, ctx))._unsafeUnwrap();

        expect(result.shown).toBe(false);
        if (!result.shown) expect(result.reason).toBe("invalid_path");
        expect(emitted).toHaveLength(0);
    });

    it("marks a file of another analysis for the host, with its path in that analysis, and refuses an analysis outside the view", async () => {
        const fs = createWorkspaceFilesystem(
            diskReads({
                resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
                resolveProjectView: () =>
                    Promise.resolve({
                        project: { indexRoots: [] },
                        output: null,
                        outputsProtected: false,
                        siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
                    }),
            }),
        );
        const tool = createShowFileTool(fs);
        const { ctx, emitted } = makeToolContext();

        const shown = (await tool.execute({ files: [{ path: "/B/reports/r1/report.html" }, { path: "runs/run-abc/qc/figures/qc.png" }] }, ctx))._unsafeUnwrap();

        expect(shown.shown).toBe(true);
        expect(emittedEvent(emitted).data.files).toEqual([
            { path: "reports/r1/report.html", caption: undefined, fromAnalysis: { analysisId: "B", name: "Cohort B" }, runId: undefined },
            { path: "runs/run-abc/qc/figures/qc.png", caption: undefined, runId: "run-abc" },
        ]);
        const refused = (await tool.execute({ files: [{ path: "/D/reports/r1/report.html" }] }, makeToolContext().ctx))._unsafeUnwrap();
        expect(refused).toEqual({ shown: false, reason: "invalid_path" });
    });

    /** `show_file` of a session whose project has the drive `s1` and the analysis `B`. */
    function projectShowFile() {
        return createShowFileTool(
            createWorkspaceFilesystem(
                diskReads({
                    resolveWorkspaceRoot: (id) => Promise.resolve(`/roots/${id}`),
                    resolveProjectView: () =>
                        Promise.resolve({
                            project: { indexRoots: [{ indexRootId: "s1", name: "Local files", root: { hostPath: "/drives/s1" }, protected: false }] },
                            output: null,
                            outputsProtected: false,
                            siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
                        }),
                }),
            ),
        );
    }

    it("shows a project file by its canonical path, beside an own file and a file of another analysis", async () => {
        const { ctx, emitted } = makeToolContext();
        const files = [
            { path: "/project/s1/meta/../meta/samples.csv", caption: "The sample sheet" },
            { path: "runs/run-abc/qc/figures/qc.png" },
            { path: "/B/reports/r1/report.html" },
        ];

        const shown = (await projectShowFile().execute({ files }, ctx))._unsafeUnwrap();

        expect(shown.shown).toBe(true);
        expect(emitted).toHaveLength(1);
        expect(emittedEvent(emitted).data.files).toEqual([
            { path: "/project/s1/meta/samples.csv", caption: "The sample sheet" },
            { path: "runs/run-abc/qc/figures/qc.png", runId: "run-abc" },
            { path: "reports/r1/report.html", fromAnalysis: { analysisId: "B", name: "Cohort B" } },
        ]);
    });

    it("gives two ids to one path of two places", async () => {
        const shownId = async (path: string) => (await projectShowFile().execute({ files: [{ path }] }, makeToolContext().ctx))._unsafeUnwrap();

        expect(await shownId("reports/r1/report.html")).not.toEqual(await shownId("/B/reports/r1/report.html"));
    });

    it.each([
        "/project/s9/x.csv",
        "/project",
        "/project/s1",
        "/project/s1/",
        "/B",
        "/analysis-001",
        "/project/s1/../../etc/passwd",
        `/project/s1/${"x".repeat(1025)}`,
    ])("refuses %s, and shows no other file of the call", async (path) => {
        const { ctx, emitted } = makeToolContext();

        const refused = (await projectShowFile().execute({ files: [{ path: "runs/run-abc/a.png" }, { path }] }, ctx))._unsafeUnwrap();

        expect(refused).toEqual({ shown: false, reason: "invalid_path" });
        expect(emitted).toHaveLength(0);
    });
});

describe("createShowPlanTool (dependency-bearing factory)", () => {
    it("returns the plan_not_found variant when the plan is absent", async () => {
        const fakePool: PlanRowQuerier = {
            query: () => Promise.resolve({ rows: [], rowCount: 0 }),
        };

        const tool = createShowPlanTool(fakePool);
        const { ctx, emitted } = makeToolContext();
        const result = (await tool.execute({ planId: "pln-0a1b2c3d" }, ctx))._unsafeUnwrap();

        expect(result.shown).toBe(false);
        if (!result.shown) expect(result.reason).toBe("plan_not_found");
        expect(emitted).toHaveLength(0);
    });

    const storedPlan = {
        title: "Revision",
        analytical_narrative: "why",
        created_at: "2026-10-01T00:00:00.000Z",
        steps: [],
    };

    function poolWithPlanRow(parentPlanId: string | null): PlanRowQuerier {
        return {
            query: () =>
                Promise.resolve({
                    rows: [{ plan: storedPlan, parent_plan_id: parentPlanId, created_at: "2026-10-02T00:00:00.000Z", superseded_by: null }],
                    rowCount: 1,
                }),
        };
    }

    it("emits the parentPlanId of a revision", async () => {
        const tool = createShowPlanTool(poolWithPlanRow("pln-0000000a"));
        const { ctx, emitted } = makeToolContext();
        (await tool.execute({ planId: "pln-0000000b" }, ctx))._unsafeUnwrap();

        const event = emittedEvent(emitted);
        expect(event.type).toBe("data-plan");
        expect(event.data.parentPlanId).toBe("pln-0000000a");
    });

    it("emits no parentPlanId key for a first plan", async () => {
        const tool = createShowPlanTool(poolWithPlanRow(null));
        const { ctx, emitted } = makeToolContext();
        (await tool.execute({ planId: "pln-0000000a" }, ctx))._unsafeUnwrap();

        const event = emittedEvent(emitted);
        expect(event.data).not.toHaveProperty("parentPlanId");
    });
});

describe("createReadPlanTool (dependency-bearing factory)", () => {
    const setting = { step: "differential_expression", name: "alpha", value: 0.05, source: "doi:10.1186/s13059-014-0550-8" };
    const stepOf = (id: string, claim: string) => ({
        id,
        name: `Step ${id}`,
        description: "Fit the model.",
        question: "Which genes differ?",
        agent: "bulk-transcriptomics-agent",
        depends_on: [],
        status: "pending",
        track: "T1",
        step_type: "analysis",
        acceptance_criteria: [],
        maxSteps: 40,
        grounding: { status: "grounded", snapshot: "sha256:0001", claims: [claim], settings: [setting], reason: "per the rule" },
    });
    const stored = {
        title: "Two fits",
        analytical_narrative: "why",
        created_at: "2026-10-01T00:00:00.000Z",
        steps: [stepOf("T1S1", "R-0001@e7d0"), stepOf("T1S2", "R-0002@6b60")],
        claims: [
            { id: "R-0001@e7d0", snapshot: "sha256:0001", title: "Wald test", strength: "established", statement: "long text", evidence: [] },
            { id: "R-0002@6b60", snapshot: "sha256:0001", title: "Shrinkage", strength: "common_practice", statement: "long text", evidence: [] },
        ],
    };

    function poolWith(plan: unknown): PlanRowQuerier {
        const rows = plan === undefined ? [] : [{ plan, parent_plan_id: "pln-0000000a", created_at: "2026-10-02T00:00:00.000Z", superseded_by: null }];
        return { query: () => Promise.resolve({ rows, rowCount: rows.length }) };
    }

    async function read(plan: unknown, stepId?: string) {
        const { ctx, emitted } = makeToolContext();
        const result = (await createReadPlanTool(poolWith(plan)).execute({ planId: "pln-0000000b", stepId }, ctx))._unsafeUnwrap();
        expect(emitted).toHaveLength(0);
        return result;
    }

    it("gives the outline of the plan: each step with its grounding by id, and no settings and no claim text", async () => {
        const result = await read(stored);

        if (!result.found || !("plan" in result)) throw new Error("the outline was not given");
        expect(result.parentPlanId).toBe("pln-0000000a");
        expect(result.plan.title).toBe("Two fits");
        expect(result.plan.steps).toEqual([
            {
                id: "T1S1",
                name: "Step T1S1",
                kind: undefined,
                agent: "bulk-transcriptomics-agent",
                question: "Which genes differ?",
                depends_on: [],
                grounding: { status: "grounded", template: undefined, claims: ["R-0001@e7d0"], departures: undefined },
            },
            {
                id: "T1S2",
                name: "Step T1S2",
                kind: undefined,
                agent: "bulk-transcriptomics-agent",
                question: "Which genes differ?",
                depends_on: [],
                grounding: { status: "grounded", template: undefined, claims: ["R-0002@6b60"], departures: undefined },
            },
        ]);
        expect(JSON.stringify(result)).not.toContain("long text");
    });

    it("gives one step in full, with its settings and the views of the claims that it cites", async () => {
        const result = await read(stored, "T1S2");

        if (!result.found || !("step" in result)) throw new Error("the step was not given");
        expect(result.step.id).toBe("T1S2");
        expect(result.step.grounding?.settings).toEqual([setting]);
        expect(result.claims?.map((claim) => claim.id)).toEqual(["R-0002@6b60"]);
        expect(result.claims?.[0]?.statement).toBe("long text");
    });

    it("gives step_not_found for a step id that the plan does not hold", async () => {
        expect(await read(stored, "T9S9")).toEqual({ found: false, reason: "step_not_found" });
    });

    it("gives plan_not_found for an absent plan and for a stored plan that does not parse", async () => {
        expect(await read(undefined)).toEqual({ found: false, reason: "plan_not_found" });
        expect(await read({ steps: "none" })).toEqual({ found: false, reason: "plan_not_found" });
    });
});

describe("showUser — structure", () => {
    const url = "https://alphafold.ebi.ac.uk/files/AF-P69905-F1-model_v6.pdb";

    it("emits one data-presentation carrying the normalized structure and returns its id", async () => {
        const { ctx, emitted } = makeToolContext();
        const result = (await showUserTool.execute({ kind: "structure", title: "Hemoglobin α", url }, ctx))._unsafeUnwrap();

        expect(emitted).toHaveLength(1);
        const event = emittedEvent(emitted);
        expect(event.type).toBe("data-presentation");
        expect(event.data.id).toBe(shownId(result));
        expect(event.data.content).toEqual({ kind: "structure", format: "pdb", url, provider: "alphafold", accession: "P69905", version: 6 });
    });

    it("reports a URL outside the grammar as invalid_source and emits nothing", async () => {
        const { ctx, emitted } = makeToolContext();
        const result = (await showUserTool.execute({ kind: "structure", url: "https://files.rcsb.org/download/1YCR.cif" }, ctx))._unsafeUnwrap();

        expect(result).toEqual({ shown: false, reason: "invalid_source" });
        expect(emitted).toHaveLength(0);
    });
});
