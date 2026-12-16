/**
 * `cortex_artifacts` operations — artifact upsert, lookup, and file-id
 * reconciliation.
 */

import type { ResultAsync } from "neverthrow";
import type { QueryConfig } from "pg";

import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentAt } from "../lib/present.js";
import type { Querier } from "./db.js";
import { deleteFileIndexSessionRows, deleteFileIndexSessionRowsUnder } from "./file-index.js";
import { ArtifactRole, ArtifactRowSchema, ArtifactTemplateSchema, type ArtifactOwnerKind, type ArtifactRow, type ArtifactTemplate } from "./schema.js";

/**
 * One row of a registration. An `input` row has no run and no step, and the analysis owns it. Each other role is the
 * output of a step, and it names its run and its step.
 */
export type RegisterArtifactInput = {
    resourceId: string;
    path: string;
    hash: string;
    size: number;
    fileType?: string | null;
    /**
     * Upstream file identity. Left null for `step_output` rows: their `file_id` is
     * assigned after upload-sync.
     */
    fileId?: string | null;
    /** The template that rendered the file: set on the row of a script that `run_template` wrote. */
    template?: ArtifactTemplate | null;
} & (
    | { role: Extract<ArtifactRole, "input">; sourceStep?: null; sourceRun?: null }
    | { role: Exclude<ArtifactRole, "input">; sourceStep: string; sourceRun: string }
);

/** The owner kind of a registered row, from the placeholder of its `source_run`: the run, or the analysis for an `input` row. */
function ownerKindOf(sourceRun: string): string {
    return `CASE WHEN ${sourceRun}::text IS NULL THEN 'analysis' ELSE 'run' END`;
}

const COLS_PER_ROW = 11;

/**
 * Rows per INSERT statement. The Postgres extended protocol carries the Bind
 * message's parameter count as an Int16, so a statement is capped at 65,535
 * bind parameters — beyond that the count silently wraps and the server
 * rejects with 08P01 ("bind message has N parameter formats but 0
 * parameters"). 1,000 rows × 11 columns stays an order of magnitude under the
 * cap while keeping round-trips negligible even for a large manifest.
 */
const ROWS_PER_STATEMENT = 1_000;

/**
 * Batched upsert — writes entries in multi-row `INSERT ... VALUES` statements
 * of at most {@link ROWS_PER_STATEMENT} rows. A step manifest has no fixed
 * bound: a step can write tens of thousands of files.
 * Chunks run sequentially without a wrapping transaction: the upsert is
 * idempotent per row (`ON CONFLICT ... DO UPDATE`), so a failure between
 * chunks is healed by the caller's retry re-upserting the same manifest.
 * The run of a row owns it, also when a session owned the row of its path, and the analysis owns an `input` row.
 */
export function upsertArtifacts(pool: Querier, entries: RegisterArtifactInput[]): ResultAsync<void, DbError> {
    const now = new Date().toISOString();
    return tryMutation("artifacts.upsertArtifacts", async () => {
        for (let start = 0; start < entries.length; start += ROWS_PER_STATEMENT) {
            const chunk = entries.slice(start, start + ROWS_PER_STATEMENT);
            const placeholders = chunk
                .map((_, i) => {
                    const base = i * COLS_PER_ROW;
                    return (
                        `($${base + 1}, $${base + 2}, $${base + 3}, $${base + 4}, ` +
                        `$${base + 5}, $${base + 6}, $${base + 7}, ${ownerKindOf(`$${base + 7}`)}, NULL, $${base + 8}, $${base + 9}, $${base + 10}, $${base + 11})`
                    );
                })
                .join(", ");
            const values = chunk.flatMap((e) => [
                e.resourceId,
                e.path,
                e.hash,
                e.size,
                e.role,
                e.sourceStep ?? null,
                e.sourceRun ?? null,
                e.fileType ?? null,
                e.fileId ?? null,
                e.template ? JSON.stringify(e.template) : null,
                now,
            ]);
            await pool.query({
                text: `INSERT INTO cortex_artifacts
          (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, owner_id, file_type, file_id, template, created_at)
          VALUES ${placeholders}
          ON CONFLICT (analysis_id, path) DO UPDATE SET
            hash = EXCLUDED.hash,
            size = EXCLUDED.size,
            role = EXCLUDED.role,
            source_step = EXCLUDED.source_step,
            source_run = EXCLUDED.source_run,
            owner_kind = EXCLUDED.owner_kind,
            owner_id = EXCLUDED.owner_id,
            file_type = COALESCE(EXCLUDED.file_type, cortex_artifacts.file_type),
            file_id = COALESCE(EXCLUDED.file_id, cortex_artifacts.file_id),
            template = EXCLUDED.template`,
                values,
            });
        }
    });
}

