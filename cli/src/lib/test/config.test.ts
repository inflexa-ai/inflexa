import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import {
    browserModeOf,
    describeConfigReadError,
    ensureRuntime,
    postgresPortOf,
    readConfig,
    readConfigForWrite,
    readConfigResult,
    resolveRefsDir,
    resolveRuntime,
    writeConfig,
    type Config,
} from "../config.ts";
import { ContainerRuntimeError, runtimes, type ContainerRuntime } from "../container.ts";
import { DEFAULT_THEME_ID } from "../design_system.ts";
import { env } from "../env.ts";
import { unknownRecordSchema } from "../json_record.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { parsedJson } from "../../test_support/json.ts";
import { runCli } from "../../test_support/cli.ts";
import { describeCause } from "../cause.ts";

// Drives config through the public readConfig/writeConfig surface against the sandboxed
// env.configPath (set by the test preload), so it exercises the real fail-closed + self-healing
// paths rather than poking the private schema.

// Every test in this file writes or deletes env.configPath (directly, or via writeConfig). Guard
// once, first, in the hooks: at the monorepo root env.configPath is the developer's REAL config.json,
// so refuse to run there rather than clobber it (data-loss guard — see test_support/sandbox.ts).
// beforeEach runs before each body, so a root run throws before any writeConfig/writeRawConfig fires.
beforeEach(() => {
    assertTestSandbox(env.configPath);
});

function writeRawConfig(json: string): void {
    mkdirSync(dirname(env.configPath), { recursive: true });
    writeFileSync(env.configPath, json);
}

afterEach(() => {
    assertTestSandbox(env.configPath);
    rmSync(env.configPath, { force: true });
});

describe("readConfig — self-healing fields", () => {
    test("coerces an invalid theme to the default, keeping the other fields", () => {
        writeRawConfig(JSON.stringify({ telemetry: true, theme: "no-such-theme" }));
        const cfg = readConfig();
        expect(cfg.theme).toBe(DEFAULT_THEME_ID);
        expect(cfg.telemetry).toBe(true);
    });

    test("treats an invalid runtime as unset, not as an implicit docker choice", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, runtime: "kubernetes" }));
        expect(readConfig().runtime).toBeUndefined();
    });

    test("an absent runtime key stays unset", () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        expect(readConfig().runtime).toBeUndefined();
    });

    test("coerces a non-positive leaderTimeout to 2000", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, leaderTimeout: -5 }));
        expect(readConfig().leaderTimeout).toBe(2000);
    });
});

