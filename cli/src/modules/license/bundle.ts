import { existsSync, lstatSync } from "node:fs";
import { readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";

import { randomUUIDv7 } from "bun";
import { err, ok, ResultAsync, type Result } from "neverthrow";

import { describeCause } from "../../lib/cause.ts";
import { declaredContentLength, reportProgress, type DownloadProgress } from "../../lib/download.ts";
import { env } from "../../lib/env.ts";
import { mkdirResult } from "../../lib/fs.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, ASCII_UPPERCASE, consistsOf, isAsciiDigits, isHttpsUrl } from "../../lib/text.ts";
import type { BundleOffer } from "./nexus.ts";

/** Why a bundle was not installed. Each message is for the person. */
export type BundleError =
    | { readonly type: "invalid_offer"; readonly message: string }
    | { readonly type: "download_failed"; readonly message: string }
    | { readonly type: "too_large"; readonly message: string }
    | { readonly type: "write_failed"; readonly message: string }
    | { readonly type: "hash_mismatch"; readonly message: string }
    | { readonly type: "extract_failed"; readonly message: string };

/** What an install reads and where it writes. Tests replace each one. */
export type BundleOpts = {
    readonly fetch: (url: string, init: RequestInit) => Promise<Response>;
    /** The folder of the bundles: `<data root>/gui`. */
    readonly guiDir: string;
    /** The largest archive that the server downloads. */
    readonly maxBytes: number;
    /** The largest unpacked size accepted before extraction. Defaults to {@link DEFAULT_MAX_EXTRACTED_BYTES}. */
    readonly maxExtractedBytes?: number;
    readonly timeoutMs: number;
};

/** Default unpacked size limit for a downloaded bundle archive. */
const DEFAULT_MAX_EXTRACTED_BYTES = 512 * 1024 * 1024;

/** The production {@link BundleOpts}. The bundle of Inflexa Pro is a few MiB, thus 256 MiB stops only a fault. */
export const DEFAULT_BUNDLE_OPTS: BundleOpts = {
    fetch: (url, init) => fetch(url, init),
    guiDir: env.guiDir,
    maxBytes: 256 * 1024 * 1024,
    timeoutMs: 10 * 60_000,
};

const HEX_LOWERCASE = "0123456789abcdef";
const PRERELEASE_CHARS = `${ASCII_DIGITS}${ASCII_LOWERCASE}${ASCII_UPPERCASE}.-`;

/**
 * True for a release tag such as `v1.2.3` or `v1.2.3-rc.1`. The tag names a folder of the data root, and it comes
 * from the network, thus nothing but this form reaches a path.
 */
export function isReleaseTag(version: string): boolean {
    if (!version.startsWith("v")) return false;
    const dash = version.indexOf("-");
    const core = dash === -1 ? version.slice(1) : version.slice(1, dash);
    const parts = core.split(".");
    if (parts.length !== 3 || !parts.every(isAsciiDigits)) return false;
    return dash === -1 || consistsOf(version.slice(dash + 1), PRERELEASE_CHARS);
}

/** The folder of an installed bundle of `version`, or `null` when no `index.html` is at its root. */
export function installedBundle(version: string, opts: Pick<BundleOpts, "guiDir"> = DEFAULT_BUNDLE_OPTS): string | null {
    if (!isReleaseTag(version)) return null;
    const root = join(opts.guiDir, version);
    return existsSync(join(root, "index.html")) ? root : null;
}

/**
 * Download the archive of `offer`, compare its SHA-256 with the offer, and extract it to `<guiDir>/<version>/`. The
 * archive and the extract go to staging paths in `guiDir` first, and a rename on one file system puts the folder in
 * place. Thus a failure at any step leaves no bundle at the final path. After the install, each other entry of
 * `guiDir` goes but the versions of `keep`: an update keeps the bundle that the server serves, because an open tab
 * still reads its files. Thus the folder stays bounded. `onProgress` gets the events of the download.
 */
export async function installBundle(
    offer: BundleOffer,
    opts: BundleOpts = DEFAULT_BUNDLE_OPTS,
    onProgress?: (event: DownloadProgress) => void,
    keep: readonly string[] = [],
): Promise<Result<string, BundleError>> {
    // A presigned URL of the bundle bucket is always `https:`, and it carries its signature, which clear text would show on the wire.
    if (!isReleaseTag(offer.version) || offer.sha256.length !== 64 || !consistsOf(offer.sha256, HEX_LOWERCASE) || !isHttpsUrl(offer.url)) {
        return err({ type: "invalid_offer", message: "Nexus offered a bundle with a version, a SHA-256, or a URL that is not valid." });
    }
    const made = mkdirResult(opts.guiDir, "make the folder of the bundles");
    if (made.isErr()) return err({ type: "extract_failed", message: `Cannot make ${opts.guiDir}: ${describeCause(made.error.cause)}` });

    const id = randomUUIDv7();
    const archivePath = join(opts.guiDir, `.download-${id}.tar.gz`);
    const stagePath = join(opts.guiDir, `.stage-${id}`);
    const finalPath = join(opts.guiDir, offer.version);
    const cleanup = async (): Promise<void> => {
        await rm(archivePath, { force: true }).catch(() => undefined);
        await rm(stagePath, { recursive: true, force: true }).catch(() => undefined);
    };

    const installed = await download(offer, archivePath, opts, onProgress)
        .andThen(() => extract(archivePath, stagePath, opts.maxExtractedBytes ?? DEFAULT_MAX_EXTRACTED_BYTES))
        .andThen(() =>
            ResultAsync.fromPromise(
                (async () => {
                    await rm(finalPath, { recursive: true, force: true });
                    await rename(stagePath, finalPath);
                })(),
                (cause): BundleError => ({ type: "extract_failed", message: `Cannot move the bundle to ${finalPath}: ${describeCause(cause)}` }),
            ),
        );
    await cleanup();
    if (installed.isErr()) return err(installed.error);
    await removeOthers(opts.guiDir, [offer.version, ...keep]);
    return ok(finalPath);
}

/** Stream the archive to `path` with a running SHA-256, and stop at the byte limit. */
function download(
    offer: BundleOffer,
    path: string,
    opts: BundleOpts,
    onProgress: ((event: DownloadProgress) => void) | undefined,
): ResultAsync<void, BundleError> {
    return ResultAsync.fromPromise(
        (async (): Promise<Result<void, BundleError>> => {
            // A presigned URL names the object itself. A redirect would leave the origin that the check above passed.
            const response = await opts.fetch(offer.url, { redirect: "error", signal: AbortSignal.timeout(opts.timeoutMs) });
            if (!response.ok || response.body === null) {
                // An unread body holds its socket until the timeout. An early return from the read loop below cancels the
                // body through the iterator.
                await response.body?.cancel().catch(() => undefined);
                return err({ type: "download_failed", message: `The download of Inflexa Pro ${offer.version} failed: HTTP ${response.status}.` });
            }
            const declared = declaredContentLength(response);
            reportProgress(onProgress, declared === undefined ? { type: "started" } : { type: "started", declaredBytes: declared });
            const hasher = new Bun.CryptoHasher("sha256");
            const writer = Bun.file(path).writer();
            const body = response.body;
            let bytes = 0;
            const streamed = await ResultAsync.fromPromise(
                (async (): Promise<Result<void, BundleError>> => {
                    for await (const chunk of body) {
                        bytes += chunk.byteLength;
                        if (bytes > opts.maxBytes) {
                            return err({ type: "too_large", message: `The bundle of Inflexa Pro ${offer.version} is larger than ${opts.maxBytes} bytes.` });
                        }
                        hasher.update(chunk);
                        // A full disk is not a stopped download: the page must not offer a new download for it. The sink can throw,
                        // and `Promise.try` makes the throw a rejection.
                        const written = await ResultAsync.fromPromise(
                            Promise.try(() => writer.write(chunk)),
                            (cause) => cause,
                        );
                        if (written.isErr()) return err(writeFailed(path, written.error));
                        reportProgress(onProgress, { type: "bytes", bytes: chunk.byteLength });
                    }
                    return ok(undefined);
                })(),
                (cause): BundleError => ({ type: "download_failed", message: `The download of Inflexa Pro ${offer.version} failed: ${describeCause(cause)}` }),
            ).andThen((result) => result);
            // The sink holds a buffer, thus a full disk can show at a write or at the last flush. The sink throws, and `Promise.try`
            // makes the throw a rejection. The failure of the stream wins.
            const ended = await ResultAsync.fromPromise(
                Promise.try(() => writer.end()),
                (cause) => cause,
            );
            if (streamed.isErr()) return err(streamed.error);
            if (ended.isErr()) return err(writeFailed(path, ended.error));
            const digest = hasher.digest("hex");
            if (digest !== offer.sha256) {
                return err({
                    type: "hash_mismatch",
                    message: `The bundle of Inflexa Pro ${offer.version} failed the integrity check (SHA-256 ${digest}, expected ${offer.sha256}). Nothing was installed.`,
                });
            }
            reportProgress(onProgress, { type: "completed", bytes });
            return ok(undefined);
        })(),
        (cause): BundleError => ({ type: "download_failed", message: `The download of Inflexa Pro ${offer.version} failed: ${describeCause(cause)}` }),
    ).andThen((result) => result);
}

function writeFailed(path: string, cause: unknown): BundleError {
    return { type: "write_failed", message: `Cannot write the bundle of Inflexa Pro to ${path}: ${describeCause(cause)}` };
}

function isGzip(bytes: Uint8Array): boolean {
    return bytes.byteLength >= 2 && bytes[0] === 0x1f && bytes[1] === 0x8b;
}

/** Reject an archive whose decompressed tar stream exceeds `maxBytes` without buffering the stream. */
async function checkExtractedSize(bytes: Uint8Array<ArrayBuffer>, maxBytes: number): Promise<Result<void, BundleError>> {
    if (!isGzip(bytes)) {
        if (bytes.byteLength > maxBytes) {
            return err({ type: "too_large", message: `The unpacked bundle of Inflexa Pro is larger than ${maxBytes} bytes.` });
        }
        return ok(undefined);
    }
    const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
    const reader = stream.getReader();
    let total = 0;
    try {
        for (let chunk = await reader.read(); !chunk.done; chunk = await reader.read()) {
            total += chunk.value.byteLength;
            if (total > maxBytes) {
                await reader.cancel().catch(() => undefined);
                return err({ type: "too_large", message: `The unpacked bundle of Inflexa Pro is larger than ${maxBytes} bytes.` });
            }
        }
        return ok(undefined);
    } catch (cause) {
        return err({ type: "extract_failed", message: `The bundle of Inflexa Pro does not extract: ${describeCause(cause)}` });
    }
}

/**
 * Extract the archive into `stagePath` with `Bun.Archive`, which writes each entry inside the target: it refuses an
 * absolute path, removes each `..` part, skips a symbolic link whose target leaves the folder, and skips each hard
 * link (Bun 1.4; a test pins each of these). The archive needs
 * its bytes in memory, which the download limit bounds, and its unpacked size is checked before extraction. The root
 * of the bundle must hold `index.html` as a file.
 */
function extract(archivePath: string, stagePath: string, maxExtractedBytes: number): ResultAsync<void, BundleError> {
    return ResultAsync.fromPromise(
        (async (): Promise<Result<void, BundleError>> => {
            const bytes = await Bun.file(archivePath).bytes();
            const sizeCheck = await checkExtractedSize(bytes, maxExtractedBytes);
            if (sizeCheck.isErr()) return err(sizeCheck.error);
            await new Bun.Archive(bytes).extract(stagePath);
            const index = join(stagePath, "index.html");
            if (!existsSync(index) || !lstatSync(index).isFile()) {
                return err({ type: "extract_failed", message: "The bundle of Inflexa Pro has no index.html at its root. Nothing was installed." });
            }
            return ok(undefined);
        })(),
        (cause): BundleError => ({ type: "extract_failed", message: `The bundle of Inflexa Pro does not extract: ${describeCause(cause)}` }),
    ).andThen((result) => result);
}

/** Remove each entry of `guiDir` but those of `keep`. A failure stays in the folder, and the next install tries again. */
async function removeOthers(guiDir: string, keep: readonly string[]): Promise<void> {
    const entries = await readdir(guiDir).catch((): string[] => []);
    await Promise.all(
        entries.filter((entry) => !keep.includes(entry)).map((entry) => rm(join(guiDir, entry), { recursive: true, force: true }).catch(() => undefined)),
    );
}