/** Who owns a session file. A file in the scratch directory of a thread belongs to that thread. */
export type SessionFileOwner = { readonly kind: "thread"; readonly threadId: string } | { readonly kind: "analysis" };

/** One file that a session wrote outside a run, for {@link upsertSessionArtifact}. */
export type SessionArtifactInput = {
    readonly analysisId: string;
    /** Analysis-relative path. */
    readonly path: string;
    readonly hash: string;
    readonly size: number;
    readonly owner: SessionFileOwner;
};

/**
 * The owner kind of a row as each read sees it. A row with a run is a run row whatever its `owner_kind`, because the
 * upsert of a replica of a release with no owner column sets the run of a row and keeps its owner.
 */
const OWNER_KIND_SQL = "CASE WHEN cortex_artifacts.source_run IS NULL THEN cortex_artifacts.owner_kind ELSE 'run' END";

/**
 * The predicate of a session row: a thread or the analysis owns it, and it is no `input` row. The term on `source_run`
 * repeats a part of {@link OWNER_KIND_SQL}, thus the index `(analysis_id, source_run)` finds the rows.
 */
const SESSION_ROW_SQL = `cortex_artifacts.source_run IS NULL AND ${OWNER_KIND_SQL} IN ('thread', 'analysis') AND cortex_artifacts.role <> 'input'`;

/**
 * Write the `step_output` row of a file that a session wrote, with no run and with the owner of the write. A
 * conflicting row changes only when a session owns it, thus a session write never changes a run row of the same path,
 * and a row keeps the `created_at` of its first write.
 */
export function upsertSessionArtifact(pool: Querier, input: SessionArtifactInput): ResultAsync<void, DbError> {
    const now = new Date().toISOString();
    return tryMutation("artifacts.upsertSessionArtifact", async () => {
        await pool.query({
            text: `INSERT INTO cortex_artifacts
          (analysis_id, path, hash, size, role, source_step, source_run, owner_kind, owner_id, created_at)
          VALUES ($1, $2, $3, $4, 'step_output', NULL, NULL, $5, $6, $7)
          ON CONFLICT (analysis_id, path) DO UPDATE SET
            hash = EXCLUDED.hash,
            size = EXCLUDED.size,
            owner_kind = EXCLUDED.owner_kind,
            owner_id = EXCLUDED.owner_id
          WHERE ${SESSION_ROW_SQL}`,
            values: [input.analysisId, input.path, input.hash, input.size, input.owner.kind, input.owner.kind === "thread" ? input.owner.threadId : null, now],
        });
    });
}

/**
 * Delete the session rows of a list of paths of one analysis, in one statement through the key `(analysis_id, path)`,
 * then the rows of the same session files in the file index ({@link deleteFileIndexSessionRows}), on the same querier.
 * Thus a client in a transaction deletes both or neither. A run row stays. An empty list sends no statement. The cost
 * grows with the length of the list, thus the caller bounds it.
 */
export function deleteSessionArtifacts(pool: Querier, analysisId: string, paths: readonly string[]): ResultAsync<void, DbError> {
    return tryMutation("artifacts.deleteSessionArtifacts", async () => {
        if (paths.length === 0) return;
        await pool.query({
            text: `DELETE FROM cortex_artifacts
          WHERE analysis_id = $1 AND path = ANY($2::text[]) AND ${SESSION_ROW_SQL}`,
            values: [analysisId, [...paths]],
        });
    })
        .andThen(() => deleteFileIndexSessionRows(pool, analysisId, paths))
        .map(() => undefined);
}

/** A folder of a session: two analysis-relative segments with no trailing slash, for example `report-sessions/t-1`. */
function isSessionDir(dir: string): boolean {
    const segments = dir.split("/");
    return segments.length === 2 && segments.every((segment) => segment !== "");
}

