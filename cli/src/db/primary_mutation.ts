import type { Database, SQLQueryBindings } from "bun:sqlite";
import { randomUUIDv7 } from "bun";
import { posix } from "node:path";
import { err, ok, type Result } from "neverthrow";
import { tryMutation, withTransaction } from "./util.ts";
import { PROJECT_COLS, projectFromRow, type ProjectRow, type SourceRef, underPathSql } from "./primary_query.ts";
import type { TransferKind, TransferPhase } from "../types/store.ts";
import type { DbError } from "./errors.ts";
import type { Anchor, AnchorId } from "../types/anchor.ts";
import type { Project, ProjectId } from "../types/project.ts";
import type { PickerPin } from "../types/picker.ts";
import type { Analysis } from "../types/analysis.ts";
import type { SourceChannel } from "../types/source.ts";
import { asStr256, type Str256 } from "../lib/types.ts";
import { projectNameFromFolder, uniqueProjectName } from "../lib/project_name.ts";

/**
 * Mints and persists a new project with no home folder. A duplicate `name` trips the `UNIQUE` constraint and
 * surfaces as `constraint_violation` (`unique`) for the caller to translate.
 */
export function createProject(input: { name: Str256; description: string | null; tags: string[] }): Result<Project, DbError> {
    const now = Date.now();
    const project: Project = {
        id: randomUUIDv7(),
        createdAt: now,
        updatedAt: now,
        name: input.name,
        description: input.description,
        tags: input.tags,
        anchorId: null,
    };
    return tryMutation("createProject", (conn) => {
        insertProjectRow(conn, project);
        return project;
    });
}

/** Inserts one project row in the house column order. */
function insertProjectRow(conn: Database, project: Project): void {
    conn.query("INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id) VALUES (?, ?, ?, ?, ?, ?, ?)").run(
        project.id,
        project.createdAt,
        project.updatedAt,
        project.name,
        project.description,
        // tags hold no commas (comma-split on input), so a comma-join round-trips losslessly.
        project.tags.join(","),
        project.anchorId,
    );
}

/**
 * Inserts a fully-formed anchor row. The caller supplies the id — rather than this
 * minting one like {@link createProject} — because an anchor's id is its write-once
 * marker id, which may already exist on disk and must be preserved, not regenerated.
 */
export function insertAnchor(anchor: Anchor): Result<Anchor, DbError> {
    return tryMutation("insertAnchor", (conn) => {
        conn.query("INSERT INTO anchors (id, created_at, updated_at, cached_path, marker_written, last_seen) VALUES (?, ?, ?, ?, ?, ?)").run(
            anchor.id,
            anchor.createdAt,
            anchor.updatedAt,
            anchor.cachedPath,
            anchor.markerWritten ? 1 : 0,
            anchor.lastSeen,
        );
        return anchor;
    });
}

/** Re-points an anchor at `cachedPath`. A real data edit, so it bumps `updatedAt`; the `lastSeen` heartbeat stays separate. Returns rows changed — `0` when no such anchor exists. */
export function updateAnchorCachedPath(id: string, cachedPath: string): Result<number, DbError> {
    return tryMutation("updateAnchorCachedPath", (conn) => {
        return conn.query("UPDATE anchors SET cached_path = ?, updated_at = ? WHERE id = ?").run(cachedPath, Date.now(), id).changes;
    });
}

/** Records a sighting heartbeat (`lastSeen`) only — deliberately does NOT touch `updatedAt`, the data-edit timestamp. Returns rows changed — `0` when no such anchor exists. */
export function touchAnchor(id: string): Result<number, DbError> {
    return tryMutation("touchAnchor", (conn) => {
        return conn.query("UPDATE anchors SET last_seen = ? WHERE id = ?").run(Date.now(), id).changes;
    });
}

/**
 * The count of the rows that `sql`, a `DELETE … RETURNING`, removed from its own table. A foreign-key action of the
 * table (a cascade or a `SET NULL`) changes rows of other tables, and `.run().changes` of Bun 1.4.2 counts them,
 * because it is the difference of `sqlite3_total_changes()`. SQLite defines `RETURNING` to give the rows of the
 * statement only.
 */
function countDeleted(conn: Database, sql: string, ...params: SQLQueryBindings[]): number {
    return conn.query<unknown, SQLQueryBindings[]>(sql).all(...params).length;
}

/** Drops an anchor row by its id. Returns rows deleted from anchors — `0` when no such row exists. */
export function deleteAnchor(id: string): Result<number, DbError> {
    return tryMutation("deleteAnchor", (conn) => {
        return countDeleted(conn, "DELETE FROM anchors WHERE id = ? RETURNING id", id);
    });
}

// --- Data model: analyses ---

/** The count of sources that a sandbox mounts, and thus the most links that an attach leaves in a project. */
const SOURCE_LIMIT = 64;

/** The refusal of an attach that would pass the limit of sources of a project. It writes nothing. */
export type TooManySources = {
    type: "too_many_sources";
    /** The count of the links of the project. */
    current: number;
    /** The count of the distinct paths of the request that the project does not hold. */
    requested: number;
};

/** How {@link insertAnalysis} picks the project of a new analysis. */
export type AnalysisProjectChoice =
    /** The project that the person named, by its id. */
    | { type: "named"; projectId: ProjectId }
    /**
     * The project of the folder of the analysis. When the folder has no project, a new project with that folder as
     * its home, the id that the caller minted, and a name from the base name of the folder by the name rule.
     */
    | { type: "folder"; newProjectId: ProjectId };

/** What {@link insertAnalysis} wrote: the analysis, its project, whether that project is new, and the attached sources. */
export type InsertAnalysisOutcome = { type: "inserted"; analysis: Analysis; project: Project; projectCreated: boolean; sources: SourceRef[] } | TooManySources;

/**
 * Inserts a new analysis, with its project and its sources, in one `IMMEDIATE` transaction. The caller mints each
 * id (`randomUUIDv7()`) and resolves the slug before calling. Thus a refused cap writes no project, no analysis,
 * and no source.
 *
 * - A named project is read in the transaction, and its write lock makes the read a guard: no other connection
 *   deletes the project before the commit. A project row that is gone gives `null` on the ok channel.
 * - A folder choice joins the project of the anchor, else it inserts a new folder project.
 * - The cap check of the sources runs before the first write, thus a refusal gives the ok value
 *   `too_many_sources` and writes nothing.
 *
 * A foreign-key refusal that remains comes from the anchor (a prune between the anchor write and this
 * transaction). It stays a `constraint_violation` of kind `foreign_key`, never `null`.
 */
