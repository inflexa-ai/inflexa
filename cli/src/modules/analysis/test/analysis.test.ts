import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { z } from "zod";

import { makeBaseSlug, createAnalysis } from "../analysis.ts";
import { readMarker } from "../../anchor/marker.ts";
import { archivedOutputSubdir, defaultOutputSubdir, disposeWorkspace, invalidateWorkspaceRoot, resolveOutputDir } from "../output.ts";
import { env } from "../../../lib/env.ts";
import { freshDb } from "../../../test_support/db.ts";
import { createProject, deleteAnalysis, deleteProject } from "../../../db/primary_mutation.ts";
import { getAnchor, listAnalyses, listProjectPage, listSourceRefsOfProject } from "../../../db/primary_query.ts";
import { asStr256, str256, type Str256 } from "../../../lib/types.ts";
import { lockProjects, type JoinCheckOpts } from "../../project/project.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { isLowerHex } from "../../../test_support/text_shapes.ts";

describe("makeBaseSlug", () => {
    test("lowercases and kebab-cases a name", () => {
        expect(makeBaseSlug("My Analysis")).toBe("my-analysis");
    });

    test("collapses runs of symbols into a single dash and trims the edges", () => {
        expect(makeBaseSlug("  --Foo___Bar!!!  ")).toBe("foo-bar");
    });

    test("keeps only ASCII letters and digits, and drops a character beyond the BMP", () => {
        expect(makeBaseSlug("a\u{1f600}b")).toBe("a-b");
        expect(makeBaseSlug("a_b-c.d")).toBe("a-b-c-d");
        expect(makeBaseSlug("--a--b--")).toBe("a-b");
        expect(makeBaseSlug("A1 B2")).toBe("a1-b2");
        expect(makeBaseSlug("\u00a0x\u3000y\u00a0")).toBe("x-y");
    });

    test("strips diacritics via NFKD normalization", () => {
        expect(makeBaseSlug("Café")).toBe("cafe");
    });

    test("falls back to a generated handle when the name slugs to empty", () => {
        const slug = makeBaseSlug("!!!");
        expect(slug.startsWith("analysis-")).toBe(true);
        expect(isLowerHex(slug.slice("analysis-".length), 6)).toBe(true);
    });
});

describe("createAnalysis makes the empty farm", () => {
    let dir = "";

    beforeEach(() => {
        freshDb();
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-farm-birth-")));
        // Another test block of the process can leave a farm in the sandboxed store, and the blocking file
        // of the failure test cannot take the place of a `farms` folder.
        rmSync(env.packageStoreDir, { recursive: true, force: true });
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
        // The farms this block made, and the file that blocked one, live under the
        // sandboxed store root. Clear the root whole, so the next test starts clean.
        rmSync(env.packageStoreDir, { recursive: true, force: true });
    });

    test("the farm exists with an empty lock when the creation returns", async () => {
        const a = (await createAnalysis({ cwd: dir, name: str256("farm-at-birth")._unsafeUnwrap() }))._unsafeUnwrap().analysis;

        const lockPath = join(env.packageStoreDir, "farms", a.id, "inflexa.lock");
        expect(existsSync(lockPath)).toBe(true);
        const lock = parsedJson(readFileSync(lockPath, "utf8"), z.object({ schema: z.number(), arch: z.string(), packages: z.array(z.json()) }));
        expect(lock.schema).toBe(1);
        expect(lock.packages).toEqual([]);
    });

    test("a farm-make failure stops the creation, and the message names the farm path, the cause, and the retry", async () => {
        // A FILE at `farms` makes every farm path unwritable: mkdir refuses with ENOTDIR.
        mkdirSync(env.packageStoreDir, { recursive: true });
        writeFileSync(join(env.packageStoreDir, "farms"), "in the way\n");

        const result = await createAnalysis({ cwd: dir, name: str256("farm-blocked")._unsafeUnwrap() });

        const error = result._unsafeUnwrapErr();
        expect(error.type).toBe("workspace_unavailable");
        const message = error.type === "workspace_unavailable" ? error.message : "";
        expect(message).toContain(join(env.packageStoreDir, "farms"));
        expect(message).toContain("again");
        // The creation stopped whole: no analysis row and no project row landed.
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(listProjectPage({ limit: 10, offset: 0 })._unsafeUnwrap().total).toBe(0);
    });
});

