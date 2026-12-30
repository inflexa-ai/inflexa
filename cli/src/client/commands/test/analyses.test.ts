import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { Readable } from "node:stream";
import { z } from "zod";

import type { ClientOpts } from "../../api.ts";
import { runCliAsync } from "../../../test_support/cli.ts";
import { captureConsole } from "../../../test_support/console_capture.ts";
import { freshDb } from "../../../test_support/db.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { replaceProperty } from "../../../test_support/replace_property.ts";
import { startTestServer, type TestServer } from "../../../test_support/server.ts";
import { createAnalysis, fetchAnalyses } from "../../analyses.ts";
import { createProject } from "../../projects.ts";
import { resolveDefaultTarget, resolveNewTarget, resolveResumeTarget } from "../analyses.ts";

// The analysis commands are clients of the local server. Each case seeds through the routes of a test
// server in this process, then drives a command: in this process for a resolver that returns a value, and
// as a child process for a command that prints and exits.

const created: string[] = [];

/** A real folder under its physical path, so it equals the canonical anchor path of the server. */
function tmp(): string {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-client-")));
    created.push(dir);
    return dir;
}

let server: TestServer;

beforeEach(() => {
    freshDb();
    server = startTestServer();
});

afterEach(async () => {
    await server.stop();
    for (const dir of created) rmSync(dir, { recursive: true, force: true });
    created.length = 0;
});

/** Make an analysis anchored at `dir` through `POST /api/v1/analyses`. */
async function seed(dir: string, name: string): Promise<{ id: string; name: string }> {
    return (await createAnalysis({ name, folder: dir }, server.clientOpts))._unsafeUnwrap();
}

describe("resolveResumeTarget", () => {
    test("an existing analysis resolves to its anchor folder, by id and by name", async () => {
        const dir = tmp();
        const a = await seed(dir, "Bulk RNA");

        const byId = await resolveResumeTarget(a.id, server.clientOpts);
        expect(byId.workingDir).toBe(dir);
        expect(byId.analysis).toMatchObject({ id: a.id, name: "Bulk RNA" });
        // The ChatTarget shape is load-bearing: it is the entire contract with the renderer, and the
        // resolver binds NO conversation thread (the TUI binds one when the server is ready).
        expect(Object.keys(byId).sort()).toEqual(["analysis", "workingDir"]);

        const byName = await resolveResumeTarget("Bulk RNA", server.clientOpts);
        expect(byName.analysis.id).toBe(a.id);
    });

    test("resolving makes no analysis", async () => {
        const a = await seed(tmp(), "Only");
        await resolveResumeTarget(a.id, server.clientOpts);
        expect((await fetchAnalyses({ page: 0, perPage: 10 }, server.clientOpts))._unsafeUnwrap().total).toBe(1);
    });
});

// In this process: the bare launch and `inflexa new` take over the terminal, thus a child with no TTY stops
// before them. `fail` ends the process, so the exit throws here and the test reads what was printed.
describe("a new analysis in a folder that is not writable", () => {
    class Exited extends Error {}
    let readOnly = "";

    beforeEach(() => {
        readOnly = tmp();
        chmodSync(readOnly, 0o555);
        replaceProperty(process, "cwd", () => readOnly);
        replaceProperty(process, "exit", (() => {
            throw new Exited();
        }) satisfies () => never);
    });

    afterEach(() => {
        chmodSync(readOnly, 0o755);
    });

    const refusal = (dir: string): string => `${dir} is not writable, so an analysis cannot start there. Start Inflexa from a writable folder.`;

    test("bare `inflexa` says so before it offers to start an analysis", async () => {
        const printed = await captureConsole(async () => {
            await expect(resolveDefaultTarget({}, server.clientOpts)).rejects.toBeInstanceOf(Exited);
        });
        expect(printed.stderr).toContain(refusal(readOnly));
        expect(printed.stdout).toContain(`context: empty — ${readOnly}`);
    }, 2_000);

    test("`inflexa new` names a marker of the folder that it cannot read, before it asks for a name", async () => {
        chmodSync(readOnly, 0o755);
        const path = join(readOnly, ".inflexa", "id");
        mkdirSync(join(readOnly, ".inflexa"));
        writeFileSync(path, "{}");
        chmodSync(path, 0o000);
        try {
            const printed = await captureConsole(async () => {
                await expect(resolveNewTarget({ paths: [] }, server.clientOpts)).rejects.toBeInstanceOf(Exited);
            });
            expect(printed.stderr).toContain(`Cannot read the anchor marker ${path}`);
        } finally {
            chmodSync(path, 0o644);
        }
    }, 2_000);

    test("`inflexa new` says so before it asks for a name", async () => {
        const printed = await captureConsole(async () => {
            await expect(resolveNewTarget({ paths: [] }, server.clientOpts)).rejects.toBeInstanceOf(Exited);
        });
        expect(printed.stderr).toContain(refusal(readOnly));
    }, 2_000);
});

