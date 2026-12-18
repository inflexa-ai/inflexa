import { afterEach, beforeEach, describe, expect, spyOn, test, type Mock } from "bun:test";
import { ok } from "neverthrow";

import type { ProvRunSummaryView, ProvRunsListResponse } from "../../../api/provenance.ts";
import type { VerifyResult } from "../../../types/prov.ts";
import type { ClientOpts } from "../../api.ts";
import { provRun, provVerify } from "../prov.ts";

const ANALYSIS = { id: "a1", name: "liver" } as const;

function serverOf(routes: Record<string, unknown>): { opts: ClientOpts; requests: string[] } {
    const requests: string[] = [];
    const opts: ClientOpts = {
        discover: () => ok({ baseUrl: "http://server.test", token: "t" }),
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

describe("provVerify exit code and output (R5, R6)", () => {
    test.each<[VerifyResult, number, string]>([
        [{ status: "valid" }, 0, "verified"],
        [{ status: "unsigned" }, 0, "unsigned"],
        [{ status: "empty" }, 0, "No provenance"],
        [{ status: "no-key" }, 0, "signing key is missing"],
        [{ status: "tampered", detail: "hash mismatch" }, 1, "hash mismatch"],
        [{ status: "incomplete", droppedCount: 2, detail: "2 provenance event(s) failed to record" }, 1, "2 dropped events"],
        [{ status: "untrusted-key", actualFingerprint: "sha256:aa", detail: "not pinned" }, 1, "sha256:aa"],
        [{ status: "verify-error", detail: "corrupt key" }, 1, "corrupt key"],
    ])("status %j exits with %d", async (result, expectedExit, expectedText) => {
        process.exitCode = 0;
        const { opts } = serverOf({ "GET /api/v1/analyses/a1/provenance/verify": result });
        await provVerify(ANALYSIS, opts);
        expect(process.exitCode).toBe(expectedExit);
        expect(printed()).toContain(expectedText);
    });
});

describe("provRun listing, single-run summary, and format validation (R10)", () => {
    test("omitting runId lists recorded runs in tree or json format and handles empty lists", async () => {
        const empty = serverOf({ "GET /api/v1/analyses/a1/provenance/runs": { runs: [] } satisfies ProvRunsListResponse });
        await provRun(ANALYSIS, undefined, {}, empty.opts);
        expect(printed()).toContain('No runs recorded in the provenance of "liver".');

        logged.mockClear();
        const runsPayload: ProvRunsListResponse = {
            runs: [{ qn: "inflexa:run-r1", runId: "r1", status: "completed", startedAt: "2026-10-01T10:00:00Z", durationMs: 1200, planSummary: "DE pass" }],
        };
        const populated = serverOf({ "GET /api/v1/analyses/a1/provenance/runs": runsPayload });
        await provRun(ANALYSIS, undefined, { format: "tree" }, populated.opts);
        expect(printed()).toContain("r1  [completed]  started 2026-10-01T10:00:00Z  (1200ms)  — DE pass");

        logged.mockClear();
        await provRun(ANALYSIS, undefined, { format: "json" }, populated.opts);
        expect(printed()).toBe(JSON.stringify(runsPayload, null, 2));
    });

    test("omitting runId rejects unsupported or single-run-only --format values before calling the server (F12)", async () => {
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

    test("passing runId fetches and renders tree, json, dot, and mermaid views", async () => {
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
    });
});
