import type { ID } from "@/lib/types";

export type SourceId = ID;

/**
 * The build channel of a local server. The channels share `agent.db`, but each has its own sources dir and its own
 * Postgres, thus each keeps its own state of a source. The two values are the two answers of `isDevelopmentBuild`.
 */
export type SourceChannel = "production" | "development";

/**
 * One folder or one file that a person named for a project. Two projects that name one location share one
 * source. A source has no anchor and no staged state: the state of each channel is a {@link SourceState}.
 */
export type Source = {
    /** Primary key. Never `project`. */
    id: SourceId;
    createdAt: number;
    updatedAt: number;

    /** The canonical real path: absolute, no trailing `/` except `/`, no empty, `.`, or `..` segment. Unique. */
    path: string;
    /** The kind of the path at its last attach: a folder, or a file. */
    isDir: boolean;
};

/** The state of a source in one channel, which the passes of that channel write. */
export type SourceState = {
    /** The bytes that the last pass of the channel staged. */
    stagedBytes: number;
    /** True while a change of the staged files waits for its profile. Never true for a refused source. */
    profilePending: boolean;
    /**
     * The source rule that refused the source at the last pass of the channel, or `null` when the rules passed.
     * The union of the source rules owns the value set: SQLite holds no `CHECK` list of it.
     */
    refusedRule: string | null;
};

/**
 * The rules of the project-sources spec that refuse a source:
 *
 * - `dot_segment` — a segment of the path starts with a dot (`.inflexa`, `~/.ssh`, a file `.env`).
 * - `unresolved` — the real path does not resolve, thus no rule can judge it.
 * - `root_or_home` — the root folder, the home folder, or a folder that holds the home folder.
 * - `protected_folder` — the data root, the default data root, or the config folder of the CLI, a folder that holds
 *   one, or a folder under one: `credentials.json`, `server.json`, and the roots of the sources are there.
 * - `not_real_path` — an attach of the agent whose real path is not the path that it gave, thus a link would carry
 *   the agent to a location that the person did not see.
 * - `path_rule` — a path of more than 1024 bytes, or with a control character, a line or paragraph separator, a bidi
 *   format character, a byte order mark, or a backslash: the records of the staged files cannot name it.
 */
export const SOURCE_RULES = ["dot_segment", "unresolved", "root_or_home", "protected_folder", "not_real_path", "path_rule"] as const;

/** A rule of {@link SOURCE_RULES}. */
export type SourceRule = (typeof SOURCE_RULES)[number];

/**
 * The most sources of a project that a mark of a listing reads (`isSource`). A project holds at most 64 sources, and
 * only a project that migration 14 filled from the inputs of its analyses holds more.
 */
export const SOURCE_MARK_CAP = 1_000;
