import type { SourceFileRecord, StagedFile } from "@inflexa-ai/harness/state/source-files.js";
import type { SourceProfileLifecycleStatus } from "@inflexa-ai/harness/state/source-profiles.js";
import { okAsync } from "neverthrow";

import { getSourceState } from "../db/primary_query.ts";
import type { SourceStore } from "../server/source_queue.ts";
import type { SourceChannel } from "../types/source.ts";

/**
 * The records of the staged files of the sources in memory, in the order of `COLLATE "C"`, in place of the Postgres
 * of the channel. It counts its page reads, and it keeps each write and each clear of hashes.
 */
export type MemorySourceStore = SourceStore & {
    /** The records, by `{sourceId}\0{path}`. */
    readonly rows: Map<string, SourceFileRecord>;
    /** The state of the profile of each source that the harness holds. */
    readonly profiles: Map<string, SourceProfileLifecycleStatus>;
    pageReads: number;
    writes: StagedFile[][];
    clears: string[][];
    /** The pending mark of the channel at each write of records. */
    markedAtWrite: boolean[];
};

function byBytes(a: string, b: string): number {
    return Buffer.compare(Buffer.from(a), Buffer.from(b));
}

/** A {@link MemorySourceStore} of the channel `channel`. */
export function memorySourceStore(channel: SourceChannel = "production"): MemorySourceStore {
    const rows = new Map<string, SourceFileRecord>();
    const key = (sourceId: string, path: string): string => `${sourceId}\0${path}`;
    const pathsOf = (sourceId: string): string[] =>
        [...rows.keys()]
            .filter((k) => k.startsWith(`${sourceId}\0`))
            .map((k) => k.slice(sourceId.length + 1))
            .sort(byBytes);
    const sourceIds = (): string[] => [...new Set([...rows.keys()].map((k) => k.slice(0, k.indexOf("\0"))))];
    const store: MemorySourceStore = {
        rows,
        profiles: new Map(),
        pageReads: 0,
        writes: [],
        clears: [],
        markedAtWrite: [],
        page: (sourceId, after) => {
            store.pageReads += 1;
            const paths = pathsOf(sourceId)
                .filter((path) => after === null || byBytes(path, after) > 0)
                .slice(0, 1000);
            return okAsync(paths.flatMap((path) => rows.get(key(sourceId, path)) ?? []));
        },
        clearHashes: (sourceId, paths) => {
            store.clears.push([...paths]);
            for (const path of paths) {
                const row = rows.get(key(sourceId, path));
                if (row !== undefined) rows.set(key(sourceId, path), { ...row, sha256: null, stagedAt: null });
            }
            return okAsync(undefined);
        },
        remove: (sourceId, paths) => {
            for (const path of paths) rows.delete(key(sourceId, path));
            return okAsync(undefined);
        },
        write: (sourceId, files) => {
            store.writes.push([...files]);
            store.markedAtWrite.push(getSourceState(sourceId, channel)._unsafeUnwrap()?.state.profilePending ?? false);
            for (const file of files) rows.set(key(sourceId, file.path), { ...file, stagedAt: new Date().toISOString() });
            return okAsync(undefined);
        },
        profileStatus: (sourceId) => okAsync(store.profiles.get(sourceId) ?? null),
        removeAll: (sourceId) => {
            const paths = pathsOf(sourceId);
            for (const path of paths) rows.delete(key(sourceId, path));
            return okAsync(paths.length);
        },
        storedIds: (after, limit) =>
            okAsync(
                [...new Set([...sourceIds(), ...store.profiles.keys()])]
                    .sort()
                    .filter((id) => after === null || id > after)
                    .slice(0, limit),
            ),
        removeOfSources: (ids) => {
            let removed = 0;
            for (const sourceId of ids) {
                for (const path of pathsOf(sourceId)) {
                    rows.delete(key(sourceId, path));
                    removed += 1;
                }
            }
            return okAsync(removed);
        },
    };
    return store;
}
