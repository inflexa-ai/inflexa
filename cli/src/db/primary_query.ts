import { err, ok, type Result } from "neverthrow";
import { z } from "zod";
// The data profile's synthetic run id, imported so the CLI never writes it: the harness authors the
// value where it stamps the frame, and a copy here would keep compiling through a rename there —
// silently returning the profile's rows to the run grouping as an unnamed run, which is the exact
// defect the exclusion below removes.
//
// Reached through the `contracts/` subpath rather than the package barrel on weight alone. This
// module is loaded by essentially every text command and costs ~5ms on its own, while the barrel
// evaluates the whole harness graph (~735ms measured) and the workflow that STAMPS this literal
// drags in DBOS and the profiler agent graph (~118ms) — a price no reader of the string should pay,
// least of all `inflexa usage`, which is documented as answering with the engine cold. `contracts/`
// is dependency-free by construction, so this import costs nothing measurable. The barrel re-exports
// the same constant; that export is the contract, this is the access path.
import { DATA_PROFILE_RUN_LITERAL } from "@inflexa-ai/harness/contracts/data-profile.js";
import type { StoreEcosystem, StoreFlightRow, StoreFlightStatus, TransferKind, TransferPhase, TransferRow, TransferStatus } from "../types/store.ts";
import type { DbError } from "./errors.ts";
import type { Anchor } from "../types/anchor.ts";
import type { Project, ProjectDownloads } from "../types/project.ts";
import type { Analysis, AnalysisId } from "../types/analysis.ts";
import type { PickerPin, RecentFile } from "../types/picker.ts";
import type { EvidencePin, EvidencePinKind } from "../types/evidence_pin.ts";
import type { FileKeyOwner, FileKeyRow } from "../types/file_key.ts";
import {
    SOURCE_KIND_NAMES,
    SOURCE_KINDS,
    SOURCE_RULES,
    type ItemOutcome,
    type ItemStateName,
    type Source,
    type SourceItem,
    type SourceKind,
    type SourceState,
} from "../types/source.ts";
import { parentPathOf, pathBound, pathFormOf, pathSeparator } from "../lib/paths.ts";
import { entryKey } from "../lib/source_entry.ts";
import { asStr256, type IdOrName, type Str256 } from "../lib/types.ts";
import { present } from "../lib/present.ts";
import { tryQuery } from "./util.ts";

/** A row of the columnar `anchors` table — one typed column per field (not a JSON blob), so identity and path stay filterable and joinable in SQL. */
type AnchorRow = {
    id: string;
    created_at: number;
    updated_at: number;
    cached_path: string;
    marker_written: number;
    last_seen: number;
};

function anchorFromRow(r: AnchorRow): Anchor {
    return {
        id: r.id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        cachedPath: r.cached_path,
        markerWritten: r.marker_written === 1,
        lastSeen: r.last_seen,
    };
}

const ANCHOR_COLS = "id, created_at, updated_at, cached_path, marker_written, last_seen";

/** Loads an anchor by its id (the marker UUID); `null` when there is no such row. */
export function getAnchor(id: string): Result<Anchor | null, DbError> {
    return tryQuery("getAnchor", (conn) => {
        const row = conn.query<AnchorRow, [string]>(`SELECT ${ANCHOR_COLS} FROM anchors WHERE id = ?`).get(id);
        return row ? anchorFromRow(row) : null;
    });
}

/** Every anchor row — the candidate set for the bounded path search during anchor reconciliation. */
export function listAnchors(): Result<Anchor[], DbError> {
    return tryQuery("listAnchors", (conn) => {
        const rows = conn.query<AnchorRow, []>(`SELECT ${ANCHOR_COLS} FROM anchors`).all();
        return rows.map(anchorFromRow);
    });
}

/** An anchor with its recorded path and the analyses that it holds. */
export type AnchorHome = {
    readonly anchorId: string;
    readonly path: string;
    readonly analyses: readonly Analysis[];
};

/** One analysis of an anchor, or one row with no analysis for an anchor that holds none. */
type AnchorHomeRow = { home_id: string; cached_path: string } & (AnalysisRow | NoRow<AnalysisRow>);

/**
 * The {@link AnchorHome} of each anchor of `anchorIds`, in the order of the ids, in one statement. An id with no row has
 * no entry, and a repeated id has one. An empty list sends no query.
 *
 * The `CROSS JOIN` fixes `json_each` as the outer loop, thus each id probes the primary key of `anchors`.
 */
export function listAnchorHomes(anchorIds: readonly string[]): Result<AnchorHome[], DbError> {
    return tryQuery("listAnchorHomes", (conn) => {
        const param = jsonIdsParam(anchorIds);
        if (param === null) return [];
        const rows = conn
            .query<AnchorHomeRow, [string]>(
                `SELECT n.id AS home_id, n.cached_path, ${ANALYSIS_COLS_QUALIFIED}
                 FROM json_each(?) j CROSS JOIN anchors n ON n.id = j.value
                 LEFT JOIN analyses ON analyses.anchor_id = n.id
                 ORDER BY j.key, analyses.id`,
            )
            .all(param);
        const homes = new Map<string, { anchorId: string; path: string; analyses: Analysis[] }>();
        for (const row of rows) {
            let home = homes.get(row.home_id);
            if (home === undefined) {
                home = { anchorId: row.home_id, path: row.cached_path, analyses: [] };
                homes.set(row.home_id, home);
            }
            if (row.id !== null) home.analyses.push(analysisFromRow(row));
        }
        return [...homes.values()];
    });
}

// --- Data model: projects ---

/** A row of the columnar `projects` table — one typed column per field. */
export type ProjectRow = {
    id: string;
    created_at: number;
    updated_at: number;
    name: string;
    description: string | null;
    tags: string;
    anchor_id: string | null;
};

/** The {@link Project} of a row of `projects`. The mutations read a project row in their own transaction, thus they share this map. */
export function projectFromRow(r: ProjectRow): Project {
    return {
        id: r.id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        // Trusted source: the name was validated through `str256`, or made by the name rule, before it was ever stored.
        name: asStr256(r.name),
        description: r.description,
        // tags are stored comma-joined; they hold no commas (comma-split on input), so the round-trip is lossless.
        tags: r.tags ? r.tags.split(",").filter(Boolean) : [],
        anchorId: r.anchor_id,
    };
}

/** The columns of {@link ProjectRow}, in the house order. */
export const PROJECT_COLS = "id, created_at, updated_at, name, description, tags, anchor_id";

/** A project with the count of the analyses grouped under it. */
export type ProjectWithCount = {
    project: Project;
    analysisCount: number;
};

/**
 * One page of the projects, newest first, each with its analysis count, plus the count of all projects. The
 * analysis count is a correlated subquery over `idx_analyses_project_activity`, thus one statement serves the page
 * with no query for each project. `id` breaks a tie of `created_at`, so the pages do not overlap.
 */
export function listProjectPage(page: { limit: number; offset: number }): Result<{ items: ProjectWithCount[]; total: number }, DbError> {
    return tryQuery("listProjectPage", (conn) => {
        const rows = conn
            .query<ProjectRow & { analysis_count: number }, [number, number]>(
                `SELECT ${PROJECT_COLS}, (SELECT COUNT(*) FROM analyses WHERE analyses.project_id = projects.id) AS analysis_count
                 FROM projects ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
            )
            .all(page.limit, page.offset);
        const total = conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM projects").get()?.n ?? 0;
        return { items: rows.map((r) => ({ project: projectFromRow(r), analysisCount: r.analysis_count })), total };
    });
}

/**
 * Resolve an id-or-name reference to a single project and its analysis count in ONE query: an exact `id` hit wins
 * over a `name` hit (both columns are unique), as in {@link findProjectByRef}. `null` when nothing matches. The
 * count is the subquery of {@link listProjectPage}. See CLAUDE.md → "Resolving an id-or-name reference".
 */
export function getProjectWithCount(ref: IdOrName): Result<ProjectWithCount | null, DbError> {
    return tryQuery("getProjectWithCount", (conn) => {
        const row = conn
            .query<ProjectRow & { analysis_count: number }, { $ref: string }>(
                `SELECT ${PROJECT_COLS}, (SELECT COUNT(*) FROM analyses WHERE analyses.project_id = projects.id) AS analysis_count
                 FROM projects WHERE id = $ref OR name = $ref ORDER BY (id = $ref) DESC LIMIT 1`,
            )
            .get({ $ref: ref });
        return row ? { project: projectFromRow(row), analysisCount: row.analysis_count } : null;
    });
}

/** The project whose home is the folder of `anchorId`, or `null` when that folder has no project. */
export function getProjectOfAnchor(anchorId: string): Result<Project | null, DbError> {
    return tryQuery("getProjectOfAnchor", (conn) => {
        const row = conn.query<ProjectRow, [string]>(`SELECT ${PROJECT_COLS} FROM projects WHERE anchor_id = ?`).get(anchorId);
        return row ? projectFromRow(row) : null;
    });
}

/**
 * The distinct cached paths of the folders of the analyses of a project, in one statement. An analysis whose
 * anchor row is gone gives no path. The `DISTINCT` is over the path, not the anchor: two anchors can hold one
 * cached path, and the caller `stat`s each folder once.
 */
export function listAnchorPathsOfProject(projectId: string): Result<string[], DbError> {
    return tryQuery("listAnchorPathsOfProject", (conn) => {
        // The statement selects `cached_path` by name, so the row shape below holds.
        const rows = conn
            .query<{ cached_path: string }, [string]>(
                "SELECT DISTINCT n.cached_path FROM analyses a JOIN anchors n ON n.id = a.anchor_id WHERE a.project_id = ?",
            )
            .all(projectId);
        return rows.map((r) => r.cached_path);
    });
}

/**
 * Resolve an id-or-name reference to a single project in ONE query: an exact `id` hit wins
 * over a `name` hit (both columns are unique). `null` when nothing matches. See CLAUDE.md →
 * "Resolving an id-or-name reference".
 */
export function findProjectByRef(ref: IdOrName): Result<Project | null, DbError> {
    return tryQuery("findProjectByRef", (conn) => {
        const row = conn
            .query<ProjectRow, { $ref: string }>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = $ref OR name = $ref ORDER BY (id = $ref) DESC LIMIT 1`)
            .get({ $ref: ref });
        return row ? projectFromRow(row) : null;
    });
}

/** The download settings of a project, or `null` when the project is gone. */
export function getProjectDownloads(projectId: string): Result<ProjectDownloads | null, DbError> {
    return tryQuery("getProjectDownloads", (conn) => {
        const row = conn
            .query<{ download_dir: string | null; copy_answer: number | null; anchor_id: string | null }, [string]>(
                "SELECT download_dir, copy_answer, anchor_id FROM projects WHERE id = ?",
            )
            .get(projectId);
        if (row === null) return null;
        return { downloadDir: row.download_dir, copyAnswer: row.copy_answer === null ? null : row.copy_answer === 1, homeAnchorId: row.anchor_id };
    });
}

// --- Data model: analyses ---

/** A row of the columnar `analyses` table — one typed column per field so it can be filtered, ordered, and joined directly in SQL. */
type AnalysisRow = {
    id: string;
    created_at: number;
    updated_at: number;
    name: string;
    slug: string;
    anchor_id: string;
    /** Never NULL: the triggers of migration 14 refuse a NULL project. */
    project_id: string;
};

function analysisFromRow(r: AnalysisRow): Analysis {
    return {
        id: r.id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        // Trusted source: the name was validated through `str256` before it was ever stored.
        name: asStr256(r.name),
        slug: r.slug,
        anchorId: r.anchor_id,
        projectId: r.project_id,
    };
}

const ANALYSIS_COLS = "id, created_at, updated_at, name, slug, anchor_id, project_id";

/**
 * Resolve an id-or-name reference to its candidate analyses in ONE query: an exact `id` hit
 * sorts first (ids are unique, so it is THE match), then `slug`/`name` hits most-recent-first.
 * Empty when nothing matches. The caller takes `[0]` as the resolved analysis and reads "more
 * than one row, none by id" as a name/slug collision (ambiguity). See CLAUDE.md → "Resolving
 * an id-or-name reference".
 */
export function findAnalysesByRef(ref: IdOrName): Result<Analysis[], DbError> {
    return tryQuery("findAnalysesByRef", (conn) => {
        const rows = conn
            .query<AnalysisRow, { $ref: string }>(
                `SELECT ${ANALYSIS_COLS} FROM analyses WHERE id = $ref OR slug = $ref OR name = $ref ORDER BY (id = $ref) DESC, created_at DESC`,
            )
            .all({ $ref: ref });
        return rows.map(analysisFromRow);
    });
}

// Derived from ANALYSIS_COLS (one source for the column list) and qualified+aliased because the
// joined `anchors` table shares column names (`id`, `created_at`, `updated_at`) — unqualified
// selection would be ambiguous.
const ANALYSIS_COLS_QUALIFIED = ANALYSIS_COLS.split(", ")
    .map((c) => `analyses.${c} AS ${c}`)
    .join(", ");

/** An {@link AnalysisRow} joined to its anchor's cached path — `null` when the anchor row is gone (a normal local-state desync). */
type AnalysisWithAnchorRow = AnalysisRow & { anchor_cached_path: string | null };

/**
 * The {@link findAnalysesByRef} candidate selection, each row joined to its anchor folder's
 * last-known path — the disambiguating fact an ambiguity listing shows (same-named analyses
 * usually differ by WHERE they live). LEFT JOIN because the anchor row may legitimately be
 * missing (the user owns both the DB file and the folders, and the two can desync); the path is
 * then `null` on the ok channel, never an error. Same id-first, newest-first ordering as the
 * unjoined resolver.
 */
export function findAnalysesByRefWithAnchor(ref: IdOrName): Result<{ analysis: Analysis; anchorPath: string | null }[], DbError> {
    return tryQuery("findAnalysesByRefWithAnchor", (conn) => {
        const rows = conn
            .query<AnalysisWithAnchorRow, { $ref: string }>(
                `SELECT ${ANALYSIS_COLS_QUALIFIED}, anchors.cached_path AS anchor_cached_path
                 FROM analyses LEFT JOIN anchors ON anchors.id = analyses.anchor_id
                 WHERE analyses.id = $ref OR analyses.slug = $ref OR analyses.name = $ref
                 ORDER BY (analyses.id = $ref) DESC, analyses.created_at DESC`,
            )
            .all({ $ref: ref });
        return rows.map((r) => ({ analysis: analysisFromRow(r), anchorPath: r.anchor_cached_path }));
    });
}

/** The id of every analysis. */
export function listAnalysisIds(): Result<string[], DbError> {
    return tryQuery("listAnalysisIds", (conn) =>
        conn
            .query<{ id: string }, []>("SELECT id FROM analyses")
            .all()
            .map((row) => row.id),
    );
}

/** Every analysis, newest first. */
export function listAnalyses(): Result<Analysis[], DbError> {
    return tryQuery("listAnalyses", (conn) => {
        const rows = conn.query<AnalysisRow, []>(`SELECT ${ANALYSIS_COLS} FROM analyses ORDER BY created_at DESC`).all();
        return rows.map(analysisFromRow);
    });
}

