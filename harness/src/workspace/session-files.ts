/**
 * The files that a session writes outside a run, and the host hook that keeps a copy of each.
 *
 * A run registers its step files through `ArtifactRegistry`. A chat thread and a report session write files too:
 * the scripts and the derived files of `run_script`, and the files of `write_file` and `edit_file`. A host that
 * keeps the files of an analysis elsewhere binds `syncSessionFile`, and each write reaches it with its bytes. The
 * call runs inside the tool step of the write, thus a step that runs again after a crash calls the hook again with
 * the same file.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { analysisScopeOf, type AgentSession } from "../auth/types.js";
import { deliverNotice, type NoticeFailure } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import { upsertSessionOutput, type OutputOf } from "../state/outputs.js";
import { analysisOwnerOf } from "./item-owner.js";
import { fileFormatOf, delimitedColumnsOf } from "./table-columns.js";

/** The thread that wrote a file outside a run. The file can be anywhere in the tree of its analysis. */
export type SessionFileOwner = { readonly kind: "thread"; readonly threadId: string };

export type SessionFileWrite = {
    /** The session of the tool call that wrote the file. */
    readonly session: AgentSession;
    readonly owner: SessionFileOwner;
    /** The analysis-relative path, and the hash and the size of the bytes. */
    readonly path: string;
    readonly hash: string;
    readonly size: number;
    /** The exact bytes that landed. */
    readonly content: Uint8Array;
};

/** A notice: a failure is logged, and the write stays done. */
export type SyncSessionFile = (write: SessionFileWrite) => ResultAsync<void, NoticeFailure>;

export type SessionItemDeps = { readonly pool: Querier; readonly logger: Logger };

function sessionItem({ path, size, hash, owner, content }: SessionFileWrite): OutputOf<"thread"> {
    return {
        path,
        sizeBytes: size,
        format: fileFormatOf(path),
        columns: delimitedColumnsOf(path, content, false),
        origin: { by: "thread", threadId: owner.threadId, hash },
    };
}

/**
 * The notice that each session write reaches: it writes the item of the file, then it calls the notice of the host when
 * one is bound. A failed item goes to the log, and the host still gets the file. A write never changes the item of a file
 * of a run.
 */
export function withSessionItems({ pool, logger }: SessionItemDeps, host: SyncSessionFile | undefined): SyncSessionFile {
    const log = logger.named("session-files");
    return (write) => {
        const owner = analysisOwnerOf(write.session.scope);
        return upsertSessionOutput(pool, owner, sessionItem(write))
            .orElse((error) => {
                log.error("the item of a session file did not land", { analysisId: owner.analysisId, path: write.path, ...log.errorFields(error.cause) });
                return okAsync(undefined);
            })
            .andThen((): ResultAsync<void, NoticeFailure> => (host === undefined ? okAsync(undefined) : host(write)));
    };
}

/** Give one landed write to the hook of the host. An unbound hook does nothing. */
export async function syncWrittenFile(sync: SyncSessionFile | undefined, logger: Logger, write: SessionFileWrite): Promise<void> {
    if (sync === undefined) return;
    await deliverNotice(logger.with({ analysisId: analysisScopeOf(write.session.scope).analysisId, path: write.path }), "syncSessionFile", sync(write));
}
