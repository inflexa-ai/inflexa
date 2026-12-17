import { afterAll, beforeAll, describe, expect, it } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { LogFields, Logger } from "../../lib/logger.js";
import { createReadAccess, resolveSessionRoot, type ReadAccess } from "../read-access.js";
import { EMPTY_PROJECT_VIEW, type ProjectView, type ResolveProjectView } from "../project-view.js";

type Record_ = { msg: string; fields?: LogFields };

function recordingLogger(): { logger: Logger; records: Record_[] } {
    const records: Record_[] = [];
    const logger: Logger = {
        debug: () => {},
        info: () => {},
        warn: (msg, fields) => {
            records.push({ msg, fields });
        },
        error: () => {},
        with: () => logger,
        named: () => logger,
        errorFields: () => ({}),
    };
    return { logger, records };
}

let base: string;
const roots: Record<string, string> = {};

/** A session of analysis A of project P, of the person `user`, with an `auth` that no log may hold. */
function sessionOf(user = "u-member"): AgentSession {
    return {
        identity: { user, org: "org-1" },
        scope: { kind: "analysis", analysisId: "A", projectId: "P" },
        provenance: { agentId: "conversation-agent", callPath: ["conversation-agent"] },
        auth: Object.assign(makeLocalAuth(), { token: "secret-token" }),
    };
}

/** The view of the member: the project with ir1, the sibling B listed, and C readable through an ask. */
const views: Record<string, ProjectView> = {
    "u-member": {
        project: { indexRoots: [{ indexRootId: "ir1", name: "Raw", root: { hostPath: "" } }] },
        siblings: [{ analysisId: "B", name: "Cohort ‮B" }],
    },
};

function accessFor(logger: Logger, resolveProjectView?: ResolveProjectView): ReadAccess {
    return createReadAccess({
        resolveWorkspaceRoot: (id) => (roots[id] === undefined ? Promise.reject(new Error(`unknown resource ${id}`)) : Promise.resolve(roots[id])),
        resolveProjectView:
            resolveProjectView ??
            ((session, ask) => {
                const view = views[session.identity.user] ?? EMPTY_PROJECT_VIEW;
                const project = { indexRoots: view.project.indexRoots.map((indexRoot) => ({ ...indexRoot, root: { hostPath: roots.ir1 ?? "" } })) };
                // The embedder names each asked analysis of the project: C, never D of another project.
                const asked = (ask?.analysisIds ?? []).filter((id) => id === "C").map((id) => ({ analysisId: id, name: "Cohort C" }));
                return Promise.resolve({ project, siblings: [...view.siblings, ...asked] });
            }),
        logger,
    });
}

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "read-access-"));
    for (const id of ["A", "B", "C", "D"]) {
        roots[id] = join(base, "analyses", id);
        await mkdir(join(roots[id], "runs", "r1", "de", "work", "output"), { recursive: true });
        await mkdir(join(roots[id], ".sandbox", "exec-records"), { recursive: true });
        await writeFile(join(roots[id], "runs", "r1", "de", "work", "output", "de.csv"), `gene,padj\n${id},0.01\n`);
        await writeFile(join(roots[id], ".sandbox", "exec-records", "x.json"), "{}");
    }
    roots.ir1 = join(base, "index-roots", "ir1");
    await mkdir(join(roots.ir1, "files", "raw"), { recursive: true });
    await writeFile(join(roots.ir1, "files", "raw", "a.fastq"), "@read\nACGT\n");
    await mkdir(join(base, "outside"), { recursive: true });
    await writeFile(join(base, "outside", "secret.txt"), "secret");
    await symlink(join(base, "outside"), join(roots.B ?? "", "runs", "r1", "de", "work", "swapped"));
    await symlink(join(base, "outside", "secret.txt"), join(roots.A ?? "", "runs", "r1", "de", "work", "leaf.txt"));
    execFileSync("mkfifo", [join(roots.B ?? "", "runs", "r1", "de", "work", "pipe")]);
});

afterAll(async () => {
    await rm(base, { recursive: true, force: true });
});

const readText = async (access: ReadAccess, path: string, session = sessionOf()) =>
    (await access.open(session, path, { kind: "file" }, async ({ handle }) => (await handle.readFile()).toString("utf8")))._unsafeUnwrap();

