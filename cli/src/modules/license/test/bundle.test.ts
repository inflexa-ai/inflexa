import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, relative, resolve, dirname, isAbsolute } from "node:path";

import { randomUUIDv7 } from "bun";
import { z } from "zod";

import type { DownloadProgress } from "../../../lib/download.ts";
import { fakeHttp, fixtureArchive, TEST_BUCKET_URL, type FakeHttp } from "../../../test_support/license.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { installBundle, installedBundle, isReleaseTag, type BundleOpts } from "../bundle.ts";
import type { BundleOffer } from "../nexus.ts";

const FILES = { "index.html": "<!doctype html><title>Inflexa Pro</title>", "assets/index-a1b2.js": "console.log(1);" };

let base: string;
let dataDir: string;
let guiDir: string;
let outside: string;

beforeEach(() => {
    base = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-bundle-")));
    dataDir = join(base, "data");
    guiDir = join(dataDir, "gui");
    outside = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-bundle-outside-")));
});

afterEach(() => {
    rmSync(base, { recursive: true, force: true });
    rmSync(outside, { recursive: true, force: true });
});

function opts(http: FakeHttp, maxBytes = 1024 * 1024): BundleOpts {
    return { fetch: http.fetch, guiDir, maxBytes, maxExtractedBytes: 512 * 1024 * 1024, timeoutMs: 5_000 };
}

/** A bucket that serves `bytes` at each URL. */
function bucket(bytes: Uint8Array<ArrayBuffer>): FakeHttp {
    return fakeHttp(() => new Response(bytes));
}

function offerOf(version: string, sha256: string): BundleOffer {
    return { version, sha256, url: `${TEST_BUCKET_URL}/${version}.tar.gz?sig=abc` };
}

function sha256Of(bytes: Uint8Array): string {
    return new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
}

/** One entry of a hand-made tar archive. `Bun.Archive` cannot write a `..` name, an absolute name, or a symbolic link. */
type TarEntry =
    | { readonly name: string; readonly type: "file"; readonly body: string }
    | { readonly name: string; readonly type: "symlink" | "hardlink"; readonly target: string };

/** A ustar archive of `entries`, gzipped, as a hostile bundle would hold it. */
function hostileArchive(entries: readonly TarEntry[]): Uint8Array<ArrayBuffer> {
    const encoder = new TextEncoder();
    const blocks: Uint8Array[] = [];
    for (const entry of entries) {
        const body = encoder.encode(entry.type === "file" ? entry.body : "");
        const header = new Uint8Array(512);
        const put = (text: string, offset: number, length: number): void => header.set(encoder.encode(text).subarray(0, length), offset);
        put(entry.name, 0, 100);
        put("0000644\0", 100, 8);
        put("0000000\0", 108, 8);
        put("0000000\0", 116, 8);
        put(`${body.length.toString(8).padStart(11, "0")}\0`, 124, 12);
        put("00000000000\0", 136, 12);
        put(" ".repeat(8), 148, 8);
        put({ file: "0", hardlink: "1", symlink: "2" }[entry.type], 156, 1);
        if (entry.type !== "file") put(entry.target, 157, 100);
        put("ustar\0", 257, 6);
        put("00", 263, 2);
        const checksum = header.reduce((sum, byte) => sum + byte, 0);
        put(`${checksum.toString(8).padStart(6, "0")}\0 `, 148, 8);
        blocks.push(header);
        const padded = new Uint8Array(Math.ceil(body.length / 512) * 512);
        padded.set(body);
        blocks.push(padded);
    }
    blocks.push(new Uint8Array(1024));
    return Bun.gzipSync(Bun.concatArrayBuffers(blocks, Infinity, true));
}