describe("readConfig — fail-closed", () => {
    test("telemetry does not self-heal: a config missing it falls back entirely (telemetry off)", () => {
        writeRawConfig(JSON.stringify({ theme: DEFAULT_THEME_ID }));
        expect(readConfig().telemetry).toBe(false);
    });

    test("malformed JSON falls back to safe defaults", () => {
        writeRawConfig("{ not valid json");
        const cfg = readConfig();
        expect(cfg.telemetry).toBe(false);
        expect(cfg.theme).toBe(DEFAULT_THEME_ID);
    });

    test("a file that does not parse is an error that names the path, not the defaults", () => {
        writeRawConfig("{ not valid json");
        expect(readConfigResult()._unsafeUnwrapErr()).toMatchObject({ type: "config_invalid", path: env.configPath });
        writeRawConfig(JSON.stringify({ theme: DEFAULT_THEME_ID }));
        const e = readConfigResult()._unsafeUnwrapErr();
        expect(e).toMatchObject({ type: "config_invalid", path: env.configPath });
        expect(describeConfigReadError(e)).toContain("telemetry");
    });

    test("a missing file reads as the defaults", () => {
        rmSync(env.configPath, { force: true });
        expect(readConfigResult()._unsafeUnwrap().telemetry).toBe(false);
    });

    test("a write never replaces a file that does not parse", () => {
        const broken = '{ "telemetry": true, "models": { "connection": { "mode": "direct" } }, ';
        writeRawConfig(broken);
        const e = writeConfig({ ...readConfig(), runtime: "docker" })._unsafeUnwrapErr();
        expect(e.type).toBe("config_write_failed");
        expect(describeCause(e.cause)).toContain(env.configPath);
        expect(readFileSync(env.configPath, "utf8")).toBe(broken);
    });

    // A crash or a full disk in the middle of a write must leave the old file or the new file, never a part.
    test("a write replaces the file through a rename, and leaves no temporary file", () => {
        writeConfig({ telemetry: false, theme: DEFAULT_THEME_ID, leaderTimeout: 2000, embedding: { mode: "off" } })._unsafeUnwrap();
        const before = statSync(env.configPath).ino;
        writeConfig({ telemetry: true, theme: DEFAULT_THEME_ID, leaderTimeout: 2000, embedding: { mode: "off" } })._unsafeUnwrap();
        expect(statSync(env.configPath).ino).not.toBe(before);
        expect(readConfig().telemetry).toBe(true);
        expect(readdirSync(dirname(env.configPath)).filter((name) => name !== basename(env.configPath) && name.startsWith(basename(env.configPath)))).toEqual(
            [],
        );
    });

    test("readConfigForWrite gives the config, or a write error that names the file", () => {
        writeRawConfig(JSON.stringify({ telemetry: true }));
        expect(readConfigForWrite()._unsafeUnwrap().telemetry).toBe(true);
        writeRawConfig("{ not valid json");
        const e = readConfigForWrite()._unsafeUnwrapErr();
        expect(e.type).toBe("config_write_failed");
        expect(describeCause(e.cause)).toContain(env.configPath);
    });

    test("a command stops at once on a file that does not parse, and names the file", () => {
        writeRawConfig("{ not valid json");
        const run = runCli(["--version"]);
        expect(run.exitCode).toBe(1);
        expect(run.stderr).toContain(`The config file ${env.configPath} is not a valid config`);
        expect(readFileSync(env.configPath, "utf8")).toBe("{ not valid json");
    });

    test("a missing config file falls back to safe defaults", () => {
        rmSync(env.configPath, { force: true });
        expect(readConfig().telemetry).toBe(false);
    });

    // A malformed field must self-heal PER FIELD like its siblings —
    // a bad value must NOT nuke the whole parse and drop telemetry consent.
    test("a malformed field is salvaged per-field, keeping siblings intact", () => {
        writeRawConfig(JSON.stringify({ telemetry: true, theme: "not-a-real-theme", leaderTimeout: 500 }));
        const cfg = readConfig();
        expect(cfg.telemetry).toBe(true); // sibling survived — no whole-config fail-closed
        expect(cfg.theme).toBe(DEFAULT_THEME_ID); // the bad field salvaged to the default
        expect(cfg.leaderTimeout).toBe(500); // the good sibling field intact
    });
});

describe("the browser setting", () => {
    test("the variable wins over the key, and each falls back to `auto`", () => {
        expect(browserModeOf(undefined, undefined)).toBe("auto");
        expect(browserModeOf(undefined, "never")).toBe("never");
        expect(browserModeOf("never", "auto")).toBe("never");
        expect(browserModeOf("auto", "never")).toBe("auto");
        expect(browserModeOf("NEVER", undefined)).toBe("never");
    });

    test("a variable that is not a mode is ignored, and the key decides", () => {
        expect(browserModeOf("sometimes", "never")).toBe("never");
        expect(browserModeOf("", undefined)).toBe("auto");
    });

    test("the key persists, and an unknown value reads as unset", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, browser: "never" }));
        expect(readConfig().browser).toBe("never");
        writeRawConfig(JSON.stringify({ telemetry: false, browser: "firefox" }));
        expect(readConfig().browser).toBeUndefined();
    });
});

describe("writeConfig / readConfig round-trip", () => {
    test("a written config reads back identically", () => {
        const cfg: Config = { telemetry: true, theme: DEFAULT_THEME_ID, runtime: "podman", leaderTimeout: 500, embedding: { mode: "off" } };
        writeConfig(cfg)._unsafeUnwrap();
        expect(readConfig()).toEqual(cfg);
    });
});

