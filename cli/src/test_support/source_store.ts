import type { IndexRootProfileLifecycleStatus } from "@inflexa-ai/harness/state/index-root-profiles.js";
import { okAsync } from "neverthrow";

import type { StagedFile } from "../db/primary_mutation.ts";
import { getSourceState, listStagedFiles, STAGED_FILE_PAGE, type StagedFileRecord } from "../db/primary_query.ts";
import { SOURCE_RECORDS, type SourceRecords } from "../modules/staging/pass.ts";
import type { SourceProfileRows } from "../server/source_queue.ts";

/** The real records of the staged files, with a count of the page reads and a copy of each write and each clear. */
export type WatchedRecords = SourceRecords & {
    pageReads: number;
    writes: StagedFile[][];
    clears: string[][];
    /** The pending mark at each write of records. */
    markedAtWrite: boolean[];
};

/** A {@link WatchedRecords}. */
export function watchedRecords(): WatchedRecords {
    const records: WatchedRecords = {
        pageReads: 0,
        writes: [],
        clears: [],
        markedAtWrite: [],
        page: (sourceId, after) => {
            records.pageReads += 1;
            return SOURCE_RECORDS.page(sourceId, after);
        },
        clear: (sourceId, paths) => {
            records.clears.push([...paths]);
            return SOURCE_RECORDS.clear(sourceId, paths);
        },
        remove: SOURCE_RECORDS.remove,
        writeArrived: SOURCE_RECORDS.writeArrived,
        write: (sourceId, files) => {
            records.writes.push([...files]);
            records.markedAtWrite.push(getSourceState(sourceId)._unsafeUnwrap()?.state.profilePending ?? false);
            return SOURCE_RECORDS.write(sourceId, files);
        },
    };
    return records;
}

/** The proof of a state write of a test that needs no proof: the write proves nothing. */
export const NO_PROOF = { provenItems: 0, changesBefore: 0, unprovenPlaces: null } as const;

/** Each record of a source, in the byte order of the paths. */
export function recordsOf(sourceId: string): StagedFileRecord[] {
    const records: StagedFileRecord[] = [];
    for (;;) {
        const page = listStagedFiles(sourceId, records.at(-1)?.path ?? null)._unsafeUnwrap();
        records.push(...page);
        if (page.length < STAGED_FILE_PAGE) return records;
    }
}

/** The record of one file of a source. */
export function recordOf(sourceId: string, path: string): StagedFileRecord | undefined {
    return recordsOf(sourceId).find((record) => record.path === path);
}

/** The rows of the profiles in memory, in place of the Postgres of the server. */
export type MemoryProfileRows = SourceProfileRows & { readonly states: Map<string, IndexRootProfileLifecycleStatus> };

/** A {@link MemoryProfileRows}. */
export function memoryProfileRows(): MemoryProfileRows {
    const states = new Map<string, IndexRootProfileLifecycleStatus>();
    return {
        states,
        status: (sourceId) => okAsync(states.get(sourceId) ?? null),
        ids: (after, limit) =>
            okAsync(
                [...states.keys()]
                    .sort()
                    .filter((id) => after === null || id > after)
                    .slice(0, limit),
            ),
        ensure: () => okAsync(undefined),
    };
}
