import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { link, open } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { copyFromDescriptor, copyWarningOf, hashDescriptor, probedLink, readDescriptor, type CopyTarget, type CopyProbeOpts, type LinkCall } from "../link.ts";

let top = "";

beforeEach(() => {
    top = mkdtempSync(join(tmpdir(), "inflexa-link-"));
});

afterEach(() => {
    rmSync(top, { recursive: true, force: true });
});

function sha256(bytes: Buffer | string): string {
    return createHash("sha256").update(bytes).digest("hex");
}

/** Open `path` for a read, give its handle and the size of its `fstat` to `use`, then close it. */
async function withOpen<T>(path: string, use: (handle: Awaited<ReturnType<typeof open>>, size: number) => Promise<T>): Promise<T> {
    const handle = await open(path, "r");
    try {
        return await use(handle, (await handle.stat()).size);
    } finally {
        await handle.close();
    }
}

describe("copyFromDescriptor", () => {
    test("copies the bytes of the open descriptor into a new file of its own inode, with their hash", async () => {
        const source = join(top, "counts.csv");
        writeFileSync(source, "gene,count\nTP53,4\n");
        const target = join(top, "copy");

        const copied = (await withOpen(source, (handle, size) => copyFromDescriptor(handle, size, target)))._unsafeUnwrap();

        expect(copied).toEqual({ size: 18, sha256: sha256("gene,count\nTP53,4\n") });
        expect(readFileSync(target, "utf8")).toBe("gene,count\nTP53,4\n");
        expect(statSync(target, { bigint: true }).ino).not.toBe(statSync(source, { bigint: true }).ino);
    });

    test("stops at the size of the fstat, thus bytes that a writer appends after it stay out", async () => {
        const source = join(top, "counts.csv");
        writeFileSync(source, "0123456789");
        const target = join(top, "copy");

        const copied = (await withOpen(source, (handle) => copyFromDescriptor(handle, 4, target)))._unsafeUnwrap();

        expect(copied).toEqual({ size: 4, sha256: sha256("0123") });
        expect(readFileSync(target, "utf8")).toBe("0123");
    });

    test("an existing target gives `io_failed` and keeps its bytes", async () => {
        const source = join(top, "counts.csv");
        writeFileSync(source, "new");
        const target = join(top, "copy");
        writeFileSync(target, "old");

        const copied = await withOpen(source, (handle, size) => copyFromDescriptor(handle, size, target));

        expect(copied._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "copyFromDescriptor" });
        expect(readFileSync(target, "utf8")).toBe("old");
    });
});

describe("hashDescriptor", () => {
    test("hashes the open descriptor up to the size that it gets", async () => {
        const source = join(top, "counts.csv");
        writeFileSync(source, "0123456789");

        expect((await withOpen(source, (handle) => hashDescriptor(handle, 10)))._unsafeUnwrap()).toEqual({ size: 10, sha256: sha256("0123456789") });
        expect((await withOpen(source, (handle) => hashDescriptor(handle, 3)))._unsafeUnwrap()).toEqual({ size: 3, sha256: sha256("012") });
    });
});

describe("probedLink", () => {
    /** The real link of the file system, with a count of its calls, or a link that fails with `code`. */
    function counted(code: string | null): { call: LinkCall; calls: () => number } {
        let calls = 0;
        return {
            call: async (existing, target) => {
                calls += 1;
                if (code !== null) throw Object.assign(new Error(code), { code });
                await link(existing, target);
            },
            calls: () => calls,
        };
    }

    test("a sources dir that links answers true after one probe link, and the probe files go (scenario: A file system that cannot link is probed once)", async () => {
        const sources = join(top, "sources");
        const call = counted(null);
        const probed = probedLink(sources, call.call);

        expect([await probed.links(), await probed.links()]).toEqual([true, true]);
        expect(call.calls()).toBe(1);
        expect(readdirSync(sources)).toEqual([]);
        // win32 keeps no POSIX mode, and the CLI sets none there.
        if (process.platform !== "win32") expect(statSync(sources).mode & 0o777).toBe(0o700);
    });

    test("a sources dir that cannot link answers false after one failed probe link", async () => {
        const sources = join(top, "sources");
        const call = counted("ENOTSUP");
        const probed = probedLink(sources, call.call);

        expect([await probed.links(), await probed.links()]).toEqual([false, false]);
        expect(call.calls()).toBe(1);
        expect(readdirSync(sources)).toEqual([]);
    });

    test("a sources dir that cannot be made answers false and makes no link", async () => {
        writeFileSync(join(top, "file"), "x");
        const call = counted(null);

        expect(await probedLink(join(top, "file", "sources"), call.call).links()).toBe(false);
        expect(call.calls()).toBe(0);
    });
});

