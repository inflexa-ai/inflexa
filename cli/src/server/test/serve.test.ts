import { afterEach, beforeEach, describe, expect, onTestFinished, spyOn, test } from "bun:test";
import type { Subprocess } from "bun";
import { Database } from "bun:sqlite";
import {
    chmodSync,
    existsSync,
    lstatSync,
    mkdirSync,
    mkdtempSync,
    readdirSync,
    readFileSync,
    realpathSync,
    rmSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ok } from "neverthrow";
import { z } from "zod";

import type { ServerDiscovery } from "../../api/server.ts";
import { buildProgram } from "../../cli/index.ts";
import { readServerDiscovery } from "../../client/api.ts";
import { SERVE_AFTER_PID_FLAG, SERVE_AFTER_START_FLAG, SERVE_DETACHED_CHILD_FLAG } from "../../lib/child_flags.ts";
import { fsPoolVar, serverChildEnv } from "../../lib/env.ts";
import { __setCompiledBinaryForTest } from "../../lib/install_context.ts";
import * as cliModule from "../../lib/cli.ts";
import { ownProcessIdentity, processIdentity, processStartToken } from "../../lib/lock.ts";
import { BROWSER_SESSION_LIMIT, createBrowserSessionStore, type BrowserSessionStore } from "../browser_session.ts";
import { createServerLifecycle, type ServerLifecycle } from "../lifecycle.ts";
import * as serveModule from "../serve.ts";
import {
    DEFAULT_PREDECESSOR_WAIT_OPTS,
    discoveryConflict,
    handOverSessions,
    restartExit,
    rotateServerLog,
    serverStopLine,
    sessionHandoverPath,
    spawnDetachedServer,
    startFailureReason,
    startRestartSuccessor,
    takeOverSessions,
    waitForPredecessor,
    writeServerDiscovery,
    type DetachedServerSpawnOptions,
    type Predecessor,
    type PredecessorWaitOpts,
} from "../serve.ts";
import { migrations, runMigrations } from "../../db/primary_migrations.ts";
import { arrayContaining } from "../../test_support/matchers.ts";
import { replaceProperty } from "../../test_support/replace_property.ts";
import { present } from "../../lib/present.ts";
import { parsedJson } from "../../test_support/json.ts";
import { awaitOk } from "../../test_support/result.ts";
import { databaseBytes, NEWEST_VERSION, placeDatabase } from "../../test_support/schema_version.ts";
import { freeLocalPort, runStackChild, srcPath, stackChildEnv, type StackChildResult } from "../../test_support/stack_child.ts";
import { until } from "../../test_support/until.ts";

let dir: string | null = null;
afterEach(() => {
    if (dir !== null) rmSync(dir, { recursive: true, force: true });
    dir = null;
});

function tempDir(): string {
    dir = mkdtempSync(join(tmpdir(), "inflexa-serve-"));
    return dir;
}

const discovery: ServerDiscovery = {
    pid: 4242,
    port: 8436,
    token: "t".repeat(64),
    version: "0.0.0-test",
    apiVersion: 1,
    startedAt: "2026-10-03T00:00:00.000Z",
    channel: "development",
    machine: null,
    host: null,
    processStart: null,
    install: { path: "/Users/someone/.inflexa/bin/inflexa", channel: "installer" },
};

/** The start token of this process, which the handover file of this process names. */
const OWN_START = ownProcessIdentity().start;

/** A discovery record of this host that names `pid` on `port`. */
function discoveryOf(pid: number, port: number, start: string | null): ServerDiscovery {
    const own = ownProcessIdentity();
    return { ...discovery, pid, port, machine: own.machine, host: own.host, processStart: start };
}

describe("the discovery file", () => {
    test.skipIf(process.platform === "win32")(
        "is written with mode 0600 in a folder that it makes, and reads back whole, with the token (scenario: The file holds the token with a narrow mode)",
        () => {
            const root = tempDir();
            const path = join(root, "inflexa", "server.dev.json");
            writeServerDiscovery(path, discovery)._unsafeUnwrap();
            expect(statSync(path).mode & 0o777).toBe(0o600);
            expect(readServerDiscovery(path)._unsafeUnwrap()).toEqual(discovery);
            // The write goes through a temporary file and a rename, thus nothing else stays in the folder.
            expect(readdirSync(join(root, "inflexa"))).toEqual(["server.dev.json"]);
        },
    );

    test.skipIf(process.platform === "win32")("replaces a file that a killed server left with a wider mode", () => {
        const path = join(tempDir(), "server.dev.json");
        writeFileSync(path, JSON.stringify({ ...discovery, pid: 1 }), { mode: 0o644 });
        writeServerDiscovery(path, discovery)._unsafeUnwrap();
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(readServerDiscovery(path)._unsafeUnwrap()?.pid).toBe(4242);
    });

    test("a file of an older server, with no `install` key, reads with an unknown path and channel (scenario: A file of an older server)", () => {
        const path = join(tempDir(), "server.dev.json");
        const { install: _, ...older } = discovery;
        writeFileSync(path, JSON.stringify(older));
        expect(readServerDiscovery(path)._unsafeUnwrap()).toEqual({ ...discovery, install: null });
    });

    test("a file of a later server, whose install channel this client does not know, reads as that server with an unknown install, not as no server", () => {
        const path = join(tempDir(), "server.dev.json");
        writeFileSync(path, JSON.stringify({ ...discovery, install: { path: "/opt/pkgx/bin/inflexa", channel: "pkgx" } }));
        expect(readServerDiscovery(path)._unsafeUnwrap()).toEqual({ ...discovery, install: null });
    });

    test("an absent file, or a file that is not a discovery record, reads as no server", () => {
        const root = tempDir();
        expect(readServerDiscovery(join(root, "absent.json"))._unsafeUnwrap()).toBeNull();
        for (const [name, text] of [
            ["garbage.json", "not json"],
            ["partial.json", JSON.stringify({ pid: 1, port: 8436 })],
            ["bad-port.json", JSON.stringify({ ...discovery, port: 70000 })],
        ] as const) {
            writeFileSync(join(root, name), text);
            expect(readServerDiscovery(join(root, name))._unsafeUnwrap()).toBeNull();
        }
    });

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)("a file that exists but cannot be read is an error, not an absent server", () => {
        const path = join(tempDir(), "server.dev.json");
        writeFileSync(path, JSON.stringify(discovery), { mode: 0o000 });
        expect(readServerDiscovery(path)._unsafeUnwrapErr()).toMatchObject({ type: "io_failed" });
    });
});

