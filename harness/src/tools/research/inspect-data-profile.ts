/**
 * inspectDataProfile — read the analysis's data profile.
 *
 * Dependency-bearing: the database `Pool` is captured by the factory (see the
 * harness-durable-runtime spec). The analysis id is read from the request-scoped
 * `Session`, not an ambient request context — the same shape as `inspectRun`.
 *
 * **There is no data-profile file.** The profiler's `runs/data-profile/` scratch tree
 * is deleted when profiling completes; the profile's only durable home is the
 * `cortex_analysis_state` row this tool reads. That makes this the single authoritative
 * source for dataset facts — the identity fields, the resolved groups with their slots,
 * the dimensions with their observations, and the partition census — and it is why the
 * record is served in full rather than summarized: an agent that cannot pull a fact here
 * has no fallback but to re-derive it from the raw bytes.
 *
 * Bounded by construction. Like `inspect_run`, the member scope is explicitly paged and
 * always reports `total` and `hasMore`: an elided tail is a fact the model can see and
 * act on, never a silent truncation. The annotated-member count and the dataset's file
 * count are reported as two distinct figures, because a profile annotating eight members
 * of several thousand files is correct and a single number would read as a tiny dataset.
 *
 * Lifecycle states are data variants, not errors (the `defineTool` contract): a missing,
 * in-flight, failed, or stale profile is an ordinary, expected outcome the model must be
 * able to reason about, so each returns in the ok channel.
 *
 * Every path it serves is projected into the frame-independent `/{analysisId}/…`
 * form. The record stores a path relative to the analysis root, and a step agent
 * resolves a relative path against its own working directory — thus the stored
 * form names a file that does not exist in the frame of the caller. The same
 * projection guards the step briefing (`app/data-profile-orientation.ts`).
 *
 * When a source of the view of the session holds a profile, the tool serves the
 * `cortex_source_profiles` rows of the sources of the view instead (`app/session-profiles.ts`),
 * each source apart, with its paths in the `/project/{sourceId}/…` form. A source
 * outside the view gives nothing, also when the caller names it.
 */

import { ok, type Result } from "neverthrow";
import type { Querier } from "../../state/db.js";
import { z } from "zod";

import { profileCaveats, profileDatasetFileCount, profileFileRecords, profileGroups, profileStaleReasons } from "../../app/data-profile-view.js";
import { readSessionProfiles, type ProfiledIndexRoot } from "../../app/session-profiles.js";
import type { DataProfileLifecycleStatus } from "../../contracts/data-profile.js";
import { unwrapOrThrow } from "../../lib/result.js";
import type { DataProfileFile, DataProfileResult } from "../../state/index.js";
import { toAnalysisRootPath } from "../../workspace/paths.js";
import { PROJECT_ROOT, toIndexRootFilePath, type ReadAccess } from "../../workspace/read-access.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

/** Per-file records returned per page when the caller names none. */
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
    readonly summary: string;
    readonly domain?: string;
    readonly subtype?: string;
    readonly organism?: DataProfileResult["organism"];
    readonly tissue?: string | null;
    readonly cellType?: string | null;
    readonly condition?: string | null;
    readonly experimentalDesign?: string;
    /** Dataset-wide findings the agent wrote, from whichever field the snapshot carries them in. */
    readonly caveats?: string[];
    readonly accessions?: string[];
    /** How many member records `scope:"files"` would page through — NOT the dataset's size. */
    readonly describedFileCount: number;
    /**
     * How many files the dataset holds, or `null` when the snapshot cannot say (one
     * written before any structure record existed). Reported separately from
     * `describedFileCount` because a profile describing eight members of several thousand
     * files is correct under this capability, and a single count would read as a dataset
     * of eight files.
     */
    readonly datasetFileCount: number | null;
    /** How many groups `scope:"groups"` would return; `null` on a snapshot that carries no structure. */
    readonly groupCount: number | null;
    /** Present when the two counts differ — says where the rest of the dataset is described. */
    readonly structureNote?: string;
    /**
     * The census, on a snapshot resolved under the partition: kept files, per-group
     * counts, the unclassified sweep, and the quarantine with its reasons.
     */
    readonly partition?: DataProfileResult["partition"];
    readonly coverage?: DataProfileResult["coverage"];
};

/**
 * The dataset's structure. A snapshot carrying none reports `available: false` rather
 * than an empty list: "this profile predates the structure" and "this dataset has no
 * structure" are different facts, and only one of them is true.
 *
 * A snapshot written under the previous model is served through `kinds`/`axes`, labelled
 * — the structure exists, and an agent must not be told the dataset has none.
 */
