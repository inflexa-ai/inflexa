import { Hono } from "hono";

import type { AboutMePage } from "../../api/about_me.ts";
import type { ServerBoot } from "../boot.ts";
import { apiError, internalError, parseCount, requireRuntime, type ServerEnv } from "../http.ts";
import { VIEWER, type EvidenceRuntime } from "./evidence.ts";

const DEFAULT_LIMIT = 50;

/** The route `GET /api/v1/about-me`: what Inflexa learned about the person from the chats. */
export function aboutMeRoutes<R extends Pick<EvidenceRuntime, "memory">>(boot: ServerBoot<R>): Hono<ServerEnv<R>> {
    const routes = new Hono<ServerEnv<R>>();

    routes.get("/", requireRuntime(boot), async (c) => {
        const page = await c.get("runtime").memory.readView({
            view: "about-me",
            scope: { kind: "user", ...VIEWER },
            viewer: VIEWER,
            limit: parseCount(c.req.query("limit"), DEFAULT_LIMIT),
            cursor: c.req.query("cursor"),
        });
        return page.match(
            // The author of a preference names the chat that taught it, thus only these fields leave.
            ({ preferences, nextCursor }) =>
                c.json<AboutMePage>({ preferences: preferences.map(({ id, text, source, at }) => ({ id, text, source, at })), nextCursor }),
            (e) =>
                e.type === "invalid_cursor"
                    ? apiError(c, "validation_error", "`cursor` is not the cursor of a page of preferences.", {
                          formErrors: [],
                          fieldErrors: { cursor: ["is not valid"] },
                      })
                    : internalError(c, e, "read what Inflexa knows about the person"),
        );
    });

    return routes;
}