describe("copyWarningOf", () => {
    const linking: CopyProbeOpts = { sourcesDir: "/sources", links: () => Promise.resolve(true), deviceOf: () => Promise.resolve(1) };

    test("no warning when the sources dir links and each path is on its device", async () => {
        expect(await copyWarningOf(["/data/a", "/data/b"], linking)).toBeNull();
    });

    test("no warning and no probe for no path", async () => {
        let probes = 0;
        const counting: CopyProbeOpts = {
            ...linking,
            links: () => {
                probes += 1;
                return Promise.resolve(false);
            },
        };
        expect(await copyWarningOf([], counting)).toBeNull();
        expect(probes).toBe(0);
    });

    test("a sources dir that cannot link warns that staging copies each file", async () => {
        const warning = await copyWarningOf(["/data/a"], { ...linking, links: () => Promise.resolve(false) });
        expect(warning?.text).toContain("cannot link files");
        expect(warning?.text).toContain("copies each file");
        expect(warning?.paths).toEqual(["/data/a"]);
    });

    test("a path on another device than the sources dir is named in the warning, and a path on the device is not", async () => {
        const devices: Record<string, number> = { "/sources": 1, "/data/a": 1, "/Volumes/ext/b": 7 };
        const warning = await copyWarningOf(["/data/a", "/Volumes/ext/b"], { ...linking, deviceOf: (path) => Promise.resolve(devices[path] ?? null) });
        expect(warning?.text).toContain("/Volumes/ext/b is on another volume");
        expect(warning?.text).not.toContain("/data/a");
        expect(warning?.paths).toEqual(["/Volumes/ext/b"]);
    });

    test("a mixed add names each path that staging copies: another volume, and an item with uncopied files", async () => {
        const devices: Record<string, number> = { "/sources": 1, "/data/a": 1, "/data/b": 1, "/Volumes/ext/c": 7 };
        const warning = await copyWarningOf(
            ["/data/a", "/data/b", "/Volumes/ext/c"],
            { ...linking, deviceOf: (path) => Promise.resolve(devices[path] ?? null) },
            new Set(["/data/b"]),
        );
        expect(warning?.text).toContain("/Volumes/ext/c is on another volume");
        expect(warning?.text).toContain("could not link some files of /data/b");
        expect(warning?.text).not.toContain("/data/a");
        expect(warning?.paths).toEqual(["/Volumes/ext/c", "/data/b"]);
    });

    test("a path whose stat fails gives no warning of its own", async () => {
        const devices: Record<string, number> = { "/sources": 1 };
        expect(await copyWarningOf(["/gone"], { ...linking, deviceOf: (path) => Promise.resolve(devices[path] ?? null) })).toBeNull();
    });
});

describe("readDescriptor", () => {
    test("a short write of the target is completed: the copy holds each byte that the hash read", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-short-write-"));
        try {
            writeFileSync(join(dir, "a.csv"), "abcdef");
            const copy = Buffer.alloc(6);
            // A target that writes at most 3 bytes for each call, as a write to a full pipe or a network file system can.
            const target: CopyTarget = {
                write: (buffer: Buffer, offset: number, length: number, position: number) => {
                    const n = Math.min(3, length);
                    buffer.copy(copy, position, offset, offset + n);
                    return Promise.resolve({ bytesWritten: n });
                },
            };
            const source = await open(join(dir, "a.csv"), "r");
            try {
                const read = await readDescriptor(source, 6, target);
                expect(read.size).toBe(6);
                expect(copy.toString()).toBe("abcdef");
            } finally {
                await source.close();
            }
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });

    test("a zero-byte write throws instead of returning a truncated digest", async () => {
        const sourceFile = join(top, "a.csv");
        writeFileSync(sourceFile, "abcdef");
        const stalled: CopyTarget = {
            write: () => Promise.resolve({ bytesWritten: 0 }),
        };
        const source = await open(sourceFile, "r");
        try {
            await expect(readDescriptor(source, 6, stalled)).rejects.toThrow("short write");
        } finally {
            await source.close();
        }
    });
});
