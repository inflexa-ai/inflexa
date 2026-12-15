import { Hono } from "hono";

import type { UpdatesState } from "../../api/updates.ts";
import type { UpdateService } from "../../modules/update/service.ts";
import { holdConnection, type ServerEnv } from "../http.ts";

/**
 * The routes under `/api/v1/updates`: the state of the updates, a check now, and the apply. Each answers with the state.
 * A request starts the look of the check of the service, thus a server whose GUI never reads the updates asks nothing.
 */
export function updateRoutes(service: UpdateService): Hono<ServerEnv> {
    const routes = new Hono<ServerEnv>();
    routes.use("*", async (_c, next) => {
        service.watch();
        await next();
    });
    routes.get("/", (c) => c.json<UpdatesState>(service.state()));
    // The license question can wait 15 s for Nexus, and the release read 3 s.
    routes.post("/check", async (c) => {
        holdConnection(c);
        await service.check();
        return c.json<UpdatesState>(service.state());
    });
    // 202: the apply runs after the response. The client reads `GET /api/v1/updates` until the state settles.
    routes.post("/apply", (c) => {
        const started = service.apply();
        return c.json<UpdatesState>(service.state(), started === "started" ? 202 : 409);
    });
    return routes;
}