// Two servers of one data root bind different ports when INFLEXA_SERVER_PORT differs, thus only the discovery file shows
// the first one. A child runs `runServe` of a dev build with its own port over a data home that the test owns. The part
// of `runServe` up to the boot runs before its first await, thus the child reads the file right after the call and
// exits before the boot reaches the container engine. Each child imports the full graph of `serve.ts`, thus a child
// proves only what reads `env.serverPort` inside `runServe`. The cases of the predicate are in `discoveryConflict` below.
describe("a second server of one data root", () => {
    /**
     * The pid of the child, the text of the discovery file after its write, and the schema version of the database at
     * that time, from the line that the child prints.
     */
    const afterWriteSchema = z.object({ pid: z.number(), text: z.string(), version: z.number().nullable() });
    const writtenSchema = z.object({ pid: z.number(), port: z.number(), install: z.object({ path: z.string(), channel: z.string() }).nullable() });

    /**
     * Start a server in a child over the data home `dataHome`, on `port` or a free port, with the other variables
     * `vars`. Gives the result of the child, the discovery path that it used, its port, and what it read after the
     * write, or `null` when it exited before.
     */
    async function serveInChild(
        dataHome: string,
        port?: number,
        vars: Record<string, string> = {},
    ): Promise<StackChildResult & { serverFile: string; port: number; afterWrite: z.infer<typeof afterWriteSchema> | null }> {
        const childPort = port ?? freeLocalPort();
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { readFileSync } = await import("node:fs");
            const { Database } = await import("bun:sqlite");
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const { runServe } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
            console.log("SERVER_FILE=" + env.serverFilePath);
            void runServe();
            const text = readFileSync(env.serverFilePath, "utf8");
            const conn = new Database(env.dbPath, { readonly: true });
            const version = conn.query("SELECT MAX(version) AS v FROM _migrations").get()?.v ?? null;
            conn.close();
            console.log("AFTER_WRITE=" + JSON.stringify({ pid: process.pid, text, version }));
            process.exit(0);
        `;
        const child = await runStackChild(script, { vars: { XDG_DATA_HOME: dataHome, INFLEXA_SERVER_PORT: String(childPort), ...vars } });
        const line = (prefix: string): string | undefined =>
            child.stdout
                .split("\n")
                .find((l) => l.startsWith(prefix))
                ?.slice(prefix.length);
        const afterWrite = line("AFTER_WRITE=");
        return {
            ...child,
            serverFile: line("SERVER_FILE=") ?? "",
            port: childPort,
            afterWrite: afterWrite === undefined ? null : parsedJson(afterWrite, afterWriteSchema),
        };
    }

    test("a live server of this data root on another port stops the second server with the discovery file, its pid, and its port, and the file stays as it was (scenario: A second server on another port of the same data root stops)", async () => {
        const dataHome = tempDir();
        const serverFile = join(dataHome, "inflexa", "server.dev.json");
        // The test process is the first server: a live pid of this host that holds a port.
        const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        try {
            const holderPort = holder.port ?? 0;
            mkdirSync(dirname(serverFile), { recursive: true });
            const before = JSON.stringify(discoveryOf(process.pid, holderPort, ownProcessIdentity().start), null, 2);
            writeFileSync(serverFile, before);

            const out = await serveInChild(dataHome);

            expect(out.serverFile).toBe(serverFile);
            expect(out.port).not.toBe(holderPort);
            expect(out.stderr).toContain(
                `The discovery file ${JSON.stringify(serverFile)} names a live Inflexa server on 127.0.0.1:${holderPort} (pid ${process.pid}). ` +
                    "Two servers must not share one discovery file. Stop that server with `inflexa server stop`, or give this server its own data home (an absolute XDG_DATA_HOME).",
            );
            expect(out.exitCode).toBe(1);
            expect(out.afterWrite).toBeNull();
            expect(out.stdout).not.toContain("Inflexa server ");
            expect(readFileSync(serverFile, "utf8")).toBe(before);
        } finally {
            await holder.stop(true);
        }
    });

    test("a second server on the port of a live server of this data root stops at the bind, names the pid of that server, and the discovery file stays as it was (scenario: A second server stops at the bind)", async () => {
        const dataHome = tempDir();
        const serverFile = join(dataHome, "inflexa", "server.dev.json");
        const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        try {
            const holderPort = holder.port ?? 0;
            mkdirSync(dirname(serverFile), { recursive: true });
            const before = JSON.stringify(discoveryOf(process.pid, holderPort, ownProcessIdentity().start), null, 2);
            writeFileSync(serverFile, before);

            const out = await serveInChild(dataHome, holderPort);

            expect(out.stderr).toContain(
                `An Inflexa server already runs on 127.0.0.1:${holderPort} (pid ${process.pid}). \`inflexa server status\` shows it, and \`inflexa server stop\` stops it.`,
            );
            expect(out.exitCode).toBe(1);
            expect(out.afterWrite).toBeNull();
            expect(readFileSync(serverFile, "utf8")).toBe(before);
        } finally {
            await holder.stop(true);
        }
    });

    // A discovery file with no record gives the same message, because the bind message reads the file only for a holder
    // on the held port. A live record on another port is the case that a check of the pid alone would get wrong.
    test("a held port with a live server of another port in the discovery file names a different process at the bind", async () => {
        const dataHome = tempDir();
        const serverFile = join(dataHome, "inflexa", "server.dev.json");
        const holder = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        try {
            const holderPort = holder.port ?? 0;
            mkdirSync(dirname(serverFile), { recursive: true });
            writeFileSync(serverFile, JSON.stringify(discoveryOf(process.pid, holderPort + 1, ownProcessIdentity().start)));

            const out = await serveInChild(dataHome, holderPort);

            expect(out.stderr).toContain(`Could not bind 127.0.0.1:${holderPort} (`);
            expect(out.stderr).toContain(
                "The Inflexa server of this build channel always uses this port, thus a different process can hold it. Stop that process, then start the server again.",
            );
            expect(out.stderr).not.toContain("already runs");
            expect(out.exitCode).toBe(1);
            expect(out.afterWrite).toBeNull();
        } finally {
            await holder.stop(true);
        }
    });

    // The pid of a record with no start token can name a live process that is not a server. The bind on the port of the
    // record succeeded, thus no server holds that port, and the record is stale.
    test("a discovery file of an older server on the port of this server, whose pid now names a live process, is stale: the server replaces it with its own pid, port, and binary (scenario: A stale record on the own port is replaced) (scenario: A dev server binds the port of the variable)", async () => {
        const dataHome = tempDir();
        const serverFile = join(dataHome, "inflexa", "server.dev.json");
        const port = freeLocalPort();
        mkdirSync(dirname(serverFile), { recursive: true });
        const { token, version, apiVersion, startedAt, channel } = discovery;
        writeFileSync(serverFile, JSON.stringify({ pid: process.pid, port, token, version, apiVersion, startedAt, channel }));

        const out = await serveInChild(dataHome, port);

        expect(out.stderr).toBe("");
        expect(out.exitCode).toBe(0);
        expect(out.afterWrite).not.toBeNull();
        // The child runs from source under the runtime of this process, thus its binary is that runtime, of the channel `source`.
        expect(parsedJson(out.afterWrite?.text ?? "null", writtenSchema)).toEqual({
            pid: out.afterWrite?.pid ?? 0,
            port,
            install: { path: process.execPath, channel: "source" },
        });
        expect(out.afterWrite?.pid).not.toBe(process.pid);
    });

    // A directory gives EISDIR to each user. A mode of 000 does not stop a read by root, thus a CI runner as root would pass.
    test("a discovery file that exists but cannot be read stops the server with the path and the cause, and nothing replaces it (scenario: An unreadable discovery file stops the server)", async () => {
        const dataHome = tempDir();
        const serverFile = join(dataHome, "inflexa", "server.dev.json");
        mkdirSync(serverFile, { recursive: true });

        const out = await serveInChild(dataHome);

        expect(out.serverFile).toBe(serverFile);
        expect(out.stderr).toStartWith(`Cannot read the server discovery file ${JSON.stringify(serverFile)}, thus its server is not known (`);
        expect(out.stderr).toContain("EISDIR");
        expect(out.stderr.trimEnd()).toEndWith("). Make the file readable, or delete it.");
        expect(out.exitCode).toBe(1);
        expect(out.afterWrite).toBeNull();
        expect(statSync(serverFile).isDirectory()).toBe(true);
        expect(readdirSync(serverFile)).toEqual([]);
        expect(readdirSync(dirname(serverFile)).filter((name) => name.startsWith("server.dev.json"))).toEqual(["server.dev.json"]);
    });

    // A mode of 0500 does not stop a write by root, thus a CI runner as root would pass. The discovery file is in a
    // folder of its own, because the database opens before the bind and a read-only data root would stop it first.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a discovery file that cannot be written stops the server with the path and the cause, each escaped",
        async () => {
            const root = tempDir();
            const serverFolder = join(root, "tab\there");
            mkdirSync(serverFolder, { recursive: true });
            chmodSync(serverFolder, 0o500);
            try {
                const out = await serveInChild(join(root, "data"), undefined, { INFLEXA_SERVER_FILE: join(serverFolder, "server.dev.json") });

                expect(out.serverFile).toBe(join(serverFolder, "server.dev.json"));
                const [message = ""] = out.stderr.split("\n");
                expect(message).toStartWith(`Could not write the server discovery file ${JSON.stringify(out.serverFile)} (`);
                expect(message).toContain("EACCES");
                expect(message.trimEnd()).toEndWith(").");
                expect(message).not.toContain("\t");
                expect(out.exitCode).toBe(1);
                expect(out.afterWrite).toBeNull();
                expect(readdirSync(serverFolder)).toEqual([]);
            } finally {
                chmodSync(serverFolder, 0o700);
            }
        },
    );

    describe("the server migrates before it binds", () => {
        test("no port answers while migration 14 waits, and the port answers after it commits (scenario: No request during the migration)", async () => {
            const dataHome = tempDir();
            const dataRoot = join(dataHome, "inflexa");
            mkdirSync(dataRoot, { recursive: true });
            const seeded = new Database(join(dataRoot, "agent.dev.db"));
            runMigrations(
                seeded,
                migrations.filter((m) => m.version <= 13),
            )._unsafeUnwrap();
            seeded.close();
            // This process holds the lock of the migration, thus the child waits in the migration until the lock goes.
            const lockPath = join(dataRoot, "locks", "db-migrate.lock");
            mkdirSync(dirname(lockPath), { recursive: true });
            writeFileSync(lockPath, JSON.stringify(ownProcessIdentity()));
            const marker = join(dataHome, "before-serve");
            const port = freeLocalPort();
            const script = `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { readFileSync, writeFileSync } = await import("node:fs");
                const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
                const { runServe } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
                writeFileSync(${JSON.stringify(marker)}, "");
                void runServe();
                console.log("AFTER_WRITE=" + readFileSync(env.serverFilePath, "utf8").length);
                process.exit(0);
            `;
            const child = runStackChild(script, { vars: { XDG_DATA_HOME: dataHome, INFLEXA_SERVER_PORT: String(port) } });

            for (let waited = 0; !existsSync(marker) && waited < 10_000; waited += 20) await Promise.sleep(20);
            // `runServe` reaches the migration with no wait after the marker, thus the child waits for the lock now.
            await Promise.sleep(500);
            // A TCP connect, not a request: a bound port accepts a connection also while its process waits.
            const answered = await new Promise<boolean>((resolve) => {
                const socket = connect({ host: "127.0.0.1", port }, () => {
                    socket.destroy();
                    resolve(true);
                });
                // On the loopback a port with no listener refuses at once, thus the probe needs no timeout.
                socket.on("error", () => resolve(false));
            });
            const discoveryBeforeCommit = existsSync(join(dataRoot, "server.dev.json"));
            rmSync(lockPath);
            const out = await child;

            expect(existsSync(marker)).toBe(true);
            expect(answered).toBe(false);
            expect(discoveryBeforeCommit).toBe(false);
            expect(out.exitCode).toBe(0);
            expect(out.stdout).toContain("AFTER_WRITE=");
            const conn = new Database(join(dataRoot, "agent.dev.db"), { readonly: true });
            expect(conn.query<{ v: number }, []>("SELECT MAX(version) AS v FROM _migrations").get()?.v).toBe(migrations.at(-1)?.version ?? 0);
            conn.close();
        }, 30_000);

        test("a database that does not open binds no port and writes no discovery file (scenario: A failed migration starts no server)", async () => {
            const dataHome = tempDir();
            const dbPath = join(dataHome, "inflexa", "agent.dev.db");
            mkdirSync(dirname(dbPath), { recursive: true });
            writeFileSync(dbPath, "not a database ".repeat(512));
            const port = freeLocalPort();

            const out = await serveInChild(dataHome, port);

            expect(out.stderr).toStartWith(`Could not open the database ${JSON.stringify(dbPath)} (`);
            expect(out.stderr).toContain("file is not a database");
            expect(out.exitCode).toBe(1);
            expect(out.afterWrite).toBeNull();
            expect(existsSync(out.serverFile)).toBe(false);
            // The port of the child is free: a bind on it succeeds.
            const probe = Bun.serve({ hostname: "127.0.0.1", port, fetch: () => new Response() });
            await probe.stop(true);
        }, 30_000);

        // The first command is a client of the server. The others open the database in their own process.
        test.each([
            [["project", "ls"]],
            [["store", "ls"]],
            [["store", "cancel"]],
            [["store", "add", "scanpy", "--queued"]],
            [["sandbox", "status"]],
            [["setup", "--yes"]],
        ])(
            "`inflexa %p` on a database of a newer CLI prints the two versions and the update, starts no server, and changes no byte (scenario: A command meets a database of a newer CLI)",
            async (argv) => {
                const home = realpathSync(tempDir());
                const root = join(home, "data", "inflexa");
                const dbPath = join(root, "agent.dev.db");
                placeDatabase(dbPath, NEWEST_VERSION + 1);
                const before = databaseBytes(dbPath);
                const errPath = join(home, "stderr");

                const command = Bun.spawn([process.execPath, srcPath("index.ts"), ...argv], {
                    cwd: home,
                    env: stackChildEnv(home, { INFLEXA_SERVER_PORT: String(freeLocalPort()) }),
                    stdin: "ignore",
                    stdout: "ignore",
                    stderr: Bun.file(errPath),
                });
                const exitCode = await command.exited;
                // A server that starts is the defect under test, and it must not outlive the test.
                const started = readServerDiscovery(join(root, "server.dev.json"))._unsafeUnwrap();
                if (started !== null) process.kill(started.pid, "SIGKILL");

                const stderr = readFileSync(errPath, "utf8");
                expect(started).toBeNull();
                expect(exitCode).toBe(1);
                for (const part of [`version ${NEWEST_VERSION + 1},`, `version ${NEWEST_VERSION}.`, "`inflexa upgrade`"]) expect(stderr).toContain(part);
                expect(stderr.split("\n").filter((line) => line.trimStart().startsWith("at "))).toEqual([]);
                expect(databaseBytes(dbPath)).toEqual(before);
            },
            60_000,
        );

        test("the start of a server from the TUI gives the same reason in its error, and not on the terminal (requirement: A detached start that fails gives the reason of its child)", async () => {
            const dataHome = tempDir();
            placeDatabase(join(dataHome, "inflexa", "agent.dev.db"), NEWEST_VERSION + 1);
            // The start of `startServerFromChat`. Its module draws the TUI, which a child with no terminal cannot import.
            const script = `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { DEFAULT_ENSURE_SERVER_OPTS, describeServerError, ensureServer, startDetachedServer } = await import(${JSON.stringify(srcPath("client/server.ts"))});
                const started = await ensureServer({ ...DEFAULT_ENSURE_SERVER_OPTS, startServer: () => startDetachedServer("pipe"), notice: () => undefined });
                console.log(started.isOk() ? "STARTED" : describeServerError(started.error));
                if (started.isOk()) process.kill(started.value.discovery.pid, "SIGKILL");
            `;

            const child = await runStackChild(script, { vars: { XDG_DATA_HOME: dataHome, INFLEXA_SERVER_PORT: String(freeLocalPort()) } });

            for (const part of [`version ${NEWEST_VERSION + 1},`, `version ${NEWEST_VERSION}.`, "`inflexa upgrade`"]) expect(child.stdout).toContain(part);
            expect(child.stderr).toBe("");
        }, 60_000);
    });
});

