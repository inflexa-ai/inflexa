import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { okAsync } from "neverthrow";

import type { ProvRunList, ProvRunSummaryView } from "../../../api/provenance.ts";
import type { ClientOpts } from "../../api.ts";
import { provRun } from "../prov.ts";

const ANALYSIS = { id: "a1", name: "liver" } as const;

function serverOf(routes: Record<string, unknown>): { opts: ClientOpts; requests: string[] } {
    const requests: string[] = [];
    const opts: ClientOpts = {
        discover: () => okAsync({ baseUrl: "http://server.test", token: "t" }),
        fetch: (url, init) => {
            const { pathname, search } = new URL(url);
            const key = `${init.method ?? "GET"} ${pathname}`;
            requests.push(`${key}${search}`);
            const answer = routes[key];
            if (answer === undefined) return Promise.resolve(new Response(JSON.stringify({ error: "not_found", message: key }), { status: 404 }));
            return Promise.resolve(new Response(JSON.stringify(answer), { status: 200 }));
        },
    };
    return { opts, requests };
}

let logged: Mock<typeof console.log>;

beforeEach(() => {
    logged = spyOn(console, "log").mockImplementation(() => undefined);
    process.exitCode = 0;
});

afterEach(() => {
    logged.mockRestore();
    process.exitCode = 0;
});

function printed(): string {
    return logged.mock.calls.map((call) => call.join(" ")).join("\n");
}

describe("provRun", () => {
    test("omitting runId lists recorded runs in tree or json format and handles empty lists", async () => {
        const empty = serverOf({ "GET /api/v1/analyses/a1/provenance/runs": { runs: [] } satisfies ProvRunList });
        await provRun({ id: "a1", name: "li\u001b[2Jver\u009b" }, undefined, {}, empty.opts);
        expect(printed()).toBe('No runs recorded in the provenance of "li[2Jver".');
        logged.mockClear();
        await provRun(ANALYSIS, undefined, {}, empty.opts);
        expect(printed()).toContain('No runs recorded in the provenance of "liver".');

        logged.mockClear();
        const runsPayload: ProvRunList = {
            runs: [{ qn: "inflexa:run-r1", runId: "r1", status: "completed", startedAt: "2026-10-01T10:00:00Z", durationMs: 1200, planSummary: "DE pass" }],
        };
        const populated = serverOf({ "GET /api/v1/analyses/a1/provenance/runs": runsPayload });
        await provRun(ANALYSIS, undefined, { format: "tree" }, populated.opts);
        expect(printed()).toContain("r1  [completed]  started 2026-10-01T10:00:00Z  DE pass");

        logged.mockClear();
        await provRun(ANALYSIS, undefined, { format: "json" }, populated.opts);
        expect(printed()).toBe(JSON.stringify(runsPayload, null, 2));
    });

    test("a row of the list keeps no line break and no escape sequence of a plan summary", async () => {
        const runs: ProvRunList = { runs: [{ qn: "inflexa:run-r1", runId: "r1", planSummary: "first\nsecond\tthird\u001b[2J\rfourth\u2028fifth" }] };
        await provRun(ANALYSIS, undefined, {}, serverOf({ "GET /api/v1/analyses/a1/provenance/runs": runs }).opts);
        expect(printed()).toBe("r1  first second third[2J fourth fifth");
    });

    test("omitting runId rejects unsupported or single-run-only --format values before calling the server", async () => {
        const exitSpy = spyOn(process, "exit").mockImplementation((code?: number | string | null): never => {
            throw new Error(`EXIT:${String(code ?? 0)}`);
        });
        const stderrSpy = spyOn(console, "error").mockImplementation(() => undefined);
        try {
            for (const badFormat of ["bogus", "dot", "mermaid"]) {
                const { opts, requests } = serverOf({});
                await expect(provRun(ANALYSIS, undefined, { format: badFormat }, opts)).rejects.toThrow("EXIT:1");
                expect(requests).toEqual([]);
            }
        } finally {
            exitSpy.mockRestore();
            stderrSpy.mockRestore();
        }
    });

    test("passing runId fetches and prints a text view as it is and the summary as JSON", async () => {
        const treeView: ProvRunSummaryView = { format: "tree", text: "Run r1  [completed]" };
        const dotView: ProvRunSummaryView = { format: "dot", text: "digraph run_provenance {}" };
        const { opts, requests } = serverOf({
            "GET /api/v1/analyses/a1/provenance/runs/r1": treeView,
        });
        await provRun(ANALYSIS, "r1", { format: "tree" }, opts);
        expect(requests[0]).toBe("GET /api/v1/analyses/a1/provenance/runs/r1?format=tree");
        expect(printed()).toContain("Run r1  [completed]");

        logged.mockClear();
        const dotServer = serverOf({ "GET /api/v1/analyses/a1/provenance/runs/r1": dotView });
        await provRun(ANALYSIS, "r1", { format: "dot" }, dotServer.opts);
        expect(dotServer.requests[0]).toBe("GET /api/v1/analyses/a1/provenance/runs/r1?format=dot");
        expect(printed()).toContain("digraph run_provenance");

        logged.mockClear();
        const summary = {
            run: { qn: "inflexa:run-r1", runId: "r1" },
            approval: null,
            actors: [],
            models: [],
            steps: [],
            inputs: [],
            outputs: [],
            edges: [],
        };
        const jsonServer = serverOf({ "GET /api/v1/analyses/a1/provenance/runs/r1": { format: "json", summary } satisfies ProvRunSummaryView });
        await provRun(ANALYSIS, "r1", { format: "json" }, jsonServer.opts);
        expect(jsonServer.requests[0]).toBe("GET /api/v1/analyses/a1/provenance/runs/r1?format=json");
        expect(printed()).toBe(JSON.stringify(summary, null, 2));
    });
});
