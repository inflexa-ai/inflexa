/**
 * The seam that turns a report reference into a concrete value, and the value model that it gives back.
 *
 * A reference is authored belief. A resolver reads the pinned evidence and gives the value that the
 * belief points at. The harness declares the seam here, thus a production realization can read storage,
 * and a fixture realization can read an in-memory snapshot. The two obey the same contract.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { Reference, RowBound, UnresolvedReference } from "../contracts/report-reference.js";
import type { ArtifactType } from "../schemas/artifact-manifest.js";
import { asFiniteNumber } from "./assert-rules.js";
import type { AgentSession, AuthContext, Identity } from "../auth/types.js";
import type { WorkspaceRead } from "../provenance/workspace-reads.js";

/**
 * One pinned artifact: its content hash, and its rows as plain cells.
 *
 * A cell is a string or a number, because a realization gives back whatever its store holds. A
 * text-backed artifact such as a CSV gives a numeric column as a string. Thus a realization is free to
 * skip a type inference pass, and resolution compares a numeral by its numeric value and never by its
 * JavaScript type.
 *
 * A real parser gives an empty cell back as an absent key, `undefined`, or `null`, and a row admits all
 * three. `snapshotRows` parses an entry's rows into the present cells that the resolution reads.
 *
 * `rows` is optional because an image is pinned by its hash alone and holds no cells. An empty array in
 * that position would say that the artifact holds zero rows, which is a different and false claim. The
 * pin never populates `rows`. `rows` serves the fixture realization only, and that realization resolves
 * from the snapshot itself. A production snapshot pins identity, and a value comes from a read of the
 * artifact.
 *
 * `fileType` states a role, and it does not state a data format. `inferArtifactType` in
 * `src/schemas/artifact-manifest.ts` gives each value that the ledger holds, and the values are
 * `figure`, `script`, `log`, `notebook`, and `output`. Thus the field can refuse a kind of reference, and
 * it can never confirm one. An `output` covers a table and an image alike.
 */
export type ArtifactSnapshot = {
    hash: string;
    fileType?: string | null;
    rows?: Array<Record<string, string | number | null | undefined>>;
};

/** One cell that a row of a snapshot may hold: a string or a number, or one of the empty-cell shapes. */
const CellSchema = z.union([z.string(), z.number()]).nullish();

/**
 * Put one own data property on a row.
 *
 * A plain assignment at the key `__proto__` reaches the prototype setter, thus the row loses a column
 * that the payload carries. The definition makes an own data property for each key.
 */
export function defineOwn(target: Record<string, string | number>, key: string, value: string | number): void {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
}

/**
 * Give back the present cells of a snapshot entry's rows, or an empty array for an entry with no rows.
 *
 * The structural tier and the fixture resolver both read this one parse. Thus the two tiers can never
 * disagree about the rows of one entry.
 *
 * A real parser gives an empty cell back as an absent key, `undefined`, or `null`; the parse admits each
 * and yields the present cells, so the reads below see one absence shape only. The `Err` channel carries
 * the account of a row that the artifact forbids: an entry of the rows list that is not a record, or a
 * cell that is neither a string nor a number. The caller refuses the reference through its own channel,
 * so a malformed row never throws out of resolution.
 */
export function snapshotRows(entry: ArtifactSnapshot | undefined): Result<Array<Record<string, string | number>>, string> {
    const rows = entry?.rows;
    if (rows === undefined) return ok([]);
    if (!Array.isArray(rows)) return err("the rows of the artifact are not a list");
    const list: unknown[] = rows;
    const parsed: Array<Record<string, string | number>> = [];
    for (const [index, row] of list.entries()) {
        if (row === null || typeof row !== "object" || Array.isArray(row)) {
            return err(`row ${index} of the artifact is not a record`);
        }
        const cells: Record<string, string | number> = {};
        for (const column of Object.keys(row)) {
            const cell: unknown = Reflect.get(row, column);
            const read = CellSchema.safeParse(cell);
            if (!read.success) {
                return err(`the cell ${column} of row ${index} is neither a string, a number, nor empty`);
            }
            if (read.data !== undefined && read.data !== null) {
                defineOwn(cells, column, read.data);
            }
        }
        parsed.push(cells);
    }
    return ok(parsed);
}