// The child has no setup, thus its boot stops at `setup_required` and reaches no container engine.
test("a start with no runtime removes the old text of the deleted analyses (scenario: The first start after the update)", async () => {
    const script = `
        await import(${JSON.stringify(srcPath("extensions/index.ts"))});
        const { listDeletedAnalyses } = await import(${JSON.stringify(srcPath("db/primary_query.ts"))});
        const { runServe } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
        const due = () => listDeletedAnalyses(10)._unsafeUnwrap().map(({ id }) => id).join();
        void runServe();
        console.log("DUE=" + due() + ".");
        for (let waited = 0; due() !== "" && waited < 15_000; waited += 100) await Bun.sleep(100);
        console.log("LEFT=" + due() + ".");
        process.exit(0);
    `;

    const { stdout } = await runStackChild(script, { vars: { INFLEXA_SERVER_PORT: String(freeLocalPort()) }, killAfterMs: 25_000 });

    expect(stdout).toContain("DUE=before-this-table.\n");
    expect(stdout).toContain("LEFT=.\n");
}, 30_000);

describe("startFailureReason (requirement: A detached start that fails gives the reason of its child)", () => {
    const earlier = "an old error of an earlier server\n";
    const header = "\n--- inflexa server 1.0.0, started 2026-12-22T00:00:00.000Z ---\n";

    /** The reason for a child that wrote `output` to a log that already holds the output of an earlier server. */
    function reasonFor(output: string): string {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-start-failure-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const path = join(dir, "server.log");
        writeFileSync(path, earlier + header + output);
        return startFailureReason(path, earlier.length, 7);
    }

    test("the reason is the output of the child only, with no header and no last period", () => {
        expect(reasonFor("The port is in use.\n")).toBe("The port is in use");
    });

    test("a child that wrote nothing gives its exit code", () => {
        expect(reasonFor("")).toBe("the server exited with code 7 during its start");
    });

    test("an output of more than one line keeps its line breaks and loses its escape sequences", () => {
        expect(reasonFor("first\u001b[2J\nsecond\n")).toBe("first[2J\nsecond");
    });

    test("an output above the bound gives its last 4 KiB", () => {
        expect(reasonFor("a".repeat(5000) + "end")).toBe("a".repeat(4093) + "end");
    });
});

