import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { randomUUIDv7 } from "bun";

import { runCliAsync } from "../../../test_support/cli.ts";
import { freshDb, insertTestAnalysis } from "../../../test_support/db.ts";
import { startTestServer, type TestServer } from "../../../test_support/server.ts";
import { createProject, insertAnchor, updateAnalysisProject } from "../../../db/primary_mutation.ts";
import { findProjectByRef } from "../../../db/primary_query.ts";
import { asStr256 } from "../../../lib/types.ts";
import { lockProjectOfAnalysis, lockProjects } from "../project.ts";

// e2e: drive the real `inflexa` binary as a subprocess. The command is a client of the local server, thus
// each test starts a server in this process (startTestServer) over the sandboxed DB that freshDb() lays
// down. The child finds the server through `server.childEnv`, and the parent reads back through the same
// DB to assert persisted STATE, not just stdout. `runCliAsync`, because a sync spawn would block the event
// loop that answers the child.
let server: TestServer;

beforeEach(() => {
    freshDb();
    server = startTestServer();
});

afterEach(async () => {
    await server.stop();
});

describe("inflexa project new (e2e)", () => {
    test("creates a project: exits 0, prints confirmation, persists the row", async () => {
        const result = await runCliAsync(["project", "new", "Acme"], { env: server.childEnv });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('Created project "Acme"');
        // Through `string | undefined`: the persisted name is the opaque Str256 brand.
        const persisted: string | undefined = findProjectByRef("Acme")._unsafeUnwrap()?.name;
        expect(persisted).toBe("Acme");
    });

    test("rejects a duplicate name: exits non-zero with an explanatory error", async () => {
        expect((await runCliAsync(["project", "new", "Acme"], { env: server.childEnv })).exitCode).toBe(0);
        const dup = await runCliAsync(["project", "new", "Acme"], { env: server.childEnv });
        expect(dup.exitCode).not.toBe(0);
        expect(dup.stderr).toContain("already exists");
    });

    test("rejects a blank name", async () => {
        const result = await runCliAsync(["project", "new", "   "], { env: server.childEnv });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("Invalid project name");
    });
});

describe("inflexa project ls (e2e)", () => {
    test("lists each project with its tags and its analysis count", async () => {
        expect((await runCliAsync(["project", "new", "Acme", "--tags", "rna, liver"], { env: server.childEnv })).exitCode).toBe(0);
        const result = await runCliAsync(["project", "ls"], { env: server.childEnv });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Projects (1):");
        expect(result.stdout).toContain("Acme [rna, liver]  (0 analyses)");
    });

    test("says so when there are no projects", async () => {
        const result = await runCliAsync(["project", "ls"], { env: server.childEnv });
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("No projects.");
    });
});

describe("the server check (e2e)", () => {
    test("with no server, the command stops with the instruction to start one", async () => {
        await server.stop();
        const result = await runCliAsync(["project", "ls"], { env: server.childEnv });
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("inflexa server");
        server = startTestServer();
    });
});

describe("the lock of each project", () => {
    beforeEach(() => {
        freshDb();
    });

    test("a second holder of one project waits for the release", async () => {
        const events: string[] = [];
        const first = await lockProjects(["p1"]);
        const second = lockProjects(["p1"]).then((release) => {
            events.push("second");
            release();
        });
        await Bun.sleep(5);
        events.push("first releases");
        first();
        await second;
        expect(events).toEqual(["first releases", "second"]);
    });

    test("two holders of the same two projects take them in the order of the ids, thus neither waits for the other", async () => {
        const one = lockProjects(["p2", "p1"]);
        const two = lockProjects(["p1", "p2"]);
        (await one)();
        (await two)();
    });

    test("a release frees each lock, and a second call of it does nothing", async () => {
        const release = await lockProjects(["p1", "p2"]);
        release();
        release();
        (await lockProjects(["p1"]))();
        (await lockProjects(["p2"]))();
    });

    test("the lock of the project of an analysis reads the project again under the lock, and follows a move", async () => {
        const target = createProject({ name: asStr256("target"), description: null, tags: [] })._unsafeUnwrap();
        const analysis = insertTestAnalysis({
            id: "a1",
            createdAt: 1,
            updatedAt: 1,
            name: asStr256("A"),
            slug: "a",
            anchorId: anchorOf("/data/a"),
            projectId: "source-project",
        });
        const moving = await lockProjects([analysis.projectId]);
        const held = lockProjectOfAnalysis("a1");
        // The holder of the old project moves the analysis, then releases: the waiter reads the new project and locks it.
        updateAnalysisProject("a1", target.id)._unsafeUnwrap();
        moving();
        const result = (await held)._unsafeUnwrap();
        expect(result?.projectId).toBe(target.id);
        result?.release();
    });

    test("an analysis that is gone gives null", async () => {
        expect((await lockProjectOfAnalysis("nope"))._unsafeUnwrap()).toBeNull();
    });
});

/** An anchor row at `path`, for a test analysis. */
function anchorOf(path: string): string {
    const id = randomUUIDv7();
    insertAnchor({ id, createdAt: 1, updatedAt: 1, cachedPath: path, markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
    return id;
}