/**
 * One pinned citation record: the short citation of the paper, and the description that the synthesis
 * gave. The record is the bibliography of a citation key, and the key alone states the membership.
 */
export type CitationRecord = {
    citation: string;
    description?: string;
};

/** The pinned citation records, keyed by the citation key, for example `pmid:12345`. */
export type CitationRecords = Record<string, CitationRecord>;

/**
 * The name of each step of each run, by the run id and the step id. A stored snapshot can lack it, and a run with no plan
 * names no step.
 */
export type StepNames = Record<string, Record<string, string>>;

/**
 * The pinned evidence that a resolver reads. The `artifacts` map is keyed by the analysis-relative path,
 * the same path that an artifact reference names and the same path as that of its item. That path
 * is unique across the analysis, thus one map holds the artifacts of every run without a collision.
 * `citations` holds each known external id as an `idKind:id` string, for example `pmid:12345`.
 *
 * `citationRecords` carries the bibliography of a key that the synthesis described. The key list keeps the
 * membership role, thus a key with no record is a pinned citation and a stored pin with no map reads the
 * same as one that predates the map.
 */
export type ReportSnapshot = {
    artifacts: Record<string, ArtifactSnapshot>;
    citations?: string[];
    citationRecords?: CitationRecords;
    stepNames?: StepNames;
};

/**
 * The concrete value that a reference resolves to. A scalar comes from one artifact cell or one
 * derivation. A table comes from a whole-table artifact. A file echoes the pin of a whole-file artifact,
 * for example an image. A citation echo confirms that an external id is in the pinned evidence.
 *
 * A table carries `total` when a row bound cut the rows. The resolution is the one step that reads the
 * whole artifact, thus it is the one step that knows the count before the cut. A table with no bound
 * carries none, and the row count answers for it.
 */
export type ResolvedValue =
    | { type: "scalar"; value: string | number }
    | { type: "table"; rows: Array<Record<string, string | number>>; columns?: string[]; total?: number }
    | { type: "file"; path: string; hash: string }
    | { type: "citation"; id: string };

/**
 * The capability seam that resolves one reference against a snapshot.
 *
 * The method is async because a production realization reads storage. A synchronous signature would
 * force a local realization onto every host, thus the seam stays async even when a realization is
 * in-memory.
 *
 * The `Ok` channel carries the resolved value. The `Err` channel carries the `UnresolvedReference`,
 * which names the reason and the detail that a reference did not bind. The validator collects each such
 * `Err` into its report, thus a caller reads the reason as data and resolution never throws.
 *
 * `prepare` is an optional batch step that runs one time before the per-reference loop. A realization
 * that reads storage groups the references by artifact, reads each file one time, and fills a cache.
 * `resolve` then answers from the cache. The method is optional, thus a realization without it keeps the
 * per-reference behavior and the extension breaks no caller.
 */
export type ReferenceResolver = {
    resolve(reference: Reference, snapshot: ReportSnapshot): Promise<Result<ResolvedValue, UnresolvedReference>>;
    prepare?(references: readonly Reference[], snapshot: ReportSnapshot): Promise<void>;
};

/**
 * What binds one reference resolver: the analysis whose pinned artifacts it reads, and the identity and the auth of
 * the tool call that reads them. `session` is the session of the call: each read of the production resolver goes
 * through the access component of that session. A resolver serves one analysis, thus the report tools build one for
 * each call.
 */
export type ReportResolverScope = {
    readonly analysisId: string;
    readonly identity: Identity;
    readonly auth: AuthContext;
    readonly session: AgentSession;
    /**
     * Takes each file that the resolver opened for the call, with the digest of the whole file, also when an earlier call left its
     * content in a cache. The provenance log has only the files that come here.
     */
    readonly onRead: (read: WorkspaceRead) => void;
};

