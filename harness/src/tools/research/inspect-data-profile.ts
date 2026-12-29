/**
 * inspect_data_profile: read the stored profile of the data.
 *
 * No profile file exists: the scratch of the profiler goes when a profile completes, thus the ledger row that this tool
 * reads is the only record. The overview gives the words of the profiler and the accounting. The items come in pages,
 * and each page states its total, thus a cut is never silent.
 *
 * A missing, running, failed, or old profile is a normal result and not an error, because an agent must reason about it.
 *
 * A stored path is relative to the root of its owner, and a step agent resolves a relative path against its own working
 * directory. Thus each path takes its absolute form here, the same as in the orientation of a step.
 *
 * The tool serves the rows of the index roots of the view of the session (`app/session-profiles.ts`), each one apart. An
 * index root outside the view gives nothing, also when the caller names it.
 */

import { ok, type Result } from "neverthrow";
import type { Querier } from "../../state/db.js";
import { z } from "zod";

import { profileStaleReasons } from "../../app/profile-staleness.js";
import { readSessionProfiles, type ProfiledIndexRoot } from "../../app/session-profiles.js";
import type {
    DataProfileFileTarget,
    DataProfileItem,
    DataProfileLifecycleStatus,
    DataProfileOverview,
    DataProfilePartition,
    DataProfileResult,
    DataProfileTarget,
    WithheldReason,
} from "../../contracts/data-profile.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { PROJECT_ROOT, toIndexRootFilePath, type ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

/** Items of a page when the caller names no size. */
const DEFAULT_PAGE_SIZE = 20;

/** Ceiling on `pageSize` — a page is a context-window budget, not a dump. */
const MAX_PAGE_SIZE = 100;

/**
 * Whether the served profile can be trusted to describe the CURRENT files of its index root.
 * `"stale"` still carries the full profile — a stale profile is far better than none —
 * but says plainly why it may be wrong.
 */
type Freshness = "ready" | "stale";

type ProfileEnvelope = {
    readonly state: Freshness;
    /** Why the profile may not describe the current files. Present only when `state` is `"stale"`. */
    readonly staleReason?: string;
    readonly profiledAt: string;
};

type OverviewOutput = ProfileEnvelope & {
    readonly scope: "overview";
    /** `null`: no agent described the files yet, and the items hold the facts of the host. With `withheld`, the reader does not get it. */
    readonly overview: DataProfileOverview | null;
    readonly withheld?: WithheldReason;
    /** The items that `scope: "items"` pages through. An item can be a group of many files. */
    readonly itemCount: number;
    readonly partition: DataProfilePartition;
};

type ItemsOutput = ProfileEnvelope & {
    readonly scope: "items";
    readonly page: number;
    readonly pageSize: number;
    /** Each item of the profile, not only of this page. */
    readonly total: number;
    readonly hasMore: boolean;
    readonly items: readonly ShownItem[];
};

/** An item as an agent reads it: with no key of a file. `withheld`: why it has no note and no columns. */
type ShownItem = Omit<DataProfileItem, "target"> & {
    readonly withheld?: WithheldReason;
    readonly target: Exclude<DataProfileTarget, DataProfileFileTarget> | Omit<DataProfileFileTarget, "fileKey">;
};

/** No profile to serve — an honest state, in the ok channel. */
type AbsentOutput = {
    readonly state: "absent";
    readonly message: string;
};

type PendingOutput = {
    readonly state: "pending";
    readonly status: "pending" | "running";
    readonly message: string;
};

/**
 * A recorded failure with no profile to fall back on. The row cannot say if the failed attempt covered the files that the
 * index root holds now, thus the output gives the time of the failure and no verdict.
 */
type FailedOutput = {
    readonly state: "failed";
    readonly error: string | null;
    /** When the failure was recorded; `null` when the row holds no time. */
    readonly failedAt: string | null;
    readonly message: string;
};

/** The index root of an index root profile, as the view of the session names it. */
type IndexRootTag = { readonly indexRootId: string; readonly name: string };