describe("writeConfig — canonical key order", () => {
    // The emitted bytes must be a function of the config's VALUES alone. Every caller assembles a config by
    // spreading (`{ ...readConfig(), harness }`), and a spread APPENDS a key the parsed config lacked
    // instead of placing it in schema position — so without a canonical order, two `inflexa setup --yes`
    // runs that agree on every answer still write byte-different config.json, which is exactly what the
    // setup-answers spec forbids ("byte-identical resulting configuration").

    /** Every field populated, so the assertions cover the nested blocks and the opaque ones alike. */
    const values = {
        telemetry: true,
        theme: DEFAULT_THEME_ID,
        runtime: "podman",
        keybinds: { "app.command-palette": "ctrl+p", "app.abort": "ctrl+c" },
        leaderTimeout: 500,
        postgres: { host: "localhost", port: 6000, database: "inflexa", user: "inflexa", password: "s3cret" },
        harness: { sandboxImage: "ghcr.io/x/sandbox:1", skillsDir: "/skills", resourceLimits: { budget: 40 } },
        models: { connection: { mode: "cliproxy", provider: "anthropic" }, agents: { conversation: "m-1", sandbox: "m-1" } },
        embedding: { mode: "api-key", apiKey: "sk-test", baseURL: "https://embeds.internal/v1", model: "text-embedding-3-small", dimensions: 1536 },
    } as const satisfies Config;

    function writeAndRead(cfg: Config): string {
        writeConfig(cfg)._unsafeUnwrap();
        return readFileSync(env.configPath, "utf8");
    }

    test("scrambled insertion order emits the same bytes as schema-ordered insertion", () => {
        // Deliberately hostile insertion at BOTH levels: the top-level keys reversed, and the interiors of
        // `postgres`/`embedding` (declared blocks) plus `harness`/`models` (opaque ones) shuffled too.
        const scrambled: Config = {
            embedding: {
                dimensions: values.embedding.dimensions,
                model: values.embedding.model,
                baseURL: values.embedding.baseURL,
                apiKey: values.embedding.apiKey,
                mode: values.embedding.mode,
            },
            models: { agents: { sandbox: "m-1", conversation: "m-1" }, connection: { provider: "anthropic", mode: "cliproxy" } },
            harness: { resourceLimits: { budget: 40 }, skillsDir: "/skills", sandboxImage: "ghcr.io/x/sandbox:1" },
            postgres: { password: "s3cret", user: "inflexa", database: "inflexa", port: 6000, host: "localhost" },
            leaderTimeout: values.leaderTimeout,
            keybinds: { "app.abort": "ctrl+c", "app.command-palette": "ctrl+p" },
            runtime: values.runtime,
            theme: values.theme,
            telemetry: values.telemetry,
        };

        expect(writeAndRead(scrambled)).toBe(writeAndRead(values));
    });

    test("declared keys land in schema order; undeclared ones follow, sorted", () => {
        // Pins WHICH order is canonical — a stable-but-arbitrary order would satisfy the test above just as
        // well, and the schema order is what makes a hand-edited config readable.
        const document = parsedJson(writeAndRead(values), unknownRecordSchema);
        const keysOf = (key: string): string[] => Object.keys(unknownRecordSchema.parse(document[key]));

        expect(Object.keys(document)).toEqual(["telemetry", "theme", "runtime", "keybinds", "leaderTimeout", "postgres", "harness", "models", "embedding"]);
        expect(keysOf("postgres")).toEqual(["host", "port", "database", "user", "password"]);
        // `modelPath` is declared between `mode` and `apiKey` but unset here — an absent key is skipped, never emitted as null.
        expect(keysOf("embedding")).toEqual(["mode", "apiKey", "baseURL", "model", "dimensions"]);
        // `keybinds` is a record and `harness`/`models` cross the schema as `unknown`: no declaration to
        // follow, so their keys are sorted — the only order derivable from the value itself.
        expect(keysOf("keybinds")).toEqual(["app.abort", "app.command-palette"]);
        expect(keysOf("harness")).toEqual(["resourceLimits", "sandboxImage", "skillsDir"]);
        expect(keysOf("models")).toEqual(["agents", "connection"]);
    });

    test("a key appended by a spread lands in schema position, not at the end", () => {
        // The concrete defect shape: setup's resource step writes `harness` onto a config parsed without it.
        writeConfig({ telemetry: true, theme: DEFAULT_THEME_ID, leaderTimeout: 2000, embedding: { mode: "off" } })._unsafeUnwrap();
        const appended = writeAndRead({ ...readConfig(), harness: { skillsDir: "/skills" } });

        expect(Object.keys(parsedJson(appended, unknownRecordSchema))).toEqual(["telemetry", "theme", "leaderTimeout", "harness", "embedding"]);
    });
});

