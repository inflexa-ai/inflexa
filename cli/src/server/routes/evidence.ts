import type { MemoryPort } from "@inflexa-ai/harness";
import { queryAnalysisTimeline, TIMELINE_KINDS, type TimelineKind } from "@inflexa-ai/harness/state/timeline.js";
import { Hono } from "hono";
import { z } from "zod";

import type { AnalysisDigest, AnalysisEvidence, AnalysisTimeline } from "../../api/evidence.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, internalError, parseCount, requireRuntime, type PoolRuntime, type ServerEnv } from "../http.ts";

const DEFAULT_TIMELINE_LIMIT = 50;
const MAX_TIMELINE_LIMIT = 100;

/** The one user of the local server, the identity of each chat turn and each run. */
export const VIEWER = { userId: "local", orgId: "local" };

const sinceQuery = z.iso.datetime({ offset: true }).optional();
const kindsQuery = z.array(z.enum(TIMELINE_KINDS));

/** The part of the runtime handle that the routes read. */
export type EvidenceRuntime = PoolRuntime & { readonly memory: Pick<MemoryPort, "readView"> };

/** The Postgres read of the timeline. A test replaces it. */
export type EvidenceRouteOpts = { readonly readTimeline: typeof queryAnalysisTimeline };

/** The production {@link EvidenceRouteOpts}. */
export const DEFAULT_EVIDENCE_ROUTE_OPTS: EvidenceRouteOpts = { readTimeline: queryAnalysisTimeline };

/** The routes `{A}/evidence`, `{A}/evidence/catching-up`, and `{A}/timeline`: what the analysis established, and what happened in it. */
export function evidenceRoutes<R extends EvidenceRuntime>(boot: ServerBoot<R>, opts: EvidenceRouteOpts = DEFAULT_EVIDENCE_ROUTE_OPTS): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    const runtimeGate = requireRuntime(boot);

    routes.get("/evidence", runtimeGate, async (c) => {
        const analysisId = c.req.param("analysisId") ?? "";
        const view = await c.get("runtime").memory.readView({ view: "evidence", scope: { kind: "analysis", analysisId }, viewer: VIEWER });
        return view.match(
            (body) => c.json<AnalysisEvidence>(body),
            (e) => internalError(c, e, "read the evidence"),
        );
    });

    routes.get("/evidence/catching-up", runtimeGate, async (c) => {
        const analysisId = c.req.param("analysisId") ?? "";
        const since = sinceQuery.safeParse(c.req.query("since"));
        if (!since.success) return apiError(c, "validation_error", "`since` must be an ISO 8601 date-time with an offset.");
        const view = await c
            .get("runtime")
            .memory.readView({ view: "catching-up", scope: { kind: "analysis", analysisId }, viewer: VIEWER, since: since.data });
        return view.match(
            (body) => c.json<AnalysisDigest>(body),
            (e) => internalError(c, e, "read the digest of the evidence"),
        );
    });

    routes.get("/timeline", runtimeGate, async (c) => {
        const analysisId = c.req.param("analysisId") ?? "";
        const kinds = kindsQuery.safeParse(c.req.query("kinds")?.split(",") ?? TIMELINE_KINDS);
        if (!kinds.success) return apiError(c, "validation_error", `\`kinds\` must be a comma-separated list of: ${TIMELINE_KINDS.join(", ")}.`);
        const page = await opts.readTimeline(c.get("runtime").reads, analysisId, {
            limit: parseCount(c.req.query("limit"), DEFAULT_TIMELINE_LIMIT, MAX_TIMELINE_LIMIT),
            kinds: new Set<TimelineKind>(kinds.data),
            cursor: c.req.query("cursor"),
        });
        return page.match(
            (body) => c.json<AnalysisTimeline>(body),
            (e) =>
                e.type === "invalid_cursor"
                    ? apiError(c, "validation_error", "`cursor` is not the cursor of a timeline page.")
                    : internalError(c, e, "read the timeline"),
        );
    });

    return routes;
}
