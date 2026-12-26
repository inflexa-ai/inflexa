/**
 * The records follow the keys of the files (file-key spec). A look at an index root finds a known key at another path of
 * it, or a key with previous keys, and {@link followFileKeys} then changes the items, the notes, the download rows, the
 * files of the findings, the regions, and the open tabs.
 *
 * The whole look is one transaction of set statements, thus a look that stops changes nothing, and the count of the
 * statements grows only with the pages of the keys and of the states of the workbenches. Two files can change places,
 * thus each table changes at one time: a row whose path another row takes first gets a path that no file has.
 *
 * The caller runs this before it writes the items of the listing. A listing deletes each item that it does not hold,
 * and the note goes with the item. The function also reads an index root whose listing the caller wrote first.
 *
 * A second call with the same moves changes nothing, because a move counts only while its key is at its old path.
 *
 * A look at an index root with no profile row changes nothing, because a removal deleted the records of the root.
 */

import { randomUUID } from "node:crypto";

import { okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { isUnknownArray } from "../lib/unknown-array.js";
import { parseUnknownRecord } from "../lib/unknown-containers.js";
import { MAX_EVIDENCE_PATH_BYTES } from "../schemas/run-synthesis.js";
import { LEDGER_LOCK_SPACE } from "./downloads.js";
import { isFileKey, isItemPath, ROOT_SHARE } from "./items.js";
import { MAX_WORKBENCH_STATE_BYTES } from "./workbench-states.js";

/** What a look found. Each path is below its root. */
export type FileMoves = {
    readonly indexRootId: string;
    /** A known key at another path of the index root. Each key, each `from`, and each `to` one time. */
    readonly moved: readonly { readonly fileKey: string; readonly from: string; readonly to: string }[];
    /**
     * A file of the index root whose key changed with its moves, with the newest previous key first. Each file is here or
     * in `moved`. Each `to` one time, and each previous key one time over all files.
     */
    readonly rekeyed: readonly { readonly previousKeys: readonly string[]; readonly fileKey: string; readonly to: string }[];
    /** The folders of the known analyses in the index root, `''` for the top. */
    readonly places: readonly { readonly analysisId: string; readonly folder: string }[];
};

/**
 * One key of the look. `from_path` is `null` for a previous key, whose items are found by the key. `to_path` is `null`
 * for a path that no item can hold, and the rows of the file then go. A file with previous keys has one row for each,
 * with `age` 0 for the newest, thus `new_key` and `to_path` name more than one row. A join that must give one row for
 * each file takes `age = 0`.
 */
type LookKey = {
    readonly oldKey: string;
    readonly newKey: string;
    readonly fromPath: string | null;
    readonly toPath: string | null;
    readonly age: number;
};

/** The keys that one message sends. A look can have a great many of them. */
const KEY_PAGE_ROWS = 10_000;

/** The states that one page reads. A state has at most 256 KiB, thus a page holds at most 25 MiB. */
const STATE_PAGE_ROWS = 100;

function lookKeysOf({ moved, rekeyed }: FileMoves): LookKey[] {
    const toPathOf = (to: string): string | null => (isItemPath(to) ? to : null);
    return [
        ...moved
            .filter((move) => isFileKey(move.fileKey) && isItemPath(move.from))
            .map((move) => ({ oldKey: move.fileKey, newKey: move.fileKey, fromPath: move.from, toPath: toPathOf(move.to), age: 0 })),
        ...rekeyed
            .filter((file) => isFileKey(file.fileKey))
            .flatMap(({ previousKeys, fileKey, to }) =>
                previousKeys
                    .filter((key) => isFileKey(key) && key !== fileKey)
                    .map((key, age) => ({ oldKey: key, newKey: fileKey, fromPath: null, toPath: toPathOf(to), age })),
            ),
    ];
}

/** Run one statement of the look, and give its rows. */
function run<Row>(client: TransactionQuerier, step: string, text: string, values: unknown[] = []): ResultAsync<Row[], DbError> {
    return tryMutation(`fileMoves.${step}`, async () => (await client.query<Row & Record<string, unknown>>({ text, values })).rows);
}

type Statement = readonly [step: string, text: string, values?: unknown[]];

/** Run the statements in order, and stop at the first error. */
function runAll(client: TransactionQuerier, statements: readonly Statement[]): ResultAsync<void, DbError> {
    return statements.reduce<ResultAsync<void, DbError>>(
        (done, [step, text, values]) => done.andThen(() => run(client, step, text, values).map(() => undefined)),
        okAsync(undefined),
    );
}

/**
 * The statements that find what the look changes. They write only temporary tables, thus each one reads the records as
 * they were before the look. `$1` of most of them is the index root.
 */
function findStatements({ indexRootId, places }: FileMoves, keys: readonly LookKey[]): Statement[] {
    const analyses = places.map((place) => place.analysisId);
    const folders = places.map((place) => place.folder);
    const pages = Array.from({ length: Math.ceil(keys.length / KEY_PAGE_ROWS) }, (_, at) => keys.slice(at * KEY_PAGE_ROWS, (at + 1) * KEY_PAGE_ROWS));
    return [
        // The deferred check lets an item and its note get another path one after the other.
        ["defer", "SET CONSTRAINTS cortex_file_notes_item_fkey DEFERRED"],
        // The lock of the download ledger of the root. It also makes the looks of one root run one at a time.
        ["lock", "SELECT pg_advisory_xact_lock($1, hashtext($2))", [LEDGER_LOCK_SPACE, indexRootId]],
        [
            "keys",
            `CREATE TEMP TABLE look_keys (old_key TEXT PRIMARY KEY, new_key TEXT NOT NULL, from_path TEXT COLLATE "C" UNIQUE,
                 to_path TEXT COLLATE "C", at TEXT COLLATE "C",
                 age INTEGER NOT NULL CHECK (age >= 0 AND (age = 0 OR from_path IS NULL))) ON COMMIT DROP`,
        ],
        ...pages.map((page): Statement => [
            "keys.fill",
            `INSERT INTO look_keys (old_key, new_key, from_path, to_path, at, age)
             SELECT k.old_key, k.new_key, k.from_path, k.to_path, k.from_path, k.age
             FROM unnest($1::text[], $2::text[], $3::text[], $4::text[], $5::int[]) AS k(old_key, new_key, from_path, to_path, age)`,
            [
                page.map((key) => key.oldKey),
                page.map((key) => key.newKey),
                page.map((key) => key.fromPath),
                page.map((key) => key.toPath),
                page.map((key) => key.age),
            ],
        ]),
        // One file for each new key and for each new path, else the result depends on the order of the rows.
        ["keys.oneKey", "CREATE UNIQUE INDEX ON look_keys (new_key) WHERE age = 0"],
        ["keys.onePath", "CREATE UNIQUE INDEX ON look_keys (to_path) WHERE age = 0"],
        ["keys.analyze", "ANALYZE look_keys"],
        // A row of `look_items` goes to `new_path`, or goes for a `NULL` one. `at` is its path during the look.
        [
            "items",
            `CREATE TEMP TABLE look_items (owner_kind TEXT NOT NULL, owner_id TEXT NOT NULL, path TEXT COLLATE "C" NOT NULL, new_owner TEXT NOT NULL,
                 new_path TEXT COLLATE "C", new_key TEXT NOT NULL, note_to TEXT COLLATE "C", at TEXT COLLATE "C" NOT NULL,
                 PRIMARY KEY (owner_kind, owner_id, path)) ON COMMIT DROP`,
        ],
        [
            "items.moved",
            `INSERT INTO look_items (owner_kind, owner_id, path, new_owner, new_path, new_key, at)
             SELECT 'index_root', $1, i.path, $1, k.to_path, k.new_key, i.path
             FROM look_keys k
             JOIN cortex_items i ON i.owner_id = $1 AND i.owner_kind = 'index_root' AND i.path = k.from_path AND i.file_id = k.old_key`,
            [indexRootId],
        ],
        // The outputs with a key of the look. `new_path` is `NULL` for one that the file leaves.
        [
            "outputs",
            `CREATE TEMP TABLE look_outputs ON COMMIT DROP AS
             SELECT DISTINCT ON (o.owner_id, o.path) o.owner_id AS analysis_id, o.path, k.old_key, k.new_key, k.to_path,
                    k.from_path IS NULL AS rekeyed, k.age,
                    CASE WHEN p.folder = '' THEN k.to_path ELSE substr(k.to_path, length(p.folder) + 2) END AS new_path
             FROM look_keys k
             JOIN cortex_items o ON o.file_id = k.old_key AND o.owner_kind = 'analysis' AND o.origin <> 'listed'
             LEFT JOIN unnest($1::text[], $2::text[]) AS p(analysis_id, folder)
               ON p.analysis_id = o.owner_id AND k.to_path IS NOT NULL AND (p.folder = '' OR starts_with(k.to_path, p.folder || '/'))
             ORDER BY o.owner_id, o.path, length(p.folder)`,
            [analyses, folders],
        ],
        // A move whose key is at its old path in no record is from a look that another one already applied.
        [
            "keys.stale",
            `DELETE FROM look_keys k
             WHERE k.from_path IS NOT NULL
               AND NOT EXISTS (SELECT FROM look_items m WHERE m.path = k.from_path)
               AND NOT EXISTS (
                   SELECT FROM look_outputs o
                   JOIN unnest($1::text[], $2::text[]) AS p(analysis_id, folder) ON p.analysis_id = o.analysis_id
                   WHERE o.old_key = k.old_key AND k.from_path = CASE WHEN p.folder = '' THEN o.path ELSE p.folder || '/' || o.path END)`,
            [analyses, folders],
        ],
        ["outputs.stale", "DELETE FROM look_outputs o WHERE NOT EXISTS (SELECT FROM look_keys k WHERE k.old_key = o.old_key)"],
        ["outputs.analyze", "ANALYZE look_outputs"],
        // The items of each file with previous keys: those with a previous key in each index root, and the item at `to` when
        // it can be the same file. `age` is -1 for an item at `to` with the new key or no key, thus its note wins first.
        // The first of the items with a note gives the note, the newest key first, and for one key the item at `to`. When
        // the item at `to` is there, it stays and gets that note. Else the first of the items moves to `to`. The others go.
        [
            "items.rekeyed",
            `WITH at_to AS (
                 SELECT f.new_key, t.path, CASE WHEN p.old_key IS NULL THEN -1 ELSE p.age END AS age
                 FROM look_keys f
                 JOIN cortex_items t ON t.owner_id = $1 AND t.owner_kind = 'index_root' AND t.path = f.to_path
                 LEFT JOIN look_keys p ON p.old_key = t.file_id AND p.new_key = f.new_key AND p.from_path IS NULL
                 WHERE f.from_path IS NULL AND f.age = 0 AND (t.file_id IS NULL OR t.file_id = f.new_key OR p.old_key IS NOT NULL)
             ), candidates AS (
                 SELECT i.owner_id, i.path, k.new_key, k.to_path, k.age, false AS is_at_to
                 FROM look_keys k
                 JOIN cortex_items i ON i.file_id = k.old_key AND i.owner_kind = 'index_root' AND (i.owner_id, i.path) IS DISTINCT FROM ($1, k.to_path)
                 WHERE k.from_path IS NULL
                 UNION ALL
                 SELECT $1, path, new_key, path, age, true FROM at_to
             ), ranked AS (
                 SELECT c.*, n.key IS NOT NULL AS has_note, bool_or(c.is_at_to) OVER (PARTITION BY c.new_key) AS stays,
                        row_number() OVER (PARTITION BY c.new_key ORDER BY n.key IS NULL, c.age, c.is_at_to DESC, c.owner_id, c.path) AS rank
                 FROM candidates c
                 LEFT JOIN cortex_file_notes n ON n.owner_id = c.owner_id AND n.owner_kind = 'index_root' AND n.scope = 'item' AND n.key = c.path
             )
             INSERT INTO look_items (owner_kind, owner_id, path, new_owner, new_path, new_key, note_to, at)
             SELECT 'index_root', owner_id, path, $1, CASE WHEN NOT stays AND rank = 1 THEN to_path END, new_key,
                    CASE WHEN stays AND rank = 1 AND has_note THEN to_path END, path
             FROM ranked WHERE NOT is_at_to`,
            [indexRootId],
        ],
        // The paths as a finding or a tab names them. A path with no `analysis_id` means the same file to each analysis.
        ["paths", "CREATE TEMP TABLE look_paths (analysis_id TEXT, old_path TEXT NOT NULL, new_path TEXT NOT NULL) ON COMMIT DROP"],
        [
            "paths.fill",
            `INSERT INTO look_paths (analysis_id, old_path, new_path)
             SELECT p.analysis_id, p.old_path, p.new_path FROM (
                 SELECT NULL AS analysis_id, '/project/' || $1 || '/' || k.from_path AS old_path, '/project/' || $1 || '/' || k.to_path AS new_path
                 FROM look_keys k WHERE k.from_path IS NOT NULL
                 UNION ALL
                 SELECT NULL, '/project/' || m.owner_id || '/' || m.path, '/project/' || $1 || '/' || k.to_path
                 FROM look_items m JOIN look_keys k ON k.new_key = m.new_key AND k.from_path IS NULL AND k.age = 0
                 WHERE m.owner_kind = 'index_root'
                 UNION ALL
                 SELECT o.analysis_id, o.path, COALESCE(o.new_path, '/project/' || $1 || '/' || o.to_path) FROM look_outputs o
                 UNION ALL
                 SELECT NULL, '/' || o.analysis_id || '/' || o.path,
                        COALESCE('/' || o.analysis_id || '/' || o.new_path, '/project/' || $1 || '/' || o.to_path)
                 FROM look_outputs o
             ) AS p
             WHERE p.new_path <> p.old_path`,
            [indexRootId],
        ],
        ["paths.analyze", "ANALYZE look_paths"],
        // One record of a file in an analysis moves to the new path. A record of a file that left stays. A record with a
        // previous key that is at the new path stays there, else the record of the newest previous key moves. For a file
        // with previous keys, no record moves onto one at the new path with the new key or no key.
        [
            "items.outputs",
            `INSERT INTO look_items (owner_kind, owner_id, path, new_owner, new_path, new_key, at)
             SELECT 'analysis', analysis_id, path, analysis_id, new_path, new_key, path
             FROM (
                 SELECT DISTINCT ON (analysis_id, new_path) analysis_id, path, new_path, new_key, rekeyed
                 FROM look_outputs WHERE rekeyed OR new_path <> path
                 ORDER BY analysis_id, new_path, new_path <> path, age, path
             ) AS o
             WHERE new_path <> path
               AND NOT (rekeyed AND EXISTS (
                   SELECT FROM cortex_items t
                   WHERE t.owner_id = o.analysis_id AND t.owner_kind = 'analysis' AND t.path = o.new_path AND t.origin <> 'listed'
                     AND (t.file_id IS NULL OR t.file_id = o.new_key)))`,
        ],
        ["items.analyze", "ANALYZE look_items"],
    ];
}

/** The statements that change the items, the notes, the download rows, the findings, and the regions. */
function changeStatements({ indexRootId }: FileMoves): Statement[] {
    // A path that no file has: no host lists a folder of this name.
    const aside = `.follow-${randomUUID()}/`;
    return [
        // An item that stays gets the note of another item of its file, thus its own note goes. The look does not lock the
        // index root of that item, thus the lock of its note keeps a delete out until the commit.
        [
            "notes.replaced",
            `WITH donor AS (
                 SELECT m.note_to FROM look_items m
                 JOIN cortex_file_notes n ON n.owner_id = m.owner_id AND n.owner_kind = 'index_root' AND n.scope = 'item' AND n.key = m.path
                 WHERE m.note_to IS NOT NULL
                 ORDER BY n.owner_id, n.key
                 FOR UPDATE OF n
             )
             DELETE FROM cortex_file_notes t USING donor d
             WHERE t.owner_id = $1 AND t.owner_kind = 'index_root' AND t.scope = 'item' AND t.key = d.note_to`,
            [indexRootId],
        ],
        [
            "notes.give",
            `UPDATE cortex_file_notes t SET owner_id = $1, key = m.note_to
             FROM look_items m
             WHERE m.note_to IS NOT NULL AND t.owner_id = m.owner_id AND t.owner_kind = 'index_root' AND t.scope = 'item' AND t.key = m.path`,
            [indexRootId],
        ],
        // The note of an item goes with it, by cascade.
        [
            "items.drop",
            `DELETE FROM cortex_items i USING look_items m
             WHERE m.new_path IS NULL AND i.owner_id = m.owner_id AND i.owner_kind = m.owner_kind AND i.path = m.path`,
        ],
        // An old item at a new path goes: another file was there. A source is not an old item, because it moves away.
        [
            "items.replaced",
            `DELETE FROM cortex_items i USING look_keys k
             WHERE i.owner_id = $1 AND i.owner_kind = 'index_root' AND i.path = k.to_path AND k.age = 0
               AND NOT EXISTS (SELECT FROM look_items s WHERE s.owner_kind = 'index_root' AND s.owner_id = i.owner_id AND s.path = i.path)
               AND (EXISTS (SELECT FROM look_items s WHERE s.owner_kind = 'index_root' AND s.new_owner = $1 AND s.new_path = k.to_path)
                    OR (i.file_id IS DISTINCT FROM k.new_key AND NOT (k.from_path IS NULL AND (i.file_id IS NULL
                        OR EXISTS (SELECT FROM look_keys p WHERE p.old_key = i.file_id AND p.new_key = k.new_key AND p.from_path IS NULL)))))`,
            [indexRootId],
        ],
        [
            "items.replacedOutputs",
            `DELETE FROM cortex_items i USING look_items m
             WHERE m.owner_kind = 'analysis' AND i.owner_id = m.new_owner AND i.owner_kind = 'analysis' AND i.path = m.new_path
               AND NOT EXISTS (SELECT FROM look_items s WHERE s.owner_kind = 'analysis' AND s.owner_id = i.owner_id AND s.path = i.path)`,
        ],
        [
            "items.keep",
            `UPDATE cortex_items i SET file_id = k.new_key FROM look_keys k
             WHERE k.from_path IS NULL AND i.owner_id = $1 AND i.owner_kind = 'index_root' AND i.path = k.to_path
               AND (i.file_id = k.old_key OR (i.file_id IS NULL AND k.age = 0))`,
            [indexRootId],
        ],
        // A row whose path another row takes goes aside first, thus no two rows ever have one path.
        [
            "items.aside",
            `UPDATE look_items m SET at = $1 || md5(m.owner_id || '/' || m.path)
             WHERE m.new_path IS NOT NULL AND EXISTS (
                 SELECT FROM look_items s WHERE s.owner_kind = m.owner_kind AND s.new_owner = m.owner_id AND s.new_path = m.path)`,
            [aside],
        ],
        [
            "items.park",
            `UPDATE cortex_items i SET path = m.at FROM look_items m
             WHERE m.at <> m.path AND i.owner_id = m.owner_id AND i.owner_kind = m.owner_kind AND i.path = m.path`,
        ],
        [
            "notes.park",
            `UPDATE cortex_file_notes t SET key = m.at FROM look_items m
             WHERE m.at <> m.path AND t.owner_id = m.owner_id AND t.owner_kind = m.owner_kind AND t.scope = 'item' AND t.key = m.path`,
        ],
        [
            "items.move",
            `UPDATE cortex_items i SET owner_id = m.new_owner, path = m.new_path, file_id = m.new_key FROM look_items m
             WHERE m.new_path IS NOT NULL AND i.owner_id = m.owner_id AND i.owner_kind = m.owner_kind AND i.path = m.at`,
        ],
        [
            "notes.move",
            `UPDATE cortex_file_notes t SET owner_id = m.new_owner, key = m.new_path FROM look_items m
             WHERE m.new_path IS NOT NULL AND t.owner_id = m.owner_id AND t.owner_kind = m.owner_kind AND t.scope = 'item' AND t.key = m.at`,
        ],
        // An output that stays also gets the new key.
        [
            "items.rekeyOutputs",
            `UPDATE cortex_items i SET file_id = k.new_key FROM look_keys k
             WHERE k.from_path IS NULL AND i.file_id = k.old_key AND i.owner_kind = 'analysis' AND i.origin <> 'listed'`,
        ],
        [
            "downloads.drop",
            `DELETE FROM cortex_downloads d USING look_keys k
             WHERE d.index_root_id = $1
               AND ((d.path = k.from_path AND k.to_path IS NULL)
                    OR (d.path = k.to_path AND k.from_path IS NOT NULL AND NOT EXISTS (SELECT FROM look_keys s WHERE s.from_path = d.path)))`,
            [indexRootId],
        ],
        [
            "downloads.aside",
            `UPDATE look_keys k SET at = $1 || md5(k.from_path)
             WHERE k.from_path IS NOT NULL AND EXISTS (SELECT FROM look_keys s WHERE s.from_path IS NOT NULL AND s.to_path = k.from_path)`,
            [aside],
        ],
        [
            "downloads.park",
            "UPDATE cortex_downloads d SET path = k.at FROM look_keys k WHERE k.at <> k.from_path AND d.index_root_id = $1 AND d.path = k.from_path",
            [indexRootId],
        ],
        // A request for one file has the path of that file, thus it follows too.
        [
            "downloads.move",
            `UPDATE cortex_downloads d SET path = k.to_path, request_path = CASE WHEN d.request_path = k.from_path THEN k.to_path ELSE d.request_path END
             FROM look_keys k WHERE k.to_path IS NOT NULL AND d.index_root_id = $1 AND d.path = k.at`,
            [indexRootId],
        ],
        // Two links can change places, and the key of a link is not deferrable, thus each one goes out and comes back. The
        // order makes the delete end before the first insert. A link whose new target its entry has already does not come back.
        [
            "links",
            `WITH gone AS (
                 DELETE FROM cortex_memory_links l USING look_paths p
                 WHERE l.relation IN ('file', 'deliverable') AND l.target = p.old_path AND (p.analysis_id IS NULL OR p.analysis_id = l.analysis_id)
                   AND octet_length(p.new_path) <= $1
                 RETURNING l.id, l.analysis_id, l.source_id, l.relation, p.new_path AS target
             )
             INSERT INTO cortex_memory_links (id, analysis_id, source_id, relation, target) OVERRIDING SYSTEM VALUE
             SELECT id, analysis_id, source_id, relation, target FROM gone ORDER BY id
             ON CONFLICT (analysis_id, source_id, relation, target) DO NOTHING`,
            [MAX_EVIDENCE_PATH_BYTES],
        ],
        ["regions", "UPDATE cortex_file_regions r SET file_key = k.new_key FROM look_keys k WHERE k.from_path IS NULL AND r.file_key = k.old_key"],
    ];
}

/** The new path of each old one, for the states of one look. */
type Renames = {
    /** The paths that start with `/`, which name one file in each analysis. */
    readonly everywhere: ReadonlyMap<string, string>;
    readonly ofAnalysis: ReadonlyMap<string, ReadonlyMap<string, string>>;
};

function renamesOf(rows: readonly { analysis_id: string | null; old_path: string; new_path: string }[]): Renames {
    const everywhere = new Map<string, string>();
    const ofAnalysis = new Map<string, Map<string, string>>();
    for (const row of rows) {
        if (row.analysis_id === null) {
            everywhere.set(row.old_path, row.new_path);
            continue;
        }
        const own = ofAnalysis.get(row.analysis_id) ?? new Map<string, string>();
        ofAnalysis.set(row.analysis_id, own.set(row.old_path, row.new_path));
    }
    return { everywhere, ofAnalysis };
}

/** The value with each text and each key that `rename` knows changed. Gives the value itself when nothing changed. */
function renameTexts(value: unknown, rename: (text: string) => string | undefined): unknown {
    if (typeof value === "string") return rename(value) ?? value;
    if (isUnknownArray(value)) {
        const items = value.map((item) => renameTexts(item, rename));
        return items.some((item, at) => item !== value[at]) ? items : value;
    }
    const record = parseUnknownRecord(value);
    if (record === undefined) return value;
    const entries = Object.entries(record).map(([key, inner]) => ({ key, inner, newKey: rename(key) ?? key, newInner: renameTexts(inner, rename) }));
    if (entries.every((entry) => entry.key === entry.newKey && entry.inner === entry.newInner)) return value;
    // A key of the state that is the new path of another one is the key of a file that is gone.
    const taken = new Set(entries.filter((entry) => entry.key !== entry.newKey).map((entry) => entry.newKey));
    return Object.fromEntries(entries.filter((entry) => entry.key !== entry.newKey || !taken.has(entry.key)).map((entry) => [entry.newKey, entry.newInner]));
}

function escapeRegex(text: string): string {
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the pattern goes to Postgres, and no builtin escapes one.
    return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** The most paths that the pattern of the states names one by one. Above it, the pattern names only their roots. */
const PATTERN_PATHS = 100;

/**
 * A pattern of the text of a state that can hold one of the paths, or `null` when no path starts with `/`. A small look
 * names each path, thus it reads only the states that hold one, and not each state that names the same index root.
 */
function patternOf(everywhere: ReadonlyMap<string, string>): string | null {
    const paths = [...everywhere.keys()];
    if (paths.length === 0) return null;
    // The column holds the JSON text, thus a path with a quote stands there with its escape.
    if (paths.length <= PATTERN_PATHS) return `"(${paths.map((path) => escapeRegex(JSON.stringify(path).slice(1, -1))).join("|")})"`;
    // A path of an index root is `/project/{indexRootId}/...`, and a path of an analysis is `/{analysisId}/...`.
    const roots = new Set(
        paths.map((path) => {
            const [, first = "", second = ""] = path.split("/");
            return first === "project" ? `${first}/${second}` : first;
        }),
    );
    return `"/(${[...roots].map(escapeRegex).join("|")})/`;
}

type StateRow = { analysis_id: string; user_id: string; state: unknown };

/** Change the paths in the states of the workbenches, one page at a time. */
function renameInStates(client: TransactionQuerier, renames: Renames): ResultAsync<void, DbError> {
    const analyses = [...renames.ofAnalysis.keys()];
    const pattern = patternOf(renames.everywhere);
    const page = (after: readonly [string, string]): ResultAsync<void, DbError> =>
        tryQuery("fileMoves.states.read", async () => {
            // The lock makes a write of a person wait for the commit, and its revision is then stale.
            const { rows } = await client.query<StateRow>({
                text: `SELECT analysis_id, user_id, state FROM cortex_workbench_states
                       WHERE (analysis_id, user_id) > ($1, $2) AND (analysis_id = ANY($3::text[]) OR state::text ~ $4)
                       ORDER BY analysis_id, user_id LIMIT $5
                       FOR NO KEY UPDATE`,
                values: [...after, analyses, pattern, STATE_PAGE_ROWS],
            });
            return rows;
        }).andThen((rows) => {
            const changed = rows.flatMap((row) => {
                const own = renames.ofAnalysis.get(row.analysis_id);
                const state = renameTexts(row.state, (text) => renames.everywhere.get(text) ?? own?.get(text));
                if (state === row.state) return [];
                const text = JSON.stringify(state);
                // The store refuses the next write of a window whose state is past the limit, thus such a state stays.
                return Buffer.byteLength(text) > MAX_WORKBENCH_STATE_BYTES ? [] : [{ analysisId: row.analysis_id, userId: row.user_id, state: text }];
            });
            const written =
                changed.length === 0
                    ? okAsync(undefined)
                    : run(
                          client,
                          "states.write",
                          `UPDATE cortex_workbench_states w SET state = r.state::json, revision = w.revision + 1, updated_at = clock_timestamp()
                           FROM unnest($1::text[], $2::text[], $3::text[]) AS r(analysis_id, user_id, state)
                           WHERE w.analysis_id = r.analysis_id AND w.user_id = r.user_id`,
                          [changed.map((row) => row.analysisId), changed.map((row) => row.userId), changed.map((row) => row.state)],
                      ).map(() => undefined);
            const last = rows.at(-1);
            return written.andThen(() => (last === undefined || rows.length < STATE_PAGE_ROWS ? okAsync(undefined) : page([last.analysis_id, last.user_id])));
        });
    // No analysis id is empty, thus this pair sorts before each row.
    return page(["", ""]);
}

/** Make the records follow what a look found, in one transaction. */
export function followFileKeys(pool: Connectable, look: FileMoves): ResultAsync<void, DbError> {
    const keys = lookKeysOf(look);
    if (keys.length === 0) return okAsync(undefined);
    const follow = (client: TransactionQuerier): ResultAsync<void, DbError> =>
        runAll(client, [...findStatements(look, keys), ...changeStatements(look)])
            .andThen(() =>
                run<{ analysis_id: string | null; old_path: string; new_path: string }>(
                    client,
                    "paths.read",
                    "SELECT analysis_id, old_path, new_path FROM look_paths",
                ),
            )
            .andThen((rows) => (rows.length === 0 ? okAsync(undefined) : renameInStates(client, renamesOf(rows))));
    // The lock of the profile row is before each other lock: a removal takes it first, and then the rows of the root.
    return withTransaction(pool, "fileMoves.follow", (client) =>
        run(client, "root", ROOT_SHARE, [look.indexRootId]).andThen((root) => (root.length === 0 ? okAsync(undefined) : follow(client))),
    );
}