// A source add asks "Continue?" when the copy warning applies, which depends on the file system of the sources
// dir. The input "y" answers it, and a run with no warning reads no input.
describe("inflexa source (e2e)", () => {
    test("scenario: Add an item to the project of the folder; ls and rm act on the project of the nearest folder with a marker", async () => {
        const dir = tmp();
        const project = basename(dir);
        mkdirSync(join(dir, "counts"));
        writeFileSync(join(dir, "meta.tsv"), "x");
        await seed(dir, "rna");

        const added = await runCliAsync(["source", "add", "counts", "meta.tsv"], { cwd: dir, env: server.childEnv, stdin: "y\n" });
        expect(added.exitCode).toBe(0);
        expect(added.stdout).toContain(`Added to the Local files of project "${project}":`);
        expect(added.stdout).toContain(`counts  ${join(dir, "counts")}`);

        const listed = await runCliAsync(["source", "ls"], { cwd: join(dir, "counts"), env: server.childEnv });
        expect(listed.exitCode).toBe(0);
        expect(listed.stdout).toContain(`Local files of project "${project}" (waits for its first pass):`);
        expect(listed.stdout).toContain(`dir   counts  ${join(dir, "counts")}  (waits for its first pass)`);
        expect(listed.stdout).toContain(`file  ${project}/meta.tsv  ${join(dir, "meta.tsv")}  (waits for its first pass)`);

        const removed = await runCliAsync(["source", "rm", join(dir, "counts")], { cwd: dir, env: server.childEnv });
        expect(removed.exitCode).toBe(0);
        expect(removed.stdout).toContain(`Removed ${join(dir, "counts")} from the Local files of project "${project}".`);

        const after = await runCliAsync(["source", "ls", "--json"], { cwd: dir, env: server.childEnv });
        expect(parsedJson(after.stdout, itemListJson).items.map((item) => item.path)).toEqual([join(dir, "meta.tsv")]);
    });

    test("scenario: Remove an item by its entry; rm also matches the real path of its argument", async () => {
        const dir = tmp();
        mkdirSync(join(dir, "counts"));
        mkdirSync(join(dir, "raw"));
        await seed(dir, "rna");
        expect((await runCliAsync(["source", "add", "counts", "raw"], { cwd: dir, env: server.childEnv, stdin: "y\n" })).exitCode).toBe(0);
        const elsewhere = tmp();
        symlinkSync(join(dir, "counts"), join(elsewhere, "link"));

        const byEntry = await runCliAsync(["source", "rm", "raw", "--project", basename(dir)], { cwd: elsewhere, env: server.childEnv });
        const byLink = await runCliAsync(["source", "rm", join(elsewhere, "link"), "--project", basename(dir)], { cwd: elsewhere, env: server.childEnv });

        expect(byEntry.exitCode).toBe(0);
        expect(byEntry.stdout).toContain(`Removed ${join(dir, "raw")} from the Local files of project "${basename(dir)}".`);
        expect(byLink.exitCode).toBe(0);
        expect(byLink.stdout).toContain(`Removed ${join(dir, "counts")} from the Local files of project "${basename(dir)}".`);
    });

    test("scenario: A folder with no project asks for --project, and --project names the project by its name", async () => {
        const dir = tmp();
        await seed(dir, "rna");
        const outside = tmp();

        const refused = await runCliAsync(["source", "ls"], { cwd: outside, env: server.childEnv });
        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(`No folder at or above ${outside} holds an Inflexa analysis. Name the project with --project <id|name>.`);

        const named = await runCliAsync(["source", "ls", "--project", basename(dir)], { cwd: outside, env: server.childEnv });
        expect(named.exitCode).toBe(0);
        expect(named.stdout).toContain(`Project "${basename(dir)}" has no Local files.`);
    });

    test("a refused path and a path that is not an item change nothing", async () => {
        const dir = tmp();
        writeFileSync(join(dir, ".env"), "SECRET=1");
        mkdirSync(join(dir, "raw"));
        await seed(dir, "rna");

        const refused = await runCliAsync(["source", "add", ".env"], { cwd: dir, env: server.childEnv, stdin: "y\n" });
        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(`${join(dir, ".env")}: `);

        expect((await runCliAsync(["source", "add", "raw"], { cwd: dir, env: server.childEnv, stdin: "y\n" })).exitCode).toBe(0);
        const absent = await runCliAsync(["source", "rm", "counts"], { cwd: dir, env: server.childEnv });
        expect(absent.exitCode).toBe(1);
        expect(absent.stderr).toContain(`Project "${basename(dir)}" has no item counts.`);

        const listed = await runCliAsync(["source", "ls", "--json"], { cwd: dir, env: server.childEnv });
        expect(parsedJson(listed.stdout, itemListJson).items.map((item) => item.path)).toEqual([join(dir, "raw")]);
    });
});