/** Analyses homed at an anchor, newest first. The home is unique-slug scoped, so this is also the slug-collision candidate set at creation. */
export function listAnalysesByAnchor(anchorId: string): Result<Analysis[], DbError> {
    return tryQuery("listAnalysesByAnchor", (conn) => {
        const rows = conn.query<AnalysisRow, [string]>(`SELECT ${ANALYSIS_COLS} FROM analyses WHERE anchor_id = ? ORDER BY created_at DESC`).all(anchorId);
        return rows.map(analysisFromRow);
    });
}

/** Analyses grouped under a project, newest first. */
export function listAnalysesByProject(projectId: string): Result<Analysis[], DbError> {
    return tryQuery("listAnalysesByProject", (conn) => {
        const rows = conn.query<AnalysisRow, [string]>(`SELECT ${ANALYSIS_COLS} FROM analyses WHERE project_id = ? ORDER BY created_at DESC`).all(projectId);
        return rows.map(analysisFromRow);
    });
}

/** The analysis with exactly this id, never a name or slug hit. `null` when the row is gone. */
export function getAnalysis(id: string): Result<Analysis | null, DbError> {
    return tryQuery("getAnalysis", (conn) => {
        const row = conn.query<AnalysisRow, [string]>(`SELECT ${ANALYSIS_COLS} FROM analyses WHERE id = ?`).get(id);
        return row ? analysisFromRow(row) : null;
    });
}

/** Whether the analysis still has its neutral name and waits for the name of its goal. `false` when the row is gone. */
export function isAnalysisNamePending(id: string): Result<boolean, DbError> {
    return tryQuery("isAnalysisNamePending", (conn) => {
        const row = conn.query<{ name_pending: number }, [string]>("SELECT name_pending FROM analyses WHERE id = ?").get(id);
        return row?.name_pending === 1;
    });
}

/** The order of the analysis page: `created` is the creation time, `activity` is the time of the newest activity. Both are newest first. */
export type AnalysisPageSort = "activity" | "created";

/** An analysis of the page with the cached path of its anchor and the time of its newest activity (epoch milliseconds). */
export type AnalysisPageItem = { analysis: Analysis; anchorPath: string | null; lastActivityAt: number };

/**
 * One page of the analyses, newest first, each with the cached path of its anchor and its `last_activity_at`,
 * plus the count of all analyses of the filter. `sort` picks the order: `created` orders by `created_at`, and
 * `activity` orders by `last_activity_at` through `idx_analyses_activity`. `projectId` narrows to one project.
 * The LEFT JOIN keeps an analysis whose anchor row is gone, with a `null` path. `id` breaks a tie of either
 * order, so the pages do not overlap. The column stays off {@link Analysis}: only the list reads it.
 */
export function listAnalysisPage(page: {
    projectId: string | null;
    sort: AnalysisPageSort;
    limit: number;
    offset: number;
}): Result<{ items: AnalysisPageItem[]; total: number }, DbError> {
    return tryQuery("listAnalysisPage", (conn) => {
        const where = page.projectId === null ? "" : "WHERE analyses.project_id = ?";
        const filter = page.projectId === null ? [] : [page.projectId];
        const orderColumn = page.sort === "activity" ? "analyses.last_activity_at" : "analyses.created_at";
        const rows = conn
            .query<AnalysisWithAnchorRow & { last_activity_at: number }, (string | number)[]>(
                `SELECT ${ANALYSIS_COLS_QUALIFIED}, analyses.last_activity_at AS last_activity_at, anchors.cached_path AS anchor_cached_path
                 FROM analyses LEFT JOIN anchors ON anchors.id = analyses.anchor_id ${where}
                 ORDER BY ${orderColumn} DESC, analyses.id DESC LIMIT ? OFFSET ?`,
            )
            .all(...filter, page.limit, page.offset);
        const total = conn.query<{ n: number }, string[]>(`SELECT COUNT(*) AS n FROM analyses ${where}`).get(...filter)?.n ?? 0;
        return {
            items: rows.map((r) => ({ analysis: analysisFromRow(r), anchorPath: r.anchor_cached_path, lastActivityAt: r.last_activity_at })),
            total,
        };
    });
}

// --- Data model: provenance ---

/** The stored PROV-JSON serialization of an analysis's provenance document; `null` when nothing has been recorded yet (treated as an empty document). */
export function getAnalysisProvenance(id: string): Result<string | null, DbError> {
    return tryQuery("getAnalysisProvenance", (conn) => {
        const row = conn.query<{ provenance: string | null }, [string]>("SELECT provenance FROM analyses WHERE id = ?").get(id);
        return row?.provenance ?? null;
    });
}

/**
 * Which document from before the log an analysis has. Each write of a document gives the row another `chainHash`. An old row can have a
 * document and no chain hash, thus only `isStored` says that there is a document.
 */
export type ProvenanceVersion = { readonly isStored: boolean; readonly chainHash: string | null };

/** The {@link ProvenanceVersion} of an analysis, or `null` when the database has no row of it. */
export function getProvenanceVersion(id: string): Result<ProvenanceVersion | null, DbError> {
    return tryQuery("getProvenanceVersion", (conn) => {
        // `typeof` reads only the type of the value. `IS NOT NULL` loads the document.
        const row = conn
            .query<{ is_stored: number; chain_hash: string | null }, [string]>(
                "SELECT typeof(provenance) <> 'null' AS is_stored, provenance_chain_hash AS chain_hash FROM analyses WHERE id = ?",
            )
            .get(id);
        return row && { isStored: row.is_stored === 1, chainHash: row.chain_hash };
    });
}

/** The integrity columns for an analysis's provenance. All are `null` when unsigned. */
export type AnalysisIntegrity = {
    provenance: string | null;
    prevChainHash: string | null;
    chainHash: string | null;
    signature: string | null;
};

/** Read provenance + integrity columns in one query — the verifier's single DB round-trip. */
export function getAnalysisIntegrity(id: string): Result<AnalysisIntegrity | null, DbError> {
    return tryQuery("getAnalysisIntegrity", (conn) => {
        const row = conn
            .query<
                {
                    provenance: string | null;
                    provenance_prev_chain_hash: string | null;
                    provenance_chain_hash: string | null;
                    provenance_signature: string | null;
                },
                [string]
            >("SELECT provenance, provenance_prev_chain_hash, provenance_chain_hash, provenance_signature FROM analyses WHERE id = ?")
            .get(id);
        if (!row) return null;
        return {
            provenance: row.provenance,
            prevChainHash: row.provenance_prev_chain_hash,
            chainHash: row.provenance_chain_hash,
            signature: row.provenance_signature,
        };
    });
}

// --- Data model: LLM usage ledger ---

/**
 * Per-quantity ledger totals over one group of calls.
 *
 * Each token quantity is absent when NO row in the group reported it — `SUM()` skips NULLs and
 * returns NULL for an all-absent group, and that NULL is carried through as an absent key rather than
 * flattened to `0`, so "the provider never reported cache reads" stays distinguishable from "the
 * provider reported zero cache reads". The five are breakdowns of one another (cache and reasoning
 * counts are details *of* the input and output counts), so nothing adds them together — consumption is
 * reported as an input figure and an output figure, never as one combined number.
 *
 * `calls` is how many ledger rows the group holds. It is what separates "no usage recorded" from
 * "calls recorded whose provider reported no figures", which the all-absent totals alone cannot say.
 */
export type LlmUsageTotals = {
    calls: number;
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
    reasoningTokens?: number;
};

/** One group of {@link LlmUsageTotals} keyed by the model that actually answered; `servedModelId` is `null` for calls whose endpoint reported no served model. */
export type LlmUsageByModel = {
    servedModelId: string | null;
    totals: LlmUsageTotals;
};

/** One group of {@link LlmUsageTotals} keyed by the agent that spent them — a sub-agent's calls group under its own id. */
export type LlmUsageByAgent = {
    agentId: string;
    totals: LlmUsageTotals;
};

/** One group of {@link LlmUsageTotals} keyed by the conversation thread the calls ran under — the chat-turn grain. */
export type LlmUsageBySession = {
    threadId: string;
    totals: LlmUsageTotals;
};

/** One group of {@link LlmUsageTotals} keyed by the run the calls ran under. */
export type LlmUsageByRun = {
    runId: string;
    totals: LlmUsageTotals;
};

/**
 * One group of {@link LlmUsageTotals} keyed by the step within ONE run. `stepId` is `null` for the
 * run's calls that ran outside any step (the plan/synthesis frames the run owns directly), which is an
 * absence of a step rather than a step named this.
 */
export type LlmUsageByStep = {
    stepId: string | null;
    totals: LlmUsageTotals;
};

/** An aggregate row of `llm_usage`. Every sum is nullable because SQLite's `SUM()` yields NULL over a group in which the quantity was never reported. */
type LlmUsageTotalsRow = {
    calls: number;
    input_tokens: number | null;
    output_tokens: number | null;
    cache_creation_input_tokens: number | null;
    cache_read_input_tokens: number | null;
    reasoning_tokens: number | null;
};

function llmUsageTotalsFromRow(r: LlmUsageTotalsRow): LlmUsageTotals {
    // Each quantity is written only when the sum is non-NULL, so an unreported one comes back as an
    // ABSENT key. `?? 0` here would be the exact defect the nullable columns exist to prevent.
    const totals: LlmUsageTotals = { calls: r.calls };
    if (r.input_tokens !== null) totals.inputTokens = r.input_tokens;
    if (r.output_tokens !== null) totals.outputTokens = r.output_tokens;
    if (r.cache_creation_input_tokens !== null) totals.cacheCreationInputTokens = r.cache_creation_input_tokens;
    if (r.cache_read_input_tokens !== null) totals.cacheReadInputTokens = r.cache_read_input_tokens;
    if (r.reasoning_tokens !== null) totals.reasoningTokens = r.reasoning_tokens;
    return totals;
}

/**
 * The totals of a bare aggregate over {@link LLM_USAGE_TOTAL_COLS}. A bare aggregate with no GROUP BY always
 * yields exactly one row (all-NULL sums over an empty set), thus the `null` branch cannot run. It gives the
 * totals of an empty set, which is what that row would have said.
 */
function llmUsageTotalsFromAggregate(row: LlmUsageTotalsRow | null): LlmUsageTotals {
    return row === null ? { calls: 0 } : llmUsageTotalsFromRow(row);
}

// Aliased to the underlying column names so one row type and one mapper serve the total and both
// breakdowns. Each quantity is summed on its own — there is deliberately no expression here that
// combines two of them.
const LLM_USAGE_TOTAL_COLS = `COUNT(*) AS calls,
     SUM(input_tokens) AS input_tokens,
     SUM(output_tokens) AS output_tokens,
     SUM(cache_creation_input_tokens) AS cache_creation_input_tokens,
     SUM(cache_read_input_tokens) AS cache_read_input_tokens,
     SUM(reasoning_tokens) AS reasoning_tokens`;

/**
 * The harness `Scope` discriminant that the ledger stores beside the workload id: an analysis, or the profile of a
 * source. Each value must stay equal to the `kind` of its variant in the `Scope` union of the harness, which is what
 * the recorder writes into the column.
 */
export type UsageScopeKind = "analysis" | "source";

// A per-analysis read has to name the variant it wants.
const ANALYSIS_SCOPE: UsageScopeKind = "analysis";

/**
 * The grain reads' row order: lexicographic over the quantities AS REPORTED, biggest first.
 *
 * There is deliberately no single magnitude to sort on. The cache counts are a breakdown OF
 * `input_tokens` and the reasoning count a breakdown OF `output_tokens`, so any expression combining
 * them would rank a group by a number that counts its cached prefix twice — the exact figure no
 * surface here is allowed to construct. Input leads because it is the quantity that dominates
 * consumption in practice: a group reporting 42.6k in and 40 out is a large consumer an output-led
 * sort would bury. The call count breaks the remaining ties so the order is total and stable.
 *
 * The aggregates are repeated rather than referenced by output alias: `input_tokens` names both a
 * table column and this query's alias for its sum, and spelling out `SUM(...)` leaves no room for that
 * ambiguity to be resolved the wrong way. SQLite sorts NULL below every value, so DESC puts a group
 * whose provider reported nothing last — which is where a group that measured nothing belongs.
 */
const LLM_USAGE_GRAIN_ORDER = "ORDER BY SUM(input_tokens) DESC, SUM(output_tokens) DESC, COUNT(*) DESC";

/**
 * What one analysis has consumed across every recorded call.
 *
 * Rows are matched by scope id alone, with no join to `analyses`, so an analysis the user has since
 * deleted still reports its spend and — equally — another analysis's rows can never leak into this
 * one. An analysis with no rows at all reads back as `calls: 0` with every quantity absent; that is a
 * legitimate answer, not a miss, which is why this returns totals rather than `T | null`.
 */
export function getAnalysisUsageTotals(analysisId: string): Result<LlmUsageTotals, DbError> {
    return tryQuery("getAnalysisUsageTotals", (conn) => {
        const row = conn
            .query<LlmUsageTotalsRow, [string, string]>(`SELECT ${LLM_USAGE_TOTAL_COLS} FROM llm_usage WHERE scope_kind = ? AND scope_id = ?`)
            .get(ANALYSIS_SCOPE, analysisId);
        return llmUsageTotalsFromAggregate(row);
    });
}

/**
 * The headline totals of SEVERAL ids of one scope kind in one round trip — what a list of analyses, or a page of
 * the sources of a project, needs, so it does not issue a query per row it draws. The kind keeps an analysis and a
 * source with the same id apart.
 *
 * Keyed by id rather than returned as a list of groups because the caller's access pattern is a lookup per
 * rendered row; a list would only be scanned back into one. The map is TOTAL over `ids`: an id with no ledger rows
 * is present with `calls: 0` and every quantity absent, so this answers exactly what one total per id would, and a
 * caller never has to decide whether a missing key means "nothing recorded" or "id not asked for". Duplicate ids
 * collapse, as a keyed answer must.
 *
 * An empty list short-circuits without touching the database — `IN ()` is a syntax error in SQLite,
 * and there is nothing to ask anyway.
 */
export function listUsageTotalsByScope(scopeKind: UsageScopeKind, ids: readonly string[]): Result<Map<string, LlmUsageTotals>, DbError> {
    return tryQuery("listUsageTotalsByScope", (conn) => {
        // Seeded before the query so the map is total over the input, not over the rows that came back.
        const totals = new Map<string, LlmUsageTotals>(ids.map((id) => [id, { calls: 0 }]));
        if (totals.size === 0) return totals;

        // One placeholder per DISTINCT id (the map already deduped), which keeps the bound-parameter
        // count at the smallest it can be. SQLite's ceiling is 32766 parameters — far above any list a
        // picker draws, and a caller handing over more would fail loudly rather than silently truncate.
        // TODO(robustness): chunk the ids if a caller ever legitimately needs more than that.
        const distinct = [...totals.keys()];
        const rows = conn
            .query<LlmUsageTotalsRow & { scope_id: string }, string[]>(
                `SELECT scope_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id IN (${distinct.map(() => "?").join(", ")})
                 GROUP BY scope_id`,
            )
            .all(scopeKind, ...distinct);
        for (const r of rows) totals.set(r.scope_id, llmUsageTotalsFromRow(r));
        return totals;
    });
}

/**
 * An analysis's consumption broken down by the model that actually served each call — the answer to
 * "which model spent this". Ordered by the served id for a stable report; SQLite sorts the NULL group
 * (calls whose endpoint reported no served model) first. Empty when the analysis has no rows.
 */