export function insertAnalysis(
    analysis: Omit<Analysis, "projectId">,
    project: AnalysisProjectChoice,
    sources: readonly SourceRef[] = [],
): Result<InsertAnalysisOutcome | null, DbError> {
    return withTransaction(
        "insertAnalysis",
        () =>
            tryMutation("insertAnalysis", (conn): InsertAnalysisOutcome | null => {
                const target = resolveAnalysisProject(conn, analysis, project);
                if (target === null) return null;

                const request = distinctByPath(sources);
                const cap = readSourceCap(conn, target.project.id, request);
                if (refusesSourceCap(cap)) return { type: "too_many_sources", ...cap };

                if (target.created) insertProjectRow(conn, target.project);
                const attached = writeSources(conn, target.project.id, request, analysis.createdAt);
                conn.query(
                    "INSERT INTO analyses (id, created_at, updated_at, name, slug, anchor_id, project_id, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
                ).run(
                    analysis.id,
                    analysis.createdAt,
                    analysis.updatedAt,
                    analysis.name,
                    analysis.slug,
                    analysis.anchorId,
                    target.project.id,
                    analysis.createdAt,
                );
                return {
                    type: "inserted",
                    analysis: { ...analysis, projectId: target.project.id },
                    project: target.project,
                    projectCreated: target.created,
                    sources: attached,
                };
            }),
        "immediate",
    );
}

/**
 * The project of a new analysis, read in the transaction of the insert: the named project, else the project of
 * the folder, else a new folder project that the caller inserts after the cap check. `null` when the named project
 * row is gone.
 */
function resolveAnalysisProject(
    conn: Database,
    analysis: Omit<Analysis, "projectId">,
    choice: AnalysisProjectChoice,
): { project: Project; created: boolean } | null {
    if (choice.type === "named") {
        const row = conn.query<ProjectRow, [string]>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(choice.projectId);
        return row ? { project: projectFromRow(row), created: false } : null;
    }
    // One statement gives the folder of the anchor and its project. An anchor row that is gone gives no row: the
    // insert of the project then fails on its foreign key, the same as the insert of the analysis would.
    const home = conn
        .query<{ cached_path: string; project_id: string | null }, [string]>(
            "SELECT n.cached_path, p.id AS project_id FROM anchors n LEFT JOIN projects p ON p.anchor_id = n.id WHERE n.id = ?",
        )
        .get(analysis.anchorId);
    if (home?.project_id) {
        const row = conn.query<ProjectRow, [string]>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(home.project_id);
        if (row) return { project: projectFromRow(row), created: false };
    }
    const folderName = home ? posix.basename(home.cached_path) : "";
    return {
        project: {
            id: choice.newProjectId,
            createdAt: analysis.createdAt,
            updatedAt: analysis.createdAt,
            // The name rule gives at most 248 code points and a suffix of at most 8, thus the name is a `Str256`.
            name: asStr256(uniqueProjectName(conn, projectNameFromFolder(folderName))),
            description: null,
            tags: [],
            anchorId: analysis.anchorId,
        },
        created: true,
    };
}

/**
 * Moves an analysis into another project in one `IMMEDIATE` transaction: it reads the project row, then one
 * targeted write (bumps `updated_at`, and raises `last_activity_at` to the same time). `null` when the project row
 * is gone, else the rows changed — `0` when no such analysis exists.
 */
export function updateAnalysisProject(id: string, projectId: ProjectId): Result<number | null, DbError> {
    return withTransaction(
        "updateAnalysisProject",
        () =>
            tryMutation("updateAnalysisProject", (conn) => {
                if (conn.query("SELECT 1 FROM projects WHERE id = ?").get(projectId) === null) return null;
                const now = Date.now();
                return conn
                    .query("UPDATE analyses SET updated_at = ?, project_id = ?, last_activity_at = MAX(last_activity_at, ?) WHERE id = ?")
                    .run(now, projectId, now, id).changes;
            }),
        "immediate",
    );
}

/**
 * Raises the activity time of an analysis to `atMs`, never lower: an event that fires again after a recovery,
 * or an event with an old time, changes nothing. It leaves `updated_at` alone, because an activity is not an
 * edit of the row. Returns rows changed — `0` when no such analysis exists.
 */
export function recordAnalysisActivity(id: string, atMs: number): Result<number, DbError> {
    return tryMutation("recordAnalysisActivity", (conn) => {
        return conn.query("UPDATE analyses SET last_activity_at = MAX(last_activity_at, ?) WHERE id = ?").run(atMs, id).changes;
    });
}

/** Deletes every analysis homed at an anchor. Used by `prune` before dropping a dead anchor, since the analyses→anchors FK has no ON DELETE CASCADE. No source changes: a source has no anchor. Returns rows deleted from analyses. */
export function deleteAnalysesForAnchor(anchorId: string): Result<number, DbError> {
    return tryMutation("deleteAnalysesForAnchor", (conn) => {
        return countDeleted(conn, "DELETE FROM analyses WHERE anchor_id = ? RETURNING id", anchorId);
    });
}

/** Deletes a single analysis by id. Its child rows (the run marks, the legacy mark, the recent files) cascade via their FKs. Returns rows deleted from analyses — `0` when no such row exists. */
export function deleteAnalysis(id: string): Result<number, DbError> {
    return tryMutation("deleteAnalysis", (conn) => {
        return countDeleted(conn, "DELETE FROM analyses WHERE id = ? RETURNING id", id);
    });
}

/** The refusal of {@link deleteProject} while the project holds an analysis. */
export type ProjectNotEmpty = { type: "project_not_empty"; projectId: ProjectId };

/**
 * Deletes a project in one transaction: its links, the project row, then each source that lost its last link,
 * whose states and reports go by the cascade. The foreign key of `analyses.project_id` is the guard: it has no
 * `ON DELETE` action, thus SQLite refuses the delete of a project with an analysis in the statement itself, and the
 * refusal maps to `project_not_empty`. No read comes first, because a read races a move into the project. Returns
 * the rows deleted from `projects` — `0` when no such row exists — and the ids of the deleted sources, whose
 * leftovers the caller cleans up after the commit.
 */
export function deleteProject(id: ProjectId): Result<{ deleted: number; deletedSourceIds: string[] }, DbError | ProjectNotEmpty> {
    return withTransaction("deleteProject", () =>
        tryMutation("deleteProject", (conn) => {
            // The statement returns `source_id` by name, so the row shape below holds.
            const unlinked = conn
                .query<{ source_id: string }, [string]>("DELETE FROM project_sources WHERE project_id = ? RETURNING source_id")
                .all(id)
                .map((r) => r.source_id);
            const deleted = conn.query("DELETE FROM projects WHERE id = ?").run(id).changes;
            return { deleted, deletedSourceIds: deleteOrphanSources(conn, unlinked) };
        }),
    ).mapErr((e): DbError | ProjectNotEmpty =>
        // The links of `project_sources` cascade and `anchors` is the parent, thus the one foreign key that can refuse is `analyses.project_id`.
        e.type === "constraint_violation" && e.constraint === "foreign_key" ? { type: "project_not_empty", projectId: id } : e,
    );
}

/**
 * Renames an analysis in one targeted write: the name only, thus the slug and the workspace folder stay. It bumps
 * `updated_at`, and raises `last_activity_at` to the same time. Returns rows changed — `0` when no such analysis exists.
 */
