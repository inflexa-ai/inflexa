import { describe, expect, test, afterEach, spyOn } from "bun:test";
import { chmodSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";

import { CONTAINER_DATA_PATH, CONTAINER_PG_PORT, DEFAULT_DATABASE, DEFAULT_IMAGE, DEFAULT_USER, type PostgresError } from "../postgres_types.ts";
import { err, ok } from "neverthrow";
import * as config from "../../../lib/config.ts";
import { resolvePostgresAddress } from "../../../lib/config.ts";
import * as container from "../../../lib/container.ts";
import { runtimes, type CaptureResult } from "../../../lib/container.ts";
import { env } from "../../../lib/env.ts";
import * as compose from "../compose.ts";
import { generateComposeFile, POSTGRES_CONTAINER_NAME, PROXY_CONTAINER_NAME } from "../compose.ts";
import { ensurePostgresLogin, ensurePostgresReady, provisionPostgres, scramVerifier, waitForReady, type PostgresLoginOpts } from "../postgres.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { DEFAULT_STACK_VARS } from "../../../test_support/own_stack.ts";
import { runStackChild, srcPath } from "../../../test_support/stack_child.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { present } from "../../../lib/present.ts";
import { z } from "zod";
import { isAsciiDigits } from "../../../lib/text.ts";
import { countOccurrences } from "../../../test_support/text_shapes.ts";

/** True when a dash, white space, and a quoted `<digits>:<digits>` mapping follow each other: a port mapping with no host address. */
function hasBareNumericPortMapping(yaml: string): boolean {
    for (let dash = yaml.indexOf("-"); dash !== -1; dash = yaml.indexOf("-", dash + 1)) {
        const afterDash = yaml.slice(dash + 1);
        const body = afterDash.trimStart();
        if (body.length === afterDash.length || !body.startsWith('"')) continue;
        const close = body.indexOf('"', 1);
        if (close === -1) continue;
        const [host, container, ...rest] = body.slice(1, close).split(":");
        if (host !== undefined && container !== undefined && rest.length === 0 && isAsciiDigits(host) && isAsciiDigits(container)) return true;
    }
    return false;
}

describe("postgres constants", () => {
    test("container name includes inflexa-postgres (dev or prod prefix)", () => {
        expect(POSTGRES_CONTAINER_NAME).toContain("postgres");
    });

    test("default image is pgvector pinned by tag AND digest, never a floating tag", () => {
        expect(DEFAULT_IMAGE).toBe("pgvector/pgvector:0.8.5-pg18@sha256:12a379b47ad65289572ea0756efc11b7c241a6662833e8af7038cd3b73d647e0");
        // Same PG major (18) as the prior floating `pg18` tag, so existing data dirs load unchanged.
        expect(DEFAULT_IMAGE).toContain("pg18");
        // A digest pin makes a republished tag inert; a bare/floating tag is the regression this guards.
        expect(DEFAULT_IMAGE).toContain("@sha256:");
        expect(DEFAULT_IMAGE).not.toContain(":latest");
    });

    test("the default database and user are inflexa", () => {
        expect(DEFAULT_DATABASE).toBe("inflexa");
        expect(DEFAULT_USER).toBe("inflexa");
    });

    test("container PG port is 5432 (the image's internal port)", () => {
        expect(CONTAINER_PG_PORT).toBe(5432);
    });

    test("container data path is /var/lib/postgresql (PG 18+ parent mount)", () => {
        expect(CONTAINER_DATA_PATH).toBe("/var/lib/postgresql");
    });
});

describe("resolvePostgresAddress", () => {
    test("returns all defaults when no config file exists (test environment)", () => {
        const conn = resolvePostgresAddress();
        expect(conn.host).toBe("127.0.0.1");
        // The port default is channel-aware: with nothing persisted it falls to env.postgresPort
        // (8434 in a dev/test process, 8432 in a production build), never a fixed constant.
        expect(conn.port).toBe(env.postgresPort);
        expect(conn.database).toBe(DEFAULT_DATABASE);
        expect(conn.user).toBe(DEFAULT_USER);
    });

    test("no field is undefined — every field is fully populated", () => {
        const conn = resolvePostgresAddress();
        for (const value of Object.values(conn)) {
            expect(value).toBeDefined();
            expect(value).not.toBeUndefined();
        }
    });
});

// `env` freezes the variable at import, so each case runs `resolvePostgresAddress` in a child process with its own
// variable and its own config file. The child also reads the log records, to see the warning of a discarded reserved
// port: the control case with no variable proves that the child can observe the warning.
describe("resolvePostgresAddress — INFLEXA_POSTGRES_PORT", () => {
    const resolvedSchema = z.object({ port: z.number(), warned: z.boolean() });

    async function resolveInChild(vars: Record<string, string>, persistedPort: number | undefined): Promise<z.infer<typeof resolvedSchema>> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { addLogStream, flushLogs } = await import(${JSON.stringify(srcPath("lib/log.ts"))});
            const records = [];
            addLogStream({ write(chunk) { records.push(String(chunk)); } });
            const { resolvePostgresAddress } = await import(${JSON.stringify(srcPath("lib/config.ts"))});
            const port = resolvePostgresAddress().port;
            await flushLogs();
            console.log(JSON.stringify({ port, warned: records.some((record) => record.includes("Ignoring postgres.port")) }));
        `;
        const configText = persistedPort === undefined ? undefined : JSON.stringify({ telemetry: false, postgres: { port: persistedPort } });
        const run = await runStackChild(script, { vars, configText });
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
        return parsedJson(run.stdout, resolvedSchema);
    }

    test("the variable wins over a persisted custom port (scenario: The variable wins over the file)", async () => {
        expect(await resolveInChild({ INFLEXA_POSTGRES_PORT: "9534" }, 5433)).toEqual({ port: 9534, warned: false });
    });

    test("the variable wins over a persisted reserved port, and the child logs no warning about a discarded port", async () => {
        expect(await resolveInChild({ INFLEXA_POSTGRES_PORT: "9534" }, 8432)).toEqual({ port: 9534, warned: false });
        expect(await resolveInChild({ INFLEXA_POSTGRES_PORT: "9534" }, 8434)).toEqual({ port: 9534, warned: false });
    });

    test("the variable is the port when the file persists none", async () => {
        expect(await resolveInChild({ INFLEXA_POSTGRES_PORT: "9534" }, undefined)).toEqual({ port: 9534, warned: false });
    });

    test("without the variable, a persisted reserved port still gives the channel port and the warning (control)", async () => {
        expect(await resolveInChild(DEFAULT_STACK_VARS, 8432)).toEqual({ port: 8434, warned: true });
        // The dev build discards its own default too, but the port stays the same, thus it warns of nothing.
        expect(await resolveInChild(DEFAULT_STACK_VARS, 8434)).toEqual({ port: 8434, warned: false });
    });

    test("without the variable, a persisted custom port still wins, and an empty variable counts as not set (control)", async () => {
        expect(await resolveInChild({ INFLEXA_POSTGRES_PORT: "" }, 5433)).toEqual({ port: 5433, warned: false });
    });
});

// Older production builds froze their default 8432 into the shared config.json. The build channel is baked at import,
// thus a child process resolves the config for each channel, and reads the warning that names the reserved ports.
describe("resolvePostgresAddress — the former production default", () => {
    const resolvedSchema = z.object({ port: z.number(), warning: z.string().nullable() });

    async function resolveFrozenInChild(channel: "production" | "development", persistedPort: number): Promise<z.infer<typeof resolvedSchema>> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { addLogStream, flushLogs } = await import(${JSON.stringify(srcPath("lib/log.ts"))});
            const records = [];
            addLogStream({ write(chunk) { records.push(String(chunk)); } });
            const { resolvePostgresAddress } = await import(${JSON.stringify(srcPath("lib/config.ts"))});
            const port = resolvePostgresAddress().port;
            await flushLogs();
            const record = records.find((text) => text.includes("Ignoring postgres.port"));
            console.log(JSON.stringify({ port, warning: record === undefined ? null : JSON.parse(record).msg }));
        `;
        const run = await runStackChild(script, {
            vars: { ...DEFAULT_STACK_VARS, INFLEXA_BUILD_CHANNEL: channel },
            configText: JSON.stringify({ telemetry: false, postgres: { port: persistedPort } }),
        });
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
        return parsedJson(run.stdout, resolvedSchema);
    }

    test("a production build resolves a persisted 8432 to 28432, and the warning names each reserved port (scenario: A frozen former production default moves to the new default)", async () => {
        const out = await resolveFrozenInChild("production", 8432);
        expect(out.port).toBe(28432);
        expect(out.warning).toStartWith("Ignoring postgres.port 8432 in config.json — it is a reserved default port (28432, 8434, 8432)");
        expect(out.warning).toContain("Using 28432 instead.");
    });

    test("a dev build resolves a persisted 8432 to 8434 (scenario: A frozen default self-heals at resolve time from either channel)", async () => {
        const out = await resolveFrozenInChild("development", 8432);
        expect(out.port).toBe(8434);
        expect(out.warning).toContain("Using 8434 instead.");
    });

    test("a dev build resolves a persisted new production default 28432 to 8434, not to the production port", async () => {
        expect((await resolveFrozenInChild("development", 28432)).port).toBe(8434);
    });
});

