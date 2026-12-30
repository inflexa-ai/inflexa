import type { WaitTimes } from "../../workflows/wait-in-place.js";

/** Short waits for a test of what a wait does. The defaults have their own tests in `workflows/test/pause.test.ts`. */
export const SHORT_WAIT_TIMES: WaitTimes = { outageDelayMs: () => 300, inPlacePollMs: 50, mailboxSliceMs: 200, mailboxPollMs: 20, grantPollMs: 50 };
