import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { hungMarker, releaseHungMarker } from "../../../test_support/hung_marker.ts";
import { stringContaining } from "../../../test_support/matchers.ts";
import {
    anchorPathForAnalysisId,
    archivedOutputSubdir,
    disposeWorkspace,
    ensureOutputDir,
    locateExistingOutputDir,
    locateOrEnsureOutputDir,
    readableWorkspaceRootForAnalysisId,
    resolveOutputDir,
    workspaceDataDir,
    workspaceRootForAnalysisId,
    workspaceToRetire,
} from "../output.ts";
import { writeMarker } from "../../anchor/marker.ts";
import { deleteAnalysis, insertAnchor, updateAnchorCachedPath } from "../../../db/primary_mutation.ts";
import * as fs from "../../../lib/fs.ts";
import { asStr256 } from "../../../lib/types.ts";
import type { Analysis } from "../../../types/analysis.ts";

const created: string[] = [];

function tmp(): string {
    const dir = mkdtempSync(join(tmpdir(), "inflexa-output-"));
    created.push(dir);
    return dir;
}

function analysis(overrides: Partial<Analysis> = {}): Analysis {
    return {
        id: "ana1",
        createdAt: 1,
        updatedAt: 1,
        name: asStr256("A"),
        slug: "myslug",
        anchorId: "A1",
        projectId: "p1",
        ...overrides,
    };
}

function insertAnchorAt(id: string, cachedPath: string): void {
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath, markerWritten: true, lastSeen: 1 })._unsafeUnwrap();
}

// A resolvable "A1" anchor: marker on disk + row with the marker's path cached, so
// resolveAnchor's cheap cached-path step hits without any search.
async function anchoredHome(): Promise<string> {
    const home = tmp();
    (await writeMarker(home, "A1"))._unsafeUnwrap();
    insertAnchorAt("A1", home);
    return home;
}

beforeEach(() => {
    freshDb();
});

afterEach(() => {
    for (const dir of created) {
        // The non-writable-anchor test leaves its dir read-only; restore the write bit so the
        // recursive removal below can delete the marker inside. The unresolvable-anchor test
        // already deleted its dir — hence the existsSync guard.
        if (existsSync(dir)) chmodSync(dir, 0o755);
        rmSync(dir, { recursive: true, force: true });
    }
    created.length = 0;
});

