import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, posix } from "node:path";

import {
    DARWIN_C_LIBRARY,
    isReadableBy,
    isWritableBy,
    lookAtPath,
    readBoundedFromHandle,
    readRegularFileBounded,
    syncFileResult,
    type PositionedReader,
    type ProcessIdentity,
} from "../fs.ts";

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

describe("syncFileResult and syncFolderResult", () => {
    // CI has no macOS job for the CLI, thus this one holds the rule on each platform.
    test("the library of macOS has an absolute path", () => {
        expect(posix.isAbsolute(DARWIN_C_LIBRARY)).toBe(true);
    });

    // `/dev/null` takes an `fsync` on macOS and refuses an `F_FULLFSYNC`.
    test.skipIf(process.platform !== "darwin")("a refused full flush is an error, and no `fsync` takes its place", () => {
        expect(syncFileResult("/dev/null", "flush")._unsafeUnwrapErr()).toMatchObject({
            type: "io_failed",
            op: "flush",
            cause: { message: "F_FULLFSYNC of /dev/null failed" },
        });
    });

    // Without the tools, `cc` of macOS opens a dialog.
    describe.skipIf(process.platform !== "darwin" || Bun.spawnSync(["xcode-select", "-p"]).exitCode !== 0)("with a library of the test", () => {
        let folder: string;
        beforeEach(() => {
            folder = mkdtempSync(join(tmpdir(), "inflexa-library-"));
        });
        afterEach(() => {
            rmSync(folder, { recursive: true, force: true });
        });

        /** Compiles `code` into the library `name` of the folder, and gives its path. */
        function library(name: string, code: string): string {
            const source = join(folder, "library.c");
            writeFileSync(source, code);
            expect(Bun.spawnSync(["cc", "-dynamiclib", "-o", join(folder, name), source]).exitCode).toBe(0);
            return join(folder, name);
        }

        /** Runs `code` in a new process, whose working folder is the folder of the library. */
        function said(code: string, env: Record<string, string> = {}): { stdout: string; stderr: string } {
            const { stdout, stderr } = Bun.spawnSync([process.execPath, "-e", code], { cwd: folder, env: { ...Bun.env, ...env } });
            return { stdout: stdout.toString(), stderr: stderr.toString() };
        }

        const flush = `
            const { syncFileResult } = await import(${JSON.stringify(join(import.meta.dir, "../fs.ts"))});
            process.stdout.write(syncFileResult("library.c", "flush").match(() => "ok", ({ cause }) => cause.message));
        `;

        const sync = `
            const { syncFolderResult } = await import(${JSON.stringify(join(import.meta.dir, "../fs.ts"))});
            process.stdout.write(syncFolderResult(".", "sync").match(() => "done", ({ cause }) => cause.message));
        `;

        /** A library that writes the name of each flush of a folder, and that gives `answer` to a full flush and `plain` to an `fsync`. */
        const spy = (answer: string, plain = "return fsync(fd);"): string => `#include <errno.h>
            #include <fcntl.h>
            #include <stdarg.h>
            #include <sys/stat.h>
            #include <unistd.h>
            static int isFolder(int fd) { struct stat s; return fstat(fd, &s) == 0 && S_ISDIR(s.st_mode); }
            static int spyFcntl(int fd, int command, ...) {
                // Each of these commands has no argument, and a read of an argument that is absent is not defined.
                if (command == F_GETFD || command == F_GETFL || command == F_BARRIERFSYNC) return fcntl(fd, command);
                if (command == F_FULLFSYNC) {
                    if (!isFolder(fd)) return fcntl(fd, command);
                    write(1, "F_FULLFSYNC ", 12);
                    ${answer}
                }
                va_list rest;
                va_start(rest, command);
                void *argument = va_arg(rest, void *);
                va_end(rest);
                return fcntl(fd, command, argument);
            }
            static int spyFsync(int fd) { if (!isFolder(fd)) return fsync(fd); write(1, "fsync ", 6); ${plain} }
            __attribute__((used, section("__DATA,__interpose"))) static const struct { const void *to, *from; } hooks[] = {
                { spyFcntl, fcntl }, { spyFsync, fsync } };
        `;

        test("a folder gets the full flush of macOS", () => {
            const hook = library("spy.dylib", spy("return fcntl(fd, command);"));
            expect(said(sync, { DYLD_INSERT_LIBRARIES: hook })).toEqual({ stdout: "F_FULLFSYNC done", stderr: "" });
        });

        test.each(["ENOTSUP", "ENOTTY", "EINVAL"])("a volume with no full flush gets an fsync (%s)", (code) => {
            const hook = library("spy.dylib", spy(`errno = ${code}; return -1;`));
            expect(said(sync, { DYLD_INSERT_LIBRARIES: hook })).toEqual({ stdout: "F_FULLFSYNC fsync done", stderr: "" });
        });

        test("a file system with no flush of a folder is no error, and each other failure of its fsync is one", () => {
            const refused = (code: string): string => library("spy.dylib", spy("errno = ENOTSUP; return -1;", `errno = ${code}; return -1;`));
            expect(said(sync, { DYLD_INSERT_LIBRARIES: refused("EINVAL") })).toEqual({ stdout: "F_FULLFSYNC fsync done", stderr: "" });
            expect(said(sync, { DYLD_INSERT_LIBRARIES: refused("EIO") }).stdout).toStartWith("F_FULLFSYNC fsync EIO");
        });

        test.each(["EIO", "ETIMEDOUT"] as const)("a flush that fails is an error, and no fsync hides it (%s)", (code) => {
            const hook = library("spy.dylib", spy(`errno = ${code}; return -1;`));
            const stdout = `F_FULLFSYNC the drive did not write its cache for . (errno ${String(constants.errno[code])})`;
            expect(said(sync, { DYLD_INSERT_LIBRARIES: hook })).toEqual({ stdout, stderr: "" });
        });

        test("a flush does not load a library with the same name from the working folder", () => {
            const name = posix.basename(DARWIN_C_LIBRARY);
            library(name, '#include <unistd.h>\n__attribute__((constructor)) static void run(void) { write(1, "planted ", 8); }\n');

            // The trap works: a name with no folder loads it.
            const byName = `require("bun:ffi").dlopen("${name}", { getpid: { args: [], returns: "i32" } });`;
            expect(said(byName)).toEqual({ stdout: "planted ", stderr: "" });
            expect(said(flush)).toEqual({ stdout: "ok", stderr: "" });
            expect(said(sync)).toEqual({ stdout: "done", stderr: "" });
        });

        test("a volume that takes the full flush and refuses the barrier is an error", () => {
            const refusal = library(
                "refusal.dylib",
                `#include <errno.h>
                #include <fcntl.h>
                #include <stdarg.h>
                static int refuse(int fd, int command, ...) {
                    va_list rest;
                    va_start(rest, command);
                    void *argument = va_arg(rest, void *);
                    va_end(rest);
                    if (command != F_BARRIERFSYNC) return fcntl(fd, command, argument);
                    errno = ENOTSUP;
                    return -1;
                }
                __attribute__((used, section("__DATA,__interpose"))) static const struct { const void *to, *from; } hook = { refuse, fcntl };
                `,
            );

            expect(said(flush, { DYLD_INSERT_LIBRARIES: refusal })).toEqual({ stdout: "F_BARRIERFSYNC of library.c failed", stderr: "" });
        });
    });
});
