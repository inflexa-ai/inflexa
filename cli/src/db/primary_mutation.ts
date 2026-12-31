import type { Database, SQLQueryBindings } from "bun:sqlite";
import type { LeafKind } from "@inflexa-ai/prov-kernel";
import { randomUUIDv7 } from "bun";
import { err, ok, Result } from "neverthrow";
import { tryMutation, walPathOf, withTransaction } from "./util.ts";
import {
    type DeletedAnalysis,
    evidencePinFromRow,
    type EvidencePinRow,
    fileKeyOwnerColumn,
    folderAndAboveJson,
    getOpenProvLog,
    getProvLogCheckpoint,
    ITEM_OVER_PATH_SQL,
    type LegacyInputMove,
    PROJECT_COLS,
    projectFromRow,
    type ProjectRow,
    type ProvLog,
    type ProvLogLeafRow,
    underPathSql,
} from "./primary_query.ts";
import type { TransferKind, TransferPhase } from "../types/store.ts";
import type { DbError } from "./errors.ts";
import type { Anchor, AnchorId } from "../types/anchor.ts";
import type { Project, ProjectId } from "../types/project.ts";
import type { PickerPin } from "../types/picker.ts";
import type { EvidencePin, EvidencePinKind } from "../types/evidence_pin.ts";
import type { FileKeyFact, FileKeyOwner } from "../types/file_key.ts";
import type { Analysis } from "../types/analysis.ts";
import type { ItemOutcome, ItemRef, SourceItem } from "../types/source.ts";
import { asStr256, type Str256 } from "../lib/types.ts";
import { canonicalPath, isRootPath, parentPathOf, pathBaseName, pathBound, pathFormOf, pathRoot, pathSeparator } from "../lib/paths.ts";
import { present } from "../lib/present.ts";
import { projectNameFromFolder, uniqueProjectName } from "../lib/project_name.ts";
import { chooseSourceEntry, entryKey, EntryKeys, fallbackMount, folderMount } from "../lib/source_entry.ts";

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

/**
 * Re-points an anchor from `from` to `to`, only while its `cachedPath` is still `from`. A caller reads the disk between
 * its read of the row and this write, and the condition keeps a relocation that a person makes in that time. A real data
 * edit, so it bumps `updatedAt`; the `lastSeen` heartbeat stays separate. Returns rows changed — `0` when no such anchor
 * exists, or when its folder changed since the read.
 */