/**
 * Delete the session rows of one analysis whose path is under one of the analysis-relative `dirs`, in one statement. A
 * dir is the folder of a session: two segments with no trailing slash, for example `report-sessions/t-1`. A dir of a
 * different shape fails the call before the statement, because the match compares the first two segments of a path. A
 * run row stays, and an empty list sends no statement.
 *
 * A host that removes the folders of a session calls this with the folders that it removed, thus no row outlives its
 * file. The call then deletes the rows of the session files under the same folders in the file index
 * ({@link deleteFileIndexSessionRowsUnder}), on the same querier, thus a client in a transaction deletes both or
 * neither. The purge of a thread keeps each session row, because the host decides about the bytes.
 *
 * The match is an equality, thus a `_` or a `%` of a thread id matches only itself. The statement has no name, thus
 * Postgres plans it for the list that it gets, and it hashes the list. Then the statement reads each session row of the
 * one analysis one time, and its cost does not grow with the length of the list. A generic plan, of a named statement
 * or under `plan_cache_mode = force_generic_plan`, compares each row with each member of the list.
 */
export function deleteSessionArtifactsUnder(pool: Querier, analysisId: string, dirs: readonly string[]): ResultAsync<void, DbError> {
    return tryMutation("artifacts.deleteSessionArtifactsUnder", async () => {
        if (dirs.length === 0) return;
        const malformed = dirs.find((dir) => !isSessionDir(dir));
        if (malformed !== undefined) throw new Error(`a folder of a session has two segments and no trailing slash: ${JSON.stringify(malformed)}`);
        await pool.query({
            text: `DELETE FROM cortex_artifacts
          WHERE analysis_id = $1 AND ${SESSION_ROW_SQL}
            AND split_part(path, '/', 3) <> ''
            AND split_part(path, '/', 1) || '/' || split_part(path, '/', 2) = ANY($2::text[])`,
            values: [analysisId, [...dirs]],
        });
    })
        .andThen(() => deleteFileIndexSessionRowsUnder(pool, analysisId, dirs))
        .map(() => undefined);
}

export function queryUnsyncedStepArtifacts(pool: Querier, resourceId: string, runId: string, stepId: string): ResultAsync<ArtifactRow[], DbError> {
    return tryQuery("artifacts.queryUnsyncedStepArtifacts", async () => {
        const result = await pool.query({
            text: `SELECT analysis_id, path, artifact_id, file_id, hash, size, role,
                 source_step, source_run, created_at, file_type
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND source_run = $2 AND source_step = $3
            AND artifact_id IS NOT NULL AND file_id IS NULL
            AND role IN ('step_output', 'step_summary')
          ORDER BY created_at`,
            values: [resourceId, runId, stepId],
        });
        return result.rows.map(mapArtifactRow);
    });
}

/** One registered step output, as a downstream consumer needs to name it. */
export type StepArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    fileType: string | null;
};

/**
 * The artifacts a completed step registered, most consequential first. Ordered
 * by artifact kind (outputs, then figures, notebooks, scripts, logs) and then by
 * path, so a `limit` truncates the tail of the list rather than an arbitrary
 * slice of it — and so the same call replays to the same rows.
 */
export function queryStepArtifactPaths(
    pool: Querier,
    resourceId: string,
    runId: string,
    stepId: string,
    limit: number,
): ResultAsync<StepArtifactRef[], DbError> {
    return tryQuery("artifacts.queryStepArtifactPaths", async () => {
        if (limit <= 0) return [];
        const result = await pool.query<{ path: string; file_type: string | null }>({
            text: `SELECT path, file_type
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND source_run = $2 AND source_step = $3
            AND role = 'step_output'
          ORDER BY CASE file_type
                     WHEN 'output' THEN 0
                     WHEN 'figure' THEN 1
                     WHEN 'notebook' THEN 2
                     WHEN 'script' THEN 3
                     ELSE 4
                   END,
                   path
          LIMIT $4`,
            values: [resourceId, runId, stepId, limit],
        });
        return result.rows.map((r) => ({ path: r.path, fileType: r.file_type ?? null }));
    });
}

/** One registered artifact of an analysis, as a reader of the full artifact set names it. */
export type AnalysisArtifactRef = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    hash: string;
    fileType: string | null;
};

/**
 * The run rows and the `input` rows of one analysis, ordered by path so the same call gives the same rows: each row that
 * is no session row.
 *
 * A file that a session wrote outside a run is not a member. A row that carries
 * `unrecoverable_at` is a member too, because the artifact existed at the moment of this read. If the
 * query drops such a row, a later refusal says that the artifact never existed, and that reason is
 * false.
 */