export function renameAnalysis(id: string, name: Str256): Result<number, DbError> {
    return tryMutation("renameAnalysis", (conn) => {
        const now = Date.now();
        return conn.query("UPDATE analyses SET updated_at = ?, name = ?, last_activity_at = MAX(last_activity_at, ?) WHERE id = ?").run(now, name, now, id)
            .changes;
    });
}

/** Updates a project's mutable fields (name, description, tags). Returns rows changed — `0` when no such project exists. */
export function updateProject(id: string, opts: { name: Str256; description: string | null; tags: string[] }): Result<number, DbError> {
    return tryMutation("updateProject", (conn) => {
        return conn
            .query("UPDATE projects SET name = ?, description = ?, tags = ?, updated_at = ? WHERE id = ?")
            .run(opts.name, opts.description, opts.tags.join(","), Date.now(), id).changes;
    });
}

// --- Data model: the sources of a project ---

/** The paths of `sources` with no two entries of one path: the first entry of a path wins. */
function distinctByPath(sources: readonly SourceRef[]): SourceRef[] {
    const seen = new Set<string>();
    return sources.filter((source) => {
        if (seen.has(source.path)) return false;
        seen.add(source.path);
        return true;
    });
}

/**
 * The cap read of an attach, in one statement, inside the `IMMEDIATE` transaction of the caller and before its
 * writes: the links of the project, and the distinct paths of the request that the project does not hold. The
 * write lock of the transaction makes the read a guard: no other attach adds a link before the commit.
 */
function readSourceCap(conn: Database, projectId: string, sources: readonly SourceRef[]): { current: number; requested: number } {
    const row = conn
        .query<{ current: number; requested: number }, [string, string]>(
            `SELECT (SELECT COUNT(*) FROM project_sources WHERE project_id = ?1) AS current, COUNT(*) AS requested
             FROM (SELECT DISTINCT value AS path FROM json_each(?2)) r
             WHERE NOT EXISTS (SELECT 1 FROM sources s JOIN project_sources ps ON ps.project_id = ?1 AND ps.source_id = s.id
                               WHERE s.path = r.path)`,
        )
        .get(projectId, JSON.stringify(sources.map((source) => source.path)));
    // A bare aggregate with no GROUP BY always yields one row, thus the fallback cannot run.
    return row ?? { current: 0, requested: 0 };
}

/**
 * Whether an attach passes the limit. A request of paths that the project holds passes at each count, thus a
 * project that migration 14 left above the limit accepts an attach of its own sources and refuses each new one.
 */
function refusesSourceCap(cap: { current: number; requested: number }): boolean {
    return cap.requested > 0 && cap.current + cap.requested > SOURCE_LIMIT;
}

/**
 * The writes of an attach, with a fixed count of statements whatever the count of paths: one upsert of the
 * sources, then one insert of the links. An existing path keeps its id and takes the kind of this attach. An
 * existing link keeps its `attached_at`, thus a repeated attach changes no order. It writes no `source_states` row.
 */
function writeSources(conn: Database, projectId: string, sources: readonly SourceRef[], now: number): SourceRef[] {
    if (sources.length === 0) return [];
    // The statement returns `id`, `path`, and `is_dir` by name, so the row shape below holds.
    const rows = conn
        .query<{ id: string; path: string; is_dir: number }, [number, string]>(
            `INSERT INTO sources (id, created_at, updated_at, path, is_dir)
             SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'path', r.value ->> 'isDir' FROM json_each(?2) r WHERE true
             ON CONFLICT (path) DO UPDATE SET updated_at = excluded.updated_at, is_dir = excluded.is_dir
             RETURNING id, path, is_dir`,
        )
        .all(now, JSON.stringify(sources.map((source) => ({ id: source.id, path: source.path, isDir: source.isDir ? 1 : 0 }))));
    conn.query(
        `INSERT INTO project_sources (attached_at, project_id, source_id)
         SELECT ?1, ?2, value FROM json_each(?3) WHERE true
         ON CONFLICT (project_id, source_id) DO NOTHING`,
    ).run(now, projectId, JSON.stringify(rows.map((r) => r.id)));
    return rows.map((r) => ({ id: r.id, path: r.path, isDir: r.is_dir === 1 }));
}

/** What {@link attachSources} wrote: the counts of its cap read, and each attached source with its id. */
export type AttachSourcesOutcome = { type: "attached"; current: number; requested: number; sources: SourceRef[] } | TooManySources;

/**
 * Attaches sources to a project in one `IMMEDIATE` transaction: the cap read, then the writes, a fixed count of
 * statements whatever the count of paths. The caller mints an id for each path, and gives the canonical real path
 * and its kind at this attach. A refusal of the cap gives the ok value `too_many_sources` and writes nothing. A
 * project row that is gone fails the insert of the links: a `constraint_violation` of kind `foreign_key`, and the
 * transaction writes no source.
 */
export function attachSources(projectId: ProjectId, sources: readonly SourceRef[]): Result<AttachSourcesOutcome, DbError> {
    return withTransaction(
        "attachSources",
        () =>
            tryMutation("attachSources", (conn): AttachSourcesOutcome => {
                const request = distinctByPath(sources);
                const cap = readSourceCap(conn, projectId, request);
                if (refusesSourceCap(cap)) return { type: "too_many_sources", ...cap };
                return { type: "attached", ...cap, sources: writeSources(conn, projectId, request, Date.now()) };
            }),
        "immediate",
    );
}

/** Deletes each source of `ids` that no link holds, with the guard in the statement, and returns the ids of the deleted rows. Their states and reports go by the cascade. */
function deleteOrphanSources(conn: Database, ids: readonly string[]): string[] {
    if (ids.length === 0) return [];
    // The statement returns `id` by name, so the row shape below holds.
    return conn
        .query<{ id: string }, [string]>(
            `DELETE FROM sources WHERE id IN (SELECT value FROM json_each(?1))
               AND NOT EXISTS (SELECT 1 FROM project_sources ps WHERE ps.source_id = sources.id)
             RETURNING id`,
        )
        .all(JSON.stringify(ids))
        .map((r) => r.id);
}

/**
 * Detaches a source from a project in one transaction: the link, then the source when no link remains, with the
 * guard in the statement. Thus a concurrent attach either keeps the row or makes a new source. `null` when the
 * project held no such link. Else `deletedSourceId` is the id of the deleted source, or `null` when another
 * project still holds it; the caller cleans up the leftovers of a deleted source after the commit.
 */
export function detachSource(projectId: ProjectId, sourceId: string): Result<{ deletedSourceId: string | null } | null, DbError> {
    return withTransaction("detachSource", () =>
        tryMutation("detachSource", (conn) => {
            const unlinked = conn.query("DELETE FROM project_sources WHERE project_id = ? AND source_id = ?").run(projectId, sourceId).changes;
            if (unlinked === 0) return null;
            return { deletedSourceId: deleteOrphanSources(conn, [sourceId])[0] ?? null };
        }),
    );
}

