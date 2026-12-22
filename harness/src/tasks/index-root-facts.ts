/**
 * The free facts of an index root (index-root-data-profile spec): the scan of its staged files, their groups, and the
 * headers that the host reads, written as the profile of the index root with no model and no sandbox.
 *
 * Each described group of the earlier profile that still matches keeps its description. Each other group has
 * `described: false`. No recipe step names such a group, thus the absorb of the next profile gives its files as new,
 * and the model describes them.
 */

import { err, ok, ResultAsync, type Result } from "neverthrow";

import type { AgentSession, AuthContext, Identity } from "../auth/types.js";
import type { DataProfileGroup, DataProfileInputSignature, DataProfileRecipeStep, DataProfileResult } from "../contracts/data-profile.js";
import { detectSets } from "../input-scan/detect-sets.js";
import { readHeaders } from "../input-scan/enrich.js";
import { buildSetMenu, type SetMenu } from "../input-scan/menu.js";
import { MAX_LEFTOVER_READOUTS, readoutTargets } from "../input-scan/readout-budget.js";
import { scanInputTree } from "../input-scan/scan.js";
import type { DetectedSets } from "../input-scan/set-types.js";
import type { HeaderReadout } from "../input-scan/types.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Connectable, DbError } from "../lib/db-result.js";
import type { GateRefusal } from "../lib/hooks.js";
import type { Logger } from "../lib/logger.js";
import type { GroupAnnotationInput, MenuOperationInput } from "../schemas/data-profile-schemas.js";
import type { Querier } from "../state/db.js";
import { summarizeIndexRootFiles } from "../state/index-root-files.js";
import { completeEmptyIndexRootProfile, readIndexRootProfiles, updateIndexRootFacts, type IndexRootProfile } from "../state/index-root-profiles.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { ResolveProjectView } from "../workspace/project-view.js";
import { PROJECT_ROOT } from "../workspace/read-access.js";
import { absorbDescribed, type DescribedPart } from "./data-profile-absorb.js";
import { resolveProfileSubmission } from "./data-profile-resolve.js";
import { DATA_PROFILE_AGENT_ID } from "./data-profile.js";
import { heldIndexRoot } from "./index-root-profile.js";

const NO_DESCRIPTION_SUMMARY = "The files of this folder have no description yet. The groups give their paths, sizes, formats, and headers.";

export type IndexRootFactsDeps = {
    readonly logger?: Logger;
    readonly pool: Querier & Connectable;
    readonly workspaceFs: WorkspaceFilesystem;
    readonly resolveProjectView: ResolveProjectView;
};

export type IndexRootFactsParams = {
    /** Who the background work of the embedder acts for, and its auth. The view port reads them. */
    readonly identity: Identity;
    readonly auth: AuthContext;
    readonly indexRootId: string;
};

/**
 * What a refresh did:
 * - `updated`: the profile holds the facts of the files, and `undescribed` of its groups wait for a model.
 * - `running`: a profile runs, and the refresh changed nothing. The embedder refreshes again after it.
 * - `empty`: the index root has no staged file.
 */
export type IndexRootFacts = { readonly kind: "updated"; readonly undescribed: number } | { readonly kind: "running" } | { readonly kind: "empty" };

export type IndexRootFactsRefusal =
    | GateRefusal
    | { readonly kind: "store_failed"; readonly cause: DbError }
    /** The staged files did not read. */
    | { readonly kind: "scan_failed"; readonly cause: unknown };

/**
 * True when a profile with a model gives this index root more than its row holds: it has no row, its last profile
 * failed, or a group has no description. A row that runs needs nothing.
 */
export function indexRootNeedsProfile(row: Pick<IndexRootProfile, "status" | "result"> | undefined): boolean {
    if (row === undefined || row.status === "pending" || row.status === "failed") return true;
    return row.status === "completed" && undescribedGroups(row.result) > 0;
}

function undescribedGroups(result: DataProfileResult | null): number {
    return (result?.groups ?? []).filter((group) => group.described === false).length;
}

type Scanned = { readonly detected: DetectedSets; readonly menu: SetMenu };

/** The kept files of the scan that no described group holds and no earlier profile left out on purpose. */
function freshPaths({ detected }: Scanned, described: DescribedPart | null): Set<string> {
    const fresh = new Set<string>();
    for (const set of detected.sets) for (const member of set.members) fresh.add(member.path);
    for (const member of detected.leftoverMembers) fresh.add(member.path);
    for (const group of described?.resolution.groups ?? []) if (group.unclassified !== true) for (const path of group.memberPaths) fresh.delete(path);
    for (const path of described?.swept ?? []) fresh.delete(path);
    return fresh;
}

function undescribed(name: string): GroupAnnotationInput {
    return {
        name,
        memberRepresents: "a file with no description yet",
        description: "No description yet. The facts of this group come from a scan of its files.",
        role: "data",
        category: "other",
        categoryLabel: "not described",
    };
}

