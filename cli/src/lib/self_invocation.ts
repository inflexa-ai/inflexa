import { join } from "node:path";

import { env } from "./env.ts";

/**
 * The argv that runs this CLI again. A dev run has no compiled binary, so the `bun` runtime executes the
 * source entry; a release binary IS the `inflexa` executable. This file lives at `src/lib/`, thus the CLI
 * source entry is one level up. `executable` is a different path to the same install, for a child that must
 * run the binary that an update put in place.
 *
 * This module imports `env.ts` only: the entry runs itself again through it before any module opens the log
 * stream or starts a file call.
 */
export function selfInvocation(argv: readonly string[], executable: string = process.execPath): string[] {
    return env.isDevelopment ? [executable, join(import.meta.dir, "../index.ts"), ...argv] : [executable, ...argv];
}
