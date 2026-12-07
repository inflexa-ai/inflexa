/**
 * The child process of `license.test.ts` for the production sign-in of the license gate. That sign-in reads the Auth0
 * values from `bakedEnv`, which `lib/env.ts` freezes at its first import, and a `bun test` process cannot set them
 * after that import. The child gets the values and its own data folders in its environment.
 *
 * Auth0 is a fake: the second argument, a JSON object, maps the path of each Auth0 endpoint to the status and the body of its answer. The
 * first argument selects the call: `token` runs `accessToken`, and `flow` runs `startDeviceFlow` and then its `finish`.
 * `sign-out-during-flow` starts the device flow through a license gate, holds the answer of the token poll until the
 * sign-out of the gate ended, and then lets the person confirm. The process prints one JSON line with the outcome.
 */
import type { Result } from "neverthrow";
import { z } from "zod";

import "../../../extensions/index.ts";
import { createLicenseGate, type StartedDeviceFlow } from "../../../modules/license/gate.ts";
import { fakeFetch, fetchInputUrl } from "../../../test_support/fake_fetch.ts";
import { DEFAULT_LICENSE_GATE_OPTS } from "../license.ts";

const answers = JSON.parseWith(process.argv[3] ?? "", z.record(z.string(), z.object({ status: z.number(), body: z.looseObject({}) }))) ?? {};
/** The answer of the token poll waits for this in the mode `sign-out-during-flow`. */
const confirmation = Promise.withResolvers<undefined>();
if (process.argv[2] !== "sign-out-during-flow") confirmation.resolve(undefined);

globalThis.fetch = fakeFetch(async (input) => {
    const path = new URL(fetchInputUrl(input)).pathname;
    const answer = answers[path];
    if (answer === undefined) throw new Error(`the fake Auth0 has no answer for ${fetchInputUrl(input)}`);
    if (path === "/oauth/token") await confirmation.promise;
    return Response.json(answer.body, { status: answer.status });
});
// The device flow waits its interval between two polls. The fake Auth0 answers at once, thus the wait only slows the test.
Promise.sleep = () => Promise.resolve();

const { signIn } = DEFAULT_LICENSE_GATE_OPTS;
if (process.argv[2] === "flow") {
    const started = await signIn.startDeviceFlow();
    const outcome = started.isErr()
        ? { startError: started.error }
        : {
              finish: (await started.value.finish(() => true)).match(
                  () => "ok",
                  (notice) => notice,
              ),
          };
    console.log(JSON.stringify(outcome));
} else if (process.argv[2] === "sign-out-during-flow") {
    // The production flow, with a hold on the promise of its end: the gate gives no handle on it.
    const finished: Promise<Result<void, string>>[] = [];
    const gate = createLicenseGate(
        { hasSessions: () => false, endSessions: () => undefined },
        {
            ...DEFAULT_LICENSE_GATE_OPTS,
            signIn: {
                ...signIn,
                startDeviceFlow: async () =>
                    (await signIn.startDeviceFlow()).map((flow): StartedDeviceFlow => ({
                        ...flow,
                        finish: (keep) => {
                            const done = flow.finish(keep);
                            finished.push(done);
                            return done;
                        },
                    })),
            },
            every: () => () => undefined,
        },
    );
    await gate.signIn();
    const shown = gate.state().state;
    const signedOut = (await gate.signOut()).match(
        () => "ok",
        (message) => message,
    );
    confirmation.resolve(undefined);
    const finish = await Promise.all(
        finished.map(async (done) =>
            (await done).match(
                () => "ok",
                (notice) => notice,
            ),
        ),
    );
    console.log(JSON.stringify({ shown, signedOut, finish, state: gate.state() }));
} else {
    console.log(JSON.stringify(await signIn.accessToken()));
}