/** The new path of one anchor of a relocate. */
export type AnchorRelocation = { id: AnchorId; path: string };

/** What {@link relocateAnchors} did, or why it refused before its transaction. */
export type RelocateOutcome =
    | {
          type: "relocated";
          /** The anchor rows written. */
          anchors: number;
          /** The sources that moved to a new path and kept their row. */
          sources: number;
          /** The sources that merged into an existing source at their new path: their rows are gone, and the start sweep removes their leftovers. */
          mergedSourceIds: string[];
      }
    | RelocatePrefixRefusal;

/**
 * Why {@link relocateAnchors} refuses a pair of prefixes before its transaction:
 *
 * - `root_prefix` — `/` as the old or the new prefix: the statements do not hold for it.
 * - `non_canonical_prefix` — a prefix that is not in the canonical form of `sources.path`.
 */
export type RelocatePrefixRefusal = { type: "root_prefix" } | { type: "non_canonical_prefix"; prefix: string };

/** The refusal of a pair of prefixes by {@link relocateAnchors}, or `null` when it accepts them. A dry run asks it first. */
export function relocatePrefixRefusal(fromPrefix: string, toPrefix: string): RelocatePrefixRefusal | null {
    if (fromPrefix === "/" || toPrefix === "/") return { type: "root_prefix" };
    for (const prefix of [fromPrefix, toPrefix]) {
        if (posix.resolve(prefix) !== prefix) return { type: "non_canonical_prefix", prefix };
    }
    return null;
}

/**
 * The relocate of `inflexa relocate`, an act of the person, in one `IMMEDIATE` transaction with a fixed count of
 * statements: the anchor rows, then each source at or under `fromPrefix` on a true path boundary moves under
 * `toPrefix`. A passive heal of an anchor uses {@link updateAnchorCachedPath} and moves no source, because a new
 * folder at the old path can hold the sources of another project.
 *
 * The sources first move under a temporary prefix that no other row holds. Then each moved source whose target
 * path is a source that did not move merges into it: its links go to that source, a project that held both keeps
 * the earlier `attached_at`, and its row goes with its links, states, and reports by the cascade. Then the rest
 * take the new prefix. Thus the rewrite is correct also when one prefix holds the other, and the last step meets
 * no `UNIQUE` conflict in any row order. A merge queues nothing.
 *
 * {@link underPathSql} is a range on `sqlite_autoindex_sources_2` with the test of the path boundary. It does not
 * hold for the prefix `/`, thus `/` is refused, and so is each prefix that is not canonical: `/data/` would match
 * nothing, and `/archive/` would make `/archive//x`.
 */
export function relocateAnchors(relocations: readonly AnchorRelocation[], fromPrefix: string, toPrefix: string): Result<RelocateOutcome, DbError> {
    const refusal = relocatePrefixRefusal(fromPrefix, toPrefix);
    if (refusal !== null) return ok(refusal);
    const tempPrefix = `/.inflexa-relocate-${randomUUIDv7()}`;

    return withTransaction(
        "relocateAnchors",
        () =>
            tryMutation("relocateAnchors", (conn): RelocateOutcome => {
                const now = Date.now();
                const anchors =
                    relocations.length === 0
                        ? 0
                        : conn
                              .query(
                                  `UPDATE anchors SET updated_at = ?1, cached_path = r.value ->> 'path'
                                   FROM json_each(?2) r WHERE anchors.id = r.value ->> 'id'`,
                              )
                              .run(now, JSON.stringify(relocations)).changes;
                const moved = conn
                    .query(`UPDATE sources SET updated_at = ?1, path = ?2 || substr(path, length(?3) + 1) WHERE ${underPathSql("path", "?3")}`)
                    .run(now, tempPrefix, fromPrefix).changes;
                conn.query(
                    `INSERT INTO project_sources (attached_at, project_id, source_id)
                     SELECT ps.attached_at, ps.project_id, e.id
                     FROM sources m
                     JOIN sources e ON e.path = ?1 || substr(m.path, length(?2) + 1)
                     JOIN project_sources ps ON ps.source_id = m.id
                     WHERE ${underPathSql("m.path", "?2")}
                     ON CONFLICT (project_id, source_id) DO UPDATE SET attached_at = MIN(project_sources.attached_at, excluded.attached_at)`,
                ).run(toPrefix, tempPrefix);
                // The statement returns `id` by name, so the row shape below holds.
                const mergedSourceIds = conn
                    .query<{ id: string }, [string, string]>(
                        `DELETE FROM sources
                         WHERE ${underPathSql("path", "?2")}
                           AND EXISTS (SELECT 1 FROM sources e WHERE e.path = ?1 || substr(sources.path, length(?2) + 1))
                         RETURNING id`,
                    )
                    .all(toPrefix, tempPrefix)
                    .map((r) => r.id);
                conn.query(`UPDATE sources SET path = ?1 || substr(path, length(?2) + 1) WHERE ${underPathSql("path", "?2")}`).run(toPrefix, tempPrefix);
                return { type: "relocated", anchors, sources: moved - mergedSourceIds.length, mergedSourceIds };
            }),
        "immediate",
    );
}

/**
 * Marks the profile of a source pending in one channel: one upsert that makes the row of the channel when it has
 * none. It clears the rule, because the rules passed at the start of the pass. The pass calls it once, before its
 * first change of a record or a staged file, thus a stop after a change keeps the mark. Returns rows changed: `0`
 * when the source row is gone, and then the pass stops.
 */
export function markProfilePending(sourceId: string, channel: SourceChannel): Result<number, DbError> {
    return tryMutation("markProfilePending", (conn) => {
        return conn
            .query(
                `INSERT INTO source_states (channel, profile_pending, source_id) SELECT ?1, 1, id FROM sources WHERE id = ?2
                 ON CONFLICT (source_id, channel) DO UPDATE SET profile_pending = 1, refused_rule = NULL`,
            )
            .run(channel, sourceId).changes;
    });
}

/**
 * The last write of a pass that the rules passed, in one transaction: an upsert of the state row with the staged
 * bytes and no rule, then an upsert of the report row. It leaves the pending mark as it is: the mark comes before
 * the first change, and only {@link clearProfilePending} clears it. `reportJson` is the report as JSON text, whose
 * shape the pass owns. Returns the rows changed by the state upsert: `0` when the source row is gone, and then the
 * report upsert writes no row either.
 */
export function writeSourceState(sourceId: string, channel: SourceChannel, state: { stagedBytes: number; reportJson: string }): Result<number, DbError> {
    // Both statements bind this one object by name, thus no value depends on a position.
    const params = { $channel: channel, $sourceId: sourceId, $stagedBytes: state.stagedBytes, $report: state.reportJson };
    return withTransaction("writeSourceState", () =>
        tryMutation("writeSourceState", (conn) => {
            const changes = conn
                .query(
                    `INSERT INTO source_states (channel, staged_bytes, source_id) SELECT $channel, $stagedBytes, id FROM sources WHERE id = $sourceId
                     ON CONFLICT (source_id, channel) DO UPDATE SET staged_bytes = excluded.staged_bytes, refused_rule = NULL`,
                )
                .run(params).changes;
            conn.query(
                `INSERT INTO source_reports (report, source_id, channel)
                 SELECT $report, source_id, channel FROM source_states WHERE source_id = $sourceId AND channel = $channel
                 ON CONFLICT (source_id, channel) DO UPDATE SET report = excluded.report`,
            ).run(params);
            return changes;
        }),
    );
}

