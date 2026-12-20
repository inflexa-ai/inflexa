import type { Database } from "bun:sqlite";
import type { Result } from "neverthrow";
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
import type { Project } from "../types/project.ts";
import type { Analysis, AnalysisId } from "../types/analysis.ts";
import type { PickerPin, RecentFile } from "../types/picker.ts";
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
import { pathBound, pathFormOf, pathSeparator } from "../lib/paths.ts";
import { entryKey } from "../lib/source_entry.ts";
import { asStr256, type IdOrName, type Str256 } from "../lib/types.ts";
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

/** Payload kind stored in `provenance_chain.payload_kind`, structurally identical to `ProvChainPayloadKind` from `@inflexa-ai/prov-kernel`. */
export type ProvenancePayloadKind = "delta" | "legacy_snapshot";

/**
 * A row of the columnar `provenance_chain` table in house column order. The CHECK constraint on
 * `payload_kind` names exactly the members of `ProvenancePayloadKind`, so SQLite refuses any other value.
 */
type ProvenanceChainDbRow = {
    seq: number;
    created_at: number;
    payload_kind: ProvenancePayloadKind;
    payload_json: string;
    prev_chain_hash: string | null;
    chain_hash: string;
    signature: string;
    analysis_id: string;
};

/** One immutable signed link in `provenance_chain`, structurally compatible with `ProvChainLink` from `@inflexa-ai/prov-kernel`. */
export type ProvenanceChainRow = {
    /** 1-based contiguous sequence number within the analysis. */
    seq: number;
    /** Epoch milliseconds when the link was committed. */
    createdAt: number;
    /** Whether `payloadJson` holds an incremental delta batch or a migrated pre-chain snapshot. */
    payloadKind: ProvenancePayloadKind;
    /** Signed PROV-JSON chunk bytes covered by `chainHash`. */
    payloadJson: string;
    /** `chainHash` of link `seq - 1`, or `null` at genesis (`seq = 1`). */
    prevChainHash: string | null;
    /** Hex SHA-256 chain digest over `bytes(prevChainHash) || bytes(payloadJson)`. */
    chainHash: string;
    /** 128-character hex Ed25519 signature over `chainHash`. */
    signature: string;
    /** Owning analysis id (`analyses.id`). */
    analysisId: string;
};

const PROVENANCE_CHAIN_COLS = "seq, created_at, payload_kind, payload_json, prev_chain_hash, chain_hash, signature, analysis_id";

function provenanceChainFromRow(r: ProvenanceChainDbRow): ProvenanceChainRow {
    return {
        seq: r.seq,
        createdAt: r.created_at,
        payloadKind: r.payload_kind,
        payloadJson: r.payload_json,
        prevChainHash: r.prev_chain_hash,
        chainHash: r.chain_hash,
        signature: r.signature,
        analysisId: r.analysis_id,
    };
}

/** Tip of an analysis's provenance chain (`seq` and `chainHash`). */
export type ProvenanceChainHead = {
    /** Highest committed 1-based sequence number. */
    seq: number;
    /** Hex SHA-256 chain digest at `seq`. */
    chainHash: string;
};

/** A row of the columnar `provenance_pending_events` spool table in house column order. */
type PendingProvenanceEventDbRow = {
    id: number;
    created_at: number;
    delta_json: string;
    analysis_id: string;
};

/** One crash-durable unsealed PROV-JSON event delta waiting in `provenance_pending_events`. */
export type PendingProvenanceEvent = {
    /** Strictly monotonic autoincrement spool id. */
    id: number;
    /** Epoch milliseconds when the event was spooled. */
    createdAt: number;
    /** Single-event delta PROV-JSON text. */
    deltaJson: string;
    /** Owning analysis id (`analyses.id`). */
    analysisId: string;
};

const PENDING_PROVENANCE_COLS = "id, created_at, delta_json, analysis_id";

function pendingProvenanceFromRow(r: PendingProvenanceEventDbRow): PendingProvenanceEvent {
    return {
        id: r.id,
        createdAt: r.created_at,
        deltaJson: r.delta_json,
        analysisId: r.analysis_id,
    };
}

/** How many unsealed spooled event deltas remain in `provenance_pending_events` for an analysis. */
export function countPendingProvenanceEvents(analysisId: string): Result<number, DbError> {
    return tryQuery("countPendingProvenanceEvents", (conn) => {
        const row = conn.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM provenance_pending_events WHERE analysis_id = ?").get(analysisId);
        return row?.n ?? 0;
    });
}