describe("discoveryConflict", () => {
    const port = 8436;
    const otherPort = 8437;
    let live: Subprocess | null = null;
    afterEach(async () => {
        live?.kill();
        await live?.exited;
        live = null;
    });

    /** The pid of a live process of this host that is not this process. */
    function livePid(): number {
        live = Bun.spawn(["sleep", "60"]);
        return live.pid;
    }

    test("no record, and a record of this process, are no conflict", () => {
        expect(discoveryConflict(null, port)).toBeNull();
        expect(discoveryConflict(discoveryOf(process.pid, otherPort, ownProcessIdentity().start), port)).toBeNull();
    });

    test("a record of a dead pid on another port is no conflict", async () => {
        const ended = Bun.spawn(["sleep", "0"]);
        await ended.exited;
        expect(discoveryConflict(discoveryOf(ended.pid, otherPort, null), port)).toBeNull();
    });

    test("a live server on another port is a conflict, with a start token and with none", () => {
        const pid = livePid();
        for (const start of [processIdentity(pid).start, null]) {
            const holder = discoveryOf(pid, otherPort, start);
            expect(discoveryConflict(holder, port), String(start)).toBe(holder);
        }
    });

    test("a record on the port of this server is stale, also when its pid names a live process with no start token or with its own", () => {
        const pid = livePid();
        for (const start of [null, processIdentity(pid).start]) {
            expect(discoveryConflict(discoveryOf(pid, port, start), port), String(start)).toBeNull();
        }
    });

    test.skipIf(processStartToken(process.pid) === null)("a live pid on another port with a different start token is a reused pid, and no conflict", () => {
        expect(discoveryConflict(discoveryOf(livePid(), otherPort, "a start before the reboot"), port)).toBeNull();
    });

    test.skipIf(ownProcessIdentity().machine === null)(
        "a live pid of a different host on another port is no conflict: this host cannot see that process",
        () => {
            expect(discoveryConflict({ ...discoveryOf(livePid(), otherPort, null), machine: "another-machine", host: "another-host" }, port)).toBeNull();
        },
    );
});

describe("the line that the server log gets at the stop", () => {
    const at = new Date("2026-10-03T16:46:36.000Z");

    test("a stop that a client asked for names the pid, the time, and the mode", () => {
        expect(serverStopLine("drain", 4242, at)).toBe(
            "Inflexa server pid 4242 stops at 2026-10-03T16:46:36.000Z: a client asked for a stop that waits for the chat turns.",
        );
        expect(serverStopLine("now", 4242, at)).toBe("Inflexa server pid 4242 stops at 2026-10-03T16:46:36.000Z: a client asked for an immediate stop.");
    });

    test("a stop with no request of a client is a signal: Ctrl+C, SIGTERM, or SIGHUP", () => {
        expect(serverStopLine(null, 4242, at)).toBe("Inflexa server pid 4242 stops at 2026-10-03T16:46:36.000Z: the process got a stop signal.");
    });
});

describe("tellLauncherNotices", () => {
    test("prints each notice at the first start in a terminal only", () => {
        const dir = mkdtempSync(join(tmpdir(), "launchers-"));
        onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
        const told = join(dir, "told");
        const lines: string[] = [];
        const start = (isTerminal: boolean): void =>
            serveModule.tellLauncherNotices(told, ['The MCP server "notes" runs with "-v".'], { isTerminal, write: (line) => lines.push(line) });

        start(false);
        expect(lines).toEqual([]);
        start(true);
        start(true);
        expect(lines).toEqual(['The MCP server "notes" runs with "-v".']);
    });
});

describe("rotateServerLog", () => {
    test("a log below the bound, or no log, stays as it is", () => {
        const path = join(tempDir(), "server.dev.log");
        expect(rotateServerLog(path, 10)._unsafeUnwrap()).toBe(false);
        writeFileSync(path, "123456789");
        expect(rotateServerLog(path, 10)._unsafeUnwrap()).toBe(false);
        expect(readFileSync(path, "utf8")).toBe("123456789");
        expect(existsSync(`${path}.1`)).toBe(false);
    });

    test("a log at the bound moves to `.1`, which replaces the old copy, and the log starts again empty", () => {
        const path = join(tempDir(), "server.dev.log");
        writeFileSync(`${path}.1`, "older");
        writeFileSync(path, "0123456789");
        expect(rotateServerLog(path, 10)._unsafeUnwrap()).toBe(true);
        expect(readFileSync(`${path}.1`, "utf8")).toBe("0123456789");
        expect(readFileSync(path, "utf8")).toBe("");
    });
});

describe("spawnDetachedServer", () => {
    test("the detached child gets the file pool of the server in its environment, and the child flag", () => {
        const calls: DetachedServerSpawnOptions[] = [];
        // The spawn reads only `unref` of the child, thus a stub with that one method stands in for the process.
        const child = { unref: () => undefined };
        const spawned = spawnDetachedServer(join(tempDir(), "logs", "server.dev.log"), {
            spawn: (options) => {
                calls.push(options);
                return child;
            },
        });
        expect(spawned._unsafeUnwrap()).toBe(child);
        expect(calls).toHaveLength(1);
        expect(calls[0]?.cmd).toContain(SERVE_DETACHED_CHILD_FLAG);
        expect(calls[0]?.env[fsPoolVar]).toBe(serverChildEnv(undefined)[fsPoolVar]);
        expect(calls[0]?.cmd).not.toContain(SERVE_AFTER_PID_FLAG);
    });

    /** The argv of the detached child for `predecessor`. */
    function cmdFor(predecessor: Predecessor): string[] {
        const calls: DetachedServerSpawnOptions[] = [];
        // The spawn reads only `unref` of the child, thus a stub with that one method stands in for the process.
        const child = { unref: () => undefined };
        const spawned = spawnDetachedServer(
            join(tempDir(), "logs", "server.dev.log"),
            {
                spawn: (options) => {
                    calls.push(options);
                    return child;
                },
            },
            predecessor,
        );
        expect(spawned._unsafeUnwrap()).toBe(child);
        return present(calls[0]).cmd;
    }

    test("the successor of a restart gets `--after-pid` with the pid and `--after-start` with the start token of its predecessor, after the child flag", () => {
        expect(cmdFor({ pid: 4321, start: "Mon Dec  7 08:00:00 2026" }).slice(-5)).toEqual([
            SERVE_DETACHED_CHILD_FLAG,
            SERVE_AFTER_PID_FLAG,
            "4321",
            SERVE_AFTER_START_FLAG,
            "Mon Dec  7 08:00:00 2026",
        ]);
    });

    test("the successor of a Homebrew server runs the opt link of the formula, not the keg of its predecessor", () => {
        __setCompiledBinaryForTest(true);
        onTestFinished(() => __setCompiledBinaryForTest(null));
        replaceProperty(process, "execPath", "/opt/homebrew/Cellar/inflexa/0.29.5/bin/inflexa");

        expect(cmdFor({ pid: 4321, start: null })[0]).toBe("/opt/homebrew/opt/inflexa/bin/inflexa");
    });

    test("the successor of a predecessor with no start token gets `--after-pid` only", () => {
        const cmd = cmdFor({ pid: 4321, start: null });
        expect(cmd.slice(-3)).toEqual([SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_PID_FLAG, "4321"]);
        expect(cmd).not.toContain(SERVE_AFTER_START_FLAG);
    });
});

