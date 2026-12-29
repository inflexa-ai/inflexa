/**
 * The free facts of an index root (index-root-data-profile spec): the scan of its files, their groups, and the
 * headers that the host reads, written as the profile of the index root with no model and no sandbox.
 *
 * Each item of the earlier profile that has a note and that still matches keeps its note. Each other item has no note, and
 * the replay of the next profile gives its files as new, thus the model describes them.
 */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession, AuthContext, Identity, RunSession } from "../auth/types.js";
import type { DataProfileResult } from "../contracts/data-profile.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { readHeaders } from "../input-scan/enrich.js";
import type { TreeListing } from "../input-scan/scan.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { Querier } from "../state/db.js";
import {
    completeEmptyIndexRootProfile,
    readFactsCover,
    readIndexRootProfiles,
    setIndexRootProtected,
    type IndexRootProfile,
} from "../state/index-root-profiles.js";
import { clearPausesOfWorks } from "../state/paused-work.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import { followKeys, replayReadoutTargets, type EarlierProfile, type ReplayScan } from "./data-profile-absorb.js";
import { DATA_PROFILE_AGENT_ID } from "./data-profile.js";
import { fileKeysOf, keyedFilesOf, syncIndexRootItems, type IndexRootSyncFailure, type KeyedFile } from "./index-root-items.js";
import type { LookPorts } from "./gone-files.js";
import { canonicalRootOf } from "./listed-items.js";
import { heldIndexRoot, revokeSessions, runSessionsOf } from "./index-root-profile.js";
import { namedColumns, readColumns } from "./profile-columns.js";
import { factsProfile, headersOfListing, scanFiles } from "./profile-facts.js";
import { readWordsOnFiles, saveProfileFacts } from "./profile-notes.js";

export type IndexRootFactsDeps = LookPorts & {
    readonly logger?: Logger;
    readonly pool: Querier & Connectable;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveProjectView: ResolveProjectView;
    readonly runAuthorizer: RunAuthorizer;
};

export type IndexRootFactsParams = {
    /** Who the background work of the embedder acts for, and its auth. The view port reads them. */
    readonly identity: Identity;
    readonly auth: AuthContext;
    readonly indexRootId: string;
};

/**
 * What a refresh did:
 * - `updated`: the profile holds the facts of the files, and `undescribed` of its items wait for a model.
 * - `running`: a profile runs or ended during the refresh, and the refresh changed nothing. The embedder refreshes again after it.
 * - `empty`: the index root has no file to describe.
 * - `absent`: the index root has no row, because the embedder made none ({@link ensureIndexRootRow}) or removed it.
 */
export type IndexRootFacts =
    | { readonly kind: "updated"; readonly undescribed: number }
    | { readonly kind: "running" }
    | { readonly kind: "empty" }
    | { readonly kind: "absent" };

export type IndexRootFactsRefusal = GateRefusal | IndexRootSyncFailure;

/**
 * True when a profile with a model gives this index root more than its row holds: it has no row, its last profile
 * failed, an item has no note, or its words wait for a rewrite. A row that runs needs nothing.
 */
export function indexRootNeedsProfile(row: Pick<IndexRootProfile, "status" | "result" | "wordsWait"> | undefined): boolean {
    if (row === undefined || row.status === "pending" || row.status === "failed") return true;
    return row.status === "completed" && (row.wordsWait || undescribedItems(row.result) > 0);
}

/** The count of the items that no agent described. The rest of an earlier profile is not one of them: the agent left it out. */
function undescribedItems(result: DataProfileResult | null): number {
    return (result?.items ?? []).filter((item) => item.note === null && item.target.kind !== "unclassified").length;
}

/** Write the items of an index root, and the facts of its files as its profile. The embedder calls it after each change of a file. */
export function refreshIndexRootFacts(deps: IndexRootFactsDeps, params: IndexRootFactsParams): ResultAsync<IndexRootFacts, IndexRootFactsRefusal> {
    return new ResultAsync(refresh(deps, params));
}

