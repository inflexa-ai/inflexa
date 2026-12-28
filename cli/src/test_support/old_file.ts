import { chmodSync, statSync, writeFileSync } from "node:fs";

/** Clock ticks to wait at most. A system that refuses `statx` moves the birth time along with the change time forever. */
const MAX_TICKS = 20;

/**
 * Change a file again after its birth. On Linux, the times of a file that is only written can be equal, and then it has no
 * lasting identity yet.
 */
export function ageFile(path: string): void {
    if (process.platform !== "linux") return;
    for (let tick = 0; tick < MAX_TICKS; tick += 1) {
        const { birthtimeNs, ctimeNs, mode } = statSync(path, { bigint: true });
        if (birthtimeNs !== ctimeNs) return;
        Bun.sleepSync(1);
        chmodSync(path, Number(mode & 0o777n));
    }
}

/** Write a file that is not new: see {@link ageFile}. */
export function writeOldFile(path: string, content: string): void {
    writeFileSync(path, content);
    ageFile(path);
}
