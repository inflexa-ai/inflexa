import { open } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { errAsync, okAsync, ResultAsync } from "neverthrow";
import { z } from "zod";
import type { AnchorMarker, AnchorId } from "../../types/anchor.ts";
import { isAbsence, mkdirResultAsync, pathExistsAsync, renameResultAsync, writeFileDurableResultAsync, writeFileResultAsync } from "../../lib/fs.ts";
import { getLogger } from "../../lib/log.ts";
import { markerPath } from "../../lib/paths.ts";

/** Marker-layer failure. Covers I/O (FS read/write) and data integrity (corrupt marker file). */
export type MarkerError =
    | { type: "marker_read_failed"; path: string; cause: unknown }
    | { type: "marker_corrupt"; path: string; raw: string }
    | { type: "marker_write_failed"; path: string; cause: unknown };

/**
 * Shape of a valid on-disk marker. Kept beside the marker I/O (its only reader) and pinned
 * to the {@link AnchorMarker} domain type with `satisfies`, so the schema and the type
 * cannot drift apart.
 */
const anchorMarkerSchema = z.object({
    schemaVersion: z.literal(1),
    anchorId: z.string(),
}) satisfies z.ZodType<AnchorMarker>;

/** The most bytes of a marker that a read takes. A marker is under 100 bytes, thus a larger file at its path is corrupt. */
export const MARKER_MAX_BYTES = 4096;

/** The text of the first `MARKER_MAX_BYTES` of `path`, or `null` when the file is longer: one read into a fixed buffer. */
async function readMarkerText(path: string): Promise<string | null> {
    const handle = await open(path, "r");
    try {
        const buffer = Buffer.alloc(MARKER_MAX_BYTES + 1);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        return bytesRead > MARKER_MAX_BYTES ? null : buffer.toString("utf8", 0, bytesRead);
    } finally {
        await handle.close();
    }
}

/**
 * Reads & validates <dir>/.inflexa/id. Returns `ok(null)` when the file is absent (the normal
 * "not an anchor yet" case). Returns `err` on I/O failure or a marker that fails the schema:
 * corruption is surfaced so the caller can repair it, never silently re-minted (which
 * would orphan the existing identity and duplicate its analyses).
 *
 * Each read runs off the event loop: the local server reads markers for a request, and a folder on a
 * hung mount must stop only that request.
 */
export function readMarker(dir: string): ResultAsync<AnchorMarker | null, MarkerError> {
    const path = markerPath(dir);
    // The existence probe keeps the meaning of `existsSync`: each failed `stat` (ENOENT, ENOTDIR when `dir`
    // is a file, EACCES on a parent) reads as "no marker", and only a marker that exists and fails its
    // read is an error.
    return ResultAsync.fromSafePromise(pathExistsAsync(path)).andThen((exists) => (exists ? readMarkerAt(path) : okAsync(null)));
}

type MarkerReadError = Exclude<MarkerError, { type: "marker_write_failed" }>;

function readMarkerAt(path: string): ResultAsync<AnchorMarker, MarkerReadError> {
    return ResultAsync.fromPromise(readMarkerText(path), (cause): MarkerReadError => ({ type: "marker_read_failed", path, cause })).andThen((raw) => {
        if (raw === null) return errAsync<AnchorMarker, MarkerReadError>({ type: "marker_corrupt", path, raw: `more than ${MARKER_MAX_BYTES} bytes` });
        const marker = JSON.parseWith(raw, anchorMarkerSchema);
        if (!marker) return errAsync<AnchorMarker, MarkerReadError>({ type: "marker_corrupt", path, raw });
        return okAsync<AnchorMarker, MarkerReadError>(marker);
    });
}

/** {@link readMarker}, but `ok(null)` only when the system says that no marker is there. A `stat` that fails for another cause is an error too. */
export function readMarkerStrict(dir: string): ResultAsync<AnchorMarker | null, MarkerReadError> {
    return readMarkerAt(markerPath(dir)).orElse((e) => (e.type === "marker_read_failed" && isAbsence(e.cause) ? okAsync(null) : errAsync(e)));
}