/** The answer for one profile. `indexRoot` is absent when no profile is served. */
type ProfileOutput = (OverviewOutput | ItemsOutput | AbsentOutput | PendingOutput | FailedOutput) & { readonly indexRoot?: IndexRootTag };

/** A profiled index root past the bound of one overview: its file count, and how to read its profile. */
type ListedIndexRootOutput = Omit<ProfileEnvelope, "profiledAt"> & {
    readonly fileCount: number | null;
    readonly message: string;
};

type IndexRootEntry = { readonly indexRoot: IndexRootTag } & (
    | Omit<OverviewOutput, "scope">
    | ListedIndexRootOutput
    | AbsentOutput
    | PendingOutput
    | FailedOutput
);

/** The profiles of the index roots of the view, one entry for each index root with a profile row, in the order of the view. */
type IndexRootsOutput = {
    readonly state: "index_roots";
    readonly scope: "overview" | "items";
    readonly indexRoots: readonly IndexRootEntry[];
    readonly message?: string;
};

export type InspectDataProfileOutput = ProfileOutput | IndexRootsOutput;

/** The index roots whose full overview one answer gives. Each other index root gives its file count, and a call with its `indexRootId` gives its overview. */
export const MAX_OVERVIEW_INDEX_ROOTS = 8;
/** The index roots that one answer names at most, the same count that a sandbox mounts. The answer counts the others. */
export const MAX_LISTED_INDEX_ROOTS = 64;

/** An item with each path in the absolute form. The stored members of a group name templates for a later scan, thus they stay. */
function rootItem(item: DataProfileItem, withheld: WithheldReason | undefined, rootPath: (path: string) => string): ShownItem {
    const { target, facts } = item;
    return {
        ...item,
        withheld,
        target: target.kind === "group" || target.kind === "unclassified" ? target : { kind: target.kind, path: rootPath(target.path) },
        facts: {
            ...facts,
            pattern: facts.pattern.split(" | ").map(rootPath).join(" | "),
            header: facts.header === null ? null : { ...facts.header, path: rootPath(facts.header.path) },
        },
    };
}

function rootOverview(overview: DataProfileOverview, rootPath: (path: string) => string): DataProfileOverview {
    const varies = overview.varies.map((variation) => ({
        ...variation,
        seenIn: variation.seenIn.map((place) =>
            place.kind === "column" ? { ...place, path: rootPath(place.path) } : { ...place, template: rootPath(place.template) },
        ),
    }));
    return { ...overview, varies };
}

/** Whether the served profile may not describe the current files, with each reason that the ledger row states. */
function freshnessOf(row: LedgerRow): Omit<ProfileEnvelope, "profiledAt"> {
    const reasons = profileStaleReasons(row);
    return reasons.length > 0 ? { state: "stale", staleReason: reasons.join("; ") } : { state: "ready" };
}

/**
 * The qualification the `failed` message must carry. A bare `failed: <error>` reads as a verdict on the files that the agent
 * holds now, and `message` is what an agent quotes to the user.
 */
const FAILURE_SCOPE_NOTE =
    "This records an earlier attempt; this row cannot establish whether it covered the files the index root holds now, " +
    "so do not read it as a verdict on the current data. The next change of the files of the index root profiles it again.";

/** The part of a ledger row that the tool serves. */
type LedgerRow = {
    readonly status: DataProfileLifecycleStatus;
    readonly error: string | null;
    readonly completedAt: string | null;
    readonly result: DataProfileResult | null;
};

/** The answer when no index root of the view has a profile row. */
const NO_PROFILE = "No index root of this session has a data profile yet.";

/** The answer for an indexRootId that names no index root with a profile row in the view. It does not say which, thus it tells nothing of another project. */
const NO_INDEX_ROOT_PROFILE =
    "No profile of this index root is readable here: the project of this session does not hold the index root, or the index root has no profile yet.";

type InspectInput = z.infer<typeof InspectDataProfileInputSchema>;

