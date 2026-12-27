import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { chmod, lstat, readdir, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { createCapturingLogger } from "../../__tests__/setup/logger.js";
import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { ProjectIndexRoot, ProjectView } from "../../workspace/project-view.js";
import { readMountsOf } from "../read-mounts.js";

let base: string;

const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "A", projectId: "P" },
    provenance: { agentId: "step-agent", callPath: ["step-agent"] },
    auth: makeLocalAuth(),
};

const sourceAt = (indexRootId: string): ProjectIndexRoot => ({
    indexRootId,
    name: indexRootId,
    root: { hostPath: join(base, "sources", indexRootId) },
    protected: false,
});

function depsFor(view: ProjectView | { readonly rejection: string }) {
    return {
        resolveWorkspaceRoot: (id: string) => Promise.resolve(join(base, "analyses", id)),
        resolveProjectView: () => ("rejection" in view ? Promise.reject(new Error(view.rejection)) : Promise.resolve(view)),
    };
}

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "read-mounts-"));
    for (let index = 0; index < 70; index++) await mkdir(join(base, "sources", `s${index}`, "files"), { recursive: true });
    await mkdir(join(base, "sources", "unstaged"), { recursive: true });
    await mkdir(join(base, "sources", "linked"), { recursive: true });
    await symlink(join(base, "sources", "s0", "files"), join(base, "sources", "linked", "files"));
    await mkdir(join(base, "analyses", "B", ".sandbox"), { recursive: true });
    await mkdir(join(base, "analyses", "C"), { recursive: true });
    await mkdir(join(base, "analyses", "E"), { recursive: true });
    await symlink(join(base, "analyses", "B", ".sandbox"), join(base, "analyses", "E", ".sandbox"));
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("readMountsOf", () => {
    it("gives the own root, each staged source, and each listed sibling at its workspace root", async () => {
        const view: ProjectView = {
            project: { indexRoots: [sourceAt("s1"), sourceAt("unstaged"), sourceAt("linked"), sourceAt("s0")] },
            output: null,
            outputsProtected: false,
            siblings: [{ analysisId: "B", name: "Cohort B", output: null, outputsProtected: false }],
        };
        const mounts = (await readMountsOf(depsFor(view), session, "/own/A"))._unsafeUnwrap();
        expect(mounts).toEqual({
            ownRoot: "/own/A",
            indexRoots: [
                { indexRootId: "s1", hostPath: join(base, "sources", "s1", "files") },
                { indexRootId: "s0", hostPath: join(base, "sources", "s0", "files") },
            ],
            siblings: [{ analysisId: "B", hostPath: join(base, "analyses", "B") }],
        });
    });

    it("mounts no sibling whose tree is absent or whose .sandbox is a symlink, and makes a .sandbox that is absent, thus the mount can hide it", async () => {
        const view: ProjectView = {
            project: { indexRoots: [] },
            output: null,
            outputsProtected: false,
            siblings: ["B", "C", "D", "E"].map((analysisId) => ({ analysisId, name: analysisId, output: null, outputsProtected: false })),
        };
        const mounts = (await readMountsOf(depsFor(view), session, "/own/A"))._unsafeUnwrap();
        expect(mounts.siblings).toEqual([
            { analysisId: "B", hostPath: join(base, "analyses", "B") },
            { analysisId: "C", hostPath: join(base, "analyses", "C") },
        ]);
        expect((await lstat(join(base, "analyses", "C", ".sandbox"))).isDirectory()).toBe(true);
        expect(await readdir(join(base, "analyses"))).not.toContain("D");
    });

    it("mounts the first 64 staged index roots in the order of the view", async () => {
        const indexRoots = [sourceAt("unstaged"), ...Array.from({ length: 70 }, (_, index) => sourceAt(`s${index}`))];
        const mounts = (
            await readMountsOf(depsFor({ project: { indexRoots }, output: null, outputsProtected: false, siblings: [] }), session, "/own/A")
        )._unsafeUnwrap();
        expect(mounts.indexRoots).toHaveLength(64);
        expect(mounts.indexRoots[0]?.indexRootId).toBe("s0");
        expect(mounts.indexRoots.at(-1)?.indexRootId).toBe("s63");
    });

    it("mounts no index root when the project has none", async () => {
        const mounts = (
            await readMountsOf(depsFor({ project: { indexRoots: [] }, output: null, outputsProtected: false, siblings: [] }), session, "/own/A")
        )._unsafeUnwrap();
        expect(mounts).toEqual({ ownRoot: "/own/A", indexRoots: [], siblings: [] });
    });

    it.skipIf(process.getuid?.() === 0)("mounts no sibling whose tree cannot be read, and logs the sibling and the error", async () => {
        const locked = join(base, "analyses", "L");
        await mkdir(locked, { recursive: true });
        await chmod(locked, 0o000);
        try {
            const logger = createCapturingLogger();
            const view: ProjectView = {
                project: { indexRoots: [] },
                output: null,
                outputsProtected: false,
                siblings: [{ analysisId: "L", name: "L", output: null, outputsProtected: false }],
            };
            const mounts = (await readMountsOf({ ...depsFor(view), logger }, session, "/own/A"))._unsafeUnwrap();

            expect(mounts.siblings).toEqual([]);
            const warns = logger.records.filter((record) => record.level === "warn");
            expect(warns).toHaveLength(1);
            // The op names the call that failed: the real path on macOS, the open on Linux.
            expect(warns[0]?.fields).toMatchObject({ siblingId: "L", type: "permission_denied" });
        } finally {
            await chmod(locked, 0o755);
        }
    });

    it("fails when the port fails, and gives no mount", async () => {
        const failure = (await readMountsOf(depsFor({ rejection: "the project service is down" }), session, "/own/A"))._unsafeUnwrapErr();
        expect(failure.kind).toBe("port_failed");
    });
});