describe("ReadAccess: each root, each operation", () => {
    it("reads the own tree, an index root, and a listed sibling, and marks only the sibling", async () => {
        const access = accessFor(recordingLogger().logger);
        const own = await readText(access, "/A/runs/r1/de/work/output/de.csv");
        expect(own).toMatchObject({
            kind: "ok",
            value: "gene,padj\nA,0.01\n",
            target: { canonical: "/A/runs/r1/de/work/output/de.csv", root: { kind: "own" } },
        });
        expect(own.kind === "ok" ? own.target.fromAnalysis : "absent").toBeUndefined();

        const indexRoot = await readText(access, "/project/ir1/raw/a.fastq");
        expect(indexRoot).toMatchObject({
            kind: "ok",
            value: "@read\nACGT\n",
            target: { canonical: "/project/ir1/raw/a.fastq", root: { kind: "index_root", indexRootId: "ir1" } },
        });
        expect(indexRoot.kind === "ok" ? indexRoot.target.fromAnalysis : "absent").toBeUndefined();

        const sibling = await readText(access, "/B/runs/r1/de/work/output/de.csv");
        expect(sibling).toMatchObject({ kind: "ok", value: "gene,padj\nB,0.01\n" });
        // The name is cleaned of its bidi override, the same as in the project map.
        expect(sibling.kind === "ok" ? sibling.target.fromAnalysis : undefined).toEqual({ analysisId: "B", name: "Cohort B" });
    });

    it("asks the port for an analysis of the project that the list does not name", async () => {
        const access = accessFor(recordingLogger().logger);
        expect(await readText(access, "/C/runs/r1/de/work/output/de.csv")).toMatchObject({
            kind: "ok",
            target: { fromAnalysis: { analysisId: "C", name: "Cohort C" } },
        });
    });

    it("refuses an analysis of another project, before any read", async () => {
        const { logger, records } = recordingLogger();
        expect(await readText(accessFor(logger), "/D/runs/r1/de/work/output/de.csv")).toEqual({ kind: "out_of_scope" });
        expect(records.map((record) => record.fields?.reason)).toEqual(["not_in_view"]);
    });

    const refused: [string, string][] = [
        ["a .. escape of the own tree", "/A/../B/runs/r1/de/work/output/de.csv"],
        ["a .. escape of an index root", "/project/ir1/../../outside/secret.txt"],
        ["a relative escape", "../../outside/secret.txt"],
        ["an absolute host path", "/etc/hosts"],
        ["a symlink at the end", "/A/runs/r1/de/work/leaf.txt"],
        ["a directory swapped for a symlink in a sibling", "/B/runs/r1/de/work/swapped/secret.txt"],
        ["the records of the own tree", "/A/.sandbox/exec-records/x.json"],
        ["the records of a sibling", "/B/.sandbox/exec-records/x.json"],
        ["an unsafe id", "/a b/x.csv"],
        ["an index root outside the view", "/project/ir9/x.csv"],
    ];
    for (const [name, path] of refused) {
        it(`refuses ${name}, and returns no byte`, async () => {
            expect(await readText(accessFor(recordingLogger().logger), path)).toEqual({ kind: "out_of_scope" });
        });
    }

    it("gives not_found for a named pipe in a sibling, with no wait", async () => {
        expect(await readText(accessFor(recordingLogger().logger), "/B/runs/r1/de/work/pipe")).toMatchObject({ kind: "not_found" });
    });

    it("lists /project as the index root directories of the view, and hides .sandbox under each root", async () => {
        const access = accessFor(recordingLogger().logger);
        expect((await access.list(sessionOf(), "/project"))._unsafeUnwrap()).toEqual({ kind: "ok", entries: [{ name: "ir1", type: "directory" }] });
        const sibling = (await access.list(sessionOf(), "/B"))._unsafeUnwrap();
        expect(sibling.kind === "ok" ? sibling.entries.map((entry) => entry.name) : []).toEqual(["runs"]);
        expect((await access.list(sessionOf(), "/B/.sandbox"))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
    });

    it("stats a file of an index root and refuses the stat of a symlink", async () => {
        const access = accessFor(recordingLogger().logger);
        expect((await access.stat(sessionOf(), "/project/ir1/raw/a.fastq"))._unsafeUnwrap()).toMatchObject({ kind: "ok", type: "file", size: 11 });
        expect((await access.stat(sessionOf(), "/A/runs/r1/de/work/leaf.txt"))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
    });

    it("decides the hits of a search with one view, and drops each hit outside the view", async () => {
        let calls = 0;
        const counting: ResolveProjectView = (session, ask) => {
            calls += 1;
            const asked = (ask?.analysisIds ?? []).filter((id) => id === "C").map((id) => ({ analysisId: id, name: "Cohort C" }));
            const view = views[session.identity.user] ?? EMPTY_PROJECT_VIEW;
            return Promise.resolve({ ...view, siblings: [...view.siblings, ...asked] });
        };
        const decisions = (
            await accessFor(recordingLogger().logger, counting).allows(sessionOf(), ["/A/x.csv", "/B/y.csv", "/C/z.csv", "/D/w.csv"])
        )._unsafeUnwrap();
        expect(decisions.map((decision) => decision.kind)).toEqual(["ok", "ok", "ok", "out_of_scope"]);
        expect(calls).toBe(1);
    });

    it("decides a hit past the first 50 asked analyses, with one view for each page of the ask", async () => {
        const asks: number[] = [];
        const counting: ResolveProjectView = (session, ask) => {
            asks.push(ask?.analysisIds.length ?? 0);
            const asked = (ask?.analysisIds ?? []).filter((id) => id === "C").map((id) => ({ analysisId: id, name: "Cohort C" }));
            const view = views[session.identity.user] ?? EMPTY_PROJECT_VIEW;
            return Promise.resolve({ ...view, siblings: [...view.siblings, ...asked] });
        };
        const others = Array.from({ length: 50 }, (_, index) => `/X${index}/y.csv`);
        const decisions = (await accessFor(recordingLogger().logger, counting).allows(sessionOf(), [...others, "/C/z.csv"]))._unsafeUnwrap();
        expect(decisions.at(-1)?.kind).toBe("ok");
        expect(asks).toEqual([50, 1]);
    });

    it("gives a failure of the port as an error of the read, with no fallback", async () => {
        const failed = await accessFor(recordingLogger().logger, () => Promise.reject(new Error("down"))).open(
            sessionOf(),
            "/project/ir1/raw/a.fastq",
            { kind: "file" },
            () => Promise.resolve("read"),
        );
        expect(failed._unsafeUnwrapErr()).toMatchObject({ type: "read_failed", op: "readAccess.view" });
    });

    it("logs one record for each refusal, with the user, the scope, the agent, the root, the path, and the reason, and no credential", async () => {
        const { logger, records } = recordingLogger();
        await readText(accessFor(logger), "/B/.sandbox/exec-records/x.json");
        expect(records).toEqual([
            {
                msg: "a read is refused",
                fields: {
                    user: "u-member",
                    analysisId: "A",
                    projectId: "P",
                    agentId: "conversation-agent",
                    root: "/B",
                    path: "/B/.sandbox/exec-records/x.json",
                    reason: "private",
                },
            },
        ]);
        expect(JSON.stringify(records)).not.toContain("secret-token");
    });
});

describe("resolveSessionRoot", () => {
    it("gives two index root profiles two roots, and gives no index root id to the resolver of the embedder", async () => {
        const asked: string[] = [];
        const deps = {
            resolveWorkspaceRoot: (id: string) => {
                asked.push(id);
                return Promise.resolve(`/analyses/${id}`);
            },
            resolveProjectView: ((session) =>
                Promise.resolve({
                    project: {
                        indexRoots: [
                            {
                                indexRootId: session.scope.kind === "index_root" ? session.scope.indexRootId : "",
                                name: "x",
                                root: { hostPath: `/index-roots/${session.scope.kind === "index_root" ? session.scope.indexRootId : ""}` },
                            },
                        ],
                    },
                    siblings: [],
                })) satisfies ResolveProjectView,
        };
        const profileOf = (indexRootId: string): AgentSession => ({ ...sessionOf(), scope: { kind: "index_root", indexRootId } });
        expect(await resolveSessionRoot(deps, profileOf("ir1"))).toBe("/index-roots/ir1/profile");
        expect(await resolveSessionRoot(deps, profileOf("ir2"))).toBe("/index-roots/ir2/profile");
        expect(asked).toEqual([]);
    });
});
