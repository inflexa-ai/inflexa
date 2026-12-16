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
import { upsertSessionArtifact, type SessionFileOwner } from "../state/artifacts.js";
import type { Querier } from "../state/db.js";
import { IMPORTS_ROOT } from "./paths.js";

export type { SessionFileOwner } from "../state/artifacts.js";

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

/**
 * The notice that each session write reaches: it upserts the row of the file in the artifact ledger, with the owner of
 * the write, then it calls the notice of the host when one is bound. A failed upsert goes to the log and the host notice still
 * runs, because the ledger and the copy of the host are two independent records of one write. A copy under
 * {@link IMPORTS_ROOT} is an import that each thread of the analysis shares, not the output of one session, thus it gets
 * no row: a row would move to the thread of each later clone of the same commit, at one statement for each file.
 */
export function withSessionLedger(pool: Querier, logger: Logger, host: SyncSessionFile | undefined): SyncSessionFile {
    const log = logger.named("session-ledger");
    const notifyHost = (write: SessionFileWrite): ResultAsync<void, NoticeFailure> => (host === undefined ? okAsync(undefined) : host(write));
    return (write) => {
        if (write.path.startsWith(`${IMPORTS_ROOT}/`)) return notifyHost(write);
        const { analysisId } = analysisScopeOf(write.session.scope);
        return upsertSessionArtifact(pool, {
            analysisId,
            path: write.path,
            hash: write.hash,
            size: write.size,
            owner: write.owner,
        })
            .orElse((error) => {
                log.error("the ledger row of a session file did not land", {
                    analysisId,
                    path: write.path,
                    ...log.errorFields(error.cause),
                });
                return okAsync(undefined);
            })
            .andThen(() => notifyHost(write));
    };
}

/** Give one landed write to the hook of the host. An unbound hook does nothing. */
export async function syncWrittenFile(sync: SyncSessionFile | undefined, logger: Logger, write: SessionFileWrite): Promise<void> {
    if (sync === undefined) return;
    await deliverNotice(logger.with({ analysisId: analysisScopeOf(write.session.scope).analysisId, path: write.path }), "syncSessionFile", sync(write));
}
