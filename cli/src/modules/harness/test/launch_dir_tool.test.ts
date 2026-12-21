import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";
import { mkdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import type { ToolContext } from "@inflexa-ai/harness";

import { str256 } from "../../../lib/types.ts";
import { buildAgentSession, buildToolContext } from "../../../test_support/builders.ts";
import { freshDb, itemsOf } from "../../../test_support/db.ts";
import { addItems } from "../../../db/primary_mutation.ts";
import { getAnalysis, getAnchor } from "../../../db/primary_query.ts";
import { markerPath } from "../../../lib/paths.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { DEFAULT_WALK_OPTS } from "../../staging/staging.ts";
import { createAnalysis } from "../../analysis/analysis.ts";
import { MARKER_READ_LIMIT_MS } from "../../anchor/anchor.ts";
import { createLaunchDirTool } from "../launch_dir_tool.ts";
import { awaitOk } from "../../../test_support/result.ts";

function ctxFor(analysisId: string): ToolContext {
    return buildToolContext(buildAgentSession({ scope: { kind: "analysis", analysisId, projectId: "p-test" } }));
}

describe("list_launch_dir tool", () => {
    const tool = createLaunchDirTool();
    let dir = "";
    let analysisId = "";

    beforeEach(async () => {
        freshDb();
        dir = realTempDir("inflexa-ld-");
        analysisId = (await createAnalysis({ cwd: dir, name: str256("ld")._unsafeUnwrap() }))._unsafeUnwrap().analysis.id;
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("lists anchor-folder files with sizes, excludes noise dirs, and marks the sources of the project", async () => {
        writeFileSync(join(dir, "a.csv"), "12345"); // 5 bytes
        mkdirSync(join(dir, "sub"));
        writeFileSync(join(dir, "sub", "b.txt"), "hi");
        // Noise directories the staging walk skips — must never be enumerated.
        mkdirSync(join(dir, ".git"));
        writeFileSync(join(dir, ".git", "config"), "x");
        mkdirSync(join(dir, "node_modules"));
        writeFileSync(join(dir, "node_modules", "pkg.js"), "x");

        // A file item and a folder item of the project: the tool marks the file, and each file in the folder.
        mkdirSync(join(dir, "raw"));
        writeFileSync(join(dir, "raw", "c.txt"), "abc");
        const projectId = getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "";
        addItems(
            projectId,
            [
                { id: randomUUIDv7(), path: join(dir, "a.csv"), isDir: false },
                { id: randomUUIDv7(), path: join(dir, "raw"), isDir: true },
            ],
            randomUUIDv7(),
            new Set(),
        )._unsafeUnwrap();

        const result = (await tool.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(result.status).toBe("listed");
        if (result.status !== "listed") return;

        const byPath = new Map(result.entries.map((e) => [e.path, e]));
        expect([...byPath.keys()].sort()).toEqual(["a.csv", join("raw", "c.txt"), join("sub", "b.txt")]);
        expect(byPath.get("a.csv")).toEqual({ path: "a.csv", size: 5, source: true });
        expect(byPath.get(join("raw", "c.txt"))?.source).toBe(true);
        expect(byPath.get(join("sub", "b.txt"))?.source).toBe(false);
        // No noise-dir file appears.
        expect(result.entries.some((e) => e.path.includes(".git") || e.path.includes("node_modules"))).toBe(false);
        expect(result.truncated).toBe(false);
    });

    test("a link or a junction out of the launch folder lists no file of its target", async () => {
        const outside = realTempDir("inflexa-ld-outside-");
        try {
            writeFileSync(join(outside, "secret.csv"), "s");
            writeFileSync(join(dir, "a.csv"), "a");
            symlinkSync(outside, join(dir, "ext"), process.platform === "win32" ? "junction" : "dir");
            symlinkSync(join(outside, "secret.csv"), join(dir, "linked.csv"));
            const result = (await tool.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
            expect(result.status).toBe("listed");
            if (result.status !== "listed") return;
            expect(result.entries.map((e) => e.path)).toEqual(["a.csv"]);
        } finally {
            rmSync(outside, { recursive: true, force: true });
        }
    });

    test("a launch folder whose marker check fails gives no_anchor, and lists nothing at the cached path", async () => {
        writeFileSync(join(dir, "a.csv"), "a");
        rmSync(markerPath(dir));
        const result = (await tool.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(result.status).toBe("no_anchor");
    });

    test("a marker that a link gives is no proof of the folder: no_anchor", async () => {
        writeFileSync(join(dir, "a.csv"), "a");
        const real = realTempDir("inflexa-ld-marker-");
        try {
            renameSync(join(dir, ".inflexa"), join(real, ".inflexa"));
            symlinkSync(join(real, ".inflexa"), join(dir, ".inflexa"), process.platform === "win32" ? "junction" : "dir");
            const result = (await tool.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
            expect(result.status).toBe("no_anchor");
        } finally {
            rmSync(real, { recursive: true, force: true });
        }
    });

    test("a listing writes no anchor row: a moved folder gives no_anchor, and its cached path stays", async () => {
        writeFileSync(join(dir, "a.csv"), "a");
        const anchorId = getAnalysis(analysisId)._unsafeUnwrap()?.anchorId ?? "";
        const moved = `${dir}-moved`;
        renameSync(dir, moved);
        try {
            // The resolve of an anchor searches the working folder: here it finds the moved folder.
            replaceProperty(process, "cwd", () => moved);
            const result = (await tool.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
            expect(result.status).toBe("no_anchor");
            expect(getAnchor(anchorId)._unsafeUnwrap()?.cachedPath).toBe(dir);
        } finally {
            renameSync(moved, dir);
        }
    });

    test("a launch folder whose metadata does not answer gives no_anchor within the deadline of a marker read", async () => {
        writeFileSync(join(dir, "a.csv"), "a");
        const hung = createLaunchDirTool({
            ...DEFAULT_WALK_OPTS,
            lstat: (path) => (path.endsWith(".inflexa") ? new Promise(() => undefined) : DEFAULT_WALK_OPTS.lstat(path)),
        });
        const started = performance.now();
        const result = (await hung.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(result.status).toBe("no_anchor");
        expect(performance.now() - started).toBeLessThan(MARKER_READ_LIMIT_MS + 1_000);
    }, 10_000);

    test("a listing writes no sighting of the anchor", async () => {
        writeFileSync(join(dir, "a.csv"), "a");
        const anchorId = getAnalysis(analysisId)._unsafeUnwrap()?.anchorId ?? "";
        const before = getAnchor(anchorId)._unsafeUnwrap()?.lastSeen;
        await Promise.sleep(5);
        await awaitOk(tool.execute({}, ctxFor(analysisId)));
        expect(getAnchor(anchorId)._unsafeUnwrap()?.lastSeen).toBe(before);
    });

    test("a listing that reaches the entry limit says that it stopped", async () => {
        for (const name of ["a.csv", "b.csv", "c.csv", "d.csv"]) writeFileSync(join(dir, name), "x");
        const limited = createLaunchDirTool({ ...DEFAULT_WALK_OPTS, maxEntries: 4 });
        // The marker folder `.inflexa` is an entry too.
        const at = (await limited.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(at.status === "listed" && at.truncated).toBe(true);
        rmSync(join(dir, "d.csv"));
        const exact = (await limited.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(exact.status === "listed" && exact.truncated).toBe(true);
        rmSync(join(dir, "c.csv"));
        const below = (await limited.execute({}, ctxFor(analysisId)))._unsafeUnwrap();
        expect(below.status === "listed" ? below.entries.length : -1).toBe(2);
        expect(below.status === "listed" && below.truncated).toBe(false);
    });

    test("is read-only — listing attaches no source", async () => {
        writeFileSync(join(dir, "a.csv"), "x");
        await awaitOk(tool.execute({}, ctxFor(analysisId)));
        await awaitOk(tool.execute({}, ctxFor(analysisId)));
        const projectId = getAnalysis(analysisId)._unsafeUnwrap()?.projectId ?? "";
        expect(itemsOf(projectId)).toHaveLength(0);
    });

    test("reports no_analysis outside an analysis scope", async () => {
        const session = buildAgentSession();
        // The harness `Scope` has the analysis kind only, thus the other kind is forced at runtime.
        Object.assign(session, { scope: { kind: "target-assessment", targetAssessmentId: "ta1", billingContextId: "b1" } });
        const result = (await tool.execute({}, buildToolContext(session)))._unsafeUnwrap();
        expect(result.status).toBe("no_analysis");
    });

    test("reports no_analysis (not no_anchor) when the scoped analysis row is gone", async () => {
        // A well-formed id the DB has no row for: findAnalysis returns ok(null) — nothing to act on,
        // which is no_analysis. no_anchor is reserved for an existing analysis whose folder moved.
        const result = (await tool.execute({}, ctxFor(randomUUIDv7())))._unsafeUnwrap();
        expect(result.status).toBe("no_analysis");
    });
});

describe("list_launch_dir — describeCall", () => {
    test("the tool declines, thus it packages no hook", () => {
        // `"none"` is an authoring-time value. `defineTool` consumes it at
        // construction, thus a declined tool is observable exactly as a tool with
        // no hook is, and the sentinel reaches no consumer.
        const tool = createLaunchDirTool();

        expect(typeof tool.describeCall).toBe("undefined");
        expect("describeCall" in tool).toBe(false);
        expect(JSON.stringify(tool)).not.toContain("none");
    });
});

describe("list_launch_dir — view", () => {
    test("the tool declares none, thus it packages no view", () => {
        const tool = createLaunchDirTool();

        expect(tool.view).toBeUndefined();
        expect("view" in tool).toBe(false);
    });
});
