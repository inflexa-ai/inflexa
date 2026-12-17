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

/** The view of the member: the project with src1, the sibling B listed, and C readable but not listed. The guest has no project read and reads B only. */
const views: Record<string, ProjectView> = {
    "u-member": {
        project: { sources: [{ sourceId: "src1", name: "Raw", root: { hostPath: "" } }] },
        siblings: [{ analysisId: "B", name: "Cohort ‮B" }],
        readable: { kind: "allExcept", analysisIds: ["E"] },
    },
    "u-guest": { siblings: [{ analysisId: "B", name: "Cohort B" }], readable: { kind: "only", analysisIds: ["B"] } },
};

function accessFor(logger: Logger, resolveProjectView?: ResolveProjectView): ReadAccess {
    return createReadAccess({
        resolveWorkspaceRoot: (id) => (roots[id] === undefined ? Promise.reject(new Error(`unknown resource ${id}`)) : Promise.resolve(roots[id])),
        resolveProjectView:
            resolveProjectView ??
            ((session, ask) => {
                const view = views[session.identity.user] ?? EMPTY_PROJECT_VIEW;
                const project =
                    view.project === undefined
                        ? undefined
                        : { sources: view.project.sources.map((source) => ({ ...source, root: { hostPath: roots.src1 ?? "" } })) };
                // The embedder names each asked analysis of the project that the person can read: C, never D of another project.
                const asked = (ask?.analysisIds ?? [])
                    .filter((id) => id === "C" && view.readable.kind !== "only")
                    .map((id) => ({ analysisId: id, name: "Cohort C" }));
                return Promise.resolve({ ...view, project, siblings: [...view.siblings, ...asked] });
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
    roots.src1 = join(base, "sources", "src1");
    await mkdir(join(roots.src1, "files", "raw"), { recursive: true });
    await writeFile(join(roots.src1, "files", "raw", "a.fastq"), "@read\nACGT\n");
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
    it("reads the own tree, a source, and a listed sibling, and marks only the sibling", async () => {
        const access = accessFor(recordingLogger().logger);
        const own = await readText(access, "/A/runs/r1/de/work/output/de.csv");
        expect(own).toMatchObject({
            kind: "ok",
            value: "gene,padj\nA,0.01\n",
            target: { canonical: "/A/runs/r1/de/work/output/de.csv", root: { kind: "own" } },
        });
        expect(own.kind === "ok" ? own.target.fromAnalysis : "absent").toBeUndefined();

        const source = await readText(access, "/project/src1/raw/a.fastq");
        expect(source).toMatchObject({
            kind: "ok",
            value: "@read\nACGT\n",
            target: { canonical: "/project/src1/raw/a.fastq", root: { kind: "source", sourceId: "src1" } },
        });
        expect(source.kind === "ok" ? source.target.fromAnalysis : "absent").toBeUndefined();

        const sibling = await readText(access, "/B/runs/r1/de/work/output/de.csv");
        expect(sibling).toMatchObject({ kind: "ok", value: "gene,padj\nB,0.01\n" });
        // The name is cleaned of its bidi override, the same as in the project map.
        expect(sibling.kind === "ok" ? sibling.target.fromAnalysis : undefined).toEqual({ analysisId: "B", name: "Cohort B" });
    });

    it("asks the port for a readable analysis that the list does not name", async () => {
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

    it("refuses an analysis that the readable set excludes, with no second call of the port", async () => {
        let calls = 0;
        const access = accessFor(recordingLogger().logger, (session) => {
            calls += 1;
            return Promise.resolve(views[session.identity.user] ?? EMPTY_PROJECT_VIEW);
        });
        expect(await readText(access, "/E/x.csv")).toEqual({ kind: "out_of_scope" });
        expect(calls).toBe(1);
    });

    it("cuts a person without project read from the project files, and reads the siblings of that person", async () => {
        const access = accessFor(recordingLogger().logger);
        const guest = sessionOf("u-guest");
        expect(await readText(access, "/project/src1/raw/a.fastq", guest)).toEqual({ kind: "out_of_scope" });
        expect((await access.list(guest, "/project"))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
        expect(await readText(access, "/C/runs/r1/de/work/output/de.csv", guest)).toEqual({ kind: "out_of_scope" });
        expect(await readText(access, "/B/runs/r1/de/work/output/de.csv", guest)).toMatchObject({ kind: "ok" });
    });

    const refused: [string, string][] = [
        ["a .. escape of the own tree", "/A/../B/runs/r1/de/work/output/de.csv"],
        ["a .. escape of a source", "/project/src1/../../outside/secret.txt"],
        ["a relative escape", "../../outside/secret.txt"],
        ["an absolute host path", "/etc/hosts"],
        ["a symlink at the end", "/A/runs/r1/de/work/leaf.txt"],
        ["a directory swapped for a symlink in a sibling", "/B/runs/r1/de/work/swapped/secret.txt"],
        ["the records of the own tree", "/A/.sandbox/exec-records/x.json"],
        ["the records of a sibling", "/B/.sandbox/exec-records/x.json"],
        ["an unsafe id", "/a b/x.csv"],
        ["a source outside the view", "/project/src9/x.csv"],
    ];
    for (const [name, path] of refused) {
        it(`refuses ${name}, and returns no byte`, async () => {
            expect(await readText(accessFor(recordingLogger().logger), path)).toEqual({ kind: "out_of_scope" });
        });
    }

    it("gives not_found for a named pipe in a sibling, with no wait", async () => {
        expect(await readText(accessFor(recordingLogger().logger), "/B/runs/r1/de/work/pipe")).toMatchObject({ kind: "not_found" });
    });

    it("lists /project as the source directories of the view, and hides .sandbox under each root", async () => {
        const access = accessFor(recordingLogger().logger);
        expect((await access.list(sessionOf(), "/project"))._unsafeUnwrap()).toEqual({ kind: "ok", entries: [{ name: "src1", type: "directory" }] });
        const sibling = (await access.list(sessionOf(), "/B"))._unsafeUnwrap();
        expect(sibling.kind === "ok" ? sibling.entries.map((entry) => entry.name) : []).toEqual(["runs"]);
        expect((await access.list(sessionOf(), "/B/.sandbox"))._unsafeUnwrap()).toEqual({ kind: "out_of_scope" });
    });

    it("stats a file of a source and refuses the stat of a symlink", async () => {
        const access = accessFor(recordingLogger().logger);
        expect((await access.stat(sessionOf(), "/project/src1/raw/a.fastq"))._unsafeUnwrap()).toMatchObject({ kind: "ok", type: "file", size: 11 });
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
            "/project/src1/raw/a.fastq",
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
    it("gives two source profiles two roots, and gives no source id to the resolver of the embedder", async () => {
        const asked: string[] = [];
        const deps = {
            resolveWorkspaceRoot: (id: string) => {
                asked.push(id);
                return Promise.resolve(`/analyses/${id}`);
            },
            resolveProjectView: ((session) =>
                Promise.resolve({
                    project: {
                        sources: [
                            {
                                sourceId: session.scope.kind === "source" ? session.scope.sourceId : "",
                                name: "x",
                                root: { hostPath: `/sources/${session.scope.kind === "source" ? session.scope.sourceId : ""}` },
                            },
                        ],
                    },
                    siblings: [],
                    readable: { kind: "only", analysisIds: [] },
                })) satisfies ResolveProjectView,
        };
        const profileOf = (sourceId: string): AgentSession => ({ ...sessionOf(), scope: { kind: "source", sourceId } });
        expect(await resolveSessionRoot(deps, profileOf("src1"))).toBe("/sources/src1/profile");
        expect(await resolveSessionRoot(deps, profileOf("src2"))).toBe("/sources/src2/profile");
        expect(asked).toEqual([]);
    });
});
