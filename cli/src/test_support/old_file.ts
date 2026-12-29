import { chmodSync, statSync, writeFileSync } from "node:fs";

/** Clock ticks to wait at most. A system that refuses `statx` moves the birth time along with the change time forever. */
const MAX_TICKS = 20;

/** Whether the birth time and the change time of a file are equal. */
function isYoung(path: string): boolean {
    const { birthtimeNs, ctimeNs } = statSync(path, { bigint: true });
    return birthtimeNs === ctimeNs;
}

/**
 * Change each file again after its birth. On Linux, the times of a file that is only written can be equal, and then it has
 * no lasting identity yet. The files share each wait for the clock, thus files of one call can have the same birth time.
 * Throws when a file stays young.
 */
export function ageFiles(paths: readonly string[]): void {
    if (process.platform !== "linux") return;
    let young = paths.filter(isYoung);
    for (let tick = 0; tick < MAX_TICKS && young.length > 0; tick += 1) {
        Bun.sleepSync(1);
        for (const path of young) chmodSync(path, statSync(path).mode & 0o777);
        young = young.filter(isYoung);
    }
    if (young.length > 0) throw new Error(`the birth time and the change time stay equal after ${MAX_TICKS} ticks: ${young.join(", ")}`);
}

/** Write a file that is not new: see {@link ageFiles}. */
export function writeOldFile(path: string, content: string): void {
    writeFileSync(path, content);
    ageFiles([path]);
}