describe("readConfig — embedding block", () => {
    test("an apiKey without a mode infers api-key mode (a hand-edited key just works)", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, embedding: { apiKey: "sk-test" } }));
        const { embedding } = readConfig();
        expect(embedding.mode).toBe("api-key");
        expect(embedding.apiKey).toBe("sk-test");
    });

    test("a modelPath without a mode infers local mode", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, embedding: { modelPath: "/models/x.gguf" } }));
        expect(readConfig().embedding.mode).toBe("local");
    });

    test("an explicit off wins over a set apiKey — a deliberate switch-off is honored", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, embedding: { mode: "off", apiKey: "sk-test" } }));
        const { embedding } = readConfig();
        expect(embedding.mode).toBe("off");
        expect(embedding.apiKey).toBe("sk-test"); // kept, so the resolver can name the contradiction
    });

    test("one malformed field degrades alone — it must NOT reset the whole block to off", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, embedding: { mode: "api-key", apiKey: "sk-test", dimensions: "1536" } }));
        const { embedding } = readConfig();
        expect(embedding.mode).toBe("api-key"); // block survived the bad sibling
        expect(embedding.apiKey).toBe("sk-test");
        expect(embedding.dimensions).toBeUndefined(); // only the malformed field was dropped
    });

    test("an unrecognized mode with an apiKey heals to the inferred api-key, not off", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, embedding: { mode: "apikey", apiKey: "sk-test" } }));
        expect(readConfig().embedding.mode).toBe("api-key");
    });

    test("an absent embedding block still defaults to off", () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        expect(readConfig().embedding.mode).toBe("off");
    });
});

// A pure rule over three inputs, so each row of its truth table is a call. The ports differ per role: the channel port
// 8434 (the dev default), the port of the variable 9534, a custom persisted port 5433, and the reserved former production port 8432.
describe("postgresPortOf", () => {
    const CHANNEL_PORT = 8434;
    const VARIABLE_PORT = 9534;

    test("the variable wins over a persisted custom port (scenario: The variable wins over the file)", () => {
        expect(postgresPortOf(5433, VARIABLE_PORT, true)).toBe(VARIABLE_PORT);
    });

    test("the variable wins over a persisted reserved port", () => {
        expect(postgresPortOf(8432, VARIABLE_PORT, true)).toBe(VARIABLE_PORT);
        expect(postgresPortOf(8434, VARIABLE_PORT, true)).toBe(VARIABLE_PORT);
    });

    test("the variable is the port when the file persists none", () => {
        expect(postgresPortOf(undefined, VARIABLE_PORT, true)).toBe(VARIABLE_PORT);
    });

    test("without the variable, a persisted custom port wins over the channel port (scenario: Partial override keeps unset defaults)", () => {
        expect(postgresPortOf(5433, CHANNEL_PORT, false)).toBe(5433);
    });

    test("without the variable, a persisted reserved port gives the channel port (scenario: A frozen default self-heals at resolve time from either channel)", () => {
        expect(postgresPortOf(8432, CHANNEL_PORT, false)).toBe(CHANNEL_PORT);
        expect(postgresPortOf(8434, CHANNEL_PORT, false)).toBe(CHANNEL_PORT);
    });

    test("without the variable, a persisted former production default gives the production port in production (scenario: A frozen former production default moves to the new default)", () => {
        expect(postgresPortOf(8432, 28432, false)).toBe(28432);
    });

    test("without the variable, a persisted production default gives the dev port in dev, and the dev default gives the production port in production", () => {
        expect(postgresPortOf(28432, CHANNEL_PORT, false)).toBe(CHANNEL_PORT);
        expect(postgresPortOf(8434, 28432, false)).toBe(28432);
    });

    test("without the variable, a persisted port next to a reserved port is a custom port", () => {
        for (const port of [8431, 8433, 28431, 28433]) expect(postgresPortOf(port, CHANNEL_PORT, false), String(port)).toBe(port);
    });

    test("without the variable and without a persisted port, the channel port is the port", () => {
        expect(postgresPortOf(undefined, CHANNEL_PORT, false)).toBe(CHANNEL_PORT);
    });
});

describe("resolveRuntime", () => {
    function probeReady(readyIds: readonly string[]) {
        return (rt: ContainerRuntime): Promise<Result<void, ContainerRuntimeError>> =>
            Promise.resolve(readyIds.includes(rt.id) ? ok(undefined) : err(new ContainerRuntimeError(rt.notReadyHint)));
    }

    test("unset: gives the first ready runtime and writes no `runtime` key to config", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        const result = await resolveRuntime(probeReady(["podman"]));
        expect(result._unsafeUnwrap()).toEqual({ runtime: runtimes.podman, detected: true });
        expect(parsedJson(readFileSync(env.configPath, "utf8"), z.json())).not.toHaveProperty("runtime");
    });

    test("an explicit selection is probed alone, and its failure names `inflexa setup`", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false, runtime: "docker" }));
        const error = (await resolveRuntime(probeReady(["podman"])))._unsafeUnwrapErr();
        expect(error.message).toContain(runtimes.docker.notReadyHint);
        expect(error.message).toContain("inflexa setup");
    });
});

