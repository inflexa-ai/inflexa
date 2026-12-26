/** The scenarios of the artifact-manifest spec, "The harness ships the two answers for a disk". */

import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, mkdtemp, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { makeLocalAuth } from "../../auth/local-auth-context.js";
import type { AgentSession } from "../../auth/types.js";
import type { DiskRootsDeps } from "../../workspace/disk-roots.js";
import { createWorkspaceDiskFiles } from "../../workspace/disk-roots.js";
import { NO_KEYS } from "../../workspace/__fixtures__/read-access.js";
import type { ProjectView } from "../../workspace/project-view.js";
import { createDiskStepFiles } from "../disk-step-files.js";

const session: AgentSession = {
    identity: { user: "u-1", org: "org-1" },
    scope: { kind: "analysis", analysisId: "A", projectId: "P" },
    provenance: { agentId: "step-agent", callPath: ["step-agent"] },
    auth: makeLocalAuth(),
};
const step = { resourceId: "A", runId: "r2", stepId: "de" };

let base: string;
let deps: DiskRootsDeps;

async function put(path: string, content = "x"): Promise<void> {
    await mkdir(join(base, path, ".."), { recursive: true });
    await writeFile(join(base, path), content);
}

beforeAll(async () => {
    base = await mkdtemp(join(tmpdir(), "disk-step-files-"));
    const view: ProjectView = {
        project: { indexRoots: [{ indexRootId: "s1", name: "Raw", root: { hostPath: join(base, "s1") }, protected: false }] },
        output: null,
        outputsProtected: false,
        siblings: [{ analysisId: "B", name: "B", output: null, outputsProtected: false }],
    };
    deps = { resolveWorkspaceRoot: (id) => Promise.resolve(join(base, id)), resolveProjectView: () => Promise.resolve(view) };
    await put("s1/files/a.csv", "1,2");
    await put("s1/files/cells/c/0", "chunk");
    await put("A/runs/r1/qc/work/qc.csv", "own");
    await put("B/runs/r1/de/work/de.csv", "sibling");
});

afterAll(() => rm(base, { recursive: true, force: true }));

const ask = async (paths: readonly string[], startedAtFsMs: number) =>
    (await createDiskStepFiles(deps).versionsRead({ ...step, startedAtFsMs }, paths, session))._unsafeUnwrap();

describe("the versions that a step read", () => {
    test("a file of each root that did not change since the start has the version that the host lists for it", async () => {
        const paths = ["/project/s1/a.csv", "/project/s1/cells/c/0", "/A/runs/r1/qc/work/qc.csv", "/B/runs/r1/de/work/de.csv"];

        const answers = await ask(paths, Date.now() + 10_000);

        const query = { recursive: true, cursor: null, pageSize: 10, path: "" } as const;
        const files = createWorkspaceDiskFiles({ ...deps, ...NO_KEYS });
        const roots = [{ kind: "index_root", indexRootId: "s1" }, { kind: "own" }, { kind: "sibling", analysisId: "B" }] as const;
        const pages = await Promise.all(roots.map(async (root) => (await files.list(session, { ...query, root }))._unsafeUnwrap()));
        const listed = pages.flatMap((page) => (page.kind === "ok" ? page.files : []));
        expect(answers).toEqual(listed.map(({ version, size }) => ({ kind: "version", version, size })));
        expect(listed).toHaveLength(paths.length);
    });

    test("a file that changed after the start is unknown, also with a modification time that a writer set back", async () => {
        await put("s1/files/late.csv", "12345");
        await utimes(join(base, "s1/files/late.csv"), new Date(0), new Date(0));

        const [answer] = await ask(["/project/s1/late.csv"], Date.now() - 1_000);

        expect(answer).toMatchObject({ kind: "unknown", now: { size: 5 } });
    });

    test("a change less than 2 seconds before the start is unknown", async () => {
        await put("s1/files/close.csv");

        expect(await ask(["/project/s1/close.csv"], Date.now() + 1_000)).toMatchObject([{ kind: "unknown" }]);
    });

    test("a folder, a pipe, a path that is not there, and a path of no root are absent, and the question does not wait", async () => {
        execFileSync("mkfifo", [join(base, "B", "pipe")]);

        const answers = await ask(["/project/s1/cells", "/project/s1", "/B/pipe", "/project/s1/none.csv", "/project", "/A/../../etc/passwd"], Date.now());

        expect(answers).toEqual(Array.from({ length: 6 }, () => ({ kind: "absent" }) as const));
    });

    test("a root that the view does not hold any more, and a link out of a root, are unknown", async () => {
        await symlink("/etc/hosts", join(base, "s1/files/out"));

        expect(await ask(["/project/gone/a.csv", "/project/s1/out"], Date.now() + 10_000)).toEqual([{ kind: "unknown" }, { kind: "unknown" }]);
    });
});

describe("the results of a step", () => {
    test("are its regular files, with no link and nothing below an ignored folder", async () => {
        await put("A/runs/r2/de/work/a.csv", "abc");
        await put("A/runs/r2/de/work/plots/b.png", "");
        await put("A/runs/r2/de/work/node_modules/x/index.js");
        await symlink("a.csv", join(base, "A/runs/r2/de/work/latest.csv"));

        const { files, notStored } = (await createDiskStepFiles(deps).resultsOf(step, session))._unsafeUnwrap();

        expect([...files].sort((a, b) => a.path.localeCompare(b.path))).toEqual([
            { path: "work/a.csv", size: 3 },
            { path: "work/plots/b.png", size: 0 },
        ]);
        expect(notStored).toEqual([]);
    });

    test("a step with no folder has none", async () => {
        expect((await createDiskStepFiles(deps).resultsOf({ ...step, stepId: "none" }, session))._unsafeUnwrap()).toEqual({ files: [], notStored: [] });
    });

    test.skipIf(process.getuid?.() === 0)("a folder that cannot be read costs only itself", async () => {
        await put("A/runs/r2/closed/work/a.csv");
        await put("A/runs/r2/closed/work/shut/b.csv");
        const shut = join(base, "A/runs/r2/closed/work/shut");
        await chmod(shut, 0o000);
        try {
            expect((await createDiskStepFiles(deps).resultsOf({ ...step, stepId: "closed" }, session))._unsafeUnwrap()).toEqual({
                files: [{ path: "work/a.csv", size: 1 }],
                notStored: [{ path: "runs/r2/closed/work/shut", error: "The folder cannot be read." }],
            });
        } finally {
            await chmod(shut, 0o700);
        }
    });

    test.skipIf(process.getuid?.() === 0)("a file whose size cannot be read is not stored", async () => {
        await put("A/runs/r2/blind/work/b.csv");
        const work = join(base, "A/runs/r2/blind/work");
        // A folder with no search permission lists its names and gives no size.
        await chmod(work, 0o400);
        try {
            expect((await createDiskStepFiles(deps).resultsOf({ ...step, stepId: "blind" }, session))._unsafeUnwrap()).toEqual({
                files: [],
                notStored: [{ path: "runs/r2/blind/work/b.csv", error: "The file cannot be read." }],
            });
        } finally {
            await chmod(work, 0o700);
        }
    });
});