export function listAnalysisUsageByModel(analysisId: string): Result<LlmUsageByModel[], DbError> {
    return tryQuery("listAnalysisUsageByModel", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { served_model_id: string | null }, [string, string]>(
                `SELECT served_model_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ?
                 GROUP BY served_model_id ORDER BY served_model_id`,
            )
            .all(ANALYSIS_SCOPE, analysisId);
        return rows.map((r) => ({ servedModelId: r.served_model_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

/**
 * An analysis's consumption broken down by the agent that made each call — the answer to "which agent
 * spent this", with sub-agent loops appearing under their own ids. Ordered by agent id for a stable
 * report. Empty when the analysis has no rows.
 */
export function listAnalysisUsageByAgent(analysisId: string): Result<LlmUsageByAgent[], DbError> {
    return tryQuery("listAnalysisUsageByAgent", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { agent_id: string }, [string, string]>(
                `SELECT agent_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ?
                 GROUP BY agent_id ORDER BY agent_id`,
            )
            .all(ANALYSIS_SCOPE, analysisId);
        return rows.map((r) => ({ agentId: r.agent_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

// --- Data model: the ledger's where-it-ran grains ---
//
// Four reads that partition ONE analysis's rows by the frame each call ran in — chat turns under their
// session, run work under its run, the data profile under itself, and everything else under neither.
// The partition is closed by construction and the predicates below are what close it:
//
//   sessions      thread_id IS NOT NULL AND run_id IS NULL
//   runs          run_id IS NOT NULL AND run_id <> DATA_PROFILE_RUN_LITERAL
//   data profile  run_id = DATA_PROFILE_RUN_LITERAL
//   unattributed  thread_id IS NULL AND run_id IS NULL
//
// Every row satisfies exactly one, so the four summed per quantity equal the analysis headline and no
// call is counted twice. The recorder does not write both discriminators today (a chat turn carries a
// thread, a run frame carries a run), but a session read of "thread_id IS NOT NULL" alone would depend
// on that staying true forever; excluding run rows there makes the disjointness a property of THIS
// query rather than of the writer, and matches the rule the design pins — a call belongs to the frame
// it ran in, so a run launched from a chat reports under the run.
//
// The profile rides the same `run_id` column but is NOT a run: it has no `cortex_runs` row, no run
// listing shows it, and the sidebar has always drawn DATA PROFILE and RUNS as separate entities — only
// this one column conflates them, and left in the run grouping it produced a row a reader could not
// cross-reference against anything. Splitting it out here rather than relabelling it at each surface
// is what keeps "by run" meaning runs at every future call site.
//
// Each is constrained to one analysis, which is what keeps `idx_llm_usage_scope` the selective index:
// `thread_id`/`run_id`/`step_id` carry no index of their own, and the group-by then runs over one
// analysis's rows rather than the table. That is a deliberate trade (design "Risks"), not an oversight
// — an index nothing else reads would be cost without a reader.

/**
 * An analysis's consumption broken down by the conversation thread its chat turns ran under.
 *
 * A session's figures cover its OWN turns only: a run launched from that conversation reports under
 * the run, because attribution follows the frame the call ran in and a run-frame call has no thread to
 * sum under a session even in principle. Empty when the analysis has never had a chat turn recorded.
 */
export function listAnalysisUsageBySession(analysisId: string): Result<LlmUsageBySession[], DbError> {
    return tryQuery("listAnalysisUsageBySession", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { thread_id: string }, [string, string]>(
                `SELECT thread_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND thread_id IS NOT NULL AND run_id IS NULL
                 GROUP BY thread_id ${LLM_USAGE_GRAIN_ORDER}`,
            )
            .all(ANALYSIS_SCOPE, analysisId);
        return rows.map((r) => ({ threadId: r.thread_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

/**
 * An analysis's consumption broken down by the run its calls ran under — the answer to "which run
 * spent this". Rows carrying no run are excluded here and reported by the session and unattributed
 * reads instead. Empty when the analysis has never run one.
 *
 * The data profile is excluded too, and reported by {@link getAnalysisDataProfileUsageTotals}: it is
 * the one other thing the ledger's `run_id` column carries, and it is not a run.
 */
export function listAnalysisUsageByRun(analysisId: string): Result<LlmUsageByRun[], DbError> {
    return tryQuery("listAnalysisUsageByRun", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { run_id: string }, [string, string, string]>(
                `SELECT run_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND run_id IS NOT NULL AND run_id <> ?
                 GROUP BY run_id ${LLM_USAGE_GRAIN_ORDER}`,
            )
            .all(ANALYSIS_SCOPE, analysisId, DATA_PROFILE_RUN_LITERAL);
        return rows.map((r) => ({ runId: r.run_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

/**
 * ONE run's totals — what a run row shows beside its own status and timings, without the caller
 * pulling the whole run grouping to find a single row in it.
 *
 * Answers about the run id it is HANDED, with no data-profile exclusion: the exclusion belongs to the
 * read that enumerates runs, where a profile row is a row a reader cannot cross-reference. A caller
 * that names a frame is asking about that frame, and silently zeroing one id would be the more
 * surprising behaviour by far. {@link getAnalysisDataProfileUsageTotals} is the named way to ask for
 * the profile's; nothing stops this read answering the same question, it just does not advertise it.
 *
 * `analysisId` is what keeps the read on `idx_llm_usage_scope` — `run_id` carries no index of its own
 * — and, as everywhere else here, attribution is by scope rather than by a join. Always answers: a run
 * with no recorded calls reads back as `calls: 0` with every quantity absent.
 */
export function getRunUsageTotals(analysisId: string, runId: string): Result<LlmUsageTotals, DbError> {
    return tryQuery("getRunUsageTotals", (conn) => {
        const row = conn
            .query<LlmUsageTotalsRow, [string, string, string]>(
                `SELECT ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND run_id = ?`,
            )
            .get(ANALYSIS_SCOPE, analysisId, runId);
        return llmUsageTotalsFromAggregate(row);
    });
}

/**
 * ONE run's consumption broken down by step. Scoped to that run, so another run's steps cannot appear
 * even when both runs share a step id — plan step ids are slugs (`s2_align`), unique only within their
 * plan, so the run predicate is what makes a step id mean one thing here.
 *
 * `analysisId` is not redundant with `runId`: it is what keeps the read on the scope index rather than
 * scanning the whole ledger for an unindexed `run_id`, and it is the same guard the other reads use —
 * rows are attributed by scope, never by a join.
 *
 * Groups by step within ONE named run rather than over runs, so the data-profile exclusion does not
 * apply here — there is no list of runs for a profile row to appear in.
 */
export function listRunUsageByStep(analysisId: string, runId: string): Result<LlmUsageByStep[], DbError> {
    return tryQuery("listRunUsageByStep", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { step_id: string | null }, [string, string, string]>(
                `SELECT step_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND run_id = ?
                 GROUP BY step_id ${LLM_USAGE_GRAIN_ORDER}`,
            )
            .all(ANALYSIS_SCOPE, analysisId, runId);
        return rows.map((r) => ({ stepId: r.step_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

/**
 * What an analysis's DATA PROFILE consumed — the grain the profile's rows report under now that they
 * no longer appear among the runs.
 *
 * A grain rather than a group list: the ledger identifies the profile calls by a single synthetic run id
 * the harness stamps (`DATA_PROFILE_RUN_LITERAL`) rather than by anything the CLI mints, so the grain
 * sums each profile attempt of the analysis. Each attempt records under its own keys, thus a re-profile
 * adds its calls and never overwrites those of an earlier attempt or of another analysis.
 *
 * The profile carries no thread, so it belongs to no session and cannot be folded into one even in
 * principle — its figures have exactly one home, which is this read. Always answers, like
 * {@link getAnalysisUsageTotals}: an analysis that has never profiled reads back as `calls: 0` with
 * every quantity absent, which is a legitimate report rather than a miss.
 */
export function getAnalysisDataProfileUsageTotals(analysisId: string): Result<LlmUsageTotals, DbError> {
    return tryQuery("getAnalysisDataProfileUsageTotals", (conn) => {
        const row = conn
            .query<LlmUsageTotalsRow, [string, string, string]>(
                `SELECT ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND run_id = ?`,
            )
            .get(ANALYSIS_SCOPE, analysisId, DATA_PROFILE_RUN_LITERAL);
        return llmUsageTotalsFromAggregate(row);
    });
}

/**
 * What an analysis consumed in calls belonging to NEITHER a session nor a run — background and
 * boot-time work, which runs under an analysis scope carrying no frame of either kind.
 *
 * This is the last bucket that makes the breakdown close. Without it the session, run, and data-profile
 * figures need not reach the headline, and consumption present in a total but absent from every part
 * beneath it reads as a defect in the ledger; naming it is strictly better than hiding it. Like
 * {@link getAnalysisUsageTotals} it always answers — no such calls reads back as `calls: 0` with every
 * quantity absent, which is a legitimate report, not a miss.
 */
export function getAnalysisUnattributedUsageTotals(analysisId: string): Result<LlmUsageTotals, DbError> {
    return tryQuery("getAnalysisUnattributedUsageTotals", (conn) => {
        const row = conn
            .query<LlmUsageTotalsRow, [string, string]>(
                `SELECT ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND thread_id IS NULL AND run_id IS NULL`,
            )
            .get(ANALYSIS_SCOPE, analysisId);
        return llmUsageTotalsFromAggregate(row);
    });
}

// --- Data model: one conversation and the work it launched ---
//
// The reads below answer a DIFFERENT question from the session grain above, over the same column. All
// three match `thread_id = ?` and nothing else, so a run launched from that conversation is INCLUDED —
// the recorder stamps a run's calls with the thread that started them, which is what makes the fold
// possible at all.
//
//   session grain      thread_id = ? AND run_id IS NULL   the conversation's own turns
//   these reads        thread_id = ?                      the conversation and everything it launched
//
// The two are not a discrepancy to reconcile: they differ by the whole of a run, which in a real
// ledger was 11.1k input against 820.3k. The grain reads partition the analysis headline, so a session
// there must not absorb work that also reports under a run. These reads have no total to reconcile
// against and one question to answer — "what has this conversation cost" — where reporting the 11.1k
// moments after the user watched the 809.2k be spent would be wrong rather than conservative. Each
// surface says which reading it shows; the hazard was never that both exist, it is both being called
// "session usage" without saying so.

/**
 * ONE conversation's total consumption, the runs it launched INCLUDED.
 *
 * Deliberately not the same number as this thread's group in {@link listAnalysisUsageBySession}, which
 * covers the conversation's own turns ONLY so the grains still partition the analysis headline. The two
 * differ by the whole of every run the conversation started — a factor of 74 in the ledger this was
 * designed against (11.1k in / 2.9k out for the turns, 820.3k / 43.3k with the run folded in). Neither
 * is a bug; read the section note above before "fixing" one to match the other.
 *
 * Always answers: a thread with no recorded calls reads back as `calls: 0` with every quantity absent.
 */
export function getSessionUsageTotalsIncludingRuns(analysisId: string, threadId: string): Result<LlmUsageTotals, DbError> {
    return tryQuery("getSessionUsageTotalsIncludingRuns", (conn) => {
        const row = conn
            .query<LlmUsageTotalsRow, [string, string, string]>(
                `SELECT ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND thread_id = ?`,
            )
            .get(ANALYSIS_SCOPE, analysisId, threadId);
        return llmUsageTotalsFromAggregate(row);
    });
}

/**
 * ONE conversation's consumption broken down by the model that actually served each call, runs
 * included — {@link listAnalysisUsageByModel} narrowed from the analysis to a single thread.
 *
 * Scoped by analysis AND thread: the analysis predicate is what keeps the read on
 * `idx_llm_usage_scope` (`thread_id` carries no index), and a thread id is unique enough that the pair
 * is belt and braces rather than a correctness requirement — which is exactly why it costs nothing to
 * keep. Ordered by the served id, matching its analysis-wide twin so the two render identically at
 * different scopes; SQLite sorts the NULL group (calls whose endpoint reported no served model) first.
 * Empty when the thread has no rows.
 */
export function listSessionUsageByModel(analysisId: string, threadId: string): Result<LlmUsageByModel[], DbError> {
    return tryQuery("listSessionUsageByModel", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { served_model_id: string | null }, [string, string, string]>(
                `SELECT served_model_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND thread_id = ?
                 GROUP BY served_model_id ORDER BY served_model_id`,
            )
            .all(ANALYSIS_SCOPE, analysisId, threadId);
        return rows.map((r) => ({ servedModelId: r.served_model_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

/**
 * ONE conversation's consumption broken down by the agent that made each call, runs included — the
 * grouping that shows a run's sub-agent loops under their own ids rather than under the conversation
 * that started them. {@link listAnalysisUsageByAgent} narrowed from the analysis to a single thread,
 * ordered by agent id to match it. Empty when the thread has no rows.
 */
export function listSessionUsageByAgent(analysisId: string, threadId: string): Result<LlmUsageByAgent[], DbError> {
    return tryQuery("listSessionUsageByAgent", (conn) => {
        const rows = conn
            .query<LlmUsageTotalsRow & { agent_id: string }, [string, string, string]>(
                `SELECT agent_id, ${LLM_USAGE_TOTAL_COLS}
                 FROM llm_usage WHERE scope_kind = ? AND scope_id = ? AND thread_id = ?
                 GROUP BY agent_id ORDER BY agent_id`,
            )
            .all(ANALYSIS_SCOPE, analysisId, threadId);
        return rows.map((r) => ({ agentId: r.agent_id, totals: llmUsageTotalsFromRow(r) }));
    });
}

// --- Data model: the package-store transfers ---

/**
 * The columns of `transfers`, in the house order: identity, then core data. The table has no foreign
 * key, and the id IS the transfer kind — one row per kind.
 */
const TRANSFER_COLS = "id, created_at, updated_at, state, bytes_transferred, total_bytes, layers_completed, total_layers, digest, message, holder_pid, phase";

/**
 * A row of the columnar `transfers` table — one typed column per field, so a reader filters on the state in SQL.
 * The CHECK constraint of `id`, `state`, and `phase` names exactly the members of its union, thus SQLite refuses any other value.
 */
type TransferDbRow = {
    id: TransferKind;
    created_at: number;
    updated_at: number;
    state: TransferStatus;
    bytes_transferred: number;
    total_bytes: number | null;
    layers_completed: number;
    total_layers: number | null;
    digest: string | null;
    message: string | null;
    holder_pid: number | null;
    phase: TransferPhase | null;
};

function transferFromRow(r: TransferDbRow): TransferRow {
    return {
        id: r.id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        state: r.state,
        bytesTransferred: r.bytes_transferred,
        totalBytes: r.total_bytes,
        layersCompleted: r.layers_completed,
        totalLayers: r.total_layers,
        digest: r.digest,
        message: r.message,
        holderPid: r.holder_pid,
        phase: r.phase,
    };
}

/**
 * The transfer row of one kind, or `null` when no transfer of that kind ever ran on this machine.
 *
 * Absence rides the ok channel, never the error channel: an image or a store can arrive by a route
 * that wrote no row, and such a machine is completely usable. The read takes no lock — the database
 * runs in WAL mode, thus this never blocks the live child.
 */
export function getTransfer(kind: TransferKind): Result<TransferRow | null, DbError> {
    return tryQuery("getTransfer", (conn) => {
        const row = conn.query<TransferDbRow, [TransferKind]>(`SELECT ${TRANSFER_COLS} FROM transfers WHERE id = ?`).get(kind);
        return row ? transferFromRow(row) : null;
    });
}

/** Every transfer row, in the fixed kind order. A kind with no row is simply absent. */
export function listTransfers(): Result<TransferRow[], DbError> {
    return tryQuery("listTransfers", (conn) => {
        const rows = conn.query<TransferDbRow, []>(`SELECT ${TRANSFER_COLS} FROM transfers ORDER BY id`).all();
        return rows.map(transferFromRow);
    });
}

// --- Data model: the package-store acquisition flights ---

/** The columns of `package_store_flights`, in the house order: identity, then core data. The table has no foreign key. */
const STORE_FLIGHT_COLS = "id, created_at, updated_at, state, ecosystem, spelling, specifier, progress, message, holder_pid";

/**
 * A row of the columnar `package_store_flights` table — one typed column for each field, so a reader filters on the state in SQL.
 * The CHECK constraint of `state` and `ecosystem` names exactly the members of its union, thus SQLite refuses any other value.
 */
type StoreFlightDbRow = {
    id: string;
    created_at: number;
    updated_at: number;
    state: StoreFlightStatus;
    ecosystem: StoreEcosystem | null;
    spelling: string;
    specifier: string;
    progress: string | null;
    message: string | null;
    holder_pid: number;
};

function storeFlightFromRow(r: StoreFlightDbRow): StoreFlightRow {
    return {
        id: r.id,
        createdAt: r.created_at,
        updatedAt: r.updated_at,
        state: r.state,
        ecosystem: r.ecosystem,
        spelling: r.spelling,
        specifier: r.specifier,
        progress: r.progress,
        message: r.message,
        holderPid: r.holder_pid,
    };
}

/** One flight row, or `null` when no process owns a flight for that key. Absence rides the ok channel, because no flight is a normal state. */
export function getStoreFlight(id: string): Result<StoreFlightRow | null, DbError> {
    return tryQuery("getStoreFlight", (conn) => {
        const row = conn.query<StoreFlightDbRow, [string]>(`SELECT ${STORE_FLIGHT_COLS} FROM package_store_flights WHERE id = ?`).get(id);
        return row ? storeFlightFromRow(row) : null;
    });
}

/** One flight row joined to one subscription of it, so the whole readout comes from a single query. */
type StoreFlightWithSubscriberRow = StoreFlightDbRow & { analysis_id: string | null };

/**
 * Every flight row with the analyses subscribed to it, oldest flight first.
 *
 * ONE query with a LEFT JOIN, then a group in JS: the readout wants the two facts together, and a read
 * of each flight and then of its subscriptions would be a round trip for each row. A LEFT JOIN keeps a
 * flight whose only subscriber cancelled, which is exactly the state the owner is about to act on.
 *
 * A `null` analysis id is a subscription that belongs to no analysis — a plain `inflexa store add` in a
 * terminal — and it is dropped from the named set rather than reported as an unnamed analysis.
 */
export function listStoreFlights(): Result<{ flight: StoreFlightRow; analysisIds: readonly string[] }[], DbError> {
    return tryQuery("listStoreFlights", (conn) => {
        const rows = conn
            .query<StoreFlightWithSubscriberRow, []>(
                `SELECT ${STORE_FLIGHT_COLS.split(", ")
                    .map((c) => `f.${c} AS ${c}`)
                    .join(", ")}, s.analysis_id AS analysis_id
                 FROM package_store_flights f
                 LEFT JOIN package_store_flight_subscriptions s ON s.flight_id = f.id
                 ORDER BY f.created_at, s.analysis_id`,
            )
            .all();
        const grouped: { flight: StoreFlightRow; analysisIds: string[] }[] = [];
        const byId = new Map<string, { flight: StoreFlightRow; analysisIds: string[] }>();
        for (const row of rows) {
            let entry = byId.get(row.id);
            if (entry === undefined) {
                entry = { flight: storeFlightFromRow(row), analysisIds: [] };
                byId.set(row.id, entry);
                grouped.push(entry);
            }
            if (row.analysis_id !== null) entry.analysisIds.push(row.analysis_id);
        }
        return grouped;
    });
}

/**
 * Whether one subscriber still holds a subscription to a flight.
 *
 * A subscriber that waits on somebody else's flight asks this: a cancel removed its own subscription
 * while the flight goes on for another analysis, and only this answer separates that from the flight
 * ending. The two branches are one statement each, because SQLite compares a bound NULL with `=` as
 * unknown and the terminal subscription would never match.
 */
export function hasStoreFlightSubscriber(params: { flightId: string; analysisId: string | null }): Result<boolean, DbError> {
    return tryQuery("hasStoreFlightSubscriber", (conn) => {
        const row =
            params.analysisId === null
                ? conn
                      .query<{ n: number }, [string]>(
                          "SELECT COUNT(*) AS n FROM package_store_flight_subscriptions WHERE flight_id = ? AND analysis_id IS NULL",
                      )
                      .get(params.flightId)
                : conn
                      .query<{ n: number }, [string, string]>(
                          "SELECT COUNT(*) AS n FROM package_store_flight_subscriptions WHERE flight_id = ? AND analysis_id = ?",
                      )
                      .get(params.flightId, params.analysisId);
        return (row?.n ?? 0) > 0;
    });
}

// --- Data model: the pending set of `inflexa store add` ---

/** A row of the columnar `pending_store_adds` table. The CHECK constraint of `ecosystem` names exactly the members of its union. */
type PendingStoreAddDbRow = {
    id: string;
    created_at: number;
    spelling: string;
    specifier: string;
    ecosystem: StoreEcosystem | null;
    analysis_id: string | null;
};

/** One enqueued add of the pending set. */
export type PendingStoreAdd = {
    readonly id: string;
    readonly createdAt: number;
    /** The spelling of the request, verbatim — the installer ref and the render both need it. */
    readonly spelling: string;
    /** The exact-version specifier (`==<v>`), or an empty string for the newest. */
    readonly specifier: string;
    /** The ecosystem when the add named one, or `null` for a name the acquire run resolves. */
    readonly ecosystem: StoreEcosystem | null;
    /** The analysis whose farm the add extends after the commit, or `null` for a terminal add. */
    readonly analysisId: string | null;
};

/** Every pending add, oldest first. The flush claims through the mutation layer, and this is the read the surfaces use. */
export function listPendingStoreAdds(): Result<PendingStoreAdd[], DbError> {
    return tryQuery("listPendingStoreAdds", (conn) => {
        const rows = conn
            .query<PendingStoreAddDbRow, []>(
                "SELECT id, created_at, spelling, specifier, ecosystem, analysis_id FROM pending_store_adds ORDER BY created_at, id",
            )
            .all();
        return rows.map((r) => ({
            id: r.id,
            createdAt: r.created_at,
            spelling: r.spelling,
            specifier: r.specifier,
            ecosystem: r.ecosystem,
            analysisId: r.analysis_id,
        }));
    });
}

/**
 * The time of the migration that added the seen marks, in epoch milliseconds, or `null` when the baseline row is
 * gone: the table is on the machine of the user, who may have edited it.
 */
export function getRunSeenBaseline(): Result<number | null, DbError> {
    return tryQuery("getRunSeenBaseline", (conn) => {
        // The statement selects `since` by name, so the row shape below holds.
        const baseline = conn.query<{ since: number }, []>("SELECT since FROM run_seen_baseline LIMIT 1").get();
        return baseline?.since ?? null;
    });
}

/**
 * The ids of the list that have a seen mark, in one statement. An empty list sends no query. The ids ride as one
 * JSON array parameter, thus the list can pass SQLite's ceiling of 32766 bound parameters.
 */
export function listSeenRunIds(runIds: readonly string[]): Result<Set<string>, DbError> {
    return tryQuery("listSeenRunIds", (conn) => {
        const param = jsonIdsParam(runIds);
        if (param === null) return new Set<string>();
        // The statement selects `run_id` by name, so the row shape below holds.
        const rows = conn.query<{ run_id: string }, [string]>("SELECT m.run_id FROM run_seen_marks m JOIN json_each(?) j ON j.value = m.run_id").all(param);
        return new Set(rows.map((row) => row.run_id));
    });
}

/**
 * The name of each analysis of the list that has a row, as a map from the id to the name, in one statement.
 * An id with no row has no entry. An empty list sends no query. The ids ride as one JSON array parameter, thus
 * the list can pass SQLite's ceiling of 32766 bound parameters.
 */
export function listAnalysisNames(ids: readonly string[]): Result<Map<string, string>, DbError> {
    return tryQuery("listAnalysisNames", (conn) => {
        const param = jsonIdsParam(ids);
        if (param === null) return new Map<string, string>();
        // The statement selects `id` and `name` by name, so the row shape below holds.
        const rows = conn
            .query<
                {
                    id: string;
                    name: string;
                },
                [string]
            >("SELECT a.id, a.name FROM analyses a JOIN json_each(?) j ON j.value = a.id")
            .all(param);
        return new Map(rows.map((row) => [row.id, row.name]));
    });
}

/** The distinct ids of the list as one JSON array, the parameter of a `json_each(?)` join, or `null` for an empty list. */
function jsonIdsParam(ids: readonly string[]): string | null {
    const distinct = [...new Set(ids)];
    return distinct.length === 0 ? null : JSON.stringify(distinct);
}

// --- Data model: the pins and the recent files of the picker ---

/** A row of the columnar `picker_pins` table. */
type PickerPinRow = {
    id: string;
    created_at: number;
    updated_at: number;
    path: string;
    label: string | null;
    is_dir: number;
};

function pickerPinFromRow(r: PickerPinRow): PickerPin {
    return { id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, path: r.path, label: r.label, isDir: r.is_dir === 1 };
}

const PICKER_PIN_COLS = "id, created_at, updated_at, path, label, is_dir";

/**
 * One page of the pins, oldest first by `created_at`, plus the count of all pins. A pin is a fact of the machine,
 * thus the read has no scope. `id` breaks a tie, so the pages do not overlap.
 */
export function listPins(page: { limit: number; offset: number }): Result<{ items: PickerPin[]; total: number }, DbError> {
    return tryQuery("listPins", (conn) => {
        const rows = conn
            .query<PickerPinRow, [number, number]>(`SELECT ${PICKER_PIN_COLS} FROM picker_pins ORDER BY created_at ASC, id ASC LIMIT ? OFFSET ?`)
            .all(page.limit, page.offset);
        const total = conn.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM picker_pins").get()?.n ?? 0;
        return { items: rows.map(pickerPinFromRow), total };
    });
}

/** A row of the columnar `recent_files` table. */
type RecentFileRow = {
    id: string;
    created_at: number;
    updated_at: number;
    path: string;
    is_dir: number;
    analysis_id: string | null;
};

/**
 * The newest `limit` recent files of one scope, by `updated_at` with `id` to break a tie. A `null` `analysisId` is
 * the machine scope, and it does not hold the files of an analysis. The statement uses `IS`, thus one shape serves
 * both scopes through `idx_recent_files_scope`.
 */
export function listRecentFiles(opts: { analysisId: string | null; limit: number }): Result<RecentFile[], DbError> {
    return tryQuery("listRecentFiles", (conn) => {
        const rows = conn
            .query<RecentFileRow, [string | null, number]>(
                `SELECT id, created_at, updated_at, path, is_dir, analysis_id FROM recent_files
                 WHERE analysis_id IS ? ORDER BY updated_at DESC, id DESC LIMIT ?`,
            )
            .all(opts.analysisId, opts.limit);
        return rows.map((r) => ({
            id: r.id,
            createdAt: r.created_at,
            updatedAt: r.updated_at,
            path: r.path,
            isDir: r.is_dir === 1,
            analysisId: r.analysis_id,
        }));
    });
}

// --- Data model: the pins of findings and files ---

/** A row of the columnar `evidence_pins` table. */
export type EvidencePinRow = {
    id: string;
    created_at: number;
    kind: EvidencePinKind;
    evidence_id: string;
    analysis_id: string;
};

export function evidencePinFromRow(r: EvidencePinRow): EvidencePin {
    return { id: r.id, createdAt: r.created_at, kind: r.kind, evidenceId: r.evidence_id, analysisId: r.analysis_id };
}

/** `CROSS JOIN` keeps the analyses of the project as the outer loop, thus the read never scans the pins of other projects. Exported for the plan test. */
export const LIST_EVIDENCE_PINS_SQL = `SELECT p.id, p.created_at, p.kind, p.evidence_id, p.analysis_id
 FROM analyses a CROSS JOIN evidence_pins p ON p.analysis_id = a.id
 WHERE a.project_id = ?
 ORDER BY p.created_at DESC, p.id DESC`;

/**
 * The pins of the analyses of a project, the newest first, with `id` to break a tie. It has no page: the insert holds a
 * project to its limit, and only a move of an analysis takes a project past it.
 */
export function listEvidencePins(projectId: string): Result<EvidencePin[], DbError> {
    return tryQuery("listEvidencePins", (conn) =>
        // The statement selects each column of the row type by name, and the `CHECK` of `kind` holds its union.
        conn.query<EvidencePinRow, [string]>(LIST_EVIDENCE_PINS_SQL).all(projectId).map(evidencePinFromRow),
    );
}

// --- Data model: the Local files source of a project, and its items ---

/** The most items that one page of {@link listItems} gives. A larger `limit` is cut to it. */
export const ITEM_PAGE_MAX = 200;

/** The most items that one page of {@link listItemsOfSource}, and the most tombstones that one page of {@link listTombstones}, gives to a pass. */
export const PASS_PAGE_SIZE = 1000;

/** The source row of a pass: its id, its kind, and its project. */
export type SourceRef = Pick<Source, "id" | "kind" | "projectId">;

/** A source for the view of a project: the name of its kind is a constant of the kind. */
export type ViewSource = { id: string; kind: SourceKind; name: string; projectId: string };

/** A row of the columnar `sources` table with the columns of {@link SourceRef}. */
type SourceRefRow = { id: string; kind: string; project_id: string };

/** The kind of a source row, or `null` for a kind that this build does not know: such a source is left out, because no build mounts it. */
function sourceKindFromRow(kind: string): SourceKind | null {
    return SOURCE_KINDS.find((known) => known === kind) ?? null;
}

function sourceRefFromRow(r: SourceRefRow): SourceRef | null {
    const kind = sourceKindFromRow(r.kind);
    return kind === null ? null : { id: r.id, kind, projectId: r.project_id };
}

/** A row of `source_item_states` that a `LEFT JOIN` can leave NULL, for an item with no pass. */
type ItemOutcomeCols = {
    state: ItemStateName | null;
    rule: string | null;
    reason: string | null;
    staged_files: number | null;
    staged_bytes: number | null;
    skipped_files: number | null;
    refused_files: number | null;
    uncopied_files: number | null;
};

function itemOutcomeFromCols(r: ItemOutcomeCols): ItemOutcome | null {
    // `state` is NOT NULL in the table, thus a NULL comes only from a missing row of the LEFT JOIN, and the counts are NOT NULL beside it.
    if (r.state === null) return null;
    return {
        state: r.state,
        // A rule that this build does not know reads as `null`: the union of the source rules owns the value set.
        rule: SOURCE_RULES.find((known) => known === r.rule) ?? null,
        reason: r.reason,
        stagedFiles: r.staged_files ?? 0,
        stagedBytes: r.staged_bytes ?? 0,
        skippedFiles: r.skipped_files ?? 0,
        refusedFiles: r.refused_files ?? 0,
        uncopiedFiles: r.uncopied_files ?? 0,
    };
}

/** A row of `source_items` as a page reads it. */
type ItemRow = { id: string; created_at: number; updated_at: number; path: string; entry: string; is_dir: number; standing: number };

function itemFromRow(r: ItemRow): SourceItem {
    return { id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, path: r.path, entry: r.entry, isDir: r.is_dir === 1, standing: r.standing === 1 };
}

/** An item of a page with the outcome of its last pass, or `null` when it had no pass. The list applies the string rules to such an item. */
export type ItemPageItem = { item: SourceItem; outcome: ItemOutcome | null };

/**
 * The page of the live items of the Local files source of a project, in the order of `entry_key`. The subquery skips the
 * offset on the partial `idx_source_items_live`, which holds no tombstone, and the page joins only its own rows by rowid
 * and then the state of each row. The form that joins before the offset is 20 times slower at a deep offset. Exported for
 * the plan test.
 */
export const LIST_ITEMS_SQL = `SELECT i.id, i.created_at, i.updated_at, i.path, i.entry, i.is_dir, i.standing,
        t.state, t.rule, t.reason, t.staged_files, t.staged_bytes, t.skipped_files, t.refused_files, t.uncopied_files
 FROM (SELECT rowid AS r, entry_key FROM source_items
       WHERE source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND removed_at IS NULL
       ORDER BY entry_key LIMIT ?2 OFFSET ?3) pg
 JOIN source_items i ON i.rowid = pg.r
 LEFT JOIN source_item_states t ON t.item_id = i.id
 ORDER BY pg.entry_key`;

/**
 * One page of the live items of the Local files source of a project, and the count of all its live items. At most
 * {@link ITEM_PAGE_MAX} items. The page reads no report. A project with no source gives no item and the total 0.
 */
export function listItems(projectId: string, page: { limit: number; offset: number }): Result<{ items: ItemPageItem[]; total: number }, DbError> {
    return tryQuery("listItems", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds.
        const rows = conn
            .query<ItemRow & ItemOutcomeCols, [string, number, number]>(LIST_ITEMS_SQL)
            .all(projectId, Math.min(page.limit, ITEM_PAGE_MAX), page.offset);
        const total =
            conn
                .query<{ n: number }, [string]>(
                    `SELECT COUNT(*) AS n FROM source_items
                     WHERE source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND removed_at IS NULL`,
                )
                .get(projectId)?.n ?? 0;
        return { items: rows.map((r) => ({ item: itemFromRow(r), outcome: itemOutcomeFromCols(r) })), total };
    });
}

/** A live item in the order of the walk of a pass. */
export type WalkItem = { id: string; path: string; entry: string; isDir: boolean; copyAllowed: boolean; walkKey: string };

/**
 * The page of the live items of a source after a walk key, in the order of the walk: the byte order of the record
 * keys, where a folder item sorts by its entry and then `/`. The expression must be the text of the index
 * `idx_source_items_walk`, else the planner does not use the index. Exported for the plan test.
 */
export const LIST_WALK_ITEMS_SQL = `SELECT id, path, entry, is_dir, copy_allowed, iif(is_dir, entry || '/', entry) AS walk_key FROM source_items
 WHERE source_id = ?1 AND removed_at IS NULL AND iif(is_dir, entry || '/', entry) > ?2
 ORDER BY iif(is_dir, entry || '/', entry) LIMIT ?3`;

/**
 * The items of a source for a pass, in keyset pages of at most `limit` on `idx_source_items_walk`: the first page
 * starts after `""`, and the next page after the `walkKey` of the last item. A tombstone is not in a page.
 */
export function listItemsOfSource(sourceId: string, afterWalkKey: string, limit: number): Result<WalkItem[], DbError> {
    return tryQuery("listItemsOfSource", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds.
        const rows = conn
            .query<{ id: string; path: string; entry: string; is_dir: number; copy_allowed: number; walk_key: string }, [string, string, number]>(
                LIST_WALK_ITEMS_SQL,
            )
            .all(sourceId, afterWalkKey, limit);
        return rows.map((r) => ({ id: r.id, path: r.path, entry: r.entry, isDir: r.is_dir === 1, copyAllowed: r.copy_allowed === 1, walkKey: r.walk_key }));
    });
}

/** The live item of the Local files source of a project that holds a folder: its folder item at the folder or above it. */
export type HoldingItem = WalkItem & { sourceId: string };

/**
 * The folder item with the longest path among the candidates in `?2`, a JSON array of a folder and each folder above it. The
 * `CROSS JOIN` makes the candidates the outer loop, as in {@link LIST_LIVE_ITEM_PATHS_SQL}, thus each one probes
 * `uq_source_items_path`. `GRANT_PROJECT_COPY_SQL` embeds the statement, thus `?1` and `?2` keep their meaning there too.
 */
export const ITEM_OVER_PATH_SQL = `SELECT i.id, i.path, i.entry, i.is_dir, i.copy_allowed, i.entry || '/' AS walk_key, i.source_id FROM json_each(?2) j
 CROSS JOIN source_items i ON i.path = j.value AND i.removed_at IS NULL
 WHERE i.source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND i.is_dir = 1
 ORDER BY length(i.path) DESC LIMIT 1`;

/** The candidates of {@link ITEM_OVER_PATH_SQL} for a canonical absolute host path: the folder and each folder above it, as a JSON array. */
export function folderAndAboveJson(folder: string): string {
    const candidates: string[] = [];
    // A root is its own parent, thus the walk stops there.
    for (let at = folder, below = ""; at !== below; below = at, at = parentPathOf(at)) candidates.push(at);
    return JSON.stringify(candidates);
}

/**
 * The live folder item of the Local files source of a project whose path is `folder`, a canonical absolute host path, or a
 * folder above it, in one statement. The items of a source can nest, thus the longest path wins. `null` when no item holds the folder.
 */
export function getItemOverPath(projectId: string, folder: string): Result<HoldingItem | null, DbError> {
    return tryQuery("getItemOverPath", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds.
        const row = conn
            .query<{ id: string; path: string; entry: string; is_dir: number; copy_allowed: number; walk_key: string; source_id: string }, [string, string]>(
                ITEM_OVER_PATH_SQL,
            )
            .get(projectId, folderAndAboveJson(folder));
        if (row === null) return null;
        return {
            id: row.id,
            path: row.path,
            entry: row.entry,
            isDir: row.is_dir === 1,
            copyAllowed: row.copy_allowed === 1,
            walkKey: row.walk_key,
            sourceId: row.source_id,
        };
    });
}

/** The cursor of the first page of {@link listTombstones}. */
export const TOMBSTONES_FROM_START: TombstoneCursor = { removedAt: 0, id: "" };

/** The position after a tombstone in the order of the pages of {@link listTombstones}: the time of its remove, then its id. */
export type TombstoneCursor = { removedAt: number; id: string };

/** An item that a remove, or a relocate onto an item of its source, made a tombstone. */
export type Tombstone = { id: string; entry: string; entryKey: string; removedAt: number };

/** The page of the tombstones of a source after a cursor, the oldest remove first. Exported for the plan test. */
export const LIST_TOMBSTONES_SQL = `SELECT id, entry, entry_key, removed_at FROM source_items
 WHERE source_id = ?1 AND removed_at IS NOT NULL AND (removed_at, id) > (?2, ?3)
 ORDER BY removed_at, id LIMIT ?4`;

/**
 * The tombstones of a source in keyset pages of at most `limit`, the oldest remove first, in one range of
 * `idx_source_items_tombstones`. The pass gives the `removedAt` and the `id` of the last row of a page as the cursor
 * of the next page, and {@link TOMBSTONES_FROM_START} for the first. An empty page ends the read.
 */
export function listTombstones(sourceId: string, after: TombstoneCursor, limit: number): Result<Tombstone[], DbError> {
    return tryQuery("listTombstones", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds.
        const rows = conn
            .query<{ id: string; entry: string; entry_key: string; removed_at: number }, [string, number, string, number]>(LIST_TOMBSTONES_SQL)
            .all(sourceId, after.removedAt, after.id, limit);
        return rows.map((r) => ({ id: r.id, entry: r.entry, entryKey: r.entry_key, removedAt: r.removed_at }));
    });
}

/** The count of ids that one statement of {@link listLiveItemIds} reads, the same as the chunk of `writeSourceState`. */
export const LIVE_ITEM_IDS_CHUNK = 1000;

/** The ids of one chunk that are live items, by the primary key of `source_items`. Exported for the plan test. */
export const LIST_LIVE_ITEM_IDS_SQL = "SELECT id FROM source_items WHERE id IN (SELECT value FROM json_each(?)) AND removed_at IS NULL";

/**
 * The ids of the list that are live items (`removed_at IS NULL`), in one statement for each chunk of
 * {@link LIVE_ITEM_IDS_CHUNK} ids. An id that is gone, and the id of a tombstone, is not in the set. The pass reads it
 * under the publish lock for the batch of files that it publishes. The ids ride as one JSON array parameter, thus no
 * list passes the ceiling of bound parameters. An empty list sends no query.
 */
export function listLiveItemIds(itemIds: readonly string[]): Result<Set<string>, DbError> {
    return tryQuery("listLiveItemIds", (conn) => {
        const distinct = [...new Set(itemIds)];
        const live = new Set<string>();
        for (let from = 0; from < distinct.length; from += LIVE_ITEM_IDS_CHUNK) {
            // The statement selects `id` by name, so the row shape below holds.
            const rows = conn.query<{ id: string }, [string]>(LIST_LIVE_ITEM_IDS_SQL).all(JSON.stringify(distinct.slice(from, from + LIVE_ITEM_IDS_CHUNK)));
            for (const r of rows) live.add(r.id);
        }
        return live;
    });
}

/** The record of one staged file of a source. */
export type StagedFileRecord = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** `null`: the record names no bytes, for example during a replace of the file. */
    readonly sha256: string | null;
    /** Epoch milliseconds. `null` exactly when `sha256` is. */
    readonly stagedAt: number | null;
    /** The identity of the file that the record names, or `null`. */
    readonly identity: string | null;
    /** false: the record names no file, because no pass read its identity yet or a clear removed it. true with a `null` identity: the file system gives none. */
    readonly identityRead: boolean;
};

/** The most records that one page of {@link listStagedFiles} gives. */
export const STAGED_FILE_PAGE = 1000;

/** The page of the records of a source after a path. Exported for the plan test. */
export const LIST_STAGED_FILES_SQL = `SELECT path, version_tag, size_bytes, sha256, staged_at, nullif(identity, '') AS identity, identity IS NOT NULL AS identity_read
 FROM staged_files
 WHERE source_id = ?1 AND path > ?2 ORDER BY path LIMIT ?3`;

/**
 * The next page of the records of a source: at most {@link STAGED_FILE_PAGE} records with a path after `after` (from the
 * first path when `after` is `null`), in the byte order of the UTF-8 paths, in one range of the key. A comparison of two
 * JavaScript strings has a different order past the BMP. A page shorter than the limit is the last page.
 */
export function listStagedFiles(sourceId: string, after: string | null): Result<StagedFileRecord[], DbError> {
    return tryQuery("listStagedFiles", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds. The `CHECK` of the table
        // refuses an empty path, thus `''` starts at the first path.
        const rows = conn
            .query<
                {
                    path: string;
                    version_tag: string;
                    size_bytes: number;
                    sha256: string | null;
                    staged_at: number | null;
                    identity: string | null;
                    identity_read: number;
                },
                [string, string, number]
            >(LIST_STAGED_FILES_SQL)
            .all(sourceId, after ?? "", STAGED_FILE_PAGE);
        return rows.map((r) => ({
            path: r.path,
            versionTag: r.version_tag,
            sizeBytes: r.size_bytes,
            sha256: r.sha256,
            stagedAt: r.staged_at,
            identity: r.identity,
            identityRead: r.identity_read === 1,
        }));
    });
}

/**
 * The records of a source at a JSON array of paths, or with an identity of a JSON array. `UNION` gives a record that both
 * find one time. The planner has no statistics, and it reads each record of the source for the identities through the
 * primary key, thus `INDEXED BY` names the index. Exported for the plan test.
 */
export const LIST_STAGED_IDENTITIES_SQL = `SELECT path, nullif(identity, '') AS identity, identity IS NOT NULL AS identity_read FROM staged_files
 WHERE source_id = ?1 AND path IN (SELECT value FROM json_each(?2))
 UNION
 SELECT path, nullif(identity, ''), identity IS NOT NULL FROM staged_files INDEXED BY idx_staged_files_identity
 WHERE source_id = ?1 AND identity IN (SELECT value FROM json_each(?3) WHERE value <> '')
 ORDER BY path`;

/** The most paths, and the most identities, of one statement of {@link listStagedIdentities}. */
export const STAGED_IDENTITY_CHUNK = 1000;

/**
 * Each record of a source whose path is in `paths` or whose identity is in `identities`, one time, in the byte order of
 * the UTF-8 paths. `identity` and `identityRead` mean the same as in {@link StagedFileRecord}. An empty string in
 * `identities` finds nothing. It sends the lists in chunks of {@link STAGED_IDENTITY_CHUNK}, and two empty lists send no query.
 */
export function listStagedIdentities(
    sourceId: string,
    asked: { readonly paths: readonly string[]; readonly identities: readonly string[] },
): Result<{ path: string; identity: string | null; identityRead: boolean }[], DbError> {
    return tryQuery("listStagedIdentities", (conn) => {
        const chunks = Math.ceil(Math.max(asked.paths.length, asked.identities.length) / STAGED_IDENTITY_CHUNK);
        if (chunks === 0) return [];
        const chunkAt = (list: readonly string[], at: number): string =>
            JSON.stringify(list.slice(at * STAGED_IDENTITY_CHUNK, (at + 1) * STAGED_IDENTITY_CHUNK));
        // The statement selects each column of the row type by name, so the row shape below holds.
        const query = conn.query<{ path: string; identity: string | null; identity_read: number }, [string, string, string]>(LIST_STAGED_IDENTITIES_SQL);
        const readChunk = (at: number): { path: string; identity: string | null; identityRead: boolean }[] =>
            query
                .all(sourceId, chunkAt(asked.paths, at), chunkAt(asked.identities, at))
                .map((r) => ({ path: r.path, identity: r.identity, identityRead: r.identity_read === 1 }));
        if (chunks === 1) return readChunk(0);
        // One read transaction, thus the chunks see one state of the database: another process can commit between two statements.
        const pages = conn.transaction(() => Array.from({ length: chunks }, (_, at) => readChunk(at)))();
        // Two chunks can find one record, and the order of the pages is not the order of the paths.
        const records = new Map(pages.flat().map((row) => [row.path, row]));
        return [...records.values()]
            .map((row) => ({ row, bytes: Buffer.from(row.path) }))
            .sort((a, b) => Buffer.compare(a.bytes, b.bytes))
            .map(({ row }) => row);
    });
}

/** A row of `file_keys` with no owner columns: each read names its owner. */
type FileKeyDbRow = {
    created_at: number;
    updated_at: number;
    key: string;
    path: string;
    identity: string | null;
    gone_at: number | null;
};

const FILE_KEY_COLS = "created_at, updated_at, key, path, identity, gone_at";

/** The column of `file_keys` that holds the id of an owner. */
export function fileKeyOwnerColumn(owner: FileKeyOwner): "source_id" | "analysis_id" {
    switch (owner.kind) {
        case "index_root":
            return "source_id";
        case "analysis":
            return "analysis_id";
        default: {
            const exhaustive: never = owner;
            throw new Error(`unhandled file key owner: ${JSON.stringify(exhaustive)}`);
        }
    }
}

function fileKeyFromRow(row: FileKeyDbRow, owner: FileKeyOwner): FileKeyRow {
    return {
        createdAt: row.created_at,
        updatedAt: row.updated_at,
        key: row.key,
        path: row.path,
        identity: row.identity,
        goneAt: row.gone_at,
        owner,
    };
}

/** The rows of one owner, in the order of their keys. Exported for the plan test. */
export function listFileKeysSql(column: "source_id" | "analysis_id"): string {
    return `SELECT ${FILE_KEY_COLS} FROM file_keys WHERE ${column} = ?1 ORDER BY key`;
}

/** Each file key of an owner, also the gone ones. A person makes the rows by hand, thus the list has no page. */
export function listFileKeys(owner: FileKeyOwner): Result<FileKeyRow[], DbError> {
    return tryQuery("listFileKeys", (conn) => {
        // The statement selects `FILE_KEY_COLS`, the columns of the row type.
        return conn
            .query<FileKeyDbRow, [string]>(listFileKeysSql(fileKeyOwnerColumn(owner)))
            .all(owner.id)
            .map((row) => fileKeyFromRow(row, owner));
    });
}

/** The position after a tombstone in the order of the pages of {@link listTombstonesOfAllSources}: its source, the time of its remove, then its id. */
export type AllTombstonesCursor = { sourceId: string; removedAt: number; id: string };

/** A tombstone of any source, with the source that owns its root. */
export type SourceTombstone = { sourceId: string; id: string; entry: string; removedAt: number };

/**
 * The first page of the tombstones of all sources, and the page after a cursor. `source_id` is `NOT NULL` with a
 * foreign key to `sources`, thus a read of `source_items` alone gives each tombstone of each source, and a join to
 * `sources` adds no row. The row-value bound is a range on `idx_source_items_tombstones`, which has the order of the
 * `ORDER BY`. Exported for the plan test.
 */
export const LIST_ALL_TOMBSTONES_FIRST_SQL = `SELECT source_id, id, entry, removed_at FROM source_items
 WHERE removed_at IS NOT NULL
 ORDER BY source_id, removed_at, id LIMIT ?1`;

export const LIST_ALL_TOMBSTONES_AFTER_SQL = `SELECT source_id, id, entry, removed_at FROM source_items
 WHERE removed_at IS NOT NULL AND (source_id, removed_at, id) > (?1, ?2, ?3)
 ORDER BY source_id, removed_at, id LIMIT ?4`;

/**
 * The tombstones of all sources in keyset pages of at most `limit`, in the order of source, then the time of the
 * remove, then the id, in one range of `idx_source_items_tombstones`. The first page starts after `null`, and the next
 * page after the `sourceId`, the `removedAt`, and the `id` of the last row. An empty page ends the read. The start
 * reads it, page by page, to rename the entry of each tombstone that still has a staged folder.
 */
export function listTombstonesOfAllSources(after: AllTombstonesCursor | null, limit: number): Result<SourceTombstone[], DbError> {
    return tryQuery("listTombstonesOfAllSources", (conn) => {
        // The statements select each column of the row type by name, so the row shape below holds.
        const rows =
            after === null
                ? conn.query<TombstoneAllRow, [number]>(LIST_ALL_TOMBSTONES_FIRST_SQL).all(limit)
                : conn
                      .query<TombstoneAllRow, [string, number, string, number]>(LIST_ALL_TOMBSTONES_AFTER_SQL)
                      .all(after.sourceId, after.removedAt, after.id, limit);
        return rows.map((r) => ({ sourceId: r.source_id, id: r.id, entry: r.entry, removedAt: r.removed_at }));
    });
}

type TombstoneAllRow = { source_id: string; id: string; entry: string; removed_at: number };

/** A live item with its kind, for a caller that maps a path to the item that holds it. */
export type LiveItem = Pick<SourceItem, "id" | "path" | "entry" | "isDir" | "standing">;

type LiveItemRow = { id: string; path: string; entry: string; is_dir: number; standing: number };

function liveItemFromRow(r: LiveItemRow): LiveItem {
    return { id: r.id, path: r.path, entry: r.entry, isDir: r.is_dir === 1, standing: r.standing === 1 };
}

/**
 * The live items of a source whose entry is a prefix of a record path, at a `/` or at the end. The candidates of all
 * paths ride as one JSON array of `{ p, e, k, w }` in `?2`: `p` is the position of the record path, `e` the entry, and `k`
 * its key. The `CROSS JOIN` makes the candidates the outer loop, thus each one probes the index of the entry by its key: a
 * plain `JOIN` lets the planner, which has no statistics, walk the source instead. The test on `entry` makes the match
 * exact: the key folds the case, but a record path names its entry as stored. `w` is 1 for the candidate that is the whole
 * record path: a proper prefix matches a folder item only, because a file has nothing below it. Exported for the plan test.
 */
export const LIST_ITEMS_OF_RECORD_PATHS_SQL = `SELECT c.value ->> 'p' AS path_at, i.id, i.path, i.entry, i.is_dir, i.standing FROM json_each(?2) c
 CROSS JOIN source_items i ON i.source_id = ?1 AND i.entry_key = c.value ->> 'k' AND i.removed_at IS NULL
 WHERE i.entry = c.value ->> 'e' AND (i.is_dir = 1 OR c.value ->> 'w' = 1)`;

/**
 * Of `recordPaths`, the ones whose whole path, or a folder above it, is the entry of a live item of a source, each with
 * its item: `a/b/c.csv` gives the item with the entry `a/b/c.csv`, `a/b`, or `a`. No entry is above another entry of a
 * source (decision 3), thus a path has at most one item, and one statement reads the candidates of all paths, the prefixes
 * of each at each `/`. A path with no live item, for example the path of a tombstone, is not in the map. A list with no
 * candidate, for example an empty list, sends no query.
 */
export function listItemsOfRecordPaths(sourceId: string, recordPaths: readonly string[]): Result<Map<string, LiveItem>, DbError> {
    return tryQuery("listItemsOfRecordPaths", (conn) => {
        const distinct = [...new Set(recordPaths)];
        const candidates: { p: number; e: string; k: string; w: 0 | 1 }[] = [];
        for (const [p, recordPath] of distinct.entries()) {
            for (let at = recordPath.indexOf("/", 1); ; at = recordPath.indexOf("/", at + 1)) {
                const entry = at === -1 ? recordPath : recordPath.slice(0, at);
                // An entry never starts with `/` and has no empty segment, thus a prefix that does matches nothing.
                if (entry !== "") candidates.push({ p, e: entry, k: entryKey(entry), w: at === -1 ? 1 : 0 });
                if (at === -1) break;
            }
        }
        const items = new Map<string, LiveItem>();
        if (candidates.length === 0) return items;
        // The statement selects each column of the row type by name, so the row shape below holds.
        const rows = conn.query<LiveItemRow & { path_at: number }, [string, string]>(LIST_ITEMS_OF_RECORD_PATHS_SQL).all(sourceId, JSON.stringify(candidates));
        // `path_at` is the `p` of a candidate, which is a position in `distinct`.
        for (const r of rows) items.set(present(distinct[r.path_at], "the record path of an item"), liveItemFromRow(r));
        return items;
    });
}

/** The live item of a source whose entry is `recordPath` or a folder above it, or `null`, by the rule of {@link listItemsOfRecordPaths}. */
export function getItemOfRecordPath(sourceId: string, recordPath: string): Result<LiveItem | null, DbError> {
    return listItemsOfRecordPaths(sourceId, [recordPath]).map((items) => items.get(recordPath) ?? null);
}

/** The count of paths that one statement of {@link listLiveItemPaths} reads. */
export const LIVE_ITEM_PATHS_CHUNK = 1000;

/**
 * The live items of the Local files source of a project at the paths of one chunk, in `?2` as a JSON array. The `CROSS JOIN`
 * makes the paths the outer loop, thus each one probes `uq_source_items_path`, which holds live rows only. A plain `JOIN` walks the
 * source for each path: 130 ms for 1000 paths in 300000 items, against 0.5 ms. Exported for the plan test.
 */
export const LIST_LIVE_ITEM_PATHS_SQL = `SELECT i.path, i.is_dir, i.entry, i.source_id FROM json_each(?2) j
 CROSS JOIN source_items i ON i.path = j.value AND i.removed_at IS NULL
 WHERE i.source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local')`;

/** A live item at a path: its record paths start with `entry` in the source. */
export type LiveItemAt = { isDir: boolean; entry: string; sourceId: string };

/**
 * Of `paths`, the ones that are the path of a live item of the Local files source of a project, each with its item,
 * in one statement for each chunk of {@link LIVE_ITEM_PATHS_CHUNK} paths on `uq_source_items_path`. The paths ride as one
 * JSON array parameter, thus no list passes the ceiling of bound parameters. A path that is no item, and the path of a
 * tombstone, is not in the map. An empty list sends no query.
 */
export function listLiveItemPaths(projectId: string, paths: readonly string[]): Result<Map<string, LiveItemAt>, DbError> {
    return tryQuery("listLiveItemPaths", (conn) => {
        const distinct = [...new Set(paths)];
        const live = new Map<string, LiveItemAt>();
        for (let from = 0; from < distinct.length; from += LIVE_ITEM_PATHS_CHUNK) {
            // The statement selects each column of the row type by name, so the row shape below holds.
            const rows = conn
                .query<{ path: string; is_dir: number; entry: string; source_id: string }, [string, string]>(LIST_LIVE_ITEM_PATHS_SQL)
                .all(projectId, JSON.stringify(distinct.slice(from, from + LIVE_ITEM_PATHS_CHUNK)));
            for (const r of rows) live.set(r.path, { isDir: r.is_dir === 1, entry: r.entry, sourceId: r.source_id });
        }
        return live;
    });
}

/**
 * The live items of the Local files source of a project at the paths of one chunk, in `?2` as a JSON array, whose state counts an
 * uncopied file. The first `CROSS JOIN` makes the paths the outer loop, as in {@link LIST_LIVE_ITEM_PATHS_SQL}, and the second one
 * reads the state of each hit by its primary key. Exported for the plan test.
 */
export const LIST_UNCOPIED_ITEM_PATHS_SQL = `SELECT i.path FROM json_each(?2) j
 CROSS JOIN source_items i ON i.path = j.value AND i.removed_at IS NULL
 CROSS JOIN source_item_states t ON t.item_id = i.id
 WHERE i.source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local') AND t.uncopied_files > 0`;

/**
 * Of `paths`, the ones that are the path of a live item of the Local files source of a project whose last pass left an
 * uncopied file, in one statement for each chunk of {@link LIVE_ITEM_PATHS_CHUNK} paths. A path with an item that has no state,
 * an item with no uncopied file, a tombstone, the item of another project, and a path that is no item are not in the set.
 * An empty list sends no query.
 */
export function listUncopiedItemPaths(projectId: string, paths: readonly string[]): Result<Set<string>, DbError> {
    return tryQuery("listUncopiedItemPaths", (conn) => {
        const distinct = [...new Set(paths)];
        const uncopied = new Set<string>();
        for (let from = 0; from < distinct.length; from += LIVE_ITEM_PATHS_CHUNK) {
            // The statement selects each column of the row type by name, so the row shape below holds.
            const rows = conn
                .query<{ path: string }, [string, string]>(LIST_UNCOPIED_ITEM_PATHS_SQL)
                .all(projectId, JSON.stringify(distinct.slice(from, from + LIVE_ITEM_PATHS_CHUNK)));
            for (const r of rows) uncopied.add(r.path);
        }
        return uncopied;
    });
}

/** The live item by its id, when it is in the Local files source of a project. Exported for the plan test. */
export const LIVE_ITEM_SQL = `SELECT i.id, i.path, i.entry, i.is_dir, i.standing FROM source_items i
 WHERE i.id = ?2 AND i.removed_at IS NULL AND i.source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local')`;

/** The live item by its id, in one statement on the primary key, or `null`: an unknown id, a tombstone, and the item of another project give `null`. */
export function getLiveItem(projectId: string, itemId: string): Result<LiveItem | null, DbError> {
    return tryQuery("getLiveItem", (conn) => {
        const row = conn.query<LiveItemRow, [string, string]>(LIVE_ITEM_SQL).get(projectId, itemId);
        return row === null ? null : liveItemFromRow(row);
    });
}

/** The Local files source of a project: the row, the count of its live items, its state, and the counts of its last report. */
export type SourceDetail = {
    source: Source;
    itemCount: number;
    /** `null` when the source had no pass. */
    state: SourceState | null;
    /** The `counts` object of the report of the last pass as JSON text, or `null` with no report. The pass owns its shape. */
    countsJson: string | null;
};

/**
 * The Local files source of a project in one statement, or `null` when the project has no source yet. It gives the
 * count of the live items, the state row, and the counts of the report, and no path of the report ({@link getSourceReport} gives the whole report).
 */
export function getProjectSource(projectId: string): Result<SourceDetail | null, DbError> {
    return tryQuery("getProjectSource", (conn) => {
        // The statement selects each column of the row type by name, so the row shape below holds.
        const row = conn
            .query<
                {
                    id: string;
                    created_at: number;
                    updated_at: number;
                    item_count: number;
                    staged_bytes: number | null;
                    profile_pending: number | null;
                    counts: string | null;
                },
                [string]
            >(
                `SELECT s.id, s.created_at, s.updated_at,
                        (SELECT COUNT(*) FROM source_items i WHERE i.source_id = s.id AND i.removed_at IS NULL) AS item_count,
                        st.staged_bytes, st.profile_pending, json_extract(r.report, '$.counts') AS counts
                 FROM sources s
                 LEFT JOIN source_states st ON st.source_id = s.id
                 LEFT JOIN source_reports r ON r.source_id = s.id
                 WHERE s.project_id = ?1 AND s.kind = 'local'`,
            )
            .get(projectId);
        if (row === null) return null;
        return {
            source: { id: row.id, createdAt: row.created_at, updatedAt: row.updated_at, kind: "local", projectId },
            itemCount: row.item_count,
            // `staged_bytes` is NOT NULL in the table, thus a NULL comes only from a missing row of the LEFT JOIN.
            state: row.staged_bytes === null ? null : { stagedBytes: row.staged_bytes, profilePending: row.profile_pending === 1 },
            countsJson: row.counts,
        };
    });
}

/** The test that a source holds no tombstone: one probe of the partial `idx_source_items_tombstones` by the source. */
const NO_TOMBSTONE_SQL = "NOT EXISTS (SELECT 1 FROM source_items t WHERE t.source_id = s.id AND t.removed_at IS NOT NULL)";

/** The statement of {@link listViewSources}. Exported for the plan test. */
export const LIST_VIEW_SOURCES_SQL = `SELECT s.id, s.kind FROM sources s JOIN source_states st ON st.source_id = s.id
 WHERE s.project_id = ?1 AND st.blocked = 0 AND ${NO_TOMBSTONE_SQL} ORDER BY s.id`;

/** The statement of {@link getViewSource}. Exported for the plan test. */
export const GET_VIEW_SOURCE_SQL = `SELECT s.id, s.kind, s.project_id FROM sources s JOIN source_states st ON st.source_id = s.id
 WHERE s.id = ?1 AND st.blocked = 0 AND ${NO_TOMBSTONE_SQL}`;

/**
 * A tombstone or a block keeps the staged root out of the view until the pass finishes cleanup.
 * The database guard also applies after a crash between the mark and the removal of the staged files.
 */
export function listViewSources(projectId: string): Result<ViewSource[], DbError> {
    return tryQuery("listViewSources", (conn) => {
        // The statement selects `id` and `kind` by name, so the row shape below holds.
        const rows = conn.query<{ id: string; kind: string }, [string]>(LIST_VIEW_SOURCES_SQL).all(projectId);
        return rows.flatMap((r) => {
            const kind = sourceKindFromRow(r.kind);
            return kind === null ? [] : [{ id: r.id, kind, name: SOURCE_KIND_NAMES[kind], projectId }];
        });
    });
}

export function getViewSource(sourceId: string): Result<ViewSource | null, DbError> {
    return tryQuery("getViewSource", (conn) => {
        const row = conn.query<SourceRefRow, [string]>(GET_VIEW_SOURCE_SQL).get(sourceId);
        const kind = row === null ? null : sourceKindFromRow(row.kind);
        return row === null || kind === null ? null : { id: row.id, kind, name: SOURCE_KIND_NAMES[kind], projectId: row.project_id };
    });
}

/**
 * The source row by its primary key, with no state, or `null` when the row is gone. A pass reads it first, and a
 * `null` means that the delete of its project deleted the source: the pass then writes nothing.
 */
export function getSource(sourceId: string): Result<SourceRef | null, DbError> {
    return tryQuery("getSource", (conn) => {
        const row = conn.query<SourceRefRow, [string]>("SELECT id, kind, project_id FROM sources WHERE id = ?").get(sourceId);
        return row === null ? null : sourceRefFromRow(row);
    });
}

/** The unproven places as `source_reports` holds them. */
const UNPROVEN_PLACES_SCHEMA = z.array(z.string());

/** The stored state of a source, with what its last pass proved. */
export type StoredSourceState = {
    state: SourceState;
    /** JSON text, or `null` with no report. The pass owns its shape. */
    reportJson: string | null;
    blocked: boolean;
    /** False from the first change of a record or a live item until a pass proves each item of the source. */
    recordsWhole: boolean;
    /** The count of the changes that are not of a pass. A pass gives the value of its start back to `writeSourceState`. */
    recordChanges: number;
    /** The places that the last pass did not prove, or `null` when they are not known. */
    unprovenPlaces: string[] | null;
};

/**
 * The state of a source and the report of its last pass, in one statement, or `null` when the source has no state row:
 * the next pass is its first pass.
 */
export function getSourceState(sourceId: string): Result<StoredSourceState | null, DbError> {
    return tryQuery("getSourceState", (conn) => {
        const row = conn
            .query<
                {
                    staged_bytes: number;
                    profile_pending: number;
                    blocked: number;
                    records_whole: number;
                    record_changes: number;
                    report: string | null;
                    unproven_places: string | null;
                },
                [string]
            >(
                `SELECT st.staged_bytes, st.profile_pending, st.blocked, st.records_whole, st.record_changes, r.report, r.unproven_places
                 FROM source_states st LEFT JOIN source_reports r ON r.source_id = st.source_id
                 WHERE st.source_id = ?1`,
            )
            .get(sourceId);
        if (row === null) return null;
        return {
            state: { stagedBytes: row.staged_bytes, profilePending: row.profile_pending === 1 },
            reportJson: row.report,
            blocked: row.blocked === 1,
            recordsWhole: row.records_whole === 1,
            recordChanges: row.record_changes,
            // A value of a different shape, which only a hand edit makes, is not known.
            unprovenPlaces: row.unproven_places === null ? null : JSON.parseWith(row.unproven_places, UNPROVEN_PLACES_SCHEMA),
        };
    });
}

/** The whole report of the last pass of a source, with its paths, as JSON text, or `null` with no report. Only the answer of a refresh reads it. */
export function getSourceReport(sourceId: string): Result<string | null, DbError> {
    return tryQuery("getSourceReport", (conn) => {
        const row = conn.query<{ report: string }, [string]>("SELECT report FROM source_reports WHERE source_id = ?").get(sourceId);
        return row?.report ?? null;
    });
}

/**
 * The ids of the list that name a source row, in one statement. The start sweep calls it for each chunk of 500
 * candidate ids from Postgres. The ids ride as one JSON array parameter, thus no list passes the ceiling of
 * bound parameters. An empty list sends no query.
 */
export function listSourceIds(ids: readonly string[]): Result<Set<string>, DbError> {
    return tryQuery("listSourceIds", (conn) => {
        const param = jsonIdsParam(ids);
        if (param === null) return new Set<string>();
        // The statement selects `id` by name, so the row shape below holds.
        const rows = conn.query<{ id: string }, [string]>("SELECT id FROM sources WHERE id IN (SELECT value FROM json_each(?))").all(param);
        return new Set(rows.map((r) => r.id));
    });
}

/**
 * The SQL test that `column` is the path `prefix` or a path under it on a true path boundary: a range on `uq_source_items_path`
 * (`$bound` is the character after the separator), then the boundary test inside the range (`$sep`). A form with a top-level `OR`
 * scans the whole index. `column` and `prefix` are SQL text, a column and a parameter such as `$old`, never a value, because the
 * text goes into the statement as it is. The caller binds `$sep` and `$bound` for the form of the prefix (`pathSeparator`, `pathBound`).
 * The test does not hold for a root, and a prefix that is not canonical matches nothing: `/data/` tests the character after `/data/`.
 */
export function underPathSql(column: string, prefix: string): string {
    return `(${column} >= ${prefix} AND ${column} < ${prefix} || $bound AND (${column} = ${prefix} OR substr(${column}, length(${prefix}) + 1, 1) = $sep))`;
}

export const COUNT_ITEMS_UNDER_SQL = `SELECT COUNT(*) AS n FROM sources s CROSS JOIN source_items i INDEXED BY uq_source_items_path
 WHERE i.source_id = s.id AND i.removed_at IS NULL AND ${underPathSql("i.path", "$prefix")}`;

/**
 * The count of the live items at `prefix` or under it on a true path boundary, in each source: the items that a relocate
 * from `prefix` moves. The caller refuses a root, a prefix that is not canonical, and a pair of two forms first, as the
 * relocate does, because {@link underPathSql} does not hold for them. A prefix in neither form counts 0.
 */
export function countItemsUnder(prefix: string): Result<number, DbError> {
    return tryQuery("countItemsUnder", (conn) => {
        const form = pathFormOf(prefix);
        if (form === null) return 0;
        const row = conn
            .query<{ n: number }, { $prefix: string; $sep: string; $bound: string }>(COUNT_ITEMS_UNDER_SQL)
            .get({ $prefix: prefix, $sep: pathSeparator(form), $bound: pathBound(form) });
        // A bare aggregate with no GROUP BY always yields one row, thus the fallback cannot run.
        return row?.n ?? 0;
    });
}

const LIST_PROJECTS_UNDER_SQL = `SELECT s.project_id FROM sources s CROSS JOIN source_items i INDEXED BY uq_source_items_path
 WHERE i.source_id = s.id AND i.removed_at IS NULL AND ${underPathSql("i.path", "$prefix")}
 UNION
 SELECT id FROM projects WHERE ${underPathSql("download_dir", "$prefix")}
 ORDER BY project_id`;

/**
 * Distinct ids of the projects with a live item or a download folder at or under `prefix` on a true path boundary, the rows
 * that a relocate from `prefix` moves, in sorted order for lock acquisition.
 */
export function listProjectIdsUnderPrefix(prefix: string): Result<string[], DbError> {
    return tryQuery("listProjectIdsUnderPrefix", (conn) => {
        const form = pathFormOf(prefix);
        if (form === null) return [];
        // The statement selects `project_id` by name, so the row shape below holds.
        const rows = conn
            .query<{ project_id: string }, { $prefix: string; $sep: string; $bound: string }>(LIST_PROJECTS_UNDER_SQL)
            .all({ $prefix: prefix, $sep: pathSeparator(form), $bound: pathBound(form) });
        return rows.map((row) => row.project_id);
    });
}

// --- Data model: the siblings of an analysis, and the legacy marks ---

/** An analysis of a project that a reader can name beside its own one, with the cached path of its folder. */
export type ProjectSibling = {
    id: AnalysisId;
    name: Str256;
    slug: string;
    /** The time in epoch milliseconds of its newest activity. */
    lastActivityAt: number;
    anchorPath: string;
};

type ProjectSiblingRow = { id: string; name: string; slug: string; last_activity_at: number; cached_path: string };

function projectSiblingFromRow(r: ProjectSiblingRow): ProjectSibling {
    return {
        id: r.id,
        // Trusted source: the name was validated through `str256` before it was ever stored.
        name: asStr256(r.name),
        slug: r.slug,
        lastActivityAt: r.last_activity_at,
        anchorPath: r.cached_path,
    };
}

/**
 * The analyses of a project without the own analysis `analysisId`, the newest activity first, with the id to break a
 * tie, at most `limit`, in one statement on `idx_analyses_project_activity` with no sort. With `null` no analysis is the
 * own one, thus each analysis of the project can come. It leaves out an analysis with a legacy mark, until the legacy
 * move deletes the mark, and an analysis whose anchor row is gone, because its workspace root is not known.
 * The range stops at `limit` kept rows, thus each marked analysis above the last kept row is read too. It reads no
 * file system.
 */
export function listProjectSiblings(projectId: string, analysisId: string | null, limit: number): Result<ProjectSibling[], DbError> {
    return tryQuery("listProjectSiblings", (conn) => {
        const rows = conn
            .query<ProjectSiblingRow, [string, string | null, number]>(
                `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path
                 FROM analyses a JOIN anchors n ON n.id = a.anchor_id
                 WHERE a.project_id = ?1 AND a.id IS NOT ?2
                   AND NOT EXISTS (SELECT 1 FROM legacy_input_moves m WHERE m.analysis_id = a.id)
                 ORDER BY a.last_activity_at DESC, a.id DESC LIMIT ?3`,
            )
            .all(projectId, analysisId, limit);
        return rows.map(projectSiblingFromRow);
    });
}

/**
 * The analyses among `ids` that {@link listProjectSiblings} can give: an analysis of the project that is not the own one
 * `analysisId`, with no legacy mark and with an anchor row, the newest activity first, in one statement. With `null` no
 * analysis is the own one. An id of another project, the own id, a marked id, and an unknown id give no row. An empty
 * list sends no query.
 *
 * The `CROSS JOIN` fixes `json_each` as the outer loop, thus each id probes the primary key of `analyses`. The
 * database has no statistics, and with a plain `JOIN` SQLite drives from `idx_analyses_project_activity` and reads
 * each analysis of the project. The sort reads only the rows of the ids.
 */
export function listAskedSiblings(projectId: string, analysisId: string | null, ids: readonly string[]): Result<ProjectSibling[], DbError> {
    return tryQuery("listAskedSiblings", (conn) => {
        const param = jsonIdsParam(ids);
        if (param === null) return [];
        const rows = conn
            .query<ProjectSiblingRow, [string, string | null, string]>(
                `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path
                 FROM json_each(?3) j CROSS JOIN analyses a ON a.id = j.value
                 JOIN anchors n ON n.id = a.anchor_id
                 WHERE a.project_id = ?1 AND a.id IS NOT ?2
                   AND NOT EXISTS (SELECT 1 FROM legacy_input_moves m WHERE m.analysis_id = a.id)
                 ORDER BY a.last_activity_at DESC, a.id DESC`,
            )
            .all(projectId, analysisId, param);
        return rows.map(projectSiblingFromRow);
    });
}

/** An analysis whose old `data/inputs` tree can still be in its workspace, with what the legacy move compares and renames. */
export type LegacyInputMove = {
    analysisId: AnalysisId;
    slug: string;
    /** The move acts only when the marker at `anchorPath` names this anchor. */
    anchorId: string;
    anchorPath: string;
};

type LegacyInputMoveRow = { analysis_id: string; slug: string; anchor_id: string; cached_path: string };

function legacyInputMoveFromRow(r: LegacyInputMoveRow): LegacyInputMove {
    return { analysisId: r.analysis_id, slug: r.slug, anchorId: r.anchor_id, anchorPath: r.cached_path };
}

/**
 * One keyset page of the legacy marks: the marks after `afterAnalysisId`, in the order of the analysis id, at most
 * `limit`. Pass `""` for the first page. An empty page ends the read. A mark whose anchor row is gone stays out.
 */
export function listLegacyInputMoves(afterAnalysisId: string, limit: number): Result<LegacyInputMove[], DbError> {
    return tryQuery("listLegacyInputMoves", (conn) => {
        const rows = conn
            .query<LegacyInputMoveRow, [string, number]>(
                `SELECT m.analysis_id, a.slug, a.anchor_id, n.cached_path
                 FROM legacy_input_moves m
                 JOIN analyses a ON a.id = m.analysis_id
                 JOIN anchors n ON n.id = a.anchor_id
                 WHERE m.analysis_id > ?1
                 ORDER BY m.analysis_id LIMIT ?2`,
            )
            .all(afterAnalysisId, limit);
        return rows.map(legacyInputMoveFromRow);
    });
}

/** The legacy marks of the analyses of one project, in one statement. A mark whose anchor row is gone stays out. */
export function listLegacyInputMovesOfProject(projectId: string): Result<LegacyInputMove[], DbError> {
    return tryQuery("listLegacyInputMovesOfProject", (conn) => {
        const rows = conn
            .query<LegacyInputMoveRow, [string]>(
                `SELECT a.id AS analysis_id, a.slug, a.anchor_id, n.cached_path
                 FROM analyses a
                 JOIN legacy_input_moves m ON m.analysis_id = a.id
                 JOIN anchors n ON n.id = a.anchor_id
                 WHERE a.project_id = ?1`,
            )
            .all(projectId);
        return rows.map(legacyInputMoveFromRow);
    });
}

/** The current folder of an analysis, and whether `legacy_input_moves` holds it. */
export type AnalysisPlace = LegacyInputMove & {
    /** `true` while the analysis has a legacy mark. */
    isMarked: boolean;
};

/** The {@link AnalysisPlace} of one analysis, or `null` when its analysis row or its anchor row is gone. */
export function getAnalysisPlace(analysisId: string): Result<AnalysisPlace | null, DbError> {
    return tryQuery("getAnalysisPlace", (conn) => {
        const row = conn
            .query<LegacyInputMoveRow & { is_marked: number }, [string]>(
                `SELECT a.id AS analysis_id, a.slug, a.anchor_id, n.cached_path, m.analysis_id IS NOT NULL AS is_marked
                 FROM analyses a
                 JOIN anchors n ON n.id = a.anchor_id
                 LEFT JOIN legacy_input_moves m ON m.analysis_id = a.id
                 WHERE a.id = ?1`,
            )
            .get(analysisId);
        return row === null ? null : { ...legacyInputMoveFromRow(row), isMarked: row.is_marked === 1 };
    });
}

/** The ids of at most `limit` deleted projects whose data in Postgres can still exist, the oldest delete first. */
export function listDeletedProjects(limit: number): Result<string[], DbError> {
    return tryQuery("listDeletedProjects", (conn) =>
        conn
            // The statement selects `id` by name, so the row shape holds.
            .query<{ id: string }, [number]>("SELECT id FROM deleted_projects ORDER BY created_at, id LIMIT ?")
            .all(limit)
            .map((row) => row.id),
    );
}

/** The last delete of an analysis. A later delete of the same id has a greater `createdAt`. */
export type DeletedAnalysis = { readonly id: string; readonly createdAt: number };

/**
 * At most `limit` deleted analyses whose old bytes can still exist, the oldest delete first. Read them before `wipeDeletedText`,
 * because it does not remove the text of a later delete. The id `before-this-table` stands for the analyses that an earlier CLI
 * deleted.
 */
export function listDeletedAnalyses(limit: number): Result<DeletedAnalysis[], DbError> {
    return tryQuery("listDeletedAnalyses", (conn) =>
        // The statement selects each field by name, so the row shape holds.
        conn.query<DeletedAnalysis, [number]>("SELECT id, created_at AS createdAt FROM deleted_analyses ORDER BY created_at, id LIMIT ?").all(limit),
    );
}

// --- Data model: the provenance log ---

/** A log of provenance entries. Its origin names one tree. */
export type ProvLog = { readonly id: number; readonly origin: string };

/** Exported for the plan test. */
export const GET_OPEN_PROV_LOG_SQL = "SELECT id, origin FROM prov_logs WHERE id = (SELECT max(id) FROM prov_logs)";

/** The newest log. It is open, and each other one is closed. */
export function getOpenProvLog(): Result<ProvLog | null, DbError> {
    return tryQuery("getOpenProvLog", (conn) => conn.query<ProvLog, []>(GET_OPEN_PROV_LOG_SQL).get());
}

/** A signed checkpoint of a log: the text `note` signs the tree of the first `treeSize` leaves. */
export type ProvLogCheckpoint = { readonly treeSize: number; readonly note: string };

/** Exported for the plan test. */
export const GET_PROV_LOG_CHECKPOINT_SQL = "SELECT tree_size AS treeSize, note FROM prov_log_checkpoints WHERE log_id = ? ORDER BY tree_size DESC LIMIT 1";

/**
 * The newest checkpoint of a log. Its `treeSize` is the size of the log, and `null` is the size 0, because an append
 * commits its leaves only with their checkpoint. If the rows disagree, the insert triggers refuse the next leaf.
 */
export function getProvLogCheckpoint(logId: number): Result<ProvLogCheckpoint | null, DbError> {
    return tryQuery("getProvLogCheckpoint", (conn) => conn.query<ProvLogCheckpoint, [number]>(GET_PROV_LOG_CHECKPOINT_SQL).get(logId));
}

/** Exported for the plan test. */
export const GET_PROV_LOG_CHECKPOINT_AT_SQL = "SELECT tree_size AS treeSize, note FROM prov_log_checkpoints WHERE log_id = ? AND tree_size = ?";

/**
 * The checkpoint of a log with exactly the size `treeSize`. An append of many leaves has one checkpoint, thus `null` does not
 * say that the log is smaller than `treeSize`.
 */
export function getProvLogCheckpointAt(logId: number, treeSize: number): Result<ProvLogCheckpoint | null, DbError> {
    return tryQuery("getProvLogCheckpointAt", (conn) => conn.query<ProvLogCheckpoint, [number, number]>(GET_PROV_LOG_CHECKPOINT_AT_SQL).get(logId, treeSize));
}

/** Exported for the plan test. */
export const LIST_PROV_LOG_HASHES_SQL = `SELECT j.value AS hash_index, h.hash FROM json_each(?2) j
 LEFT JOIN prov_log_hashes h ON h.log_id = ?1 AND h.hash_index = j.value ORDER BY j.key`;

/** The tree hashes at the stored indexes, in the order of `indexes`. An index with no hash is a `query_failed`, because a shorter list is a wrong proof. */
export function listProvLogHashes(logId: number, indexes: readonly number[]): Result<Uint8Array<ArrayBuffer>[], DbError> {
    if (indexes.length === 0) return ok([]);
    const op = "listProvLogHashes";
    return tryQuery(op, (conn) =>
        conn
            .query<{ hash_index: number; hash: Uint8Array<ArrayBuffer> | null }, [number, string]>(LIST_PROV_LOG_HASHES_SQL)
            .all(logId, JSON.stringify(indexes)),
    ).andThen((rows): Result<Uint8Array<ArrayBuffer>[], DbError> => {
        const hashes: Uint8Array<ArrayBuffer>[] = [];
        for (const { hash_index, hash } of rows) {
            if (hash === null) return err({ type: "query_failed", op, cause: new Error(`the log ${logId} has no tree hash ${hash_index}`) });
            hashes.push(hash);
        }
        return ok(hashes);
    });
}

/** The columns of `prov_log_leaves` that make the leaf record. */
type ProvLogLeafColumns = {
    leaf_index: number;
    kind: string;
    subject_key: Uint8Array;
    subject_seq: number;
    prev_leaf_index: number;
    prev_leaf_hash: Uint8Array;
    commitment: Uint8Array;
};

/** A leaf of the log: its index, and the fields of its record as the kernel has them. Each hash is lowercase hex. */
export type ProvLogLeafRow = {
    readonly leafIndex: number;
    readonly kind: string;
    readonly subjectKey: string;
    readonly subjectSeq: number;
    /** `-1` for the first leaf of a subject. */
    readonly prevLeafIndex: number;
    readonly prevLeafHash: string;
    readonly commitment: string;
};

function provLogLeafFromRow(r: ProvLogLeafColumns): ProvLogLeafRow {
    return {
        leafIndex: r.leaf_index,
        kind: r.kind,
        subjectKey: Buffer.from(r.subject_key).toString("hex"),
        subjectSeq: r.subject_seq,
        prevLeafIndex: r.prev_leaf_index,
        prevLeafHash: Buffer.from(r.prev_leaf_hash).toString("hex"),
        commitment: Buffer.from(r.commitment).toString("hex"),
    };
}

const PROV_LOG_LEAF_COLS = "l.leaf_index, l.kind, l.subject_key, l.subject_seq, l.prev_leaf_index, l.prev_leaf_hash, l.commitment";

/** The absent side of a `LEFT JOIN`. The key of a table is `NOT NULL`, thus a NULL key says that no row joined. */
type NoRow<T> = { [K in keyof T]: null };

/** A subject of a log, for example an analysis. */
export type ProvLogSubject = {
    readonly id: number;
    readonly salt: Uint8Array<ArrayBuffer>;
    /** Its newest leaf. */
    readonly head: ProvLogLeafRow | null;
};

/** The subquery is one lookup at the end of the leaves of the subject. Exported for the plan test. */
export const GET_PROV_LOG_SUBJECT_SQL = `SELECT s.id, s.salt, ${PROV_LOG_LEAF_COLS} FROM prov_log_subjects s
 LEFT JOIN prov_log_leaves l ON l.log_id = s.log_id AND l.subject_key = s.subject_key
  AND l.subject_seq = (SELECT max(subject_seq) FROM prov_log_leaves WHERE log_id = s.log_id AND subject_key = s.subject_key)
 WHERE s.log_id = ? AND s.subject = ?`;

/** The subject with the text `subject`, for example `analysis:<uuid>`, and its newest leaf. An erased subject has no text, thus it is `null`. */
export function getProvLogSubject(logId: number, subject: string): Result<ProvLogSubject | null, DbError> {
    return tryQuery("getProvLogSubject", (conn) => {
        type Row = { id: number; salt: Uint8Array<ArrayBuffer> } & (ProvLogLeafColumns | NoRow<ProvLogLeafColumns>);
        const row = conn.query<Row, [number, string]>(GET_PROV_LOG_SUBJECT_SQL).get(logId, subject);
        return row && { id: row.id, salt: row.salt, head: row.leaf_index === null ? null : provLogLeafFromRow(row) };
    });
}

/**
 * A stored entry of an event, with the nonce and the lowercase hex commitment of its leaf. No commitment covers the columns
 * `event`, `part`, and `parts`. Thus the caller proves `envelope` with `commitment`, and takes the three from its signed text.
 */
export type ProvLogPart = {
    readonly event: string;
    readonly part: number;
    readonly parts: number;
    readonly envelope: string;
    readonly nonce: Uint8Array<ArrayBuffer>;
    readonly commitment: string;
};

/**
 * `IN` is a set, thus an entry that many wanted parts select is read one time. The two lookups read only the unique index,
 * because the entries of one event can have 1.5 GB. Exported for the plan test.
 */
export const LIST_PROV_LOG_PARTS_SQL = `SELECT p.event, p.part, p.parts, p.envelope, p.nonce, l.commitment FROM prov_log_payloads p
 LEFT JOIN prov_log_leaves l ON l.log_id = p.log_id AND l.leaf_index = p.leaf_index
 WHERE p.id IN (SELECT coalesce(
   (SELECT id FROM prov_log_payloads WHERE subject_id = ?1 AND event = value ->> 'event' AND part = value ->> 'part'),
   (SELECT id FROM prov_log_payloads WHERE subject_id = ?1 AND event = value ->> 'event' ORDER BY part LIMIT 1)
  ) FROM json_each(?2))`;

/**
 * For each wanted part its entry, or the entry of the lowest part of its event when the log does not have that part. An event
 * that the log does not have gives nothing. Each entry comes one time, in no fixed order. An entry with no leaf is a
 * `query_failed`, because the caller would append an absent part a second time.
 */
export function listProvLogParts(subjectId: number, wanted: readonly Pick<ProvLogPart, "event" | "part">[]): Result<ProvLogPart[], DbError> {
    if (wanted.length === 0) return ok([]);
    const op = "listProvLogParts";
    type Row = Omit<ProvLogPart, "commitment"> & { commitment: Uint8Array | null };
    return tryQuery(op, (conn) =>
        conn.query<Row, [number, string]>(LIST_PROV_LOG_PARTS_SQL).all(subjectId, JSON.stringify(wanted.map(({ event, part }) => ({ event, part })))),
    ).andThen((rows): Result<ProvLogPart[], DbError> => {
        const found: ProvLogPart[] = [];
        for (const row of rows) {
            if (row.commitment === null) return err({ type: "query_failed", op, cause: new Error(`the part ${row.part} of "${row.event}" has no leaf`) });
            found.push({ ...row, commitment: Buffer.from(row.commitment).toString("hex") });
        }
        return ok(found);
    });
}

/** A leaf with its exact entry and the nonce of its commitment. */
export type ProvLogEntry = ProvLogLeafRow & { readonly envelope: string; readonly nonce: Uint8Array<ArrayBuffer> };

/** One statement, thus the leaves and the head are of one snapshot of the database. Exported for the plan test. */
export const LIST_PROV_LOG_LEAVES_SQL = `SELECT h.head_seq, ${PROV_LOG_LEAF_COLS}, p.envelope, p.nonce FROM (
  SELECT s.log_id, s.subject_key,
   (SELECT coalesce(max(subject_seq), -1) FROM prov_log_leaves WHERE log_id = s.log_id AND subject_key = s.subject_key) AS head_seq
  FROM prov_log_subjects s WHERE s.log_id = ?1 AND s.subject = ?2
 ) h
 LEFT JOIN prov_log_leaves l ON l.log_id = h.log_id AND l.subject_key = h.subject_key AND l.subject_seq > ?3
 LEFT JOIN prov_log_payloads p ON p.log_id = l.log_id AND p.leaf_index = l.leaf_index
 ORDER BY l.subject_seq`;

/**
 * The leaves of a subject after `afterSeq`, in their order, with at most `maxBytes` of entries, but one leaf at least when
 * one exists. `headSeq` is the number of the newest leaf, or `-1`. A leaf with no entry is a `query_failed`, because a
 * shorter page looks like the full history. An erased subject has no text, thus it looks like a subject with no leaf.
 *
 * SQLite gives the rows one by one, thus the read stops after the first entry that does not fit in the page.
 */
export function listProvLogLeaves(
    logId: number,
    subject: string,
    afterSeq: number,
    maxBytes: number,
): Result<{ leaves: ProvLogEntry[]; headSeq: number }, DbError> {
    const op = "listProvLogLeaves";
    return tryQuery(op, (conn): Result<{ leaves: ProvLogEntry[]; headSeq: number }, DbError> => {
        type Payload = { envelope: string; nonce: Uint8Array<ArrayBuffer> };
        type Row = { head_seq: number } & (NoRow<ProvLogLeafColumns & Payload> | (ProvLogLeafColumns & (Payload | NoRow<Payload>)));
        const leaves: ProvLogEntry[] = [];
        let headSeq = -1;
        let bytes = 0;
        // Not `query`: a statement that stops early stays open in the cache of Bun. Then the shared connection reads the old
        // snapshot, no checkpoint ends, and its next write fails with `SQLITE_BUSY_SNAPSHOT`. `finalize` closes it.
        const page = conn.prepare<Row, [number, string, number]>(LIST_PROV_LOG_LEAVES_SQL);
        try {
            for (const row of page.iterate(logId, subject, afterSeq)) {
                headSeq = row.head_seq;
                if (row.leaf_index === null) break;
                if (row.envelope === null)
                    return err({ type: "query_failed", op, cause: new Error(`the leaf ${row.leaf_index} of the log ${logId} has no entry`) });
                bytes += Buffer.byteLength(row.envelope);
                if (leaves.length > 0 && bytes > maxBytes) break;
                leaves.push({ ...provLogLeafFromRow(row), envelope: row.envelope, nonce: row.nonce });
            }
            return ok({ leaves, headSeq });
        } finally {
            page.finalize();
        }
    }).andThen((page) => page);
}

/**
 * The digest is before the size, because the size needs the text in the memory of SQLite. `octet_length` does not, but Bun uses the
 * SQLite of macOS, and the one of macOS 13 does not have it. Exported for the plan test.
 */
export const GET_PROV_LOG_DOCUMENT_SQL =
    "SELECT document FROM prov_log_documents WHERE analysis_id = ?1 AND sha256 = ?2 AND length(CAST(document AS BLOB)) <= ?3";

/**
 * The stored snapshot document of an analysis when its stored digest is `sha256`, in lowercase hex, and it has at most `maxBytes` bytes of
 * UTF-8. Else `null`, also for an analysis with no document. The document can have 256 MiB, thus the caller reads it one time.
 */
export function getProvLogDocument(analysisId: string, sha256: string, maxBytes: number): Result<string | null, DbError> {
    return tryQuery(
        "getProvLogDocument",
        (conn) => conn.query<{ document: string }, [string, string, number]>(GET_PROV_LOG_DOCUMENT_SQL).get(analysisId, sha256, maxBytes)?.document ?? null,
    );
}