/** One operation for each listed set with a fresh member, and one for each of the first leftovers. The rest stays unclassified. */
function factOperations({ detected, menu }: Scanned, fresh: ReadonlySet<string>, nameOf: (path: string) => string): MenuOperationInput[] {
    const operations: MenuOperationInput[] = [];
    for (const set of menu.sets) {
        const paths = set.members.map((member) => member.path).filter((path) => fresh.has(path));
        if (paths.length === 0) continue;
        const group = undescribed(nameOf(set.pathTemplate));
        operations.push(paths.length === set.members.length ? { op: "use", setId: set.id, group } : { op: "group", paths, group });
    }
    const leftovers = detected.leftoverMembers
        .map((member) => member.path)
        .filter((path) => fresh.has(path))
        .sort((a, b) => a.localeCompare(b, "en"));
    for (const path of leftovers.slice(0, MAX_LEFTOVER_READOUTS)) operations.push({ op: "group", paths: [path], group: undescribed(nameOf(path)) });
    return operations;
}

/** The profile of a scan with no model: the described groups of `prior` that still match, and the facts of each other group. */
export function factsProfile(args: {
    readonly prior: DataProfileResult | null;
    readonly scanned: Scanned;
    /** The canonical root of the index root, which each scanned path starts with. */
    readonly root: string;
    readonly headers: ReadonlyMap<string, HeaderReadout>;
    readonly inputSignature: DataProfileInputSignature;
    readonly profiledAt: string;
}): DataProfileResult {
    const { prior, scanned, root, headers, inputSignature, profiledAt } = args;
    const { detected, menu } = scanned;
    const described = absorbDescribed(prior, detected, menu);
    const fresh = freshPaths(scanned, described);
    const nameOf = (path: string): string => (path.startsWith(`${root}/`) ? path.slice(root.length + 1) : path);
    const resolution = resolveProfileSubmission(
        {
            operations: [...(described?.operations ?? []), ...factOperations(scanned, fresh, nameOf)],
            analysisSummary: "",
            domain: "",
            organism: null,
        },
        detected,
        menu,
        { finalRound: true },
    );
    const groups = resolution.groups.map(({ memberPaths, ...group }): DataProfileGroup => {
        if (!memberPaths.some((path) => fresh.has(path))) return group;
        const header = memberPaths.map((path) => headers.get(path)).find((readout) => readout !== undefined && readout.unavailable === undefined);
        return { ...group, described: false, header: header === undefined ? undefined : { path: header.path, fields: header.fields } };
    });
    const swept = (described?.swept ?? []).filter((path) => !fresh.has(path));
    const sweep: DataProfileRecipeStep[] = swept.length === 0 ? [] : [{ op: "unclassified", templates: [], paths: swept, groupIds: ["unclassified"] }];
    const earlier: Pick<DataProfileResult, "summary"> = described?.prior ?? { summary: NO_DESCRIPTION_SUMMARY };
    return {
        ...earlier,
        groups,
        dimensions: [...(described?.resolution.dimensions ?? [])],
        partition: resolution.partition,
        recipe: [...(described?.resolution.recipe ?? []).filter((step) => step.op !== "unclassified"), ...sweep],
        inputSignature,
        profiledAt,
    };
}

/** Write the facts of the staged files of an index root as its profile. The embedder calls it after each stage that changed a file. */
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

    const rows = await readIndexRootProfiles(deps.pool, [indexRootId]);
    if (rows.isErr()) return storeFailed(rows.error);
    const row = rows.value[0];
    if (row?.status === "running") return ok({ kind: "running" });
    const summary = await summarizeIndexRootFiles(deps.pool, indexRootId);
    if (summary.isErr()) return storeFailed(summary.error);
    if (summary.value.count === 0) {
        const completed = await completeEmptyIndexRootProfile(deps.pool, indexRootId);
        if (completed.isErr()) return storeFailed(completed.error);
        return ok({ kind: completed.value ? "empty" : "running" });
    }

    const root = `${PROJECT_ROOT}/${indexRootId}`;
    const read = await ResultAsync.fromPromise(readFacts(deps.workspaceFs, session, root, row?.result ?? null), (cause) => cause);
    if (read.isErr()) {
        logger.warn("the staged files did not read for their facts", logger.errorFields(read.error));
        return err({ kind: "scan_failed", cause: read.error });
    }
    const { scanned, headers } = read.value;
    let undescribedCount = 0;
    // The row can change during the scan, thus the write takes the earlier profile from the row that it locks.
    const written = await updateIndexRootFacts(deps.pool, indexRootId, (prior) => {
        const facts = factsProfile({
            prior,
            scanned,
            root,
            headers,
            inputSignature: { count: summary.value.count, digest: summary.value.digest },
            profiledAt: new Date().toISOString(),
        });
        undescribedCount = undescribedGroups(facts);
        return facts;
    });
    if (written.isErr()) return storeFailed(written.error);
    return ok(written.value ? { kind: "updated", undescribed: undescribedCount } : { kind: "running" });
}

/** Scan the staged files, and read one header for each group that has no description. */
async function readFacts(
    fs: WorkspaceFilesystem,
    session: AgentSession,
    root: string,
    prior: DataProfileResult | null,
): Promise<{ readonly scanned: Scanned; readonly headers: ReadonlyMap<string, HeaderReadout> }> {
    const scan = await scanInputTree({ session, fs, root });
    const detected = detectSets(scan.files);
    const scanned = { detected, menu: buildSetMenu(detected, { truncated: scan.manifest.truncated }) };
    const fresh = freshPaths(scanned, absorbDescribed(prior, detected, scanned.menu));
    const targets = readoutTargets(detected).filter((target) => fresh.has(target.path));
    // With no lease, a container that only the sandbox decodes gets no header.
    const headers = await readHeaders({ targets, session, fs, mountRoot: root, emit: () => Promise.resolve() });
    return { scanned, headers };
}
