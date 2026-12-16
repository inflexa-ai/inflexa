/**
 * Shared filesystem helpers — deduplicated SHA-256 hashing and file existence checks.
 */

import { createHash, randomUUID } from "node:crypto";
import { constants as fsConstants, createReadStream } from "node:fs";
import { access, mkdir, open, realpath, rm, type FileHandle } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import { isAllHex } from "./text.js";
import { errorOf } from "./thrown.js";

/**
 * Compute SHA-256 hash of in-memory content.
 * Returns `sha256:<hex>` format.
 */
export function computeSha256(content: Buffer | Uint8Array): string {
    return `sha256:${createHash("sha256").update(content).digest("hex")}`;
}

/**
 * Compute SHA-256 hash of a file on disk.
 * Returns `sha256:<hex>` format.
 */
export async function computeSha256File(filePath: string): Promise<string> {
    return new Promise((resolve, reject) => {
        const hash = createHash("sha256");
        const stream = createReadStream(filePath);
        stream.on("data", (chunk) => hash.update(chunk));
        stream.on("end", () => resolve(`sha256:${hash.digest("hex")}`));
        stream.on("error", reject);
    });
}

/** {@link computeSha256File} over an open handle, from its first byte. The caller keeps the handle and closes it. */
export async function computeSha256Handle(handle: FileHandle): Promise<string> {
    const hash = createHash("sha256");
    for await (const chunk of handle.createReadStream({ autoClose: false, start: 0 })) {
        if (!(chunk instanceof Uint8Array)) throw new Error("a file stream with no encoding gave a chunk that is not bytes");
        hash.update(chunk);
    }
    return `sha256:${hash.digest("hex")}`;
}

/**
 * True when `hash` is a well-formed `algorithm:hex` content hash. The storage backend
 * (`ValidateContentHash`) rejects any file row without one — and rolls back the
 * whole activity transaction on the first bad row — so this gates what reaches
 * registration. Inputs arrive hashless from the path-only provenance frame and
 * are filled by `reconcileManifestWithDisk`; an empty hash past that point is
 * an attestation invariant violation, not something to paper over.
 */
export function hasValidContentHash(hash: string | undefined): boolean {
    if (!hash) return false;
    const colon = hash.indexOf(":");
    if (colon === -1) return false;
    const algorithm = hash.slice(0, colon).toLowerCase();
    const isAlgorithmChar = (char: string): boolean => (char >= "a" && char <= "z") || (char >= "0" && char <= "9");
    return algorithm.length > 0 && Array.from(algorithm).every(isAlgorithmChar) && colon + 1 < hash.length && isAllHex(hash.slice(colon + 1));
}

/**
 * Check whether a file exists (access-based, no stat overhead).
 */
export async function fileExists(filePath: string): Promise<boolean> {
    try {
        await access(filePath);
        return true;
    } catch {
        return false;
    }
}

/**
 * Write a file that MUST land physically inside the analysis workspace tree,
 * refusing every symlink escape a sandbox step could have planted.
 *
 * The harness runs some post-step writes (a step's `output/summary.md`, a run's
 * `synthesis.json`) in the HOST process, into the same `runs/{runId}/{stepId}`
 * subtree the sandbox agent held read-write. A plain `fs.writeFile` follows
 * symlinks, so a compromised agent that replaced the leaf — or an intermediate
 * directory — with a symlink to `~/.ssh/authorized_keys` (or any host path)
 * would have the harness write model-authored bytes straight through it. This
 * relocation made that worse: the tree now lives in the user's own project
 * folder, so a short relative symlink reaches their source.
 *
 * Two independent checks, because an escape can hide in either place:
 *   1. `realpath` the materialized parent directory and require it to stay under
 *      `realpath(workspaceRoot)` — catches a symlinked intermediate dir
 *      (`output -> /elsewhere`).
 *   2. Open the leaf with `O_NOFOLLOW` — a symlinked final component fails with
 *      `ELOOP` instead of being followed. This is atomic, so it is not
 *      TOCTOU-racy the way an `lstat`-then-open would be.
 *
 * Throws on any escape (a security-invariant violation, like `assertSafeId`) and
 * on genuine I/O failure; the caller decides whether that is fatal or best-effort.
 */
