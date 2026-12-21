import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * A new folder under the temporary folder, by its real path. On win32 the temporary folder can hold an 8.3 name
 * (`RUNNER~1`), which `realpathSync` keeps and the native realpath of the code resolves to the long name. Thus a
 * fixture path from this folder compares equal with a path that the code resolves.
 */
export function realTempDir(prefix: string): string {
    return realpathSync.native(mkdtempSync(join(tmpdir(), prefix)));
}
