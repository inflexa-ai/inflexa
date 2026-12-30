/**
 * The child process of the sign-out race tests in `logout.test.ts`. `getValidAccessToken` and `deleteStoredSignIn` read
 * the Auth0 values from `bakedEnv`, which a `bun test` process cannot set (see `valid_token_child.ts`).
 *
 * The first argument names the order:
 * - `refresh-first`: a refresh posts to Auth0, and a sign-out starts while the answer is held.
 * - `sign-out-first`: a sign-out posts the revocation, and a refresh starts while the answer is held.
 * - `refresh-asleep`: as `refresh-first`, but the lock of the refresh is older than 30 s when the sign-out starts, as
 *   after a sleep of the machine. The holder lives, thus the sign-out waits.
 * - `refresh-lock-lost`: as `refresh-first`, but the lock file names a dead process when the sign-out starts, as
 *   after a reclaim that judged the holder dead. The sign-out reclaims the lock.
 *
 * The held answer is released when the second call settles, or after {@link HOLD_MS}. A second call that takes no
 * lock settles at once, and a second call that waits on the lock cannot settle before the release, thus the outcome
 * does not depend on the time. Auth0 is a fake: a refresh answers `AT-next` and `RT-next`, and a revocation answers
 * 200. The process prints one JSON line.
 */
import { existsSync, readdirSync, utimesSync, writeFileSync } from "node:fs";
import { basename, dirname } from "node:path";

import "../../../extensions/index.ts";
import { env } from "../../../lib/env.ts";
import { fakeFetch, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { getValidAccessToken } from "../auth.ts";
import { deleteStoredSignIn } from "../logout.ts";

const HOLD_MS = 300;

const order = process.argv[2];
if (order !== "refresh-first" && order !== "sign-out-first" && order !== "refresh-asleep" && order !== "refresh-lock-lost") {
    console.error(`unknown order: ${String(order)}`);
    process.exit(2);
}
const refreshFirst = order !== "sign-out-first";
const heldPath = refreshFirst ? "/oauth/token" : "/oauth/revoke";

const refreshed: (string | null)[] = [];
const revoked: (string | null)[] = [];
const held = Promise.withResolvers<undefined>();
const reached = Promise.withResolvers<undefined>();

globalThis.fetch = fakeFetch(async (input, init) => {
    const path = new URL(fetchInputUrl(input)).pathname;
    const form = init?.body instanceof URLSearchParams ? init.body : new URLSearchParams();
    if (path === "/oauth/token") refreshed.push(form.get("refresh_token"));
    if (path === "/oauth/revoke") revoked.push(form.get("token"));
    if (path === heldPath) {
        reached.resolve(undefined);
        await held.promise;
    }
    return path === "/oauth/token"
        ? Response.json({ access_token: "AT-next", refresh_token: "RT-next", expires_in: 3600 })
        : new Response(null, { status: 200 });
});

const refresh = (): Promise<{ token: string } | { error: string }> =>
    getValidAccessToken().then((r) =>
        r.match(
            (token) => ({ token }),
            (error) => ({ error: error.type }),
        ),
    );
const signOut = (): Promise<{ signIn: string } | { failures: readonly string[] }> =>
    deleteStoredSignIn().then((r) =>
        r.match(
            (outcome) => ({ signIn: outcome.signIn }),
            (error) => ({ failures: error.failures }),
        ),
    );

const first = refreshFirst ? refresh() : signOut();
await reached.promise;
if (order === "refresh-asleep") {
    const asleep = new Date(Date.now() - 31_000);
    utimesSync(env.authPath + ".lock", asleep, asleep);
}
if (order === "refresh-lock-lost") {
    // The pid of a process that ended: no live process holds it until the system gives it again.
    const dead = Bun.spawnSync(["true"]).pid;
    writeFileSync(env.authPath + ".lock", JSON.stringify({ pid: dead, machine: null, host: null, start: null }) + "\n");
}
const second = refreshFirst ? signOut() : refresh();
await Promise.race([second, Promise.sleep(HOLD_MS)]);
held.resolve(undefined);
const [firstOutcome, secondOutcome] = await Promise.all([first, second]);

console.log(
    JSON.stringify({
        refresh: refreshFirst ? firstOutcome : secondOutcome,
        signOut: refreshFirst ? secondOutcome : firstOutcome,
        refreshed,
        revoked,
        signInStored: existsSync(env.authPath),
        lockStored: existsSync(env.authPath + ".lock"),
        tmpStored: readdirSync(dirname(env.authPath)).some((name) => name.startsWith(`${basename(env.authPath)}.`) && name.endsWith(".tmp")),
    }),
);
