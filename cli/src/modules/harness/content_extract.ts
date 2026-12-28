// This module holds the extract of the bundled content, apart from the module that calls it. The caller
// binds an asset that only a release build makes. A checkout does not carry that file, thus a test process
// cannot load the caller. The path of the archive, the content directory, and the content hash arrive here
// as parameters. Thus a test drives the extract over a temporary directory and over an archive that the
// test builds.
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync } from "node:fs";
import { basename, join } from "node:path";

import { type Result, err, ok } from "neverthrow";

import { describeCause } from "../../lib/cause.ts";
import { errnoCode } from "../../lib/fs.ts";
import { unpackTo } from "./content-pack.ts";

/** Why bundled content could not be materialized — each variant maps to one actionable boot message. */
export type ContentError =
    | { type: "no_content_hash" }
    | { type: "archive_read_failed"; cause: unknown }
    | { type: "extract_failed"; detail: string }
    | { type: "unwritable"; path: string; cause: unknown }
    | { type: "missing"; path: string; cause: unknown };

/** The sentence of a content error for the person at the computer. */
export function describeContentError(error: ContentError): string {
    switch (error.type) {
        case "no_content_hash":
            return "This build of Inflexa holds no bundled files. Install Inflexa again.";
        case "archive_read_failed":
            return `Could not read the bundled files of Inflexa: ${describeCause(error.cause)}. Install Inflexa again.`;
        case "extract_failed":
            return `The bundled files of Inflexa are damaged (${error.detail}). Install Inflexa again.`;
        case "unwritable":
            return `${error.path} is not writable, thus Inflexa cannot unpack its bundled files. Make the folder writable, then start the server again.`;
        case "missing":
            return `${error.path} is missing, and Inflexa could not write it: ${describeCause(error.cause)}.`;
        default: {
            const exhaustive: never = error;
            throw new Error(`unhandled content error: ${JSON.stringify(exhaustive)}`);
        }
    }
}

const NO_ACCESS: ReadonlySet<string | undefined> = new Set(["EACCES", "EPERM", "EROFS"]);

/** The error of a write that failed: `folder` refused it, or `path` stays missing for a different reason. */
function writeError(folder: string, path: string, cause: unknown): ContentError {
    return NO_ACCESS.has(errnoCode(cause)) ? { type: "unwritable", path: folder, cause } : { type: "missing", path, cause };
}

/**
 * The two directory paths of the materialized content.
 *
 * The harness reads the skills tree from disk. The embedder binds the report-asset
 * lookup over the assets directory, thus no other code derives that path.
 */
export type ContentDirs = { readonly skillsDir: string; readonly assetsDir: string };

/**
 * The three values that {@link extractContent} operates over.
 *
 * The host binds each one at its composition root. Thus this module reads no environment variable and no
 * embedded asset, and a test can vary each value.
 */
export type ContentExtractInput = {
    /** The path of the packed archive that carries the skills tree and the assets. */
    readonly archivePath: string;
    /** The parent of each hash directory. The extract makes it when it is absent. */
    readonly contentDir: string;
    /** The identity of the file set. It names the hash directory. An absent value is a broken build. */
    readonly contentHash: string | undefined;
};

/**
 * Extract the archive to `<contentDir>/<contentHash>/{skills,assets}` and return those dirs.
 *
 * The extract is idempotent, and the warm path is cheap. It reuses a hash dir that is already present, with
 * one `existsSync` call for each directory. A NEW binary version bakes a new content hash, so its first run
 * misses the warm path, extracts a fresh tree, and prunes the stale ones — which is exactly how a version
 * upgrade updates the on-disk content with no separate step.
 */
export function extractContent(input: ContentExtractInput): Result<ContentDirs, ContentError> {
    const hash = input.contentHash;
    // A correctly built release binary always bakes INFLEXA_CONTENT_HASH; its absence means a broken
    // build reached a user, so fail loudly rather than extract into `<contentDir>/undefined`.
    if (!hash) return err({ type: "no_content_hash" });

    const target = join(input.contentDir, hash);
    const dirs: ContentDirs = {
        skillsDir: join(target, "skills"),
        assetsDir: join(target, "assets"),
    };

    if (isComplete(dirs)) {
        pruneStale(input.contentDir, hash);
        return ok(dirs);
    }

    // Cold path: unpack into a private temp sibling, then atomically `rename` it onto the hash dir. The
    // rename is the commit point — a partially written tree is never visible under `target`, and a
    // concurrent inflexa extracting the same hash simply finds `target` already present.
    let archive: Buffer;
    try {
        archive = readFileSync(input.archivePath);
    } catch (cause) {
        return err({ type: "archive_read_failed", cause });
    }

    try {
        mkdirSync(input.contentDir, { recursive: true });
    } catch (cause) {
        return err(writeError(input.contentDir, input.contentDir, cause));
    }

    const tmp = join(input.contentDir, `.tmp-${hash}-${process.pid}`);
    rmQuiet(tmp); // clear any leftover from a crashed prior run under this pid

    const unpacked = unpackTo(archive, tmp);
    if (unpacked.isErr()) {
        rmQuiet(tmp);
        const { error } = unpacked;
        return err(error.type === "write_failed" ? writeError(input.contentDir, target, error.cause) : { type: "extract_failed", detail: error.type });
    }

    const whole = move(tmp, target);
    if (whole !== null) {
        // The target is there: a second process finished first, or the target lost one of its trees. Each tree moves on its
        // own, and a move onto a tree with files fails. Thus no process loses a tree that it reads.
        const refused = [dirs.skillsDir, dirs.assetsDir].map((tree) => ({ tree, failure: move(join(tmp, basename(tree)), tree) }));
        rmQuiet(tmp);
        const absent = refused.find(({ tree }) => !existsSync(tree));
        if (absent !== undefined) {
            return err(
                existsSync(target) ? writeError(target, absent.tree, (absent.failure ?? whole).cause) : writeError(input.contentDir, target, whole.cause),
            );
        }
    }

    pruneStale(input.contentDir, hash);
    return ok(dirs);
}

/**
 * Is each directory of the materialized content present on disk?
 *
 * One archive carries the two trees, thus a hash dir that holds a subset comes from a partial extract or
 * from a deletion by hand. Such a dir is not reusable: the extract runs again and adds the absent tree.
 */
function isComplete(dirs: ContentDirs): boolean {
    return existsSync(dirs.skillsDir) && existsSync(dirs.assetsDir);
}

/**
 * Remove content directories left by prior binary versions — any sibling of the current hash dir that is
 * neither the current hash nor a live `.tmp-*` staging dir. Best-effort by contract: pruning must NEVER
 * fail a boot, and it deliberately spares temp dirs (another process may be mid-extract).
 */
function pruneStale(contentDir: string, currentHash: string): void {
    let names: string[];
    try {
        names = readdirSync(contentDir);
    } catch {
        return;
    }
    for (const name of names) {
        if (name === currentHash || name.startsWith(".tmp-")) continue;
        rmQuiet(join(contentDir, name));
    }
}

function move(from: string, to: string): { readonly cause: unknown } | null {
    try {
        renameSync(from, to);
        return null;
    } catch (cause) {
        return { cause };
    }
}

function rmQuiet(path: string): void {
    try {
        rmSync(path, { recursive: true, force: true });
    } catch {
        // best-effort cleanup; never load-bearing
    }
}
