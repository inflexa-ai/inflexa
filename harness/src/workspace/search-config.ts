/**
 * The name of the per-analysis search table of an earlier release. The purge of an analysis drops it, and the move of
 * its rows into the file index of the project reads it.
 */

/** Derive the name of the old search table of an analysis. */
export function searchIndexName(resourceId: string): string {
    return `search_${resourceId.replaceAll("-", "_")}`;
}
