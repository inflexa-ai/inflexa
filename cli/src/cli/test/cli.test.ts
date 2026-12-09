import { describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { API_VERSION } from "../../api/server.ts";
import { env } from "../../lib/env.ts";
import { buildProgram } from "../index.ts";
import { runCli, runCliAsync } from "../../test_support/cli.ts";
import { insertAnalysis, insertAnchor } from "../../db/primary_mutation.ts";
import { asStr256 } from "../../lib/types.ts";
import { freshDb } from "../../test_support/db.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { startTestServer } from "../../test_support/server.ts";
import { runStackChild, srcPath } from "../../test_support/stack_child.ts";
import { isAsciiDigits } from "../../lib/text.ts";
import { parsedJson } from "../../test_support/json.ts";
import { z } from "zod";

// e2e of the commander registry surface — help text and the error/exit-code contract. No DB needed:
// --help exits before any action, and unknown option/command errors during parse.
/** The leading `N.N.N` of `text`: three runs of ASCII digits joined by points. It is the empty text when `text` does not start so. */
function versionPrefix(text: string): string {
    let end = 0;
    for (let part = 0; part < 3; part++) {
        if (part > 0) {
            if (text.charAt(end) !== ".") return "";
            end++;
        }
        const start = end;
        while (isAsciiDigits(text.charAt(end))) end++;
        if (end === start) return "";
    }
    return text.slice(0, end);
}

describe("inflexa help & usage (e2e)", () => {
    test("--help exits 0 and lists the registered commands", () => {
        const result = runCli(["--help"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Usage: inflexa");
        expect(result.stdout).toContain("project");
        expect(result.stdout).toContain("reference data mounted read-only in sandboxes at /mnt/refs");
        // Assert the DESCRIPTION, not the bare name: "status" is a substring of `sandbox status` and of
        // several option blurbs, so a containment check on the word alone passes even when the command
        // is gone. Its own line is what proves it is registered.
        expect(result.stdout).toContain("Print what `inflexa` resolves to right now");
        // The retired `sessions` command must not come back by accident — the whole point of the
        // single-homed thread store is that there is no second session surface.
        expect(result.stdout).not.toContain("sessions");
    });

    test("--help lists the commands under group headings, with no Paths table", () => {
        const result = runCli(["--help"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Analyses:");
        expect(result.stdout).toContain("Agents:");
        expect(result.stdout).not.toContain("Paths:");
    });

    test("each top-level command has a help group", () => {
        const ungrouped = buildProgram()
            .commands.filter((command) => command.helpGroup() === "")
            .map((command) => command.name());
        expect(ungrouped).toEqual([]);
    });

    test("help env prints the Paths and Environment tables", () => {
        const result = runCli(["help", "env"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Paths:");
        expect(result.stdout).toContain("Environment:");
        expect(result.stdout).toContain("The `refs.dir` config key moves it");
    });

    test("each command refuses a relative data root, and names the variable", () => {
        const result = runCli(["help", "env"], { env: { INFLEXA_DATA_DIR: "scratch/inflexa" } });
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain('INFLEXA_DATA_DIR is "scratch/inflexa", which is not an absolute path.');
        expect(result.stdout).not.toContain("Paths:");
    });

    test("help <command> prints the help of that command", () => {
        const result = runCli(["help", "geo"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Usage: inflexa geo");
    });

    test("refs path prints the exact public path without creating it", async () => {
        const result = runCli(["refs", "path"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout.trim()).toContain("/inflexa/refs");
        expect(await Bun.file(result.stdout.trim()).exists()).toBe(false);
    });

    test("unknown reference ids fail before filesystem or network work", () => {
        const result = runCli(["refs", "download", "unknown", "--yes"]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("Unknown reference dataset");
    });

    test("refs list explains custom content, trust-on-first-use integrity, and catalog contributions", () => {
        const result = runCli(["refs", "list"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("Add arbitrary references under");
        expect(result.stdout).toContain("Open a PR");
        // Nothing is mirrored, re-hosted, or checksum-pinned: integrity is trust-on-first-use, checked
        // against the copy you downloaded rather than a catalog digest.
        expect(result.stdout).toContain("nothing is mirrored, re-hosted, or checksum-pinned here");
        expect(result.stdout).toContain("Integrity is trust-on-first-use: `inflexa refs verify` checks each installed file against the copy you downloaded.");
        expect(result.stdout).toContain("Re-run with `--urls` to print the exact upstream URL of every file.");
    });

    test("refs download offers --force to repair damage and refresh mutable upstreams", () => {
        const result = runCli(["refs", "download", "--help"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("--yes");
        expect(result.stdout).toContain("--force");
        expect(result.stdout).toContain("Re-fetch even when already installed");
    });

    test("refs list identifies user-owned content without adopting it", () => {
        assertTestSandbox(env.refsDir);
        const custom = join(env.refsDir, "user", "custom.fa");
        mkdirSync(join(env.refsDir, "user"), { recursive: true });
        writeFileSync(custom, "custom");
        try {
            const result = runCli(["refs", "list"]);
            expect(result.exitCode).toBe(0);
            expect(result.stdout).toContain("user/custom.fa");
            expect(result.stdout).toContain("left untouched");
        } finally {
            assertTestSandbox(env.refsDir);
            rmSync(env.refsDir, { recursive: true, force: true });
        }
    });

    test("refs verify with no active catalog receipts reports an empty verification set", () => {
        const result = runCli(["refs", "verify"]);
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain("No installed catalog reference datasets to verify.");
    });

    test("an unknown option exits non-zero", () => {
        const result = runCli(["--bogus-flag"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("unknown option");
    });

    test("an unknown subcommand exits non-zero", () => {
        const result = runCli(["project", "bogus"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("unknown command");
    });

    // The root `.version()` owns `--version`; `sandbox pull` takes a positional
    // variant (not a `--version`-shaped flag), so there is no clash. Both directions
    // are asserted: bare `--version` prints the version, and `sandbox pull <variant>`
    // reaches the pull command's own handler.
    test("bare --version prints the CLI version and exits 0", () => {
        const result = runCli(["--version"]);
        expect(result.exitCode).toBe(0);
        expect(versionPrefix(result.stdout.trim())).not.toBe("");
    });

    test("`sandbox pull` routes to its own handler, not the root --version", () => {
        // `sandbox pull` takes no argument (one runtime image exists, thus no
        // variant choice). Commander rejects the extra argument BEFORE any docker
        // call, so this proves the subcommand routed there (not the root
        // --version) without touching the container runtime or the network.
        const result = runCli(["sandbox", "pull", "definitely-not-a-variant"]);
        expect(result.exitCode).not.toBe(0);
        expect(result.stderr).toContain("too many arguments");
        // The root `--version` handler did NOT fire (it would print just the version).
        const printed = result.stdout.trim();
        expect(printed !== "" && versionPrefix(printed) === printed).toBe(false);
    });

    // `store add` declares its own `--version <version>`. A version in the argument that disagrees with the
    // flag is the cheap proof that the value arrived: the refusal names both, before any store or network work.
    test("`store add --version <v>` reaches the store add handler, not the root --version", () => {
        const result = runCli(["store", "add", "polars==1.2.0", "--version", "1.3.0"]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("`--version 1.3.0` name two versions");
    });

    test("`store add --version` with no value fails with the missing-argument error", () => {
        const result = runCli(["store", "add", "polars", "--version"]);
        expect(result.exitCode).toBe(1);
        expect(result.stderr).toContain("option '--version <version>' argument missing");
    });

    test("`--version` after a command that declares none still prints the CLI version", () => {
        const result = runCli(["store", "--version"]);
        expect(result.exitCode).toBe(0);
        expect(versionPrefix(result.stdout.trim())).not.toBe("");
    });

    // Regression for the reverted `enablePositionalOptions()`: it made a root-style flag
    // placed AFTER a subcommand (`inflexa project ls --project x`) hard-fail "unknown option",
    // breaking existing invocations. Without it, the shape parses again and runs the command.
    // `project ls` declares no options of its own, so `--project` here can only be the ROOT flag.
    test("`project ls --project x`-shape (root flag after a subcommand) parses again", async () => {
        freshDb();
        const server = startTestServer();
        try {
            const result = await runCliAsync(["project", "ls", "--project", "x"], { env: server.childEnv });
            expect(result.exitCode).toBe(0);
            expect(result.stderr).not.toContain("unknown option");
        } finally {
            await server.stop();
        }
    });

    // The other half of that trade-off: because the root also declares `--analysis`, commander binds
    // the value THERE and a subcommand's own identically-named option stays empty. `registerAction`'s
    // `preAction` hook copies the ancestor's value onto the subcommand, so the flag still reaches the
    // handler. An unresolvable ref is the
    // cheap proof — the message names the ref, which is only reachable if the flag arrived at all.
    test("`--analysis` after a subcommand reaches the handler despite the root declaring it too", async () => {
        freshDb();
        const server = startTestServer();
        try {
            const result = await runCliAsync(["geo", "download", "GSE12345", "--analysis", "no-such-analysis-ref"], { env: server.childEnv });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain("no-such-analysis-ref");
            // The bare-context message would mean the flag never arrived.
            expect(result.stderr).not.toContain("No analysis here");
        } finally {
            await server.stop();
        }
    });

    // A fast `fail()` bail-out exits before the event loop turns, so the log file's fd must be
    // ready from construction (lib/log.ts opens it synchronously) or pino's exit-hook flushSync
    // throws "sonic boom is not ready yet" and sprays a stack trace after the command's real
    // message. Pin the quiet exit: the failure message must be the only stderr output.
    test("a fast fail() exit prints only its message — no log-stream crash on exit", async () => {
        freshDb();
        const server = startTestServer();
        try {
            const result = await runCliAsync(["prov", "lineage", "nonexistent-analysis", "whatever"], { env: server.childEnv });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('No analysis found matching "nonexistent-analysis"');
            expect(result.stderr).not.toContain("sonic boom");
            expect(result.stderr).not.toContain("flushSync");
        } finally {
            await server.stop();
        }
    });

    // An unknown --format must fail listing every accepted value. The lineage route validates its query
    // before it reads the provenance, thus the analysis exists and holds no provenance, and the ref is a
    // placeholder.
    test("an unknown lineage --format fails listing the accepted values", async () => {
        freshDb();
        insertAnchor({ id: "anc-1", createdAt: 1, updatedAt: 1, cachedPath: "/nonexistent", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        insertAnalysis({
            id: "ana-1",
            createdAt: 1,
            updatedAt: 1,
            name: asStr256("anything"),
            slug: "anything",
            anchorId: "anc-1",
            projectId: null,
        })._unsafeUnwrap();
        const server = startTestServer();
        try {
            const result = await runCliAsync(["prov", "lineage", "anything", "anything", "--format", "svg"], { env: server.childEnv });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('Unknown format "svg". Use "tree", "json", "dot", or "mermaid".');
        } finally {
            await server.stop();
        }
    });

    // The route names its own query parameter, thus the command must name its own flag.
    test("a bad lineage --depth fails naming the flag", async () => {
        freshDb();
        insertAnchor({ id: "anc-1", createdAt: 1, updatedAt: 1, cachedPath: "/nonexistent", markerWritten: false, lastSeen: 1 })._unsafeUnwrap();
        insertAnalysis({
            id: "ana-1",
            createdAt: 1,
            updatedAt: 1,
            name: asStr256("anything"),
            slug: "anything",
            anchorId: "anc-1",
            projectId: null,
        })._unsafeUnwrap();
        const server = startTestServer();
        try {
            const result = await runCliAsync(["prov", "lineage", "anything", "anything", "--depth", "0"], { env: server.childEnv });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain('--depth must be a positive integer, got "0".');
        } finally {
            await server.stop();
        }
    });
});

// The five variables of a dev stack. `src/index.ts` refuses a bad value before it runs any command, so `help env`
// (no server, no container, no network) shows the check. A valid value runs the command as usual.
describe("the variables of a dev stack at the entry point (e2e)", () => {
    const STACK_VARS = ["INFLEXA_SERVER_PORT", "INFLEXA_CLIPROXY_PORT", "INFLEXA_POSTGRES_PORT", "INFLEXA_SEARXNG_PORT", "INFLEXA_STACK_NAME"] as const;
    const VALID_VALUES = {
        INFLEXA_SERVER_PORT: "9536",
        INFLEXA_CLIPROXY_PORT: "9418",
        INFLEXA_POSTGRES_PORT: "9534",
        INFLEXA_SEARXNG_PORT: "29538",
        INFLEXA_STACK_NAME: "inflexa-b",
    };
    // One port variable and the name are enough here: `stackSettings` has its own tests for each variable, and this
    // proves that the entry point refuses the error of either kind. Each CLI start costs about a second.
    const BAD_VALUES: ReadonlyArray<readonly [string, string, string]> = [
        ["INFLEXA_SERVER_PORT", "abc", " (scenario: A bad port stops the command)"],
        ["INFLEXA_STACK_NAME", "Bad Name", ""],
    ];

    for (const [variable, bad, serverScenario] of BAD_VALUES) {
        test(`${variable}="${bad}" stops each command, and the error names the variable (scenario: A bad value stops the command)${serverScenario}`, async () => {
            const result = await runCliAsync(["help", "env"], { env: { [variable]: bad } });
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain(`${variable} is ${JSON.stringify(bad)}, which is not a `);
            expect(result.stderr).toContain("Set it to a valid value, or unset it.");
            expect(result.stdout).not.toContain("Paths:");
        });
    }

    test("a production value stops each command of a dev build, and the error names the variable and the production stack (scenario: A production value is refused)", async () => {
        for (const [variable, value, rule] of [
            ["INFLEXA_STACK_NAME", "inflexa", "the name of the production stack"],
            ["INFLEXA_POSTGRES_PORT", "28432", "a port of the production stack"],
        ] as const) {
            const result = await runCliAsync(["help", "env"], { env: { [variable]: value } });
            expect(result.exitCode, variable).toBe(1);
            expect(result.stderr, variable).toContain(`${variable} is "${value}", which is ${rule}. Set it to a valid value, or unset it.`);
            expect(result.stdout, variable).not.toContain("Paths:");
        }
    });

    test("a valid value of each variable runs the command as usual", async () => {
        const result = await runCliAsync(["help", "env"], { env: VALID_VALUES });
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(result.stdout).toContain("Paths:");
    });

    test("a production build does not check the variables (scenario: A production build does not check the variables)", async () => {
        const result = await runCliAsync(["--version"], {
            env: { INFLEXA_BUILD_CHANNEL: "production", INFLEXA_STACK_NAME: "Bad Name", INFLEXA_SERVER_PORT: "abc" },
        });
        expect(result.exitCode).toBe(0);
        expect(result.stderr).toBe("");
        expect(versionPrefix(result.stdout.trim())).not.toBe("");
    });

    // A clone keeps real values in `cli/.env`, and Bun loads that file for each child. A variable that is set, even to
    // an empty value, stays as set. The preload empties the five variables for this reason (src/test_support/preload.ts).
    // The directory of the child holds its own `.env`, thus the test does not depend on the `.env` of the clone.
    test("a child of the test run sees the five variables empty, though a `.env` file of its directory sets them", async () => {
        const dir = mkdtempSync(join(tmpdir(), "inflexa-dotenv-"));
        try {
            writeFileSync(join(dir, ".env"), STACK_VARS.map((name) => `${name}=from-dotenv`).join("\n") + "\n");
            const script = `console.log(JSON.stringify(${JSON.stringify(STACK_VARS)}.map((name) => Bun.env[name] ?? null)))`;
            const valuesSchema = z.array(z.string().nullable());
            const proc = Bun.spawn([process.execPath, "-e", script], { cwd: dir, env: { ...Bun.env }, stdout: Bun.file(join(dir, "out")), stderr: "ignore" });
            expect(await proc.exited).toBe(0);
            expect(parsedJson(await Bun.file(join(dir, "out")).text(), valuesSchema)).toEqual(STACK_VARS.map(() => ""));

            // The control: with the variables absent, the same child reads the `.env` file, so the check above is not vacuous.
            const bare = Object.fromEntries(Object.entries(Bun.env).filter(([name]) => !STACK_VARS.some((stackVar) => stackVar === name)));
            const control = Bun.spawn([process.execPath, "-e", script], { cwd: dir, env: bare, stdout: Bun.file(join(dir, "out2")), stderr: "ignore" });
            expect(await control.exited).toBe(0);
            expect(parsedJson(await Bun.file(join(dir, "out2")).text(), valuesSchema)).toEqual(STACK_VARS.map(() => "from-dotenv"));
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    });
});

// The test preload names a discovery file and turns the start of a server off, thus a server check that runs
// first stops the command with "No Inflexa server runs". In a real shell that check starts a background server.
describe("a terminal UI launch with no TTY (e2e)", () => {
    test("each launcher refuses before its server check, thus a refused launch starts no server", () => {
        for (const args of [[], ["new", "headless"], ["resume", "headless"], ["config"]]) {
            const result = runCli(args);
            expect(result.exitCode).toBe(1);
            expect(result.stderr).toContain("which needs a TTY");
            expect(result.stderr).not.toContain("No Inflexa server runs");
        }
    });
});

// A build of this version runs `up` or `setup` while a server of the former version lives on another port. The build
// channel and the server port are baked at import, thus a child process with a bare environment parses the command
// through the registry. The child holds the live server: a listener on a free port that answers the probe, named by the
// discovery file of the channel of the child. Each container engine is a fake binary that records each call.
describe("inflexa up and inflexa setup under a server on another port (e2e)", () => {
    const outcomeSchema = z.object({ serverPid: z.number(), serverPort: z.number(), ownPort: z.number() });

    async function runUnderOtherServer(
        command: "up" | "setup",
        vars: Record<string, string>,
    ): Promise<{ exitCode: number; stderr: string; engineCalls: string; ports: z.infer<typeof outcomeSchema> }> {
        const engineDir = mkdtempSync(join(tmpdir(), "inflexa-refuse-engine-"));
        try {
            const engine = join(engineDir, "engine");
            writeFileSync(engine, `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(engineDir, "calls.txt")}'\nexit 1\n`, { mode: 0o755 });
            writeFileSync(join(engineDir, "calls.txt"), "");
            const script = `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const { mkdirSync, writeFileSync } = await import("node:fs");
                const { dirname } = await import("node:path");
                const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
                const { runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
                for (const runtime of Object.values(runtimes)) runtime.bin = ${JSON.stringify(engine)};
                const startedAt = new Date().toISOString();
                const state = { version: "0.0.1", apiVersion: ${API_VERSION}, startedAt, phase: "starting", boot: { attemptStartedAt: startedAt, step: null, done: [] }, stopping: null };
                const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => Response.json(state) });
                mkdirSync(dirname(env.serverFilePath), { recursive: true });
                writeFileSync(env.serverFilePath, JSON.stringify({ pid: process.pid, port: server.port, token: "t".repeat(64), version: "0.0.1", apiVersion: ${API_VERSION}, startedAt, channel: env.isDevelopment ? "development" : "production" }));
                console.log(JSON.stringify({ serverPid: process.pid, serverPort: server.port, ownPort: env.serverPort }));
                const { buildProgram } = await import(${JSON.stringify(srcPath("cli/index.ts"))});
                await buildProgram().parseAsync([${JSON.stringify(command)}], { from: "user" });
                server.stop(true);
            `;
            const child = await runStackChild(script, { vars, killAfterMs: 20_000 });
            const firstLine = child.stdout.split("\n")[0] ?? "";
            return {
                exitCode: child.exitCode,
                stderr: child.stderr,
                engineCalls: readFileSync(join(engineDir, "calls.txt"), "utf8"),
                ports: parsedJson(firstLine, outcomeSchema),
            };
        } finally {
            rmSync(engineDir, { recursive: true, force: true });
        }
    }

    for (const command of ["up", "setup"] as const) {
        test(`inflexa ${command} stops with the pid and the port of the server and \`inflexa server stop\`, and calls no container engine (scenario: A server on the former port stops the command)`, async () => {
            const out = await runUnderOtherServer(command, { INFLEXA_BUILD_CHANNEL: "production" });
            expect(out.stderr).toContain(
                `An Inflexa server runs on port ${out.ports.serverPort} (pid ${out.ports.serverPid}), and this inflexa uses port ${out.ports.ownPort}. ` +
                    `\`inflexa ${command}\` would move the containers that server uses. Stop it with \`inflexa server stop\`, then run \`inflexa ${command}\` again.`,
            );
            expect(out.engineCalls).toBe("");
            expect(out.exitCode).toBe(1);
            expect(out.ports.ownPort).toBe(28431);
        }, 30_000);
    }

    test("a dev build runs `inflexa up` past the check to the container engine (scenario: A dev build does not check the port of the server)", async () => {
        const out = await runUnderOtherServer("up", {});
        expect(out.ports.ownPort).toBe(8436);
        expect(out.ports.serverPort).not.toBe(out.ports.ownPort);
        expect(out.stderr).not.toContain("An Inflexa server runs on port");
        expect(out.engineCalls).toContain("info");
        expect(out.exitCode).toBe(1);
    }, 30_000);

    test("a production build under INFLEXA_SERVER_FILE runs `inflexa up` past the check to the container engine: that file names a server of a different owner", async () => {
        const out = await runUnderOtherServer("up", { INFLEXA_BUILD_CHANNEL: "production", INFLEXA_SERVER_FILE: "server.other-owner.json" });
        expect(out.ports.ownPort).toBe(28431);
        expect(out.stderr).not.toContain("An Inflexa server runs on port");
        expect(out.engineCalls).toContain("info");
        expect(out.exitCode).toBe(1);
    }, 30_000);
});
