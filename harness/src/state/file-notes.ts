/**
 * The notes: the rows of `cortex_file_notes`, the words of agents about the files of an owner, and the group that
 * each item names.
 *
 * A note has one target: an item (`item`), an item that holds a text such as the summary of a step (`text`), a group
 * of files (`group`), or a way in which the files differ (`dimension`). A check of the table gives each row the columns
 * of its target. A note on an item goes with its item. A note of an index root goes with the profile row of the root.
 *
 * A note of a profile holds the generation of the replace that wrote it (`generation`). Each other note holds none,
 * thus a replace of an analysis tells the two apart by that column.
 *
 * Each write goes in pages of at most {@link ITEM_PAGE_ROWS} notes. A write skips each note whose path or key breaks
 * the rule of the table ({@link isItemPath}), and each note on a path with no item. A write removes each control,
 * separator, and bidi format character from the free text ({@link cleanText}), because a search gives that text to the
 * agents of the other analyses of a project. Each accessor takes the querier of the caller and opens no transaction.
 */

import { err, ok, okAsync, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { DataProfileVariationPlace } from "../contracts/data-profile.js";
import { FILE_KIND_IDS, type FileNote } from "../contracts/file-notes.js";
import { tryMutation, tryQuery, type DbError } from "../lib/db-result.js";
import { presentFirst } from "../lib/present.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import type { Querier } from "./db.js";
import {
    cleanColumns,
    cleanText,
    eachPage,
    isItemPath,
    ITEM_PAGE_ROWS,
    ownerIdOf,
    pagesOf,
    RECORD_OF_ANALYSIS,
    ROOT_HELD,
    sumOf,
    type ItemOwner,
    type WriteOwner,
    type Written,
} from "./items.js";

export type StoredNote =
    | { readonly target: "item"; readonly path: string; readonly note: FileNote }
    /** The summary of a step or the synthesis of a run. The role is on the item. */
    | { readonly target: "text"; readonly path: string; readonly words: string }
    | {
          readonly target: "group";
          readonly key: string;
          readonly name: string;
          readonly pattern: string;
          readonly files: number;
          /** `null`: no agent described the group yet. */
          readonly note: FileNote | null;
          /** The header of one file of the group. `null`: nobody read one. */
          readonly header: { readonly path: string; readonly columns: readonly string[] } | null;
      }
    | { readonly target: "dimension"; readonly key: string; readonly name: string; readonly seenIn: readonly DataProfileVariationPlace[] };

export type NoteWrite = {
    readonly note: StoredNote;
    /** The step of a group note of a step. Each other note takes none. */
    readonly step?: { readonly runId: string; readonly stepId: string; readonly stepTitle: string };
    /** `null`: the embedding failed, or the write sends none. A search finds the file by its path and its columns. */
    readonly embedding: readonly number[] | null;
    /** The digest of the embedded text. `null`: the note has no text to embed, or its writer keeps no digest. */
    readonly textDigest: string | null;
};

type Step = NoteWrite["step"];

function keyOf(note: StoredNote): string {
    return note.target === "item" || note.target === "text" ? note.path : note.key;
}

/** The identity of a row below its owner: the scope that the table generates from the target, and the key. */
function identityOf(scope: string, key: string): string {
    return `${scope}\u0000${key}`;
}

/** The scope and the key of the row of a note as one string, the key of {@link queryEmbeddedDigests}. */
export function noteKeyOf(note: StoredNote): string {
    return identityOf(note.target === "text" ? "item" : note.target, keyOf(note));
}

/** Each text of the facts of a dimension, keys and values, at each depth. */
function cleanFacts(value: unknown): unknown {
    if (typeof value === "string") return cleanText(value);
    if (isUnknownArray(value)) return value.map(cleanFacts);
    const record = parseUnknownRecord(value);
    if (record !== undefined) return Object.fromEntries(Object.entries(record).map(([key, inner]) => [cleanText(key), cleanFacts(inner)]));
    return value;
}

function wordsOf(note: FileNote | null): Record<string, unknown> {
    if (note === null) return {};
    return { words: cleanText(note.description), kind: note.kind, watch_out: note.watchOut === undefined ? null : cleanText(note.watchOut) };
}

/** The columns of the row of a note. A column that the target does not have is absent, thus it is `NULL`. */
function targetColumns(note: StoredNote, step: Step): Record<string, unknown> {
    switch (note.target) {
        case "item":
            return { ...wordsOf(note.note), title: cleanText(note.note.title ?? "").trim() || null };
        case "text":
            return { words: cleanText(note.words) };
        case "group": {
            const columns = note.header === null ? null : cleanColumns(note.header.columns);
            const header = note.header !== null && columns !== null && isItemPath(note.header.path) ? { path: note.header.path, columns } : null;
            return {
                ...wordsOf(note.note),
                name: cleanText(note.name),
                pattern: cleanText(note.pattern),
                files: note.files,
                header_path: header?.path,
                header_columns: header?.columns,
                run_id: step?.runId,
                step_id: step?.stepId,
                step_title: step === undefined ? undefined : cleanText(step.stepTitle),
            };
        }
        case "dimension":
            return { name: cleanText(note.name), seen_in: cleanFacts(note.seenIn) };
        default: {
            const unhandled: never = note;
            throw new Error(`unhandled target of a note: ${JSON.stringify(unhandled)}`);
        }
    }
}

function noteRecord({ note, step, embedding, textDigest }: NoteWrite): Record<string, unknown> {
    return { target: note.target, key: keyOf(note), embedding, text_digest: textDigest, ...targetColumns(note, step) };
}

/** The last write of each key, because one statement can change a row only once. An item has one note. */
function writableNotes(notes: readonly NoteWrite[]): { readonly kept: NoteWrite[]; readonly refused: number } {
    const accepted = notes.filter((write) => isItemPath(keyOf(write.note)));
    const latest = new Map(accepted.map((write) => [noteKeyOf(write.note), write] as const));
    return { kept: [...latest.values()], refused: notes.length - accepted.length };
}

const FIELDS = [
    "target",
    "title",
    "words",
    "kind",
    "watch_out",
    "name",
    "pattern",
    "files",
    "header_path",
    "header_columns",
    "seen_in",
    "run_id",
    "step_id",
    "step_title",
    "text_digest",
];

const RECORD_COLUMNS = `key text, target text, title text, words text, kind text, watch_out text, name text, pattern text, files int,
    header_path text, header_columns text[], seen_in jsonb, run_id text, step_id text, step_title text, text_digest text, embedding real[]`;

type WriteKind = { readonly kind: "upsert" } | { readonly kind: "replace"; readonly generation: string };

/** The table and the key of the record that holds the newest generation of a replace of the notes of an owner. */
function recordOf(kind: ItemOwner["kind"]): { readonly table: string; readonly key: string } {
    return kind === "analysis" ? { table: "cortex_analysis_projects", key: "analysis_id" } : { table: "cortex_index_root_profiles", key: "index_root_id" };
}

/**
 * The condition of a write of the replace `generation` for the owner `$1`: the record of the owner holds no newer
 * generation. It holds a share lock on the record for the rest of the statement, thus the start of a newer replace waits
 * for the statement, and each statement that begins after that start writes nothing.
 */
function generationHeld(kind: ItemOwner["kind"], generation: string): string {
    const { table, key } = recordOf(kind);
    return `EXISTS (SELECT FROM ${table} WHERE ${key} = $1 AND notes_generation <= ${generation} FOR SHARE)`;
}

/**
 * The write of one page of notes. `$1` is the owner. An upsert of an analysis takes its project as `$2`. The rows come
 * next, then the generation of a replace.
 *
 * `held` takes a share of the lock of each item of a note, thus a delete of an item between the read and the insert
 * cannot fail the whole page. A replace takes only listed items, it writes only under {@link generationHeld}, and it
 * never changes a note of a step, of a run, or of a text.
 *
 * A row with no embedding keeps the stored vector when the two digests are equal. A `NULL` digest equals nothing.
 */
function writePageText(owner: WriteOwner, write: WriteKind): string {
    const recorded = owner.kind === "analysis" && write.kind === "upsert";
    const rows = recorded ? "$3" : "$2";
    const generation = write.kind === "replace" ? `${recorded ? "$4" : "$3"}::bigint` : "NULL::bigint";
    const root = owner.kind === "index_root" ? `AND ${ROOT_HELD}` : "";
    const guard = write.kind === "replace" ? `AND ${generationHeld(owner.kind, generation)}` : "";
    const keep = write.kind === "replace" ? "WHERE cortex_file_notes.run_id IS NULL AND cortex_file_notes.target <> 'text'" : "";
    return `WITH ${recorded ? `${RECORD_OF_ANALYSIS},` : ""}
        input AS (
            SELECT r.*, CASE WHEN r.target IN ('item', 'text') THEN r.key END AS item_path
            FROM json_to_recordset(${rows}::json) AS r(${RECORD_COLUMNS})),
        held AS (
            SELECT i.path FROM cortex_items i
            WHERE i.owner_id = $1 AND i.owner_kind = '${owner.kind}' AND i.path IN (SELECT item_path FROM input)
              ${write.kind === "replace" ? "AND i.origin = 'listed'" : ""} ${root}
            ORDER BY i.path FOR KEY SHARE),
        written AS (
            INSERT INTO cortex_file_notes (owner_kind, owner_id, key, ${FIELDS.join(", ")}, embedding, generation)
            SELECT '${owner.kind}', $1, r.key, ${FIELDS.map((field) => `r.${field}`).join(", ")}, r.embedding::vector, ${generation}
            FROM input r
            WHERE (r.item_path IS NULL OR r.item_path IN (SELECT path FROM held)) ${root} ${guard}
            ORDER BY r.key
            ON CONFLICT (owner_id, owner_kind, scope, key) DO UPDATE SET
              ${FIELDS.map((field) => `${field} = EXCLUDED.${field}`).join(", ")},
              embedding = CASE WHEN EXCLUDED.embedding IS NULL AND EXCLUDED.text_digest = cortex_file_notes.text_digest
                THEN cortex_file_notes.embedding ELSE EXCLUDED.embedding END,
              generation = EXCLUDED.generation, updated_at = now()
            ${keep}
            RETURNING 1)
        SELECT (SELECT count(*) FROM written)::int AS written,
               (SELECT count(*) FROM input WHERE item_path IS NOT NULL AND item_path NOT IN (SELECT path FROM held))::int AS missing`;
}

function writePage(querier: Querier, owner: WriteOwner, page: readonly NoteWrite[], write: WriteKind): ResultAsync<Written, DbError> {
    const ownerValues = owner.kind === "analysis" && write.kind === "upsert" ? [owner.analysisId, owner.projectId] : [ownerIdOf(owner)];
    const more = write.kind === "replace" ? [write.generation] : [];
    return tryMutation("fileNotes.write", async () => {
        const { rows } = await querier.query<{ written: number; missing: number }>({
            text: writePageText(owner, write),
            values: [...ownerValues, JSON.stringify(page.map(noteRecord)), ...more],
        });
        const counts = presentFirst(rows, "the counts of a write of notes");
        return { written: counts.written, refused: counts.missing };
    });
}

function writeNotes(querier: Querier, owner: WriteOwner, notes: readonly NoteWrite[], write: WriteKind): ResultAsync<Written, DbError> {
    const { kept, refused } = writableNotes(notes);
    return eachPage(kept, (page) => writePage(querier, owner, page, write)).map((pages) => ({
        written: sumOf(pages.map((page) => page.written)),
        refused: refused + sumOf(pages.map((page) => page.refused)),
    }));
}

/**
 * Write notes of one owner: a note whose target has a note gets the new words. A note on a path with no item is skipped
 * and counted in `refused`. The project of an analysis owner is recorded only when the analysis has no record.
 */
export function upsertNotes(q: Querier, owner: WriteOwner, notes: readonly NoteWrite[]): ResultAsync<Written, DbError> {
    return writeNotes(q, owner, notes, { kind: "upsert" });
}

/** What a replace of the notes of a profile did: the notes that it wrote, skipped, and deleted, and its generation. */
export type NotesReplaced = Written & { readonly deleted: number; readonly generation: string };

/**
 * The start of a replace: take a generation from the sequence, and set it on the record of the owner when it is newer
 * than the generation that the record holds. One statement does both, thus no replace of the owner takes a generation
 * and sets the record in a different order than another one. A replace of an analysis makes the record of the analysis
 * when it has none (`$2` is the project), and a replace of an index root needs the profile row of its index root.
 */
function startReplaceText(owner: WriteOwner): string {
    const taken = "WITH taken AS (SELECT nextval('cortex_notes_generation') AS generation)";
    const record =
        owner.kind === "analysis"
            ? `INSERT INTO cortex_analysis_projects (analysis_id, project_id, notes_generation)
               SELECT $1, $2, taken.generation FROM taken
               ON CONFLICT (analysis_id) DO UPDATE SET notes_generation = GREATEST(cortex_analysis_projects.notes_generation, EXCLUDED.notes_generation)
               RETURNING 1`
            : `UPDATE cortex_index_root_profiles SET notes_generation = GREATEST(notes_generation, taken.generation)
               FROM taken WHERE index_root_id = $1
               RETURNING 1`;
    return `${taken}, record AS (${record})
            SELECT taken.generation::text AS generation, (SELECT count(*) FROM record)::int AS records FROM taken`;
}

/**
 * The end of a replace: delete each note of the profile of the owner `$1` that is older than the generation `$3`, when
 * the record of the owner holds no newer generation. A note with no generation of an analysis is a note of a step or a
 * run, and it stays. Each note of an index root is a note of its profile. A replace that a newer one overtook deletes
 * nothing.
 */
function deleteOlderText(owner: WriteOwner): string {
    const { table, key } = recordOf(owner.kind);
    const older = owner.kind === "analysis" ? "generation < $3::bigint" : "(generation IS NULL OR generation < $3::bigint)";
    return `DELETE FROM cortex_file_notes
            WHERE owner_id = $1 AND owner_kind = $2 AND ${older}
              AND EXISTS (SELECT FROM ${table} WHERE ${key} = $1 AND notes_generation <= $3::bigint)`;
}

async function replace(
    q: Querier,
    owner: WriteOwner,
    pages: Iterable<readonly NoteWrite[]> | AsyncIterable<readonly NoteWrite[]>,
    keepsOlder: boolean,
): Promise<Result<NotesReplaced, DbError>> {
    const generation = await tryMutation("fileNotes.replaceProfile.start", async () => {
        const { rows } = await q.query<{ generation: string; records: number }>({
            text: startReplaceText(owner),
            values: owner.kind === "analysis" ? [owner.analysisId, owner.projectId] : [owner.indexRootId],
        });
        const started = presentFirst(rows, "the generation of a replace");
        if (started.records === 0) throw new Error(`the owner of the replace has no record: ${ownerIdOf(owner)}`);
        return started.generation;
    });
    if (generation.isErr()) return err(generation.error);
    let written = 0;
    let refused = 0;
    for await (const page of pages) {
        // A profile writes no text of a step or a run, and no note of a step.
        const ofProfile = page
            .filter((write) => write.note.target !== "text")
            .map((write) => ({ note: write.note, embedding: write.embedding, textDigest: write.textDigest }));
        const result = await writeNotes(q, owner, ofProfile, { kind: "replace", generation: generation.value });
        if (result.isErr()) return err(result.error);
        written += result.value.written;
        refused += result.value.refused + page.length - ofProfile.length;
    }
    if (keepsOlder) return ok({ deleted: 0, generation: generation.value, written, refused });
    const deleted = await tryMutation("fileNotes.replaceProfile.delete", async () => {
        const { rowCount } = await q.query({ text: deleteOlderText(owner), values: [ownerIdOf(owner), owner.kind, generation.value] });
        return rowCount ?? 0;
    });
    if (deleted.isErr()) return err(deleted.error);
    return ok({ deleted: deleted.value, generation: generation.value, written, refused });
}

/**
 * Replace the notes of the profile of one owner with the notes of the pages. Each statement commits alone, thus no
 * transaction, lock, or deleted row stays open while the caller makes the next page, for example with a call to the
 * embedding provider. The caller can give the pages lazily, thus the memory of the call stays bounded by a page.
 *
 * The replace takes a new generation, and sets it on the record of its owner at its start, also when it gives no page.
 * The record of an analysis is the record of its project, which the start makes when the analysis has none. The record
 * of an index root is its profile row, which must exist: with no row the start fails and the replace writes nothing. A
 * page writes only while the record holds no newer generation, thus a page of an older replace, also one that comes
 * after a newer replace ended with no note, writes nothing. The caller sets `keepsOlder` when its listing does not
 * prove that the other files are gone. Otherwise, when no newer replace started, one statement deletes each older
 * note of the profile at the end. The notes of another owner and the notes of steps and runs stay.
 *
 * For an analysis, a profile writes notes on its listed items only, and no note of a text. An error stops the replace
 * before its delete, and so does a throw of `pages`, which reaches the caller. Then the notes of the pages that landed
 * stay next to the old notes until a later replace deletes them.
 */
export function replaceProfileNotes(
    q: Querier,
    owner: WriteOwner,
    pages: Iterable<readonly NoteWrite[]> | AsyncIterable<readonly NoteWrite[]>,
    opts: { readonly keepsOlder?: boolean } = {},
): ResultAsync<NotesReplaced, DbError> {
    return new ResultAsync(replace(q, owner, pages, opts.keepsOlder ?? false));
}

/**
 * The items that a call of {@link setItemGroups} speaks about: the listed items of the owner, for the profile whose
 * replace of the notes took `generation`, or the items of one step.
 */
export type GroupScope = { readonly kind: "listed"; readonly generation: string } | { readonly kind: "step"; readonly runId: string; readonly stepId: string };

/**
 * After the call, exactly the given items of the scope name their group, and each other item of the scope names none.
 * Only a row whose group differs is written. The items that lose their group come from a read of the grouped items in
 * pages, thus no statement holds all the paths. Gives the count of the rows written. A statement of the scope `listed`
 * writes nothing after a newer replace of the notes of the owner started.
 */
export function setItemGroups(
    q: Querier,
    owner: ItemOwner,
    groups: readonly { readonly path: string; readonly key: string }[],
    scope: GroupScope,
): ResultAsync<number, DbError> {
    const keys = new Map(groups.map((group) => [group.path, group.key] as const));
    const ofScope = scope.kind === "listed" ? "origin = 'listed'" : "run_id = $3 AND step_id = $4";
    const scopeValues = [ownerIdOf(owner), owner.kind, ...(scope.kind === "listed" ? [] : [scope.runId, scope.stepId])];
    const next = scopeValues.length + 1;
    const generationValues = scope.kind === "listed" ? [scope.generation] : [];
    const guard = (at: number): string => (scope.kind === "listed" ? `AND ${generationHeld(owner.kind, `$${at}::bigint`)}` : "");

    const clear = async (): Promise<number> => {
        let cleared = 0;
        // The check of the table refuses an empty path, and `''` sorts before each other text.
        let after = "";
        for (;;) {
            const { rows } = await q.query<{ path: string }>({
                text: `SELECT path FROM cortex_items
                       WHERE owner_id = $1 AND owner_kind = $2 AND ${ofScope} AND group_key IS NOT NULL AND path > $${next}
                       ORDER BY path LIMIT ${ITEM_PAGE_ROWS}`,
                values: [...scopeValues, after],
            });
            const gone = rows.map((row) => row.path).filter((path) => !keys.has(path));
            if (gone.length > 0) {
                const { rowCount } = await q.query({
                    text: `UPDATE cortex_items SET group_key = NULL WHERE owner_id = $1 AND owner_kind = $2 AND path = ANY($3::text[]) ${guard(4)}`,
                    values: [ownerIdOf(owner), owner.kind, gone, ...generationValues],
                });
                cleared += rowCount ?? 0;
            }
            const last = rows.at(-1);
            if (rows.length < ITEM_PAGE_ROWS || last === undefined) return cleared;
            after = last.path;
        }
    };

    const set = (cleared: number): ResultAsync<number, DbError> =>
        pagesOf([...keys]).reduce<ResultAsync<number, DbError>>(
            (done, page) =>
                done.andThen((count) =>
                    tryMutation("fileNotes.setGroups", async () => {
                        const { rowCount } = await q.query({
                            text: `UPDATE cortex_items AS i SET group_key = r.key
                                   FROM unnest($${next}::text[], $${next + 1}::text[]) AS r(path, key)
                                   WHERE i.owner_id = $1 AND i.owner_kind = $2 AND ${ofScope} AND i.path = r.path
                                     AND i.group_key IS DISTINCT FROM r.key ${guard(next + 2)}`,
                            values: [...scopeValues, page.map(([path]) => path), page.map(([, key]) => key), ...generationValues],
                        });
                        return count + (rowCount ?? 0);
                    }),
                ),
            okAsync(cleared),
        );

    return tryMutation("fileNotes.clearGroups", clear).andThen(set);
}

const ItemNoteRowSchema = z.object({
    path: z.string(),
    title: z.string().nullable(),
    words: z.string(),
    kind: z.enum(FILE_KIND_IDS),
    watch_out: z.string().nullable(),
});

const DigestRowSchema = z.object({ scope: z.string(), key: z.string(), text_digest: z.string() });

/**
 * Whether a note that holds `generation`, the generation of one replace of the notes of the owner, has a text to embed
 * and no vector. A note that a replace with `keepsOlder` kept and did not write holds an older generation, and a note of
 * a step or a run holds none, thus neither counts.
 */
export function hasUnembeddedNote(q: Querier, owner: ItemOwner, generation: string): ResultAsync<boolean, DbError> {
    return tryQuery("fileNotes.hasUnembeddedNote", async () => {
        const { rows } = await q.query<{ found: boolean }>({
            text: `SELECT EXISTS (SELECT FROM cortex_file_notes
                                  WHERE owner_id = $1 AND owner_kind = $2 AND generation = $3::bigint
                                    AND text_digest IS NOT NULL AND embedding IS NULL) AS found`,
            values: [ownerIdOf(owner), owner.kind, generation],
        });
        return presentFirst(rows, "the row of an EXISTS").found;
    });
}

/** What a host gives with a read of the notes of an analysis: what the project view of the reader says at this time. */
export type FileNotesAccess = {
    /** Each index root of the view, as the view gives it. */
    readonly indexRoots: readonly { readonly indexRootId: string; readonly protected: boolean }[];
    /** The output place of the analysis in the view, or `null` for a view with none. `folder` is a path as the project view gives it, `""` for the top. */
    readonly output: { readonly indexRootId: string; readonly folder: string } | null;
    /** `outputsProtected` of the analysis in the view. */
    readonly outputsProtected: boolean;
};

/**
 * Whether the index root `indexRootId` lists the output of the item row `item` again: a file at the folder and the path of
 * the output, with its shape, the version of its stored copy, and its size. The search has the same rule, as a set for all
 * files of a reach (`fileSearchStatement`): change the two together. The `OFFSET 0` keeps the planner from a hash of each
 * listed file, thus each test is one probe of the primary key. It does not bound how many rows the caller tests.
 */
function listedAgainSql(item: string, indexRootId: string, folder: string): string {
    return `EXISTS (SELECT FROM cortex_items f
                    WHERE f.owner_id = ${indexRootId} AND f.owner_kind = 'index_root'
                      AND f.path = CASE WHEN ${folder} = '' THEN ${item}.path ELSE ${folder} || '/' || ${item}.path END
                      AND f.shape = ${item}.shape AND f.version = ${item}.stored_version AND f.size_bytes = ${item}.size_bytes
                    OFFSET 0)`;
}

/**
 * The own note of each file of `paths` in an analysis, by path. A file with no own note has no entry, because the words
 * of its group do not say what the one file is.
 *
 * The rule of the search for a protected output also holds here. With `outputsProtected`, or with an `output` whose index
 * root is no open index root of `indexRoots`, no path has an entry. A file whose stored copy is in a protected index root
 * has no entry. A file whose stored copy is in an index root that `indexRoots` does not name has an entry only when the
 * index root of `output` lists it again. An index root that `indexRoots` names as protected and as open is protected.
 */
export function queryFileNotes(
    q: Querier,
    analysisId: string,
    paths: readonly string[],
    access: FileNotesAccess,
): ResultAsync<ReadonlyMap<string, FileNote>, DbError> {
    const { indexRoots, output, outputsProtected } = access;
    const protectedIndexRootIds = new Set(indexRoots.filter((indexRoot) => indexRoot.protected).map(({ indexRootId }) => indexRootId));
    const openIndexRootIds = new Set(indexRoots.map(({ indexRootId }) => indexRootId).filter((id) => !protectedIndexRootIds.has(id)));
    if (outputsProtected || (output !== null && !openIndexRootIds.has(output.indexRootId))) return okAsync(new Map());
    // With no output place, `$4` is NULL and no file of an index root matches it.
    return eachPage(paths, (page) =>
        tryQuery("fileNotes.queryFileNotes", async () => {
            const { rows } = await q.query({
                // `scope` completes the prefix of the primary key, thus the index condition reaches down to the path.
                // `ARRAY(...)` names no column of the note, thus it reads the items of the page one time. With no statistics,
                // a join of the two tables can read each output of the analysis for each path.
                text: `SELECT n.key AS path, n.title, n.words, n.kind, n.watch_out FROM cortex_file_notes n
                       WHERE n.owner_id = $1 AND n.owner_kind = 'analysis' AND n.scope = 'item' AND n.target = 'item'
                         AND n.key = ANY(ARRAY(
                             SELECT i.path FROM cortex_items i
                             WHERE i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.path = ANY($2::text[])
                               AND (i.stored_index_root_id IS NULL OR i.stored_index_root_id = ANY($3::text[])
                                    OR (i.stored_index_root_id <> ALL($6::text[]) AND ${listedAgainSql("i", "$4::text", "$5::text")}))))`,
                values: [analysisId, page, [...openIndexRootIds], output?.indexRootId ?? null, output?.folder ?? null, [...protectedIndexRootIds]],
            });
            return rows.map((row): [string, FileNote] => {
                const { path, title, words, kind, watch_out } = ItemNoteRowSchema.parse(row);
                const note: FileNote = { description: words, kind };
                if (title !== null) note.title = title;
                if (watch_out !== null) note.watchOut = watch_out;
                return [path, note];
            });
        }),
    ).map((pages) => new Map(pages.flat()));
}

/** The digest of each note of the profile of an owner that has an embedding, by its target and its key. */
export function queryEmbeddedDigests(q: Querier, owner: ItemOwner): ResultAsync<ReadonlyMap<string, string>, DbError> {
    // An analysis also holds the notes of its steps and its runs, which have no generation.
    const ofProfile = owner.kind === "analysis" ? "AND generation IS NOT NULL" : "";
    return tryQuery("fileNotes.queryEmbeddedDigests", async () => {
        const digests = new Map<string, string>();
        // No scope is empty, thus this pair sorts before each row.
        let after = { scope: "", key: "" };
        for (;;) {
            const { rows } = await q.query({
                text: `SELECT scope, key, text_digest FROM cortex_file_notes
                       WHERE owner_id = $1 AND owner_kind = $2 AND (scope, key) > ($3, $4)
                         AND embedding IS NOT NULL AND text_digest IS NOT NULL ${ofProfile}
                       ORDER BY scope, key LIMIT ${ITEM_PAGE_ROWS}`,
                values: [ownerIdOf(owner), owner.kind, after.scope, after.key],
            });
            const page = rows.map((row) => DigestRowSchema.parse(row));
            for (const { scope, key, text_digest } of page) digests.set(identityOf(scope, key), text_digest);
            const last = page.at(-1);
            if (page.length < ITEM_PAGE_ROWS || last === undefined) return digests;
            after = last;
        }
    });
}