describe("createAnalysis workspace precondition", () => {
    let dir = "";

    beforeEach(() => {
        freshDb();
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-precond-")));
    });

    afterEach(() => {
        // The test leaves the dir read-only; restore the write bit so rmSync can clear it.
        chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
    });

    test("a non-writable cwd fails with workspace_unavailable BEFORE any row or marker write", async () => {
        chmodSync(dir, 0o555);
        expect((await createAnalysis({ cwd: dir, name: str256("blocked")._unsafeUnwrap() }))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
        // The precondition runs first — no analysis or project row landed and no .inflexa marker was minted.
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(listProjectPage({ limit: 10, offset: 0 })._unsafeUnwrap().total).toBe(0);
        expect(existsSync(join(dir, ".inflexa"))).toBe(false);
    });
});

describe("a new analysis in a folder whose own marker cannot be used", () => {
    let dir = "";

    beforeEach(() => {
        freshDb();
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-badmarker-")));
        mkdirSync(join(dir, ".inflexa"));
    });

    afterEach(() => {
        chmodSync(join(dir, ".inflexa", "id"), 0o644);
        rmSync(dir, { recursive: true, force: true });
    });

    test("a corrupt marker is replaced with a new identity", async () => {
        writeFileSync(join(dir, ".inflexa", "id"), "{ trunc");
        const created = (await createAnalysis({ cwd: dir, name: str256("Fresh")._unsafeUnwrap() }))._unsafeUnwrap().analysis;
        expect((await readMarker(dir))._unsafeUnwrap()?.anchorId).toBe(created.anchorId);
    });

    test("a marker that cannot be read fails with workspace_unavailable, and the message names the file", async () => {
        const path = join(dir, ".inflexa", "id");
        writeFileSync(path, JSON.stringify({ schemaVersion: 1, anchorId: "theirs" }));
        chmodSync(path, 0o000);
        const e = (await createAnalysis({ cwd: dir, name: str256("Blocked")._unsafeUnwrap() }))._unsafeUnwrapErr();
        expect(e.type).toBe("workspace_unavailable");
        expect(e.type === "workspace_unavailable" ? e.message : "").toContain(path);
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
    });
});

describe("a new analysis after the database is deleted", () => {
    let dir = "";

    beforeEach(() => {
        freshDb();
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-reset-")));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("does not take the workspace folder that an old analysis of the same name left on disk", async () => {
        const old = (await createAnalysis({ cwd: dir, name: str256("Batch")._unsafeUnwrap() }))._unsafeUnwrap().analysis;
        mkdirSync(join(dir, defaultOutputSubdir(old.slug), "runs"), { recursive: true });
        // The user deletes the database; the marker and the folders stay.
        freshDb();

        const fresh = (await createAnalysis({ cwd: dir, name: str256("Batch")._unsafeUnwrap() }))._unsafeUnwrap().analysis;
        expect(fresh.slug).toBe("batch-2");
    });
});

describe("delete → recreate does not inherit the previous analysis's artifacts", () => {
    let dir = "";

    beforeEach(() => {
        freshDb();
        invalidateWorkspaceRoot();
        dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-recreate-")));
    });

    afterEach(() => {
        rmSync(dir, { recursive: true, force: true });
    });

    test("a new analysis of the same name resolves onto a clean tree once the old one is disposed", async () => {
        const first = (await createAnalysis({ cwd: dir, name: str256("Trial")._unsafeUnwrap() }))._unsafeUnwrap().analysis;
        const firstRoot = (await resolveOutputDir(first))._unsafeUnwrap();
        mkdirSync(join(firstRoot, "runs", "run-1"), { recursive: true });
        writeFileSync(join(firstRoot, "runs", "run-1", "result.csv"), "old,data");

        // The delete command's order: retire the tree, then drop the row.
        (await disposeWorkspace(first, "archive"))._unsafeUnwrap();
        deleteAnalysis(first.id)._unsafeUnwrap();

        const second = (await createAnalysis({ cwd: dir, name: str256("Trial")._unsafeUnwrap() }))._unsafeUnwrap().analysis;
        const secondRoot = (await resolveOutputDir(second))._unsafeUnwrap();

        // The slug is reused — that is fine, because the bytes are no longer under it.
        expect(second.slug).toBe("trial");
        expect(secondRoot).toBe(firstRoot);
        expect(existsSync(join(secondRoot, "runs", "run-1", "result.csv"))).toBe(false);

        // And the first analysis's work is still on disk, where the user was told it would be.
        expect(readFileSync(join(dir, archivedOutputSubdir("trial"), "runs", "run-1", "result.csv"), "utf-8")).toBe("old,data");
    });
});

/** A name that the test knows is valid. */
function nameOf(raw: string): Str256 {
    return str256(raw)._unsafeUnwrap();
}

describe("createAnalysis in a project", () => {
    let root = "";

    beforeEach(() => {
        freshDb();
        root = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-project-")));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    /** A new folder `name` under the test root. */
    function folder(name: string): string {
        const path = join(root, name);
        mkdirSync(path, { recursive: true });
        return path;
    }

    test("a name gives a kebab slug, an anchor, and a new project of the folder with no source (scenario: Create with a name yields a kebab slug, an anchor, and a project)", async () => {
        const dir = folder("trial");
        const created = (await createAnalysis({ cwd: dir, name: nameOf("Batch 42") }))._unsafeUnwrap();

        expect(created.analysis.slug).toBe("batch-42");
        expect((await readMarker(dir))._unsafeUnwrap()?.anchorId).toBe(created.analysis.anchorId);
        expect(getAnchor(created.analysis.anchorId)._unsafeUnwrap()?.cachedPath).toBe(dir);
        expect(created.projectCreated).toBe(true);
        expect(created.project).toMatchObject({ id: created.analysis.projectId, name: "trial", anchorId: created.analysis.anchorId });
        expect(listSourceRefsOfProject(created.project.id, 10)._unsafeUnwrap()).toEqual([]);
    });

    test("the second analysis joins the project of the folder, and makes no project (scenario: The second analysis joins the project of the folder)", async () => {
        const dir = folder("trial");
        const qc = (await createAnalysis({ cwd: dir, name: nameOf("QC") }))._unsafeUnwrap();
        const de = (await createAnalysis({ cwd: dir, name: nameOf("DE") }))._unsafeUnwrap();

        expect(de.projectCreated).toBe(false);
        expect(de.analysis.projectId).toBe(qc.analysis.projectId);
        expect(listProjectPage({ limit: 10, offset: 0 })._unsafeUnwrap().total).toBe(1);
    });

    test("a duplicate name within an anchor gets a numeric slug suffix (scenario: Duplicate name within an anchor gets a numeric suffix)", async () => {
        const dir = folder("trial");
        (await createAnalysis({ cwd: dir, name: nameOf("Batch 42") }))._unsafeUnwrap();
        expect((await createAnalysis({ cwd: dir, name: nameOf("Batch 42") }))._unsafeUnwrap().analysis.slug).toBe("batch-42-2");
    });

    test("a symbol-only name gives a generated handle (scenario: Symbol-only name yields a generated handle)", async () => {
        const slug = (await createAnalysis({ cwd: folder("trial"), name: nameOf("!!!") }))._unsafeUnwrap().analysis.slug;
        expect(slug.startsWith("analysis-")).toBe(true);
    });

    test("a project name that is taken gets a suffix (scenario: A name that is taken gets a suffix)", async () => {
        createProject({ name: asStr256("trial"), description: null, tags: [] })._unsafeUnwrap();
        const created = (await createAnalysis({ cwd: folder("trial"), name: nameOf("QC") }))._unsafeUnwrap();
        expect<string>(created.project.name).toBe("trial (2)");
    });

    test("a folder name with control characters gives a clean project name (scenario: A folder name with control characters)", async () => {
        const created = (await createAnalysis({ cwd: folder("a\u001b[31mb"), name: nameOf("QC") }))._unsafeUnwrap();
        expect<string>(created.project.name).toBe("a[31mb");
    });

    test("a named project wins over the project of the folder (scenario: A named project wins over the folder)", async () => {
        const dir = folder("trial");
        (await createAnalysis({ cwd: dir, name: nameOf("QC") }))._unsafeUnwrap();
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();

        const de = (await createAnalysis({ cwd: dir, name: nameOf("DE"), projectId: cohort.id }))._unsafeUnwrap();

        expect(de.analysis.projectId).toBe(cohort.id);
        expect(de.projectCreated).toBe(false);
    });

    test("paths become sources of the project, with their real paths (scenario: Paths become sources of the project)", async () => {
        const dir = folder("trial");
        writeFileSync(join(dir, "counts.csv"), "a,b\n");
        const created = (await createAnalysis({ cwd: dir, name: nameOf("QC"), sourcePaths: [join(dir, "counts.csv")] }))._unsafeUnwrap();

        expect(created.sources.map((source) => [source.path, source.isDir])).toEqual([[join(dir, "counts.csv"), false]]);
        expect(
            listSourceRefsOfProject(created.project.id, 10)
                ._unsafeUnwrap()
                .map((source) => source.path),
        ).toEqual([join(dir, "counts.csv")]);
    });

    test("a refused source path makes no marker, no project, and no analysis (scenario: A refused source path makes no project)", async () => {
        const dir = folder("trial");
        mkdirSync(join(root, ".ssh"));
        const e = (await createAnalysis({ cwd: dir, name: nameOf("QC"), sourcePaths: [join(root, ".ssh")] }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "source_refused", path: join(root, ".ssh"), rule: "dot_segment" });
        expect(existsSync(join(dir, ".inflexa"))).toBe(false);
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(listProjectPage({ limit: 10, offset: 0 })._unsafeUnwrap().total).toBe(0);
    });

    test("65 file paths give too_many_sources, and leave no analysis, no project, and no farm", async () => {
        const dir = folder("trial");
        const paths = Array.from({ length: 65 }, (_, index) => {
            const path = join(dir, `s${index}.csv`);
            writeFileSync(path, "x");
            return path;
        });

        const farms = (): string[] => (existsSync(join(env.packageStoreDir, "farms")) ? readdirSync(join(env.packageStoreDir, "farms")) : []);
        const before = farms();

        const e = (await createAnalysis({ cwd: dir, name: nameOf("QC"), sourcePaths: paths }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "too_many_sources", current: 0, requested: 65 });
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        expect(listProjectPage({ limit: 10, offset: 0 })._unsafeUnwrap().total).toBe(0);
        expect(farms()).toEqual(before);
    });

    test("a named project that a delete removed before the write gives project_gone, and no analysis", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        deleteProject(cohort.id)._unsafeUnwrap();

        const e = (await createAnalysis({ cwd: folder("trial"), name: nameOf("QC"), projectId: cohort.id }))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "project_gone" });
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
    });
});

