import { readWorkbenchState, writeWorkbenchState, type WorkbenchWriteError } from "@inflexa-ai/harness";
import { Hono } from "hono";
import type { Result } from "neverthrow";
import { z } from "zod";

import { API_ERROR_STATUS } from "../../api/common.ts";
import type { StaleWorkbenchError, WorkbenchState, WriteWorkbenchRequest, WriteWorkbenchResult } from "../../api/workbench.ts";
import { lockProjectOfAnalysis } from "../../modules/project/project.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, internalError, readBody, requireRuntime, type PoolRuntime, type ServerEnv } from "../http.ts";

/** The one user of the local server. */
const USER_ID = "local";

const writeBody = z.object({
    // The integers of the store have 32 bits.
    revision: z.int32().nonnegative(),
    format: z.int32(),
    // `z.looseObject` drops a `__proto__` key, thus it only tests and the value of the client passes.
    state: z.custom<Record<string, unknown>>((value) => z.looseObject({}).safeParse(value).success, "`state` must be an object."),
}) satisfies z.ZodType<WriteWorkbenchRequest>;

/** The two calls of the harness store. A test replaces them. */
export type WorkbenchRouteOpts = { readonly read: typeof readWorkbenchState; readonly write: typeof writeWorkbenchState };

/** The production {@link WorkbenchRouteOpts}. */
export const DEFAULT_WORKBENCH_ROUTE_OPTS: WorkbenchRouteOpts = { read: readWorkbenchState, write: writeWorkbenchState };

/** The routes `GET {A}/workbench` and `PUT {A}/workbench`: the tabs and the views that the page keeps for the person. */
export function workbenchRoutes<R extends PoolRuntime>(boot: ServerBoot<R>, opts: WorkbenchRouteOpts = DEFAULT_WORKBENCH_ROUTE_OPTS): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    routes.use("/workbench", requireRuntime(boot));

    routes.get("/workbench", async (c) => {
        const kept = await opts.read(c.get("runtime").reads, c.req.param("analysisId") ?? "", USER_ID);
        return kept.match(
            (row) => c.json<WorkbenchState>(row ?? { revision: 0, format: null, state: null }),
            (e) => internalError(c, e, "read the state of the workbench"),
        );
    });

    routes.put("/workbench", async (c) => {
        const body = await readBody(c, writeBody);
        if (body.isErr()) return body.error;
        const analysisId = c.req.param("analysisId") ?? "";
        // The delete of an analysis holds this lock over its purge, thus no write can come after the purge and leave a row.
        const held = await lockProjectOfAnalysis(analysisId);
        if (held.isErr()) return internalError(c, held.error, "lock the project of the analysis");
        if (held.value === null) return apiError(c, "not_found", "Analysis not found.");
        let written: Result<number, WorkbenchWriteError>;
        try {
            written = await opts.write(c.get("runtime").pool, { ...body.value, analysisId, userId: USER_ID });
        } finally {
            held.value.release();
        }
        if (written.isOk()) return c.json<WriteWorkbenchResult>({ revision: written.value });
        const { error } = written;
        switch (error.type) {
            case "stale_revision": {
                const stale: StaleWorkbenchError = {
                    error: "stale_revision",
                    message: "Another window changed the workbench. Read it again.",
                    revision: error.revision,
                };
                return c.json(stale, API_ERROR_STATUS.stale_revision);
            }
            case "state_too_large":
                return apiError(c, "body_too_large", `The state of the workbench is larger than ${error.maxBytes} bytes.`);
            case "state_too_deep":
                return apiError(c, "validation_error", `The state of the workbench has more than ${error.maxDepth} levels.`, {
                    formErrors: [],
                    fieldErrors: { state: [`more than ${error.maxDepth} levels`] },
                });
            case "query_failed":
            case "mutation_failed":
            case "connection_failed":
            case "constraint_violation":
                return internalError(c, error, "write the state of the workbench");
            default: {
                const exhaustive: never = error;
                throw new Error(`unhandled workbench error: ${JSON.stringify(exhaustive)}`);
            }
        }
    });

    return routes;
}
