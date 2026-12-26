import { setTimeout as sleep } from "node:timers/promises";

import { err, ok, ResultAsync, type Result } from "neverthrow";

import { statusOf, trySandbox, type SandboxError } from "./sandbox-error.js";

/** The limit of the wait for the end of a machine. It covers the grace period of a pod, which is 30 s by default. */
const GONE_LIMIT_MS = 60_000;

const GONE_POLL_MS = 500;

/**
 * Wait until the backend has no machine of the name. A removal is only a request: the machine can run its command until
 * it ends. `read` reads the machine, and its 404 is the end of the wait.
 */
export function waitUntilMachineGone(
    sandboxId: string,
    op: string,
    read: () => Promise<unknown>,
    limitMs: number = GONE_LIMIT_MS,
): ResultAsync<void, SandboxError> {
    const failed = (status: number | undefined, cause: unknown): SandboxError => ({ type: "teardown_failed", op, sandboxId, status, cause });
    return new ResultAsync(
        (async (): Promise<Result<void, SandboxError>> => {
            const deadline = performance.now() + limitMs;
            for (;;) {
                const found = await trySandbox(read, failed);
                if (found.isErr() && statusOf(found.error) === 404) return ok(undefined);
                if (performance.now() >= deadline) {
                    if (found.isErr()) return err(found.error);
                    return err(failed(undefined, new Error(`the machine did not end within ${limitMs / 1000} s`)));
                }
                await sleep(GONE_POLL_MS);
            }
        })(),
    );
}