export function queryAnalysisArtifacts(pool: Querier, analysisId: string): ResultAsync<AnalysisArtifactRef[], DbError> {
    return tryQuery("artifacts.queryAnalysisArtifacts", async () => {
        const result = await pool.query<{ path: string; hash: string; file_type: string | null }>({
            text: `SELECT path, hash, file_type
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND NOT (${SESSION_ROW_SQL})
          ORDER BY path`,
            values: [analysisId],
        });
        return result.rows.map((r) => ({ path: r.path, hash: r.hash, fileType: r.file_type ?? null }));
    });
}

/** The sort of {@link queryArtifactPage}: `path` is path order, `recent` is newest registration first. */
export type ArtifactPageSort = "path" | "recent";

/**
 * The extension of `path` in lower case: the text after the last dot of the file name, which is the part after the
 * last `/`. The pattern needs one character or more before that dot and one or more after it, thus a name with no dot,
 * a name whose only dot is its first character, and a name that ends with a dot give `NULL`.
 */
const EXTENSION_SQL = `lower(substring(regexp_replace(path, '^.*/', '') from '^.+\\.([^.]+)$'))`;

/** The filters, the sort, and the window of {@link queryArtifactPage}. A filter that is absent selects each row. */
export type ArtifactPageQuery = {
    runId?: string;
    stepId?: string;
    fileType?: string;
    /** A part of the path, with no regard to case. Each character matches only itself. */
    q?: string;
    /** The whole path, with case. It selects the one row of that path. */
    path?: string;
    /** The role of the row. `step_output` selects the outputs of the runs and each session row. */
    role?: ArtifactRole;
    /**
     * Extensions in lower case, with no dot. A row is selected when the extension of its path is a member. A row with
     * no extension never matches, and an empty list selects each row. The read compares the members as they are.
     */
    extensions?: readonly string[];
    sort: ArtifactPageSort;
    limit: number;
    offset: number;
};

/** One ledger row of {@link queryArtifactPage}. */
export type ArtifactPageEntry = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    /** Bytes. */
    size: number;
    fileType: string | null;
    role: ArtifactRole;
    ownerKind: ArtifactOwnerKind;
    runId: string | null;
    stepId: string | null;
    /** The thread that owns the row. `null` for each owner but a thread. */
    threadId: string | null;
    createdAt: string;
    /** The template that rendered the file: a script that `run_template` wrote. `null` for every other file. */
    template: ArtifactTemplate | null;
};

/** The count of the selected rows that have one extension. */
export type ArtifactExtensionCount = {
    /** The extension in lower case with no dot, or `null` for the rows that have no extension. */
    extension: string | null;
    count: number;
};

/** One page of the ledger, and the count of the rows that the filters select. */
export type ArtifactPage = {
    entries: ArtifactPageEntry[];
    total: number;
    /** The selected rows by extension, in the order of the extension with `null` last. The counts sum to `total`. */
    extensionCounts: ArtifactExtensionCount[];
};

/**
 * One page of the artifact ledger of an analysis, in two statements: the count of the rows that the filters
 * select, grouped by extension, and the page. The count is a separate statement because a page past the end has no
 * row to carry it. `total` is the sum of the groups.
 *
 * Every row of the analysis is a member, an `input` row and a row with `unrecoverable_at` included, unless the `role`
 * filter selects one role. `total` and `extensionCounts` follow the filters. The cost
 * grows with the ledger of the one analysis, because the count reads each filtered row.
 */
