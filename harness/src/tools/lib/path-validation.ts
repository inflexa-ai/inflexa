/** The shape of an analysis-rooted path: not empty, with a length limit, no NUL, no leading slash, and no `..` segment. */

/** Max length of an analysis-rooted reference path. */
export const MAX_PATH_LEN = 1024;

/** Returns null for a legal analysis-rooted path, an error code otherwise. */
export function validatePath(path: string): null | "invalid_path" {
    if (path.length === 0 || path.length > MAX_PATH_LEN) return "invalid_path";
    if (path.includes("\0")) return "invalid_path";
    if (path.startsWith("/")) return "invalid_path";
    for (const segment of path.split("/")) {
        if (segment === "..") return "invalid_path";
    }
    return null;
}
