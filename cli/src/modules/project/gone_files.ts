import { join } from "node:path";

import { cleanGoneFiles, type CleanGoneFilesDeps } from "@inflexa-ai/harness";
import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { listLiveFileKeys, listStagedPlaces } from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { lookAtStaged, stagedDirIn } from "./file_keys.ts";

function readFailed(op: string, cause: unknown): FsError {
    return { type: "read_failed", op: `goneFiles.${op}`, cause };
}

/**
 * Those of `keys` whose file no source and no analysis holds. The harness deletes what it knows about them, thus each
 * doubt is an error, and never an answer.
 *
 * A linked file has its identity as its key and can have no row (`findFileKeys`), thus a key with no live row is gone
 * only when no staged entry has it. A record whose entry is not on the disk shows a folder that is not there, or a pass
 * that runs now. Then nothing says which file is gone.
 */
export async function goneFileKeys(sourcesDir: string, keys: readonly string[]): Promise<Result<string[], FsError>> {
    const live = listLiveFileKeys(keys);
    if (live.isErr()) return err(readFailed("read", live.error));
    const unseen = new Set(keys);
    for (const key of live.value) unseen.delete(key);
    let after: Parameters<typeof listStagedPlaces>[0] = null;
    while (unseen.size > 0) {
        const page: ReturnType<typeof listStagedPlaces> = listStagedPlaces(after);
        if (page.isErr()) return err(readFailed("read", page.error));
        const last = page.value.at(-1);
        if (last === undefined) break;
        const looks = await lookAtStaged(page.value.map(({ sourceId, path }) => join(stagedDirIn(sourcesDir, sourceId), path)));
        for (const [at, seen] of looks.entries()) {
            if (seen === null) return err(readFailed("look", new Error(`a staged entry cannot be seen: ${JSON.stringify(page.value[at])}`)));
            if (seen.identity !== null) unseen.delete(seen.identity);
        }
        after = last;
    }
    return ok([...unseen]);
}

/** Delete what the harness knows about files that are gone for 30 days. A start of the server calls it, and a failure waits for the next start. */
export async function clearGoneFiles(pool: CleanGoneFilesDeps["pool"], sourcesDir: string = env.sourcesDir): Promise<void> {
    const cleaned = await cleanGoneFiles(
        { pool, findGoneKeys: (_scope, keys) => new ResultAsync(goneFileKeys(sourcesDir, keys)) },
        { organizationId: "local" },
    );
    const log = getLogger("server");
    cleaned.match(
        ({ marked, deleted }) => {
            if (marked > 0 || deleted > 0) log.info({ marked, deleted }, "asked for the files that are gone");
        },
        (e) => log.warn({ err: e }, "the files that are gone were not cleaned up, thus what the harness knows about them stays until the next start"),
    );
}