export function queryArtifactPage(pool: Querier, analysisId: string, query: ArtifactPageQuery): ResultAsync<ArtifactPage, DbError> {
    return tryQuery("artifacts.queryArtifactPage", async () => {
        const values: unknown[] = [analysisId];
        const conditions = ["analysis_id = $1"];
        const bind = (value: unknown): string => {
            values.push(value);
            return `$${values.length}`;
        };
        if (query.runId !== undefined) conditions.push(`source_run = ${bind(query.runId)}`);
        if (query.stepId !== undefined) conditions.push(`source_step = ${bind(query.stepId)}`);
        if (query.fileType !== undefined) conditions.push(`file_type = ${bind(query.fileType)}`);
        // `LIKE` would turn `%` and `_` of the input into wildcards.
        if (query.q !== undefined) conditions.push(`strpos(lower(path), lower(${bind(query.q)}::text)) > 0`);
        if (query.path !== undefined) conditions.push(`path = ${bind(query.path)}`);
        if (query.role !== undefined) conditions.push(`role = ${bind(query.role)}`);
        if (query.extensions !== undefined && query.extensions.length > 0) {
            conditions.push(`${EXTENSION_SQL} = ANY(${bind([...query.extensions])}::text[])`);
        }
        const where = conditions.join(" AND ");

        const countResult = await pool.query<{ extension: string | null; n: number }>({
            text: `SELECT ${EXTENSION_SQL} AS extension, COUNT(*)::int AS n
          FROM cortex_artifacts
          WHERE ${where}
          GROUP BY 1
          ORDER BY 1 ASC NULLS LAST`,
            values,
        });
        const extensionCounts = countResult.rows.map((r) => ({ extension: r.extension ?? null, count: r.n }));
        // `path` is unique in one analysis, thus it breaks each tie and two pages never overlap.
        const order = query.sort === "recent" ? "created_at DESC, path ASC" : "path ASC";
        const rowsResult = await pool.query<{
            path: string;
            size: string | number;
            file_type: string | null;
            role: ArtifactRole;
            source_run: string | null;
            source_step: string | null;
            owner_kind: ArtifactOwnerKind;
            thread_id: string | null;
            created_at: string;
            template: unknown;
        }>({
            text: `SELECT path, size, file_type, role, ${OWNER_KIND_SQL} AS owner_kind, source_run, source_step,
                 CASE WHEN ${OWNER_KIND_SQL} = 'thread' THEN owner_id END AS thread_id, created_at, template
          FROM cortex_artifacts
          WHERE ${where}
          ORDER BY ${order}
          LIMIT ${bind(query.limit)} OFFSET ${bind(query.offset)}`,
            values,
        });
        return {
            entries: rowsResult.rows.map((r) => ({
                path: r.path,
                size: Number(r.size),
                fileType: r.file_type ?? null,
                role: r.role,
                ownerKind: r.owner_kind,
                runId: r.source_run ?? null,
                stepId: r.source_step ?? null,
                threadId: r.thread_id,
                createdAt: r.created_at,
                // A row that no schema of a template admits is a file with no template, as `queryStepTemplateArtifacts` reads it.
                template: ArtifactTemplateSchema.safeParse(r.template).data ?? null,
            })),
            total: extensionCounts.reduce((sum, e) => sum + e.count, 0),
            extensionCounts,
        };
    });
}

/** The run and the step that wrote one path, from {@link queryArtifactOrigins}. Both are `null` for an `input` row. */
export type ArtifactOrigin = {
    /** Workspace-root-relative path (`runs/{runId}/{stepId}/output/de.csv`). */
    path: string;
    runId: string | null;
    stepId: string | null;
};

/**
 * The run and the step of each path of a list that has a ledger row of the analysis, in one statement through the key
 * `(analysis_id, path)`. A path with no row has no entry, and the order of the entries is not defined. An empty list
 * gives `[]` and sends no statement. The cost grows with the length of the list, thus the caller bounds it.
 */
export function queryArtifactOrigins(pool: Querier, analysisId: string, paths: readonly string[]): ResultAsync<ArtifactOrigin[], DbError> {
    return tryQuery("artifacts.queryArtifactOrigins", async () => {
        if (paths.length === 0) return [];
        const result = await pool.query<{ path: string; source_run: string | null; source_step: string | null }>({
            text: `SELECT path, source_run, source_step
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND path = ANY($2::text[])`,
            values: [analysisId, [...paths]],
        });
        return result.rows.map((r) => ({ path: r.path, runId: r.source_run ?? null, stepId: r.source_step ?? null }));
    });
}

/** The step-output count of one run, from {@link countArtifactsByRuns}. */
export type RunArtifactCount = {
    runId: string;
    count: number;
};

/**
 * The step-output count of each run of a list, in one statement. A run with no step output has no entry,
 * and a caller reads it as 0. An `input` row never counts. The run-completed card and a list of runs use
 * this one rule.
 */