/** Distinct analysis ids that currently have unsealed rows in `provenance_pending_events`, sorted by `analysis_id`. */
export function listAnalysesWithPendingProvenance(): Result<string[], DbError> {
    return tryQuery("listAnalysesWithPendingProvenance", (conn) => {
        const rows = conn.query<{ analysis_id: string }, []>("SELECT DISTINCT analysis_id FROM provenance_pending_events ORDER BY analysis_id").all();
        return rows.map((r) => r.analysis_id);
    });
}

/** Highest committed provenance chain link head for one analysis. */
export type ProvenanceAnalysisHead = {
    /** Owning analysis id (`analyses.id`). */
    readonly analysisId: string;
    /** Highest committed 1-based sequence number. */
    readonly seq: number;
    /** Hex SHA-256 chain digest at `seq`. */
    readonly chainHash: string;
};

/**
 * Highest-`seq` `(analysisId, seq, chainHash)` for every analysis that has at least one row in
 * `provenance_chain`, ordered by `analysis_id ASC`. Scans the covering PK index for `MAX(seq)`
 * and performs one reverse PK seek per analysis for `chain_hash`, with no temp B-tree sort.
 */
export function listProvenanceChainHeads(): Result<ProvenanceAnalysisHead[], DbError> {
    return tryQuery("listProvenanceChainHeads", (conn) => {
        const rows = conn
            .query<{ analysis_id: string; seq: number; chain_hash: string }, []>(
                `SELECT pc.analysis_id,
                        MAX(pc.seq) AS seq,
                        (SELECT p.chain_hash
                         FROM provenance_chain p
                         WHERE p.analysis_id = pc.analysis_id
                         ORDER BY p.seq DESC
                         LIMIT 1) AS chain_hash
                 FROM provenance_chain pc
                 GROUP BY pc.analysis_id
                 ORDER BY pc.analysis_id ASC`,
            )
            .all();
        return rows.map((r) => ({
            analysisId: r.analysis_id,
            seq: r.seq,
            chainHash: r.chain_hash,
        }));
    });
}

/**
 * Execute multiple read statements against one SQLite WAL snapshot inside a single DEFERRED
 * transaction (`BEGIN` ... `COMMIT`), rolling back on throw. When `conn` is already inside an
 * outer transaction, runs directly on that existing snapshot.
 */
function withReadSnapshot<T>(conn: Database, fn: (conn: Database) => T): T {
    if (conn.inTransaction) return fn(conn);
    conn.run("BEGIN");
    try {
        const result = fn(conn);
        conn.run("COMMIT");
        return result;
    } catch (cause) {
        try {
            conn.run("ROLLBACK");
        } catch {
            // Connection already closed or rolled back; propagate the original failure.
        }
        throw cause;
    }
}

/**
 * Single-snapshot read of every SQLite provenance table needed to verify an analysis:
 * ordered `provenance_chain` links, legacy `analyses.provenance*` columns, and pending/drop counts.
 */
export type AnalysisVerificationSnapshot = {
    /** Signed provenance chain links in contiguous `seq ASC` order. */
    readonly links: readonly ProvenanceChainRow[];
    /** Pre-migration `analyses.provenance` column, or `null` when absent or cleared. */
    readonly legacyProvenance: string | null;
    /** Pre-migration `analyses.provenance_prev_chain_hash` column, or `null`. */
    readonly legacyPrevChainHash: string | null;
    /** Pre-migration `analyses.provenance_chain_hash` column, or `null`. */
    readonly legacyChainHash: string | null;
    /** Pre-migration `analyses.provenance_signature` column, or `null`. */
    readonly legacySignature: string | null;
    /** Count of unsealed rows in `provenance_pending_events` at this snapshot. */
    readonly pendingCount: number;
    /** Count of drop records in `provenance_drops` at this snapshot. */
    readonly droppedCount: number;
};

/**
 * Read an analysis's legacy `analyses.provenance*` columns, ordered `provenance_chain` links,
 * `provenance_pending_events` count, and `provenance_drops` count inside one SQLite `BEGIN`
 * read transaction so concurrent commits cannot tear the snapshot. Returns `null` when the
 * `analyses` row does not exist.
 */
