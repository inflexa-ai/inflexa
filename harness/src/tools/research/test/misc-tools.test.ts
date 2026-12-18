import { afterEach, describe, expect, it } from "bun:test";

/** A `fetch` test double: the callable plus the `preconnect` member that `typeof fetch` carries. */
function fetchDouble(run: (input: string | URL | Request, init?: RequestInit) => Promise<Response>): typeof fetch {
    return Object.assign(run, { preconnect: fetch.preconnect });
}

import type { Querier } from "../../../state/db.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { readFixture } from "../../lib/__fixtures__/fixture-runner.js";
import { resolveLibraryIdTool } from "../context7-docs.js";
import { createInspectRunTool, type InspectRunQuerier } from "../inspect-run.js";

const realFetch = globalThis.fetch;

afterEach(() => {
    globalThis.fetch = realFetch;
});

function stubFetch(response: () => Response): void {
    globalThis.fetch = fetchDouble(() => Promise.resolve(response()));
}

describe("resolveLibraryId (remaining-leaf family)", () => {
    it("returns a populated data variant for a resolved library", async () => {
        // The body is the golden fixture, thus the mock cannot invent a field that
        // the provider does not serve.
        stubFetch(
            () =>
                new Response(JSON.stringify(readFixture("context7", "01-search-scanpy.json")), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                }),
        );

        const { ctx } = makeToolContext();
        const result = (await resolveLibraryIdTool.execute({ libraryName: "scanpy", query: "differential expression" }, ctx))._unsafeUnwrap();

        expect(result.found).toBe(true);
        if (result.found) {
            expect(result.libraryId).toBe("/scverse/scanpy");
            expect(result.name).toBe("Scanpy");
        }
    });

    it("returns the found:false variant when no library matches", async () => {
        stubFetch(
            () =>
                new Response(JSON.stringify({ results: [] }), {
                    status: 200,
                    headers: { "content-type": "application/json" },
                }),
        );

        const { ctx } = makeToolContext();
        const result = (await resolveLibraryIdTool.execute({ libraryName: "nonexistent-lib", query: "anything" }, ctx))._unsafeUnwrap();

        expect(result.found).toBe(false);
    });

    it("throws on an upstream 5xx failure", async () => {
        stubFetch(() => new Response("upstream down", { status: 500 }));

        const { ctx } = makeToolContext();
        await expect(resolveLibraryIdTool.execute({ libraryName: "scanpy", query: "anything" }, ctx)).rejects.toThrow();
    });
});

