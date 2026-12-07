import { onTestFinished } from "bun:test";
import { randomUUIDv7 } from "bun";

/**
 * A loop of the shell that prints a line without end, as one process, for a helper command with no end of output. The
 * line is unique, thus `pgrep -f marker` finds the process of this run only. A loop that the code does not kill runs
 * past the test, thus the end of the current test kills it: call it inside a test.
 */
export function endlessLoop(): { loop: string; marker: string } {
    const marker = `endless-helper-${randomUUIDv7()}`;
    onTestFinished(() => void Bun.spawnSync(["pkill", "-KILL", "-f", marker]));
    return { loop: `while :; do echo ${marker}; done`, marker };
}