describe("PostgresError variants", () => {
    test("image_pull_failed variant names the image", () => {
        const e: PostgresError = {
            type: "image_pull_failed",
            image: DEFAULT_IMAGE,
            message: `Failed to pull ${DEFAULT_IMAGE}.`,
        };
        expect(e.type).toBe("image_pull_failed");
        expect(e.image).toBe(DEFAULT_IMAGE);
    });

    test("vector_install_failed variant carries an actionable message", () => {
        const e: PostgresError = {
            type: "vector_install_failed",
            message: "The pgvector extension is not available.",
        };
        expect(e.type).toBe("vector_install_failed");
        expect(e.message).toContain("pgvector");
    });

    test("compose_not_available variant carries an actionable message", () => {
        const e: PostgresError = {
            type: "compose_not_available",
            message: "Docker Compose is not available.",
        };
        expect(e.type).toBe("compose_not_available");
    });
});

describe("compose file generation", () => {
    test("cliproxy mode contains both services", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        const yaml = generateComposeFile(conn, "cliproxy");
        expect(yaml).toContain(`${PROXY_CONTAINER_NAME}:`);
        expect(yaml).toContain(`${POSTGRES_CONTAINER_NAME}:`);
    });

    test("direct mode defines no proxy service but keeps Postgres", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        const yaml = generateComposeFile(conn, "direct");
        expect(yaml).not.toContain(`${PROXY_CONTAINER_NAME}:`);
        expect(yaml).toContain(`${POSTGRES_CONTAINER_NAME}:`);
        // The proxy image and its config/auth mounts vanish with the service.
        expect(yaml).not.toContain("cli-proxy-api");
    });

    test("generated compose file contains the shared network", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        const yaml = generateComposeFile(conn, "cliproxy");
        expect(yaml).toContain("networks:");
        expect(yaml).toContain("driver: bridge");
    });

    test("generated compose file uses correct postgres credentials", () => {
        const conn = { host: "localhost", port: 9999, database: "testdb", user: "testuser", password: "testpass" };
        const yaml = generateComposeFile(conn, "cliproxy");
        expect(yaml).toContain('POSTGRES_DB: "testdb"');
        expect(yaml).toContain('POSTGRES_USER: "testuser"');
        expect(yaml).toContain('POSTGRES_PASSWORD: "testpass"');
        expect(yaml).toContain('"127.0.0.1:9999:5432"');
    });

    test("published ports bind to loopback only, never all interfaces (LAN)", () => {
        const conn = { host: "localhost", port: 9999, database: "testdb", user: "testuser", password: "testpass" };
        const yaml = generateComposeFile(conn, "cliproxy");
        // Docker publishes a bare "host:container" mapping on 0.0.0.0 (every
        // interface); the 127.0.0.1 prefix keeps Postgres and the credential-bearing
        // proxy reachable only from this host. A bare numeric mapping is the
        // regression this guards — it would re-expose both services to the LAN.
        expect(yaml).toContain('"127.0.0.1:9999:5432"');
        expect(hasBareNumericPortMapping(yaml)).toBe(false);
    });

    test("generated compose file uses the fixed pgvector image", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        expect(generateComposeFile(conn, "cliproxy")).toContain(`image: ${DEFAULT_IMAGE}`);
        expect(generateComposeFile(conn, "direct")).toContain(`image: ${DEFAULT_IMAGE}`);
    });

    test("every service image carries a tag AND a digest — neither floats — in every mode", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        const cliproxy = generateComposeFile(conn, "cliproxy");
        // The proxy image is pinned by tag+digest and present only in cliproxy mode.
        expect(cliproxy).toContain("image: eceasy/cli-proxy-api:v8.1.18@sha256:");
        expect(cliproxy).toContain("image: pgvector/pgvector:0.8.5-pg18@sha256:");
        // SearXNG is mode-independent and pinned by dated tag+digest.
        expect(cliproxy).toContain("image: docker.io/searxng/searxng:2026.10.19-81371861f@sha256:");
        expect(generateComposeFile(conn, "direct")).toContain("image: docker.io/searxng/searxng:2026.10.19-81371861f@sha256:");
        // No floating tag in either mode.
        expect(cliproxy).not.toContain(":latest");
        expect(generateComposeFile(conn, "direct")).not.toContain(":latest");
    });

    test("compose ports and mounts derive from env, not hardcoded literals", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        const yaml = generateComposeFile(conn, "cliproxy");
        // Postgres publishes the resolved (channel-aware) host port over the in-container 5432.
        expect(yaml).toContain(`"127.0.0.1:${conn.port}:${CONTAINER_PG_PORT}"`);
        expect(conn.port).toBe(env.postgresPort);
        // The proxy publishes and the mounts bind the env-derived (channel-aware) paths/port.
        expect(yaml).toContain(`"127.0.0.1:${env.cliproxyPort}:${env.cliproxyContainerPort}"`);
        expect(yaml).toContain(`"${env.cliproxyConfigPath}:`);
        expect(yaml).toContain(`"${env.cliproxyAuthDir}:`);
        expect(yaml).toContain(`"${env.postgresDataDir}:${CONTAINER_DATA_PATH}"`);
    });

    test("every service gets restart: unless-stopped (three in cliproxy mode, two in direct)", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        expect(countOccurrences(generateComposeFile(conn, "cliproxy"), "restart: unless-stopped")).toBe(3);
        expect(countOccurrences(generateComposeFile(conn, "direct"), "restart: unless-stopped")).toBe(2);
    });
});

