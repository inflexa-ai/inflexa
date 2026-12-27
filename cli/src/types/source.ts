import type { ID } from "@/lib/types";
import type { ProjectId } from "./project";

export type SourceId = ID;

export type SourceItemId = ID;

/**
 * The kinds of a source. This change writes only `local`: the Local files source of a project. SQLite holds no `CHECK`
 * list of the value set, because a `CHECK` changes only with a rebuild of `sources`, which deletes each item by the cascade.
 */
export const SOURCE_KINDS = ["local"] as const;

/** A kind of {@link SOURCE_KINDS}. */
export type SourceKind = (typeof SOURCE_KINDS)[number];

/** The name that a person sees for each kind. It is a constant of the kind, not a column, because a stored copy of a fixed value can disagree with it. */
export const SOURCE_KIND_NAMES: Record<SourceKind, string> = { local: "Local files" };

/**
 * The files and folders that a project mounts for its analyses, of one kind. A project has at most one source of each
 * kind, and it goes with the project. A source has no path: its paths belong to its items.
 */
export type Source = {
    /** Primary key. Never `project`. */
    id: SourceId;
    createdAt: number;
    /** The time of the last add of an item. */
    updatedAt: number;

    kind: SourceKind;

    projectId: ProjectId;
};

/** The state of the staged copy of a source, which the passes write. A source with no pass has no state. */
export type SourceState = {
    /** The bytes that the last pass staged. */
    stagedBytes: number;
    /** True while a change of the staged files waits for its profile. */
    profilePending: boolean;
    /** False from the first change of a record until a pass ends that saw each file. While false, a file that lives can have no record. */
    recordsWhole: boolean;
};

/**
 * One folder or one file of the local disk that a person or the agent added to the Local files source of a project. The
 * entry is the name of the item in the staged tree of the source, and it never changes.
 */
export type SourceItem = {
    /** Primary key. */
    id: SourceItemId;
    /** The time of the first add of the path to the source. */
    createdAt: number;
    /** The time of the last add of the path, of the last change of its path, or of a later consent to a copy. */
    updatedAt: number;

    /** The canonical real path, in the POSIX or the win32 form: never a root. Unique among the live items of the source. */
    path: string;
    /** A relative path of segments joined with `/`. A file item stages at `files/{entry}`, and a folder item stages its tree at `files/{entry}/{path in folder}`. */
    entry: string;
    /** The kind of the path at its last add: a folder, or a file. */
    isDir: boolean;
    /** True for the item of the project folder, which no remove takes. A source has at most one live standing item. */
    standing: boolean;
};

/** An item as an add names it: the id that the caller minted, the canonical real path, and its kind. A path that the source holds already keeps its stored id. */
export type ItemRef = Pick<SourceItem, "id" | "path" | "isDir">;

/** The state of an item at its last pass: it staged, a source rule refused it, or it was not reachable. */
export const ITEM_STATES = ["staged", "refused", "unreachable"] as const;

/** A state of {@link ITEM_STATES}. */
export type ItemStateName = (typeof ITEM_STATES)[number];

/**
 * The outcome of the last pass for one item, with the counts that the item list and the sidebar show. A refused item has
 * its `rule`, an unreachable item has its `reason`, and no other state has either: the table `CHECK`s hold both pairs.
 */
export type ItemOutcome = {
    state: ItemStateName;
    /** The source rule that refused the item. The union of the source rules owns the value set: SQLite holds no `CHECK` list of it. */
    rule: SourceRule | null;
    /** Why the item is unreachable. The union of the unreachable reasons owns the value set: SQLite holds no `CHECK` list of it. */
    reason: string | null;
    /** The files of the item that the last pass staged or kept, with a hash. */
    stagedFiles: number;
    stagedBytes: number;
    /** The entries that the walk left out by a rule of the walk: a dot entry, a link, a noise folder, a special file, a name clash. */
    skippedFiles: number;
    /** The files that the pass found and could not stage: a path that breaks the path rule, an unreadable file, a file that changed on each try, a failed copy. */
    refusedFiles: number;
    /** The files of the item that needed a copy and had no consent. */
    uncopiedFiles: number;
};

/**
 * The rules of the project-sources spec that refuse an item:
 *
 * - `dot_segment` — a segment of the path starts with a dot (`.inflexa`, `~/.ssh`, a file `.env`).
 * - `unresolved` — the real path does not resolve, thus no rule can judge it.
 * - `root_or_home` — a root, the home folder, or a folder that holds the home folder.
 * - `protected_folder` — the data root, the default data root, or the config folder of the CLI, a folder that holds
 *   one, or a folder under one: `credentials.json`, `server.json`, and the roots of the sources are there.
 * - `not_real_path` — an add of the agent whose real path is not the path that it gave, thus a link would carry
 *   the agent to a location that the person did not see.
 * - `path_rule` — a path of more than 1024 bytes, or with a control character, a line or paragraph separator, a bidi
 *   format character, a byte order mark, or a backslash: the records of the staged files cannot name it.
 */
export const SOURCE_RULES = ["dot_segment", "unresolved", "root_or_home", "protected_folder", "not_real_path", "path_rule"] as const;

/** A rule of {@link SOURCE_RULES}. */
export type SourceRule = (typeof SOURCE_RULES)[number];