/**
 * The one write of a pass that the source rules refused: one upsert that writes the rule and clears the pending
 * mark, which the table `CHECK` requires. It keeps the staged bytes and the report, because the staged files of an
 * earlier pass stay. `rule` is a member of the union of the source rules. Returns rows changed: `0` when the source
 * row is gone.
 */
export function writeSourceRefused(sourceId: string, channel: SourceChannel, rule: string): Result<number, DbError> {
    return tryMutation("writeSourceRefused", (conn) => {
        return conn
            .query(
                `INSERT INTO source_states (channel, profile_pending, refused_rule, source_id) SELECT ?1, 0, ?2, id FROM sources WHERE id = ?3
                 ON CONFLICT (source_id, channel) DO UPDATE SET profile_pending = 0, refused_rule = excluded.refused_rule`,
            )
            .run(channel, rule, sourceId).changes;
    });
}

/** Clears the pending profile of a source in one channel, after the harness started or completed it. Returns rows changed: `0` when the channel has no row of the source. */
export function clearProfilePending(sourceId: string, channel: SourceChannel): Result<number, DbError> {
    return tryMutation("clearProfilePending", (conn) => {
        return conn.query("UPDATE source_states SET profile_pending = 0 WHERE source_id = ? AND channel = ?").run(sourceId, channel).changes;
    });
}

/** Deletes the legacy mark of an analysis, after its old tree moved or after its marker showed no tree. Returns rows changed. */
export function deleteLegacyInputMove(analysisId: string): Result<number, DbError> {
    return tryMutation("deleteLegacyInputMove", (conn) => {
        return conn.query("DELETE FROM legacy_input_moves WHERE analysis_id = ?").run(analysisId).changes;
    });
}

// --- Data model: LLM usage ledger ---

/**
 * What a provider reported for ONE call, named for the harness `ChatUsage` fields it carries.
 *
 * Every quantity is independently optional and an absent one means "not reported", never zero — a
 * provider that reports totals without a cache breakdown is legitimate, and flattening that to `0`
 * would turn an unknown into a measurement. The five are NOT addable: cache-creation, cache-read, and
 * reasoning counts are breakdowns *of* the input and output counts, so nothing here or downstream
 * combines them into a single figure.
 */
export type LlmUsageTokens = {
    inputTokens?: number;
    outputTokens?: number;
    cacheCreationInputTokens?: number;
    cacheReadInputTokens?: number;
    reasoningTokens?: number;
};

/** One ledger row as the storage layer takes it — the harness's `LlmUsageRecord` already flattened to columns by its caller. */
export type LlmUsageEntry = {
    /** The harness's idempotency key, stable across every replay of the same call. It is the row's whole identity. */
    recordKey: string;
    /**
     * When the record was observed, epoch millis. The harness stamps no time on a record (its own
     * decision), so arrival at this sink is the only clock available — the caller stamps `Date.now()`
     * as it hands the record over. An upsert of an existing key deliberately leaves the stored value
     * alone, so the ledger's time axis records when the work happened, not when a replay re-delivered it.
     */
    recordedAt: number;
    /** The agent that made the call — a sub-agent records under its own id. */
    agentId: string;
    /** The record's provenance path, already joined into one string by the caller. */
    callPath: string;
    /** The harness `Scope` discriminant (`"analysis"`). */
    scopeKind: string;
    /** The scoped workload id. Not a foreign key: it may name a workload this database never held. */
    scopeId: string;
    threadId?: string;
    runId?: string;
    stepId?: string;
    requestedModelId?: string;
    servedModelId?: string;
    usage: LlmUsageTokens;
};

/**
 * Persists one usage record, upserting on the harness's `recordKey`.
 *
 * The harness guarantees key stability, NOT at-most-once delivery: a replayed durable workflow body
 * re-fires `record` with a byte-identical key, so this must never insert a second row or fail on the
 * clash. `DO UPDATE` over `DO NOTHING` follows the seam's contract literally — on a pure replay the
 * two are equivalent (the replayed body reports the cached call's identical figures), but on a genuine
 * step retry that re-executes the call for real, last-writer-wins reflects the retry's actual spend
 * where `DO NOTHING` would pin the abandoned attempt's.
 *
 * `recorded_at` is deliberately absent from the conflict update (see {@link LlmUsageEntry.recordedAt}),
 * as is the attribution — the same key is the same call, so its agent, path, scope, and frame cannot
 * have changed. Unreported token quantities bind as SQL NULL, never `0`.
 */
export function upsertLlmUsage(entry: LlmUsageEntry): Result<void, DbError> {
    return tryMutation("upsertLlmUsage", (conn) => {
        conn.query(
            `INSERT INTO llm_usage (
                 record_key, recorded_at, agent_id, call_path, scope_kind, scope_id,
                 thread_id, run_id, step_id, requested_model_id, served_model_id,
                 input_tokens, output_tokens, cache_creation_input_tokens, cache_read_input_tokens, reasoning_tokens
             )
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(record_key) DO UPDATE SET
                 requested_model_id = excluded.requested_model_id,
                 served_model_id = excluded.served_model_id,
                 input_tokens = excluded.input_tokens,
                 output_tokens = excluded.output_tokens,
                 cache_creation_input_tokens = excluded.cache_creation_input_tokens,
                 cache_read_input_tokens = excluded.cache_read_input_tokens,
                 reasoning_tokens = excluded.reasoning_tokens`,
        ).run(
            entry.recordKey,
            entry.recordedAt,
            entry.agentId,
            entry.callPath,
            entry.scopeKind,
            entry.scopeId,
            // `?? null` on every optional: bun:sqlite binds `null` as SQL NULL but rejects `undefined`,
            // and NULL is precisely the "not reported" the ledger must preserve.
            entry.threadId ?? null,
            entry.runId ?? null,
            entry.stepId ?? null,
            entry.requestedModelId ?? null,
            entry.servedModelId ?? null,
            entry.usage.inputTokens ?? null,
            entry.usage.outputTokens ?? null,
            entry.usage.cacheCreationInputTokens ?? null,
            entry.usage.cacheReadInputTokens ?? null,
            entry.usage.reasoningTokens ?? null,
        );
    });
}

// --- Data model: provenance ---

