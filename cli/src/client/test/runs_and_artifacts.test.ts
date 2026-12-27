import { describe, expect, test } from "bun:test";
import { okAsync } from "neverthrow";

import type { ClientOpts } from "../api.ts";
import { fetchArtifacts } from "../artifacts.ts";
import { approvePlan, fetchPlan, fetchRunMethods, fetchRunSynthesis } from "../runs.ts";

const BASE = "http://127.0.0.1:8436";

type Recorded = { method: string; url: string; body: string | null };

function recording(respond: () => Response): { opts: ClientOpts; sent: Recorded[] } {
    const sent: Recorded[] = [];
    return {
        opts: {
            discover: () => okAsync({ baseUrl: BASE, token: "tok" }),
            fetch: (url, init) => {
                sent.push({
                    method: init.method ?? "GET",
                    url,
                    body: typeof init.body === "string" ? init.body : null,
                });
                return Promise.resolve(respond());
            },
        },
        sent,
    };
}

describe("plan and run-method client routes", () => {
    test("fetchPlan reads GET {A}/plans/:planId", async () => {
        const { opts, sent } = recording(() =>
            Response.json({
                plan: null,
                parentPlanId: null,
                supersededBy: null,
                runIds: ["r-1"],
                hasMoreRuns: false,
            }),
        );
        const detail = (await fetchPlan("a1", "p 1", opts))._unsafeUnwrap();
        expect(detail.runIds).toEqual(["r-1"]);
        expect(sent).toEqual([{ method: "GET", url: `${BASE}/api/v1/analyses/a1/plans/p%201`, body: null }]);
    });

    test("approvePlan posts threadId and newestRunId to POST {A}/plans/:planId/approve", async () => {
        const { opts, sent } = recording(() => Response.json({ planId: "p-1", runId: "r-1", started: true, message: null }, { status: 201 }));
        const outcome = (await approvePlan("a1", "p-1", { threadId: "t-1", newestRunId: null }, opts))._unsafeUnwrap();
        expect(outcome).toEqual({ planId: "p-1", runId: "r-1", started: true, message: null });
        expect(sent).toEqual([
            {
                method: "POST",
                url: `${BASE}/api/v1/analyses/a1/plans/p-1/approve`,
                body: JSON.stringify({ threadId: "t-1", newestRunId: null }),
            },
        ]);
    });

    test("fetchRunMethods reads GET {A}/run/:runId/methods with optional stepId filters", async () => {
        const { opts, sent } = recording(() => Response.json({ steps: [] }));
        const response = (await fetchRunMethods("a1", "r-1", ["s-1", "s-2"], opts))._unsafeUnwrap();
        expect(response).toEqual({ steps: [] });
        expect(sent).toEqual([{ method: "GET", url: `${BASE}/api/v1/analyses/a1/run/r-1/methods?stepId=s-1&stepId=s-2`, body: null }]);
    });

    test("fetchRunSynthesis reads GET {A}/run/:runId/synthesis with the signal of the caller", async () => {
        const signals: (AbortSignal | null | undefined)[] = [];
        const { opts, sent } = recording(() => Response.json({ status: null, reason: null, synthesis: null }));
        const recordSignal: ClientOpts = {
            ...opts,
            fetch: (url, init) => {
                signals.push(init.signal);
                return opts.fetch(url, init);
            },
        };
        const controller = new AbortController();
        const view = (await fetchRunSynthesis("a1", "r 1", controller.signal, recordSignal))._unsafeUnwrap();
        expect(view).toEqual({ status: null, reason: null, synthesis: null });
        expect(sent).toEqual([{ method: "GET", url: `${BASE}/api/v1/analyses/a1/run/r%201/synthesis`, body: null }]);
        expect(signals).toHaveLength(1);
        expect(signals[0]).toBe(controller.signal);
    });
});

describe("fetchArtifacts", () => {
    test("reads GET {A}/artifacts with filter and pagination params", async () => {
        const { opts, sent } = recording(() => Response.json({ artifacts: [], total: 0, page: 0, perPage: 20, hasMore: false, extensionCounts: [] }));
        (await fetchArtifacts("a1", { runId: "r-1", stepId: "s-1", q: "volcano", sort: "recent", page: 0, perPage: 20 }, opts))._unsafeUnwrap();
        expect(sent).toEqual([
            {
                method: "GET",
                url: `${BASE}/api/v1/analyses/a1/artifacts?page=0&perPage=20&runId=r-1&stepId=s-1&q=volcano&sort=recent`,
                body: null,
            },
        ]);
    });
});