describe("the analyses of a project are on one file system", () => {
    let root = "";

    beforeEach(() => {
        freshDb();
        root = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-volumes-")));
    });

    afterEach(() => {
        rmSync(root, { recursive: true, force: true });
    });

    function folder(name: string): string {
        const path = join(root, name);
        mkdirSync(path, { recursive: true });
        return path;
    }

    /** A check whose device of each folder comes from `devices`, a folder with no entry being absent. */
    function devicesOf(devices: Record<string, number | "hangs">, deadlineMs = 2_000): JoinCheckOpts {
        return {
            deviceOf: (path) => {
                const device = devices[path];
                if (device === "hangs") return new Promise(() => undefined);
                return Promise.resolve(device ?? null);
            },
            deadlineMs,
        };
    }

    test("a join of a project whose analysis is on another device gives other_file_system that names its folder, and no analysis", async () => {
        const lab = folder("lab");
        const qc = folder("qc");
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const check = devicesOf({ [lab]: 1, [qc]: 2 });
        (await createAnalysis({ cwd: lab, name: nameOf("A"), projectId: cohort.id }, check))._unsafeUnwrap();

        const e = (await createAnalysis({ cwd: qc, name: nameOf("B"), projectId: cohort.id }, check))._unsafeUnwrapErr();

        expect(e).toEqual({ type: "other_file_system", folder: lab });
        expect(
            listAnalyses()
                ._unsafeUnwrap()
                .map((analysis): string => analysis.name),
        ).toEqual(["A"]);
    });

    test("an empty project accepts each analysis, and one device accepts each join", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const check = devicesOf({ [folder("a")]: 1, [folder("b")]: 1 });
        (await createAnalysis({ cwd: join(root, "a"), name: nameOf("A"), projectId: cohort.id }, check))._unsafeUnwrap();
        (await createAnalysis({ cwd: join(root, "b"), name: nameOf("B"), projectId: cohort.id }, check))._unsafeUnwrap();
        expect(listAnalyses()._unsafeUnwrap()).toHaveLength(2);
    });

    test("a folder of the project that is absent does not count (scenario: An absent volume does not block a join)", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const gone = folder("gone");
        (await createAnalysis({ cwd: gone, name: nameOf("A"), projectId: cohort.id }, devicesOf({ [gone]: 1 })))._unsafeUnwrap();

        const joined = await createAnalysis({ cwd: folder("qc"), name: nameOf("B"), projectId: cohort.id }, devicesOf({ [join(root, "qc")]: 2 }));

        expect(joined.isOk()).toBe(true);
    });

    test("a folder of the project whose stat does not answer does not count after the deadline", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const hung = folder("hung");
        (await createAnalysis({ cwd: hung, name: nameOf("A"), projectId: cohort.id }, devicesOf({ [hung]: 1 })))._unsafeUnwrap();

        const started = performance.now();
        const joined = await createAnalysis(
            { cwd: folder("qc"), name: nameOf("B"), projectId: cohort.id },
            devicesOf({ [hung]: "hangs", [join(root, "qc")]: 2 }, 50),
        );

        expect(joined.isOk()).toBe(true);
        expect(performance.now() - started).toBeGreaterThanOrEqual(45);
    });

    test("a join waits for the lock of its project, and writes nothing while another holder has it", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const release = await lockProjects([cohort.id]);
        const joined = createAnalysis({ cwd: folder("a"), name: nameOf("A"), projectId: cohort.id }, devicesOf({}));
        // Each step before the lock settles in a few turns of the event loop, and the join then waits on the lock.
        for (let turn = 0; turn < 50; turn += 1) await Bun.sleep(1);
        expect(listAnalyses()._unsafeUnwrap()).toEqual([]);
        release();
        expect((await joined).isOk()).toBe(true);
        expect(listAnalyses()._unsafeUnwrap()).toHaveLength(1);
    });

    test("two joins from two volumes at one time: one creation succeeds, and the other gets other_file_system (scenario: Two joins from two volumes at one time)", async () => {
        const cohort = createProject({ name: asStr256("cohort"), description: null, tags: [] })._unsafeUnwrap();
        const a = folder("a");
        const b = folder("b");
        const check = devicesOf({ [a]: 1, [b]: 2 });

        const [first, second] = await Promise.all([
            createAnalysis({ cwd: a, name: nameOf("A"), projectId: cohort.id }, check),
            createAnalysis({ cwd: b, name: nameOf("B"), projectId: cohort.id }, check),
        ]);

        const outcomes = [first, second].map((result) => (result.isOk() ? "ok" : result.error.type)).sort();
        expect(outcomes).toEqual(["ok", "other_file_system"]);
        expect(listAnalyses()._unsafeUnwrap()).toHaveLength(1);
    });
});
