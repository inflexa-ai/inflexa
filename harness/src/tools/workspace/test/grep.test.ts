import { describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeToolContext } from "../../__fixtures__/tool-context.js";
import { createWorkspaceFilesystem } from "../../../workspace/filesystem.js";
import { DEFAULT_GREP_LIMITS, GREP_LIMITS, createGrepTool, type GrepLimits } from "../grep.js";
import { presentAt } from "../../../lib/present.js";
import { EMPTY_PROJECT_VIEW } from "../../../workspace/project-view.js";
import { diskReads, memoryWorkspace } from "../../../workspace/__fixtures__/read-access.js";

describe("createGrepTool", () => {
    it("returns matches for a single file", async () => {
        const tool = createGrepTool(memoryWorkspace({ "a.csv": "sample_id,gene\n1,BRCA1\n2,TP53\n" }).fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "BRCA1", path: "a.csv" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("ok");
        if (r.status === "ok") {
            expect(r.matches).toHaveLength(1);
            expect(presentAt(r.matches, 0).line).toBe(2);
            expect(presentAt(r.matches, 0).preview).toContain("BRCA1");
        }
    });

    it("cuts a long line at a space and says so", async () => {
        const genes = Array.from({ length: 200 }, (_, at) => `SMG${String(101 + at)}`);
        const tool = createGrepTool(memoryWorkspace({ "a.txt": genes.join(" ") }).fs);
        const r = (await tool.execute({ pattern: "SMG101", path: "a.txt" }, makeToolContext().ctx))._unsafeUnwrap();
        const preview = r.status === "ok" ? presentAt(r.matches, 0).preview : "";
        expect(preview).toEndWith("… (cut)");
        expect(
            preview
                .replace("… (cut)", "")
                .split(" ")
                .filter((name) => !genes.includes(name)),
        ).toEqual([]);
    });

    it("returns no_matches when nothing matches", async () => {
        const tool = createGrepTool(memoryWorkspace({ "a.csv": "irrelevant" }).fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "BRCA1", path: "a.csv" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("no_matches");
    });

    it("walks directories recursively", async () => {
        const tool = createGrepTool(
            memoryWorkspace({
                "runs/r1/output/x.csv": "BRCA1 line\n",
                "runs/r1/output/y.csv": "no hit\n",
                "runs/r1/output/a/b/c/d/e/f/g/h/i/deep.csv": "BRCA1 line\n",
            }).fs,
        );
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "BRCA1", path: "runs/r1/output" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("ok");
        if (r.status === "ok") {
            expect(r.matches.map((m) => m.file)).toEqual(["runs/r1/output/a/b/c/d/e/f/g/h/i/deep.csv", "runs/r1/output/x.csv"]);
        }
    });

    it("returns truncated when match count exceeds the cap", async () => {
        const lines = Array.from({ length: GREP_LIMITS.DEFAULT_MAX_MATCHES + 5 }, () => "BRCA1").join("\n");
        const tool = createGrepTool(memoryWorkspace({ "a.csv": lines }).fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "BRCA1", path: "a.csv" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("truncated");
        if (r.status === "truncated") {
            expect(r.matches.length).toBe(GREP_LIMITS.DEFAULT_MAX_MATCHES);
        }
    });

    it("returns out_of_scope when the seam rejects the path", async () => {
        const { fs } = memoryWorkspace({});
        const tool = createGrepTool(fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "x", path: "/etc/passwd" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("out_of_scope");
    });

    it("does not surface content through an escaping symlink (real seam over a real tree)", async () => {
        // The fake-fs tests above exercise grep's own logic; this one drives the
        // real seam so the symlink-following containment is what stands between
        // grep's per-file reads and an off-tree secret. `makeToolContext`'s
        // default session scopes analysis-001.
        const sessions = await mkdtemp(join(tmpdir(), "grep-symlink-"));
        try {
            const secret = join(sessions, "outside-secret.txt");
            await writeFile(secret, "SECRET_TOKEN=abc\n");
            const stepDir = join(sessions, "analysis-001", "runs", "r1", "s1");
            await mkdir(stepDir, { recursive: true });
            await writeFile(join(stepDir, "clean.txt"), "no match here\n");
            await symlink(secret, join(stepDir, "leak.txt"));

            const realFs = createWorkspaceFilesystem(
                diskReads({
                    resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
                    resolveWorkspaceRoot: (id) => Promise.resolve(join(sessions, id)),
                }),
            );
            const tool = createGrepTool(realFs);
            const { ctx } = makeToolContext();

            // A directory walk skips the escaping link — the secret never matches.
            const walk = (await tool.execute({ pattern: "SECRET_TOKEN", path: "runs/r1/s1" }, ctx))._unsafeUnwrap();
            expect(walk.status).toBe("no_matches");

            // Naming the link directly is out_of_scope, not the secret's content.
            const direct = (await tool.execute({ pattern: "SECRET_TOKEN", path: "runs/r1/s1/leak.txt" }, ctx))._unsafeUnwrap();
            expect(direct.status).toBe("out_of_scope");
        } finally {
            await rm(sessions, { recursive: true, force: true });
        }
    });

    describe("a folder past the limits of a search", () => {
        const many = Object.fromEntries(Array.from({ length: 2300 }, (_, i) => [`big/f_${String(i).padStart(5, "0")}.txt`, i === 7 ? "BRCA1" : "text"]));
        const search = async (limits: Partial<GrepLimits>, pattern: string, files: Record<string, string> = many) => {
            const { fs, calls } = memoryWorkspace(files);
            const tool = createGrepTool(fs, undefined, undefined, { ...DEFAULT_GREP_LIMITS, ...limits });
            return { result: (await tool.execute({ pattern, path: "big" }, makeToolContext().ctx))._unsafeUnwrap(), calls };
        };

        it("stops at the count of files, names it, and does not say that there is no match", async () => {
            const { result, calls } = await search({ maxFiles: 1500 }, "TP53");
            expect(result).toMatchObject({ status: "incomplete", matches: [], reason: "the search stopped at its limit of 1500 files", searchedFiles: 1500 });
            expect(result.status === "incomplete" ? result.next : "").toContain("narrower path");
            expect(calls.ranges).toHaveLength(1500);
        });

        it("gives the matches that it found before the limit", async () => {
            const { result } = await search({ maxFiles: 1500 }, "BRCA1");
            expect(result.status === "incomplete" ? result.matches.map(({ file }) => file) : []).toEqual(["big/f_00007.txt"]);
        });

        it("stops at the read bytes, and reads no more than them", async () => {
            const { result, calls } = await search({ maxBytes: 1000 }, "TP53");
            expect(result).toMatchObject({ status: "incomplete", searchedFiles: 249 });
            expect(calls.ranges.reduce((sum, { length }) => sum + length, 0)).toBe(997);
        });

        it("stops at the time", async () => {
            expect((await search({ maxMs: 0 }, "TP53")).result).toMatchObject({
                status: "incomplete",
                reason: "the search stopped at its limit of 0 seconds",
                searchedFiles: 0,
            });
        });

        it("searches a folder that is exactly at the limit to its end", async () => {
            expect((await search({ maxFiles: 2300 }, "TP53")).result.status).toBe("no_matches");
        });
    });

    it("returns invalid_pattern for a malformed regex", async () => {
        const tool = createGrepTool(memoryWorkspace({ "a.csv": "x" }).fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "[unclosed", path: "a.csv" }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("invalid_pattern");
    });

    it("ignoreCase finds matches in either case", async () => {
        const tool = createGrepTool(memoryWorkspace({ "a.csv": "brca1 line\n" }).fs);
        const { ctx } = makeToolContext();
        const r = (await tool.execute({ pattern: "BRCA1", path: "a.csv", ignoreCase: true }, ctx))._unsafeUnwrap();
        expect(r.status).toBe("ok");
    });

    it("emits a valid Anthropic input schema", () => {
        const tool = createGrepTool(memoryWorkspace({}).fs);
        expect(tool.jsonSchema.type).toBe("object");
    });
});
