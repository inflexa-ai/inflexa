import { randomUUIDv7 } from "bun";
import { describe, expect, test } from "bun:test";
import {
    linkSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    openSync,
    closeSync,
    readdirSync,
    realpathSync,
    renameSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { addItems, createProject } from "../../../db/primary_mutation.ts";
import { errnoCode } from "../../../lib/fs.ts";
import { canonicalPath, pathFormOf } from "../../../lib/paths.ts";
import { asStr256 } from "../../../lib/types.ts";
import { freshDb } from "../../../test_support/db.ts";
import { memorySourceStore } from "../../../test_support/source_store.ts";
import { DEFAULT_LINK } from "../link.ts";
import { runPass } from "../pass.ts";
import { readProtectedFolders } from "../rules.ts";

// The facts of win32 that the design of the Local files reads (decision 10). They hold only on Windows, thus the
// file runs in the windows job of CI and skips on each other platform.

describe.skipIf(process.platform !== "win32")("the facts of win32", () => {
    function scratch(): string {
        return realpathSync.native(mkdtempSync(join(tmpdir(), "inflexa-win32-")));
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
            const added = addItems(projectId, [{ id: randomUUIDv7(), path: itemDir, isDir: true }], randomUUIDv7())._unsafeUnwrap();
            if (added.sourceId === null) throw new Error("expected sourceId");
            const sourceId = added.sourceId;
            const outcome = (
                await runPass(sourceId, "add", {
                    sourcesDir,
                    records: memorySourceStore(),
                    link: DEFAULT_LINK,
                    protectedFolders: () => readProtectedFolders(),
                    publish: (_id, fn) => fn(),
                })
            )._unsafeUnwrap();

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
});