/**
 * Persists the PROV-JSON serialization of an analysis's provenance document and its integrity
 * columns. All three are required — unsigned provenance is never written (the signing key is
 * generated on first use, so absence is a hard fault, not a graceful-degradation case). The
 * UPDATE atomically rotates the chain: the current `provenance_chain_hash` becomes
 * `provenance_prev_chain_hash` before the new values land, so the verifier can always recompute
 * `chainHash = SHA-256(prevChainHash || provJson)` from stored data alone. Deliberately does NOT
 * bump `updated_at`: provenance is recorded metadata flushed asynchronously, not a user data-edit
 * — the same reasoning as `touchAnchor` leaving `updatedAt` alone. Returns rows changed.
 */
export function updateAnalysisProvenance(id: string, provenance: string, chainHash: string, signature: string): Result<number, DbError> {
    return tryMutation("updateAnalysisProvenance", (conn) => {
        return conn
            .query(
                `UPDATE analyses
                 SET provenance = ?,
                     provenance_prev_chain_hash = provenance_chain_hash,
                     provenance_chain_hash = ?,
                     provenance_signature = ?
                 WHERE id = ?`,
            )
            .run(provenance, chainHash, signature, id).changes;
    });
}

// --- Data model: the package-store transfers ---

/**
 * Begin a transfer run of one kind: reset every counter and write the starting state.
 *
 * Every counter resets here, because a run always begins with nothing transferred and the totals stay
 * absent until the resolve. The phase resets with them: the new run declares none until its child names
 * one. This is the write that leaves a terminal state: `failed`, `declined`, and `canceled` all move to
 * `pending` through it, which is the retry the lifecycle permits.
 *
 * An upsert, because the very first run on a machine has no row and a retry rewrites the row it has.
 */
export function startTransferRun(kind: TransferKind, params: { state: "pending" | "running"; holderPid: number | null }): Result<void, DbError> {
    const now = Date.now();
    return tryMutation("startTransferRun", (conn) => {
        conn.query(
            `INSERT INTO transfers (
                 id, created_at, updated_at, state, bytes_transferred, total_bytes,
                 layers_completed, total_layers, digest, message, holder_pid, phase
             )
             VALUES (?, ?, ?, ?, 0, NULL, 0, NULL, NULL, NULL, ?, NULL)
             ON CONFLICT(id) DO UPDATE SET
                 updated_at = excluded.updated_at,
                 state = excluded.state,
                 bytes_transferred = 0,
                 total_bytes = NULL,
                 layers_completed = 0,
                 total_layers = NULL,
                 digest = NULL,
                 message = NULL,
                 holder_pid = excluded.holder_pid,
                 phase = NULL`,
        ).run(kind, now, now, params.state, params.holderPid);
    });
}

/**
 * Record what the resolve of a transfer declares: its digest, and the exact totals when the source
 * states them.
 *
 * Written ONE time for each run, at the moment the source resolves. A catalog manifest declares the
 * size of every layer before the first byte arrives, so neither total is an estimate. An image pull
 * declares no byte total, and the two totals then stay NULL.
 *
 * A pure UPDATE, never an insert. A resolve that finds the machine up to date must not mint a row for
 * a kind that no transfer ever ran — such a kind reports "no transfer ran", which is the truth.
 * Returns rows changed: `0` when there is no row to annotate.
 */
export function recordTransferResolve(
    kind: TransferKind,
    params: { digest: string; totalBytes: number | null; totalLayers: number | null },
): Result<number, DbError> {
    return tryMutation("recordTransferResolve", (conn) => {
        return conn
            .query("UPDATE transfers SET updated_at = ?, total_bytes = ?, total_layers = ?, digest = ? WHERE id = ?")
            .run(Date.now(), params.totalBytes, params.totalLayers, params.digest, kind).changes;
    });
}

/**
 * Record how far the live transfer has moved. Returns rows changed — `0` when no run holds the row.
 *
 * This is also the heartbeat: `updated_at` moves on every call, thus a caller that has no new byte to
 * report still proves that the child is alive. A reader corrects a `running` row that stopped moving.
 *
 * `phase` is optional, and the `COALESCE` makes the two intents one statement. A call that names a
 * phase writes it, and a call that names none keeps the stored value. Thus the phase survives the
 * progress writes between the two phase changes, and the caller does not read the row first. The
 * function cannot clear a phase, which is deliberate: only `startTransferRun` returns a row to none.
 */
export function recordTransferProgress(
    kind: TransferKind,
    params: { bytesTransferred: number; layersCompleted: number; phase?: TransferPhase },
): Result<number, DbError> {
    return tryMutation("recordTransferProgress", (conn) => {
        return conn
            .query("UPDATE transfers SET updated_at = ?, bytes_transferred = ?, layers_completed = ?, phase = COALESCE(?, phase) WHERE id = ?")
            .run(Date.now(), params.bytesTransferred, params.layersCompleted, params.phase ?? null, kind).changes;
    });
}

/**
 * Settle a transfer in a terminal state, and release the holder.
 *
 * `holder_pid` clears here because the child is over in every one of the four cases, and a stale pid
 * would name a process that a later cancel must not signal.
 *
 * An upsert, because `declined` records a setup answer of no on a machine that has no row yet.
 */
export function settleTransfer(
    kind: TransferKind,
    params: { state: "installed" | "failed" | "declined" | "canceled"; message: string | null },
): Result<void, DbError> {
    const now = Date.now();
    return tryMutation("settleTransfer", (conn) => {
        conn.query(
            `INSERT INTO transfers (
                 id, created_at, updated_at, state, bytes_transferred, total_bytes,
                 layers_completed, total_layers, digest, message, holder_pid
             )
             VALUES (?, ?, ?, ?, 0, NULL, 0, NULL, NULL, ?, NULL)
             ON CONFLICT(id) DO UPDATE SET
                 updated_at = excluded.updated_at,
                 state = excluded.state,
                 message = excluded.message,
                 holder_pid = NULL`,
        ).run(kind, now, now, params.state, params.message);
    });
}

// --- Data model: the package-store acquisition flights ---

/**
 * Claim the flight for one normalized spec, and report whether this process owns it.
 *
 * The upsert IS the single-flight decision, in one atomic statement, thus two processes — and two
 * calls inside one process — cannot both own the flight for a key. `true` means "this call owns the
 * flight and must run the work"; `false` means "a flight is already live, thus subscribe to it".
 *
 * A `failed` row is a terminal record, not a live flight: the conflict branch flips it back to
 * `queued`, clears its message, and hands the key to this caller. Thus a retry of the same spec
 * claims the same row, and the recorded failure clears with the retry. Only a live row refuses.
 *
 * A claimed row starts `queued`, never `running`: a slot under the concurrency cap is a second
 * decision, and {@link promoteStoreFlight} makes it.
 */
