/**
 * The child process of `license.test.ts` for the production sign-in of the license gate. That sign-in reads the Auth0
 * values from `bakedEnv`, which `lib/env.ts` freezes at its first import, and a `bun test` process cannot set them
 * after that import. The child gets the values and its own data folders in its environment.
 *
 * Auth0 is a fake: the second argument, a JSON object, maps the path of each Auth0 endpoint to the status and the body of its answer. The
 * first argument selects the call: `token` runs `accessToken`, and `flow` runs `startDeviceFlow` and then its `finish`. The
 * process prints one JSON line with the outcome.
 */
import { z } from "zod";

import "../../../extensions/index.ts";
import { fakeFetch, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { DEFAULT_LICENSE_GATE_OPTS } from "../license.ts";

const answers = JSON.parseWith(process.argv[3] ?? "", z.record(z.string(), z.object({ status: z.number(), body: z.looseObject({}) }))) ?? {};

globalThis.fetch = fakeFetch((input) => {
    const answer = answers[new URL(fetchInputUrl(input)).pathname];
    if (answer === undefined) return Promise.reject(new Error(`the fake Auth0 has no answer for ${fetchInputUrl(input)}`));
    return Promise.resolve(Response.json(answer.body, { status: answer.status }));
});
// The device flow waits its interval between two polls. The fake Auth0 answers at once, thus the wait only slows the test.
Promise.sleep = () => Promise.resolve();

const { signIn } = DEFAULT_LICENSE_GATE_OPTS;
if (process.argv[2] === "flow") {
    const started = await signIn.startDeviceFlow();
    const outcome = started.isErr()
        ? { startError: started.error }
        : {
              finish: (await started.value.finish()).match(
                  () => "ok",
                  (notice) => notice,
              ),
          };
    console.log(JSON.stringify(outcome));
} else {
    console.log(JSON.stringify(await signIn.accessToken()));
}
