import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { isReadableBy, isWritableBy, lookAtPath, readBoundedFromHandle, readRegularFileBounded, type PositionedReader, type ProcessIdentity } from "../fs.ts";

// Only the three fields that `isReadableBy` and `isWritableBy` read: constructing a real `Stats`
// means touching the filesystem, which would test the OS rather than the class resolution.
function statLike(mode: number, uid: number, gid: number): Pick<Stats, "mode" | "uid" | "gid"> {
    return { mode, uid, gid };
}

const ME: ProcessIdentity = { uid: 501, gid: 20, groups: [20, 12] };

describe("isReadableBy", () => {
    test("the owner class decides for the owner, and it can DENY", () => {
        expect(isReadableBy(statLike(0o600, 501, 20), ME)).toBe(true);
        // POSIX resolves exactly one class: matching the owner means the group and other bits are
        // never consulted, so a 0044 file owned by this user is unreadable to it despite `r` twice.
        expect(isReadableBy(statLike(0o044, 501, 20), ME)).toBe(false);
    });

    test("the group class covers a supplementary group, not just the effective gid", () => {
        expect(isReadableBy(statLike(0o040, 0, 20), ME)).toBe(true);
        // gid 12 is supplementary — reachable only through `getgroups()`.
        expect(isReadableBy(statLike(0o040, 0, 12), ME)).toBe(true);
        expect(isReadableBy(statLike(0o040, 0, 99), ME)).toBe(false);
    });

    test("the other class is the fallback for an unrelated file", () => {
        expect(isReadableBy(statLike(0o004, 0, 0), ME)).toBe(true);
        expect(isReadableBy(statLike(0o600, 0, 0), ME)).toBe(false);
    });

    test("root reads regardless of the bits", () => {
        const root: ProcessIdentity = { uid: 0, gid: 0, groups: [0] };
        expect(isReadableBy(statLike(0o000, 501, 20), root)).toBe(true);
    });

    test("the file type bits do not leak into the decision", () => {
        // A real `st_mode` carries S_IFDIR/S_IFREG above the permission bits; masking must ignore them.
        const dirMode = 0o040000 | 0o750;
        expect(isReadableBy(statLike(dirMode, 501, 20), ME)).toBe(true);
        expect(isReadableBy(statLike(0o040000 | 0o310, 501, 20), ME)).toBe(false);
    });
});

describe("isWritableBy", () => {
    test("the owner class decides for the owner, and it can DENY", () => {
        expect(isWritableBy(statLike(0o600, 501, 20), ME)).toBe(true);
        expect(isWritableBy(statLike(0o466, 501, 20), ME)).toBe(false);
    });

    test("the group class covers a supplementary group, not just the effective gid", () => {
        expect(isWritableBy(statLike(0o020, 0, 20), ME)).toBe(true);
        expect(isWritableBy(statLike(0o020, 0, 12), ME)).toBe(true);
        expect(isWritableBy(statLike(0o020, 0, 99), ME)).toBe(false);
    });

    test("the other class is the fallback for an unrelated file", () => {
        expect(isWritableBy(statLike(0o002, 0, 0), ME)).toBe(true);
        expect(isWritableBy(statLike(0o600, 0, 0), ME)).toBe(false);
    });

    test("root writes regardless of the bits", () => {
        const root: ProcessIdentity = { uid: 0, gid: 0, groups: [0] };
        expect(isWritableBy(statLike(0o000, 501, 20), root)).toBe(true);
    });

    test("a read bit does not grant a write", () => {
        expect(isWritableBy(statLike(0o444, 501, 20), ME)).toBe(false);
        expect(isWritableBy(statLike(0o040000 | 0o755, 501, 20), ME)).toBe(true);
    });
});

describe("lookAtPath", () => {
    const failing = (code: string) => (): Promise<never> => Promise.reject(Object.assign(new Error(code), { code }));

    test("only an answer that nothing is there is `gone`, and each other failure is `unreadable`", async () => {
        const codes = ["ENOENT", "ENOTDIR", "EACCES", "EPERM", "EIO", "ESTALE", "ETIMEDOUT", "EMFILE", "ELOOP"];
        const looks = await Promise.all(codes.map((code) => lookAtPath(`/x/${code}`, failing(code))));
        expect(looks).toEqual(["gone", "gone", ...codes.slice(2).map(() => "unreadable" as const)]);
        expect(await lookAtPath("/x/no-code", () => Promise.reject(new Error("no code")))).toBe("unreadable");
        expect(await lookAtPath("/x/there", () => Promise.resolve({}))).toBe("there");
    });

    test("looks at one path that does not answer share one read, and a later look reads again", async () => {
        const answer = Promise.withResolvers<unknown>();
        let reads = 0;
        const look = (): Promise<unknown> => {
            reads += 1;
            return answer.promise;
        };
        const both = [lookAtPath("/x/hung", look), lookAtPath("/x/hung", look)];
        expect(reads).toBe(1);
        answer.resolve({});
        expect(await Promise.all(both)).toEqual(["there", "there"]);
        await lookAtPath("/x/hung", look);
        expect(reads).toBe(2);
    });
});

describe("readRegularFileBounded", () => {
    test("reads a file of more than one chunk to its end, at the bound", async () => {
        const dir = mkdtempSync(join(tmpdir(), "bounded-read-"));
        try {
            const path = join(dir, "large");
            const bytes = Buffer.from(Array.from({ length: 200_000 }, (_, i) => i % 251));
            writeFileSync(path, bytes);

            const read = (await readRegularFileBounded(path, bytes.length))._unsafeUnwrap();
            expect(Buffer.compare(read, bytes)).toBe(0);
            expect((await readRegularFileBounded(path, bytes.length - 1))._unsafeUnwrapErr()).toEqual({ kind: "too_large" });
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

describe("readBoundedFromHandle", () => {
    const content = Buffer.from(Array.from({ length: 70_000 }, (_, i) => i % 251));

    /** A file with `content` that gives at most 64 bytes for each read, and the buffers that the reads got. */
    function shortReader(): { reader: PositionedReader; buffers: Set<Buffer> } {
        const buffers = new Set<Buffer>();
        const read = (buffer: Buffer, offset: number, length: number, position: number): Promise<{ bytesRead: number }> => {
            buffers.add(buffer);
            return Promise.resolve({ bytesRead: content.copy(buffer, offset, position, position + Math.min(length, 64)) });
        };
        return { reader: { read }, buffers };
    }

    test("fills one buffer with short reads, and does not keep a buffer for each of them", async () => {
        const { reader, buffers } = shortReader();

        expect(Buffer.compare(await readBoundedFromHandle(reader, 100_000), content)).toBe(0);
        expect(buffers.size).toBe(2);
    });

    test.each([1_000, 65_536])("stops one byte above the bound of %d bytes, and takes no larger buffer", async (limit) => {
        const { reader, buffers } = shortReader();

        expect(Buffer.compare(await readBoundedFromHandle(reader, limit), content.subarray(0, limit + 1))).toBe(0);
        expect([...buffers].reduce((sum, buffer) => sum + buffer.length, 0)).toBe(limit + 1);
    });
});