async function refresh(deps: IndexRootFactsDeps, params: IndexRootFactsParams): Promise<Result<IndexRootFacts, IndexRootFactsRefusal>> {
    const { identity, auth, indexRootId } = params;
    const logger = (deps.logger ?? createNoopLogger()).named("index-root-facts").with({ indexRootId });
    const storeFailed = (cause: DbError): Result<never, IndexRootFactsRefusal> => err({ kind: "store_failed", cause });
    const session: AgentSession = {
        identity,
        auth,
        scope: { kind: "index_root", indexRootId },
        provenance: { agentId: DATA_PROFILE_AGENT_ID, callPath: [DATA_PROFILE_AGENT_ID] },
    };
    const held = await heldIndexRoot(deps.resolveProjectView, session, indexRootId, logger);
    if (held.isErr()) return err(held.error);
    const ensured = await setIndexRootProtected(deps.pool, indexRootId, held.value.protected);
    if (ensured.isErr()) return storeFailed(ensured.error);

    const rows = await readIndexRootProfiles(deps.pool, [indexRootId]);
    if (rows.isErr()) return storeFailed(rows.error);
    const row = rows.value[0];
    if (row === undefined) return ok({ kind: "absent" });
    if (row.status === "running") return ok({ kind: "running" });
    const synced = await syncIndexRootItems({ ...deps, logger }, session, indexRootId);
    if (synced.isErr()) {
        // A removed index root has no row that its items can reference, and its host can refuse the listing.
        const now = await missed(deps, indexRootId);
        return now.isOk() && now.value.kind === "absent" ? now : err(synced.error);
    }
    const { described, summary, outputFolders } = synced.value;
    if (summary.count === 0) {
        const dead: RunSession[] = [];
        const completed = await withTransaction(deps.pool, "indexRootFacts.empty", (client) =>
            completeEmptyIndexRootProfile(client, indexRootId, { seen: row, keepsNotes: !summary.provesGone, outputFolders }).andThen((completion) => {
                const ended = completion.kind === "completed" && completion.deadWorkflowId !== null ? [completion.deadWorkflowId] : [];
                return runSessionsOf(ended)
                    .andTee((sessions) => dead.push(...sessions))
                    .andThen(() => clearPausesOfWorks(client, ended))
                    .map(() => completion.kind);
            }),
        );
        await revokeSessions(deps, dead, "data-profile-ended", logger);
        if (completed.isErr()) return storeFailed(completed.error);
        return completed.value === "completed" ? ok({ kind: "empty" }) : missed(deps, indexRootId);
    }

    const stored = row.result;
    const holdsFacts = await readFactsCover(deps.pool, indexRootId, { digest: summary.signature.digest, outputFolders });
    if (holdsFacts.isErr()) return storeFailed(holdsFacts.error);
    if (holdsFacts.value) return ok({ kind: "updated", undescribed: undescribedItems(stored) });

    const root = canonicalRootOf(indexRootId);
    const words = await readWordsOnFiles(deps.pool, indexRootId);
    if (words.isErr()) return storeFailed(words.error);
    const files = keyedFilesOf(indexRootId, described);
    const fileKeys = fileKeysOf(files);
    const prior: EarlierProfile = { result: stored === null ? null : followKeys(stored, fileKeys), words: words.value, groups: [], waiting: null };
    const read = await ResultAsync.fromPromise(readFacts(deps.workspaceFs, session, root, described, files, prior.result), (cause) => cause);
    if (read.isErr()) {
        logger.warn("the files did not read for their facts", logger.errorFields(read.error));
        return err({ kind: "scan_failed", cause: read.error });
    }
    const facts = factsProfile({
        prior,
        scanned: { ...read.value, fileKeys },
        root,
        inputSignature: summary.signature,
        profiledAt: new Date().toISOString(),
    });
    const undescribed = undescribedItems(facts.result);
    const written = await saveProfileFacts(
        {
            pool: deps.pool,
            readAccess: deps.workspaceFs.readAccess,
            indexRootId,
            session,
            holder: { seen: row, completeListing: !described.truncated, describesAll: undescribed === 0 },
            files,
            logger,
        },
        facts,
    );
    if (written.isErr()) return storeFailed(written.error);
    return written.value ? ok({ kind: "updated", undescribed }) : missed(deps, indexRootId);
}

/** What a refresh did that wrote nothing: a removal took the row, or another write came first. */
function missed({ pool }: IndexRootFactsDeps, indexRootId: string): ResultAsync<IndexRootFacts, IndexRootFactsRefusal> {
    return readIndexRootProfiles(pool, [indexRootId])
        .map(([row]): IndexRootFacts => ({ kind: row === undefined ? "absent" : "running" }))
        .mapErr((cause) => ({ kind: "store_failed", cause }));
}

/** Scan the listed files, and read their headers and the columns that the stored overview names. */
async function readFacts(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    root: string,
    listing: TreeListing,
    files: ReadonlyMap<string, KeyedFile>,
    prior: DataProfileResult | null,
): Promise<Omit<ReplayScan, "fileKeys">> {
    const { detected, menu } = await scanFiles({ session, fs, root }, listing);
    const columns = await readColumns({ fs, session, detected }, namedColumns(prior?.overview?.varies ?? []), (path) => files.get(path)?.version);
    const headers = await readHeaders({ targets: replayReadoutTargets(detected, prior), session, fs, mountRoot: root, emit: () => Promise.resolve() });
    return { detected, menu: { ...menu, headers: headersOfListing(headers, files) }, columns };
}