test.each([[SERVE_AFTER_PID_FLAG], [SERVE_AFTER_START_FLAG]])(
    "the registry declares the hidden `%s` flag of `server start` with the spelling that the spawn uses",
    (flag) => {
        const start = buildProgram()
            .commands.find((command) => command.name() === "server")
            ?.commands.find((command) => command.name() === "start");
        expect(start?.options.map((option) => option.long)).toContain(flag);
    },
);

test("the registry declares the hidden child flag of `server start` with the spelling that the spawn uses", () => {
    const start = buildProgram()
        .commands.find((command) => command.name() === "server")
        ?.commands.find((command) => command.name() === "start");
    expect(start?.options.map((option) => option.long)).toContain(SERVE_DETACHED_CHILD_FLAG);
});

// The registry checks the value before the action starts a server. The spies keep the server and the exit out of this
// process: `runServe` and `runServeDetached` only record, and `fail` throws in place of the exit.
describe("the `--after-pid` and `--after-start` values of `server start`", () => {
    const spies: { mockRestore(): void }[] = [];
    let served: string[];

    beforeEach(() => {
        served = [];
        spies.push(
            spyOn(serveModule, "runServe").mockImplementation((predecessor) => {
                served.push(`runServe ${predecessor === undefined ? "with no predecessor" : JSON.stringify(predecessor)}`);
                return Promise.resolve();
            }),
            spyOn(serveModule, "runServeDetached").mockImplementation(() => {
                served.push("runServeDetached");
                return Promise.resolve();
            }),
            spyOn(cliModule, "fail").mockImplementation((message) => {
                throw new Error(`fail: ${message}`);
            }),
        );
    });
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    const REFUSAL = "fail: --after-pid needs the pid of the server that the restart replaces, a positive integer.";

    test.each([["0"], ["-5"], ["abc"], ["1.5"], [""], [String(Number.MAX_SAFE_INTEGER + 1)]])(
        "`--after-pid=%s` fails at once with the refusal, and starts no server",
        async (value) => {
            await expect(
                buildProgram().parseAsync(["server", "start", SERVE_DETACHED_CHILD_FLAG, `${SERVE_AFTER_PID_FLAG}=${value}`], { from: "user" }),
            ).rejects.toThrow(REFUSAL);
            expect(served).toEqual([]);
        },
    );

    test("a value that is not a pid fails also with no child flag, before the detached start", async () => {
        await expect(buildProgram().parseAsync(["server", "start", `${SERVE_AFTER_PID_FLAG}=0`], { from: "user" })).rejects.toThrow(REFUSAL);
        expect(served).toEqual([]);
    });

    test.each([["1"], ["4242"], [String(Number.MAX_SAFE_INTEGER)]])(
        "`--after-pid %s` with no `--after-start` serves after that pid, with no start token",
        async (value) => {
            await buildProgram().parseAsync(["server", "start", SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_PID_FLAG, value], { from: "user" });
            expect(served).toEqual([`runServe ${JSON.stringify({ pid: Number(value), start: null })}`]);
        },
    );

    test("`--after-pid` and `--after-start`, in each order, serve after that pid with that start token", async () => {
        const token = "Mon Dec  7 08:00:00 2026";
        await buildProgram().parseAsync(["server", "start", SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_PID_FLAG, "4242", SERVE_AFTER_START_FLAG, token], {
            from: "user",
        });
        await buildProgram().parseAsync(["server", "start", SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_START_FLAG, token, SERVE_AFTER_PID_FLAG, "4242"], {
            from: "user",
        });
        const expected = `runServe ${JSON.stringify({ pid: 4242, start: token })}`;
        expect(served).toEqual([expected, expected]);
    });

    test("`--after-start` with no `--after-pid` fails at once with the refusal, with and with no child flag, and starts no server", async () => {
        for (const argv of [
            ["server", "start", SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_START_FLAG, "start-1"],
            ["server", "start", SERVE_AFTER_START_FLAG, "start-1"],
        ]) {
            await expect(buildProgram().parseAsync(argv, { from: "user" })).rejects.toThrow("fail: --after-start needs --after-pid.");
        }
        expect(served).toEqual([]);
    });

    test("no `--after-pid` serves with no predecessor", async () => {
        await buildProgram().parseAsync(["server", "start", SERVE_DETACHED_CHILD_FLAG], { from: "user" });
        expect(served).toEqual(["runServe with no predecessor"]);
    });
});

test("the registry has no `serve` command: the server starts in the background only", () => {
    expect(buildProgram().commands.map((command) => command.name())).not.toContain("serve");
});

test("the help of `server` lists its commands and not the hidden walk child", () => {
    const program = buildProgram();
    const server = program.commands.find((command) => command.name() === "server");
    expect(server).toBeDefined();
    if (server === undefined) return;
    const visible: unknown = program
        .createHelp()
        .visibleCommands(server)
        .map((command) => command.name());
    expect(visible).toEqual(arrayContaining(["status", "stop", "logs"]));
    expect(visible).not.toContain("walk");
    expect(server.commands.map((command) => command.name())).toContain("walk");
});