type GroupsOutput = ProfileEnvelope & {
    readonly scope: "groups";
    readonly available: boolean;
    /** Authored under the previous model — `kinds`/`axes` rather than resolved groups. */
    readonly legacy?: boolean;
    readonly groups?: DataProfileResult["groups"];
    readonly dimensions?: DataProfileResult["dimensions"];
    readonly probes?: DataProfileResult["probes"];
    readonly partition?: DataProfileResult["partition"];
    readonly recipe?: DataProfileResult["recipe"];
    readonly kinds?: DataProfileResult["kinds"];
    readonly axes?: DataProfileResult["axes"];
    readonly coverage?: DataProfileResult["coverage"];
    readonly message?: string;
};

/**
 * The members the profile describes individually — annotated members on a resolved
 * snapshot, the notable-file records on an older one. Never the dataset: `datasetFileCount`
 * on the overview is what says how big that is.
 */
type FilesOutput = ProfileEnvelope & {
    readonly scope: "files";
    readonly page: number;
    readonly pageSize: number;
    /** Every member record the profile holds — not just this page. */
    readonly total: number;
    /** True when records remain past this page. Truncation is always stated, never silent. */
    readonly hasMore: boolean;
    /** How many files the dataset holds, so a page of 20 never reads as the whole of it. */
    readonly datasetFileCount: number | null;
    readonly files: DataProfileFile[];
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
type ProfileOutput = (OverviewOutput | GroupsOutput | FilesOutput | AbsentOutput | PendingOutput | FailedOutput) & { readonly indexRoot?: IndexRootTag };

/** A profiled index root past the bound of one overview: its file count, and how to read its profile. */
type ListedIndexRootOutput = Omit<ProfileEnvelope, "profiledAt"> & {
    readonly datasetFileCount: number | null;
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
    readonly scope: "overview" | "groups" | "files";
    readonly indexRoots: readonly IndexRootEntry[];
    readonly message?: string;
};

export type InspectDataProfileOutput = ProfileOutput | IndexRootsOutput;

/** The index roots whose full overview one answer gives. Each other index root gives its file count, and a call with its `indexRootId` gives its overview. */
export const MAX_OVERVIEW_INDEX_ROOTS = 8;
/** The index roots that one answer names at most, the same count that a sandbox mounts. The answer counts the others. */
export const MAX_LISTED_INDEX_ROOTS = 64;

/** Serve each per-file record with a path that resolves in the frame of the caller. */
function rootFilePaths(files: readonly DataProfileFile[], rootPath: (path: string) => string): DataProfileFile[] {
    return files.map((file) => ({ ...file, path: rootPath(file.path) }));
}

/**
 * Serve each group with a display pattern that resolves in the frame of the caller.
 *
 * A pattern is a path with varying segments, thus it takes the same projection as a file
 * path. Its placeholders survive it: the projection only re-roots the pattern.
 */
function rootGroupPatterns(groups: NonNullable<DataProfileResult["groups"]>, rootPath: (path: string) => string): NonNullable<DataProfileResult["groups"]> {
    return groups.map((group) => ({ ...group, displayPattern: rootPath(group.displayPattern) }));
}

function rootKindPatterns(kinds: NonNullable<DataProfileResult["kinds"]>, rootPath: (path: string) => string): NonNullable<DataProfileResult["kinds"]> {
    return kinds.map((kind) => ({ ...kind, pathPattern: rootPath(kind.pathPattern) }));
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
        .enum(["overview", "groups", "files"])
        .optional()
        .describe(
            "'overview' (default): dataset-level facts, the partition accounting, the annotated-member count, and the dataset file count. " +
                "'groups': the groups the dataset is made of, with their slots, and the dimensions that vary across it. " +
                "'files': paged records for the individually annotated members.",
        ),
    indexRootId: z
        .string()
        .min(1)
        .optional()
        .describe("The id of one index root of the project, as the overview names it: the answer is the profile of that index root only."),
    page: z.number().int().min(1).optional().describe("1-based page of member records. Only used when scope is 'files'. Default 1."),
    pageSize: z
        .number()
        .int()
        .min(1)
        .max(MAX_PAGE_SIZE)
        .optional()
        .describe(`Member records per page. Only used when scope is 'files'. Default ${DEFAULT_PAGE_SIZE}, max ${MAX_PAGE_SIZE}.`),
});

/** The answer for a row with no result to serve. A failure that left a prior result is served as `stale`, never here. */
function withoutResult(row: LedgerRow, subject: Subject): AbsentOutput | PendingOutput | FailedOutput {
    if (row.status === "failed") return { state: "failed", error: row.error, failedAt: row.completedAt, message: subject.failed(row.error) };
    if (row.status === "completed") return { state: "absent", message: subject.empty };
    return { state: "pending", status: row.status, message: subject.pending };
}