export function claimStoreFlight(params: {
    id: string;
    ecosystem: "python" | "r" | null;
    spelling: string;
    specifier: string;
    holderPid: number;
}): Result<boolean, DbError> {
    const now = Date.now();
    return tryMutation("claimStoreFlight", (conn) => {
        return (
            conn
                .query(
                    `INSERT INTO package_store_flights (
                     id, created_at, updated_at, state, ecosystem, spelling, specifier, progress, message, holder_pid
                 )
                 VALUES (?, ?, ?, 'queued', ?, ?, ?, NULL, NULL, ?)
                 ON CONFLICT(id) DO UPDATE SET
                     created_at = excluded.created_at,
                     updated_at = excluded.updated_at,
                     state = 'queued',
                     progress = NULL,
                     message = NULL,
                     holder_pid = excluded.holder_pid
                 WHERE package_store_flights.state = 'failed'`,
                )
                .run(params.id, now, now, params.ecosystem, params.spelling, params.specifier, params.holderPid).changes === 1
        );
    });
}

/**
 * Settle a flight as `failed`, with the reason the surfaces render. Returns rows changed.
 *
 * The message holds the WHOLE error text behind its phase — the row is the one durable copy after
 * the debris pass collects the report file, thus a truncation here would destroy the trace. The
 * surfaces bound the render instead. The progress clears, because a terminal row reports a reason,
 * not a live line.
 */
export function settleStoreFlightFailure(params: { id: string; message: string }): Result<number, DbError> {
    return tryMutation("settleStoreFlightFailure", (conn) => {
        return conn
            .query("UPDATE package_store_flights SET updated_at = ?, state = 'failed', progress = NULL, message = ? WHERE id = ?")
            .run(Date.now(), params.message, params.id).changes;
    });
}

/**
 * Move a queued flight to `running`, but only while fewer than `cap` flights already run.
 *
 * The cap lives in the WHERE clause rather than in a read-then-decide pair, because two owners that each
 * read the count and then wrote would both pass a cap of one. One statement is one write transaction, so
 * the count and the promotion cannot straddle another writer. Returns rows changed: `0` means that every
 * slot is taken, thus the caller waits and asks again.
 */
export function promoteStoreFlight(params: { id: string; cap: number }): Result<number, DbError> {
    return tryMutation("promoteStoreFlight", (conn) => {
        return conn
            .query(
                `UPDATE package_store_flights SET updated_at = ?, state = 'running'
                 WHERE id = ? AND state = 'queued'
                   AND (SELECT COUNT(*) FROM package_store_flights WHERE state = 'running') < ?`,
            )
            .run(Date.now(), params.id, params.cap).changes;
    });
}

/** Record the newest provisioner line of a live flight, so a subscriber reports the same progress. Returns rows changed. */
export function recordStoreFlightProgress(params: { id: string; progress: string }): Result<number, DbError> {
    return tryMutation("recordStoreFlightProgress", (conn) => {
        return conn.query("UPDATE package_store_flights SET updated_at = ?, progress = ? WHERE id = ?").run(Date.now(), params.progress, params.id).changes;
    });
}

/**
 * Remove a flight row, with its subscriptions.
 *
 * This is how a flight ends, in every outcome. A finished flight is not a cache: a row that survived a
 * failure would dedup the next request for the same spec against work that never landed. The
 * subscriptions go with it through the cascade.
 */
export function deleteStoreFlight(id: string): Result<number, DbError> {
    return tryMutation("deleteStoreFlight", (conn) => {
        return countDeleted(conn, "DELETE FROM package_store_flights WHERE id = ? RETURNING id", id);
    });
}

/**
 * Remove the flight row that a killed owner left, but only while `holderPid` still holds it. Returns rows
 * changed: `0` when a different holder claimed the key after the sweep read the row.
 *
 * The sweep reads the row, probes the pid, and then deletes. A second process can sweep the same row and
 * claim the key again in that window, and a delete by id alone would then remove the row of a live flight.
 */
export function deleteDeadStoreFlight(params: { id: string; holderPid: number }): Result<number, DbError> {
    return tryMutation("deleteDeadStoreFlight", (conn) => {
        return countDeleted(conn, "DELETE FROM package_store_flights WHERE id = ? AND holder_pid = ? RETURNING id", params.id, params.holderPid);
    });
}

/**
 * Subscribe an analysis to a live flight, or record the terminal subscription that belongs to no analysis.
 *
 * `analysisId` of `null` is the plain `inflexa store add` in a terminal: it keeps the flight alive and it
 * has no farm to extend. A second subscription of the same subscriber is a no-op, because a request that
 * repeats must not make the flight outlive one cancel for each repeat.
 */
export function subscribeStoreFlight(params: { flightId: string; analysisId: string | null }): Result<number, DbError> {
    return tryMutation("subscribeStoreFlight", (conn) => {
        return conn
            .query("INSERT OR IGNORE INTO package_store_flight_subscriptions (flight_id, analysis_id) VALUES (?, ?)")
            .run(params.flightId, params.analysisId).changes;
    });
}

/**
 * Remove one subscription. Returns rows changed: `0` when that subscriber was not subscribed.
 *
 * A cancel removes one subscription and never the flight. The flight stops when the count reaches zero,
 * and its owner is what reads that count — refer to `countStoreFlightSubscribers`.
 *
 * The two branches are one statement each rather than `analysis_id IS ?`, because SQLite compares a bound
 * NULL with `=` as unknown, thus the terminal subscription would never match.
 */
export function unsubscribeStoreFlight(params: { flightId: string; analysisId: string | null }): Result<number, DbError> {
    return tryMutation("unsubscribeStoreFlight", (conn) => {
        return params.analysisId === null
            ? conn.query("DELETE FROM package_store_flight_subscriptions WHERE flight_id = ? AND analysis_id IS NULL").run(params.flightId).changes
            : conn.query("DELETE FROM package_store_flight_subscriptions WHERE flight_id = ? AND analysis_id = ?").run(params.flightId, params.analysisId)
                  .changes;
    });
}

// --- Data model: the pending set of `inflexa store add` ---

/**
 * Enqueue one approved add into the pending set.
 *
 * A repeat of one spec for one analysis stays one entry: the flush deduplicates by the flight key
 * anyway, and the queue is a readout the surfaces render, thus a doubled line would only mislead.
 * The dedup rides in the WHERE of the one insert rather than a UNIQUE constraint, because
 * `analysis_id` is nullable and the pair of partial indexes would outweigh a queue this small.
 * `IS ?` carries the two nullable columns, thus a NULL binding compares as a value and the one
 * statement covers every case with no read-then-decide race between two writers.
 */
export function enqueuePendingStoreAdd(params: {
    spelling: string;
    specifier: string;
    ecosystem: "python" | "r" | null;
    analysisId: string | null;
}): Result<void, DbError> {
    const now = Date.now();
    return tryMutation("enqueuePendingStoreAdd", (conn) => {
        // The dedupe compares the spelling, the specifier, and the track: two
        // spellings of one fold are two queries, thus they are two rows. A person
        // who wrote `decoupleR` did not ask for `decoupler`.
        conn.query(
            "INSERT INTO pending_store_adds (id, created_at, spelling, specifier, ecosystem, analysis_id) " +
                "SELECT ?, ?, ?, ?, ?, ? WHERE NOT EXISTS (" +
                "SELECT 1 FROM pending_store_adds WHERE spelling = ? AND specifier = ? AND ecosystem IS ? AND analysis_id IS ?)",
        ).run(
            randomUUIDv7(),
            now,
            params.spelling,
            params.specifier,
            params.ecosystem,
            params.analysisId,
            params.spelling,
            params.specifier,
            params.ecosystem,
            params.analysisId,
        );
    });
}

