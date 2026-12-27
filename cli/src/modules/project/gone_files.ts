import { join } from "node:path";

import { cleanGoneFiles, type CleanGoneFilesDeps } from "@inflexa-ai/harness";
import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { listKeyRows, listStagedPlaces } from "../../db/primary_query.ts";
import { env } from "../../lib/env.ts";
import { getLogger } from "../../lib/log.ts";
import { lookAtStaged, stagedDirIn } from "./file_keys.ts";

function readFailed(op: string, cause: unknown): FsError {
    return { type: "read_failed", op: `goneFiles.${op}`, cause };
}

/**
 * Those of `keys` whose file no source holds. The harness deletes what it knows about them, thus each doubt is an error,
 * and never an answer. It asks only about files of a source: on this host, a file of an analysis has words by its path.
 *
 * A key with no live row is gone only when no staged entry has the identity of its file. A linked file can have no row,
 * and then its key is its identity (`findFileKeys`). A gone row can hold the identity of a file that is back. A record whose entry is not on the disk shows a folder that is not there, or a pass
 * that runs now. Then nothing says which file is gone.
 */
export async function goneFileKeys(sourcesDir: string, keys: readonly string[]): Promise<Result<string[], FsError>> {
    const rows = listKeyRows(keys);
    if (rows.isErr()) return err(readFailed("read", rows.error));
    const unseen = new Set(keys);
    for (const { key, isLive } of rows.value) if (isLive) unseen.delete(key);
    const keysOf = new Map<string, string[]>();
    for (const { key, identity } of rows.value) if (identity !== null) keysOf.set(identity, [...(keysOf.get(identity) ?? []), key]);
    let after: Parameters<typeof listStagedPlaces>[0] = null;
    while (unseen.size > 0) {
        const page: ReturnType<typeof listStagedPlaces> = listStagedPlaces(after);
        if (page.isErr()) return err(readFailed("read", page.error));
        const last = page.value.at(-1);
        if (last === undefined) break;
        const looks = await lookAtStaged(page.value.map(({ sourceId, path }) => join(stagedDirIn(sourcesDir, sourceId), path)));
        for (const [at, seen] of looks.entries()) {
            if (seen === null) return err(readFailed("look", new Error(`a staged entry cannot be seen: ${JSON.stringify(page.value[at])}`)));
            if (seen.identity === null) continue;
            for (const key of [seen.identity, ...(keysOf.get(seen.identity) ?? [])]) unseen.delete(key);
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