// The wait runs on a fake clock and a scripted engine, so neither a real 30s nor a real container is
// involved. `poll` counts the `pg_isready` calls, and every other engine call is answered for the
// current poll — the order the wait itself imposes (exec, then inspect, then logs on a failure).
describe("waitForReady", () => {
    const INITDB_ERROR = 'initdb: error: could not change permissions of directory "/var/lib/postgresql/18/docker": Operation not permitted';
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    type Script = {
        /** Whether `pg_isready` passes on this poll (1-based), with the arguments of the call. */
        ready: (poll: number, args: readonly string[]) => boolean;
        /** The restart count the engine reports on this poll, or `null` for an engine that reports none. */
        restarts: (poll: number) => number | null;
        /** The answer of the `logs` call. */
        logs: CaptureResult;
    };

    /** Install the fake clock and the scripted engine; returns the counters the assertions read. */
    function drive(script: Script): { sleeps: number[]; polls: () => number } {
        let now = 1_000_000;
        let poll = 0;
        const sleeps: number[] = [];
        spies.push(spyOn(Date, "now").mockImplementation(() => now));
        // The sleep advances the clock instead of waiting, so the deadline is reached in no real time.
        spies.push(
            spyOn(Promise, "sleep").mockImplementation((ms: number) => {
                sleeps.push(ms);
                now += ms;
                return Promise.resolve();
            }),
        );
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) =>
                Promise.try(() => {
                    if (args[0] === "exec") {
                        poll += 1;
                        return { code: script.ready(poll, args) ? 0 : 2, stdout: "", stderr: "no response" };
                    }
                    if (args[0] === "container" && args[1] === "inspect") {
                        const count = script.restarts(poll);
                        return count === null ? { code: 1, stdout: "", stderr: "no such field" } : { code: 0, stdout: `${count}\n`, stderr: "" };
                    }
                    if (args[0] === "logs") return script.logs;
                    return { code: 1, stdout: "", stderr: `unexpected engine call: ${args.join(" ")}` };
                }),
            ),
        );
        return { sleeps, polls: () => poll };
    }

    const conn = resolvePostgresAddress();
    const initdbLog: CaptureResult = { code: 0, stdout: "fixing permissions on existing directory\n", stderr: `${INITDB_ERROR}\n` };

    test("a restart count that rises by 2 stops the wait at once, with the container log", async () => {
        const run = drive({ ready: () => false, restarts: (poll) => poll - 1, logs: initdbLog });

        const error = (await waitForReady(runtimes.podman, conn))._unsafeUnwrapErr();

        expect(error.type).toBe("container_crash_loop");
        // Poll 1 reads 0 (the baseline), poll 2 reads 1, poll 3 reads 2 — two sleeps, not sixty.
        expect(run.polls()).toBe(3);
        expect(run.sleeps).toEqual([500, 500]);
        // Both streams reach the message: the entrypoint writes the fatal line to stderr.
        expect(error.message).toContain(INITDB_ERROR);
        expect(error.message).toContain("fixing permissions on existing directory");
        expect(error.message).toContain(`podman logs ${POSTGRES_CONTAINER_NAME}`);
    });

    test("a rise of 1 is not yet a loop: the wait goes on, and a later pass is success", async () => {
        const run = drive({ ready: (poll) => poll === 4, restarts: (poll) => (poll === 1 ? 0 : 1), logs: initdbLog });
        (await waitForReady(runtimes.docker, conn))._unsafeUnwrap();
        expect(run.polls()).toBe(4);
    });

    test("the temporary server of a first start, which answers only on the socket, is not ready", async () => {
        const run = drive({ ready: (poll, args) => poll >= 3 || !args.join(" ").includes("-h 127.0.0.1"), restarts: () => 0, logs: initdbLog });
        (await waitForReady(runtimes.docker, conn))._unsafeUnwrap();
        expect(run.polls()).toBe(3);
    });

    test("a restart count from before the wait gives no error", async () => {
        // The count is for the life of the container: 5 past restarts, none during this wait.
        const run = drive({ ready: (poll) => poll === 3, restarts: () => 5, logs: initdbLog });
        (await waitForReady(runtimes.docker, conn))._unsafeUnwrap();
        expect(run.polls()).toBe(3);
    });

    test("an engine with no restart count keeps the timeout, which now carries the container log", async () => {
        const run = drive({ ready: () => false, restarts: () => null, logs: initdbLog });

        const error = (await waitForReady(runtimes.docker, conn))._unsafeUnwrapErr();

        expect(error.type).toBe("ready_timeout");
        // The full 30s of 500ms polls ran on the fake clock.
        expect(run.sleeps.length).toBe(60);
        expect(error.message).toContain("within 30s");
        expect(error.message).toContain(INITDB_ERROR);
        expect(error.message).toContain(`docker logs ${POSTGRES_CONTAINER_NAME}`);
    });

    test("a log that the engine cannot give does not hide either error", async () => {
        const noLogs: CaptureResult = { code: 1, stdout: "", stderr: "no such container" };

        drive({ ready: () => false, restarts: (poll) => poll - 1, logs: noLogs });
        const loop = (await waitForReady(runtimes.docker, conn))._unsafeUnwrapErr();
        expect(loop.type).toBe("container_crash_loop");
        expect(loop.message).toContain("keeps restarting");
        expect(loop.message).not.toContain("Last lines of the container log");
        expect(loop.message).toContain(`docker logs ${POSTGRES_CONTAINER_NAME}`);

        for (const spy of spies.splice(0)) spy.mockRestore();
        drive({ ready: () => false, restarts: () => null, logs: noLogs });
        const timeout = (await waitForReady(runtimes.docker, conn))._unsafeUnwrapErr();
        expect(timeout.type).toBe("ready_timeout");
        expect(timeout.message).not.toContain("Last lines of the container log");
        expect(timeout.message).toContain(`docker logs ${POSTGRES_CONTAINER_NAME}`);
    });
});

