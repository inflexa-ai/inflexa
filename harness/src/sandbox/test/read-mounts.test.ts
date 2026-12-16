import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { ProjectSource, ProjectView } from "../../workspace/project-view.js";
import { readMountsOf } from "../read-mounts.js";

let base: string;

const session: AgentSession = {
    identity: { user: "u-1" },
    scope: { kind: "analysis", analysisId: "A", projectId: "P" },
    provenance: { agentId: "step-agent", callPath: ["step-agent"] },
    auth: makeLocalAuth(),
};

const sourceAt = (sourceId: string): ProjectSource => ({ sourceId, name: sourceId, root: { hostPath: join(base, "sources", sourceId) } });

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
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

describe("readMountsOf", () => {
    it("gives the own root, each staged source, and each listed sibling at its workspace root", async () => {
        const view: ProjectView = {
            project: { sources: [sourceAt("s1"), sourceAt("unstaged"), sourceAt("linked"), sourceAt("s0")] },
            siblings: [{ analysisId: "B", name: "Cohort B" }],
            readable: { kind: "all" },
        };
        const mounts = (await readMountsOf(depsFor(view), session, "/own/A"))._unsafeUnwrap();
        expect(mounts).toEqual({
            ownRoot: "/own/A",
            sources: [
                { sourceId: "s1", hostPath: join(base, "sources", "s1", "files") },
                { sourceId: "s0", hostPath: join(base, "sources", "s0", "files") },
            ],
            siblings: [{ analysisId: "B", hostPath: join(base, "analyses", "B") }],
        });
    });

    it("mounts the first 64 staged sources in the order of the view", async () => {
        const sources = [sourceAt("unstaged"), ...Array.from({ length: 70 }, (_, index) => sourceAt(`s${index}`))];
        const mounts = (await readMountsOf(depsFor({ project: { sources }, siblings: [], readable: { kind: "all" } }), session, "/own/A"))._unsafeUnwrap();
        expect(mounts.sources).toHaveLength(64);
        expect(mounts.sources[0]?.sourceId).toBe("s0");
        expect(mounts.sources.at(-1)?.sourceId).toBe("s63");
    });

    it("mounts no source when the person cannot read the project", async () => {
        const mounts = (await readMountsOf(depsFor({ siblings: [], readable: { kind: "only", analysisIds: [] } }), session, "/own/A"))._unsafeUnwrap();
        expect(mounts).toEqual({ ownRoot: "/own/A", sources: [], siblings: [] });
    });

    it("fails when the port fails, and gives no mount", async () => {
        const failure = (await readMountsOf(depsFor({ rejection: "the project service is down" }), session, "/own/A"))._unsafeUnwrapErr();
        expect(failure.kind).toBe("port_failed");
    });
});