export function getAnalysisVerificationSnapshot(id: string): Result<AnalysisVerificationSnapshot | null, DbError> {
    return tryQuery("getAnalysisVerificationSnapshot", (conn) =>
        withReadSnapshot(conn, (tx) => {
            const analysisRow = tx
                .query<
                    {
                        provenance: string | null;
                        provenance_prev_chain_hash: string | null;
                        provenance_chain_hash: string | null;
                        provenance_signature: string | null;
                        pending_count: number;
                        dropped_count: number;
                    },
                    [string]
                >(
                    `SELECT provenance, provenance_prev_chain_hash, provenance_chain_hash, provenance_signature,
                            (SELECT COUNT(*) FROM provenance_pending_events WHERE analysis_id = analyses.id) AS pending_count,
                            (SELECT COUNT(*) FROM provenance_drops WHERE analysis_id = analyses.id) AS dropped_count
                     FROM analyses
                     WHERE id = ?`,
                )
                .get(id);
            if (analysisRow === null) return null;
            const linkRows = tx
                .query<ProvenanceChainDbRow, [string]>(`SELECT ${PROVENANCE_CHAIN_COLS} FROM provenance_chain WHERE analysis_id = ? ORDER BY seq ASC`)
                .all(id);
            return {
                links: linkRows.map(provenanceChainFromRow),
                legacyProvenance: analysisRow.provenance,
                legacyPrevChainHash: analysisRow.provenance_prev_chain_hash,
                legacyChainHash: analysisRow.provenance_chain_hash,
                legacySignature: analysisRow.provenance_signature,
                pendingCount: analysisRow.pending_count,
                droppedCount: analysisRow.dropped_count,
            };
        }),
    );
}

/**
 * Single-snapshot read of an analysis row, its ordered `provenance_chain` links, its unsealed
 * `provenance_pending_events` spool rows, and its legacy `analyses.provenance*` columns.
 */
export type AnalysisRecorderSnapshot = {
    /** Analysis entity metadata for building the PROV subject. */
    readonly analysis: Analysis;
    /** Signed provenance chain links in contiguous `seq ASC` order. */
    readonly links: readonly ProvenanceChainRow[];
    /** Unsealed spooled event deltas in monotonic `id ASC` order. */
    readonly pendingRows: readonly PendingProvenanceEvent[];
    /** Pre-migration `analyses.provenance` column, or `null` when absent or cleared. */
    readonly legacyProvenance: string | null;
    /** Pre-migration `analyses.provenance_prev_chain_hash` column, or `null`. */
    readonly legacyPrevChainHash: string | null;
    /** Pre-migration `analyses.provenance_chain_hash` column, or `null`. */
    readonly legacyChainHash: string | null;
    /** Pre-migration `analyses.provenance_signature` column, or `null`. */
    readonly legacySignature: string | null;
};

/**
 * Read an analysis row, its ordered `provenance_chain` links, its pending spool rows, and its
 * legacy `analyses.provenance*` columns inside one SQLite `BEGIN` read transaction so concurrent
 * commits cannot tear the recorder's initial state. Returns `null` when the `analyses` row does
 * not exist.
 */
export function getAnalysisRecorderSnapshot(id: string): Result<AnalysisRecorderSnapshot | null, DbError> {
    return tryQuery("getAnalysisRecorderSnapshot", (conn) =>
        withReadSnapshot(conn, (tx) => {
            const analysisRow = tx
                .query<
                    AnalysisRow & {
                        provenance: string | null;
                        provenance_prev_chain_hash: string | null;
                        provenance_chain_hash: string | null;
                        provenance_signature: string | null;
                    },
                    [string]
                >(
                    `SELECT ${ANALYSIS_COLS}, provenance, provenance_prev_chain_hash, provenance_chain_hash, provenance_signature
                     FROM analyses
                     WHERE id = ?`,
                )
                .get(id);
            if (analysisRow === null) return null;
            const linkRows = tx
                .query<ProvenanceChainDbRow, [string]>(`SELECT ${PROVENANCE_CHAIN_COLS} FROM provenance_chain WHERE analysis_id = ? ORDER BY seq ASC`)
                .all(id);
            const pendingDbRows = tx
                .query<PendingProvenanceEventDbRow, [string]>(
                    `SELECT ${PENDING_PROVENANCE_COLS} FROM provenance_pending_events WHERE analysis_id = ? ORDER BY id ASC`,
                )
                .all(id);
            return {
                analysis: analysisFromRow(analysisRow),
                links: linkRows.map(provenanceChainFromRow),
                pendingRows: pendingDbRows.map(pendingProvenanceFromRow),
                legacyProvenance: analysisRow.provenance,
                legacyPrevChainHash: analysisRow.provenance_prev_chain_hash,
                legacyChainHash: analysisRow.provenance_chain_hash,
                legacySignature: analysisRow.provenance_signature,
            };
        }),
    );
}

/**
 * Single-snapshot `O(|batch|)` read of an analysis's provenance chain head, optional hash at an
 * external head anchor sequence, pending spool rows, and legacy `analyses.provenance*` columns.
 */