/**
 * Give back each name in `columns` that no row holds, in the order of `columns`.
 *
 * A table tolerates a ragged row, thus a column that only some rows hold is present. A column that no
 * row holds is a name that addresses nothing, and it is the difference between a sparse table and a
 * column that does not exist.
 *
 * A table with no rows gives back nothing. There is no evidence to contradict any name, and an empty
 * result table is a real scientific outcome that must not fail for the shape of its emptiness.
 */
export function columnsHeldByNoRow(rows: Array<Record<string, string | number>>, columns: readonly string[]): string[] {
    if (rows.length === 0) {
        return [];
    }
    // An agent authors a column name, thus the name is untrusted text. A row can be a plain object from a
    // `JSON.parse` of a stored snapshot, and `in` finds an inherited member such as `constructor`. The name
    // would then read as a column, and the read of the cell would give a function. The own-key test admits
    // a real column alone.
    return columns.filter((column) => !rows.some((row) => Object.hasOwn(row, column)));
}

/** The cell of one row under an own key, or `undefined` when the row holds no such column. */
function cellOf(row: Record<string, string | number>, column: string): string | number | undefined {
    return Object.hasOwn(row, column) ? row[column] : undefined;
}

/** One row of a bound, with the cell of the bound column and the number that the cell reads as. */
type RankedRow = {
    readonly row: Record<string, string | number>;
    readonly index: number;
    readonly cell: string | number | undefined;
    readonly value: number | undefined;
};

/**
 * The code-unit rank of the string form of two cells.
 *
 * The comparison never calls `localeCompare`, because the ICU of a host decides that order and the bounded
 * rows reach the bytes of the data asset. Thus one table gives one payload and one asset name on every
 * host.
 */
function rankText(left: string | number, right: string | number): number {
    const leftText = String(left);
    const rightText = String(right);
    if (leftText < rightText) return -1;
    if (leftText > rightText) return 1;
    return 0;
}

/** One row that holds a rank in the bound column. Its cell is present, and a numeric column parsed it. */
type RankableRow = RankedRow & { readonly cell: string | number };

/**
 * The row as a rankable row, or `undefined` for a row that holds no rank in the column. The bound keeps
 * such a row last in either direction.
 *
 * A row that the column does not reach carries no value to rank. In a numeric column a cell that reads as
 * no number carries none either: a sentinel such as `NA` is the absence of a measurement, and a rank for it
 * against a real value would be invented. Thus a descending bound of the top 20 rows gives 20 measurements,
 * and never 20 sentinels.
 */
function asRankable(entry: RankedRow, numeric: boolean): RankableRow | undefined {
    const { cell } = entry;
    if (cell === undefined || (numeric && entry.value === undefined)) return undefined;
    return { ...entry, cell };
}

/**
 * The rank of two rows that both hold one. A numeric column compares the parsed numbers, and a column
 * where nothing parses compares the code-unit order of the text.
 */
function rankRankable(left: RankableRow, right: RankableRow, numeric: boolean): number {
    if (numeric && left.value !== undefined && right.value !== undefined) {
        return left.value - right.value;
    }
    return rankText(left.cell, right.cell);
}

/**
 * Apply a row bound to a table: rank the rows by the bound column, and keep the first `count` of them.
 *
 * The kind of the column decides one time, over the whole column, and never for one pair. A column is
 * numeric when one cell of it reads as a finite number. A text-backed artifact holds every cell as a
 * string, thus the parse is what tells a measurement from a label, and a code-unit order would put `"10"`
 * between `"1"` and `"2"`. A column where nothing parses ranks by the code-unit order of its text.
 *
 * The sort is stable by construction. The walk carries the source index of each row and it breaks a tie on
 * that index, thus two rows of equal rank keep the order of the file and two runs over one table give one
 * result. `Array.prototype.sort` is specified as stable in the current language, and the explicit tiebreak
 * states the property at the site that depends on it.
 *
 * The bound reads the rows as they arrive. A caller that projects onto a column subset projects after the
 * bound, thus a bound over a column that the subset leaves out still ranks the rows.
 */
