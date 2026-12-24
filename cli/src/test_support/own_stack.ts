import { randomBytes } from "node:crypto";

/** The variables that name a dev stack and its ports. */
export const STACK_VARS = ["INFLEXA_SERVER_PORT", "INFLEXA_CLIPROXY_PORT", "INFLEXA_POSTGRES_PORT", "INFLEXA_SEARXNG_PORT", "INFLEXA_STACK_NAME"] as const;

/**
 * The variables of a stack that belongs to one test process: a random name and four free ports. The preload sets them for the
 * process of the tests, and `stackChildEnv` for a child with a bare environment. This module must not import `lib/env.ts`,
 * because the preload runs before it.
 *
 * All listeners are open at the same time, thus the OS gives different ports. Another process can take a port after the close.
 */
export function ownStackVars(): Record<(typeof STACK_VARS)[number] | "COMPOSE_PROJECT_NAME", string> {
    const listeners = [0, 1, 2, 3].map(() => Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } }));
    const [server = "", cliproxy = "", postgres = "", searxng = ""] = listeners.map((listener) => String(listener.port));
    for (const listener of listeners) listener.stop(true);
    return {
        INFLEXA_SERVER_PORT: server,
        INFLEXA_CLIPROXY_PORT: cliproxy,
        INFLEXA_POSTGRES_PORT: postgres,
        INFLEXA_SEARXNG_PORT: searxng,
        INFLEXA_STACK_NAME: `inflexa-test-${randomBytes(6).toString("hex")}`,
        // Compose takes this name before the one of the file. An empty value is no name.
        COMPOSE_PROJECT_NAME: "",
    };
}

/** The variables of a child that has the default name and the default ports. Such a child can run no engine command. */
export const DEFAULT_STACK_VARS: Readonly<Record<string, string>> = Object.fromEntries(STACK_VARS.map((name) => [name, ""]));