export type ProvenanceFlushSnapshot = {
    /** Highest committed link head, or `null` when the chain is empty. */
    readonly head: ProvenanceChainHead | null;
    /** Stored `chain_hash` at `anchorSeq`, or `null` when `anchorSeq` is `null` or absent. */
    readonly hashAtAnchor: string | null;
    /** Unsealed spooled event deltas in monotonic `id ASC` order. */
    readonly pendingRows: readonly PendingProvenanceEvent[];
    /** Pre-migration `analyses.provenance` column, or `null` when absent or cleared. */
    readonly legacyProvenance: string | null;
    /** Pre-migration `analyses.provenance_prev_chain_hash` column, or `null`. */
    readonly legacyPrevChainHash: string | null;
    /** Pre-migration `analyses.provenance_chain_hash` column, or `null`. */
    readonly legacyChainHash: string | null;
    /** Pre-migration `analyses.provenance_signature` column, or `null`. */
    readonly legacySignature: string | null;
};

/**
 * Read an analysis's legacy `analyses.provenance*` columns, chain head, optional chain hash at
 * `anchorSeq`, and pending spool rows inside one SQLite `BEGIN` read transaction so a flush seals
 * against a consistent snapshot without scanning historical chain payloads. Returns `null` when
 * the `analyses` row does not exist.
 */
export function getProvenanceFlushSnapshot(analysisId: string, anchorSeq: number | null): Result<ProvenanceFlushSnapshot | null, DbError> {
    return tryQuery("getProvenanceFlushSnapshot", (conn) =>
        withReadSnapshot(conn, (tx) => {
            const analysisRow = tx
                .query<
                    {
                        provenance: string | null;
                        provenance_prev_chain_hash: string | null;
                        provenance_chain_hash: string | null;
                        provenance_signature: string | null;
                    },
                    [string]
                >("SELECT provenance, provenance_prev_chain_hash, provenance_chain_hash, provenance_signature FROM analyses WHERE id = ?")
                .get(analysisId);
            if (analysisRow === null) return null;
            const headRow = tx
                .query<{ seq: number; chain_hash: string }, [string]>(
                    "SELECT seq, chain_hash FROM provenance_chain WHERE analysis_id = ? ORDER BY seq DESC LIMIT 1",
                )
                .get(analysisId);
            const hashAtAnchor =
                anchorSeq === null
                    ? null
                    : (tx
                          .query<{ chain_hash: string }, [string, number]>("SELECT chain_hash FROM provenance_chain WHERE analysis_id = ? AND seq = ?")
                          .get(analysisId, anchorSeq)?.chain_hash ?? null);
            const pendingDbRows = tx
                .query<PendingProvenanceEventDbRow, [string]>(
                    `SELECT ${PENDING_PROVENANCE_COLS} FROM provenance_pending_events WHERE analysis_id = ? ORDER BY id ASC`,
                )
                .all(analysisId);
            return {
                head: headRow === null ? null : { seq: headRow.seq, chainHash: headRow.chain_hash },
                hashAtAnchor,
                pendingRows: pendingDbRows.map(pendingProvenanceFromRow),
                legacyProvenance: analysisRow.provenance,
                legacyPrevChainHash: analysisRow.provenance_prev_chain_hash,
                legacyChainHash: analysisRow.provenance_chain_hash,
                legacySignature: analysisRow.provenance_signature,
            };
        }),
    );
}

/** Single-snapshot read of analysis existence and stored chain hashes needed to validate an external head anchor. */
export type ProvenanceAnchorCheckSnapshot = {
    /** `true` when the `analyses` row exists at this snapshot. */
    readonly analysisExists: boolean;
    /** Stored `chain_hash` at `nextSeq`, or `null` when absent (or when the analysis does not exist). */
    readonly hashAtNext: string | null;
    /** Stored `chain_hash` at `existingSeq`, or `null` when `existingSeq` is `null` or absent. */
    readonly hashAtExisting: string | null;
};

/**
 * Check whether `analysisId` exists and read the stored `chain_hash` at `nextSeq` and optional
 * `existingSeq` inside one SQLite `BEGIN` read transaction. Reuses `hashAtNext` without a second
 * seek when `existingSeq === nextSeq`.
 */
