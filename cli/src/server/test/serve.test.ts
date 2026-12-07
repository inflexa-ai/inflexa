import { afterEach, describe, expect, test } from "bun:test";
import type { Subprocess } from "bun";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import type { ServerDiscovery } from "../../api/server.ts";
import { buildProgram } from "../../cli/index.ts";
import { readServerDiscovery } from "../../client/api.ts";
import { SERVE_DETACHED_CHILD_FLAG } from "../../lib/child_flags.ts";
import { fsPoolVar, serverChildEnv } from "../../lib/env.ts";
import { ownProcessIdentity, processIdentity, processStartToken } from "../../lib/lock.ts";
import { discoveryConflict, rotateServerLog, serverStopLine, spawnDetachedServer, writeServerDiscovery, type DetachedServerSpawnOptions } from "../serve.ts";
import { arrayContaining } from "../../test_support/matchers.ts";
import { parsedJson } from "../../test_support/json.ts";
import { runStackChild, srcPath, type StackChildResult } from "../../test_support/stack_child.ts";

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
    /** The pid of the child and the text of the discovery file after its write, from the line that the child prints. */
    const afterWriteSchema = z.object({ pid: z.number(), text: z.string() });
    const writtenSchema = z.object({ pid: z.number(), port: z.number(), install: z.object({ path: z.string(), channel: z.string() }).nullable() });

    /** A port that no process holds now: the OS gives a free one, and the probe lets it go. */
    async function freePort(): Promise<number> {
        const probe = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response() });
        const port = probe.port ?? 0;
        await probe.stop(true);
        expect(port).toBeGreaterThan(0);
        return port;
    }

    /**
     * Start a server in a child over the data home `dataHome`, on `port` or a free port. Gives the result of the child,
     * the discovery path that it used, its port, and what it read after the write, or `null` when it exited before.
     */
    async function serveInChild(
        dataHome: string,
        port?: number,
    ): Promise<StackChildResult & { serverFile: string; port: number; afterWrite: z.infer<typeof afterWriteSchema> | null }> {
        const childPort = port ?? (await freePort());
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { readFileSync } = await import("node:fs");
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const { runServe } = await import(${JSON.stringify(srcPath("server/serve.ts"))});
            console.log("SERVER_FILE=" + env.serverFilePath);
            void runServe();
            console.log("AFTER_WRITE=" + JSON.stringify({ pid: process.pid, text: readFileSync(env.serverFilePath, "utf8") }));
            process.exit(0);
        `;
        const child = await runStackChild(script, { vars: { XDG_DATA_HOME: dataHome, INFLEXA_SERVER_PORT: String(childPort) } });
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
        const port = await freePort();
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

    // A mode of 0500 does not stop a write by root, thus a CI runner as root would pass.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a discovery file that cannot be written stops the server with the path and the cause, each escaped",
        async () => {
            const dataHome = join(tempDir(), "tab\there");
            const serverFolder = join(dataHome, "inflexa");
            mkdirSync(serverFolder, { recursive: true });
            chmodSync(serverFolder, 0o500);
            try {
                const out = await serveInChild(dataHome);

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
    });
});

test("the registry declares the hidden child flag of `server start` with the spelling that the spawn uses", () => {
    const start = buildProgram()
        .commands.find((command) => command.name() === "server")
        ?.commands.find((command) => command.name() === "start");
    expect(start?.options.map((option) => option.long)).toContain(SERVE_DETACHED_CHILD_FLAG);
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