// A restart hands the browser sessions to its successor through a file beside the discovery file. The file must hold
// no secret, must be private, and must be read one time by the successor of the server that wrote it.
describe("the session handover of a restart", () => {
    const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");

    /** A handover path in a new temp folder, and a store with `count` open sessions and their secrets. */
    function handover(count: number): { path: string; store: BrowserSessionStore; secrets: string[] } {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        const store = createBrowserSessionStore();
        const secrets = Array.from({ length: count }, () => store.openSession());
        return { path, store, secrets };
    }

    test("the handover file is beside the discovery file", () => {
        expect(sessionHandoverPath("/data/server.dev.json")).toBe("/data/server.dev.json.sessions");
    });

    test("a round trip: the successor of this pid takes over each digest, the file goes at the read, and the old store is empty", () => {
        const { path, store, secrets } = handover(2);
        const digests = store.digests();

        handOverSessions(path, store);

        expect(store.count()).toBe(0);
        expect(existsSync(path)).toBe(true);
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual(digests);
        expect(existsSync(path)).toBe(false);
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual([]);
        const successor = createBrowserSessionStore();
        successor.adopt(digests);
        for (const secret of secrets) expect(successor.hasSession(secret)).toBe(true);
    });

    test("the file has mode 0600, and its text holds the digest of each session and no secret", () => {
        const { path, store, secrets } = handover(1);
        const secret = present(secrets[0]);

        handOverSessions(path, store);

        expect(statSync(path).mode & 0o777).toBe(0o600);
        const text = readFileSync(path, "utf8");
        expect(text).not.toContain(secret);
        expect(text).toContain(sha256(secret));
        expect(parsedJson(text, z.json())).toEqual({ pid: process.pid, start: ownProcessIdentity().start, digests: [sha256(secret)] });
    });

    test("a write that fails still ends the sessions of this process, and leaves no file", () => {
        const dir = tempDir();
        writeFileSync(join(dir, "not-a-folder"), "");
        const path = sessionHandoverPath(join(dir, "not-a-folder", "server.json"));
        const store = createBrowserSessionStore();
        store.openSession();

        handOverSessions(path, store);

        expect(store.count()).toBe(0);
        expect(existsSync(path)).toBe(false);
    });

    test("a file of a different server gives no session, and the file goes", () => {
        const { path, store } = handover(1);
        handOverSessions(path, store);
        expect(takeOverSessions(path, { ...ownProcessIdentity(), pid: process.pid + 1 })).toEqual([]);
        expect(existsSync(path)).toBe(false);
    });

    test("a file of the same pid and a different start token (a reused pid) gives no session, and the file goes", () => {
        const { path, store } = handover(1);
        handOverSessions(path, store);
        expect(takeOverSessions(path, { pid: process.pid, start: `${String(ownProcessIdentity().start)}-other` })).toEqual([]);
        expect(existsSync(path)).toBe(false);
    });

    test("a file of a known start token gives no session to a predecessor whose start token is not known, and the opposite", () => {
        const digests = [sha256("s1")];
        for (const [written, expected] of [
            ["start-1", null],
            [null, "start-1"],
        ] as const) {
            const path = sessionHandoverPath(join(tempDir(), "server.json"));
            writeFileSync(path, JSON.stringify({ pid: 4242, start: written, digests }));
            expect(takeOverSessions(path, { pid: 4242, start: expected })).toEqual([]);
            expect(existsSync(path)).toBe(false);
        }
    });

    test("a start token of `null` on each side matches: a platform with no start token keeps the sessions", () => {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        const digests = [sha256("s1"), sha256("s2")];
        writeFileSync(path, JSON.stringify({ pid: 4242, start: null, digests }));
        expect(takeOverSessions(path, { pid: 4242, start: null })).toEqual(digests);
        expect(existsSync(path)).toBe(false);
    });

    test.skipIf(process.platform === "win32")("a symbolic link to a valid handover gives no session, the link goes, and its target stays", () => {
        const { path, store } = handover(1);
        const target = join(dirname(path), "target.json");
        handOverSessions(target, store);
        const text = readFileSync(target, "utf8");
        symlinkSync(target, path);

        expect(takeOverSessions(path, ownProcessIdentity())).toEqual([]);

        expect(readdirSync(dirname(path))).toEqual(["target.json"]);
        expect(readFileSync(target, "utf8")).toBe(text);
    });

    // A FIFO blocks the open of a read until a writer comes, and a sync read blocks the event loop with it. The child
    // keeps a read that blocks out of the test process: its kill ends a regression, and the test then fails on it.
    test.skipIf(Bun.which("mkfifo") === null)("a FIFO at the path gives no session at once, with no block, and the path goes", async () => {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        expect(await Bun.spawn(["mkfifo", path]).exited).toBe(0);
        expect(lstatSync(path).isFIFO()).toBe(true);
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { existsSync } = await import("node:fs");
            const { takeOverSessions } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
            const digests = takeOverSessions(${JSON.stringify(path)}, { pid: ${process.pid}, start: null });
            console.log("TAKEN=" + JSON.stringify({ digests, exists: existsSync(${JSON.stringify(path)}) }));
            process.exit(0);
        `;

        const child = await runStackChild(script, { vars: {}, killAfterMs: 10_000 });

        expect(child.stderr).toBe("");
        expect(child.exitCode).toBe(0);
        expect(child.stdout).toContain(`TAKEN=${JSON.stringify({ digests: [], exists: false })}`);
        expect(existsSync(path)).toBe(false);
    });

    // The read refuses a folder, thus the delete must not remove it: a folder at the path is not a handover of a server.
    test("a folder with a file inside at the path gives no session, and the folder and its file stay", () => {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        mkdirSync(path);
        writeFileSync(join(path, "inside.txt"), "kept");
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual([]);
        expect(existsSync(join(path, "inside.txt"))).toBe(true);
        expect(readFileSync(join(path, "inside.txt"), "utf8")).toBe("kept");
    });

    test("no file gives no session", () => {
        expect(takeOverSessions(sessionHandoverPath(join(tempDir(), "server.json")), ownProcessIdentity())).toEqual([]);
    });

    test.each([
        ["malformed JSON", "{ not json"],
        ["a digest that is not 64 hex characters", JSON.stringify({ pid: process.pid, start: OWN_START, digests: ["abc"] })],
        ["a digest of 63 hex characters", JSON.stringify({ pid: process.pid, start: OWN_START, digests: ["a".repeat(63)] })],
        [
            "a secret in place of a digest",
            JSON.stringify({ pid: process.pid, start: OWN_START, digests: ["not-a-digest-but-a-secret-of-the-browser-0123456789abcdef0123"] }),
        ],
        [
            "more digests than the limit",
            JSON.stringify({ pid: process.pid, start: OWN_START, digests: Array.from({ length: BROWSER_SESSION_LIMIT + 1 }, (_, i) => sha256(`s${i}`)) }),
        ],
        ["no pid", JSON.stringify({ start: OWN_START, digests: [sha256("s")] })],
        ["no start token (a file of an older server)", JSON.stringify({ pid: process.pid, digests: [sha256("s")] })],
    ])("%s gives no session, and the file goes", (_case, text) => {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        writeFileSync(path, text);
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual([]);
        expect(existsSync(path)).toBe(false);
    });

    test("the limit of digests is taken whole", () => {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        const digests = Array.from({ length: BROWSER_SESSION_LIMIT }, (_, i) => sha256(`s${i}`));
        writeFileSync(path, JSON.stringify({ pid: process.pid, start: OWN_START, digests }));
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual(digests);
    });
});

describe("the session handover file has a size limit", () => {
    const sha256 = (text: string): string => new Bun.CryptoHasher("sha256").update(text).digest("hex");
    const LIMIT = 16 * 1024;

    /** A valid handover of this pid, padded with spaces to `bytes`. JSON reads the spaces as white space. */
    function padded(bytes: number): { path: string; digests: string[] } {
        const path = sessionHandoverPath(join(tempDir(), "server.json"));
        const digests = [sha256("s1"), sha256("s2")];
        const text = JSON.stringify({ pid: process.pid, start: OWN_START, digests });
        writeFileSync(path, text + " ".repeat(bytes - text.length));
        expect(statSync(path).size).toBe(bytes);
        return { path, digests };
    }

    test("a file of exactly 16 KiB is read", () => {
        const { path, digests } = padded(LIMIT);
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual(digests);
        expect(existsSync(path)).toBe(false);
    });

    test("a file of 16 KiB and one byte gives no session, and the file goes", () => {
        const { path } = padded(LIMIT + 1);
        expect(takeOverSessions(path, ownProcessIdentity())).toEqual([]);
        expect(existsSync(path)).toBe(false);
    });
});

describe("the successor of a restart waits for its predecessor (waitForPredecessor)", () => {
    const PREDECESSOR: Predecessor = { pid: 4242, start: "start-1" };

    /**
     * The wait over a process table that the test steers: `token` is the start token of the process that has the pid
     * now, or `null` after the exit, and `stopping` is true after a stop signal of the successor. The clock moves only at
     * a sleep, a poll, and `onSleep` runs after it. `sleeps` and `looks` record each call.
     */
    type Table = {
        opts: PredecessorWaitOpts;
        sleeps: number[];
        looks: Predecessor[];
        token: string | null;
        stopping: boolean;
        onSleep: () => void;
    };

    function table(limitMs = 1000): Table {
        let now = 0;
        const world: Table = {
            sleeps: [],
            looks: [],
            token: "start-1",
            stopping: false,
            onSleep: () => undefined,
            opts: {
                stopping: () => world.stopping,
                isAlive: (predecessor) => {
                    world.looks.push(predecessor);
                    return world.token !== null && world.token === predecessor.start;
                },
                now: () => now,
                sleep: (ms) => {
                    world.sleeps.push(ms);
                    now += ms;
                    world.onSleep();
                    return Promise.resolve();
                },
                limitMs,
                pollMs: 200,
            },
        };
        return world;
    }

    test("a predecessor that exited, with no stop signal: the wait ends with `exited`, and polls not one time", async () => {
        const world = table();
        world.token = null;
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("exited");
        expect(world.sleeps).toEqual([]);
        expect(world.looks).toEqual([PREDECESSOR]);
    });

    test("a predecessor that lives: the wait looks again each poll, and ends with `exited` at its exit", async () => {
        const world = table();
        let looks = 0;
        world.onSleep = () => {
            looks += 1;
            if (looks === 3) world.token = null;
        };
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("exited");
        expect(world.sleeps).toEqual([200, 200, 200]);
    });

    test("a stop signal before the first poll gives `stopping`, and the wait looks at no process", async () => {
        const world = table();
        world.stopping = true;
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("stopping");
        expect(world.looks).toEqual([]);
        expect(world.sleeps).toEqual([]);
    });

    test("a stop signal while the predecessor lives gives `stopping` at the next poll", async () => {
        const world = table();
        world.onSleep = () => {
            world.stopping = true;
        };
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("stopping");
        expect(world.looks).toEqual([PREDECESSOR]);
        expect(world.sleeps).toEqual([200]);
    });

    test("a stop signal at the poll where the predecessor is dead gives `stopping`, not `exited`: the successor binds nothing", async () => {
        const world = table();
        world.onSleep = () => {
            world.stopping = true;
            world.token = null;
        };
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("stopping");
        expect(world.sleeps).toEqual([200]);
    });

    test("a predecessor that lives past the limit gives the message at the deadline, and not one poll before it", async () => {
        const world = table(1000);
        expect((await waitForPredecessor(PREDECESSOR, world.opts))._unsafeUnwrapErr()).toBe(
            `The Inflexa server pid ${PREDECESSOR.pid} did not stop within 1 s, thus its restart did not start a new server.`,
        );
        // The looks at 0, 200, 400, 600, and 800 ms sleep. The look at 1000 ms is the deadline.
        expect(world.sleeps).toEqual([200, 200, 200, 200, 200]);
    });

    test("each look asks with the start token of the argv: a pid that a new process took (a new start token) counts as the exit", async () => {
        const world = table();
        world.onSleep = () => {
            world.token = "start-2";
        };
        expect(await awaitOk(waitForPredecessor(PREDECESSOR, world.opts))).toBe("exited");
        expect(world.looks).toEqual([PREDECESSOR, PREDECESSOR]);
        expect(world.sleeps).toEqual([200]);
    });

    test("the production reads: a process that exited ends the wait at once", async () => {
        const child = Bun.spawn(["bun", "-e", ""], { stdout: "ignore", stderr: "ignore" });
        await child.exited;
        const sleeps: number[] = [];
        const waited = await awaitOk(
            waitForPredecessor(
                { pid: child.pid, start: null },
                {
                    ...DEFAULT_PREDECESSOR_WAIT_OPTS,
                    sleep: (ms) => {
                        sleeps.push(ms);
                        return DEFAULT_PREDECESSOR_WAIT_OPTS.sleep(ms);
                    },
                },
            ),
        );
        expect(waited).toBe("exited");
        expect(sleeps).toEqual([]);
    });

    test.skipIf(process.platform === "win32")(
        "the production reads: a live process counts as alive with its own start token, and as gone with a different one",
        async () => {
            const own = { pid: process.pid, start: present(OWN_START, "the start token of this process") };
            const noWait = { ...DEFAULT_PREDECESSOR_WAIT_OPTS, limitMs: 0 };
            expect((await waitForPredecessor(own, noWait))._unsafeUnwrapErr()).toBe(
                `The Inflexa server pid ${process.pid} did not stop within 0 s, thus its restart did not start a new server.`,
            );
            expect(await awaitOk(waitForPredecessor({ ...own, start: `${own.start}-reused` }, noWait))).toBe("exited");
        },
    );

    // The predecessor writes the handover file and exits before its successor starts to wait. The successor must take the
    // start token from its argv, because a read of the token after the exit gives no token, and the handover file names one.
    test.skipIf(process.platform === "win32")(
        "a predecessor that wrote its handover and exited before the wait: the successor with the identity of the argv takes over each digest",
        async () => {
            const path = sessionHandoverPath(join(tempDir(), "server.json"));
            const script = `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { handOverSessions } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
                const { createBrowserSessionStore } = await import(${JSON.stringify(srcPath("server/browser_session.ts"))});
                const { ownProcessIdentity } = await import(${JSON.stringify(srcPath("lib/lock.ts"))});
                const store = createBrowserSessionStore();
                store.openSession();
                store.openSession();
                const digests = store.digests();
                handOverSessions(${JSON.stringify(path)}, store);
                const own = ownProcessIdentity();
                console.log("PREDECESSOR=" + JSON.stringify({ identity: { pid: own.pid, start: own.start }, digests }));
                process.exit(0);
            `;

            const child = await runStackChild(script, { vars: {}, killAfterMs: 10_000 });

            expect(child.stderr).toBe("");
            expect(child.exitCode).toBe(0);
            const line = present(
                child.stdout.split("\n").find((l) => l.startsWith("PREDECESSOR=")),
                "the identity line of the predecessor",
            );
            const { identity, digests } = parsedJson(
                line.slice("PREDECESSOR=".length),
                z.object({ identity: z.object({ pid: z.number(), start: z.string() }), digests: z.array(z.string()) }),
            );
            expect(digests).toHaveLength(2);
            expect(await awaitOk(waitForPredecessor(identity, DEFAULT_PREDECESSOR_WAIT_OPTS))).toBe("exited");
            expect(takeOverSessions(path, identity)).toEqual(digests);
            expect(existsSync(path)).toBe(false);
        },
    );
});

describe("the process exit of a server hands the sessions over at a restart (restartExit)", () => {
    function exitWith(restarting: () => boolean): { exit: (code: number) => Promise<unknown>; events: string[] } {
        const events: string[] = [];
        const exit = restartExit({
            restarting,
            handOver: () => void events.push("hand over"),
            shutdown: (code) => {
                events.push(`shutdown ${code}`);
                return Promise.resolve(code);
            },
        });
        return { exit, events };
    }

    test("an exit while `restarting()` is true hands over before the shutdown, and an exit after it turned false does not", async () => {
        let restarting = true;
        const { exit, events } = exitWith(() => restarting);
        expect(await exit(0)).toBe(0);
        restarting = false;
        expect(await exit(143)).toBe(143);
        expect(events).toEqual(["hand over", "shutdown 0", "shutdown 143"]);
    });

    /**
     * The stop holder of a server with no turn, whose exit is `restartExit` over it, and whose successor records its end.
     * It gives the events up to the first shutdown, which ends the real process. A signal during a stop exits at once, and
     * the stop that it cut short calls the exit again later, thus the later events are not of the process.
     */
    async function stopWithLifecycle(afterRestart: (lifecycle: ServerLifecycle) => void): Promise<string[]> {
        const events: string[] = [];
        const shutDown = Promise.withResolvers<string[]>();
        let lifecycle: ServerLifecycle | null = null;
        const exit = restartExit({
            restarting: () => present(lifecycle).restarting(),
            handOver: () => void events.push("hand over"),
            shutdown: (code) => {
                events.push(`shutdown ${code}`);
                shutDown.resolve([...events]);
                return Promise.resolve(code);
            },
        });
        lifecycle = createServerLifecycle({
            drainLimitMs: 60_000,
            abortGraceMs: 5_000,
            refuseNewTurns: () => undefined,
            runningTurnCount: () => 0,
            abortRunningTurns: () => undefined,
            whenNoRunningTurns: () => Promise.resolve(),
            // The zero sleep at the start of the stop is a macrotask, as `Promise.sleep(0)` is. Each other wait never ends.
            sleep: (ms) => new Promise<void>((resolve) => (ms === 0 ? setImmediate(resolve) : undefined)),
            exit,
            startSuccessor: () => ok({ end: () => void events.push("end successor") }),
        });
        lifecycle.requestRestart("now")._unsafeUnwrap();
        afterRestart(lifecycle);
        return await shutDown.promise;
    }

    test("a restart with no later stop hands the sessions over at its exit, and ends no successor", async () => {
        expect(await stopWithLifecycle(() => undefined)).toEqual(["hand over", "shutdown 0"]);
    });

    test("a stop request or a signal during a restart ends the successor and writes no handover at the exit", async () => {
        expect(await stopWithLifecycle((lifecycle) => lifecycle.requestShutdown("now"))).toEqual(["end successor", "shutdown 0"]);
        expect(await stopWithLifecycle((lifecycle) => lifecycle.stopForSignal(143))).toEqual(["end successor", "shutdown 143"]);
    });

    test("a plain stop never hands over, and each exit calls the shutdown with its code", async () => {
        const { exit, events } = exitWith(() => false);
        await exit(0);
        await exit(143);
        expect(events).toEqual(["shutdown 0", "shutdown 143"]);
    });
});

describe("the successor of a restart and its end (startRestartSuccessor)", () => {
    /** The argv tail that names this process as the predecessor. */
    const OWN_ARGV = [SERVE_DETACHED_CHILD_FLAG, SERVE_AFTER_PID_FLAG, String(process.pid), ...(OWN_START === null ? [] : [SERVE_AFTER_START_FLAG, OWN_START])];

    /** A successor over a fake spawn whose child records each kill, with the handover file of a server file in a new folder. */
    function fakeSuccessor(): { end: () => void; cmd: string[]; kills: () => number; handoverPath: string } {
        const dir = tempDir();
        const handoverPath = sessionHandoverPath(join(dir, "server.json"));
        const calls: DetachedServerSpawnOptions[] = [];
        let kills = 0;
        // The successor reads only `unref` and `kill` of the child, thus a stub with those two methods stands in for the process.
        const child = { unref: () => undefined, kill: () => void (kills += 1) };
        const successor = startRestartSuccessor(
            join(dir, "logs", "server.dev.log"),
            {
                spawn: (options) => {
                    calls.push(options);
                    return child;
                },
            },
            handoverPath,
        )._unsafeUnwrap();
        return { end: successor.end, cmd: present(calls[0]).cmd, kills: () => kills, handoverPath };
    }

    test("the successor gets the pid and the start token of this process, and its end kills it and deletes the handover file", () => {
        const successor = fakeSuccessor();
        writeFileSync(successor.handoverPath, JSON.stringify({ pid: process.pid, start: OWN_START, digests: [] }));
        expect(successor.cmd.slice(-OWN_ARGV.length)).toEqual(OWN_ARGV);
        expect(successor.kills()).toBe(0);

        successor.end();

        expect(successor.kills()).toBe(1);
        expect(existsSync(successor.handoverPath)).toBe(false);
    });

    test("an end with no handover file kills the successor, and the absent file is no error", () => {
        const successor = fakeSuccessor();
        expect(() => successor.end()).not.toThrow();
        expect(successor.kills()).toBe(1);
        expect(existsSync(successor.handoverPath)).toBe(false);
    });

    test("an end with a folder at the handover path kills the successor, and the folder and its file stay", () => {
        const successor = fakeSuccessor();
        mkdirSync(successor.handoverPath);
        writeFileSync(join(successor.handoverPath, "inside.txt"), "kept");

        successor.end();

        expect(successor.kills()).toBe(1);
        expect(existsSync(join(successor.handoverPath, "inside.txt"))).toBe(true);
        expect(readFileSync(join(successor.handoverPath, "inside.txt"), "utf8")).toBe("kept");
    });

    test.skipIf(process.platform === "win32")("an end with a symbolic link at the handover path deletes the link, and its target stays", () => {
        const successor = fakeSuccessor();
        const target = join(dirname(successor.handoverPath), "target.json");
        writeFileSync(target, "kept");
        symlinkSync(target, successor.handoverPath);

        successor.end();

        expect(successor.kills()).toBe(1);
        // `logs` holds the log of the spawn of the successor.
        expect(readdirSync(dirname(successor.handoverPath)).sort()).toEqual(["logs", "target.json"]);
        expect(readFileSync(target, "utf8")).toBe("kept");
    });

    test("a spawn that throws gives the error, and no successor", () => {
        const dir = tempDir();
        const started = startRestartSuccessor(
            join(dir, "logs", "server.dev.log"),
            {
                spawn: () => {
                    throw new Error("spawn ENOENT");
                },
            },
            sessionHandoverPath(join(dir, "server.json")),
        );
        expect(started._unsafeUnwrapErr()).toMatchObject({ type: "io_failed", op: "start the detached server" });
    });

    // The successor sees the exit of its predecessor as the go to bind. A stop signal that the successor can handle late
    // thus loses to that exit, and this child never handles one: it blocks its event loop, as a loaded machine does.
    test.skipIf(process.platform === "win32")(
        "an end stops a successor that handles no signal in time",
        async () => {
            const dir = tempDir();
            const ready = join(dir, "ready");
            const script = `
            process.on("SIGTERM", () => undefined);
            require("node:fs").writeFileSync(${JSON.stringify(ready)}, "");
            Bun.sleepSync(20_000);
        `;
            const children: Subprocess[] = [];
            const successor = startRestartSuccessor(
                join(dir, "logs", "server.dev.log"),
                {
                    spawn: () => {
                        const child = Bun.spawn([process.execPath, "-e", script], { stdout: "ignore", stderr: "ignore" });
                        children.push(child);
                        return child;
                    },
                },
                sessionHandoverPath(join(dir, "server.json")),
            )._unsafeUnwrap();
            const child = present(children[0], "the successor process");
            try {
                await until(() => existsSync(ready) || child.exitCode !== null, 10_000);
                expect({ ready: existsSync(ready), exitCode: child.exitCode }).toEqual({ ready: true, exitCode: null });

                successor.end();

                expect(await Promise.race([child.exited, Promise.sleep(3_000).then(() => "still running 3 s after the end")])).toBe(137);
            } finally {
                child.kill("SIGKILL");
            }
        },
        20_000,
    );

    // A real successor, with the command line that the restart builds, waits for this process. A preload in its working
    // folder appends a line to `looks` at each look of the wait at this process, thus the test ends the successor only
    // while it waits. Its home, data home, config home, and discovery file are in a temp folder, and its port is a free
    // one: a wait that a regression lets pass binds no port of a server of the person, and writes no file of this sandbox.
    test.skipIf(process.platform === "win32")(
        "the end of a real successor that waits for this process kills it in the wait: it exits while this process lives, and serves nothing",
        async () => {
            const home = tempDir();
            const looks = join(home, "looks");
            writeFileSync(join(home, "bunfig.toml"), 'preload = ["./look_probe.ts"]\n');
            writeFileSync(
                join(home, "look_probe.ts"),
                `import { appendFileSync } from "node:fs";
                const kill = process.kill.bind(process);
                process.kill = (pid, signal) => {
                    if (pid === ${process.pid} && signal === 0) appendFileSync(${JSON.stringify(looks)}, "look\\n");
                    return kill(pid, signal);
                };`,
            );
            const serverFile = join(home, "server.test.json");
            const handoverPath = sessionHandoverPath(serverFile);
            writeFileSync(handoverPath, JSON.stringify({ pid: process.pid, start: OWN_START, digests: [] }));
            const logPath = join(home, "logs", "server.dev.log");
            const children: Subprocess[] = [];
            const vars = { INFLEXA_SERVER_FILE: serverFile, INFLEXA_SERVER_PORT: String(freeLocalPort()) };
            const successor = startRestartSuccessor(
                logPath,
                {
                    spawn: (options) => {
                        const child = Bun.spawn({ ...options, cwd: home, env: { ...stackChildEnv(home, vars), [fsPoolVar]: options.env[fsPoolVar] } });
                        children.push(child);
                        return child;
                    },
                },
                handoverPath,
            )._unsafeUnwrap();
            const child = present(children[0], "the successor process");
            try {
                const exitedEarly = child.exited.then(() => true);
                const deadline = Date.now() + 20_000;
                while (!existsSync(looks) && Date.now() < deadline && !(await Promise.race([exitedEarly, Promise.sleep(20).then(() => false)]))) {
                    // Wait for the first look of the wait, an early exit of the successor, or the deadline.
                }
                expect({ looked: existsSync(looks), log: existsSync(looks) ? "" : readFileSync(logPath, "utf8") }).toEqual({ looked: true, log: "" });

                successor.end();

                expect(await Promise.race([child.exited, Promise.sleep(10_000).then(() => "still running 10 s after the end")])).toBe(137);
                expect(existsSync(handoverPath)).toBe(false);
                expect(existsSync(serverFile)).toBe(false);
            } finally {
                child.kill("SIGKILL");
            }
        },
        30_000,
    );
});
