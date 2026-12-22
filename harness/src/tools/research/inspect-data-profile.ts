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
 * When an index root of the view of the session holds a profile, the tool serves the rows of the index roots of the view
 * (`app/session-profiles.ts`), each one apart. An index root outside the view gives nothing, also when the caller names it.
 */

import { ok, type Result } from "neverthrow";
import type { Querier } from "../../state/db.js";
import { z } from "zod";

import { profileStaleReasons } from "../../app/profile-staleness.js";
import { readSessionProfiles, type ProfiledIndexRoot } from "../../app/session-profiles.js";
import type {
    DataProfileItem,
    DataProfileLifecycleStatus,
    DataProfileOverview,
    DataProfilePartition,
    DataProfileResult,
} from "../../contracts/data-profile.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { toAnalysisRootPath } from "../../workspace/paths.js";
import { PROJECT_ROOT, toIndexRootFilePath, type ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

/** Items of a page when the caller names no size. */
const DEFAULT_PAGE_SIZE = 20;

/** Ceiling on `pageSize` — a page is a context-window budget, not a dump. */
const MAX_PAGE_SIZE = 100;

/**
 * Whether the served profile can be trusted to describe the analysis's CURRENT inputs.
 * `"stale"` still carries the full profile — a stale profile is far better than none —
 * but says plainly why it may be wrong.
 */
type Freshness = "ready" | "stale";

type ProfileEnvelope = {
    readonly state: Freshness;
    /** Why the profile may not describe the current inputs. Present only when `state` is `"stale"`. */
    readonly staleReason?: string;
    readonly profiledAt: string;
};

type OverviewOutput = ProfileEnvelope & {
    readonly scope: "overview";
    /** `null`: no agent described the files yet, and the items hold the facts of the host. */
    readonly overview: DataProfileOverview | null;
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
    readonly items: readonly DataProfileItem[];
};

/**
 * No profile to serve — the honest lifecycle states, in the ok channel.
 *
 * Deliberately carries no staleness verdict. None of this variant's three
 * producers retains a comparand: an analysis that was never profiled and one
 * with no input files never had one, and `clearDataProfile` nulls
 * `seed_input_count` along with every other profile column, so a cleared row
 * keeps no record of what it once covered. Such a field could only ever be
 * constant here, and a constant field carries no information while implying
 * that it does. `FailedOutput` omits one for the same reason — see its note.
 */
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
 * A recorded failure with no profile to fall back on.
 *
 * Carries no staleness verdict, deliberately. Whether the failed attempt covered
 * the files the analysis holds NOW is not derivable here: this tool reads one
 * `cortex_analysis_state` row, the current input set is the embedder's knowledge,
 * and `seed_input_count` is the most recently seeded set rather than a
 * per-attempt snapshot (`upsertAnalysis` overwrites it). A field reporting that
 * verdict could only ever hold one value, which carries no information while
 * implying that it does — and the tool description, being the whole of what an
 * agent knows about this tool, must not advertise a distinction it cannot make.
 *
 * `failedAt` is reported instead: a fact the row actually holds, and one an agent
 * that knows when the input set last changed can act on.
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

/** The answer for one profile. `indexRoot` is present for the profile of an index root. */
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
function rootItem(item: DataProfileItem, rootPath: (path: string) => string): DataProfileItem {
    const { target, facts } = item;
    return {
        ...item,
        target: target.kind === "file" || target.kind === "dataset" ? { ...target, path: rootPath(target.path) } : target,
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

/**
 * Whether the served profile may not describe the current inputs, and every reason why.
 *
 * Every reason is one the ledger row states outright: the row has moved off `completed`
 * while an older result is still on it, because `tryRerun`/`tryRetry` preserve
 * `data_profile_result` precisely so a prior profile stays servable while the next
 * attempt runs or after it fails.
 *
 * A changed input set is deliberately NOT among them. Re-profiling is invoked by the
 * embedder that owns the input mutation — it knows the set changed at the moment it
 * changed — so a row still reading `completed` is a row nothing has superseded. Deriving
 * a verdict here would mean re-deciding, from one table row, a question already answered
 * by the party that watched it happen.
 */
function freshnessOf(row: LedgerRow): Omit<ProfileEnvelope, "profiledAt"> {
    const reasons = profileStaleReasons(row);
    return reasons.length > 0 ? { state: "stale", staleReason: reasons.join("; ") } : { state: "ready" };
}

/**
 * The qualification the `failed` message must carry. A bare `failed: <error>`
 * reads as a verdict on whatever files the agent is currently holding, and
 * `message` is what an agent quotes back to the user — so the limit of what this
 * row can establish belongs in the prose channel, not only in the field set.
 */
const FAILURE_SCOPE_NOTE =
    "This records an earlier attempt; this row cannot establish whether it covered the input files the analysis " +
    "holds now, so do not read it as a verdict on the current data. Compare failedAt against when the input set " +
    "last changed, and re-profile if they have moved apart.";

/** {@link FAILURE_SCOPE_NOTE} for the profile of an index root. A change of its files starts its next profile. */
const INDEX_ROOT_FAILURE_SCOPE_NOTE =
    "This records an earlier attempt; this row cannot establish whether it covered the files the index root holds now, " +
    "so do not read it as a verdict on the current data. The next change of the files of the index root profiles it again.";

/** A ledger row of a profile: of the analysis, or of a source. */
type LedgerRow = {
    readonly status: DataProfileLifecycleStatus;
    readonly error: string | null;
    readonly completedAt: string | null;
    readonly result: DataProfileResult | null;
};

/** What differs between the profile of the analysis and the profile of a source: the root of its paths, and the words of its states. */
type Subject = {
    readonly rootPath: (path: string) => string;
    readonly absent: string;
    readonly empty: string;
    readonly pending: string;
    readonly failed: (error: string | null) => string;
};

function analysisSubject(analysisId: string): Subject {
    return {
        rootPath: (path) => toAnalysisRootPath(analysisId, path),
        absent: "No data profile exists for this analysis. It has not been profiled, or its input files were removed.",
        // A completed profile with no result is the empty-manifest path: there were no
        // input files to profile. "Absent" is the honest reading.
        empty: "Data profiling completed with no result — this analysis has no input files.",
        pending: "Data profiling is still running; no profile is available yet. Proceed without it or ask the user to wait.",
        failed: (error) => `Data profiling failed and no earlier profile exists: ${error ?? "no reason recorded"}. ${FAILURE_SCOPE_NOTE}`,
    };
}

/** The answer of the profiler of an index root before the first row of its index root exists. */
const INDEX_ROOT_NOT_PROFILED = "No data profile of this index root exists yet.";

function indexRootSubject(indexRootId: string): Subject {
    return {
        rootPath: (path) => toIndexRootFilePath(indexRootId, path),
        absent: INDEX_ROOT_NOT_PROFILED,
        empty: "The profile of this index root completed with no result — the index root has no files.",
        pending: "The profile of this index root is still running; no profile of it is available yet. Proceed without it or ask the user to wait.",
        failed: (error) =>
            `The profile of this index root failed and no earlier profile of it exists: ${error ?? "no reason recorded"}. ${INDEX_ROOT_FAILURE_SCOPE_NOTE}`,
    };
}

/** The answer for an indexRootId that names no index root with a profile row in the view. It does not say which, thus it tells nothing of another project. */
const NO_INDEX_ROOT_PROFILE =
    "No profile of this index root is readable here: the project of this session does not hold the index root, or the index root has no profile yet.";

type InspectInput = z.infer<typeof InspectDataProfileInputSchema>;

const InspectDataProfileInputSchema = z.object({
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
function withoutResult(row: LedgerRow, subject: Subject): AbsentOutput | PendingOutput | FailedOutput {
    if (row.status === "failed") return { state: "failed", error: row.error, failedAt: row.completedAt, message: subject.failed(row.error) };
    if (row.status === "completed") return { state: "absent", message: subject.empty };
    return { state: "pending", status: row.status, message: subject.pending };
}

function overviewFields(result: DataProfileResult, envelope: ProfileEnvelope, subject: Subject): Omit<OverviewOutput, "scope"> {
    return {
        ...envelope,
        overview: result.overview === null ? null : rootOverview(result.overview, subject.rootPath),
        itemCount: result.items.length,
        partition: result.partition,
    };
}

/** Serve one ledger row in the asked scope. */
function serveProfile(row: LedgerRow | null, input: InspectInput, subject: Subject): ProfileOutput {
    // `loadDataProfileStatus` collapses "no analysis row" and "profile cleared"
    // into the same null, on purpose — both mean "no profile" to a consumer.
    if (!row) return { state: "absent", message: subject.absent };

    const result = row.result;
    if (!result) return withoutResult(row, subject);

    const envelope: ProfileEnvelope = { ...freshnessOf(row), profiledAt: result.profiledAt };
    const scope = input.scope ?? "overview";

    if (scope === "overview") return { ...overviewFields(result, envelope, subject), scope: "overview" };

    const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = input.page ?? 1;
    const total = result.items.length;
    const start = (page - 1) * pageSize;
    const items = result.items.slice(start, start + pageSize).map((item) => rootItem(item, subject.rootPath));
    return { ...envelope, scope: "items", page, pageSize, total, hasMore: start + items.length < total, items };
}

function tagOf(indexRoot: ProfiledIndexRoot): IndexRootTag {
    return { indexRootId: indexRoot.indexRootId, name: indexRoot.name };
}

/** Serve the profile of one index root, whose result the read gave when it holds one. */
function serveIndexRoot(indexRoot: ProfiledIndexRoot, input: InspectInput): ProfileOutput {
    if (indexRoot.hasResult && indexRoot.result === null) {
        throw new Error(`the read gave no result of the index root ${indexRoot.indexRootId}, which it serves`);
    }
    return { ...serveProfile(indexRoot, input, indexRootSubject(indexRoot.indexRootId)), indexRoot: tagOf(indexRoot) };
}

/** One index root of a list: its state and its file count, with no profile. */
function listedEntry(indexRoot: ProfiledIndexRoot): IndexRootEntry {
    if (!indexRoot.hasResult) return { indexRoot: tagOf(indexRoot), ...withoutResult(indexRoot, indexRootSubject(indexRoot.indexRootId)) };
    return {
        indexRoot: tagOf(indexRoot),
        ...freshnessOf(indexRoot),
        fileCount: indexRoot.fileCount,
        message: "Call inspect_data_profile with this indexRootId for the profile of this index root.",
    };
}

function overviewEntry(indexRoot: ProfiledIndexRoot): IndexRootEntry {
    if (indexRoot.result === null) return listedEntry(indexRoot);
    return {
        indexRoot: tagOf(indexRoot),
        ...overviewFields(indexRoot.result, { ...freshnessOf(indexRoot), profiledAt: indexRoot.result.profiledAt }, indexRootSubject(indexRoot.indexRootId)),
    };
}

/** Serve the rows of the index roots of the view: one entry for each index root on the overview, and one index root for the items. */
function serveIndexRoots(indexRoots: readonly ProfiledIndexRoot[], input: InspectInput): InspectDataProfileOutput {
    if (input.indexRootId !== undefined) {
        const [indexRoot] = indexRoots;
        return indexRoot === undefined ? { state: "absent", message: NO_INDEX_ROOT_PROFILE } : serveIndexRoot(indexRoot, input);
    }
    if (indexRoots.length === 0) return { state: "absent", message: INDEX_ROOT_NOT_PROFILED };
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
            "Read the data profile: the authoritative record of what the input data is — the study and its design, the organism, what varies with its values, " +
            "and each group, file, and dataset with its path, its columns, what it holds, and what can mislead a reader. " +
            "When the index roots of the project hold profiles, each index root has its own profile: the overview gives one entry for each index root, " +
            "with its `indexRootId` and its name, and `indexRootId` selects the profile of one index root, for its items. " +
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
            const profiles = unwrapOrThrow(
                await readSessionProfiles({ pool, viewOf: (session) => readAccess.view(session) }, ctx.session, {
                    fullResults,
                    indexRootId: input.indexRootId,
                }),
            );
            if (profiles.kind === "index_roots") return ok(serveIndexRoots(profiles.indexRoots, input));
            return ok(serveProfile(profiles.status, input, analysisSubject(profiles.analysisId)));
        },
    });
}