describe("inflexa source refresh (e2e)", () => {
    test("a project with no Local files runs no pass", async () => {
        const dir = tmp();
        await seed(dir, "rna");

        const refused = await runCliAsync(["source", "refresh"], { cwd: dir, env: server.childEnv });

        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain(`Project "${basename(dir)}" has no Local files.`);
    });

    test("a refresh before the runtime is ready exits with the state of the server, because a pass needs its Postgres", async () => {
        const dir = tmp();
        mkdirSync(join(dir, "counts"));
        await seed(dir, "rna");
        expect((await runCliAsync(["source", "add", "counts"], { cwd: dir, env: server.childEnv, stdin: "y\n" })).exitCode).toBe(0);

        const refused = await runCliAsync(["source", "refresh"], { cwd: dir, env: server.childEnv });

        expect(refused.exitCode).toBe(1);
        expect(refused.stderr).toContain("The Inflexa server is still booting its runtime (phase `starting`).");
    });
});

/** The fields of `inflexa source ls --json` that a test reads. */
const itemListJson = z.looseObject({ items: z.array(z.looseObject({ path: z.string() })) });

describe("inflexa analysis set-project (e2e)", () => {
    test("moves the analysis to the project, and an unknown project changes nothing", async () => {
        await seed(tmp(), "rna");
        const liver = (await createProject({ name: "Liver" }, server.clientOpts))._unsafeUnwrap();

        const set = await runCliAsync(["analysis", "set-project", "rna", "Liver"], { env: server.childEnv });
        expect(set.exitCode).toBe(0);
        expect(set.stdout).toContain('Set the project of "rna" to "Liver".');

        const unknown = await runCliAsync(["analysis", "set-project", "rna", "nope"], { env: server.childEnv });
        expect(unknown.exitCode).toBe(1);
        expect(unknown.stderr).toContain('No project found matching "nope".');
        expect(await projectOf("rna")).toBe(liver.id);
    });

    test("scenario: the project argument is required", async () => {
        await seed(tmp(), "rna");
        const before = await projectOf("rna");

        const result = await runCliAsync(["analysis", "set-project", "rna"], { env: server.childEnv });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("missing required argument 'project'");
        expect(await projectOf("rna")).toBe(before);
    });

    test("scenario: a shared analysis name is refused with candidate ids and moves neither analysis", async () => {
        const first = await seed(tmp(), "dup");
        const second = await seed(tmp(), "dup");
        const target = (await createProject({ name: "Target" }, server.clientOpts))._unsafeUnwrap();

        const result = await runCliAsync(["analysis", "set-project", "dup", "Target"], { env: server.childEnv });

        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("ambiguous");
        expect(result.stderr).toContain(first.id);
        expect(result.stderr).toContain(second.id);
        const page = (await fetchAnalyses({ page: 0, perPage: 10 }, server.clientOpts))._unsafeUnwrap();
        expect(page.analyses.find((a) => a.id === first.id)?.projectId).not.toBe(target.id);
        expect(page.analyses.find((a) => a.id === second.id)?.projectId).not.toBe(target.id);
    });
});