export function countArtifactsByRuns(pool: Querier, analysisId: string, runIds: readonly string[]): ResultAsync<RunArtifactCount[], DbError> {
    return tryQuery("artifacts.countArtifactsByRuns", async () => {
        if (runIds.length === 0) return [];
        const result = await pool.query<{ source_run: string; n: number }>({
            text: `SELECT source_run, COUNT(*)::int AS n
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND source_run = ANY($2::text[]) AND role = 'step_output'
          GROUP BY source_run`,
            values: [analysisId, [...runIds]],
        });
        return result.rows.map((r) => ({ runId: r.source_run, count: r.n }));
    });
}

export function updateArtifactId(pool: Querier, resourceId: string, path: string, artifactId: string, fileType?: string | null): ResultAsync<void, DbError> {
    return tryMutation("artifacts.updateArtifactId", async () => {
        await pool.query({
            text: `UPDATE cortex_artifacts SET artifact_id = $1,
             file_type = COALESCE($4, file_type)
           WHERE analysis_id = $2 AND path = $3`,
            values: [artifactId, resourceId, path, fileType ?? null],
        });
    });
}

export function updateFileIds(pool: Querier, pairs: Array<{ artifactId: string; fileId: string }>): ResultAsync<void, DbError> {
    return tryMutation("artifacts.updateFileIds", async () => {
        if (pairs.length === 0) return;
        const values: unknown[] = [];
        const tuples: string[] = [];
        for (let i = 0; i < pairs.length; i++) {
            const base = i * 2;
            const pair = presentAt(pairs, i, "the artifact/file pair at the index");
            tuples.push(`($${base + 1}::text, $${base + 2}::text)`);
            values.push(pair.artifactId, pair.fileId);
        }
        await pool.query({
            text: `UPDATE cortex_artifacts AS a
           SET file_id = c.file_id
           FROM (VALUES ${tuples.join(", ")}) AS c(artifact_id, file_id)
           WHERE a.artifact_id = c.artifact_id`,
            values,
        });
    });
}

function mapArtifactRow(row: Record<string, unknown>): ArtifactRow {
    return ArtifactRowSchema.parse({
        resourceId: row.analysis_id,
        path: row.path,
        artifactId: row.artifact_id ?? null,
        fileId: row.file_id ?? null,
        hash: row.hash,
        // `size` is bigint, which `pg` delivers as a string; the schema wants the number.
        size: Number(row.size),
        role: row.role,
        sourceStep: row.source_step ?? null,
        sourceRun: row.source_run ?? null,
        createdAt: row.created_at,
        unrecoverableAt: row.unrecoverable_at ?? null,
        fileType: row.file_type ?? null,
        template: row.template ?? null,
    });
}

/** A querier with untyped rows: the pool of a tool that reads its rows by name. */
type RowQuerier = { query(queryTextOrConfig: string | QueryConfig, values?: unknown[]): Promise<{ rows: Record<string, unknown>[] }> };

/** The registered summary of each step of a run, by step id. A step that ran before the summary role existed has no entry. */
export function queryStepSummaryPaths(pool: RowQuerier, resourceId: string, runId: string): ResultAsync<Map<string, string>, DbError> {
    return tryQuery("artifacts.queryStepSummaryPaths", async () => {
        const result = await pool.query({
            text: `SELECT source_step, path
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND source_run = $2 AND role = 'step_summary'`,
            values: [resourceId, runId],
        });
        return new Map(
            result.rows.flatMap((row) => (typeof row.source_step === "string" && typeof row.path === "string" ? [[row.source_step, row.path] as const] : [])),
        );
    });
}

/** One script of a step that a template rendered, with the template. */
export type StepTemplateArtifact = {
    /** Workspace-root-relative path of the script. */
    readonly path: string;
    readonly template: ArtifactTemplate;
};

/** The scripts of a step that `run_template` wrote, in path order. A row whose template does not parse is left out. */
export function queryStepTemplateArtifacts(pool: Querier, resourceId: string, runId: string, stepId: string): ResultAsync<StepTemplateArtifact[], DbError> {
    return tryQuery("artifacts.queryStepTemplateArtifacts", async () => {
        const result = await pool.query<{ path: string; template: unknown }>({
            text: `SELECT path, template
          FROM cortex_artifacts
          WHERE analysis_id = $1 AND source_run = $2 AND source_step = $3 AND template IS NOT NULL
          ORDER BY path`,
            values: [resourceId, runId, stepId],
        });
        return result.rows.flatMap((row) => {
            const template = ArtifactTemplateSchema.safeParse(row.template);
            return template.success ? [{ path: row.path, template: template.data }] : [];
        });
    });
}
