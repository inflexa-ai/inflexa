/**
 * Which SQLite constraint a write tripped. Lets callers branch on the cause (e.g. a duplicate id) instead of treating every write failure alike.
 * `project_required` is the trigger that refuses an analysis with no project: `analyses` has no `NOT NULL` on the column, because a
 * rebuild of the table would cascade into its children.
 */
export type ConstraintKind = "unique" | "foreign_key" | "not_null" | "check" | "project_required";

/** The message of the triggers of migration 14 that refuse a NULL `analyses.project_id`. */
export const PROJECT_REQUIRED_MESSAGE = "analyses.project_id must not be NULL";

/**
 * A storage-layer failure. Absence is deliberately NOT modelled here: single-row reads
 * return `T | null` and mutations against a missing row return `0` rows changed, so
 * "not found" rides the ok channel — `DbError` is reserved for genuine failures
 * (connection, exec, constraint, migration).
 */
export type DbError =
    | { type: "connection_failed"; cause: unknown }
    | { type: "query_failed"; op: string; cause: unknown }
    | { type: "mutation_failed"; op: string; cause: unknown }
    | { type: "constraint_violation"; constraint: ConstraintKind; op: string; cause: unknown }
    /** `message` is the text for the person, for example the process that holds the migration lock. */
    | { type: "migration_failed"; message: string; cause: unknown }
    /** A newer CLI wrote the database. `message` is the text for the person. */
    | { type: "schema_too_new"; message: string; cause: null };
