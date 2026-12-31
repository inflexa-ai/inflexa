import type { Result } from "neverthrow";
import { z } from "zod";

import { parseUnknownRecord } from "../../lib/unknown-containers.js";
import { type ReadOfCall, ReadOfCallSchema, type WorkspaceRead } from "../../provenance/workspace-reads.js";
import { readToolCallRecord, type ToolError, withCallRecordOnFailure, withToolCallRecord, type WithToolCallRecord } from "../define-tool.js";

/**
 * Takes a file whose content a call got. A second word about one version of a file replaces the first one. A word of the data reader
 * does not, because it has no part and no digest, and the digest can give the file its name.
 */
export type OnRead<R extends WorkspaceRead = WorkspaceRead> = (read: R) => void;

/** Runs a call, and gives its reads as its call record. A failure has them too, because its reason can name a part of a file, for example its columns. */
export async function recordingReads<T extends object, R extends WorkspaceRead = WorkspaceRead>(
    call: (onRead: OnRead<R>) => Promise<Result<T, ToolError>>,
): Promise<Result<T | WithToolCallRecord<T, { readonly reads: readonly R[] }>, ToolError>> {
    const reads = new Map<string, R>();
    const outcome = await call((read) => {
        const key = JSON.stringify([read.path, read.read?.version]);
        if (read.read?.part !== undefined || !reads.has(key)) reads.set(key, read);
    });
    if (reads.size === 0) return outcome;
    const record = { reads: [...reads.values()] };
    return outcome.map((value) => withToolCallRecord(value, record)).mapErr((failure) => withCallRecordOnFailure(failure, record));
}

const ReadsSchema = z.array(ReadOfCallSchema);

/** The reads in the call record of an ok value or of a failure. A record with no `reads` has none, and another form of them throws. */
export function readsOfCall(outcome: unknown): readonly ReadOfCall[] {
    const reads = parseUnknownRecord(readToolCallRecord(outcome))?.reads;
    return reads === undefined ? [] : ReadsSchema.parse(reads);
}