/** The project id of the analysis named `name`, read through the server. */
async function projectOf(name: string): Promise<string | undefined> {
    const page = (await fetchAnalyses({ page: 0, perPage: 10 }, server.clientOpts))._unsafeUnwrap();
    return page.analyses.find((analysis) => analysis.name === name)?.projectId;
}

describe("inflexa new with paths", () => {
    const createBody = z.object({ name: z.string(), folder: z.string(), sources: z.array(z.string()), copy: z.array(z.string()).optional() });

    /** A folder with `counts`, a stdin that gives `answer` to the confirm, and client opts whose probe warns about `counts`. */
    function warnedFolder(answer: string): { folder: string; bodies: unknown[]; opts: ClientOpts } {
        const folder = tmp();
        mkdirSync(join(folder, "counts"));
        replaceProperty(process, "cwd", () => folder);
        // The confirm reads a piped answer from a stdin that is no TTY.
        replaceProperty(process.stdin, "isTTY", false);
        replaceProperty(process.stdin, Symbol.asyncIterator, () => Readable.from([Buffer.from(`${answer}\n`)])[Symbol.asyncIterator]());
        replaceProperty(process, "exit", ((code?: number) => {
            throw new Error(`the command exited with ${String(code)}`);
        }) satisfies (code?: number) => never);
        const bodies: unknown[] = [];
        // The probe warns on each runner; the create goes to the server.
        const opts: ClientOpts = {
            ...server.clientOpts,
            fetch: (url, init) => {
                if (url.endsWith("/api/v1/analyses/link-probe")) {
                    return Promise.resolve(Response.json({ copyWarning: "Staging copies counts.", copyPaths: [join(folder, "counts")] }));
                }
                if (url.endsWith("/api/v1/analyses")) bodies.push(typeof init.body === "string" ? JSON.parseWith(init.body, createBody) : null);
                return server.clientOpts.fetch(url, init);
            },
        };
        return { folder, bodies, opts };
    }

    test("sends the paths of the copy warning as the consent after the person continued", async () => {
        const { folder, bodies, opts } = warnedFolder("y");

        await captureConsole(async () => {
            await resolveNewTarget({ name: "QC", paths: ["counts"] }, opts);
        });

        expect(bodies).toEqual([{ name: "QC", folder, sources: [join(folder, "counts")], copy: [join(folder, "counts")] }]);
    });

    test("an answer of no to the copy warning exits, and no analysis exists", async () => {
        const { bodies, opts } = warnedFolder("n");

        let failure: unknown = null;
        await captureConsole(async () => {
            await resolveNewTarget({ name: "QC", paths: ["counts"] }, opts).catch((e: unknown) => {
                failure = e;
            });
        });

        expect(failure).toEqual(new Error("the command exited with 1"));
        expect(bodies).toEqual([]);
        expect((await fetchAnalyses({ page: 0, perPage: 10 }, server.clientOpts))._unsafeUnwrap().analyses).toEqual([]);
    });
});

describe("inflexa new names the project of the analysis", () => {
    test("the first analysis in a folder makes its project, and the second joins it (scenario: The first analysis in a folder makes its project)", async () => {
        const folder = join(tmp(), "trial");
        mkdirSync(folder);
        replaceProperty(process, "cwd", () => folder);

        const first = await captureConsole(async () => {
            await resolveNewTarget({ name: "QC", paths: [] }, server.clientOpts);
        });
        const second = await captureConsole(async () => {
            await resolveNewTarget({ name: "DE", paths: [] }, server.clientOpts);
        });

        expect(first.stdout).toContain('Created analysis "QC" in project "trial" (new project)');
        expect(second.stdout).toContain('Created analysis "DE" in project "trial"\n');
        expect(await projectOf("QC")).toBe(await projectOf("DE"));
    });
});
