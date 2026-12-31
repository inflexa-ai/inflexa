import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { link, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { computeSha256 } from "../../lib/fs-helpers.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import { CONFINEMENT_RULE } from "../confined-open.js";
import { createWorkspaceFilesystem, type WorkspaceFilesystem } from "../filesystem.js";
import { presentFind } from "../../lib/present.js";
import { EMPTY_PROJECT_VIEW } from "../project-view.js";
import { diskReads } from "../__fixtures__/read-access.js";

const ANALYSIS = "analysis-001";

async function makeRoot() {
    const sessions = await mkdtemp(join(tmpdir(), "wsfs-"));
    await mkdir(join(sessions, ANALYSIS, "data", "inputs"), { recursive: true });
    return sessions;
}

describe("createWorkspaceFilesystem", () => {
    let sessions: string;
    let fs: WorkspaceFilesystem;
    const session = makeSession({ scope: { kind: "analysis", analysisId: ANALYSIS, projectId: "p1" } });

    beforeEach(async () => {
        sessions = await makeRoot();
        fs = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: (id) => Promise.resolve(join(sessions, id)),
            }),
        );
    });

    afterEach(async () => {
        await rm(sessions, { recursive: true, force: true });
    });

    it("reads a materialized file as ok", async () => {
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "x.csv"), "sample_id,gene\n1,BRCA1\n");
        const r = (await fs.readFile({ session, path: "data/inputs/x.csv" }))._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            expect(r.content.toString("utf8")).toContain("BRCA1");
        }
    });

    it("gives no file for a FIFO, and does not wait for a writer", async () => {
        execFileSync("mkfifo", [join(sessions, ANALYSIS, "data", "inputs", "pipe.parquet")]);

        expect((await fs.readFile({ session, path: "data/inputs/pipe.parquet" }))._unsafeUnwrap()).toEqual({ kind: "not_found" });
    });

    // `ResolveWorkspaceRoot` throws for an unresolvable resource (the DBOS-body contract), but this
    // seam promises `Result` and its tools run inside live chat turns. The throw must not escape.
    describe("an unresolvable workspace root", () => {
        const unresolvable = createWorkspaceFilesystem(
            diskReads({
                resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                resolveWorkspaceRoot: () => {
                    return Promise.reject(new Error("analysis folder is gone"));
                },
            }),
        );

        it("surfaces on readFile as an err, not a throw", async () => {
            expect((await unresolvable.readFile({ session, path: "data/inputs/x.csv" }))._unsafeUnwrapErr().type).toBe("read_failed");
        });

        it("surfaces on list as an err, not a throw", async () => {
            expect((await unresolvable.list({ session, path: "data" }))._unsafeUnwrapErr().op).toBe("diskFiles.directoryOf");
        });

        it("surfaces on stat as an err, not a throw", async () => {
            expect((await unresolvable.stat({ session, path: "data" }))._unsafeUnwrapErr().type).toBe("read_failed");
        });
    });

    it("returns not_found for a missing path", async () => {
        const r = (await fs.readFile({ session, path: "data/inputs/missing.csv" }))._unsafeUnwrap();
        expect(r.kind).toBe("not_found");
    });

    it("returns truncated when the local file exceeds maxBytes", async () => {
        const payload = Buffer.alloc(2048, 0x41); // 'A' x 2048
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "big.bin"), payload);
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/big.bin",
                maxBytes: 1024,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("truncated");
        if (r.kind === "truncated") {
            expect(r.content.length).toBe(1024);
            expect(r.size).toBe(2048);
        }
    });

    it("returns out_of_scope for a traversal that escapes the analysis tree", async () => {
        const r = (await fs.readFile({ session, path: "../other-analysis/x.csv" }))._unsafeUnwrap();
        expect(r.kind).toBe("out_of_scope");
    });

    it("returns out_of_scope for /etc/passwd-style absolute paths", async () => {
        const r = (await fs.readFile({ session, path: "/etc/passwd" }))._unsafeUnwrap();
        expect(r.kind).toBe("out_of_scope");
    });

    it("refuses a planted symlink that escapes the analysis tree (read exfil)", async () => {
        // A secret outside the analysis root and a symlink an agent could plant in
        // its writable step dir pointing at it — the lexical path is in-tree, so
        // only symlink-following confinement stops the leak.
        const secret = join(sessions, "outside-secret.txt");
        await writeFile(secret, "PRIVATE KEY");
        const stepDir = join(sessions, ANALYSIS, "runs", "r1", "s1");
        await mkdir(stepDir, { recursive: true });
        await symlink(secret, join(stepDir, "leak.txt"));

        expect((await fs.readFile({ session, path: "runs/r1/s1/leak.txt" }))._unsafeUnwrap().kind).toBe("out_of_scope");
        // The stat gives the link itself: its size is the length of its target path, and no fact of the target.
        expect((await fs.stat({ session, path: "runs/r1/s1/leak.txt" }))._unsafeUnwrap()).toMatchObject({ kind: "ok", type: "file", size: secret.length });
    });

    it("refuses an in-tree symlink leaf (O_NOFOLLOW) but reads a hard-linked input", async () => {
        // The read open uses O_NOFOLLOW, so it refuses EVERY leaf symlink — even
        // one whose target stays in-tree and would pass the realpath containment
        // check. This is the atomic guard that closes the check/open race: a leaf
        // symlink swapped in after `classifyWithinRoot` validates the path is still
        // refused at open, returning out_of_scope, never followed content.
        const real = join(sessions, ANALYSIS, "data", "inputs", "real.csv");
        await writeFile(real, "gene\nBRCA1\nBRCA2\n");
        await symlink(real, join(sessions, ANALYSIS, "data", "inputs", "alias.csv"));
        // Every read mode goes through the no-follow open, not just the plain read.
        expect((await fs.readFile({ session, path: "data/inputs/alias.csv" }))._unsafeUnwrap().kind).toBe("out_of_scope");
        expect((await fs.readFile({ session, path: "data/inputs/alias.csv", maxBytes: 4 }))._unsafeUnwrap().kind).toBe("out_of_scope");
        expect((await fs.readFile({ session, path: "data/inputs/alias.csv", headLines: 1 }))._unsafeUnwrap().kind).toBe("out_of_scope");
        expect((await fs.readFile({ session, path: "data/inputs/alias.csv", tailLines: 1 }))._unsafeUnwrap().kind).toBe("out_of_scope");
        // stat gives the link itself (lstat, no follow) — no metadata of the target.
        expect((await fs.stat({ session, path: "data/inputs/alias.csv" }))._unsafeUnwrap()).toMatchObject({ kind: "ok", type: "file", size: real.length });

        // A folder below the root can be named through a link: Linux proves the real path of the open folder, and macOS
        // refuses each link on the path.
        const realDir = join(sessions, ANALYSIS, "data", "inputs", "realdir");
        await mkdir(realDir, { recursive: true });
        await writeFile(join(realDir, "inner.txt"), "x\n");
        await symlink(realDir, join(sessions, ANALYSIS, "data", "inputs", "aliasdir"));
        expect((await fs.list({ session, path: "data/inputs/aliasdir" }))._unsafeUnwrap().kind).toBe(CONFINEMENT_RULE === "linux" ? "ok" : "out_of_scope");
        // The real directory still lists fine.
        expect((await fs.list({ session, path: "data/inputs/realdir" }))._unsafeUnwrap().kind).toBe("ok");

        // Hard-linked input (mirrors stageFile's linkSync) → allowed: a hard link
        // is not a symlink, so O_NOFOLLOW opens it and realpath keeps it in-tree.
        const original = join(sessions, "user-original.csv");
        await writeFile(original, "hardlinked\n");
        await link(original, join(sessions, ANALYSIS, "data", "inputs", "staged.csv"));
        const viaHardlink = (await fs.readFile({ session, path: "data/inputs/staged.csv" }))._unsafeUnwrap();
        expect(viaHardlink.kind).toBe("ok");
        if (viaHardlink.kind === "ok") expect(viaHardlink.content.toString("utf8")).toContain("hardlinked");
    });

    it("reads through an in-tree symlinked parent directory on Linux, and refuses it on macOS", async () => {
        // Linux proves the real path of the open descriptor, thus a link whose target stays in the root reads. macOS
        // refuses each symlink on the path, thus the same link reads as out of scope there.
        const realDir = join(sessions, ANALYSIS, "data", "inputs", "actual");
        await mkdir(realDir, { recursive: true });
        await writeFile(join(realDir, "inner.csv"), "gene\nBRCA1\n");
        await symlink(realDir, join(sessions, ANALYSIS, "data", "inputs", "linkdir"));

        const viaLink = (await fs.readFile({ session, path: "data/inputs/linkdir/inner.csv" }))._unsafeUnwrap();
        const stat = (await fs.stat({ session, path: "data/inputs/linkdir/inner.csv" }))._unsafeUnwrap();
        if (CONFINEMENT_RULE === "darwin") {
            expect(viaLink.kind).toBe("out_of_scope");
            expect(stat.kind).toBe("out_of_scope");
            return;
        }
        expect(viaLink.kind).toBe("ok");
        if (viaLink.kind === "ok") expect(viaLink.content.toString("utf8")).toContain("BRCA1");
        expect(stat.kind).toBe("ok");
    });

    it("treats a dangling symlink as out of scope, the same as each symlink at the end of a path", async () => {
        await symlink(join(sessions, ANALYSIS, "data", "inputs", "gone.csv"), join(sessions, ANALYSIS, "data", "inputs", "dangling.csv"));
        expect((await fs.readFile({ session, path: "data/inputs/dangling.csv" }))._unsafeUnwrap().kind).toBe("out_of_scope");
    });

    it("lists directory entries with type and size", async () => {
        const dir = join(sessions, ANALYSIS, "data", "inputs");
        await writeFile(join(dir, "a.csv"), "1");
        await writeFile(join(dir, "b.csv"), "22");
        await mkdir(join(dir, "sub"));

        const r = (await fs.list({ session, path: "data/inputs" }))._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            const names = r.entries.map((e) => e.name).sort();
            expect(names).toEqual(["a.csv", "b.csv", "sub"]);
            const sub = presentFind(r.entries, (e) => e.name === "sub");
            expect(sub.type).toBe("directory");
            const a = presentFind(r.entries, (e) => e.name === "a.csv");
            expect(a.type === "file" ? a.file.size : undefined).toBe(1);
        }
    });

    it("list returns out_of_scope for a traversal path", async () => {
        const r = (await fs.list({ session, path: "../" }))._unsafeUnwrap();
        expect(r.kind).toBe("out_of_scope");
    });

    it("headLines returns only the first N lines of a multi-line file", async () => {
        const body = Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join("\n");
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "big.csv"), body);
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/big.csv",
                headLines: 5,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            const lines = r.content.toString("utf8").split("\n");
            expect(lines).toEqual(["line1", "line2", "line3", "line4", "line5"]);
        }
    });

    it("tailLines returns only the last N complete lines", async () => {
        const body = Array.from({ length: 100 }, (_, i) => `line${i + 1}`).join("\n");
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "log.txt"), body);
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/log.txt",
                tailLines: 3,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            const lines = r.content.toString("utf8").split("\n");
            expect(lines).toEqual(["line98", "line99", "line100"]);
        }
    });

    it.each([1, 2, 3, 4])("tailLines %d of a file that ends with a line end gives that count of lines", async (tailLines) => {
        const lines = ["a", "b", "", "d"];
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "ended.txt"), `${lines.join("\n")}\n`);
        const r = (await fs.readFile({ session, path: "data/inputs/ended.txt", tailLines }))._unsafeUnwrap();
        expect(r.kind === "ok" ? r.content.toString("utf8").split("\n") : r.kind).toEqual(lines.slice(-tailLines));
    });

    it("tailLines reads on when its first window holds only the line end of the last line", async () => {
        const last = "x".repeat(100_000);
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "wide.txt"), `first\n${last}\n`);
        const r = (await fs.readFile({ session, path: "data/inputs/wide.txt", tailLines: 1 }))._unsafeUnwrap();
        expect(r.kind === "ok" ? r.content.toString("utf8") : r.kind).toBe(last);
    });

    it("headLines stops early — does not page the whole file into RAM", async () => {
        // Build a file where 5 lines is far less than the byte cap. Even with a
        // tiny maxBytes (smaller than the file), reading the head should succeed
        // because we stop streaming after we have 5 lines.
        const body = Array.from({ length: 10_000 }, (_, i) => `row${i}`).join("\n");
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "huge.csv"), body);
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/huge.csv",
                headLines: 5,
                maxBytes: 1024,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            const lines = r.content.toString("utf8").split("\n");
            expect(lines).toEqual(["row0", "row1", "row2", "row3", "row4"]);
        }
    });

    it("tailLines reads via a window from the end — bounded by maxBytes", async () => {
        const body = Array.from({ length: 10_000 }, (_, i) => `row${i}`).join("\n");
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "huge.csv"), body);
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/huge.csv",
                tailLines: 3,
                maxBytes: 64 * 1024,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            const lines = r.content.toString("utf8").split("\n");
            expect(lines).toEqual(["row9997", "row9998", "row9999"]);
        }
    });

    describe("the part of a read", () => {
        const text = Array.from({ length: 30 }, (_, index) => `s${String(index)},é\r\n`).join("");
        const file = (): string => join(sessions, ANALYSIS, "data", "inputs", "crlf.csv");
        const partOf = async (window: { headLines?: number; tailLines?: number; maxBytes?: number }) => {
            const read = (await fs.readFile({ session, path: "data/inputs/crlf.csv", ...window }))._unsafeUnwrap();
            return read.kind === "ok" || read.kind === "truncated" ? read.part : undefined;
        };
        const bytesOf = (program: string, ...args: string[]): Buffer => execFileSync(program, [...args, file()]);

        it.each([
            ["head", "-n", 10, "headLines"],
            ["tail", "-n", 5, "tailLines"],
            ["head", "-c", 20, "maxBytes"],
        ])("is the bytes that `%s %s %d` gives, with their place", async (program, option, count, window) => {
            await writeFile(file(), text);
            const bytes = bytesOf(program, option, String(count));
            const first = program === "tail" ? Buffer.byteLength(text) - bytes.length : 0;

            expect(await partOf({ [window]: count })).toEqual({
                ranges: { unit: "bytes", spans: [[first, first + bytes.length - 1]] },
                digest: computeSha256(bytes),
            });
        });

        it("ends at the last whole line when the bytes end first", async () => {
            await writeFile(file(), text);
            const line = Buffer.byteLength("s0,é\r\n");

            expect(await partOf({ headLines: 10, maxBytes: line + 3 })).toEqual({
                ranges: { unit: "bytes", spans: [[0, line - 1]] },
                digest: computeSha256(Buffer.from("s0,é\r\n")),
            });
            expect(await partOf({ headLines: 10, maxBytes: 3 })).toEqual({});
        });

        it.each([{}, { headLines: 100 }, { headLines: 30 }, { tailLines: 100 }, { tailLines: 30 }])(
            "is the whole file with no range for %p",
            async (window) => {
                await writeFile(file(), text);
                expect(await partOf(window)).toEqual({ digest: computeSha256(Buffer.from(text)) });

                await writeFile(file(), text.trimEnd());
                expect(await partOf(window)).toEqual({ digest: computeSha256(Buffer.from(text.trimEnd())) });
            },
        );
    });

    it("headLines on a small file returns the whole file when fewer lines exist", async () => {
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "short.csv"), "a\nb\nc");
        const r = (
            await fs.readFile({
                session,
                path: "data/inputs/short.csv",
                headLines: 100,
            })
        )._unsafeUnwrap();
        expect(r.kind).toBe("ok");
        if (r.kind === "ok") {
            expect(r.content.toString("utf8")).toBe("a\nb\nc");
        }
    });

    it("stat returns ok / not_found / out_of_scope", async () => {
        await writeFile(join(sessions, ANALYSIS, "data", "inputs", "x.csv"), "x");
        const present = (await fs.stat({ session, path: "data/inputs/x.csv" }))._unsafeUnwrap();
        expect(present.kind).toBe("ok");
        if (present.kind === "ok") expect(present.type).toBe("file");

        const missing = (await fs.stat({ session, path: "nope.csv" }))._unsafeUnwrap();
        expect(missing.kind).toBe("not_found");

        const escape = (await fs.stat({ session, path: "/etc/passwd" }))._unsafeUnwrap();
        expect(escape.kind).toBe("out_of_scope");
    });
});