export function updateAnchorCachedPath(id: string, from: string, to: string): Result<number, DbError> {
    return tryMutation("updateAnchorCachedPath", (conn) => {
        return conn.query("UPDATE anchors SET cached_path = ?, updated_at = ? WHERE id = ? AND cached_path = ?").run(to, Date.now(), id, from).changes;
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

/** How {@link insertAnalysis} picks the project of a new analysis. */
export type AnalysisProjectChoice =
    /**
     * The project that the person named, by its id. With `becomesHome`, the folder of the analysis becomes the home
     * folder of the project, and the insert needs a project with no home folder and no analysis.
     */
    | { type: "named"; projectId: ProjectId; becomesHome: boolean }
    /**
     * The project of the folder of the analysis. When the folder has no project, a new project with that folder as
     * its home, the id that the caller minted, and a name from the base name of the folder by the name rule.
     */
    | { type: "folder"; newProjectId: ProjectId };

/**
 * The refusal of a `becomesHome` choice: the named project has a home folder or an analysis, thus the folder of this
 * analysis does not become its home, and nothing is written.
 */
type ProjectHasFolder = { type: "project_has_folder" };

/**
 * What {@link insertAnalysis} did. `inserted` gives the analysis, its project, whether that project is new, and the
 * items that it added.
 */
export type InsertAnalysisOutcome =
    | {
          type: "inserted";
          analysis: Analysis;
          project: Project;
          projectCreated: boolean;
          /** The id of the Local files source of the project after the add, or `null` when no path was added and the project has no source made by this call. */
          sourceId: string | null;
          items: AddedItem[];
      }
    | ProjectHasFolder;

/** The name that the server gives an analysis with no name. A taken name gets a number from 2 up after a space. */
export const NEUTRAL_ANALYSIS_NAME = "Untitled analysis";

/**
 * The first of `Untitled analysis`, `Untitled analysis 2`, `Untitled analysis 3`, and so on that no analysis of the
 * project has, with no regard to case. `LIKE` and `toLowerCase` agree here, because the neutral names are ASCII and
 * hold no wildcard. The caller holds the write lock, thus no other connection takes the name before the insert.
 */
function freeAnalysisName(conn: Database, projectId: string): Str256 {
    // The statement selects `name` by name, so the row shape below holds.
    const rows = conn
        .query<{ name: string }, [string, string]>("SELECT name FROM analyses WHERE project_id = ? AND name LIKE ? || '%'")
        .all(projectId, NEUTRAL_ANALYSIS_NAME);
    const taken = new Set(rows.map((row) => row.name.toLowerCase()));
    let name = NEUTRAL_ANALYSIS_NAME;
    for (let n = 2; taken.has(name.toLowerCase()); n += 1) name = `${NEUTRAL_ANALYSIS_NAME} ${n}`;
    return asStr256(name);
}

/**
 * Inserts a new analysis, with its project and its items, in one `IMMEDIATE` transaction. The caller mints each id
 * (`randomUUIDv7()`) and resolves the slug before calling.
 *
 * - A named project is read in the transaction, and its write lock makes the read a guard: no other connection
 *   deletes the project before the commit. A project row that is gone gives `null` on the ok channel.
 * - A `becomesHome` choice sets the home folder only of a project with no home folder and no analysis, and else gives
 *   `project_has_folder` on the ok channel, with nothing written. A folder that is the home of another project is a
 *   `constraint_violation` of kind `unique` (`uq_projects_anchor`), and it rolls back the whole call.
 * - A folder choice joins the project of the anchor, else it inserts a new folder project.
 * - A `null` name gives the first free neutral name of the project, and marks the analysis to take the name of its
 *   goal ({@link nameAnalysisFromGoal}). The outcome carries the name that the row holds.
 * - The items run the body of {@link addItems} in this transaction, with no second copy of its statements.
 *
 * A foreign-key refusal that remains comes from the anchor (a prune between the anchor write and this
 * transaction). It rolls back the project, the source, and the items, and stays a `constraint_violation` of kind
 * `foreign_key`, never `null`.
 */
export function insertAnalysis(
    analysis: Omit<Analysis, "projectId" | "name"> & { name: Str256 | null },
    project: AnalysisProjectChoice,
    items: ItemsToAdd = { refs: [], newSourceId: "", copyPaths: new Set() },
): Result<InsertAnalysisOutcome | null, DbError> {
    return withTransaction("insertAnalysis", () =>
        tryMutation("insertAnalysis", (conn): InsertAnalysisOutcome | null => {
            const target = resolveAnalysisProject(conn, analysis, project);
            if (target === null || "type" in target) return target;

            if (target.created) insertProjectRow(conn, target.project);
            const added = addItemsIn(conn, target.project.id, items, analysis.createdAt);
            // A project that this call made holds no analysis, thus no name of it is taken.
            const name = analysis.name ?? (target.created ? asStr256(NEUTRAL_ANALYSIS_NAME) : freeAnalysisName(conn, target.project.id));
            conn.query(
                "INSERT INTO analyses (id, created_at, updated_at, name, slug, name_pending, anchor_id, project_id, last_activity_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
            ).run(
                analysis.id,
                analysis.createdAt,
                analysis.updatedAt,
                name,
                analysis.slug,
                analysis.name === null ? 1 : 0,
                analysis.anchorId,
                target.project.id,
                analysis.createdAt,
            );
            return {
                type: "inserted",
                analysis: { ...analysis, name, projectId: target.project.id },
                project: target.project,
                projectCreated: target.created,
                sourceId: added.sourceId,
                items: added.items,
            };
        }),
    );
}

/** The folder of an anchor and the row of its project, or the NULL columns of the `LEFT JOIN` when the folder has no project. */
type FolderHomeRow = { cached_path: string } & (ProjectRow | { [K in keyof ProjectRow]: null });

/**
 * The project of a new analysis, in the transaction of the insert: the named project, with its new home folder when
 * the choice asks for one, else the project of the folder, else a new folder project that the caller inserts. `null`
 * when the named project row is gone. `project_has_folder` when the choice asks for a home folder and the project has
 * a home folder or an analysis.
 */
function resolveAnalysisProject(
    conn: Database,
    analysis: Pick<Analysis, "createdAt" | "anchorId">,
    choice: AnalysisProjectChoice,
): { project: Project; created: boolean } | ProjectHasFolder | null {
    if (choice.type === "named") {
        if (choice.becomesHome) {
            const homed = conn
                .query<ProjectRow, [number, string, string]>(
                    `UPDATE projects SET updated_at = MAX(updated_at, ?), anchor_id = ?
                     WHERE id = ? AND anchor_id IS NULL AND NOT EXISTS (SELECT 1 FROM analyses WHERE project_id = projects.id)
                     RETURNING ${PROJECT_COLS}`,
                )
                .get(analysis.createdAt, analysis.anchorId, choice.projectId);
            if (homed !== null) return { project: projectFromRow(homed), created: false };
            // No row from the write means that a condition of it failed or that the project is gone, and the read tells the two apart.
            return conn.query("SELECT 1 FROM projects WHERE id = ?").get(choice.projectId) === null ? null : { type: "project_has_folder" };
        }
        const row = conn.query<ProjectRow, [string]>(`SELECT ${PROJECT_COLS} FROM projects WHERE id = ?`).get(choice.projectId);
        return row ? { project: projectFromRow(row), created: false } : null;
    }
    // One statement gives the folder of the anchor and the row of its project, NULL columns when the folder has no
    // project. An anchor row that is gone gives no row: the insert of the project then fails on its foreign key, the
    // same as the insert of the analysis would.
    const home = conn
        .query<FolderHomeRow, [string]>(
            `SELECT n.cached_path, p.* FROM anchors n LEFT JOIN (SELECT ${PROJECT_COLS} FROM projects) p ON p.anchor_id = n.id WHERE n.id = ?`,
        )
        .get(analysis.anchorId);
    if (home !== null && home.id !== null) return { project: projectFromRow(home), created: false };
    const folderName = home ? pathBaseName(home.cached_path) : "";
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
    return withTransaction("updateAnalysisProject", () =>
        tryMutation("updateAnalysisProject", (conn) => {
            if (conn.query("SELECT 1 FROM projects WHERE id = ?").get(projectId) === null) return null;
            const now = Date.now();
            return conn
                .query("UPDATE analyses SET updated_at = ?, project_id = ?, last_activity_at = MAX(last_activity_at, ?) WHERE id = ?")
                .run(now, projectId, now, id).changes;
        }),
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

/**
 * Which document from before the log the caller of a delete knows, for example a `ProvenanceVersion` from before an export. A row with
 * another chain hash has a document that the caller did not see. `any`: the person deletes the history too.
 */
export type ExpectedProvenance = { readonly chainHash: string | null } | "any";

/**
 * Deletes a single analysis by id. Its child rows (the run marks, the legacy mark, the recent files, the evidence pins) cascade via
 * their FKs. `absent`: the database has no row of it. `changed`: its row is not the `expected` one, and nothing is written.
 *
 * An analysis with entries in the provenance log is a `constraint_violation` (`foreign_key`): {@link appendProvLog} deletes it with its
 * `redact`. In another transaction the answer is an `ok`, and the commit of that transaction gives the violation.
 */
export function deleteAnalysis(id: string, expected: ExpectedProvenance): Result<"deleted" | "absent" | "changed", DbError> {
    return withTransaction("deleteAnalysis", () => tryMutation("deleteAnalysis", (conn) => deleteAnalysisRow(conn, id, expected)));
}

/**
 * The delete of one analysis, for {@link deleteAnalysis} and for the erase in {@link appendProvLog}. The caller has a transaction:
 * the delete writes the row of `deleted_analyses` with it, thus the removal of the old bytes is not lost.
 */
function deleteAnalysisRow(conn: Database, id: string, expected: ExpectedProvenance): "deleted" | "absent" | "changed" {
    const isAny = expected === "any";
    const deleted = countDeleted(
        conn,
        "DELETE FROM analyses WHERE id = ?1 AND (?2 OR provenance_chain_hash IS ?3) RETURNING id",
        id,
        isAny,
        isAny ? null : expected.chainHash,
    );
    if (deleted === 0) return conn.query("SELECT 1 FROM analyses WHERE id = ?").get(id) === null ? "absent" : "changed";
    insertDeletedAnalysis(conn, id);
    return "deleted";
}

/**
 * Makes the removal of the old bytes of an analysis due. An analysis can come back with the same id and go again while a cleanup
 * runs. Thus the time of its row always grows, also when the clock goes back, and {@link forgetDeletedAnalyses} leaves that row.
 */
function insertDeletedAnalysis(conn: Database, id: string): void {
    conn.query(
        `INSERT INTO deleted_analyses (id, created_at) VALUES (?, ?)
         ON CONFLICT (id) DO UPDATE SET created_at = max(excluded.created_at, created_at + 1)`,
    ).run(id, Date.now());
}

/** Removes the rows of deleted analyses whose old bytes are gone, but not the row of a later delete. Returns the count of the rows. */
export function forgetDeletedAnalyses(deleted: readonly DeletedAnalysis[]): Result<number, DbError> {
    return tryMutation("forgetDeletedAnalyses", (conn) => {
        return conn
            .query("DELETE FROM deleted_analyses WHERE (id, created_at) IN (SELECT value ->> 'id', value ->> 'createdAt' FROM json_each(?))")
            .run(JSON.stringify(deleted)).changes;
    });
}

/**
 * Deletes each anchor of `anchors` that is still at its `path` and holds no analysis. Gives the ids of the deleted anchors. The
 * caller deletes the analyses of the anchors before it.
 *
 * The folder of a dead anchor can come back while the caller purges its analyses. Thus an anchor with a new path, or
 * with an analysis, stays.
 */
export function deletePrunedAnchors(anchors: readonly { readonly id: string; readonly path: string }[]): Result<string[], DbError> {
    return tryMutation("deletePrunedAnchors", (conn) =>
        // The statement returns `id` by name, so the row shape below holds.
        conn
            .query<{ id: string }, [string]>(
                `DELETE FROM anchors
                 WHERE (id, cached_path) IN (SELECT value ->> 'id', value ->> 'path' FROM json_each(?))
                   AND NOT EXISTS (SELECT 1 FROM analyses WHERE analyses.anchor_id = anchors.id)
                 RETURNING id`,
            )
            .all(JSON.stringify(anchors))
            .map((r) => r.id),
    );
}

/** The refusal of {@link deleteProject} while the project holds an analysis. */
export type ProjectNotEmpty = { type: "project_not_empty"; projectId: ProjectId };

/**
 * Deletes a project in one transaction: its sources, whose items, item states, states, and reports go by the cascade, then
 * the project row. The foreign key of `analyses.project_id` is the guard: it has no `ON DELETE` action, thus SQLite
 * refuses the delete of a project with an analysis in the statement itself, the refusal rolls back the delete of the
 * sources, and it maps to `project_not_empty`. No read of the analyses comes first, because a read races a move into the project. Returns
 * the rows deleted from `projects` — `0` when no such row exists — and the ids of the deleted sources, whose leftovers the
 * caller cleans up after the commit.
 *
 * A delete writes the row of `deleted_projects` in the same transaction, thus the delete of the data of the project in
 * Postgres is not lost.
 */
export function deleteProject(id: ProjectId): Result<{ deleted: number; deletedSourceIds: string[] }, DbError | ProjectNotEmpty> {
    return withTransaction("deleteProject", () =>
        tryMutation("deleteProject", (conn) => {
            // The statement returns `id` by name, so the row shape below holds.
            const deletedSourceIds = conn
                .query<{ id: string }, [string]>("DELETE FROM sources WHERE project_id = ? RETURNING id")
                .all(id)
                .map((r) => r.id);
            const deleted = conn.query("DELETE FROM projects WHERE id = ?").run(id).changes;
            if (deleted > 0) conn.query("INSERT INTO deleted_projects (id, created_at) VALUES (?, ?)").run(id, Date.now());
            return { deleted, deletedSourceIds };
        }),
    ).mapErr((e): DbError | ProjectNotEmpty =>
        // The sources cascade and `anchors` is the parent, thus the one foreign key that can refuse is `analyses.project_id`.
        e.type === "constraint_violation" && e.constraint === "foreign_key" ? { type: "project_not_empty", projectId: id } : e,
    );
}

/** Removes the row of a deleted project whose data in Postgres is gone. Returns the count of the rows. */
export function forgetDeletedProject(id: string): Result<number, DbError> {
    return tryMutation("forgetDeletedProject", (conn) => conn.query("DELETE FROM deleted_projects WHERE id = ?").run(id).changes);
}

/**
 * Renames an analysis for a person in one targeted write: the slug and the workspace folder stay. The name of the
 * person stays too, because the analysis no longer waits for the name of its goal. It bumps `updated_at`, and raises
 * `last_activity_at` to the same time. Returns rows changed — `0` when no such analysis exists.
 */
export function renameAnalysis(id: string, name: Str256): Result<number, DbError> {
    return tryMutation("renameAnalysis", (conn) => {
        const now = Date.now();
        return conn
            .query("UPDATE analyses SET updated_at = ?, name = ?, name_pending = 0, last_activity_at = MAX(last_activity_at, ?) WHERE id = ?")
            .run(now, name, now, id).changes;
    });
}

/**
 * Gives an analysis the name of its goal, only while it waits for one, thus one time and never over the name of a
 * person. The test and the write are one statement. It bumps `updated_at` and leaves `last_activity_at`, because no
 * person acted. Returns rows changed — `0` when the analysis does not wait, or no such analysis exists.
 */
export function nameAnalysisFromGoal(id: string, name: Str256): Result<number, DbError> {
    return tryMutation("nameAnalysisFromGoal", (conn) => {
        return conn.query("UPDATE analyses SET updated_at = ?, name = ?, name_pending = 0 WHERE id = ? AND name_pending = 1").run(Date.now(), name, id).changes;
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

// --- Data model: the Local files source of a project, and its items ---

/** The items of `refs` with no two of one path: the first ref of a path wins. */
function distinctByPath(refs: readonly ItemRef[]): ItemRef[] {
    const seen = new Set<string>();
    return refs.filter((ref) => {
        if (seen.has(ref.path)) return false;
        seen.add(ref.path);
        return true;
    });
}

/**
 * The refs of an add, the id of the source that the add makes when the project has none, and the paths whose copy warning
 * the person saw and accepted. A ref whose path is in `copyPaths` has the consent of the add, and each other ref has none.
 * The caller mints each id (`randomUUIDv7()`).
 */
export type ItemsToAdd = { refs: readonly ItemRef[]; newSourceId: string; copyPaths: ReadonlySet<string> };

/** An item that an add gave: the stored id and entry of a path that the source held, else the new id and the decided entry. */
export type AddedItem = Pick<SourceItem, "id" | "path" | "entry" | "isDir">;

/** What an add wrote: the id of the Local files source (`null` when the request had no ref, and no source was made), and each item in the order of the request. */
export type AddItemsOutcome = { sourceId: string | null; items: AddedItem[] };

const UPSERT_SOURCE_SQL = `INSERT INTO sources (id, created_at, updated_at, kind, project_id) VALUES (?1, ?2, ?2, 'local', ?3)
 ON CONFLICT (project_id, kind) DO UPDATE SET updated_at = excluded.updated_at RETURNING id`;

// Keep the range on path so the live index can seek in path order and stop at the first direct file.
function preferredFileOfFolderSql(folder: string, excludeMoving = false): string {
    const files = `SELECT m.id FROM source_items m INDEXED BY uq_source_items_path
     WHERE m.path >= ${folder} ->> 'lo' AND m.path < ${folder} ->> 'hi'
       AND m.removed_at IS NULL AND m.source_id = src.source_id AND m.is_dir = 0
       AND instr(substr(m.path, length(${folder} ->> 'lo') + 1), ${folder} ->> 'separator') = 0
       AND instr(m.entry, '/') > 0
       ${excludeMoving ? "AND NOT EXISTS (SELECT 1 FROM relocate_items p WHERE p.id = m.id)" : ""}`;
    return `coalesce(
        (${files}
          AND substr(m.entry_key, instr(m.entry_key, '/') - 13, 13) <> '-' || substr(replace(m.id, '-', ''), -12)
          ORDER BY m.path LIMIT 1),
        (${files} ORDER BY m.path LIMIT 1))`;
}

/**
 * Materialize the parent seeks once for the request. Prefer a shared mount over a file with its own ID suffix,
 * even when that file sorts first by path. With no shared mount, reuse the first live mount that remains.
 * The slash in a folded mount key bounds a binary range ending just before the same prefix with a zero.
 */
function probeItemsSql(sourcesSql: string): string {
    return `WITH requested_sources AS MATERIALIZED (${sourcesSql}), folders AS MATERIALIZED (
 SELECT src.source_id, f.value ->> 'folderKey' AS folder_key, f.value ->> 'refs' AS refs,
        substr(m.entry, 1, instr(m.entry, '/') - 1) AS mount_dir,
        substr(m.entry_key, 1, instr(m.entry_key, '/')) AS mount_key
 FROM requested_sources src CROSS JOIN json_each(src.folders) f
 LEFT JOIN source_items m ON m.id = ${preferredFileOfFolderSql("f.value")}
), refs AS (
 SELECT f.*, r.value ->> 'path' AS path, r.value ->> 'fileKey' AS file_key
 FROM folders f CROSS JOIN json_each(f.refs) r
)
 SELECT r.source_id, 'item' AS kind, i.path AS a, i.entry AS b, i.id AS d
 FROM refs r CROSS JOIN source_items i INDEXED BY uq_source_items_path
 WHERE i.path = r.path AND i.source_id = r.source_id AND i.removed_at IS NULL
 UNION ALL
 SELECT source_id, 'mount', folder_key, mount_dir, NULL FROM folders WHERE mount_dir IS NOT NULL
 UNION ALL
 SELECT r.source_id, 'file_clash', r.path, NULL, NULL FROM refs r
 WHERE r.file_key IS NOT NULL AND (
   EXISTS (SELECT 1 FROM source_items e INDEXED BY uq_source_items_entry
           WHERE e.source_id = r.source_id AND e.entry_key = r.mount_key || r.file_key)
   OR EXISTS (SELECT 1 FROM source_items t INDEXED BY idx_source_items_removed_path
              WHERE t.source_id = r.source_id AND t.path = r.path AND t.removed_at IS NOT NULL AND t.is_dir = 0))
 UNION ALL
 SELECT src.source_id, 'mount_clash', p.value, NULL, NULL FROM requested_sources src CROSS JOIN json_each(src.mount_keys) p
 WHERE EXISTS (SELECT 1 FROM source_items e INDEXED BY uq_source_items_entry
               WHERE e.source_id = src.source_id AND e.entry_key >= p.value
                 AND e.entry_key < substr(p.value, 1, length(p.value) - 1) || '0')`;
}

export const PROBE_ITEMS_SQL = probeItemsSql("SELECT ?1 AS source_id, ?2 AS folders, ?3 AS mount_keys");

const PROBE_REPLACEMENTS_SQL = probeItemsSql(`SELECT value ->> 'sourceId' AS source_id, value -> 'folders' AS folders,
 value -> 'mountKeys' AS mount_keys FROM json_each(?1)`);

/**
 * The upsert of the items. The conflict target names the partial `uq_source_items_path`, thus a tombstone at the path is no
 * conflict, and the add makes a new row with a new id and a new entry. A ref that is a live item already carries its stored
 * entry, thus the upsert changes only its kind, its consent, and its `updated_at`, and its id, its entry, and its `created_at`
 * stay. The consent of each ref rides in its JSON as `copy`. A live item of the same kind keeps the greater of the stored
 * value and `copy`, because an add never takes a consent back. A live item whose kind changes takes `copy`: the person
 * consented to a copy of a file, not of a tree, and the other way round. `is_dir` on the right side of `SET` is the stored
 * value, because SQLite reads each expression of an upsert before it writes the row. `WHERE true` is the parse rule of
 * SQLite for an upsert after a `SELECT`.
 */
const UPSERT_ITEMS_SQL = `INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, copy_allowed, source_id)
 SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'path', r.value ->> 'entry', r.value ->> 'key', r.value ->> 'isDir', r.value ->> 'copy', ?2
 FROM json_each(?3) r WHERE true
 ON CONFLICT (source_id, path) WHERE removed_at IS NULL DO UPDATE SET updated_at = excluded.updated_at, is_dir = excluded.is_dir,
     copy_allowed = iif(is_dir = excluded.is_dir, max(copy_allowed, excluded.copy_allowed), excluded.copy_allowed)
 RETURNING id, path, entry`;

type FolderProbe = {
    folderKey: string;
    lo: string | null;
    hi: string | null;
    separator: string | null;
    refs: { path: string; fileKey: string | null }[];
};

type EntryProbe = { ref: ItemRef; mount: ReturnType<typeof folderMount> };
type PreparedEntryProbes = { items: EntryProbe[]; folders: FolderProbe[]; mountKeys: string[] };
type DecidedEntry = { id: string; path: string; entry: string; key: string; isDir: number };

function folderRange(folder: string): { lo: string; hi: string; separator: string } {
    const form = pathFormOf(folder) ?? "posix";
    const separator = pathSeparator(form);
    const lo = folder.endsWith(separator) ? folder : folder + separator;
    return { lo, hi: lo.slice(0, -1) + pathBound(form), separator };
}

function prepareEntryProbes(refs: readonly ItemRef[]): PreparedEntryProbes {
    const folders = new Map<string, { mount: ReturnType<typeof folderMount>; probe: FolderProbe }>();
    const mountKeys = new Set<string>();
    const items = refs.map((ref) => {
        const folder = ref.isDir ? ref.path : parentPathOf(ref.path);
        const folderKey = `${ref.isDir ? "dir" : "files"}:${folder}`;
        let data = folders.get(folderKey);
        if (data === undefined) {
            const mount = folderMount(ref.path, ref.isDir);
            const plainKey = entryKey(mount.plain);
            const hashedKey = entryKey(mount.hashed);
            const range = ref.isDir ? { lo: null, hi: null, separator: null } : folderRange(folder);
            const probe = { folderKey, ...range, refs: [] };
            data = { mount, probe };
            folders.set(folderKey, data);
            mountKeys.add(plainKey);
            mountKeys.add(hashedKey);
        }
        data.probe.refs.push({ path: ref.path, fileKey: ref.isDir ? null : entryKey(pathBaseName(ref.path)) });
        mountKeys.add(entryKey(fallbackMount(data.mount.base, ref.id)));
        return { ref, mount: data.mount };
    });

    return { items, folders: [...folders.values()].map(({ probe }) => probe), mountKeys: [...mountKeys] };
}

type ItemProbeRow = { source_id: string; kind: "item" | "mount" | "file_clash" | "mount_clash"; a: string; b: string | null; d: string | null };

function decideEntries(items: readonly EntryProbe[], rows: readonly ItemProbeRow[]): DecidedEntry[] {
    const known = new Map<string, { id: string; entry: string }>();
    const state = { keys: new EntryKeys(), mounts: new Map<string, string>(), blockedMounts: new Set<string>(), blockedFiles: new Set<string>() };
    for (const row of rows) {
        switch (row.kind) {
            case "item":
                if (row.b !== null && row.d !== null) known.set(row.a, { id: row.d, entry: row.b });
                break;
            case "mount":
                if (row.b !== null) state.mounts.set(row.a, row.b);
                break;
            case "file_clash":
                state.blockedFiles.add(row.a);
                break;
            case "mount_clash":
                state.blockedMounts.add(row.a);
                break;
            default: {
                const exhaustive: never = row.kind;
                throw new Error("unhandled item probe row", { cause: exhaustive });
            }
        }
    }

    return items.map(({ ref, mount }) => {
        const stored = known.get(ref.path);
        const choice = stored === undefined ? chooseSourceEntry(ref, mount, state) : { entry: stored.entry, key: entryKey(stored.entry) };
        return { id: stored?.id ?? ref.id, path: ref.path, ...choice, isDir: ref.isDir ? 1 : 0 };
    });
}

/** The write lock keeps the probe valid until the item upsert commits. */
function addItemsIn(conn: Database, projectId: string, request: ItemsToAdd, now: number): AddItemsOutcome {
    const refs = distinctByPath(request.refs);
    if (refs.length === 0) return { sourceId: null, items: [] };

    const sourceId = conn.query<{ id: string }, [string, number, string]>(UPSERT_SOURCE_SQL).get(request.newSourceId, now, projectId)?.id;
    if (sourceId === undefined) throw new Error("the upsert of the source gave no row");

    const { items, folders, mountKeys } = prepareEntryProbes(refs);
    const rows = conn.query<ItemProbeRow, [string, string, string]>(PROBE_ITEMS_SQL).all(sourceId, JSON.stringify(folders), JSON.stringify(mountKeys));
    const decided = decideEntries(items, rows);
    const written = conn
        .query<{ id: string; path: string; entry: string }, [number, string, string]>(UPSERT_ITEMS_SQL)
        .all(now, sourceId, JSON.stringify(decided.map((item) => ({ ...item, copy: request.copyPaths.has(item.path) ? 1 : 0 }))));
    const byPath = new Map(written.map((row) => [row.path, row]));
    return {
        sourceId,
        items: refs.map((ref) => {
            const row = byPath.get(ref.path);
            return { id: row?.id ?? ref.id, path: ref.path, entry: row?.entry ?? "", isDir: ref.isDir };
        }),
    };
}

/**
 * Adds items to the Local files source of a project in one `IMMEDIATE` transaction: it makes the source at the first add
 * (with the id `newSourceId`), decides the entry of each new ref with the clash rule in the transaction, and upserts the
 * items. The caller gives canonical real paths that the source rules passed, mints an id for each ref, and gives no path two
 * times. `copyPaths` holds the paths whose copy warning the person accepted: a ref whose path is in it has the consent of this
 * add to a copy of its files, and each other ref has none. A new item stores the consent of this add. A path that the source
 * holds already keeps its stored id, its entry, and its `created_at`, and takes the kind of this add in `is_dir` and the time
 * of this add in `updated_at`. It keeps the greater of its stored consent and the consent of this add, but when its kind
 * changes it takes the consent of this add. A path whose item is a tombstone gets a new item, with a new id, a new entry, and
 * the consent of this add. A project row that is gone fails the upsert of the source: a `constraint_violation` of kind `foreign_key`, and
 * nothing is written. It writes no `source_states` row.
 */
export function addItems(
    projectId: ProjectId,
    refs: readonly ItemRef[],
    newSourceId: string,
    copyPaths: ReadonlySet<string>,
): Result<AddItemsOutcome, DbError> {
    return withTransaction("addItems", () => tryMutation("addItems", (conn) => addItemsIn(conn, projectId, { refs, newSourceId, copyPaths }, Date.now())));
}

/** The standing item after {@link setStandingItem}: its source, its id, and whether the call wrote. */
export type StandingItem = { sourceId: string; itemId: string; changed: boolean };

/** One row for a project: its answer about a copy, its Local files source, the live standing item, and the live item at `?2`. Exported for the plan test. */
export const PROBE_STANDING_SQL = `SELECT p.copy_answer, s.id AS source_id, st.id AS standing_id, st.path AS standing_path, h.id AS item_id
 FROM projects p
 LEFT JOIN sources s ON s.project_id = p.id AND s.kind = 'local'
 LEFT JOIN source_items st ON st.source_id = s.id AND st.standing = 1 AND st.removed_at IS NULL
 LEFT JOIN source_items h ON h.source_id = s.id AND h.path = ?2 AND h.removed_at IS NULL
 WHERE p.id = ?1`;

type StandingProbeRow = {
    copy_answer: number | null;
    source_id: string | null;
    standing_id: string | null;
    standing_path: string | null;
    item_id: string | null;
};

/**
 * Makes the folder of `ref` the standing item of the Local files source of a project, in one `IMMEDIATE` transaction.
 * The caller gives a canonical real path that the source rules passed, and mints the ids.
 *
 * - The standing item has the path: nothing changes.
 * - A different live item has the path: it becomes the standing item, and an old standing item becomes a tombstone.
 * - The standing item has a different path, and no live item has this one: the standing item gets the path, and keeps its
 *   id, its entry, and its consent.
 * - Else a new item, with the entry rules of {@link addItems}, as standing.
 *
 * Each item that this call writes has the consent to a copy when the person answered yes for the project. A live item
 * whose kind changes loses its own consent, as in an add. A project row that is gone fails the upsert of the source: a
 * `constraint_violation` of kind `foreign_key`.
 */
export function setStandingItem(projectId: ProjectId, ref: ItemRef, newSourceId: string): Result<StandingItem, DbError> {
    return withTransaction("setStandingItem", () =>
        tryMutation("setStandingItem", (conn): StandingItem => {
            const now = Date.now();
            const found = conn.query<StandingProbeRow, [string, string]>(PROBE_STANDING_SQL).get(projectId, ref.path);
            const consent = found?.copy_answer === 1;
            const sourceId = found?.source_id ?? null;
            if (found !== null && sourceId !== null) {
                if (found.standing_id !== null && found.standing_path === ref.path) return { sourceId, itemId: found.standing_id, changed: false };
                const itemId = found.item_id ?? found.standing_id;
                if (itemId !== null) {
                    // The tombstone comes first, because `uq_source_items_standing` refuses a second live standing item in the statement itself.
                    if (found.item_id !== null && found.standing_id !== null) {
                        conn.query("UPDATE source_items SET updated_at = ?1, removed_at = ?1 WHERE id = ?2").run(now, found.standing_id);
                    }
                    conn.query(
                        `UPDATE source_items SET updated_at = ?1, path = ?2, standing = 1,
                                 copy_allowed = max(iif(is_dir = ?3, copy_allowed, 0), ?4), is_dir = ?3
                             WHERE id = ?5`,
                    ).run(now, ref.path, ref.isDir ? 1 : 0, consent ? 1 : 0, itemId);
                    return { sourceId, itemId, changed: true };
                }
            }
            const added = addItemsIn(conn, projectId, { refs: [ref], newSourceId, copyPaths: new Set(consent ? [ref.path] : []) }, now);
            const [item] = added.items;
            if (added.sourceId === null || item === undefined) throw new Error("the add of one ref gave no item");
            conn.query("UPDATE source_items SET standing = 1 WHERE id = ?").run(item.id);
            return { sourceId: added.sourceId, itemId: item.id, changed: true };
        }),
    );
}

/**
 * The consent that a yes of the person gives: to the live standing item of the project, and to the item that holds the
 * download folder. `?2` holds the candidates of {@link ITEM_OVER_PATH_SQL} for the download folder, thus the grant and the
 * copy question name the same item. With no yes it changes no row.
 */
export const GRANT_PROJECT_COPY_SQL = `UPDATE source_items SET updated_at = ?3, copy_allowed = 1
 WHERE id IN (
   SELECT i.id FROM projects p
   CROSS JOIN sources s ON s.project_id = p.id AND s.kind = 'local'
   CROSS JOIN source_items i ON i.source_id = s.id AND i.standing = 1 AND i.removed_at IS NULL
   WHERE p.id = ?1 AND p.copy_answer = 1
   UNION ALL
   SELECT held.id FROM projects p
   CROSS JOIN (${ITEM_OVER_PATH_SQL}) held
   WHERE p.id = ?1 AND p.copy_answer = 1
 ) AND copy_allowed = 0`;

/**
 * Sets the download folder of a project to a canonical absolute path that the source rules passed. The item that holds the
 * folder gets the consent to a copy when the person answered yes before. Returns rows changed — `0` when no such project exists.
 */
export function setDownloadDir(projectId: ProjectId, dir: string): Result<number, DbError> {
    return withTransaction("setDownloadDir", () =>
        tryMutation("setDownloadDir", (conn) => {
            const now = Date.now();
            const changes = conn.query("UPDATE projects SET updated_at = ?, download_dir = ? WHERE id = ?").run(now, dir, projectId).changes;
            conn.query(GRANT_PROJECT_COPY_SQL).run(projectId, folderAndAboveJson(dir), now);
            return changes;
        }),
    );
}

/**
 * Stores the answer of the person about a copy. A yes also gives the consent to the standing item and to the item that
 * holds the download folder. A no takes no consent back. Returns rows changed — `0` when no such project exists.
 */
export function setCopyAnswer(projectId: ProjectId, copy: boolean): Result<number, DbError> {
    return withTransaction("setCopyAnswer", () =>
        tryMutation("setCopyAnswer", (conn) => {
            const now = Date.now();
            const project = conn
                .query<{ download_dir: string | null }, [number, number, string]>(
                    "UPDATE projects SET updated_at = ?, copy_answer = ? WHERE id = ? RETURNING download_dir",
                )
                .get(now, copy ? 1 : 0, projectId);
            if (project === null) return 0;
            const candidates = project.download_dir === null ? "[]" : folderAndAboveJson(project.download_dir);
            conn.query(GRANT_PROJECT_COPY_SQL).run(projectId, candidates, now);
            return 1;
        }),
    );
}

/**
 * Gives the item that holds `folder` the consent to a copy when the stored answer of the person is yes. An add, a remove,
 * or a relocate after the yes can make another item the one that holds a download folder. It reads the answer in the
 * statement of the grant, thus it never works against a newer no.
 */
export function grantStoredCopyAnswer(projectId: ProjectId, folder: string): Result<void, DbError> {
    return tryMutation("grantStoredCopyAnswer", (conn) => {
        conn.query(GRANT_PROJECT_COPY_SQL).run(projectId, folderAndAboveJson(folder), Date.now());
    });
}

/** What {@link removeItem} made a tombstone: the item, its source, and its entry, whose staged files and records the pass of the source removes. */
export type RemovedItem = { id: string; sourceId: string; path: string; entry: string };

/**
 * Removes a live item of the Local files source of a project, in one statement: it sets `removed_at` and keeps the row as a
 * tombstone. The pass of the source removes the staged files and the records of its entry, marks the profile pending, and
 * then deletes the tombstone ({@link deleteTombstones}). The source stays, also with no live item. `null` when no live
 * item has that id in a source of the project, also for a tombstone and for an item of another project, and for the
 * standing item, which stays.
 */
export function removeItem(projectId: ProjectId, itemId: string, at: number): Result<RemovedItem | null, DbError> {
    return tryMutation("removeItem", (conn) => {
        // The statement returns each column of the row type by name, so the row shape below holds.
        const row = conn
            .query<{ id: string; source_id: string; path: string; entry: string }, [string, string, number]>(
                `UPDATE source_items SET updated_at = ?3, removed_at = ?3
                 WHERE id = ?2 AND removed_at IS NULL AND standing = 0 AND source_id IN (SELECT id FROM sources WHERE project_id = ?1)
                 RETURNING id, source_id, path, entry`,
            )
            .get(projectId, itemId, at);
        return row === null ? null : { id: row.id, sourceId: row.source_id, path: row.path, entry: row.entry };
    });
}

/**
 * Deletes tombstones in one statement, with the ids in `json_each`: one call for each page of {@link listTombstones} that
 * the pass completed. The statement deletes a row only while the profile of its source is pending, thus the order of the
 * pass (the delete of the records, then `markProfilePending`, then this delete) holds in the statement: with no mark, it
 * changes no row, and the tombstones stay for the next pass. The mark stands for the earlier steps, thus the statement reads
 * no record of a staged file. The state rows of the items go by the cascade. A live item is never deleted. Returns the rows
 * deleted.
 */
export function deleteTombstones(itemIds: readonly string[]): Result<number, DbError> {
    return tryMutation("deleteTombstones", (conn) => {
        if (itemIds.length === 0) return 0;
        return conn
            .query(
                `DELETE FROM source_items
                 WHERE id IN (SELECT value FROM json_each(?1)) AND removed_at IS NOT NULL
                   AND EXISTS (SELECT 1 FROM source_states st WHERE st.source_id = source_items.source_id AND st.profile_pending = 1)`,
            )
            .run(JSON.stringify(itemIds)).changes;
    });
}

/** What a stage writes for one file. */
export type StagedFile = {
    readonly path: string;
    readonly versionTag: string;
    readonly sizeBytes: number;
    /** 64 lowercase hex digits. */
    readonly sha256: string;
    /** The identity of the file of the person, or `null` when the file system gives none. */
    readonly identity: string | null;
};

// `WHERE true` ends the `SELECT`, else SQLite reads `ON` as a join constraint of it.
// NULL is a record that no pass read, thus a stage writes '' for a file with no identity.
const WRITE_STAGED_FILES_SQL = `INSERT INTO staged_files (path, version_tag, size_bytes, sha256, staged_at, identity, source_id)
 SELECT value ->> 'path', value ->> 'versionTag', value ->> 'sizeBytes', value ->> 'sha256', ?2, coalesce(value ->> 'identity', ''), ?1
 FROM json_each(?3) WHERE true
 ON CONFLICT (source_id, path) DO UPDATE SET
     version_tag = excluded.version_tag, size_bytes = excluded.size_bytes, sha256 = excluded.sha256, staged_at = excluded.staged_at,
     identity = excluded.identity`;

/**
 * Writes the records of staged files of a source in one statement, thus each record or none. A path that has a record
 * gets the new values, and a path that the list names two times keeps its last entry. A source with no row, which a
 * person deleted during a pass, fails on the foreign key: a `constraint_violation` of kind `foreign_key`. An empty list
 * sends no statement.
 */
export function writeStagedFiles(sourceId: string, files: readonly StagedFile[]): Result<void, DbError> {
    return tryMutation("writeStagedFiles", (conn) => {
        if (files.length === 0) return;
        conn.query(WRITE_STAGED_FILES_SQL).run(sourceId, Date.now(), JSON.stringify(files));
    });
}

/**
 * {@link writeStagedFiles} for the files of a download, which stages beside the pass: in one transaction it writes the
 * records, raises `record_changes` of the source, and says that its records are not whole. A pass that read the count
 * before this call then does not prove the source. It makes no state row: {@link markProfilePending} made it before the
 * first change of the download. An empty list changes nothing.
 */
export function writeArrivedFiles(sourceId: string, files: readonly StagedFile[]): Result<void, DbError> {
    if (files.length === 0) return ok(undefined);
    return withTransaction("writeArrivedFiles", () =>
        writeStagedFiles(sourceId, files).andThen(() =>
            tryMutation("writeArrivedFiles", (conn) => {
                conn.query("UPDATE source_states SET record_changes = record_changes + 1, records_whole = 0 WHERE source_id = ?").run(sourceId);
            }),
        ),
    );
}

/** Clears the records of a set of paths of a source, in one statement. Exported for the plan test. */
export const CLEAR_STAGED_FILES_SQL = `UPDATE staged_files SET sha256 = NULL, staged_at = NULL, identity = NULL
 WHERE source_id = ?1 AND path IN (SELECT value FROM json_each(?2))`;

/** Clears the hash, the staged time, and the identity of the records of a set of paths of a source: they then name no bytes and no file. */
export function clearStagedFiles(sourceId: string, paths: readonly string[]): Result<void, DbError> {
    return tryMutation("clearStagedFiles", (conn) => {
        if (paths.length === 0) return;
        conn.query(CLEAR_STAGED_FILES_SQL).run(sourceId, JSON.stringify(paths));
    });
}

/** Deletes the records of a set of paths of a source, in one statement. Exported for the plan test. */
export const DELETE_STAGED_FILES_SQL = "DELETE FROM staged_files WHERE source_id = ?1 AND path IN (SELECT value FROM json_each(?2))";

/** Deletes the records of a set of paths of a source. A path with no record is no error. */
export function deleteStagedFiles(sourceId: string, paths: readonly string[]): Result<void, DbError> {
    return tryMutation("deleteStagedFiles", (conn) => {
        if (paths.length === 0) return;
        conn.query(DELETE_STAGED_FILES_SQL).run(sourceId, JSON.stringify(paths));
    });
}

/**
 * Takes the rows of the keys of a write out of the indexes of the live paths and of the identities. A row keeps the
 * `gone_at` that it has. Exported for the plan test.
 */
export function liftFileKeysSql(column: "source_id" | "analysis_id"): string {
    return `UPDATE file_keys SET identity = NULL, gone_at = coalesce(gone_at, ?2)
 WHERE ${column} = ?1 AND key IN (SELECT value ->> 'key' FROM json_each(?3))`;
}

/** Writes each row of a write. It reads the `gone_at` that {@link liftFileKeysSql} left. Exported for the plan test. */
export function writeFileKeysSql(column: "source_id" | "analysis_id"): string {
    return `INSERT INTO file_keys (created_at, updated_at, key, path, identity, gone_at, ${column})
 SELECT ?2, ?2, value ->> 'key', value ->> 'path', value ->> 'identity', iif(value ->> 'isLive', NULL, ?2), ?1
 FROM json_each(?3) WHERE true
 ON CONFLICT (${column}, key) WHERE ${column} IS NOT NULL DO UPDATE SET
     updated_at = excluded.updated_at, path = excluded.path, identity = excluded.identity,
     gone_at = iif(excluded.gone_at IS NULL, NULL, gone_at)`;
}

/** The most rows of one statement of {@link writeFileKeys}. */
export const FILE_KEY_CHUNK = 1000;

/**
 * Writes the rows of the keys of an owner in one transaction, thus each row or none. A key with a row gets the path and
 * the identity, and a new key gets a row. A live row has no `gone_at`, and a row that is not live keeps the one that it
 * has, or gets the time of the write. A row that the list does not name stays as it is.
 *
 * The rows can exchange paths and identities: a unique index is tested at each row, thus the rows of the list leave the
 * indexes first. A violation that stays is a `constraint_violation`. The caller gives each key one time. It sends the
 * rows in chunks of {@link FILE_KEY_CHUNK}, and an empty list sends no statement.
 */
export function writeFileKeys(owner: FileKeyOwner, rows: readonly FileKeyFact[]): Result<void, DbError> {
    if (rows.length === 0) return ok(undefined);
    return withTransaction("writeFileKeys", () =>
        tryMutation("writeFileKeys", (conn) => {
            const column = fileKeyOwnerColumn(owner);
            const now = Date.now();
            const chunks = Array.from({ length: Math.ceil(rows.length / FILE_KEY_CHUNK) }, (_, at) =>
                JSON.stringify(rows.slice(at * FILE_KEY_CHUNK, (at + 1) * FILE_KEY_CHUNK)),
            );
            const lift = conn.query(liftFileKeysSql(column));
            const write = conn.query(writeFileKeysSql(column));
            // Each row of each chunk leaves the indexes before the first write, thus rows of two chunks can exchange paths.
            for (const json of chunks) lift.run(owner.id, now, json);
            for (const json of chunks) write.run(owner.id, now, json);
        }),
    );
}

/** The new path of one anchor of a relocate. */
export type AnchorRelocation = { id: AnchorId; path: string };

/** An item that a relocate made a tombstone, because its target path was a live item of its source that did not move. */
export type MergedItem = { id: string; sourceId: string; entry: string };

/** What {@link relocateAnchors} did, or why it refused before its transaction. */
export type RelocateOutcome =
    | {
          type: "relocated";
          /** The anchor rows written. */
          anchors: number;
          /** The live items that moved to a new path and stayed live. */
          items: number;
          /** The items that merged into the live item at their target path of the same source: each is a tombstone now, and the pass of its source removes its staged files and its records. */
          merged: MergedItem[];
      }
    | RelocatePrefixRefusal;

/**
 * Why {@link relocateAnchors} refuses a pair of prefixes before its transaction:
 *
 * - `root_prefix` — a root (`/`, `X:\`, or `\\server\share`) as the old or the new prefix: the statements do not hold for it.
 * - `non_canonical_prefix` — a prefix that is not in the canonical form of `source_items.path`.
 * - `mixed_prefix_forms` — a POSIX prefix and a win32 prefix: the `CHECK` of `source_items.path` refuses the mixed path.
 */
export type RelocatePrefixRefusal = { type: "root_prefix" } | { type: "non_canonical_prefix"; prefix: string } | { type: "mixed_prefix_forms" };

/** The refusal of a pair of prefixes by {@link relocateAnchors}, or `null` when it accepts them. A dry run asks it first. */
export function relocatePrefixRefusal(fromPrefix: string, toPrefix: string): RelocatePrefixRefusal | null {
    for (const prefix of [fromPrefix, toPrefix]) {
        const canonical = canonicalPath(prefix);
        if (canonical !== null && isRootPath(canonical)) return { type: "root_prefix" };
    }
    for (const prefix of [fromPrefix, toPrefix]) {
        if (canonicalPath(prefix) !== prefix) return { type: "non_canonical_prefix", prefix };
    }
    return pathFormOf(fromPrefix) === pathFormOf(toPrefix) ? null : { type: "mixed_prefix_forms" };
}

/**
 * A prefix that no item holds, in the form of `prefix`: `/.inflexa-relocate-{id}` for a POSIX prefix, and the same name
 * under the root of a win32 prefix (`C:\` or `\\server\share\`). One separator then serves each test of the relocate, and
 * the dot rule refuses such a path, thus no item is under it before the relocate.
 */
function relocateTempPrefix(prefix: string): string {
    const name = `.inflexa-relocate-${randomUUIDv7()}`;
    const root = pathRoot(prefix);
    if (pathFormOf(prefix) !== "win32" || root === null) return `/${name}`;
    return root.endsWith("\\") ? `${root}${name}` : `${root}\\${name}`;
}

const RELOCATE_PAGE_SIZE = 1000;

const RELOCATE_MOUNTS_SQL = `WITH requested_mounts AS MATERIALIZED (
 SELECT value ->> 'sourceId' AS source_id, value AS request, value ->> 'mountKey' AS mount_key FROM json_each(?1)
)
 SELECT src.request ->> 'key' AS key
 FROM requested_mounts src
 LEFT JOIN source_items target ON target.id = ${preferredFileOfFolderSql("src.request", true)}
 WHERE (target.id IS NULL OR substr(target.entry_key, 1, instr(target.entry_key, '/')) = src.mount_key)
 AND (src.request ->> 'split' = 0 OR NOT EXISTS (
     SELECT 1 FROM source_items e INDEXED BY uq_source_items_entry
     WHERE e.source_id = src.source_id AND e.removed_at IS NULL
       AND e.entry_key >= src.mount_key AND e.entry_key < substr(src.mount_key, 1, length(src.mount_key) - 1) || '0'
       AND (e.is_dir = 1 OR NOT (e.path >= src.request ->> 'lo' AND e.path < src.request ->> 'hi'
                AND instr(substr(e.path, length(src.request ->> 'lo') + 1), src.request ->> 'separator') = 0))
       AND NOT EXISTS (SELECT 1 FROM relocate_items p WHERE p.id = e.id)
 ))`;

/**
 * Gives the live item at the path of each merged item, whose ids are in `?2` as a JSON array, what the merged item was for
 * its project: the standing item of the source, or the item of the download folder. Such an item has the consent to a copy
 * when the person answered yes. It reads `download_dir` after the relocate moved it, thus a merged download folder item
 * holds that path. Exported for the plan test.
 */
export const HAND_OVER_MERGED_SQL = `WITH h AS MATERIALIZED (
     SELECT t.id, m.standing FROM json_each(?2) j
     CROSS JOIN source_items m ON m.id = j.value
     CROSS JOIN sources s ON s.id = m.source_id
     CROSS JOIN projects p ON p.id = s.project_id
     CROSS JOIN source_items t ON t.source_id = m.source_id AND t.path = m.path AND t.removed_at IS NULL
     WHERE m.standing = 1 OR m.path = p.download_dir
 )
 UPDATE source_items SET updated_at = ?1, standing = max(standing, id IN (SELECT id FROM h WHERE standing = 1)),
     copy_allowed = max(copy_allowed, (SELECT coalesce(p.copy_answer, 0) FROM sources s JOIN projects p ON p.id = s.project_id
                                       WHERE s.id = source_items.source_id))
 WHERE id IN (SELECT id FROM h)`;

type PlannedMove = { cursor: number; id: string; path: string; target: string; entry: string; is_dir: number; source_id: string };

function decideRelocateMounts(conn: Database, fromPrefix: string, separator: string): void {
    const page = conn.query<PlannedMove, [number, number]>(
        `SELECT p.rowid AS cursor, i.id, i.path, p.path AS target, i.entry, i.is_dir, i.source_id
         FROM relocate_items p CROSS JOIN source_items i ON i.id = p.id
         WHERE p.rowid > ?1 AND i.removed_at IS NULL ORDER BY p.rowid LIMIT ?2`,
    );
    const candidates = conn.query<{ key: string }, [string]>(RELOCATE_MOUNTS_SQL);
    const save = conn.query(
        `UPDATE relocate_items SET keep_entry = r.value ->> 'keep'
         FROM json_each(?1) r WHERE relocate_items.id = r.value ->> 'id'`,
    );
    let cursor = 0;
    for (;;) {
        const rows = page.all(cursor, RELOCATE_PAGE_SIZE);
        if (rows.length === 0) return;
        const mounts = new Map<string, { key: string; sourceId: string; mountKey: string; split: number } & ReturnType<typeof folderRange>>();
        const decisions = rows.map((row) => {
            const isDir = row.is_dir === 1;
            const from = isDir ? row.path : parentPathOf(row.path);
            const to = isDir ? row.target : parentPathOf(row.target);
            const slash = row.entry.indexOf("/");
            if (from === to) return { id: row.id, keep: true };
            if (pathBaseName(from) !== pathBaseName(to)) return { id: row.id, keep: false };
            if (isDir) return { id: row.id, keep: true };
            if (slash < 0) return { id: row.id, keep: false };

            const mountKey = entryKey(row.entry.slice(0, slash));
            // Only the file at the prefix can move without the rest of its parent folder.
            const split = row.path === fromPrefix ? 1 : 0;
            if (split === 0 && (to === fromPrefix || to.startsWith(fromPrefix + separator))) return { id: row.id, keep: true };
            const key = JSON.stringify([row.source_id, to, mountKey, split]);
            if (!mounts.has(key)) mounts.set(key, { key, sourceId: row.source_id, mountKey, split, ...folderRange(to) });
            return { id: row.id, key };
        });
        const free = new Set(candidates.all(JSON.stringify([...mounts.values()])).map((row) => row.key));
        save.run(JSON.stringify(decisions.map(({ id, keep, key }) => ({ id, keep: (keep ?? free.has(key)) ? 1 : 0 }))));
        const last = rows.at(-1);
        if (last === undefined || rows.length < RELOCATE_PAGE_SIZE) return;
        cursor = last.cursor;
    }
}

function insertRelocatedItems(conn: Database, now: number): void {
    const page = conn.query<{ cursor: number; source_id: string; path: string; is_dir: number; standing: number; copy_allowed: number }, [number, number]>(
        `SELECT p.rowid AS cursor, i.source_id, p.path, i.is_dir, i.standing, i.copy_allowed
         FROM relocate_items p CROSS JOIN source_items i ON i.id = p.id
         WHERE p.rowid > ?1 AND p.keep_entry = 0 ORDER BY p.rowid LIMIT ?2`,
    );
    const probe = conn.query<ItemProbeRow, [string]>(PROBE_REPLACEMENTS_SQL);
    const insert = conn.query(
        `INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, standing, copy_allowed, source_id)
         SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'path', r.value ->> 'entry', r.value ->> 'key',
                r.value ->> 'isDir', r.value ->> 'standing', r.value ->> 'copyAllowed', r.value ->> 'sourceId' FROM json_each(?2) r`,
    );
    let cursor = 0;
    for (;;) {
        const rows = page.all(cursor, RELOCATE_PAGE_SIZE);
        if (rows.length === 0) return;
        const bySource = Map.groupBy(rows, (row) => row.source_id);
        const prepared = [...bySource].map(([sourceId, items]) => ({
            sourceId,
            ...prepareEntryProbes(items.map((item) => ({ id: randomUUIDv7(), path: item.path, isDir: item.is_dir === 1 }))),
        }));
        const probed = Map.groupBy(
            probe.all(JSON.stringify(prepared.map(({ sourceId, folders, mountKeys }) => ({ sourceId, folders, mountKeys })))),
            (row) => row.source_id,
        );
        // A moved item keeps its standing and the consent of the person: its replacement is the same item at a new path. A path is unique among the live items of a source.
        const kept = new Map(rows.map((row) => [JSON.stringify([row.source_id, row.path]), row]));
        const replacements = prepared.flatMap(({ sourceId, items }) =>
            decideEntries(items, probed.get(sourceId) ?? []).map((item) => {
                const old = kept.get(JSON.stringify([sourceId, item.path]));
                return { ...item, standing: old?.standing ?? 0, copyAllowed: old?.copy_allowed ?? 0, sourceId };
            }),
        );
        insert.run(now, JSON.stringify(replacements));
        const last = rows.at(-1);
        if (last === undefined || rows.length < RELOCATE_PAGE_SIZE) return;
        cursor = last.cursor;
    }
}

/**
 * The move plan distinguishes unmoved target items from rows that vacate their paths, even when the prefixes overlap.
 * Before assigning any new entries, publish the retained paths so that replacements share the mounts they keep.
 */
export function relocateAnchors(relocations: readonly AnchorRelocation[], fromPrefix: string, toPrefix: string): Result<RelocateOutcome, DbError> {
    const refusal = relocatePrefixRefusal(fromPrefix, toPrefix);
    if (refusal !== null) return ok(refusal);
    // The refusal above holds that both prefixes are canonical and in one form.
    const form = pathFormOf(fromPrefix) ?? "posix";
    const separator = pathSeparator(form);
    const temp = relocateTempPrefix(fromPrefix);

    return withTransaction("relocateAnchors", () =>
        tryMutation("relocateAnchors", (conn): RelocateOutcome => {
            const now = Date.now();
            const anchors =
                relocations.length === 0
                    ? 0
                    : conn
                          .query(
                              `UPDATE anchors SET updated_at = $now, cached_path = r.value ->> 'path'
                                   FROM json_each($anchors) r WHERE anchors.id = r.value ->> 'id'`,
                          )
                          .run({ $now: now, $anchors: JSON.stringify(relocations) }).changes;
            const movedFolders = conn
                .query(
                    `UPDATE projects SET updated_at = $now, download_dir = $new || substr(download_dir, length($old) + 1)
                         WHERE ${underPathSql("download_dir", "$old")}`,
                )
                .run({ $now: now, $sep: separator, $bound: pathBound(form), $old: fromPrefix, $new: toPrefix }).changes;
            conn.query("CREATE TEMP TABLE relocate_items (id TEXT NOT NULL PRIMARY KEY, path TEXT NOT NULL, keep_entry INTEGER)").run();
            const moved = conn
                .query(
                    `INSERT INTO relocate_items (id, path)
                         SELECT i.id, $new || substr(i.path, length($old) + 1)
                         FROM sources s CROSS JOIN source_items i INDEXED BY uq_source_items_path
                         WHERE i.source_id = s.id AND i.removed_at IS NULL AND ${underPathSql("i.path", "$old")}`,
                )
                .run({ $sep: separator, $bound: pathBound(form), $old: fromPrefix, $new: toPrefix }).changes;
            const tombstoned = conn
                .query<{ id: string; source_id: string; entry: string; standing: number }, [number]>(
                    `UPDATE source_items SET updated_at = ?1, removed_at = ?1, path = p.path
                         FROM relocate_items p WHERE source_items.id = p.id
                           AND EXISTS (SELECT 1 FROM source_items e WHERE e.removed_at IS NULL AND e.source_id = source_items.source_id
                                       AND e.path = p.path AND NOT EXISTS (SELECT 1 FROM relocate_items q WHERE q.id = e.id))
                         RETURNING source_items.id, source_id, entry, standing`,
                )
                .all(now);
            const merged = tombstoned.map((row) => ({ id: row.id, sourceId: row.source_id, entry: row.entry }));
            // Each tombstone holds its target path, thus the live item at that path of its source takes its place.
            if (tombstoned.some((row) => row.standing === 1) || (movedFolders > 0 && tombstoned.length > 0)) {
                conn.query(HAND_OVER_MERGED_SQL).run(now, JSON.stringify(tombstoned.map((row) => row.id)));
            }
            decideRelocateMounts(conn, fromPrefix, separator);
            // Vacate the live paths before publishing any targets, since a target can be another moved row's old path.
            conn.query(
                `UPDATE source_items SET updated_at = $now,
                        path = iif(p.keep_entry = 1, $temp || substr(source_items.path, length($old) + 1), source_items.path),
                        removed_at = iif(p.keep_entry = 1, NULL, $now)
                     FROM relocate_items p WHERE source_items.id = p.id AND p.keep_entry IS NOT NULL`,
            ).run({ $now: now, $old: fromPrefix, $temp: temp });
            conn.query(
                `UPDATE source_items SET path = p.path
                     FROM relocate_items p WHERE source_items.id = p.id AND p.keep_entry = 1`,
            ).run();
            insertRelocatedItems(conn, now);
            conn.query("DROP TABLE relocate_items").run();
            return { type: "relocated", anchors, items: moved - merged.length, merged };
        }),
    );
}

/**
 * Marks the profile of a source pending, and its records as not whole: one upsert that makes the state row when the
 * source has none. A caller calls it before its first change of a record or a staged file, and before the delete of a
 * tombstone, thus a stop after a change keeps the two marks. A change of identities only takes
 * {@link markRecordsNotWhole}. Only {@link writeSourceState} says that the records are
 * whole again. It does not raise `record_changes`, because the pass calls it too. Returns rows changed: `0` when the
 * source row is gone, and then the caller stops.
 */
export function markProfilePending(sourceId: string): Result<number, DbError> {
    return tryMutation("markProfilePending", (conn) => {
        return conn
            .query(
                `INSERT INTO source_states (profile_pending, records_whole, source_id) SELECT 1, 0, id FROM sources WHERE id = ?1
                 ON CONFLICT (source_id) DO UPDATE SET profile_pending = 1, records_whole = 0`,
            )
            .run(sourceId).changes;
    });
}

/**
 * Marks the records of a source as not whole, and keeps its profile mark and `record_changes`. The pass calls it before a
 * write of new identities only: no byte changed, thus no profile must start. It makes no state row. Returns rows changed:
 * `0` when the source has no state row, which is not only the case of a source that is gone.
 */
export function markRecordsNotWhole(sourceId: string): Result<number, DbError> {
    return tryMutation("markRecordsNotWhole", (conn) => {
        return conn.query("UPDATE source_states SET records_whole = 0 WHERE source_id = ?").run(sourceId).changes;
    });
}

export function markSourceBlocked(sourceId: string): Result<number, DbError> {
    return tryMutation("markSourceBlocked", (conn) => {
        return conn
            .query(
                `INSERT INTO source_states (blocked, source_id) SELECT 1, id FROM sources WHERE id = ?1
                 ON CONFLICT (source_id) DO UPDATE SET blocked = 1`,
            )
            .run(sourceId).changes;
    });
}

/** The outcome of the last pass for one item of the pass, with its id. */
export type ItemPassOutcome = ItemOutcome & { itemId: string };

/**
 * What the last write of a pass records for its source: the staged bytes, what the pass proved, the report as JSON text (the pass owns its shape), and the outcome of each item.
 * The write reads `items` once, and holds at most {@link ITEM_STATE_CHUNK} of them, thus a caller can stream the outcomes from a file.
 */
export type SourceStateWrite = {
    stagedBytes: number;
    /** The items that the pass proved: each file of such an item has a true record from this pass. */
    provenItems: number;
    /** `recordChanges` of the source at the start of the pass, `0` when it had no state row. */
    changesBefore: number;
    /** The places that the pass did not prove, or `null` when they are not known. The caller bounds the list. */
    unprovenPlaces: readonly string[] | null;
    reportJson: string;
    items: Iterable<ItemPassOutcome>;
    blocked?: boolean;
};

/**
 * The state upsert of {@link writeSourceState}. `records_whole` is 1 only when `$provenItems` is the count of the live items
 * and `record_changes` is still `$changesBefore`, which a new row has at 0. It never writes `record_changes`. A source row
 * that is gone changes no row. Exported for the plan test.
 */
export const UPSERT_SOURCE_STATE_SQL = `WITH proof AS MATERIALIZED (
     SELECT (SELECT COUNT(*) FROM source_items WHERE source_id = $sourceId AND removed_at IS NULL) = $provenItems AS is_each_item)
 INSERT INTO source_states (staged_bytes, blocked, records_whole, source_id)
 SELECT $stagedBytes, $blocked, $changesBefore = 0 AND (SELECT is_each_item FROM proof), id FROM sources WHERE id = $sourceId
 ON CONFLICT (source_id) DO UPDATE SET staged_bytes = excluded.staged_bytes, blocked = excluded.blocked,
     records_whole = (record_changes = $changesBefore AND (SELECT is_each_item FROM proof))`;

/** The count of items that one statement of {@link writeSourceState} writes. */
export const ITEM_STATE_CHUNK = 1000;

/**
 * The upsert of the outcomes of the items of one chunk. The join to the live items drops the outcome of an item that a
 * remove made a tombstone during the pass, thus the foreign key never fails. `CROSS JOIN` fixes the order of the join: the
 * form with `JOIN` scanned the items of the source for each element. The `WHERE` of the update writes no row whose outcome
 * did not change, thus a pass that changes nothing writes no page of the table.
 */
const UPSERT_ITEM_STATES_SQL = `INSERT INTO source_item_states (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, uncopied_files, item_id)
 SELECT j.value ->> 'state', j.value ->> 'rule', j.value ->> 'reason', j.value ->> 'stagedFiles', j.value ->> 'stagedBytes',
        j.value ->> 'skippedFiles', j.value ->> 'refusedFiles', j.value ->> 'uncopiedFiles', i.id
 FROM json_each($states) j CROSS JOIN source_items i
      ON i.id = j.value ->> 'itemId' AND i.source_id = $sourceId AND i.removed_at IS NULL
 WHERE true
 ON CONFLICT (item_id) DO UPDATE SET state = excluded.state, rule = excluded.rule, reason = excluded.reason,
     staged_files = excluded.staged_files, staged_bytes = excluded.staged_bytes,
     skipped_files = excluded.skipped_files, refused_files = excluded.refused_files, uncopied_files = excluded.uncopied_files
 WHERE (state, rule, reason, staged_files, staged_bytes, skipped_files, refused_files, uncopied_files) IS NOT
       (excluded.state, excluded.rule, excluded.reason, excluded.staged_files, excluded.staged_bytes,
        excluded.skipped_files, excluded.refused_files, excluded.uncopied_files)`;

/**
 * The last write of a pass, in one transaction: {@link UPSERT_SOURCE_STATE_SQL} for the state row, an upsert of the report
 * row with the unproven places, and one upsert of the item states for each chunk of {@link ITEM_STATE_CHUNK} items, read from the iterable one chunk at a time. If the iterable throws, the transaction rolls back and the call gives `mutation_failed`. It leaves the pending mark as it
 * is: the mark comes before the first change, and only {@link clearProfilePending} clears it. The statements bind named values.
 * Returns rows changed: `0` when the source row is gone, and then no statement writes a row.
 */
export function writeSourceState(sourceId: string, state: SourceStateWrite): Result<number, DbError> {
    return withTransaction("writeSourceState", () =>
        tryMutation("writeSourceState", (conn) => {
            const changes = conn.query(UPSERT_SOURCE_STATE_SQL).run({
                $stagedBytes: state.stagedBytes,
                $blocked: state.blocked === true ? 1 : 0,
                $provenItems: state.provenItems,
                $changesBefore: state.changesBefore,
                $sourceId: sourceId,
            }).changes;
            if (changes === 0) return 0;
            conn.query(
                `INSERT INTO source_reports (report, unproven_places, source_id)
                 SELECT $report, $unprovenPlaces, source_id FROM source_states WHERE source_id = $sourceId
                 ON CONFLICT (source_id) DO UPDATE SET report = excluded.report, unproven_places = excluded.unproven_places`,
            ).run({
                $report: state.reportJson,
                $unprovenPlaces: state.unprovenPlaces === null ? null : JSON.stringify(state.unprovenPlaces),
                $sourceId: sourceId,
            });
            let chunk: ItemPassOutcome[] = [];
            for (const item of state.items) {
                chunk.push(item);
                if (chunk.length < ITEM_STATE_CHUNK) continue;
                conn.query(UPSERT_ITEM_STATES_SQL).run({ $states: JSON.stringify(chunk), $sourceId: sourceId });
                chunk = [];
            }
            if (chunk.length > 0) conn.query(UPSERT_ITEM_STATES_SQL).run({ $states: JSON.stringify(chunk), $sourceId: sourceId });
            return changes;
        }),
    );
}

/** Clears the pending profile of a source, after the harness started or completed it. Returns rows changed: `0` when the source has no state row. */
export function clearProfilePending(sourceId: string): Result<number, DbError> {
    return tryMutation("clearProfilePending", (conn) => {
        return conn.query("UPDATE source_states SET profile_pending = 0 WHERE source_id = ?").run(sourceId).changes;
    });
}

/**
 * Deletes the legacy mark of the analysis of `move`, after its old tree moved or after its marker showed no tree, only
 * while SQLite still names the slug and the anchor path of `move` for the analysis. Another process can change the
 * folder after the move, and the tree of the new folder still needs the mark. The check is a part of the delete, thus no
 * write can come between them. Returns rows changed: `0` when the folder changed, when the anchor row is gone, or when
 * there is no mark.
 */
export function deleteLegacyInputMove(move: LegacyInputMove): Result<number, DbError> {
    return tryMutation("deleteLegacyInputMove", (conn) => {
        return conn
            .query(
                `DELETE FROM legacy_input_moves
                 WHERE analysis_id = ?1
                   AND EXISTS (SELECT 1 FROM analyses a JOIN anchors n ON n.id = a.anchor_id
                               WHERE a.id = ?1 AND a.slug = ?2 AND n.cached_path = ?3)`,
            )
            .run(move.analysisId, move.slug, move.anchorPath).changes;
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
 * A `queued` flight acquired nothing, thus its approvals go back to the pending set, one for each subscriber. Its owner
 * cannot put them back: it is dead, or a newer CLI migrated the database and the owner can write nothing.
 *
 * The sweep reads the row, probes the pid, and then deletes. A second process can sweep the same row and
 * claim the key again in that window, and a delete by id alone would then remove the row of a live flight.
 */
export function deleteDeadStoreFlight(params: { id: string; holderPid: number }): Result<number, DbError> {
    return withTransaction("deleteDeadStoreFlight", () =>
        tryMutation("deleteDeadStoreFlight", (conn) =>
            conn
                .query<{ spelling: string; specifier: string; ecosystem: "python" | "r" | null; analysisId: string | null }, [string, number]>(
                    `SELECT f.spelling, f.specifier, f.ecosystem, s.analysis_id AS analysisId
                     FROM package_store_flights f JOIN package_store_flight_subscriptions s ON s.flight_id = f.id
                     WHERE f.id = ? AND f.holder_pid = ? AND f.state = 'queued'`,
                )
                .all(params.id, params.holderPid),
        )
            .andThen((approvals) => Result.combine(approvals.map(enqueuePendingStoreAdd)))
            .andThen(() =>
                tryMutation("deleteDeadStoreFlight", (conn) =>
                    countDeleted(conn, "DELETE FROM package_store_flights WHERE id = ? AND holder_pid = ? RETURNING id", params.id, params.holderPid),
                ),
            ),
    );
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
 * and its owner is what reads that count.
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
    return withTransaction("claimPendingStoreAdds", () =>
        tryMutation("claimPendingStoreAdds", (conn) => {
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
            return rows.map((r) => ({
                id: r.id,
                createdAt: r.created_at,
                spelling: r.spelling,
                specifier: r.specifier,
                ecosystem: r.ecosystem,
                analysisId: r.analysis_id,
            }));
        }),
    );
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

// --- Data model: the pins of findings and files ---

/** A project that holds this many pins, or more, takes no new pin. */
export const EVIDENCE_PIN_LIMIT = 200;

/** What {@link addEvidencePin} did. Only `added` writes. */
export type AddEvidencePinOutcome =
    | { type: "added"; pin: EvidencePin }
    | { type: "existing"; pin: EvidencePin }
    /** The project has no analysis with that id, also when the project is gone. */
    | { type: "analysis_not_in_project" }
    | { type: "limit_reached" };

/**
 * One row for an analysis of the project, else none: the pin of the evidence, or NULL columns, and with no pin the
 * count of the pins of the project. The count stops at the limit `?5`, thus a project that moves took past the limit
 * costs no more. Exported for the plan test.
 */
export const PROBE_EVIDENCE_PIN_SQL = `SELECT p.id, p.created_at, p.kind, p.evidence_id, p.analysis_id,
   iif(p.id IS NULL, (SELECT COUNT(*) FROM (
     SELECT 1 FROM analyses o CROSS JOIN evidence_pins q ON q.analysis_id = o.id WHERE o.project_id = ?1 LIMIT ?5
   )), NULL) AS project_pins
 FROM analyses a LEFT JOIN evidence_pins p ON p.analysis_id = a.id AND p.kind = ?3 AND p.evidence_id = ?4
 WHERE a.id = ?2 AND a.project_id = ?1`;

type EvidencePinProbeRow = (EvidencePinRow & { project_pins: null }) | { id: null; project_pins: number };

/**
 * Pins a finding or a file of an analysis of a project. A pin that exists stays as it is, with its first time, also in a
 * full project. It mints the id and the time of a new pin.
 *
 * The limit is over many rows, thus the count and the insert are in one `IMMEDIATE` transaction: it takes the write lock
 * before the read, and no other process inserts a pin between the two.
 */
export function addEvidencePin(input: {
    projectId: ProjectId;
    analysisId: string;
    kind: EvidencePinKind;
    evidenceId: string;
}): Result<AddEvidencePinOutcome, DbError> {
    return withTransaction("addEvidencePin", () =>
        tryMutation("addEvidencePin", (conn): AddEvidencePinOutcome => {
            // The statement selects each column of the row type by name, and its `iif` gives a count exactly when the pin columns are NULL.
            const found = conn
                .query<EvidencePinProbeRow, [string, string, string, string, number]>(PROBE_EVIDENCE_PIN_SQL)
                .get(input.projectId, input.analysisId, input.kind, input.evidenceId, EVIDENCE_PIN_LIMIT);
            if (found === null) return { type: "analysis_not_in_project" };
            if (found.id !== null) return { type: "existing", pin: evidencePinFromRow(found) };
            if (found.project_pins >= EVIDENCE_PIN_LIMIT) return { type: "limit_reached" };

            const pin: EvidencePin = {
                id: randomUUIDv7(),
                createdAt: Date.now(),
                kind: input.kind,
                evidenceId: input.evidenceId,
                analysisId: input.analysisId,
            };
            conn.query("INSERT INTO evidence_pins (id, created_at, kind, evidence_id, analysis_id) VALUES (?, ?, ?, ?, ?)").run(
                pin.id,
                pin.createdAt,
                pin.kind,
                pin.evidenceId,
                pin.analysisId,
            );
            return { type: "added", pin };
        }),
    );
}

/** `EXISTS` reads the one analysis of the pin by its key, not each analysis of the project. Exported for the plan test. */
export const DELETE_EVIDENCE_PIN_SQL = `DELETE FROM evidence_pins
 WHERE id = ?2 AND EXISTS (SELECT 1 FROM analyses a WHERE a.id = evidence_pins.analysis_id AND a.project_id = ?1)`;

/** Deletes a pin only when its analysis is one of the project. Returns rows deleted — `0` when the project has no such pin. */
export function deleteEvidencePin(projectId: ProjectId, pinId: string): Result<number, DbError> {
    return tryMutation("deleteEvidencePin", (conn) => conn.query(DELETE_EVIDENCE_PIN_SQL).run(projectId, pinId).changes);
}

// --- Data model: the provenance log ---

/** The open log. A database with no log gets one with the origin `origin`, and two processes that ask together get the same one. */
export function openProvLog(origin: string): Result<ProvLog, DbError> {
    return withTransaction("openProvLog", () =>
        getOpenProvLog().andThen((open) => {
            if (open !== null) return ok(open);
            const log: ProvLog = { id: 1, origin };
            return tryMutation("openProvLog", (conn) => {
                conn.query("INSERT INTO prov_logs (id, created_at, origin) VALUES (?, ?, ?)").run(log.id, Date.now(), log.origin);
                return log;
            });
        }),
    );
}

/** A leaf that {@link appendProvLog} writes, with its entry. */
export type NewProvLogLeaf = Omit<ProvLogLeafRow, "kind"> & {
    /** `<kind> <eventId>`, or `null` with `part` and `parts` for a kind with no event: `key`, `redact`, and `operator`. */
    readonly event: string | null;
    readonly part: number | null;
    readonly parts: number | null;
    /** The exact entry. */
    readonly envelope: string;
    readonly nonce: Uint8Array;
} & (
        | { readonly kind: Exclude<LeafKind, "redact"> }
        | {
              readonly kind: "redact";
              /** On the leaf, because each erase has this leaf: no `redact` compiles without it, and no other append has it. */
              readonly expected: ExpectedProvenance;
          }
    );

/** One append: new leaves of one subject, and the tree after them. */
export type ProvLogAppend = {
    /** The size of the log that `leaves`, `hashes`, and `note` come after. */
    readonly size: number;
    /** The salt of the subject. Only a new subject stores it. */
    readonly salt: Uint8Array;
    readonly leaves: readonly NewProvLogLeaf[];
    /** Each new tree hash at its stored index, in the order of the indexes. */
    readonly hashes: ReadonlyMap<number, Uint8Array>;
    /** The signed checkpoint of the size after the append. */
    readonly note: string;
    readonly logId: number;
    /** The text of the subject, for example `analysis:<uuid>`. */
    readonly subject: string;
};

/**
 * The entries of a subject in each log, but not the one of its `redact`. The parameters are the text of the subject, and the open
 * log and the index of the `redact`. It compares the `id` of an entry, because the index has it, and `log_id` is after the text of
 * the entry in the row. Exported for the plan test.
 */
export const DELETE_PROV_LOG_ENTRIES_SQL = `DELETE FROM prov_log_payloads
 WHERE subject_id IN (SELECT id FROM prov_log_subjects WHERE log_id IN (SELECT id FROM prov_logs) AND subject = ?1)
  AND id <> (SELECT id FROM prov_log_payloads WHERE log_id = ?2 AND leaf_index = ?3)`;

/** The ids of a subject in each log, with the open log last. The parameter is the text of the subject. Exported for the plan test. */
export const LIST_PROV_LOG_SUBJECT_IDS_SQL = `SELECT id FROM prov_log_subjects
 WHERE log_id IN (SELECT id FROM prov_logs) AND subject = ? ORDER BY log_id`;

/** Exported for the plan test. */
export const EMPTY_PROV_LOG_SUBJECT_SQL = "UPDATE prov_log_subjects SET subject = NULL, salt = NULL WHERE id = ?";

/**
 * Appends leaves with their entries, their tree hashes, and their checkpoint, or nothing. `appended` says that the rows are
 * committed to the WAL. A loss of power can still take them back until `flushCommits` gives an `ok`. A database with no WAL is an
 * error, because no flush proves a leaf in it.
 *
 * Each other answer writes nothing. `moved`: the size of the log is not `size`. `no-analysis`: the subject is an analysis with no
 * row, and no leaf is a `redact`. `changed`: the analysis of a `redact` has a row that is not the `expected` one.
 *
 * A `redact` leaf erases its analysis: in each log each other entry, the text of the subject, and its salt, and then the document and
 * the row of the analysis with its child rows. It also erases an analysis whose row is gone already. A `redact` of a subject that is no
 * analysis, or that has no leaf in the log, is a `mutation_failed`. A `redact` must be the only leaf of its append, because the erase
 * also takes the entry of a new leaf, and no checkpoint closes a new leaf with no entry. An append to a closed log is a
 * `mutation_failed`.
 *
 * An append in another transaction is a `mutation_failed`, and that transaction stays as it is.
 *
 * A trial gives the answer that the append has now, and rolls back.
 */
export function appendProvLog(append: ProvLogAppend, opts: { isTrial?: boolean } = {}): Result<"appended" | "moved" | "no-analysis" | "changed", DbError> {
    return tryMutation("appendProvLog", refuseOpenTransaction).andThen(() => withTransaction("appendProvLog", () => appendIn(append), opts));
}

/**
 * Throws when a transaction is open. For a write in another transaction, SQLite can keep the old pages in a temporary file, which then
 * has the replaced or erased text. It does the same while a read statement of the connection is open, and `inTransaction` does not
 * show that. A refused delete of an entry also ends each open transaction.
 */
function refuseOpenTransaction(conn: Database): void {
    if (conn.inTransaction) throw new Error("a write to the provenance log cannot be in another transaction");
}

/** The body of {@link appendProvLog}, in its transaction. */
function appendIn({ size, salt, leaves, hashes, note, logId, subject }: ProvLogAppend): Result<"appended" | "moved" | "no-analysis" | "changed", DbError> {
    return getProvLogCheckpoint(logId).andThen((newest) =>
        tryMutation("appendProvLog", (conn) => {
            // Its throw rolls the transaction back when the database has no WAL.
            walPathOf(conn);
            const redact = leaves.find((leaf) => leaf.kind === "redact");
            // The foreign key tests the row only when the subject is new. The prefix is the one of `prov_log_subjects.analysis_id`.
            const analysisId = subject.startsWith("analysis:") ? subject.slice("analysis:".length) : null;
            if (redact === undefined && analysisId !== null && conn.query("SELECT 1 FROM analyses WHERE id = ?").get(analysisId) === null) return "no-analysis";
            if (redact !== undefined && analysisId !== null && hasOtherProvenance(conn, analysisId, redact.expected)) return "changed";
            if ((newest?.treeSize ?? 0) !== size) return "moved";

            const known = conn.query<{ id: number }, [number, string]>("SELECT id FROM prov_log_subjects WHERE log_id = ? AND subject = ?").get(logId, subject);
            const subjectId = known?.id ?? insertProvLogSubject(conn, { subject, subjectKey: present(leaves[0], "the first leaf").subjectKey, salt, logId });

            const insertLeaf = conn.query(
                `INSERT INTO prov_log_leaves (leaf_index, kind, subject_key, subject_seq, prev_leaf_index, prev_leaf_hash, commitment, log_id)
                     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            const insertPayload = conn.query(
                `INSERT INTO prov_log_payloads (id, leaf_index, event, part, parts, nonce, envelope, log_id, subject_id)
                     VALUES ((SELECT coalesce(max(id), 0) + 1 FROM prov_log_payloads), ?, ?, ?, ?, ?, ?, ?, ?)`,
            );
            for (const leaf of leaves) {
                insertLeaf.run(
                    leaf.leafIndex,
                    leaf.kind,
                    Buffer.from(leaf.subjectKey, "hex"),
                    leaf.subjectSeq,
                    leaf.prevLeafIndex,
                    Buffer.from(leaf.prevLeafHash, "hex"),
                    Buffer.from(leaf.commitment, "hex"),
                    logId,
                );
                insertPayload.run(leaf.leafIndex, leaf.event, leaf.part, leaf.parts, leaf.nonce, leaf.envelope, logId, subjectId);
            }
            if (redact !== undefined) {
                conn.query(DELETE_PROV_LOG_ENTRIES_SQL).run(subject, logId, redact.leafIndex);
                // One statement for each log: SQLite keeps the old pages of a statement for the `RAISE(ABORT)` of its trigger, and past
                // 64 KiB (128 KiB on macOS) they go to a temporary file. The triggers find the `redact` by the text in the open log, thus
                // that text goes last.
                const emptySubject = conn.query(EMPTY_PROV_LOG_SUBJECT_SQL);
                for (const { id } of conn.query<{ id: number }, [string]>(LIST_PROV_LOG_SUBJECT_IDS_SQL).all(subject)) emptySubject.run(id);
                // The triggers refused a subject that is no analysis.
                const erasedId = present(analysisId, "the analysis of the erased subject");
                // The cascade does not run for an analysis whose row is gone already.
                conn.query("DELETE FROM prov_log_documents WHERE analysis_id = ?").run(erasedId);
                // Also with no row, the erase took entries and a document, and their text stays in the free pages.
                // `any`: the look before the first write compared the row, and the transaction holds the write lock.
                if (deleteAnalysisRow(conn, erasedId, "any") === "absent") insertDeletedAnalysis(conn, erasedId);
            }

            // One statement for each hash, because a list of blobs has no parameter: slices of one blob would hide a hash
            // with a wrong length from the `CHECK`.
            const insertHash = conn.query("INSERT INTO prov_log_hashes (hash_index, hash, log_id) VALUES (?, ?, ?)");
            for (const [index, hash] of hashes) insertHash.run(index, hash, logId);
            conn.query("INSERT INTO prov_log_checkpoints (tree_size, note, log_id) VALUES (?, ?, ?)").run(size + leaves.length, note, logId);
            return "appended";
        }),
    );
}

/** Whether the analysis has a row, and that row is not the `expected` one. */
function hasOtherProvenance(conn: Database, analysisId: string, expected: ExpectedProvenance): boolean {
    if (expected === "any") return false;
    return conn.query("SELECT 1 FROM analyses WHERE id = ? AND provenance_chain_hash IS NOT ?").get(analysisId, expected.chainHash) !== null;
}

/** Inserts a subject with the next id, and gives the id. */
function insertProvLogSubject(
    conn: Database,
    { subject, subjectKey, salt, logId }: { subject: string; subjectKey: string; salt: Uint8Array; logId: number },
): number {
    const row = conn
        .query<{ id: number }, [string, Buffer, Uint8Array, number]>(
            `INSERT INTO prov_log_subjects (id, subject, subject_key, salt, log_id)
             VALUES ((SELECT coalesce(max(id), 0) + 1 FROM prov_log_subjects), ?, ?, ?, ?) RETURNING id`,
        )
        .get(subject, Buffer.from(subjectKey, "hex"), salt, logId);
    return present(row, "the id of the new subject").id;
}

/**
 * Keeps the newest snapshot document of an analysis in the place of the one before it. The caller tests that `sha256` is the
 * digest of `document`. `no-analysis`: the database has no row of the analysis, and nothing is written. A call in another transaction is
 * a `mutation_failed`, and that transaction stays as it is.
 */
export function writeProvLogDocument(analysisId: string, sha256: string, document: string): Result<"written" | "no-analysis", DbError> {
    return tryMutation("writeProvLogDocument", (conn) => {
        refuseOpenTransaction(conn);
        // The foreign key does not test the row again for an update.
        const { changes } = conn
            .query(
                `INSERT INTO prov_log_documents (sha256, document, analysis_id) SELECT ?, ?, id FROM analyses WHERE id = ?
                 ON CONFLICT (analysis_id) DO UPDATE SET sha256 = excluded.sha256, document = excluded.document`,
            )
            .run(sha256, document, analysisId);
        return changes === 0 ? "no-analysis" : "written";
    });
}
