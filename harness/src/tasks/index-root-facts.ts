/**
 * The free facts of an index root (index-root-data-profile spec): the scan of its files, their groups, and the
 * headers that the host reads, written as the profile of the index root with no model and no sandbox.
 *
 * Each item of the earlier profile that has a note and that still matches keeps its note. Each other item has no note, and
 * the replay of the next profile gives its files as new, thus the model describes them.
 */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession, AuthContext, Identity, RunSession } from "../auth/types.js";
import type { DataProfileInputSignature, DataProfileItem, DataProfileResult } from "../contracts/data-profile.js";
import type { GroupMembers } from "../contracts/file-notes.js";
import type { RunAuthorizer } from "../execution/run-authorizer.js";
import { detectSets } from "../input-scan/detect-sets.js";
import { readHeaders } from "../input-scan/enrich.js";
import { buildSetMenu } from "../input-scan/menu.js";
import { MAX_LEFTOVER_READOUTS } from "../input-scan/readout-budget.js";
import { scanListing, type TreeListing } from "../input-scan/scan.js";
import { createNoopLogger } from "../lib/console-logger.js";
import { withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import type { GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import { MAX_STORED_PATHS, scanMembers, UNCLASSIFIED_ID, type NotedTarget } from "../notes/note-targets.js";
import type { Querier } from "../state/db.js";
import {
    completeEmptyIndexRootProfile,
    readIndexRootProfiles,
    setIndexRootProtected,
    updateIndexRootFacts,
    type IndexRootProfile,
} from "../state/index-root-profiles.js";
import { clearPausesOfWorks } from "../state/paused-work.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import { followKeys, replayProfile, replayReadoutTargets, type EarlierProfile, type ProfileReplay, type ReplayScan } from "./data-profile-absorb.js";
import { resolveProfile } from "./data-profile-resolve.js";
import { DATA_PROFILE_AGENT_ID } from "./data-profile.js";
import { fileKeysOf, keyedFilesOf, syncIndexRootItems, type IndexRootSyncFailure } from "./index-root-items.js";
import { canonicalRootOf } from "./listed-items.js";
import { heldIndexRoot, revokeSessions, runSessionsOf } from "./index-root-profile.js";
import { namedColumns, readColumns } from "./profile-columns.js";
import { readWordsOnFiles } from "./profile-notes.js";

export type IndexRootFactsDeps = {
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
 */
export type IndexRootFacts = { readonly kind: "updated"; readonly undescribed: number } | { readonly kind: "running" } | { readonly kind: "empty" };

export type IndexRootFactsRefusal = GateRefusal | IndexRootSyncFailure;

/**
 * True when a profile with a model gives this index root more than its row holds: it has no row, its last profile
 * failed, an item has no note, or its words wait for a rewrite. A row that runs needs nothing.
 */
export function indexRootNeedsProfile(row: Pick<IndexRootProfile, "status" | "result" | "wordsWait"> | undefined): boolean {
    if (row === undefined || row.status === "pending" || row.status === "failed") return true;
    return row.status === "completed" && (row.wordsWait || undescribedItems(row.result) > 0);
}

/** The items that no agent described. The rest of an earlier profile is not one of them: the agent left it out. */
function undescribedItems(result: DataProfileResult | null): number {
    return (result?.items ?? []).filter((item) => item.note === null && item.target.kind !== "unclassified").length;
}

/** The kept files of the scan that no stored note covers, and that no earlier profile left out. */
function freshPaths({ detected }: ReplayScan, described: ProfileReplay | null): Set<string> {
    const fresh = new Set(scanMembers(detected).keys());
    for (const path of described?.leftOut ?? []) fresh.delete(path);
    for (const [id, paths] of described?.resolution.memberPaths ?? []) if (id !== UNCLASSIFIED_ID) for (const path of paths) fresh.delete(path);
    return fresh;
}

/** One target with no note for each listed set with a fresh member, and one for each of the first leftovers. */
function factTargets({ detected, menu }: ReplayScan, fresh: ReadonlySet<string>, nameOf: (path: string) => string): NotedTarget[] {
    const sets = menu.sets.flatMap((set): NotedTarget[] => {
        const paths = set.members.map((member) => member.path).filter((path) => fresh.has(path));
        if (paths.length === 0) return [];
        const members: GroupMembers = paths.length === set.members.length ? { kind: "set", setId: set.id } : { kind: "paths", paths };
        return [{ target: { kind: "group", name: nameOf(set.pathTemplate), members: [members] }, note: null }];
    });
    const leftovers = detected.leftoverMembers
        .map((member) => member.path)
        .filter((path) => fresh.has(path))
        .sort((a, b) => a.localeCompare(b, "en"))
        .slice(0, MAX_LEFTOVER_READOUTS);
    return [...sets, ...leftovers.map((path): NotedTarget => ({ target: { kind: "file", path }, note: null }))];
}

/** A bounded form of an item with no note. Its paths serve a reader only, because no replay reads an item with no note. */
function boundedItem(item: DataProfileItem): DataProfileItem {
    if (item.note !== null || item.target.kind !== "group") return item;
    const members = item.target.members.map((part) => (part.kind === "paths" ? { ...part, paths: part.paths.slice(0, MAX_STORED_PATHS) } : part));
    return { ...item, target: { ...item.target, members } };
}

/** The profile of a scan with no model: the items of `prior` that still match keep their notes, and each other file has its facts. */
export function factsProfile(args: {
    /** Its result has the paths of now. */
    readonly prior: EarlierProfile;
    readonly scanned: ReplayScan;
    /** The canonical root of the index root, which each scanned path starts with. */
    readonly root: string;
    readonly inputSignature: DataProfileInputSignature;
    readonly profiledAt: string;
}): DataProfileResult {
    const { prior, scanned, root, inputSignature, profiledAt } = args;
    const described = replayProfile(prior, scanned);
    const fresh = freshPaths(scanned, described);
    const nameOf = (path: string): string => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);
    const resolution = resolveProfile(
        { entries: [...(described?.replayed.entries ?? []), ...factTargets(scanned, fresh, nameOf)], overview: described?.replayed.overview ?? null },
        { ...scanned, final: true, leftOut: described?.leftOut ?? new Set() },
    );
    // Only a file that an agent left out is in the stored rest. A fresh leftover past the bound of the facts must reach the agent as new.
    const items = resolution.items.map((item) =>
        item.target.kind === "unclassified"
            ? { ...item, target: { ...item.target, paths: item.target.paths.filter((path) => !fresh.has(path)) } }
            : boundedItem(item),
    );
    return { overview: resolution.overview, items, partition: resolution.partition, inputSignature, profiledAt };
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
    if (row?.status === "running") return ok({ kind: "running" });
    const synced = await syncIndexRootItems({ pool: deps.pool, workspaceFs: deps.workspaceFs, logger }, session, indexRootId);
    if (synced.isErr()) return err(synced.error);
    const { described, summary, outputFolders } = synced.value;
    if (summary.count === 0) {
        const dead: RunSession[] = [];
        const completed = await withTransaction(deps.pool, "indexRootFacts.empty", (client) =>
            completeEmptyIndexRootProfile(client, indexRootId, { keepsNotes: !summary.provesGone, outputFolders }).andThen((completion) => {
                const ended = completion.kind === "completed" && completion.deadWorkflowId !== null ? [completion.deadWorkflowId] : [];
                return runSessionsOf(ended)
                    .andTee((sessions) => dead.push(...sessions))
                    .andThen(() => clearPausesOfWorks(client, ended))
                    .map(() => completion.kind);
            }),
        );
        await revokeSessions(deps, dead, "data-profile-ended", logger);
        if (completed.isErr()) return storeFailed(completed.error);
        return ok({ kind: completed.value === "held" ? "running" : "empty" });
    }

    const root = canonicalRootOf(indexRootId);
    const words = await readWordsOnFiles(deps.pool, indexRootId);
    if (words.isErr()) return storeFailed(words.error);
    const fileKeys = fileKeysOf(keyedFilesOf(indexRootId, described));
    const stored = row?.result ?? null;
    const prior: EarlierProfile = { result: stored === null ? null : followKeys(stored, fileKeys), words: words.value, waiting: null };
    const read = await ResultAsync.fromPromise(readFacts(deps.workspaceFs, session, root, described, prior.result), (cause) => cause);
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
    const written = await updateIndexRootFacts(deps.pool, indexRootId, row, facts, !described.truncated);
    if (written.isErr()) return storeFailed(written.error);
    return ok(written.value ? { kind: "updated", undescribed: undescribedItems(facts) } : { kind: "running" });
}

/** Scan the listed files, and read their headers and the columns that the stored overview names. */
async function readFacts(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    root: string,
    listing: TreeListing,
    prior: DataProfileResult | null,
): Promise<Omit<ReplayScan, "fileKeys">> {
    const scan = await scanListing({ session, fs, root }, listing);
    const detected = detectSets(scan.files);
    const menu = buildSetMenu(detected, { truncated: scan.manifest.truncated });
    const columns = await readColumns({ fs, session, detected }, namedColumns(prior?.overview?.varies ?? []));
    const headers = await readHeaders({ targets: replayReadoutTargets(detected, prior), session, fs, mountRoot: root, emit: () => Promise.resolve() });
    return { detected, menu: { ...menu, headers }, columns };
}