/** Each path under `dir`, with each symbolic link and its target. */
function walk(dir: string): { path: string; link: string | null }[] {
    const found: { path: string; link: string | null }[] = [];
    for (const name of readdirSync(dir)) {
        const path = join(dir, name);
        const stats = lstatSync(path);
        if (stats.isSymbolicLink()) {
            found.push({ path, link: realpathOrTarget(path) });
        } else {
            found.push({ path, link: null });
            if (stats.isDirectory()) found.push(...walk(path));
        }
    }
    return found;
}

function realpathOrTarget(path: string): string {
    try {
        return realpathSync(path);
    } catch {
        // A dangling link: its target as text, resolved against its folder.
        return resolve(dirname(path), readlinkSync(path));
    }
}

function isInside(root: string, path: string): boolean {
    const rel = relative(root, path);
    return rel === "" || (!rel.startsWith("..") && !isAbsolute(rel));
}

describe("isReleaseTag", () => {
    test("accepts a release tag and a prerelease tag", () => {
        for (const tag of ["v1.2.3", "v0.0.0", "v10.20.30", "v1.2.3-rc.1", "v1.2.3-beta-2"]) expect(isReleaseTag(tag)).toBe(true);
    });

    test("refuses each other form", () => {
        for (const tag of ["", "v", "1.2.3", "v1.2", "v1.2.3.4", "v1.2.x", "../x", "v1.2.3/../../x", "v1.2.3-", "v1.2.3-a/b", "V1.2.3", "v1..3"]) {
            expect(isReleaseTag(tag)).toBe(false);
        }
    });
});