/**
 * Write-once: if a valid marker already exists it is returned unchanged (the folder
 * already has identity, so its UUID wins over the passed one and the file is never
 * rewritten — the marker records no mutable state). A corrupt existing marker returns
 * an error rather than being clobbered. Only an absent marker is created.
 */
export function writeMarker(dir: string, anchorId: AnchorId): ResultAsync<AnchorMarker, MarkerError> {
    return readMarker(dir).andThen((existing) => {
        if (existing) return okAsync<AnchorMarker, MarkerError>(existing);

        const marker: AnchorMarker = { schemaVersion: 1, anchorId: anchorId };
        const dotDir = join(dir, ".inflexa");
        const path = markerPath(dir);

        return mkdirResultAsync(dotDir, "writeMarker:mkdir")
            .andThen(() => writeFileResultAsync(path, `${JSON.stringify(marker, null, 2)}\n`, "writeMarker:write"))
            .mapErr((e): MarkerError => ({ type: "marker_write_failed", path, cause: e.cause }))
            .map(() => marker);
    });
}

/** Write the marker of a folder whose `.inflexa` the caller just made. It fails when a marker, or a link, is there already. */
export function writeNewMarker(dir: string, anchorId: AnchorId): ResultAsync<void, MarkerError> {
    const path = markerPath(dir);
    const marker: AnchorMarker = { schemaVersion: 1, anchorId };
    return writeFileResultAsync(path, `${JSON.stringify(marker, null, 2)}\n`, "writeNewMarker:write", "wx").mapErr((e): MarkerError => ({
        type: "marker_write_failed",
        path,
        cause: e.cause,
    }));
}

/**
 * Give the folder a new identity: write `anchorId` over the marker that is there. The write goes to a
 * temporary file first, with a flush to the disk, and then a rename, thus a crash leaves the old marker or the
 * new one, never a truncated file. The only caller is the deliberate re-mint of a copied folder, where the copy carries the
 * marker of its original.
 */
export function replaceMarker(dir: string, anchorId: AnchorId): ResultAsync<AnchorMarker, MarkerError> {
    const marker: AnchorMarker = { schemaVersion: 1, anchorId: anchorId };
    const path = markerPath(dir);
    const temporary = `${path}.${anchorId}.tmp`;
    return mkdirResultAsync(join(dir, ".inflexa"), "replaceMarker:mkdir")
        .andThen(() => writeFileDurableResultAsync(temporary, `${JSON.stringify(marker, null, 2)}\n`, "replaceMarker:write"))
        .andThen(() => renameResultAsync(temporary, path, "replaceMarker:rename"))
        .mapErr((e): MarkerError => ({ type: "marker_write_failed", path, cause: e.cause }))
        .map(() => marker);
}

/**
 * Walk up from startDir to the filesystem root, returning the nearest ancestor
 * (including startDir) that holds a valid marker. Stops at the root (parent === dir)
 * instead of looping.
 *
 * A marker that cannot be read or fails its schema reads as "no marker", with a warning in the log, and the
 * walk goes on to the parent. The walk runs on each launch and each input add below a folder, and that folder
 * can be a parent that the user does not own, for example a share where a colleague's marker has mode 0600.
 * An error there would stop each folder below it, and the user could not repair a file that is not theirs.
 * A deliberate repair reads the marker with {@link readMarker} and keeps the error.
 *
 * The reads run one at a time, from the start folder up: the nearest marker wins, thus a read of a
 * parent is wasted work once a nearer folder answers.
 */
export function findMarkerUpwards(startDir: string): ResultAsync<{ dir: string; marker: AnchorMarker } | null, never> {
    function step(dir: string): ResultAsync<{ dir: string; marker: AnchorMarker } | null, never> {
        return readMarker(dir)
            .orElse((e) => {
                getLogger("anchor").warn({ err: e, dir }, "skipped an unreadable anchor marker");
                return okAsync<AnchorMarker | null>(null);
            })
            .andThen((marker) => {
                if (marker) return okAsync({ dir, marker });
                const parent = dirname(dir);
                if (parent === dir) return okAsync(null);
                return step(parent);
            });
    }
    return step(resolve(startDir));
}
