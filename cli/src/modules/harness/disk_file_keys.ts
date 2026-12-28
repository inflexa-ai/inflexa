import type { FsError } from "@inflexa-ai/harness/lib/fs-result.js";
import type { DiskFileKeys, DiskFilesDeps } from "@inflexa-ai/harness/workspace/disk-files.js";
import { createWorkspaceDiskFiles, hostDirectoryOf, type DiskRootsDeps } from "@inflexa-ai/harness/workspace/disk-roots.js";
import type { HostFiles } from "@inflexa-ai/harness/workspace/host-files.js";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { findFileKeys, makeFileKeys, type FileKeyError, type KeyedFiles } from "../project/file_keys.ts";

type DirectoryOf = DiskFilesDeps["directoryOf"];

/** The files with keys below a root at `directory`, or `null` for the tree of a profile, which holds no file of a person. */
function filesOf(directory: string, ...[session, root]: Parameters<DirectoryOf>): KeyedFiles | null {
    switch (root.kind) {
        case "own":
            return session.scope.kind === "analysis" ? { kind: "analysis", id: session.scope.analysisId, directory } : null;
        case "sibling":
            return { kind: "analysis", id: root.analysisId, directory };
        case "index_root":
            return { kind: "index_root", id: root.indexRootId };
        default: {
            const exhaustive: never = root;
            throw new Error(`unhandled root: ${JSON.stringify(exhaustive)}`);
        }
    }
}

/** A rejection, an error of SQLite, and a look that is not sure are each a failed read to the harness, and never "no key". */
function readKeys<T>(op: string, read: () => Promise<Result<T, FileKeyError>>): ResultAsync<T, FsError> {
    return new ResultAsync(
        read().then(
            (keys) => keys.mapErr((cause): FsError => ({ type: "read_failed", op, cause })),
            (cause: unknown): Result<T, FsError> => err({ type: "read_failed", op, cause }),
        ),
    );
}

/** The files of the harness below the roots of this disk, with their keys. */
export function keyedDiskFiles(roots: DiskRootsDeps): HostFiles {
    return createWorkspaceDiskFiles({ ...roots, ...diskFileKeys((session, root) => hostDirectoryOf(roots, session, root)) });
}

/**
 * The keys of the files below the roots that `directoryOf` gives, for the files of the harness on this disk. A root that is
 * not in the view of the session has no directory, thus the call fails before it reads a key.
 */
export function diskFileKeys(directoryOf: DirectoryOf): DiskFileKeys {
    return {
        findKeys: (session, root, paths) =>
            readKeys<readonly (string | null)[]>("fileKeys.find", async () => {
                const files = filesOf(await directoryOf(session, root), session, root);
                return files === null ? ok(paths.map(() => null)) : findFileKeys(files, paths);
            }),
        makeKeys: (session, root, paths) =>
            readKeys<readonly (string | null)[]>("fileKeys.make", async () => {
                const files = filesOf(await directoryOf(session, root), session, root);
                return files === null ? ok(paths.map(() => null)) : makeFileKeys(files, paths);
            }),
    };
}