// `POSTGRES_DB` acts only when the image runs `initdb` on an empty data dir. A config that names a new database on a
// cluster that already holds data must still get that database, or each later psql call fails with "does not exist".
describe("the configured database on an existing cluster", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /** A cluster that holds `databases`, behind a fake engine that answers `pg_isready` and `psql` like the image does. */
    function cluster(databases: string[], opts: { fixedConfig: boolean } = { fixedConfig: true }): { created: string[] } {
        const present = new Set(databases);
        const created: string[] = [];
        spies.push(spyOn(config, "ensureRuntime").mockImplementation(() => Promise.resolve(ok(runtimes.docker))));
        const conn = { ...resolvePostgresAddress(), database: 'e2e "stack"' };
        if (opts.fixedConfig) spies.push(spyOn(config, "resolvePostgresAddress").mockImplementation(() => conn));
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) =>
                Promise.try(() => {
                    if (args.includes("pg_isready")) return { code: 0, stdout: "accepting connections", stderr: "" };
                    const database = args[args.indexOf("-d") + 1] ?? "";
                    const sql = args[args.indexOf("-c") + 1] ?? "";
                    if (!present.has(database)) return { code: 2, stdout: "", stderr: `psql: error: FATAL:  database "${database}" does not exist` };
                    if (sql.startsWith("SELECT 1 FROM pg_database")) {
                        return { code: 0, stdout: present.has('e2e "stack"') ? "1\n" : "", stderr: "" };
                    }
                    if (sql === 'CREATE DATABASE "e2e ""stack"""') {
                        present.add('e2e "stack"');
                        created.push('e2e "stack"');
                    }
                    return { code: 0, stdout: "", stderr: "" };
                }),
            ),
        );
        return { created };
    }

    test("setup makes the configured database when the cluster does not hold it", async () => {
        const { created } = cluster(["postgres", "inflexa"]);

        const outcome = await awaitOk(provisionPostgres({ start: true, force: false, postgres: true }));

        expect(outcome.kind).toBe("provisioned");
        expect(created).toEqual(['e2e "stack"']);
    });

    test("the boot gate makes the configured database after the compose", async () => {
        const { created } = cluster(["postgres", "inflexa"]);
        spies.push(spyOn(compose, "composeUp").mockImplementation(() => Promise.resolve(ok(undefined))));
        spies.push(spyOn(console, "log").mockImplementation(() => undefined));

        await awaitOk(ensurePostgresReady());

        expect(created).toEqual(['e2e "stack"']);
    });

    describe("the password of the installation", () => {
        const configured = (): string | undefined => config.readConfig().postgres?.password;

        async function bootGate(before: object): Promise<string> {
            mkdirSync(dirname(env.configPath), { recursive: true });
            writeFileSync(env.configPath, JSON.stringify(before));
            chmodSync(env.configPath, 0o644);
            cluster(["postgres", "inflexa"], { fixedConfig: false });
            spies.push(spyOn(compose, "composeUp").mockImplementation(() => Promise.resolve(ok(undefined))));
            spies.push(spyOn(console, "log").mockImplementation(() => undefined));
            await awaitOk(ensurePostgresReady());
            return present(configured(), "the password of the config");
        }

        afterEach(() => {
            rmSync(env.configPath, { force: true });
        });

        test("the boot makes a random one when the config holds none, or the one of earlier releases (scenario: A new installation gets its own password)", async () => {
            const seen = [await bootGate({ telemetry: false }), await bootGate({ telemetry: false, postgres: { user: "me", password: "inflexa" } })];
            expect(new Set(seen).size).toBe(2);
            // 32 bytes in base64url.
            expect(seen.map((password) => Buffer.from(password, "base64url").length)).toEqual([32, 32]);
            // The rest of the config stays, and only the owner reads the file, whatever its mode was.
            expect(config.readConfig()).toMatchObject({ telemetry: false, postgres: { user: "me", password: seen[1] } });
            expect(statSync(env.configPath).mode & 0o777).toBe(0o600);
            expect(readFileSync(env.composeFilePath, "utf8")).toContain(`POSTGRES_PASSWORD: "${present(seen[1], "the second password")}"`);
        });

        test("the next boot, and a password that the person set, change nothing (scenario: A password of the person stays)", async () => {
            const first = await bootGate({ telemetry: false });
            await awaitOk(ensurePostgresReady());
            expect(configured()).toBe(first);
            expect(await bootGate({ telemetry: false, postgres: { password: "of the person" } })).toBe("of the person");
            expect(configured()).toBe("of the person");
            expect(statSync(env.configPath).mode & 0o777).toBe(0o600);
        });
    });

    test("a cluster that holds the configured database gets no second one", async () => {
        const { created } = cluster(["postgres", 'e2e "stack"']);

        await awaitOk(provisionPostgres({ start: true, force: false, postgres: true }));

        expect(created).toEqual([]);
    });
});