describe("installBundle", () => {
    test("a SHA-256 that matches installs to <guiDir>/<version>/", async () => {
        const archive = await fixtureArchive(FILES);
        const root = await awaitOk(installBundle(offerOf("v1.2.3", archive.sha256), opts(bucket(archive.bytes))));
        expect(root).toBe(join(guiDir, "v1.2.3"));
        expect(readFileSync(join(root, "index.html"), "utf8")).toBe(FILES["index.html"]);
        expect(readFileSync(join(root, "assets", "index-a1b2.js"), "utf8")).toBe(FILES["assets/index-a1b2.js"]);
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
        expect(installedBundle("v1.2.3", { guiDir })).toBe(root);
    });

    test("an old version: after the install of v1.3.0, the folder holds only v1.3.0", async () => {
        mkdirSync(join(guiDir, "v1.2.3"), { recursive: true });
        writeFileSync(join(guiDir, "v1.2.3", "index.html"), "old");
        mkdirSync(join(guiDir, ".stage-left-over"));
        writeFileSync(join(guiDir, ".download-left-over.tar.gz"), "x");
        const archive = await fixtureArchive(FILES);
        await awaitOk(installBundle(offerOf("v1.3.0", archive.sha256), opts(bucket(archive.bytes))));
        expect(readdirSync(guiDir)).toEqual(["v1.3.0"]);
    });

    test("an update keeps the served folder: after the install of v1.3.0 beside the served v1.2.3, the folder holds both", async () => {
        mkdirSync(join(guiDir, "v1.1.0"), { recursive: true });
        writeFileSync(join(guiDir, "v1.1.0", "index.html"), "older");
        mkdirSync(join(guiDir, "v1.2.3"), { recursive: true });
        writeFileSync(join(guiDir, "v1.2.3", "index.html"), "served");
        const archive = await fixtureArchive(FILES);
        await awaitOk(installBundle(offerOf("v1.3.0", archive.sha256), opts(bucket(archive.bytes)), undefined, ["v1.2.3"]));
        expect(readdirSync(guiDir).toSorted()).toEqual(["v1.2.3", "v1.3.0"]);
        expect(readFileSync(join(guiDir, "v1.2.3", "index.html"), "utf8")).toBe("served");
    });

    test("the download refuses a redirect: the check of the offer URL holds for the bytes", async () => {
        const archive = await fixtureArchive(FILES);
        const http = bucket(archive.bytes);
        await awaitOk(installBundle(offerOf("v1.2.3", archive.sha256), opts(http)));
        expect(http.requests.map((r) => r.redirect)).toEqual(["error"]);
    });

    test("an offer URL that is not https downloads nothing, also on a loopback host", async () => {
        const archive = await fixtureArchive(FILES);
        const http = bucket(archive.bytes);
        for (const url of ["http://bucket.example/bundle", "http://127.0.0.1/bundle", "file:///etc/passwd"]) {
            const error = (await installBundle({ version: "v1.2.3", sha256: archive.sha256, url }, opts(http)))._unsafeUnwrapErr();
            expect({ url, type: error.type }).toEqual({ url, type: "invalid_offer" });
        }
        expect(http.requests).toEqual([]);
        expect(existsSync(dataDir)).toBe(false);
    });

    test("the download sends no credential and no install ID", async () => {
        const archive = await fixtureArchive(FILES);
        const http = bucket(archive.bytes);
        await awaitOk(installBundle(offerOf("v1.2.3", archive.sha256), opts(http)));
        expect(http.requests).toHaveLength(1);
        const headers = http.requests[0]?.headers;
        for (const name of ["Authorization", "X-Inflexa-License-Key", "X-Inflexa-Install-ID", "X-Inflexa-CLI-Version", "Cookie"]) {
            expect(headers?.has(name)).toBe(false);
        }
    });

    test("a file that does not match: the install writes nothing, keeps the old bundle, and names the integrity check", async () => {
        mkdirSync(join(guiDir, "v1.2.3"), { recursive: true });
        writeFileSync(join(guiDir, "v1.2.3", "index.html"), "old");
        const archive = await fixtureArchive(FILES);
        const error = (await installBundle(offerOf("v1.3.0", "0".repeat(64)), opts(bucket(archive.bytes))))._unsafeUnwrapErr();
        expect(error.type).toBe("hash_mismatch");
        expect(error.message).toContain("integrity check");
        expect(error.message).toContain(archive.sha256);
        expect(readdirSync(guiDir)).toEqual(["v1.2.3"]);
    });

    test("a bad version: `../x` downloads nothing and writes nothing to the data folder", async () => {
        const archive = await fixtureArchive(FILES);
        const http = bucket(archive.bytes);
        const error = (await installBundle(offerOf("../x", archive.sha256), opts(http)))._unsafeUnwrapErr();
        expect(error.type).toBe("invalid_offer");
        expect(http.requests).toEqual([]);
        expect(existsSync(dataDir)).toBe(false);
    });

    test("a SHA-256 that is not 64 lowercase hex characters, or a URL that does not parse, downloads nothing", async () => {
        const archive = await fixtureArchive(FILES);
        const http = bucket(archive.bytes);
        const offers: BundleOffer[] = [
            offerOf("v1.2.3", archive.sha256.toUpperCase()),
            offerOf("v1.2.3", archive.sha256.slice(1)),
            offerOf("v1.2.3", `${archive.sha256}0`),
            { version: "v1.2.3", sha256: archive.sha256, url: "not a url" },
        ];
        for (const offer of offers) expect((await installBundle(offer, opts(http)))._unsafeUnwrapErr().type).toBe("invalid_offer");
        expect(http.requests).toEqual([]);
        expect(existsSync(dataDir)).toBe(false);
    });

    test("an archive without index.html at its root installs nothing", async () => {
        const archive = await fixtureArchive({ "dist/index.html": "<html></html>", "assets/a.js": "1" });
        const error = (await installBundle(offerOf("v1.2.3", archive.sha256), opts(bucket(archive.bytes))))._unsafeUnwrapErr();
        expect(error).toEqual({ type: "extract_failed", message: "The bundle of Inflexa Pro has no index.html at its root. Nothing was installed." });
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("an archive whose index.html is a link installs nothing", async () => {
        const bytes = hostileArchive([
            { name: "real.html", type: "file", body: "<html></html>" },
            { name: "index.html", type: "symlink", target: "real.html" },
        ]);
        const error = (await installBundle(offerOf("v1.2.3", sha256Of(bytes)), opts(bucket(bytes))))._unsafeUnwrapErr();
        expect(error.type).toBe("extract_failed");
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("bytes that are not an archive install nothing", async () => {
        const bytes = new TextEncoder().encode("<html>an error page of the bucket</html>");
        const error = (await installBundle(offerOf("v1.2.3", sha256Of(bytes)), opts(bucket(bytes))))._unsafeUnwrapErr();
        expect(error.type).toBe("extract_failed");
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("the download reports its progress: the declared size, each chunk, and the end", async () => {
        const archive = await fixtureArchive(FILES);
        const events: DownloadProgress[] = [];
        const http = fakeHttp(() => new Response(archive.bytes, { headers: { "content-length": String(archive.bytes.length) } }));
        await awaitOk(installBundle(offerOf("v1.2.3", archive.sha256), opts(http), (event) => events.push(event)));
        expect(events[0]).toEqual({ type: "started", declaredBytes: archive.bytes.length });
        expect(events.at(-1)).toEqual({ type: "completed", bytes: archive.bytes.length });
        const chunks = events.filter((event) => event.type === "bytes");
        expect(chunks.reduce((sum, event) => sum + event.bytes, 0)).toBe(archive.bytes.length);
    });

    test("a write that fails in the middle of the download is write_failed, not a stopped download", async () => {
        // A full disk cannot be made in a test. A file size limit with SIGXFSZ ignored gives the same EFBIG on a write.
        const child = Bun.spawn(
            ["sh", "-c", 'trap "" XFSZ; ulimit -f 1024; exec "$0" run "$1" "$2"', process.execPath, join(import.meta.dir, "bundle_write_child.ts"), guiDir],
            {
                env: { ...Bun.env, XDG_CONFIG_HOME: join(base, "config"), XDG_DATA_HOME: join(base, "data") },
                stdout: "pipe",
                stderr: "pipe",
            },
        );
        const [stdout, stderr, exitCode] = await Promise.all([new Response(child.stdout).text(), new Response(child.stderr).text(), child.exited]);
        expect({ exitCode, stderr }).toEqual({ exitCode: 0, stderr: "" });
        const outcome = JSON.parseWith(stdout, z.object({ type: z.string(), progressBytes: z.number() }));
        expect(outcome?.type).toBe("write_failed");
        expect(outcome?.progressBytes).toBeGreaterThan(0);
    });

    test("an HTTP error of the bucket reports no progress", async () => {
        const events: DownloadProgress[] = [];
        const error = (
            await installBundle(offerOf("v1.2.3", "a".repeat(64)), opts(fakeHttp(() => new Response("expired", { status: 403 }))), (event) =>
                events.push(event),
            )
        )._unsafeUnwrapErr();
        expect(error.type).toBe("download_failed");
        expect(events).toEqual([]);
    });

    test("an observer of the progress that throws does not stop the install", async () => {
        const archive = await fixtureArchive(FILES);
        const root = await awaitOk(
            installBundle(offerOf("v1.2.3", archive.sha256), opts(bucket(archive.bytes)), () => {
                throw new Error("the observer broke");
            }),
        );
        expect(root).toBe(join(guiDir, "v1.2.3"));
    });

    test("an HTTP error of the bucket, and a network failure, install nothing", async () => {
        const archive = await fixtureArchive(FILES);
        const denied = (
            await installBundle(offerOf("v1.2.3", archive.sha256), opts(fakeHttp(() => new Response("expired", { status: 403 }))))
        )._unsafeUnwrapErr();
        expect(denied).toEqual({ type: "download_failed", message: "The download of Inflexa Pro v1.2.3 failed: HTTP 403." });
        const failed = (
            await installBundle(offerOf("v1.2.3", archive.sha256), opts(fakeHttp(() => Promise.reject(new TypeError("socket closed")))))
        )._unsafeUnwrapErr();
        expect(failed.type).toBe("download_failed");
        expect(failed.message).toContain("socket closed");
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("the byte limit: an archive of the limit installs, and one byte more stops the download", async () => {
        const archive = await fixtureArchive(FILES);
        await awaitOk(installBundle(offerOf("v1.2.3", archive.sha256), opts(bucket(archive.bytes), archive.bytes.length)));
        rmSync(guiDir, { recursive: true });
        const error = (await installBundle(offerOf("v1.2.3", archive.sha256), opts(bucket(archive.bytes), archive.bytes.length - 1)))._unsafeUnwrapErr();
        expect(error).toEqual({ type: "too_large", message: `The bundle of Inflexa Pro v1.2.3 is larger than ${archive.bytes.length - 1} bytes.` });
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("a cancel of the body that rejects still gives the HTTP error of the download", async () => {
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new TextEncoder().encode("<Error>AccessDenied</Error>"));
            },
            cancel() {
                return Promise.reject(new Error("the socket is gone"));
            },
        });
        const error = (await installBundle(offerOf("v1.2.3", "a".repeat(64)), opts(fakeHttp(() => new Response(body, { status: 403 })))))._unsafeUnwrapErr();
        expect(error).toEqual({ type: "download_failed", message: "The download of Inflexa Pro v1.2.3 failed: HTTP 403." });
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("an HTTP error of the bucket cancels the body that the server does not read", async () => {
        let cancelled = false;
        const body = new ReadableStream<Uint8Array>({
            pull(controller) {
                controller.enqueue(new TextEncoder().encode("<Error>AccessDenied</Error>"));
            },
            cancel() {
                cancelled = true;
            },
        });
        const error = (await installBundle(offerOf("v1.2.3", "a".repeat(64)), opts(fakeHttp(() => new Response(body, { status: 403 })))))._unsafeUnwrapErr();
        expect(error).toEqual({ type: "download_failed", message: "The download of Inflexa Pro v1.2.3 failed: HTTP 403." });
        expect(cancelled).toBe(true);
    });

    test("the byte limit stops a download that does not end, and the server reads no more of it", async () => {
        let pulls = 0;
        let cancelled = false;
        const endless = new ReadableStream<Uint8Array>({
            pull(controller) {
                pulls += 1;
                controller.enqueue(new Uint8Array(1024));
            },
            cancel() {
                cancelled = true;
            },
        });
        const error = (
            await installBundle(
                offerOf("v1.2.3", "a".repeat(64)),
                opts(
                    fakeHttp(() => new Response(endless)),
                    10 * 1024,
                ),
            )
        )._unsafeUnwrapErr();
        expect(error.type).toBe("too_large");
        expect(error.message).toContain("larger than");
        // The highWaterMark of the stream lets it read one chunk ahead of the loop.
        expect(pulls).toBeLessThanOrEqual(13);
        expect(cancelled).toBe(true);
        expect(readdirSync(guiDir)).toEqual([]);
    });

    test("the unpacked byte limit stops extraction of an archive that expands past the bound", async () => {
        const payload = new Uint8Array(2 * 1024 * 1024);
        const bytes = await new Bun.Archive({ "index.html": "<html></html>", "big.bin": payload }, { compress: "gzip" }).bytes();
        expect(bytes.byteLength).toBeLessThan(256 * 1024);
        const error = (await installBundle(offerOf("v1.2.3", sha256Of(bytes)), { ...opts(bucket(bytes)), maxExtractedBytes: 1024 * 1024 }))._unsafeUnwrapErr();
        expect(error.type).toBe("too_large");
        expect(readdirSync(guiDir)).toEqual([]);
    });
});

describe("the extract of a hostile archive", () => {
    test("an entry that leaves the folder: `../evil` and `/tmp/evil` write nothing outside <data>/gui/", async () => {
        const absolute = join("/tmp", `inflexa-evil-${randomUUIDv7()}`);
        const bytes = hostileArchive([
            { name: "index.html", type: "file", body: "<html></html>" },
            { name: "../evil", type: "file", body: "x" },
            { name: "../../evil", type: "file", body: "x" },
            { name: absolute, type: "file", body: "x" },
        ]);
        // Bun.Archive drops the `..` parts and the leading `/`, thus the entries land inside and the install goes on.
        await awaitOk(installBundle(offerOf("v1.2.3", sha256Of(bytes)), opts(bucket(bytes))));
        expect(existsSync(absolute)).toBe(false);
        expect(existsSync(join(dataDir, "evil"))).toBe(false);
        expect(existsSync(join(base, "evil"))).toBe(false);
        expect(readdirSync(dataDir)).toEqual(["gui"]);
        for (const entry of walk(guiDir)) expect(isInside(guiDir, entry.path)).toBe(true);
    });

    test("a symbolic link that leaves the folder: a link `d` to a folder outside, an entry `d/x`, and a link to ../../license-key", async () => {
        mkdirSync(dataDir, { recursive: true });
        writeFileSync(join(dataDir, "license-key"), "lk_secret\n");
        const planted = `inflexa-planted-${randomUUIDv7()}`;
        const bytes = hostileArchive([
            { name: "index.html", type: "file", body: "<html></html>" },
            { name: "d", type: "symlink", target: outside },
            { name: "d/x", type: "file", body: "planted" },
            { name: "k", type: "symlink", target: "../../license-key" },
            { name: "abs", type: "symlink", target: "/tmp" },
            { name: `abs/${planted}`, type: "file", body: "planted" },
        ]);
        await awaitOk(installBundle(offerOf("v1.2.3", sha256Of(bytes)), opts(bucket(bytes))));
        expect(readdirSync(outside)).toEqual([]);
        expect(existsSync(join("/tmp", planted))).toBe(false);
        expect(readFileSync(join(dataDir, "license-key"), "utf8")).toBe("lk_secret\n");
        for (const entry of walk(guiDir)) {
            expect(isInside(guiDir, entry.path)).toBe(true);
            if (entry.link !== null) expect(isInside(join(guiDir, "v1.2.3"), entry.link)).toBe(true);
        }
    });

    test("a hard link that leaves the folder: `../outside.txt`, an absolute path, and `../../outside.txt` link to no file outside", async () => {
        mkdirSync(dataDir, { recursive: true });
        const dataFile = join(dataDir, "outside.txt");
        writeFileSync(dataFile, "data");
        const outsideFile = join(outside, "secret.txt");
        writeFileSync(outsideFile, "secret");
        const hostsLinks = statSync("/etc/hosts").nlink;
        const bytes = hostileArchive([
            { name: "index.html", type: "file", body: "<html></html>" },
            { name: "h1", type: "hardlink", target: "../outside.txt" },
            { name: "h2", type: "hardlink", target: "/etc/hosts" },
            { name: "h3", type: "hardlink", target: "../../outside.txt" },
            { name: "h4", type: "hardlink", target: outsideFile },
        ]);
        // Bun.Archive skips each hard-link entry, thus the install goes on with index.html only.
        await awaitOk(installBundle(offerOf("v1.2.3", sha256Of(bytes)), opts(bucket(bytes))));
        const root = join(guiDir, "v1.2.3");
        expect(readdirSync(root)).toEqual(["index.html"]);
        const shared = walk(guiDir).filter((entry) => lstatSync(entry.path).isFile() && lstatSync(entry.path).nlink > 1);
        expect(shared).toEqual([]);
        expect(statSync(dataFile).nlink).toBe(1);
        expect(statSync(outsideFile).nlink).toBe(1);
        expect(statSync("/etc/hosts").nlink).toBe(hostsLinks);
    });
});