function overviewFields(result: DataProfileResult, envelope: ProfileEnvelope): Omit<OverviewOutput, "scope"> {
    const dataset = profileDatasetFileCount(result);
    const described = profileFileRecords(result).length;
    const structureNote =
        dataset === null
            ? "This profile predates the dataset-structure record, so only the individually described files are known; " +
              "list the workspace tree for the rest."
            : dataset !== described
              ? `${described} of ${dataset} files are described individually. Call scope:'groups' for what the rest are, ` +
                "and list the workspace tree for their paths."
              : undefined;
    return {
        ...envelope,
        summary: result.summary,
        domain: result.domain,
        subtype: result.subtype,
        organism: result.organism,
        tissue: result.tissue,
        cellType: result.cellType,
        condition: result.condition,
        experimentalDesign: result.experimentalDesign,
        caveats: profileCaveats(result),
        accessions: result.accessions,
        describedFileCount: described,
        datasetFileCount: dataset,
        // Presence, not truthiness: a completed profile over a tree the scan kept
        // nothing of carries `groups: []`, and "zero groups" is a finding — reading
        // it as "no structure record" would report the analysis unprofiled.
        groupCount: result.groups !== undefined || result.kinds !== undefined ? profileGroups(result).length : null,
        structureNote,
        partition: result.partition,
        coverage: result.coverage,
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

    if (scope === "overview") return { ...overviewFields(result, envelope), scope: "overview" };

    if (scope === "groups") {
        if (result.groups !== undefined) {
            return {
                ...envelope,
                scope: "groups",
                available: true,
                groups: rootGroupPatterns(result.groups, subject.rootPath),
                dimensions: result.dimensions,
                probes: result.probes,
                partition: result.partition,
                recipe: result.recipe,
            };
        }
        if (result.kinds === undefined) {
            return {
                ...envelope,
                scope: "groups",
                available: false,
                message:
                    "This profile was taken before the dataset-structure record existed, so it carries no groups. " +
                    "That is a fact about the profile, not about the dataset: use scope:'files' and the workspace " +
                    "listing tools, or re-profile the analysis.",
            };
        }
        // The structure exists; only its vocabulary is older. Serving it labelled beats
        // reporting the scope unavailable, which would tell an agent the dataset has no
        // structure when the row plainly holds some.
        return {
            ...envelope,
            scope: "groups",
            available: true,
            legacy: true,
            kinds: rootKindPatterns(result.kinds, subject.rootPath),
            axes: result.axes,
            coverage: result.coverage,
            message:
                "Authored under the previous model: these are kinds and axes, not resolved groups and dimensions. " +
                "Counts and patterns were the profiler's own claims rather than a computed partition, and there is no " +
                "unclassified sweep or quarantine accounting on a profile of that era.",
        };
    }

    const describedFiles = profileFileRecords(result);
    const pageSize = input.pageSize ?? DEFAULT_PAGE_SIZE;
    const page = input.page ?? 1;
    const total = describedFiles.length;
    const start = (page - 1) * pageSize;
    const files = describedFiles.slice(start, start + pageSize);

    return {
        ...envelope,
        scope: "files",
        page,
        pageSize,
        total,
        hasMore: start + files.length < total,
        datasetFileCount: profileDatasetFileCount(result),
        files: rootFilePaths(files, subject.rootPath),
    };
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
        datasetFileCount: indexRoot.fileCount,
        message: "Call inspect_data_profile with this indexRootId for the profile of this index root.",
    };
}

function overviewEntry(indexRoot: ProfiledIndexRoot): IndexRootEntry {
    if (indexRoot.result === null) return listedEntry(indexRoot);
    return { indexRoot: tagOf(indexRoot), ...overviewFields(indexRoot.result, { ...freshnessOf(indexRoot), profiledAt: indexRoot.result.profiledAt }) };
}

/** Serve the rows of the index roots of the view: one entry for each index root on the overview, and one index root for the groups and the files. */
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
        message: `Each index root has its own groups and files: call again with the indexRootId of one index root.${rest}`,
    };
}

export function createInspectDataProfileTool(pool: Querier, readAccess: Pick<ReadAccess, "view">): Tool<InspectInput, InspectDataProfileOutput> {
    return defineTool({
        id: "inspect_data_profile",
        concurrent: true,
        description:
            "Read the data profile: the authoritative record of what the input dataset is — the organism, the domain, the tissue, the condition, " +
            "the design, the caveats, the accessions, the groups of files, and the dimensions that vary across them. " +
            "When the index roots of the project hold profiles, each index root has its own profile: the overview gives one entry for each index root, " +
            "with its `indexRootId` and its name, and `indexRootId` selects the profile of one index root, for its groups and its files. " +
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
        // gives no detail. `page` acts only on the `files` scope, as in `execute`.
        describeCall: ({ scope, page }) => ((scope ?? "overview") === "files" ? `files (page ${page ?? 1})` : (scope ?? "overview")),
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