describe("ensurePostgresLogin", () => {
    const conn = { host: "127.0.0.1", port: 6000, database: "inflexa", user: 'the "role"', password: "it's new" };
    const refused = { code: "28P01", message: "password authentication failed for user" };
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /** A database whose role has the password `held`, behind the engine and the published port. */
    function database(held: string, opts: { alter?: (args: string[], input: string) => CaptureResult } = {}) {
        const commands: string[][] = [];
        const state = { held, commands };
        spies.push(spyOn(config, "ensureRuntime").mockImplementation(() => Promise.resolve(ok(runtimes.docker))));
        spies.push(spyOn(config, "ensurePostgresConnection").mockImplementation(() => ok(conn)));
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args, run) => {
                state.commands.push(args);
                if (opts.alter !== undefined) return Promise.resolve(opts.alter(args, run?.input ?? ""));
                // The database reads the salt of the verifier, and takes the login of the one password that gives this verifier.
                const [start = "", salt = ""] = (run?.input ?? "").split(":");
                expect(start).toBe('ALTER ROLE "the ""role""" PASSWORD \'SCRAM-SHA-256$4096');
                const verifier = scramVerifier(conn.password, Buffer.from(salt.split("$")[0] ?? "", "base64"));
                if (run?.input === `ALTER ROLE "the ""role""" PASSWORD '${verifier}';\n`) state.held = conn.password;
                return Promise.resolve({ code: 0, stdout: "", stderr: "" });
            }),
        );
        const login: PostgresLoginOpts["login"] = ({ password }) => Promise.resolve(password === state.held ? ok(undefined) : err(refused));
        return { state, login };
    }

    test("a database with an earlier password gets the one of the config, and no argument of a process shows it (scenario: An existing database gets the password)", async () => {
        const { state, login } = database("inflexa");
        await awaitOk(ensurePostgresLogin({ login }));
        expect(state.held).toBe("it's new");
        expect(state.commands).toHaveLength(1);
        expect(state.commands.flat().filter((arg) => arg.includes("new"))).toEqual([]);
    });

    test("the verifier is the one that Postgres makes for the example password of RFC 7677", () => {
        expect(scramVerifier("pencil", Buffer.from("W22ZaJ0SNY7soEsUEjb6gQ==", "base64"))).toBe(
            "SCRAM-SHA-256$4096:W22ZaJ0SNY7soEsUEjb6gQ==$WG5d8oPm3OtcPnkdi4Uo7BkeZkBFzpcXkuLmtbsT4qY=:wfPLwcE6nTWhTAmQ7tl2KeoiWGPlZqQxSrmfPwDl2dU=",
        );
    });

    test("a database that takes the password stays as it is", async () => {
        const { state, login } = database("it's new");
        await awaitOk(ensurePostgresLogin({ login }));
        expect(state.commands).toEqual([]);
    });

    test("a Postgres that starts gets time, and no change", async () => {
        spies.push(spyOn(Promise, "sleep").mockImplementation(() => Promise.resolve()));
        const { state } = database("it's new");
        const starting = [
            { code: "ECONNREFUSED", message: "connect" },
            { code: undefined, message: "terminated" },
            { code: "57P03", message: "starts" },
        ];
        const login: PostgresLoginOpts["login"] = () => {
            const reason = starting.shift();
            return Promise.resolve(reason === undefined ? ok(undefined) : err(reason));
        };
        await awaitOk(ensurePostgresLogin({ login }));
        expect(starting).toEqual([]);
        expect(state.commands).toEqual([]);
    });

    test("an error of psql shows no part of the verifier, and psql cuts its excerpt of the statement at the left", async () => {
        const { login } = database("inflexa", {
            alter: (args, input) => {
                const excerpt = `\nLINE 1: ...${input.trimEnd().slice(-40)}\n        ^`;
                return { code: 3, stdout: "", stderr: `ERROR:  permission denied${args.includes("VERBOSITY=terse") ? "" : excerpt}` };
            },
        });
        const { message } = (await ensurePostgresLogin({ login }))._unsafeUnwrapErr();
        expect(message).toEndWith("ERROR:  permission denied");
    });

    test("a change that fails, and a login that Postgres still refuses, stop the boot with the address and no password", async () => {
        const failing = database("inflexa", { alter: () => ({ code: 3, stdout: "", stderr: "ERROR: permission denied" }) });
        const first = (await ensurePostgresLogin(failing))._unsafeUnwrapErr();
        expect(first).toMatchObject({ type: "login_failed" });
        expect(first.message).toContain("127.0.0.1:6000");
        expect(first.message).toContain("permission denied");

        for (const spy of spies.splice(0)) spy.mockRestore();
        database("inflexa");
        const second = (await ensurePostgresLogin({ login: () => Promise.resolve(err(refused)) }))._unsafeUnwrapErr();
        expect(second).toMatchObject({ type: "login_failed" });
        expect(second.message).not.toContain("it's new");
    });
});
