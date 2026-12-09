import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

import { expect } from "bun:test";
import type { Result } from "neverthrow";

import { env } from "../lib/env.ts";
import { type Auth0Config, type AuthError, refreshAccessToken, type StoredAuth, withRefreshLock } from "../modules/auth/auth.ts";

/** The timeout of a test that waits for a child of {@link runAuth0Child}: the start of a `bun` process takes seconds on a loaded machine. */
export const AUTH0_CHILD_TEST_TIMEOUT_MS = 20_000;

/** The Auth0 values that a child of {@link runAuth0Child} gets in its environment. */
export const TEST_AUTH0_CONFIG: Auth0Config = { domain: "tenant.auth0.test", clientId: "client-1", audience: "https://api.inflexa.ai" };

/** Write `auth`, or the raw text of a file, to the `auth.json` at `path`. */
export function writeAuthFile(path: string, auth: StoredAuth | string): void {
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, typeof auth === "string" ? auth : JSON.stringify(auth));
}

/** The `auth.json` of a child of {@link runAuth0Child} that runs in `home`. */
export function childAuthPath(home: string): string {
    return join(home, "config", "inflexa", "auth.json");
}

/**
 * Run the script `script` with `args` in a child `bun` process, and give its standard output. The code of the sign-in
 * reads the Auth0 values from `bakedEnv`, which `lib/env.ts` freezes at its first import, thus a `bun test` process
 * cannot set them after that import. The child gets {@link TEST_AUTH0_CONFIG} and its own data and config folders under
 * `home` in its environment. The child must exit 0 and write nothing to its standard error.
 */
export async function runAuth0Child(script: string, args: readonly string[], home: string): Promise<string> {
    const child = Bun.spawn(["bun", "run", script, ...args], {
        env: {
            ...Bun.env,
            XDG_CONFIG_HOME: join(home, "config"),
            XDG_DATA_HOME: join(home, "data"),
            INFLEXA_AUTH0_DOMAIN: TEST_AUTH0_CONFIG.domain,
            INFLEXA_AUTH0_CLIENT_ID: TEST_AUTH0_CONFIG.clientId,
            INFLEXA_AUTH0_AUDIENCE: TEST_AUTH0_CONFIG.audience,
        },
        stdout: "pipe",
        stderr: "pipe",
    });
    const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
    expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
    return stdout;
}

/**
 * Run `refreshAccessToken` as the refresh of `getValidAccessToken` does: under the lock of `auth.json` of this test
 * process. The call makes the folder of the lock first, because a test can refresh before it saves a sign-in.
 */
export async function refreshHoldingLock(config: Auth0Config, current: StoredAuth): Promise<Result<StoredAuth, AuthError>> {
    mkdirSync(dirname(env.authPath), { recursive: true });
    // A test owns its data folder, thus no other holder can keep the lock: a lock error is a fault of the test.
    return (await withRefreshLock((lock) => refreshAccessToken(config, current, lock)))._unsafeUnwrap();
}