/**
 * Take the whole pending set, atomically: read every entry and delete them in one transaction.
 *
 * The claim is what makes two flushers safe: the second one reads an empty set and runs nothing. An
 * entry that arrives after the claim belongs to the next flush, which is exactly the batch boundary
 * the grace protects.
 */
export function claimPendingStoreAdds(): Result<
    { id: string; createdAt: number; spelling: string; specifier: string; ecosystem: "python" | "r" | null; analysisId: string | null }[],
    DbError
> {
    return tryMutation("claimPendingStoreAdds", (conn) => {
        const take = conn.transaction(() => {
            const rows = conn
                .query<
                    {
                        id: string;
                        created_at: number;
                        spelling: string;
                        specifier: string;
                        ecosystem: "python" | "r" | null;
                        analysis_id: string | null;
                    },
                    []
                >("SELECT id, created_at, spelling, specifier, ecosystem, analysis_id FROM pending_store_adds ORDER BY created_at, id")
                .all();
            conn.query("DELETE FROM pending_store_adds").run();
            return rows;
        });
        return take().map((r) => ({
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
 * Move a whole batch of queued flights to `running`, but only while the count of OTHER live acquire
 * runs stays under `cap`.
 *
 * The cap bounds concurrent provisioner RUNS, not rows: one flush promotes its whole batch as one
 * run. The distinct holder pids of the running rows count the runs, and the batch's own pid is
 * excluded so a retry of a half-promoted batch cannot block itself. One statement, so the count and
 * the promotion cannot straddle another writer. Returns rows changed: fewer than the batch size
 * means that every slot is taken, and the caller waits and asks again.
 */
export function promoteStoreFlightBatch(params: { ids: readonly string[]; holderPid: number; cap: number }): Result<number, DbError> {
    return tryMutation("promoteStoreFlightBatch", (conn) => {
        if (params.ids.length === 0) return 0;
        const marks = params.ids.map(() => "?").join(", ");
        return conn
            .query(
                `UPDATE package_store_flights SET updated_at = ?, state = 'running'
                 WHERE id IN (${marks}) AND state = 'queued'
                   AND (SELECT COUNT(DISTINCT holder_pid) FROM package_store_flights WHERE state = 'running' AND holder_pid != ?) < ?`,
            )
            .run(Date.now(), ...params.ids, params.holderPid, params.cap).changes;
    });
}

/**
 * Marks a terminal run as seen at `atMs`. A run keeps its first mark: a second call changes nothing and returns
 * `0`, so a repeat is idempotent and `seen_at` stays the time of the first sight. Returns rows changed: `1` for a
 * new mark. An `analysisId` with no row trips the foreign key (`constraint_violation`).
 */
export function recordRunSeen(runId: string, analysisId: string, atMs: number): Result<number, DbError> {
    return tryMutation("recordRunSeen", (conn) => {
        return conn
            .query("INSERT INTO run_seen_marks (run_id, seen_at, analysis_id) VALUES (?, ?, ?) ON CONFLICT(run_id) DO NOTHING")
            .run(runId, atMs, analysisId).changes;
    });
}

// --- Data model: the pins and the recent files of the picker ---

/**
 * Pins a path for the machine. It mints the id and the times, and runs one `INSERT … ON CONFLICT(path)` that
 * changes no value, so `RETURNING` gives the stored row. When a pin of the path exists, that pin stays, with its
 * first label, and `created` is `false`. A blank `label` is stored by the caller as `null`.
 */
export function addPin(input: { path: string; label: string | null; isDir: boolean }): Result<{ pin: PickerPin; created: boolean }, DbError> {
    const id = randomUUIDv7();
    const now = Date.now();
    return tryMutation("addPin", (conn) =>
        // The conflict branch updates the existing row, and `RETURNING` gives it, thus the statement always returns a row.
        conn
            .query<
                { id: string; created_at: number; updated_at: number; path: string; label: string | null; is_dir: number },
                [string, number, number, string, string | null, number]
            >(
                `INSERT INTO picker_pins (id, created_at, updated_at, path, label, is_dir) VALUES (?, ?, ?, ?, ?, ?)
                 ON CONFLICT(path) DO UPDATE SET path = excluded.path
                 RETURNING id, created_at, updated_at, path, label, is_dir`,
            )
            .get(id, now, now, input.path, input.label, input.isDir ? 1 : 0),
    ).andThen((row): Result<{ pin: PickerPin; created: boolean }, DbError> => {
        if (row === null) return err({ type: "mutation_failed", op: "addPin", cause: new Error("the pin upsert returned no row") });
        const pin: PickerPin = {
            id: row.id,
            createdAt: row.created_at,
            updatedAt: row.updated_at,
            path: row.path,
            label: row.label,
            isDir: row.is_dir === 1,
        };
        return ok({ pin, created: row.id === id });
    });
}

/** Removes a pin by its id. Returns rows changed: `0` when no pin has the id. */
export function removePin(id: string): Result<number, DbError> {
    return tryMutation("removePin", (conn) => {
        return conn.query("DELETE FROM picker_pins WHERE id = ?").run(id).changes;
    });
}

/**
 * Records a recent file of one scope in one transaction. It moves `updated_at` of the row of the path when the
 * row exists, else it inserts a row. Then it deletes the oldest rows of the same scope past `cap`, and no row of
 * another scope. A `null` `analysisId` is the machine scope. An `analysisId` with no row trips the foreign key
 * (`constraint_violation`). The update comes first because the target of `ON CONFLICT` must name one partial
 * index, and the two scopes have two indexes.
 */
export function recordRecentFile(input: { path: string; isDir: boolean; analysisId: string | null; cap: number }): Result<void, DbError> {
    return withTransaction("recordRecentFile", () =>
        tryMutation("recordRecentFile", (conn) => {
            const now = Date.now();
            const moved = conn
                .query("UPDATE recent_files SET updated_at = ?, is_dir = ? WHERE path = ? AND analysis_id IS ?")
                .run(now, input.isDir ? 1 : 0, input.path, input.analysisId).changes;
            if (moved === 0) {
                conn.query("INSERT INTO recent_files (id, created_at, updated_at, path, is_dir, analysis_id) VALUES (?, ?, ?, ?, ?, ?)").run(
                    randomUUIDv7(),
                    now,
                    now,
                    input.path,
                    input.isDir ? 1 : 0,
                    input.analysisId,
                );
            }
            conn.query(
                `DELETE FROM recent_files WHERE analysis_id IS ? AND id NOT IN (
                     SELECT id FROM recent_files WHERE analysis_id IS ? ORDER BY updated_at DESC, id DESC LIMIT ?
                 )`,
            ).run(input.analysisId, input.analysisId, input.cap);
        }),
    );
}