export const InspectDataProfileInputSchema = z.object({
    scope: z
        .enum(["overview", "items"])
        .optional()
        .describe(
            "'overview' (default): the summary, the organism, what varies with its values, and the count of the files. " +
                "'items': each group, file, and dataset with its path, its facts, and its note, in pages.",
        ),
    indexRootId: z
        .string()
        .min(1)
        .optional()
        .describe("The id of one index root of the project, as the overview names it: the answer is the profile of that index root only."),
    page: z.number().int().min(1).optional().describe("1-based page of the items. Only used when scope is 'items'. Default 1."),
    pageSize: z
        .number()
        .int()
        .min(1)
        .max(MAX_PAGE_SIZE)
        .optional()
        .describe(`Items per page. Only used when scope is 'items'. Default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}.`),
});

/** The answer for a row with no result to serve. A failure that left a prior result is served as `stale`, never here. */
function withoutResult(row: LedgerRow): AbsentOutput | PendingOutput | FailedOutput {
    switch (row.status) {
        case "failed":
            return {
                state: "failed",
                error: row.error,
                failedAt: row.completedAt,
                message: `The profile of this index root failed and no earlier profile of it exists: ${row.error ?? "no reason recorded"}. ${FAILURE_SCOPE_NOTE}`,
            };
        case "completed":
            return { state: "absent", message: "The profile of this index root completed with no result — the index root has no files." };
        case "pending":
        case "running":
            return {
                state: "pending",
                status: row.status,
                message: "The profile of this index root is still running; no profile of it is available yet. Proceed without it or ask the user to wait.",
            };
        default: {
            const exhaustive: never = row.status;
            throw new Error(`unknown profile status: ${String(exhaustive)}`);
        }
    }
}

function rootPathOf(indexRootId: string): (path: string) => string {
    return (path) => toIndexRootFilePath(indexRootId, path);
}

function overviewFields(indexRoot: ProfiledIndexRoot, result: DataProfileResult): Omit<OverviewOutput, "scope"> {
    return {
        ...freshnessOf(indexRoot),
        profiledAt: result.profiledAt,
        overview: result.overview === null ? null : rootOverview(result.overview, rootPathOf(indexRoot.indexRootId)),
        withheld: indexRoot.withheld ?? undefined,
        itemCount: result.items.length,
        partition: result.partition,
    };
}

function tagOf(indexRoot: ProfiledIndexRoot): IndexRootTag {
    return { indexRootId: indexRoot.indexRootId, name: indexRoot.name };
}

/** Serve the profile of one index root, whose result the read gave when it holds one. */
function serveIndexRoot(indexRoot: ProfiledIndexRoot, input: InspectInput): ProfileOutput {
    const { result } = indexRoot;
    if (result === null) {
        if (indexRoot.hasResult) throw new Error(`the read gave no result of the index root ${indexRoot.indexRootId}, which it serves`);
        return { ...withoutResult(indexRoot), indexRoot: tagOf(indexRoot) };
    }
    if ((input.scope ?? "overview") === "overview") return { ...overviewFields(indexRoot, result), scope: "overview", indexRoot: tagOf(indexRoot) };

    const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = input.page ?? 1;
    const total = result.items.length;
    const start = (page - 1) * pageSize;
    const items = result.items
        .slice(start, start + pageSize)
        .map((item) => rootItem(item, indexRoot.withheldItems.get(item.id), rootPathOf(indexRoot.indexRootId)));
    return {
        ...freshnessOf(indexRoot),
        profiledAt: result.profiledAt,
        scope: "items",
        page,
        pageSize,
        total,
        hasMore: start + items.length < total,
        items,
        indexRoot: tagOf(indexRoot),
    };
}

/** One index root of a list: its state and its file count, with no profile. */
function listedEntry(indexRoot: ProfiledIndexRoot): IndexRootEntry {
    if (!indexRoot.hasResult) return { indexRoot: tagOf(indexRoot), ...withoutResult(indexRoot) };
    return {
        indexRoot: tagOf(indexRoot),
        ...freshnessOf(indexRoot),
        fileCount: indexRoot.fileCount,
        message: "Call inspect_data_profile with this indexRootId for the profile of this index root.",
    };
}