export function getProvenanceAnchorCheckSnapshot(
    analysisId: string,
    nextSeq: number,
    existingSeq: number | null,
): Result<ProvenanceAnchorCheckSnapshot, DbError> {
    return tryQuery("getProvenanceAnchorCheckSnapshot", (conn) =>
        withReadSnapshot(conn, (tx) => {
            const existsRow = tx.query<{ ok: number }, [string]>("SELECT 1 AS ok FROM analyses WHERE id = ?").get(analysisId);
            if (existsRow === null) {
                return { analysisExists: false, hashAtNext: null, hashAtExisting: null };
            }
            const hashAtNext =
                tx
                    .query<{ chain_hash: string }, [string, number]>("SELECT chain_hash FROM provenance_chain WHERE analysis_id = ? AND seq = ?")
                    .get(analysisId, nextSeq)?.chain_hash ?? null;
            const hashAtExisting =
                existingSeq === null
                    ? null
                    : existingSeq === nextSeq
                      ? hashAtNext
                      : (tx
                            .query<{ chain_hash: string }, [string, number]>("SELECT chain_hash FROM provenance_chain WHERE analysis_id = ? AND seq = ?")
                            .get(analysisId, existingSeq)?.chain_hash ?? null);
            return { analysisExists: true, hashAtNext, hashAtExisting };
        }),
    );
}

/**
 * Lightweight single-snapshot provenance metadata for read-side cache validation without
 * loading historical `payload_json` blobs until the caller invokes `loadPayloads`.
 */
export type AnalysisProvenanceMetaSnapshot = {
    /** Highest committed chain link metadata (without `payload_json`), or `null` when the chain is empty. */
    readonly head: {
        /** Highest committed 1-based sequence number. */
        readonly seq: number;
        /** `chainHash` of link `seq - 1`, or `null` at genesis (`seq = 1`). */
        readonly prevChainHash: string | null;
        /** Hex SHA-256 chain digest at `seq`. */
        readonly chainHash: string;
        /** 128-character hex Ed25519 signature over `chainHash`. */
        readonly signature: string;
    } | null;
    /** Stored `chain_hash` at `anchorSeq`, or `null` when `anchorSeq` is `null` or absent. */
    readonly hashAtAnchor: string | null;
    /** Pre-migration `analyses.provenance` column, or `null` when absent or cleared. */
    readonly legacyProvenance: string | null;
    /** Pre-migration `analyses.provenance_prev_chain_hash` column, or `null`. */
    readonly legacyPrevChainHash: string | null;
    /** Pre-migration `analyses.provenance_chain_hash` column, or `null`. */
    readonly legacyChainHash: string | null;
    /** Pre-migration `analyses.provenance_signature` column, or `null`. */
    readonly legacySignature: string | null;
    /** Count of unsealed rows in `provenance_pending_events` at this snapshot. */
    readonly pendingCount: number;
};

/**
 * Read an analysis's provenance metadata (legacy columns, `pendingCount`, chain head without
 * `payload_json`, and optional `hashAtAnchor`) inside one SQLite `BEGIN` read transaction and
 * invoke `resolve(meta, loadPayloads)` before committing. Calling `loadPayloads()` synchronously
 * inside `resolve` reads every `payload_json` in `seq ASC` order from the exact same WAL
 * snapshot, while a cache hit skips payload I/O entirely. Returns `null` without calling
 * `resolve` when the `analyses` row does not exist.
 */