describe("resolveOutputDir", () => {
    test("a resolvable, writable anchor → the derived root at <anchor>/.inflexa/analyses/<slug>", async () => {
        const home = await anchoredHome();
        expect((await resolveOutputDir(analysis()))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug"));
    });

    test("a resolvable but non-writable anchor → workspace_unavailable naming the folder (no fallback)", async () => {
        const home = await anchoredHome();
        chmodSync(home, 0o555);
        const error = (await resolveOutputDir(analysis()))._unsafeUnwrapErr();
        expect(error.type).toBe("workspace_unavailable");
        if (error.type === "workspace_unavailable") expect(error.message).toContain(home);
    });

    test("an unresolvable anchor → workspace_unavailable (no fallback)", async () => {
        const gone = tmp();
        insertAnchorAt("A1", gone);
        rmSync(gone, { recursive: true, force: true }); // anchor can no longer be located
        expect((await resolveOutputDir(analysis()))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
    });
});

describe("the message of a home folder that is not located", () => {
    test("a folder that the disk does not show was deleted", async () => {
        const home = await anchoredHome();
        rmSync(home, { recursive: true });
        const refused = (await resolveOutputDir(analysis()))._unsafeUnwrapErr();
        expect(refused).toMatchObject({ type: "workspace_unavailable", message: stringContaining("the folder was deleted") });
    });

    test("a folder that gives an error cannot be reached now, also at a second read", async () => {
        const home = await anchoredHome();
        chmodSync(home, 0o000);
        for (let read = 1; read <= 2; read++) {
            const refused = (await resolveOutputDir(analysis()))._unsafeUnwrapErr();
            expect(refused).toMatchObject({ type: "workspace_unavailable", message: stringContaining(`${home} cannot be reached now`) });
            expect(refused).not.toMatchObject({ message: stringContaining("deleted") });
        }
    });
});

describe("locateExistingOutputDir", () => {
    test("an existing tree is revealed even when the home folder is not writable", async () => {
        const home = await anchoredHome();
        // Materialize the tree while the folder is still writable, then revoke write.
        (await ensureOutputDir(analysis()))._unsafeUnwrap();
        chmodSync(home, 0o555);

        // resolveOutputDir (the write path) refuses, but the reveal path returns the tree.
        expect((await resolveOutputDir(analysis()))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
        expect((await locateExistingOutputDir(analysis()))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug"));
    });

    test("a reachable folder with no materialized tree → ok(null)", async () => {
        await anchoredHome();
        expect((await locateExistingOutputDir(analysis()))._unsafeUnwrap()).toBeNull();
    });

    test("an unlocatable folder → workspace_unavailable", async () => {
        const gone = tmp();
        insertAnchorAt("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        expect((await locateExistingOutputDir(analysis()))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
    });
});

describe("locateOrEnsureOutputDir", () => {
    test("an existing tree under a read-only home folder is given as it is", async () => {
        const home = await anchoredHome();
        const tree = join(home, ".inflexa", "analyses", "myslug");
        (await ensureOutputDir(analysis()))._unsafeUnwrap();
        chmodSync(home, 0o555);

        expect((await locateOrEnsureOutputDir(analysis()))._unsafeUnwrap()).toBe(tree);
    });

    test("an absent tree under a writable home folder is made", async () => {
        const home = await anchoredHome();
        const tree = join(home, ".inflexa", "analyses", "myslug");
        expect(existsSync(tree)).toBe(false);

        expect((await locateOrEnsureOutputDir(analysis()))._unsafeUnwrap()).toBe(tree);
        expect(existsSync(tree)).toBe(true);
    });

    test("an absent tree under a read-only home folder is workspace_unavailable, and nothing is made", async () => {
        const home = await anchoredHome();
        chmodSync(home, 0o555);

        expect((await locateOrEnsureOutputDir(analysis()))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
        expect(existsSync(join(home, ".inflexa", "analyses"))).toBe(false);
    });
});

describe("workspaceDataDir", () => {
    test("appends data/ to the resolved workspace root", async () => {
        const home = await anchoredHome();
        expect((await workspaceDataDir(analysis()))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug", "data"));
    });

    test("propagates the root's workspace_unavailable unchanged", async () => {
        const gone = tmp();
        insertAnchorAt("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        expect((await workspaceDataDir(analysis()))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
    });
});

describe("anchorPathForAnalysisId", () => {
    test("resolves the folder the analysis lives in — its anchor, not its workspace", async () => {
        const home = await anchoredHome();
        insertTestAnalysis(analysis());
        // Deliberately the bare home folder: the caller spawns a child there, so it must NOT be the
        // `.inflexa/analyses/<slug>` workspace the other resolver returns.
        expect(await anchorPathForAnalysisId("ana1")).toBe(home);
    });

    test("an unknown analysis is null, not a throw or an error — the caller has a fallback", async () => {
        expect(await anchorPathForAnalysisId("ghost")).toBeNull();
    });

    test("an analysis whose folder is gone is null (routine desync, never a hard failure)", async () => {
        const gone = tmp();
        insertAnchorAt("A1", gone);
        insertTestAnalysis(analysis());
        rmSync(gone, { recursive: true, force: true }); // the folder can no longer be located
        expect(await anchorPathForAnalysisId("ana1")).toBeNull();
    });
});

describe("workspaceRootForAnalysisId", () => {
    test("looks up the analysis row by id and resolves its workspace root", async () => {
        const home = await anchoredHome();
        insertTestAnalysis(analysis());
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug"));
    });

    test("an unknown id → workspace_unavailable (a deleted row has no workspace), not a DbError", async () => {
        expect((await workspaceRootForAnalysisId("ghost"))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
    });

    test("scenario: The folder changes between two reads: the second read gives the new folder, and a deleted analysis gives none", async () => {
        const home = await anchoredHome();
        insertTestAnalysis(analysis());
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug"));

        const { anchorId } = analysis();
        const copy = tmp();
        (await writeMarker(copy, anchorId))._unsafeUnwrap();
        updateAnchorCachedPath(anchorId, home, copy)._unsafeUnwrap();
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrap()).toBe(join(copy, ".inflexa", "analyses", "myslug"));

        deleteAnalysis("ana1", "any")._unsafeUnwrap();
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
    });

    test("the id of a deleted analysis never gives the folder of an analysis with that name", async () => {
        await anchoredHome();
        insertTestAnalysis(analysis({ id: "ana2", name: asStr256("ana1"), slug: "ana1" }));

        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
        expect((await readableWorkspaceRootForAnalysisId("ana1"))._unsafeUnwrapErr().type).toBe("workspace_unavailable");
        expect(await anchorPathForAnalysisId("ana1")).toBeNull();
    });

    test("a folder that the person repairs gives its root at the next read", async () => {
        const home = await anchoredHome();
        insertTestAnalysis(analysis());
        chmodSync(home, 0o555);
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrapErr().type).toBe("workspace_unavailable");

        chmodSync(home, 0o755);
        expect((await workspaceRootForAnalysisId("ana1"))._unsafeUnwrap()).toBe(join(home, ".inflexa", "analyses", "myslug"));
    });
});

describe("disposeWorkspace", () => {
    const retire = (target: Analysis, mode: "archive" | "delete") => workspaceToRetire(target).andThen((found) => disposeWorkspace(target, found, mode));

    const UNREACHABLE = "The folder of this analysis cannot be reached now. Connect the drive, then delete it again.";

    /** Seed a live workspace tree with one run artifact in it. Returns the anchor home. */
    async function seedWorkspace(): Promise<string> {
        const home = await anchoredHome();
        insertTestAnalysis(analysis());
        const root = join(home, ".inflexa", "analyses", "myslug");
        mkdirSync(join(root, "runs", "run-1"), { recursive: true });
        writeFileSync(join(root, "runs", "run-1", "result.csv"), "gene,count");
        return home;
    }

    test("archive moves the tree out of analyses/ and keeps its contents", async () => {
        const home = await seedWorkspace();

        const outcome = (await retire(analysis(), "archive"))._unsafeUnwrap();
        expect(outcome.kind).toBe("archived");

        expect(existsSync(join(home, ".inflexa", "analyses", "myslug"))).toBe(false);
        const archived = join(home, archivedOutputSubdir("myslug"));
        expect(readFileSync(join(archived, "runs", "run-1", "result.csv"), "utf-8")).toBe("gene,count");
    });

    // The whole point: a freed slug must not resolve onto its predecessor's artifacts.
    test("after archiving, the live slug path is free for a new analysis of the same name", async () => {
        const home = await seedWorkspace();
        (await retire(analysis(), "archive"))._unsafeUnwrap();
        expect(existsSync(join(home, ".inflexa", "analyses", "myslug", "runs"))).toBe(false);
    });

    test("archiving the same slug twice suffixes rather than clobbering the first archive", async () => {
        const home = await seedWorkspace();
        (await retire(analysis(), "archive"))._unsafeUnwrap();

        // A second analysis takes the freed slug, then is itself deleted.
        mkdirSync(join(home, ".inflexa", "analyses", "myslug"), { recursive: true });
        writeFileSync(join(home, ".inflexa", "analyses", "myslug", "second.txt"), "second");
        const outcome = (await retire(analysis(), "archive"))._unsafeUnwrap();

        expect(outcome.kind === "archived" && outcome.path.endsWith("myslug-2")).toBe(true);
        // The first archive is untouched.
        expect(existsSync(join(home, archivedOutputSubdir("myslug"), "runs", "run-1", "result.csv"))).toBe(true);
        expect(readFileSync(join(home, `${archivedOutputSubdir("myslug")}-2`, "second.txt"), "utf-8")).toBe("second");
    });

    test("delete removes the tree and archives nothing", async () => {
        const home = await seedWorkspace();

        expect((await retire(analysis(), "delete"))._unsafeUnwrap().kind).toBe("deleted");
        expect(existsSync(join(home, ".inflexa", "analyses", "myslug"))).toBe(false);
        expect(existsSync(join(home, ".inflexa", "analyses_archived"))).toBe(false);
    });

    test("a never-created tree is `absent`, not an error", async () => {
        await anchoredHome();
        insertTestAnalysis(analysis());
        expect((await retire(analysis(), "archive"))._unsafeUnwrap().kind).toBe("absent");
    });

    test("an unlocatable anchor is `absent` — the tree lived inside the folder that vanished", async () => {
        const gone = tmp();
        insertAnchorAt("A1", gone);
        rmSync(gone, { recursive: true, force: true });
        expect((await retire(analysis(), "archive"))._unsafeUnwrap().kind).toBe("absent");
    });

    test("a home folder that gives an error is an err, and never `absent`", async () => {
        const home = await seedWorkspace();
        chmodSync(home, 0o000);
        const refused = (await retire(analysis(), "archive"))._unsafeUnwrapErr();
        chmodSync(home, 0o755);
        expect(refused).toEqual({ type: "workspace_unavailable", message: UNREACHABLE });
        expect(existsSync(join(home, ".inflexa", "analyses", "myslug", "runs", "run-1", "result.csv"))).toBe(true);
    });

    test("a home folder that does not answer is an err, and never `absent`", async () => {
        const home = await seedWorkspace();
        rmSync(join(home, ".inflexa", "id"));
        const pipe = hungMarker(home);
        try {
            const refused = (await retire(analysis(), "delete"))._unsafeUnwrapErr();
            expect(refused).toEqual({ type: "workspace_unavailable", message: UNREACHABLE });
        } finally {
            releaseHungMarker(pipe);
        }
        expect(existsSync(join(home, ".inflexa", "analyses", "myslug", "runs", "run-1", "result.csv"))).toBe(true);
    });

    test("a workspace folder that gives an error is an err, and never `absent`", async () => {
        const home = await seedWorkspace();
        const analyses = join(home, ".inflexa", "analyses");
        chmodSync(analyses, 0o000);
        const refused = (await retire(analysis(), "delete"))._unsafeUnwrapErr();
        chmodSync(analyses, 0o755);
        expect(refused).toEqual({ type: "workspace_unavailable", message: UNREACHABLE });
        expect(existsSync(join(analyses, "myslug", "runs", "run-1", "result.csv"))).toBe(true);
    });

    test.each(["archive", "delete"] as const)("a folder that goes away after the look fails the disposal %s", async (mode) => {
        const home = await seedWorkspace();
        const found = (await workspaceToRetire(analysis()))._unsafeUnwrap();
        rmSync(join(home, ".inflexa", "analyses", "myslug"), { recursive: true });
        expect((await disposeWorkspace(analysis(), found, mode))._unsafeUnwrapErr().type).toBe("mutation_failed");
    });

    test("a marker that comes back during the look gives the folder, and never counts as the marker of another anchor", async () => {
        const home = await seedWorkspace();
        const id = join(home, ".inflexa", "id");
        const text = readFileSync(id, "utf-8");
        rmSync(id);
        const look = fs.lookAtPath;
        const spy = spyOn(fs, "lookAtPath").mockImplementation((path) => {
            writeFileSync(id, text);
            return look(path);
        });
        const found = (await workspaceToRetire(analysis()))._unsafeUnwrap();
        spy.mockRestore();
        expect(found).toEqual({ home, root: join(home, ".inflexa", "analyses", "myslug") });
    });

    // The delete flow disposes BEFORE dropping the row precisely so this failure changes nothing.
    test("a tree that cannot be moved is an err, and the tree survives", async () => {
        const home = await seedWorkspace();
        // Read-only `.inflexa/` blocks both the archive mkdir and the rename out of `analyses/`.
        chmodSync(join(home, ".inflexa"), 0o555);
        try {
            expect((await retire(analysis(), "archive"))._unsafeUnwrapErr().type).toBe("mutation_failed");
            expect(existsSync(join(home, ".inflexa", "analyses", "myslug", "runs", "run-1", "result.csv"))).toBe(true);
        } finally {
            chmodSync(join(home, ".inflexa"), 0o755);
        }
    });
});