/**
 * How `absPath` — already lexically inside `confinementRoot` — relates to it
 * once symlinks are followed:
 *   - `in`      — resolves inside the root (a real file, or a symlink/hard link
 *                 whose real location stays in-tree).
 *   - `escaped` — resolves OUTSIDE the root via a symlink; the caller must refuse.
 *   - `absent`  — does not fully exist (missing file, or a symlink to a missing
 *                 target); nothing to leak, so the caller proceeds with its own
 *                 not-found / fallback handling.
 */
export type WithinRootVerdict = "in" | "escaped" | "absent";

/**
 * Classify a path against a confinement root, following symlinks — the read-side
 * companion to {@link writeFileWithinRoot}. The workspace read seam resolves
 * agent-supplied paths lexically only; without this, a symlink an agent planted
 * in its writable step dir (`ln -s ~/.ssh/id_rsa leak.txt`) would be read through
 * by the host process, leaking arbitrary host-file content into the model context.
 *
 * Hard links classify as `in`: a hard link has no symlink target for `realpath`
 * to follow, so it resolves to its own in-tree path — which is exactly why this
 * blocks the symlink escape without breaking hard-linked staged inputs.
 */
export async function classifyWithinRoot(confinementRoot: string, absPath: string): Promise<WithinRootVerdict> {
    let realRoot: string;
    try {
        realRoot = await realpath(confinementRoot);
    } catch {
        // The root itself is unresolvable — there is nothing in-tree to read.
        return "absent";
    }
    let real: string;
    try {
        real = await realpath(absPath);
    } catch (cause) {
        // Node's fs rejects with an `ErrnoException`, so the code read covers every real rejection;
        // a non-Error throw carries no errno code and propagates.
        const causeError = errorOf(cause);
        const code = causeError !== undefined && "code" in causeError ? causeError.code : undefined;
        // A path (or symlink target) that does not resolve leaks nothing; let the
        // caller's own not-found/fallback path handle it. Genuine faults (e.g.
        // EACCES traversing a directory) propagate.
        if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return "absent";
        throw cause;
    }
    if (real !== realRoot && !real.startsWith(realRoot + sep)) return "escaped";
    return "in";
}

export async function writeFileWithinRoot(workspaceRoot: string, absPath: string, data: string | Uint8Array): Promise<void> {
    // Cheap lexical gate first, before any disk touch — rejects a `../` target
    // without paying for the mkdir/realpath below. Both sides stay un-canonicalized
    // so the comparison is consistent (canonicalizing only one would mismatch on a
    // symlinked temp root like macOS's `/var` → `/private/var`).
    const lexicalRoot = resolve(workspaceRoot);
    const target = resolve(absPath);
    if (target !== lexicalRoot && !target.startsWith(lexicalRoot + sep)) {
        throw new Error(`writeFileWithinRoot: refusing to write outside the workspace root: ${absPath}`);
    }

    const dir = dirname(target);
    await mkdir(dir, { recursive: true });
    // Physical gate: canonicalize BOTH sides so a symlinked intermediate dir
    // (`output -> /elsewhere`) is caught regardless of any symlink on the trusted
    // root's own path.
    const realRoot = await realpath(workspaceRoot);
    const realDir = await realpath(dir);
    if (realDir !== realRoot && !realDir.startsWith(realRoot + sep)) {
        throw new Error(`writeFileWithinRoot: parent directory escapes the workspace root via a symlink: ${absPath}`);
    }

    // A platform may lack `O_NOFOLLOW` — absent at runtime even though the
    // constants type says number. The bitwise OR coerces an absent flag to 0,
    // so the open stays valid without a nullish guard on the flag.
    const flags = fsConstants.O_WRONLY | fsConstants.O_CREAT | fsConstants.O_TRUNC | fsConstants.O_NOFOLLOW;
    const fh = await open(target, flags, 0o644);
    try {
        await fh.writeFile(data);
    } finally {
        await fh.close();
    }
}

/**
 * The time of the clock of the file system of `dir`, in epoch milliseconds: the change time of a probe file of a random
 * name, made directly in `dir` with an exclusive create that follows no symlink, and removed after the read. The caller
 * gives a directory that no agent writes, thus no agent can place the probe.
 */
export async function fileSystemNowMs(dir: string): Promise<number> {
    await mkdir(dir, { recursive: true });
    const probe = join(dir, `clock-${randomUUID()}`);
    const handle = await open(probe, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY | fsConstants.O_NOFOLLOW, 0o600);
    try {
        return (await handle.stat()).ctimeMs;
    } finally {
        await handle.close();
        await rm(probe, { force: true });
    }
}