export function withAnalysisProvenanceReadSnapshot<T>(
    id: string,
    anchorSeq: number | null,
    resolve: (meta: AnalysisProvenanceMetaSnapshot, loadPayloads: () => string[]) => T,
): Result<T | null, DbError> {
    return tryQuery("withAnalysisProvenanceReadSnapshot", (conn) =>
        withReadSnapshot(conn, (tx) => {
            const analysisRow = tx
                .query<
                    {
                        provenance: string | null;
                        provenance_prev_chain_hash: string | null;
                        provenance_chain_hash: string | null;
                        provenance_signature: string | null;
                        pending_count: number;
                    },
                    [string]
                >(
                    `SELECT provenance, provenance_prev_chain_hash, provenance_chain_hash, provenance_signature,
                            (SELECT COUNT(*) FROM provenance_pending_events WHERE analysis_id = analyses.id) AS pending_count
                     FROM analyses
                     WHERE id = ?`,
                )
                .get(id);
            if (analysisRow === null) return null;
            const headRow = tx
                .query<
                    {
                        seq: number;
                        prev_chain_hash: string | null;
                        chain_hash: string;
                        signature: string;
                    },
                    [string]
                >("SELECT seq, prev_chain_hash, chain_hash, signature FROM provenance_chain WHERE analysis_id = ? ORDER BY seq DESC LIMIT 1")
                .get(id);
            const head =
                headRow === null
                    ? null
                    : {
                          seq: headRow.seq,
                          prevChainHash: headRow.prev_chain_hash,
                          chainHash: headRow.chain_hash,
                          signature: headRow.signature,
                      };
            const hashAtAnchor =
                anchorSeq === null
                    ? null
                    : head !== null && anchorSeq === head.seq
                      ? head.chainHash
                      : (tx
                            .query<{ chain_hash: string }, [string, number]>("SELECT chain_hash FROM provenance_chain WHERE analysis_id = ? AND seq = ?")
                            .get(id, anchorSeq)?.chain_hash ?? null);
            const meta: AnalysisProvenanceMetaSnapshot = {
                head,
                hashAtAnchor,
                legacyProvenance: analysisRow.provenance,
                legacyPrevChainHash: analysisRow.provenance_prev_chain_hash,
                legacyChainHash: analysisRow.provenance_chain_hash,
                legacySignature: analysisRow.provenance_signature,
                pendingCount: analysisRow.pending_count,
            };
            const loadPayloads = (): string[] =>
                tx
                    .query<{ payload_json: string }, [string]>("SELECT payload_json FROM provenance_chain WHERE analysis_id = ? ORDER BY seq ASC")
                    .all(id)
                    .map((r) => r.payload_json);
            return resolve(meta, loadPayloads);
        }),
    );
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

/** How many subscriptions a flight still carries. The owner stops the flight when this reaches zero. */
export function countStoreFlightSubscribers(flightId: string): Result<number, DbError> {
    return tryQuery("countStoreFlightSubscribers", (conn) => {
        const row = conn.query<{ n: number }, [string]>("SELECT COUNT(*) AS n FROM package_store_flight_subscriptions WHERE flight_id = ?").get(flightId);
        return row?.n ?? 0;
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
    };
}

/** A row of `source_items` as a page reads it. */
type ItemRow = { id: string; created_at: number; updated_at: number; path: string; entry: string; is_dir: number };

function itemFromRow(r: ItemRow): SourceItem {
    return { id: r.id, createdAt: r.created_at, updatedAt: r.updated_at, path: r.path, entry: r.entry, isDir: r.is_dir === 1 };
}

/** An item of a page with the outcome of its last pass, or `null` when it had no pass. The list applies the string rules to such an item. */
export type ItemPageItem = { item: SourceItem; outcome: ItemOutcome | null };

/**
 * The page of the live items of the Local files source of a project, in the order of `entry_key`. The subquery skips the
 * offset on the partial `idx_source_items_live`, which holds no tombstone, and the page joins only its own rows by rowid
 * and then the state of each row. The form that joins before the offset is 20 times slower at a deep offset. Exported for
 * the plan test.
 */
export const LIST_ITEMS_SQL = `SELECT i.id, i.created_at, i.updated_at, i.path, i.entry, i.is_dir,
        t.state, t.rule, t.reason, t.staged_files, t.staged_bytes, t.skipped_files, t.refused_files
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
export type WalkItem = { id: string; path: string; entry: string; isDir: boolean; walkKey: string };

/**
 * The page of the live items of a source after a walk key, in the order of the walk: the byte order of the record
 * keys, where a folder item sorts by its entry and then `/`. The expression must be the text of the index
 * `idx_source_items_walk`, else the planner does not use the index. Exported for the plan test.
 */
export const LIST_WALK_ITEMS_SQL = `SELECT id, path, entry, is_dir, iif(is_dir, entry || '/', entry) AS walk_key FROM source_items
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
            .query<{ id: string; path: string; entry: string; is_dir: number; walk_key: string }, [string, string, number]>(LIST_WALK_ITEMS_SQL)
            .all(sourceId, afterWalkKey, limit);
        return rows.map((r) => ({ id: r.id, path: r.path, entry: r.entry, isDir: r.is_dir === 1, walkKey: r.walk_key }));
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
export type LiveItem = Pick<SourceItem, "id" | "path" | "entry" | "isDir">;

type LiveItemRow = { id: string; path: string; entry: string; is_dir: number };

function liveItemFromRow(r: LiveItemRow): LiveItem {
    return { id: r.id, path: r.path, entry: r.entry, isDir: r.is_dir === 1 };
}

/**
 * The live item of a source whose entry is a prefix of a record path, at a `/` or at the end. The candidates ride as
 * a JSON array of `{ e, k }` (the entry and its key) in `?2`. The `CROSS JOIN` makes the candidates the outer loop, thus
 * each one probes the index of the entry by its key: a plain `JOIN` lets the planner, which has no statistics, walk the
 * source instead. The test on `entry` makes the match exact: the key folds the case, but a record path names its entry as
 * stored. `w` is 1 for the candidate that is the whole record path: a proper prefix matches a folder item only, because
 * a file has nothing below it. Exported for the plan test.
 */
export const ITEM_OF_RECORD_PATH_SQL = `SELECT i.id, i.path, i.entry, i.is_dir FROM json_each(?2) c
 CROSS JOIN source_items i ON i.source_id = ?1 AND i.entry_key = c.value ->> 'k' AND i.removed_at IS NULL
 WHERE i.entry = c.value ->> 'e' AND (i.is_dir = 1 OR c.value ->> 'w' = 1)`;

/**
 * The live item of a source whose entry is `recordPath` or a folder above it: `a/b/c.csv` gives the item with the entry
 * `a/b/c.csv`, `a/b`, or `a`. No entry is above another entry of a source (decision 3), thus at most one item matches,
 * and one statement reads the candidates, the prefixes of the record path at each `/`. A tombstone is not an item.
 */
export function getItemOfRecordPath(sourceId: string, recordPath: string): Result<LiveItem | null, DbError> {
    return tryQuery("getItemOfRecordPath", (conn) => {
        const candidates: { e: string; k: string; w: 0 | 1 }[] = [];
        for (let at = recordPath.indexOf("/", 1); ; at = recordPath.indexOf("/", at + 1)) {
            const entry = at === -1 ? recordPath : recordPath.slice(0, at);
            // An entry never starts with `/` and has no empty segment, thus a prefix that does matches nothing.
            if (entry !== "") candidates.push({ e: entry, k: entryKey(entry), w: at === -1 ? 1 : 0 });
            if (at === -1) break;
        }
        if (candidates.length === 0) return null;
        // The statement selects each column of the row type by name, so the row shape below holds.
        const row = conn.query<LiveItemRow, [string, string]>(ITEM_OF_RECORD_PATH_SQL).get(sourceId, JSON.stringify(candidates));
        return row === null ? null : liveItemFromRow(row);
    });
}

/** The count of paths that one statement of {@link listLiveItemPaths} reads. */
export const LIVE_ITEM_PATHS_CHUNK = 1000;

/**
 * The live items of the Local files source of a project at the paths of one chunk, in `?2` as a JSON array. The `CROSS JOIN`
 * makes the paths the outer loop, thus each one probes `uq_source_items_path`, which holds live rows only. A plain `JOIN` walks the
 * source for each path: 130 ms for 1000 paths in 300000 items, against 0.5 ms. Exported for the plan test.
 */
export const LIST_LIVE_ITEM_PATHS_SQL = `SELECT i.path, i.is_dir FROM json_each(?2) j
 CROSS JOIN source_items i ON i.path = j.value AND i.removed_at IS NULL
 WHERE i.source_id = (SELECT id FROM sources WHERE project_id = ?1 AND kind = 'local')`;

/**
 * Of `paths`, the ones that are the path of a live item of the Local files source of a project, each with its `isDir`,
 * in one statement for each chunk of {@link LIVE_ITEM_PATHS_CHUNK} paths on `uq_source_items_path`. The paths ride as one
 * JSON array parameter, thus no list passes the ceiling of bound parameters. A path that is no item, and the path of a
 * tombstone, is not in the map. An empty list sends no query.
 */
export function listLiveItemPaths(projectId: string, paths: readonly string[]): Result<Map<string, boolean>, DbError> {
    return tryQuery("listLiveItemPaths", (conn) => {
        const distinct = [...new Set(paths)];
        const live = new Map<string, boolean>();
        for (let from = 0; from < distinct.length; from += LIVE_ITEM_PATHS_CHUNK) {
            // The statement selects each column of the row type by name, so the row shape below holds.
            const rows = conn
                .query<{ path: string; is_dir: number }, [string, string]>(LIST_LIVE_ITEM_PATHS_SQL)
                .all(projectId, JSON.stringify(distinct.slice(from, from + LIVE_ITEM_PATHS_CHUNK)));
            for (const r of rows) live.set(r.path, r.is_dir === 1);
        }
        return live;
    });
}

/** The live item by its id, when it is in the Local files source of a project. Exported for the plan test. */
export const LIVE_ITEM_SQL = `SELECT i.id, i.path, i.entry, i.is_dir FROM source_items i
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

/**
 * The state of a source and the report of its last pass, in one statement, or `null` when the source has no state row:
 * the next pass is its first pass. The report is JSON text, and the pass owns its shape.
 */
export function getSourceState(sourceId: string): Result<{ state: SourceState; reportJson: string | null; blocked: boolean } | null, DbError> {
    return tryQuery("getSourceState", (conn) => {
        const row = conn
            .query<{ staged_bytes: number; profile_pending: number; report: string | null; blocked: number }, [string]>(
                `SELECT st.staged_bytes, st.profile_pending, r.report, st.blocked
                 FROM source_states st LEFT JOIN source_reports r ON r.source_id = st.source_id
                 WHERE st.source_id = ?1`,
            )
            .get(sourceId);
        if (row === null) return null;
        return { state: { stagedBytes: row.staged_bytes, profilePending: row.profile_pending === 1 }, reportJson: row.report, blocked: row.blocked === 1 };
    });
}

/** The whole report of the last pass of a source, with its paths, as JSON text, or `null` with no report. Only the detail of one source reads it. */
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

/** The ids of the sources whose profile waits. The partial `idx_source_states_pending` holds an entry only while a mark is set. Exported for the plan test. */
export const LIST_PENDING_PROFILES_SQL = "SELECT source_id FROM source_states WHERE profile_pending = 1";

/**
 * The ids of the sources whose profile waits, in one scan of the partial index `idx_source_states_pending`, thus the
 * read follows the count of the marks and not the count of the sources.
 */
export function listPendingProfiles(): Result<string[], DbError> {
    return tryQuery("listPendingProfiles", (conn) => {
        // The statement selects `source_id` by name, so the row shape below holds.
        return conn
            .query<{ source_id: string }, []>(LIST_PENDING_PROFILES_SQL)
            .all()
            .map((r) => r.source_id);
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

const LIST_PROJECTS_UNDER_SQL = `SELECT DISTINCT s.project_id FROM sources s CROSS JOIN source_items i INDEXED BY uq_source_items_path
 WHERE i.source_id = s.id AND i.removed_at IS NULL AND ${underPathSql("i.path", "$prefix")}
 ORDER BY s.project_id`;

/** Distinct project ids holding live items at or under `prefix` on a true path boundary, in sorted order for lock acquisition. */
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

/** Another analysis of the project of an analysis, with the cached path of its folder. */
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
 * The other analyses of a project, the newest activity first, with the id to break a tie, at most `limit`, in one
 * statement on `idx_analyses_project_activity` with no sort. It leaves out an analysis with a legacy mark, until the
 * legacy move deletes the mark, and an analysis whose anchor row is gone, because its workspace root is not known.
 * The range stops at `limit` kept rows, thus each marked analysis above the last kept row is read too. It reads no
 * file system.
 */
export function listProjectSiblings(projectId: string, analysisId: string, limit: number): Result<ProjectSibling[], DbError> {
    return tryQuery("listProjectSiblings", (conn) => {
        const rows = conn
            .query<ProjectSiblingRow, [string, string, number]>(
                `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path
                 FROM analyses a JOIN anchors n ON n.id = a.anchor_id
                 WHERE a.project_id = ?1 AND a.id <> ?2
                   AND NOT EXISTS (SELECT 1 FROM legacy_input_moves m WHERE m.analysis_id = a.id)
                 ORDER BY a.last_activity_at DESC, a.id DESC LIMIT ?3`,
            )
            .all(projectId, analysisId, limit);
        return rows.map(projectSiblingFromRow);
    });
}

/**
 * The analyses among `ids` that {@link listProjectSiblings} can give: another analysis of the project, with no legacy
 * mark and with an anchor row, the newest activity first, in one statement. An id of another project, the own id, a
 * marked id, and an unknown id give no row. An empty list sends no query.
 *
 * The `CROSS JOIN` fixes `json_each` as the outer loop, thus each id probes the primary key of `analyses`. The
 * database has no statistics, and with a plain `JOIN` SQLite drives from `idx_analyses_project_activity` and reads
 * each analysis of the project. The sort reads only the rows of the ids.
 */
export function listAskedSiblings(projectId: string, analysisId: string, ids: readonly string[]): Result<ProjectSibling[], DbError> {
    return tryQuery("listAskedSiblings", (conn) => {
        const param = jsonIdsParam(ids);
        if (param === null) return [];
        const rows = conn
            .query<ProjectSiblingRow, [string, string, string]>(
                `SELECT a.id, a.name, a.slug, a.last_activity_at, n.cached_path
                 FROM json_each(?3) j CROSS JOIN analyses a ON a.id = j.value
                 JOIN anchors n ON n.id = a.anchor_id
                 WHERE a.project_id = ?1 AND a.id <> ?2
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
