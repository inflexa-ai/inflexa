import { fail } from "../lib/cli.ts";
import { db } from "./primary.ts";

/**
 * Ends a command that opens the database in its own process when a newer CLI wrote that database. Its reads and
 * writes turn a failed read into an empty answer, thus without this the command reports a state that is not true.
 * Each other failure of the open passes: these commands also work on a machine whose database is damaged.
 */
export function exitOnNewerDatabase(): void {
    db().match(
        () => undefined,
        (e) => (e.type === "schema_too_new" ? fail(e.message) : undefined),
    );
}