function overviewEntry(indexRoot: ProfiledIndexRoot): IndexRootEntry {
    if (indexRoot.result === null) return listedEntry(indexRoot);
    return { indexRoot: tagOf(indexRoot), ...overviewFields(indexRoot, indexRoot.result) };
}

/** Serve the rows of the index roots of the view: one entry for each index root on the overview, and one index root for the items. */
export function serveIndexRoots(indexRoots: readonly ProfiledIndexRoot[], input: InspectInput): InspectDataProfileOutput {
    if (input.indexRootId !== undefined) {
        const [indexRoot] = indexRoots;
        return indexRoot === undefined ? { state: "absent", message: NO_INDEX_ROOT_PROFILE } : serveIndexRoot(indexRoot, input);
    }
    if (indexRoots.length === 0) return { state: "absent", message: NO_PROFILE };
    const scope = input.scope ?? "overview";
    const shown = indexRoots.slice(0, MAX_LISTED_INDEX_ROOTS);
    const more = indexRoots.length - shown.length;
    const rest = more > 0 ? ` ${more} more index roots hold a profile: list ${PROJECT_ROOT} for their ids, and call again with the indexRootId of one.` : "";
    if (scope === "overview") return { state: "index_roots", scope, indexRoots: shown.map(overviewEntry), message: rest === "" ? undefined : rest.trim() };
    const profiled = indexRoots.filter((indexRoot) => indexRoot.hasResult);
    const only = profiled.length === 1 ? profiled[0] : indexRoots.length === 1 ? indexRoots[0] : undefined;
    if (only !== undefined) return serveIndexRoot(only, input);
    return {
        state: "index_roots",
        scope,
        indexRoots: shown.map(listedEntry),
        message: `Each index root has its own items: call again with the indexRootId of one index root.${rest}`,
    };
}

export function createInspectDataProfileTool(pool: Querier, readAccess: Pick<ReadAccess, "view">): Tool<InspectInput, InspectDataProfileOutput> {
    return defineTool({
        id: "inspect_data_profile",
        concurrent: true,
        description:
            "Read the data profile: the authoritative record of what the data is — the study and its design, the organism, what varies with its values, " +
            "and each group, file, and dataset with its path, its columns, what it holds, and what can mislead a reader. " +
            "When the index roots of the project hold profiles, each index root has its own profile: the overview gives one entry for each index root, " +
            "with its `indexRootId` and its name, and `indexRootId` selects the profile of one index root, for its items. " +
            '`withheld: "protected_files"` on an overview or an item says that a protected drive holds a file of it: it shows names and counts only. `not_listed` on an item says that the file is not in the drives of the project any more. Tell the person so when the answer needs what is not there. ' +
            "No data-profile file exists in the workspace, thus this tool is the only way to read it: do not derive these facts again from the raw files. " +
            "Call it when what you hold does not answer a question about the data; a step briefing already carries a projection of it. " +
            "The `state` of the result says whether a profile is ready, and its message says what to do when it is not",
        inputSchema: InspectDataProfileInputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        // `execute` defaults both fields internally, and the hook applies the same
        // defaults. Without them the ordinary call, which names no field at all,
        // gives no detail. `page` acts only on the `items` scope, as in `execute`.
        describeCall: ({ scope, page }) => (scope === "items" ? `items (page ${page ?? 1})` : "overview"),
        execute: async (input, ctx): Promise<Result<InspectDataProfileOutput, ToolError>> => {
            const fullResults = (input.scope ?? "overview") === "overview" && input.indexRootId === undefined ? MAX_OVERVIEW_INDEX_ROOTS : 1;
            const indexRoots = unwrapOrThrow(
                await readSessionProfiles({ pool, viewOf: (session) => readAccess.view(session) }, ctx.session, {
                    fullResults,
                    indexRootId: input.indexRootId,
                }),
            );
            return ok(serveIndexRoots(indexRoots, input));
        },
    });
}