describe("inspectRun (dependency-bearing factory)", () => {
    /** A raw `cortex_runs` row as `pg` hands it back (snake_case columns), completed by default. */
    function runRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            run_id: "run-1",
            analysis_id: "analysis-001",
            thread_id: null,
            workflow_name: "executeAnalysis",
            status: "completed",
            started_at: "2026-01-01T00:00:00.000Z",
            completed_at: "2026-01-01T00:05:00.000Z",
            error: null,
            synthesis_status: null,
            synthesis_reason: null,
            parts: null,
            mandate_id: null,
            plan_id: "plan-1",
            ...overrides,
        };
    }

    /** A pool that answers the count and row queries used by list mode. */
    function poolReturning(rows: Array<Record<string, unknown>>): InspectRunQuerier {
        return {
            query: (queryOrConfig, values) => {
                const text = typeof queryOrConfig === "string" ? queryOrConfig : queryOrConfig.text;
                if (text.includes("cortex_step_executions")) return Promise.resolve({ rows: [], rowCount: 0 });
                if (text.includes("COUNT(*)")) return Promise.resolve({ rows: [{ total: rows.length }], rowCount: 1 });
                const limit = Number(values?.[1] ?? rows.length);
                const offset = Number(values?.[2] ?? 0);
                const page = rows.slice(offset, offset + limit);
                return Promise.resolve({ rows: page, rowCount: page.length });
            },
        };
    }

    /** List runs for the session's analysis, unwrapping to the `{ runs }` variant. */
    async function listRuns(pool: InspectRunQuerier): Promise<Array<Record<string, unknown>>> {
        const { ctx } = makeToolContext();
        const result = (await createInspectRunTool(pool).execute({}, ctx))._unsafeUnwrap();
        if (!("runs" in result)) throw new Error("expected the runs variant");
        return result.runs;
    }

    it("derives the analysis id from the Session and lists runs via the injected pool", async () => {
        const fakePool: InspectRunQuerier = {
            query: (queryOrConfig) => {
                const text = typeof queryOrConfig === "string" ? queryOrConfig : queryOrConfig.text;
                return Promise.resolve(text.includes("COUNT(*)") ? { rows: [{ total: 0 }], rowCount: 1 } : { rows: [], rowCount: 0 });
            },
        };

        const tool = createInspectRunTool(fakePool);
        const { ctx } = makeToolContext();
        const result = (await tool.execute({}, ctx))._unsafeUnwrap();

        expect(result).toEqual({ runs: [], total: 0, page: 1, pageSize: 50, hasMore: false });
    });

    it("returns active-first pagination metadata from list mode", async () => {
        const rows = [runRow({ run_id: "run-running", status: "running" }), runRow({ run_id: "run-terminal" })];
        const { ctx } = makeToolContext();
        const result = (await createInspectRunTool(poolReturning(rows)).execute({ page: 2, pageSize: 1 }, ctx))._unsafeUnwrap();

        expect(result).toMatchObject({ total: 2, page: 2, pageSize: 1, hasMore: false });
    });

    it("rejects targeted pagination in its input contract", () => {
        const tool = createInspectRunTool(poolReturning([]));

        expect(tool.inputSchema.safeParse({ runId: "run-1", page: 1 }).success).toBe(false);
    });

    it("has no wait mode, no diagnostics, and sends a question of why to the run agent", () => {
        const tool = createInspectRunTool(poolReturning([]));

        expect(tool.jsonSchema).not.toHaveProperty("properties.waitForTerminalSeconds");
        expect(tool.jsonSchema).not.toHaveProperty("properties.includeDiagnostics");
        expect(tool.description).toContain("call wait");
        expect(tool.description).toContain("send_to_agent");
    });

    it("names the run agent of each run, and the synthesis only when it was produced", async () => {
        const runs = await listRuns(
            poolReturning([
                runRow({ run_id: "3f9a1c2e-1111-4222-8333-444455556666", synthesis_status: "produced" }),
                runRow({ run_id: "run-skipped", synthesis_status: "skipped_blocker", synthesis_reason: "a blocker" }),
            ]),
        );

        expect(runs[0]).toMatchObject({ agent: "run-3f9a1c2e", synthesisPath: "runs/3f9a1c2e-1111-4222-8333-444455556666/synthesis.json" });
        expect(runs[1]).not.toHaveProperty("synthesisPath");
        expect(runs[1]).not.toHaveProperty("synthesisReason");
        expect(runs[1]).not.toHaveProperty("error");
    });

    /** A raw `cortex_step_executions` row as `pg` hands it back — completed by default. */
    function stepRow(overrides: Record<string, unknown> = {}): Record<string, unknown> {
        return {
            run_id: "run-1",
            step_id: "T1S1",
            analysis_id: "analysis-001",
            wave: 0,
            agent_id: "analyst",
            status: "completed",
            started_at: "2026-01-01T00:00:00.000Z",
            completed_at: "2026-01-01T00:01:00.000Z",
            duration_ms: 60000,
            error: null,
            attempts: 1,
            last_error_class: null,
            finish_reason: "stop",
            hit_max_steps: 0,
            blocked_reason: null,
            sandbox_ref: null,
            exec_id: null,
            child_workflow_id: null,
            ...overrides,
        };
    }

    /** A pool that answers the run lookup, the step lookup, and the summary lookup separately, keyed by the target table. */
    function poolForRunDetail(
        run: Record<string, unknown>,
        steps: Array<Record<string, unknown>>,
        summaries: Array<{ source_step: string; path: string; source_run?: string }> = [],
    ): InspectRunQuerier {
        return {
            query: (queryOrConfig) => {
                const text = typeof queryOrConfig === "string" ? queryOrConfig : queryOrConfig.text;
                if (text.includes("cortex_step_executions")) return Promise.resolve({ rows: steps, rowCount: steps.length });
                if (text.includes("cortex_artifacts")) {
                    // A summary with no run answers the query of each run.
                    const runId: unknown = typeof queryOrConfig === "string" ? undefined : queryOrConfig.values?.[1];
                    const rows = summaries.filter((row) => row.source_run === undefined || row.source_run === runId);
                    return Promise.resolve({ rows, rowCount: rows.length });
                }
                return Promise.resolve({ rows: [run], rowCount: 1 });
            },
        };
    }

    it("gives the summary of each step and the synthesis, and no row for the synthesis phase", async () => {
        const pool = poolForRunDetail(
            runRow({ run_id: "run-1", synthesis_status: "produced" }),
            [stepRow({ step_id: "T1S1" }), stepRow({ step_id: "T1S2" }), stepRow({ step_id: "synthesis", agent_id: "runner", wave: 1, status: "completed" })],
            [{ source_step: "T1S2", path: "runs/run-1/T1S2/summary.md" }],
        );
        const { ctx } = makeToolContext();

        const result = (await createInspectRunTool(pool).execute({ runId: "run-1" }, ctx))._unsafeUnwrap();
        if (!("steps" in result)) throw new Error("expected the run variant");

        expect(result.run).toMatchObject({ agent: "run-run1", synthesisPath: "runs/run-1/synthesis.json", steps: { ended: 2, total: 2 } });
        expect(result.steps.map((step) => [step.stepId, step.summaryPath, step.outputDir])).toEqual([
            ["T1S1", "runs/run-1/T1S1/output/summary.md", "runs/run-1/T1S1/work"],
            ["T1S2", "runs/run-1/T1S2/summary.md", "runs/run-1/T1S2/work"],
        ]);
    });

    it("gives the output location and the summary of a reused step in the run that ran it", async () => {
        const pool = poolForRunDetail(
            runRow({ run_id: "run-2" }),
            [stepRow({ run_id: "run-2", step_id: "T1S1", reused_from_run_id: "run-1" }), stepRow({ run_id: "run-2", step_id: "T1S2" })],
            [
                { source_step: "T1S1", path: "runs/run-1/T1S1/summary.md", source_run: "run-1" },
                { source_step: "T1S2", path: "runs/run-2/T1S2/summary.md", source_run: "run-2" },
            ],
        );
        const { ctx } = makeToolContext();

        const result = (await createInspectRunTool(pool).execute({ runId: "run-2" }, ctx))._unsafeUnwrap();
        if (!("steps" in result)) throw new Error("expected the run variant");

        expect(result.steps.map((step) => [step.stepId, step.summaryPath, step.outputDir])).toEqual([
            ["T1S1", "runs/run-1/T1S1/summary.md", "runs/run-1/T1S1/work"],
            ["T1S2", "runs/run-2/T1S2/summary.md", "runs/run-2/T1S2/work"],
        ]);
    });

    it("gives a running run at once, with the output location of each started step and no synthesis", async () => {
        const pool = poolForRunDetail(runRow({ status: "running", completed_at: null }), [
            stepRow({ step_id: "T1S1", status: "running", completed_at: null }),
            stepRow({ step_id: "T1S2", status: "pending", started_at: null, completed_at: null }),
        ]);
        const { ctx } = makeToolContext();

        const result = (await createInspectRunTool(pool).execute({ runId: "run-1" }, ctx))._unsafeUnwrap();
        if (!("steps" in result)) throw new Error("expected the run variant");

        expect(result.run).toMatchObject({ status: "running", steps: { ended: 0, total: 2 } });
        expect(result.run).not.toHaveProperty("synthesisPath");
        expect(result).not.toHaveProperty("pauses");
        expect(result.steps).toEqual([
            { stepId: "T1S1", agentId: "analyst", status: "running", outputDir: "runs/run-1/T1S1/work" },
            { stepId: "T1S2", agentId: "analyst", status: "pending" },
        ]);
    });

    it("reports a missing run as an explicit success state", async () => {
        const { ctx } = makeToolContext();
        const missingPool: Querier = { query: () => Promise.resolve({ rows: [], rowCount: 0 }) };
        const missing = (await createInspectRunTool(missingPool).execute({ runId: "missing" }, ctx))._unsafeUnwrap();
        expect(missing).toMatchObject({ notFound: true });
    });
});