describe("ensureRuntime", () => {
    function probeReady(readyIds: readonly string[], probed?: string[]) {
        return (rt: ContainerRuntime): Promise<Result<void, ContainerRuntimeError>> => {
            probed?.push(rt.id);
            return Promise.resolve(readyIds.includes(rt.id) ? ok(undefined) : err(new ContainerRuntimeError(rt.notReadyHint)));
        };
    }

    test("an explicit selection is a hard gate — not switched even when the other runtime is ready", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false, runtime: "docker" }));
        const result = await ensureRuntime(probeReady(["podman"]));
        const error = result.match(
            () => null,
            (e) => e,
        );
        expect(error?.message).toContain(runtimes.docker.notReadyHint);
        expect(readConfig().runtime).toBe("docker");
    });

    test("a dead explicit selection names `inflexa setup` as the way to switch runtimes", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false, runtime: "docker" }));
        const result = await ensureRuntime(probeReady(["podman"]));
        const error = result.match(
            () => null,
            (e) => e,
        );
        // The probe's own remediation is preserved AND the switch path is named — the
        // hint must live in ensureRuntime's hard gate, not in setup's fallback.
        expect(error?.message).toContain(runtimes.docker.notReadyHint);
        expect(error?.message).toContain("inflexa setup");
    });

    test("pins the detected runtime and names a discarded unrecognized value", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false, runtime: "podmna" }));
        const logs: string[] = [];
        const originalLog = console.log;
        console.log = (...args: unknown[]): void => {
            logs.push(args.map((a) => describeCause(a)).join(" "));
        };
        try {
            const result = await ensureRuntime(probeReady(["podman"]));
            expect(result._unsafeUnwrap().id).toBe("podman");
        } finally {
            console.log = originalLog;
        }
        expect(logs.join("\n")).toContain('Ignoring unrecognized runtime "podmna" in config.json');
        expect(logs.join("\n")).toContain(runtimes.podman.label);
        expect(readConfig().runtime).toBe("podman");
    });

    test("a failed pin write aborts — no unpinned proceed", async () => {
        // Force the pin write to fail at the filesystem: a directory AT the config
        // path makes writeConfig's writeFileSync throw EISDIR, so ensureRuntime must
        // abort rather than continue with an unpersisted detection (later steps
        // re-read config and would split one run across two runtimes).
        assertTestSandbox(env.configPath);
        rmSync(env.configPath, { force: true });
        mkdirSync(env.configPath, { recursive: true });
        try {
            const result = await ensureRuntime(probeReady(["podman"]));
            expect(result.isErr()).toBe(true);
            const error = result.match(
                () => null,
                (e) => e,
            );
            expect(error?.message).toContain("saving it as the container runtime failed");
        } finally {
            // Restore fs state: drop the directory so afterEach's file rmSync is a clean no-op.
            assertTestSandbox(env.configPath);
            rmSync(env.configPath, { recursive: true, force: true });
        }
    });

    test("unset: pins the first ready runtime to config", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        const result = await ensureRuntime(probeReady(["podman"]));
        expect(result._unsafeUnwrap().id).toBe("podman");
        expect(readConfig().runtime).toBe("podman");
    });

    test("unset: probes in registry order, docker first", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        const probed: string[] = [];
        const result = await ensureRuntime(probeReady(["docker", "podman"], probed));
        expect(result._unsafeUnwrap().id).toBe("docker");
        expect(probed).toEqual(["docker"]);
        expect(readConfig().runtime).toBe("docker");
    });

    test("unset: leaves config unpinned when nothing is ready", async () => {
        writeRawConfig(JSON.stringify({ telemetry: false }));
        const result = await ensureRuntime(probeReady([]));
        expect(result.isErr()).toBe(true);
        expect(readConfig().runtime).toBeUndefined();
    });
});

