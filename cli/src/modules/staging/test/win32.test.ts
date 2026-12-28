import { randomUUIDv7 } from "bun";
import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import {
    chmodSync,
    linkSync,
    lstatSync,
    mkdirSync,
    openSync,
    closeSync,
    existsSync,
    readdirSync,
    readFileSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { open } from "node:fs/promises";
import { join } from "node:path";

import { openBelow, provesDescriptorsOnWin32 } from "@inflexa-ai/harness/workspace/confined-open.js";

import { addItems, createProject } from "../../../db/primary_mutation.ts";
import { errnoCode } from "../../../lib/fs.ts";
import { canonicalPath, pathFormOf } from "../../../lib/paths.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb } from "../../../test_support/db.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { memoryProfileRows, recordOf } from "../../../test_support/source_store.ts";
import type { PassReport } from "../../../api/sources.ts";
import { DEFAULT_LINK } from "../link.ts";
import { runPass, SOURCE_RECORDS, type PassOpts } from "../pass.ts";
import { readProtectedFolders } from "../rules.ts";
import { lastingIdentityOf } from "../staging.ts";

// The facts of win32 that the design of the Local files reads (decision 10). They hold only on Windows, thus the
// file runs in the windows job of CI and skips on each other platform.

function sha256(text: string): string {
    return createHash("sha256").update(text).digest("hex");
}

function optsOf(sourcesDir: string): PassOpts {
    return {
        sourcesDir,
        records: SOURCE_RECORDS,
        profileStatus: memoryProfileRows().status,
        link: DEFAULT_LINK,
        protectedFolders: () => readProtectedFolders(),
        publish: (_id, fn) => fn(),
        arrived: () => false,
    };
}

describe.skipIf(process.platform !== "win32")("the facts of win32", () => {
    function scratch(): string {
        return realTempDir("inflexa-win32-");
    }

    test("realpath gives the canonical win32 form, the case of the disk, and resolves a junction", () => {
        const top = scratch();
        try {
            mkdirSync(join(top, "Data"));
            symlinkSync(join(top, "Data"), join(top, "jn"), "junction");
            const real = realpathSync.native(join(top, "jn"));
            expect(real).toBe(join(top, "Data"));
            expect(pathFormOf(real)).toBe("win32");
            expect(canonicalPath(real)).toBe(real);
            expect(realpathSync.native(join(top, "data"))).toBe(join(top, "Data"));
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("lstat reports a junction as a symbolic link, thus the walk skips it as a link", () => {
        const top = scratch();
        try {
            mkdirSync(join(top, "target"));
            symlinkSync(join(top, "target"), join(top, "jn"), "junction");
            expect(lstatSync(join(top, "jn")).isSymbolicLink()).toBe(true);
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("a hard link on NTFS shares the file id of its file", () => {
        const top = scratch();
        try {
            writeFileSync(join(top, "a.csv"), "x");
            linkSync(join(top, "a.csv"), join(top, "b.csv"));
            const a = statSync(join(top, "a.csv"), { bigint: true });
            const b = statSync(join(top, "b.csv"), { bigint: true });
            expect([b.dev, b.ino]).toEqual([a.dev, a.ino]);
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("a file on NTFS has a lasting identity, and the path and an open handle give the same one", async () => {
        const top = scratch();
        try {
            writeFileSync(join(top, "a.csv"), "x");
            const handle = await open(join(top, "a.csv"));
            try {
                const identity = lastingIdentityOf(await handle.stat({ bigint: true }));
                expect(identity).not.toBeNull();
                expect(lastingIdentityOf(lstatSync(join(top, "a.csv"), { bigint: true }))).toBe(identity);
            } finally {
                await handle.close();
            }
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("the process proves the final path of a descriptor, and an open below a folder gives its file", async () => {
        expect(await provesDescriptorsOnWin32()).toBe(true);
        const top = scratch();
        try {
            mkdirSync(join(top, "Data"));
            writeFileSync(join(top, "Data", "a.csv"), "x");
            const read = await openBelow(top, "data/A.csv", "file", ({ handle }) => handle.readFile("utf8"));
            expect(read._unsafeUnwrap()).toEqual({ kind: "ok", value: "x" });
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("a rename onto a file that another handle holds fails with EBUSY or EPERM", () => {
        const top = scratch();
        try {
            writeFileSync(join(top, "staged.csv"), "old");
            writeFileSync(join(top, "next.csv"), "new");
            const held = openSync(join(top, "staged.csv"), "r");
            try {
                let code: string | undefined;
                try {
                    renameSync(join(top, "next.csv"), join(top, "staged.csv"));
                } catch (e) {
                    code = errnoCode(e);
                }
                expect(["EBUSY", "EPERM"]).toContain(code ?? "none");
            } finally {
                closeSync(held);
            }
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("an internal junction into a hidden folder is skipped as a link during staging", async () => {
        freshDb();
        const top = scratch();
        try {
            const itemDir = join(top, "trial");
            const sourcesDir = join(top, "sources");
            mkdirSync(join(itemDir, ".secret"), { recursive: true });
            writeFileSync(join(itemDir, ".secret", "key.txt"), "secret");
            writeFileSync(join(itemDir, "counts.csv"), "a,b\n1,2\n");
            symlinkSync(join(itemDir, ".secret"), join(itemDir, "jn"), "junction");

            const projectId = createProject({ name: asStr256(`win-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
            const added = addItems(projectId, [{ id: randomUUIDv7(), path: itemDir, isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const sourceId = added.sourceId;
            const outcome = (await runPass(sourceId, "add", optsOf(sourcesDir)))._unsafeUnwrap();

            expect(outcome.kind).toBe("passed");
            if (outcome.kind !== "passed") return;
            expect(outcome.report.counts.link).toBe(1);
            expect(outcome.report.counts.staged).toBe(1);
            const filesDir = join(sourcesDir, sourceId, "files", "trial");
            expect(readdirSync(filesDir)).toEqual(["counts.csv"]);
        } finally {
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("scenario: A read-only file is copied, and the attribute of the file of the person is unchanged", async () => {
        freshDb();
        const top = scratch();
        const file = join(top, "trial", "counts.csv");
        try {
            mkdirSync(join(top, "trial"));
            writeFileSync(file, "a,b\n1,2\n");
            chmodSync(file, 0o444);
            const sourcesDir = join(top, "sources");
            const projectId = createProject({ name: asStr256(`win-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
            const added = addItems(
                projectId,
                [{ id: randomUUIDv7(), path: join(top, "trial"), isDir: true }],
                randomUUIDv7(),
                new Set([join(top, "trial")]),
            )._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const outcome = (await runPass(added.sourceId, "add", optsOf(sourcesDir)))._unsafeUnwrap();

            expect(outcome.kind).toBe("passed");
            if (outcome.kind !== "passed") return;
            expect(outcome.report.counts).toMatchObject({ staged: 1, copied: 1 });
            const staged = lstatSync(join(sourcesDir, added.sourceId, "files", "trial", "counts.csv"), { bigint: true });
            expect(staged.isFile()).toBe(true);
            const own = statSync(file, { bigint: true });
            expect([staged.dev, staged.ino]).not.toEqual([own.dev, own.ino]);
            expect(readFileSync(join(sourcesDir, added.sourceId, "files", "trial", "counts.csv"), "utf8")).toBe("a,b\n1,2\n");
            expect(statSync(file).mode & 0o200).toBe(0);
        } finally {
            if (existsSync(file)) chmodSync(file, 0o666);
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("a read-only file of an item with no consent is not copied", async () => {
        freshDb();
        const top = scratch();
        const file = join(top, "trial", "counts.csv");
        try {
            mkdirSync(join(top, "trial"));
            writeFileSync(file, "a,b\n1,2\n");
            chmodSync(file, 0o444);
            const sourcesDir = join(top, "sources");
            const projectId = createProject({ name: asStr256(`win-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
            const added = addItems(projectId, [{ id: randomUUIDv7(), path: join(top, "trial"), isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const outcome = (await runPass(added.sourceId, "add", optsOf(sourcesDir)))._unsafeUnwrap();

            expect(outcome.kind).toBe("passed");
            if (outcome.kind !== "passed") return;
            expect(outcome.report.counts).toMatchObject({ uncopied: 1, copied: 0 });
            expect(existsSync(join(sourcesDir, added.sourceId, "files", "trial", "counts.csv"))).toBe(false);
        } finally {
            if (existsSync(file)) chmodSync(file, 0o666);
            rmSync(top, { recursive: true, force: true });
        }
    });

    test("scenario: A staged file in use is tried again", async () => {
        freshDb();
        const top = scratch();
        const file = join(top, "trial", "counts.csv");
        const sourcesDir = join(top, "sources");
        let held: number | null = null;
        try {
            mkdirSync(join(top, "trial"));
            writeFileSync(file, "first");
            const projectId = createProject({ name: asStr256(`win-${randomUUIDv7()}`), description: null, tags: [] })._unsafeUnwrap().id;
            const added = addItems(projectId, [{ id: randomUUIDv7(), path: join(top, "trial"), isDir: true }], randomUUIDv7(), new Set())._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const sourceId = added.sourceId;
            const opts = optsOf(sourcesDir);
            const passOnce = async (): Promise<PassReport> => {
                const outcome = (await runPass(sourceId, "refresh", opts))._unsafeUnwrap();
                if (outcome.kind !== "passed") throw new Error(`the pass gave ${outcome.kind}`);
                return outcome.report;
            };
            await passOnce();
            const staged = join(sourcesDir, sourceId, "files", "trial", "counts.csv");
            const record = (): string | null | undefined => recordOf(sourceId, "trial/counts.csv")?.sha256;
            expect(record()).toBe(sha256("first"));

            // A replace by a rename gives the file of the person a new file id, thus the pass renames a new link onto the staged name.
            writeFileSync(join(top, "trial", "next.tmp"), "second");
            renameSync(join(top, "trial", "next.tmp"), file);
            held = openSync(staged, "r");
            const blocked = await passOnce();

            expect(blocked.counts.copy_failed).toBe(1);
            expect(blocked.paths.copy_failed).toEqual(["trial/counts.csv"]);
            expect(record()).toBeNull();
            expect(readFileSync(staged, "utf8")).toBe("first");

            closeSync(held);
            held = null;
            await passOnce();

            expect(readFileSync(staged, "utf8")).toBe("second");
            expect(record()).toBe(sha256("second"));
        } finally {
            if (held !== null) closeSync(held);
            rmSync(top, { recursive: true, force: true });
        }
    });
});
