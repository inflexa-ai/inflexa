import type { Querier } from "@inflexa-ai/harness/state/db.js";
import { Hono } from "hono";
import type { ResultAsync } from "neverthrow";
import { z } from "zod";

import type { BootRequest, DurableWork, ServerActivity, ServerState, ShutdownAccepted } from "../../api/server.ts";
import { getLogger } from "../../lib/log.ts";
import type { HarnessRuntime } from "../../modules/harness/runtime.ts";
import type { ServerBoot } from "../boot.ts";
import { countLiveDurableWork, type LiveDurableWork } from "../durable_work.ts";
import { internalError, readBody, type PoolRuntime, type ServerEnv } from "../http.ts";
import type { ServerLifecycle } from "../lifecycle.ts";
import { profileWorkCount } from "../profile_queue.ts";
import type { SetupService } from "../setup.ts";
import { runningTurnCount } from "../turns.ts";

/** The reads of `GET /api/v1/server/activity`. Tests replace each one, because no cli test reaches Postgres. */
export type ServerRouteOpts = {
    readonly runningTurnCount: () => number;
    readonly profileWorkCount: () => number;
    /** The runs and the data profiles with a live workflow. The error channel means the ledger is unreadable. */
    readonly durableWork: (pool: Querier) => ResultAsync<LiveDurableWork, unknown>;
};

/** The production {@link ServerRouteOpts}. */
export const DEFAULT_SERVER_ROUTE_OPTS: ServerRouteOpts = {
    runningTurnCount,
    profileWorkCount,
    durableWork: countLiveDurableWork,
};

const shutdownBody = z.object({ mode: z.enum(["now", "drain"]) });
const bootBody: z.ZodType<BootRequest> = z.object({ startEngine: z.boolean().optional() });

/**
 * The routes under `/api/v1/server`: the boot state, a new boot after a failure, the work that a stop
 * interrupts, the stop, and the restart. None needs the runtime. The activity read passes the pool of the runtime handle `R`
 * to the ledger read, thus a test gives a handle with a pool only.
 */
export function serverRoutes<R extends PoolRuntime = HarnessRuntime>(
    boot: ServerBoot<R>,
    setup: Pick<SetupService, "busy">,
    lifecycle: ServerLifecycle,
    opts: ServerRouteOpts = DEFAULT_SERVER_ROUTE_OPTS,
): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();
    // The stop is a field apart from the phase: a server can stop in each boot phase.
    function serverState(): ServerState {
        const state = boot.state();
        const stopping = lifecycle.stopping();
        return state.phase === "ready" ? { ...state, stopping } : { ...state, setupBusy: setup.busy(), stopping };
    }
    routes.get("/", (c) => c.json<ServerState>(serverState()));
    // 202: the boot runs after the response. The client reads `GET /api/v1/server` until the phase settles.
    routes.post("/boot", async (c) => {
        const body = await readBody(c, bootBody, { optional: true });
        if (body.isErr()) return body.error;
        void boot.start(body.value);
        return c.json<ServerState>(serverState(), 202);
    });
    routes.get("/activity", async (c) => {
        const runtime = boot.runtime();
        const durable: DurableWork =
            runtime === null
                ? { state: "no_runtime" }
                : (await opts.durableWork(runtime.pool)).match(
                      ({ runs, profiles }): DurableWork => ({ state: "counted", runs, profiles }),
                      (cause): DurableWork => {
                          getLogger("server").warn({ err: cause }, "could not count the durable work");
                          return { state: "unreadable" };
                      },
                  );
        return c.json<ServerActivity>({ stopping: lifecycle.stopping(), turns: opts.runningTurnCount(), profileDrives: opts.profileWorkCount(), durable });
    });
    // 202: the successor starts before the response, and the stop runs after it. The client reads `GET /api/v1/server`
    // until a server with a new `startedAt` answers.
    routes.post("/restart", async (c) => {
        const body = await readBody(c, shutdownBody);
        if (body.isErr()) return body.error;
        const accepted = lifecycle.requestRestart(body.value.mode);
        if (accepted.isErr()) return internalError(c, accepted.error.cause, "start the successor of the server");
        return c.json<ShutdownAccepted>(accepted.value, 202);
    });
    // 202: the stop runs after the response. The client waits for the exit of the pid in the discovery file.
    routes.post("/shutdown", async (c) => {
        const body = await readBody(c, shutdownBody);
        if (body.isErr()) return body.error;
        return c.json<ShutdownAccepted>(lifecycle.requestShutdown(body.value.mode), 202);
    });
    return routes;
}