describe("readConfig — the customization blocks", () => {
    test("reads the agents, mcp, connectors and credentials blocks", () => {
        writeRawConfig(
            JSON.stringify({
                telemetry: false,
                agents: { analyst: { enabled: true, add: { mcp: ["lims"] }, remove: { skills: ["omics-general"] } } },
                mcp: { lims: { type: "stdio", command: "lims-mcp" } },
                connectors: { drugbank: { credentials: { apiKey: "drugbank-key" } } },
                credentials: { "drugbank-key": { kind: "env", var: "DRUGBANK_API_KEY" } },
            }),
        );
        const cfg = readConfig();
        expect(cfg.agents?.analyst).toEqual({ enabled: true, add: { mcp: ["lims"] }, remove: { skills: ["omics-general"] } });
        expect(cfg.mcp?.lims).toEqual({ type: "stdio", command: "lims-mcp" });
        expect(cfg.connectors?.drugbank).toEqual({ credentials: { apiKey: "drugbank-key" } });
        expect(cfg.credentials?.["drugbank-key"]).toEqual({ kind: "env", var: "DRUGBANK_API_KEY" });
    });

    test("a bad agent change or a bad connector entry becomes empty, and its siblings stay", () => {
        writeRawConfig(
            JSON.stringify({
                telemetry: true,
                agents: { analyst: { enabled: "yes" }, reporter: { add: { skills: ["omics-general"] } } },
                connectors: { drugbank: { endpoint: 3 }, chembl: { endpoint: "https://chembl.example" } },
            }),
        );
        const cfg = readConfig();
        expect(cfg.agents).toEqual({ analyst: {}, reporter: { add: { skills: ["omics-general"] } } });
        expect(cfg.connectors).toEqual({ drugbank: {}, chembl: { endpoint: "https://chembl.example" } });
        expect(cfg.telemetry).toBe(true);
    });

    test("a block of the wrong shape is unset, and the other fields stay", () => {
        writeRawConfig(JSON.stringify({ telemetry: true, agents: [], mcp: "lims", connectors: 1, credentials: null }));
        const cfg = readConfig();
        expect(cfg.agents).toBeUndefined();
        expect(cfg.mcp).toBeUndefined();
        expect(cfg.connectors).toBeUndefined();
        expect(cfg.credentials).toBeUndefined();
        expect(cfg.telemetry).toBe(true);
    });
});

describe("readConfig — the refs block", () => {
    test("reads the store path and the added hosts", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, refs: { dir: "/Volumes/lab-drive/refs", autoApproveHosts: ["data.mylab.org"] } }));
        expect(readConfig().refs).toEqual({ dir: "/Volumes/lab-drive/refs", autoApproveHosts: ["data.mylab.org"] });
    });

    test("one malformed field degrades alone, and its sibling stays", () => {
        writeRawConfig(JSON.stringify({ telemetry: true, refs: { dir: 7, autoApproveHosts: ["data.mylab.org"] } }));
        const cfg = readConfig();
        expect(cfg.refs).toEqual({ dir: undefined, autoApproveHosts: ["data.mylab.org"] });
        expect(cfg.telemetry).toBe(true);
    });
});

describe("resolveRefsDir", () => {
    function withRefs(refs: Config["refs"]): Config {
        return { ...readConfig(), refs };
    }

    test("an absent value gives the store below the data folder", () => {
        expect(resolveRefsDir(withRefs(undefined))._unsafeUnwrap()).toBe(env.refsDir);
        expect(resolveRefsDir(withRefs({}))._unsafeUnwrap()).toBe(env.refsDir);
    });

    test("an absolute value is the store", () => {
        expect(resolveRefsDir(withRefs({ dir: "/Volumes/lab-drive/refs" }))._unsafeUnwrap()).toBe("/Volumes/lab-drive/refs");
    });

    test("a `~/` value expands to the home folder", () => {
        expect(resolveRefsDir(withRefs({ dir: "~/refs" }))._unsafeUnwrap()).toBe(join(homedir(), "refs"));
    });

    test("a different relative value is an error that names the value", () => {
        expect(resolveRefsDir(withRefs({ dir: "refs" }))._unsafeUnwrapErr()).toEqual({ type: "refs_dir_relative", value: "refs" });
        expect(resolveRefsDir(withRefs({ dir: "~refs" }))._unsafeUnwrapErr()).toEqual({ type: "refs_dir_relative", value: "~refs" });
    });

    test("with no argument, it reads the config file", () => {
        writeRawConfig(JSON.stringify({ telemetry: false, refs: { dir: "/srv/refs" } }));
        expect(resolveRefsDir()._unsafeUnwrap()).toBe("/srv/refs");
    });
});