export function applyRowBound(rows: Array<Record<string, string | number>>, bound: RowBound): Array<Record<string, string | number>> {
    const descending = (bound.order ?? "desc") === "desc";
    const ranked: RankedRow[] = rows.map((row, index) => {
        const cell = cellOf(row, bound.column);
        return { row, index, cell, value: cell === undefined ? undefined : asFiniteNumber(cell) };
    });
    const numeric = ranked.some((entry) => entry.value !== undefined);

    // A row with no rank stays behind every ranked row, and the direction never lifts it. The two lists
    // keep their source order, thus the tail is as stable as the head.
    const rankable: RankableRow[] = [];
    const unrankable: RankedRow[] = [];
    for (const entry of ranked) {
        const kept = asRankable(entry, numeric);
        if (kept === undefined) unrankable.push(entry);
        else rankable.push(kept);
    }

    const sorted = [...rankable].sort((left, right) => {
        const rank = rankRankable(left, right, numeric);
        return rank === 0 ? left.index - right.index : descending ? -rank : rank;
    });
    return [...sorted, ...unrankable].slice(0, bound.count).map((entry) => entry.row);
}

/**
 * The file type of an entry that holds no cell for a reference to address.
 *
 * The `satisfies` clause ties each literal to a member of `ArtifactType`. A renamed member of
 * `ArtifactType` becomes a compile error here. A new member passes with no error, because the rule
 * refuses a kind and never confirms one.
 */
const FILE_TYPES_WITH_NO_CELL: ReadonlySet<string> = new Set(["figure", "script", "log", "notebook"] satisfies readonly ArtifactType[]);

/**
 * Give back `true` for a file type that holds no cell for a reference to address.
 *
 * The file type states a role, and it does not state a data format. Thus the rule runs one way only. It
 * refuses a kind, and it never confirms one. An `output` gives back `false`, because it covers a table and
 * an image alike. Only a read of the artifact settles which one it is. An absent file type gives back
 * `false` for the same reason.
 *
 * The structural tier and a resolver both read this one predicate. Thus the two tiers can never disagree
 * about one reference.
 */
export function fileTypeHoldsNoCell(fileType: string | null | undefined): boolean {
    return fileType !== undefined && fileType !== null && FILE_TYPES_WITH_NO_CELL.has(fileType);
}

/**
 * Give back the snapshot entry at `path`, or `undefined` when the map holds no such own key.
 *
 * An agent authors a report reference, thus the path is untrusted text. The `artifacts` map can be a
 * plain object: a fixture literal, or a `JSON.parse` of a stored snapshot. A bracket lookup on a plain
 * object with a path such as `constructor` finds an inherited member. Then the refusal reads
 * `hash-mismatch`, but the true answer is `artifact-missing`. The `Object.hasOwn` guard admits an own
 * key only, thus an inherited member reads as absent.
 *
 * The structural tier and the fixture resolver both read this one lookup. Thus the two tiers can never
 * disagree about membership.
 */
export function snapshotEntry(snapshot: ReportSnapshot, path: string): ArtifactSnapshot | undefined {
    return Object.hasOwn(snapshot.artifacts, path) ? snapshot.artifacts[path] : undefined;
}

/**
 * Give back the citation record at `key`, or `undefined` when the map holds no such own key.
 *
 * An agent authors the citation key of a block, thus the key is untrusted text. The map can be a plain
 * object from a `JSON.parse` of a stored snapshot, and a bracket lookup with a key such as `constructor`
 * finds an inherited member. The `Object.hasOwn` guard admits an own key only, thus an inherited member
 * reads as absent.
 *
 * The card and the appendix both read this one lookup. Thus the two surfaces can never disagree about the
 * bibliography of one key.
 */
export function citationRecordOf(records: CitationRecords | undefined, key: string): CitationRecord | undefined {
    return records !== undefined && Object.hasOwn(records, key) ? records[key] : undefined;
}
