import { realpath } from "node:fs/promises";
import { resolve, sep } from "node:path";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import type { DbError } from "../../db/errors.ts";
import { errnoCode, type FsError } from "../../lib/fs.ts";
import { canonicalPathAsync } from "../../lib/paths.ts";
import { readableWorkspaceRootForAnalysisId, type WorkspaceError } from "./output.ts";

/**
 * Boundary-safe containment: a path is inside a root when it equals the root or sits under it
 * with a separator boundary, so `/a/bc` is not considered inside `/a/b`.
 */
export function contains(root: string, target: string): boolean {
    const r = resolve(root);
    const t = resolve(target);
    if (t === r) return true;
    return t.startsWith(r.endsWith(sep) ? r : r + sep);
}

/** A root of a read, in the two forms that the real-path test needs. */
export type ReadRoot = {
    /** The root as the lookup gave it. The text test of an absent path runs against this form. */
    text: string;
    /** The root with each symbolic link resolved. The real path of a target is inside this form. */
    canonical: string;
};

/**
 * The verdict of {@link classifyRealPath}. `absent` also tells if the path is inside a root as text, which means
 * with each `.` and `..` resolved and no symbolic link resolved.
 */
export type RealPathVerdict = { type: "in"; realPath: string } | { type: "outside" } | { type: "absent"; insideAsText: boolean };

/** The `realpath` codes that mean the path leads to nothing: it is absent, a part of it is not a folder, or the links loop. */
export const ABSENT_CODES: ReadonlySet<string> = new Set(["ENOENT", "ENOTDIR", "ELOOP"]);

/** The roots of a read, or `"unlimited"` for a read that no root limits. An empty list means that no root admits a path. */
export type ReadRoots = readonly ReadRoot[] | "unlimited";

/**
 * The real-path test of a read: one `realpath` of `absPath` off the event loop, then the boundary-safe `contains`
 * against the canonical form of each root. A real path equal to a root is inside it, thus a root that is one
 * file passes. Each `realpath` failure that is not in {@link ABSENT_CODES} is the error, with its cause.
 * It is not lexical: a symbolic link that leaves the roots is `outside`.
 *
 * With `"unlimited"`, no root limits the read: an existing path is `in` with its real path wherever it leads, and an
 * absent path is `absent` and inside as text. An empty list is different: it admits no path.
 */
export function classifyRealPath(roots: ReadRoots, absPath: string): ResultAsync<RealPathVerdict, FsError> {
    // With no root, each path is outside, and an absent path is outside as text: the answer needs no disk.
    if (roots !== "unlimited" && roots.length === 0) return okAsync({ type: "outside" });
    const inRoots = (root: (r: ReadRoot) => string, path: string): boolean => roots === "unlimited" || roots.some((r) => contains(root(r), path));
    return ResultAsync.fromPromise(realpath(absPath), (cause): FsError => ({ type: "io_failed", op: "classifyRealPath", cause }))
        .map((real): RealPathVerdict => (inRoots((r) => r.canonical, real) ? { type: "in", realPath: real } : { type: "outside" }))
        .orElse((e): ResultAsync<RealPathVerdict, FsError> => {
            if (!ABSENT_CODES.has(errnoCode(e.cause) ?? "")) return errAsync(e);
            return okAsync({ type: "absent", insideAsText: inRoots((r) => r.text, absPath) });
        });
}

/**
 * The root of a read of the workspace of an analysis: its workspace root. It makes no folder, records no
 * sighting, and does not require a writable folder. The error is a `workspace_unavailable` with its message, or a
 * `DbError`.
 */
export function workspaceReadRoot(analysisId: string): ResultAsync<ReadRoot, WorkspaceError> {
    return readableWorkspaceRootForAnalysisId(analysisId).andThen((text) =>
        ResultAsync.fromSafePromise(canonicalPathAsync(text)).map((canonical): ReadRoot => ({ text, canonical })),
    );
}

/**
 * The root of a read of the workspace of an analysis, or `null` when its folder cannot be located. That is a normal
 * state of the database and the folders, thus it is not an error. A `DbError` stays the error.
 */
export function locateWorkspaceReadRoot(analysisId: string): ResultAsync<ReadRoot | null, DbError> {
    return workspaceReadRoot(analysisId)
        .map((root): ReadRoot | null => root)
        .orElse((e) => (e.type === "workspace_unavailable" ? okAsync<ReadRoot | null, DbError>(null) : errAsync<ReadRoot | null, DbError>(e)));
}
