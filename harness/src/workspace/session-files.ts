/**
 * The files that a session writes outside a step, and the host hook that keeps a copy of each.
 *
 * A step registers its files through `ArtifactRegistry`. A chat thread and a report session write files too: the
 * scripts and the derived files of `run_script`, and the files of `write_file` and `edit_file`. The run agent writes the
 * synthesis of its run. A host that keeps the files of an analysis elsewhere binds `syncSessionFile`, and each write
 * reaches it with its bytes. The call runs inside the durable step of the write, thus a step that runs again after a
 * crash calls the hook again with the same file.
 */

import { okAsync, type ResultAsync } from "neverthrow";

import { analysisScopeOf, type AgentSession } from "../auth/types.js";
import { deliverNotice, type NoticeFailure } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import type { FileKind } from "../contracts/file-notes.js";
import { inferArtifactType, type ArtifactType } from "../schemas/artifact-manifest.js";
import { upsertStepNotes } from "../state/file-notes.js";
import { upsertSessionOutput, type OutputOf } from "../state/outputs.js";
import { analysisOwnerOf } from "./item-owner.js";
import { fileFormatOf, delimitedColumnsOf } from "./table-columns.js";

/** What wrote the file: a thread, whose file can be anywhere in the tree of its analysis, or a run, for its synthesis. */
export type SessionFileOwner = { readonly kind: "thread"; readonly threadId: string } | { readonly kind: "run"; readonly runId: string };

export type SessionFileWrite = {
    /** The session of the tool call or of the run that wrote the file. */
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

function sessionItem({ path, size, hash, content }: SessionFileWrite, threadId: string): OutputOf<"thread"> {
    return {
        path,
        sizeBytes: size,
        format: fileFormatOf(path),
        columns: delimitedColumnsOf(path, content, false),
        origin: { by: "thread", threadId, hash },
    };
}

/**
 * The notice that each session write reaches: it writes the item of the file of a thread, then it calls the notice of the
 * host when one is bound. A failed item goes to the log, and the host still gets the file. A write never changes the item
 * of a file of a run: the run agent writes the item of its synthesis itself, because its turn fails without it.
 */
export function withSessionItems({ pool, logger }: SessionItemDeps, host: SyncSessionFile | undefined): SyncSessionFile {
    const log = logger.named("session-files");
    const tellHost: SyncSessionFile = (write) => (host === undefined ? okAsync(undefined) : host(write));
    return (write) => {
        if (write.owner.kind === "run") return tellHost(write);
        const owner = analysisOwnerOf(write.session.scope);
        return upsertSessionOutput(pool, owner, sessionItem(write, write.owner.threadId))
            .orElse((error) => {
                log.error("the item of a session file did not land", { analysisId: owner.analysisId, path: write.path, ...log.errorFields(error.cause) });
                return okAsync(undefined);
            })
            .andThen(() => tellHost(write));
    };
}

/** Files of one session, and the line that a person reads for each of them. */
export type SessionFileNames = { readonly session: AgentSession; readonly paths: readonly string[]; readonly title: string };

/** A notice: a failure is logged, and the files keep their file names. */
export type NameSessionFiles = (names: SessionFileNames) => ResultAsync<void, NoticeFailure>;

const KIND_OF_TYPE: Readonly<Record<ArtifactType, FileKind>> = {
    script: "code",
    notebook: "code",
    figure: "figure",
    output: "result-table",
    log: "other",
};

/** Keeps the names in the notes of the files, where a list of an app and the search find them. */
export function createNameSessionFiles({ pool, logger }: SessionItemDeps): NameSessionFiles {
    const log = logger.named("session-files");
    return ({ session, paths, title }) => {
        const owner = analysisOwnerOf(session.scope);
        const writes = [...new Set(paths)].map((path) => ({
            note: { target: "item", path, note: { title, description: title, kind: KIND_OF_TYPE[inferArtifactType(path)] } } as const,
            embedding: null,
            textDigest: null,
        }));
        return upsertStepNotes(pool, owner, writes)
            .map(() => undefined)
            .orElse((error) => {
                log.error("the names of the files of a script did not land", { analysisId: owner.analysisId, ...log.errorFields(error.cause) });
                return okAsync(undefined);
            });
    };
}

/** Give the names of the files of one script to their store. An unbound store does nothing. */
export async function nameWrittenFiles(name: NameSessionFiles | undefined, logger: Logger, names: SessionFileNames): Promise<void> {
    if (name === undefined || names.paths.length === 0) return;
    await deliverNotice(logger.with({ analysisId: analysisScopeOf(names.session.scope).analysisId }), "nameSessionFiles", name(names));
}

/** Give one landed write to the hook of the host. An unbound hook does nothing. */
export async function syncWrittenFile(sync: SyncSessionFile | undefined, logger: Logger, write: SessionFileWrite): Promise<void> {
    if (sync === undefined) return;
    await deliverNotice(logger.with({ analysisId: analysisScopeOf(write.session.scope).analysisId, path: write.path }), "syncSessionFile", sync(write));
}
