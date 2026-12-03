/**
 * The child process of `refresh_rotation.test.ts`. `getValidAccessToken` reads the Auth0 values from `bakedEnv`,
 * which `lib/env.ts` freezes at its first import, and a `bun test` process cannot set them after that import. The
 * test thus runs the call here, in a process that gets the values and its own data folders in its environment.
 *
 * Auth0 is a fake: each refresh answers `AT-next` and the rotated refresh token `RT-next`. The process prints one
 * JSON line: the outcome of the call, and the refresh token that each refresh request sent.
 */
import "../../../extensions/index.ts";
import { fakeFetch } from "../../../test_support/fake_fetch.ts";
import { getValidAccessToken } from "../auth.ts";

const sent: (string | null)[] = [];
globalThis.fetch = fakeFetch((_input, init) => {
    sent.push(init?.body instanceof URLSearchParams ? init.body.get("refresh_token") : null);
    return Promise.resolve(Response.json({ access_token: "AT-next", refresh_token: "RT-next", expires_in: 3600 }));
});

const outcome = await getValidAccessToken();
console.log(
    JSON.stringify({
        outcome: outcome.match(
            (token) => ({ token }),
            (error) => ({ error: error.type }),
        ),
        sent,
    }),
);
