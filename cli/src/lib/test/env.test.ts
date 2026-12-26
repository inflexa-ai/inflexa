import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join } from "node:path";

import { z } from "zod";

import {
    EMBEDDING_API_KEY_VAR,
    anthropicAuthTokenSet,
    detectProviderEnv,
    devCommandsActive,
    embeddingEnvDoc,
    envDoc,
    fsPoolVar,
    isDevelopmentBuild,
    isReservedPostgresPort,
    isUnsandboxedTestRun,
    modelConnectionEnvDoc,
    providerApiKeyVar,
    resolveDataRoot,
    resolveEmbeddingApiKey,
    resolveModelApiKey,
    devReaderImage,
    sandboxIdlePeriodMs,
    serverChildEnv,
    serverFsPoolSize,
    reservedPostgresPorts,
    stackPaths,
    stackPorts,
    stackSettings,
    type StackSettings,
    terminalText,
    visibleText,
    walkChildEnv,
} from "../env.ts";
import { clearEnvVars, unsetEnvVar } from "../../test_support/env_vars.ts";
import { parsedJson } from "../../test_support/json.ts";
import { isRemovedCodePoint } from "../project_name.ts";
import { keysOf } from "../types.ts";

// The truth table behind env.isDevelopment: a build is development unless the baked channel is exactly
// "production". We test the pure helper because env freezes its bakedEnv.buildChannel read at import.
// Unlike devCommandsActive, this axis does NOT widen on INFLEXA_DEV=1 — it governs file/container
// layout, which must stay production-shaped even when support re-enables dev commands on a shipped binary.
describe("isDevelopmentBuild", () => {
    test("production channel → not a development build", () => {
        expect(isDevelopmentBuild("production")).toBe(false);
    });

    test("any other channel → development build", () => {
        expect(isDevelopmentBuild("development")).toBe(true);
        expect(isDevelopmentBuild("beta")).toBe(true);
    });
});

describe("devReaderImage", () => {
    test("a production build runs no other image of the data reader (scenario: The image of a release build)", () => {
        expect(devReaderImage("production", "whole/data-reader:local")).toBeUndefined();
        expect(devReaderImage("development", "whole/data-reader:local")).toBe("whole/data-reader:local");
        expect(devReaderImage("development", "")).toBeUndefined();
    });
});

describe("sandboxIdlePeriodMs", () => {
    test("a development build takes a positive whole number of milliseconds", () => {
        expect(sandboxIdlePeriodMs("development", "30000")).toBe(30_000);
    });

    test("a production build ignores the variable", () => {
        expect(sandboxIdlePeriodMs("production", "30000")).toBeUndefined();
    });

    test("an absent, empty, negative, zero, or fractional value gives the default", () => {
        for (const raw of [undefined, "", "-5", "0", "1.5", "soon"]) expect(sandboxIdlePeriodMs("development", raw)).toBeUndefined();
    });

    test("unset channel (bun run dev) → development build", () => {
        expect(isDevelopmentBuild(undefined)).toBe(true);
    });
});

// The truth table behind devCommandsEnabled: dev commands register unless the baked channel is
// exactly "production" without the runtime override. We test the pure helper because the accessor's
// real inputs (bakedEnv.buildChannel, process.env.INFLEXA_DEV) are frozen at import.
describe("devCommandsActive", () => {
    test("production channel, no override → disabled", () => {
        expect(devCommandsActive("production", undefined)).toBe(false);
    });

    test("production channel, override on → enabled (the shipped-binary escape hatch)", () => {
        expect(devCommandsActive("production", "1")).toBe(true);
    });

    test("development channel, no override → enabled", () => {
        expect(devCommandsActive("development", undefined)).toBe(true);
    });

    test("development channel, override on → enabled", () => {
        expect(devCommandsActive("development", "1")).toBe(true);
    });

    test("unset channel (bun run dev), no override → enabled", () => {
        expect(devCommandsActive(undefined, undefined)).toBe(true);
    });

    test("unset channel, override on → enabled", () => {
        expect(devCommandsActive(undefined, "1")).toBe(true);
    });

    test('production channel, override present but not exactly "1" → disabled', () => {
        expect(devCommandsActive("production", "0")).toBe(false);
        expect(devCommandsActive("production", "")).toBe(false);
        expect(devCommandsActive("production", "true")).toBe(false);
    });
});

// The channel-aware stack identity. We test the pure helpers (not `env.*`) because `env` freezes its
// bakedEnv.buildChannel read at import and cannot be re-driven in a test process — the same reason
// isDevelopmentBuild is split out. Production values are pinned to their literals, the 2843x block; dev gets fixed
// siblings that must never collide with them.
describe("stackPorts", () => {
    test("production → the 2843x block: server 28431, postgres 28432, proxy 28433, searxng 28437 (scenario: Production paths are unchanged and the ports are the 2843x block)", () => {
        expect(stackPorts("production")).toEqual({ cliproxy: 28433, postgres: 28432, searxng: 28437, server: 28431 });
    });

    test("dev (unset or any non-production channel) → siblings proxy 8318 / postgres 8434 / searxng 28438 / server 8436", () => {
        expect(stackPorts(undefined)).toEqual({ cliproxy: 8318, postgres: 8434, searxng: 28438, server: 8436 });
        expect(stackPorts("development")).toEqual({ cliproxy: 8318, postgres: 8434, searxng: 28438, server: 8436 });
        expect(stackPorts("beta")).toEqual({ cliproxy: 8318, postgres: 8434, searxng: 28438, server: 8436 });
    });

    test("dev postgres port avoids 5433 (the harness testcontainer) and 5432 (system PG)", () => {
        expect(stackPorts(undefined).postgres).not.toBe(5433);
        expect(stackPorts(undefined).postgres).not.toBe(5432);
    });

    test("no host listener is shared between a dev and a prod runtime — the union of all ports is disjoint", () => {
        // When both channels run at once every host listener must be distinct — a single shared entry would
        // re-open a bind collision between a dev and an installed prod stack/runtime.
        const prod = Object.values(stackPorts("production"));
        const dev = Object.values(stackPorts("development"));
        expect(new Set([...prod, ...dev]).size).toBe(prod.length + dev.length);
    });

    test("the searxng ports sit outside the historical 831x/843x blocks and below the ephemeral ranges", () => {
        // A new service with no historical port: it must not crowd the 831x/84xx families (whose blocks the
        // channel rule allocates adjacently) and must stay clear of the OS ephemeral range (32768+).
        for (const channel of ["production", "development"] as const) {
            const port = stackPorts(channel).searxng;
            expect(port).toBeGreaterThan(8436);
            expect(port).toBeLessThan(32768);
        }
    });
});

// The variables of a dev stack. `stackSettings` takes its input as a parameter because `env` freezes at import. Each
// fixture value is distinct, so an assertion cannot pass when one field takes the value of another.
describe("stackSettings", () => {
    const DEV_DEFAULTS: StackSettings = {
        ports: { cliproxy: 8318, postgres: 8434, searxng: 28438, server: 8436 },
        name: "inflexa-dev",
        postgresPortFromEnv: false,
        error: null,
    };
    const PRODUCTION_SETTINGS: StackSettings = {
        ports: { cliproxy: 28433, postgres: 28432, searxng: 28437, server: 28431 },
        name: "inflexa",
        postgresPortFromEnv: false,
        error: null,
    };
    const PORT_VARS = [
        { variable: "INFLEXA_CLIPROXY_PORT", field: "cliproxy", value: "9418" },
        { variable: "INFLEXA_POSTGRES_PORT", field: "postgres", value: "9534" },
        { variable: "INFLEXA_SEARXNG_PORT", field: "searxng", value: "29538" },
        { variable: "INFLEXA_SERVER_PORT", field: "server", value: "9536" },
    ] as const;
    const ALL_VARS = ["INFLEXA_CLIPROXY_PORT", "INFLEXA_POSTGRES_PORT", "INFLEXA_SEARXNG_PORT", "INFLEXA_SERVER_PORT", "INFLEXA_STACK_NAME"];

    test("a dev build with no variable gives the dev defaults and no error (scenario: No variable leaves the dev defaults)", () => {
        expect(stackSettings("development", {})).toEqual(DEV_DEFAULTS);
        expect(stackSettings(undefined, {})).toEqual(DEV_DEFAULTS);
        expect(stackSettings("beta", {})).toEqual(DEV_DEFAULTS);
    });

    test("an empty variable counts as not set", () => {
        const vars = Object.fromEntries(ALL_VARS.map((name) => [name, ""]));
        expect(stackSettings("development", vars)).toEqual(DEV_DEFAULTS);
    });

    test("an undefined variable and a variable of another name have no effect", () => {
        expect(stackSettings("development", { INFLEXA_CLIPROXY_PORT: undefined, INFLEXA_UNRELATED: "9999" })).toEqual(DEV_DEFAULTS);
    });

    for (const { variable, field, value } of PORT_VARS) {
        test(`${variable} moves the ${field} port and no other field`, () => {
            const settings = stackSettings("development", { [variable]: value });
            expect(settings.ports).toEqual({ ...DEV_DEFAULTS.ports, [field]: Number(value) });
            expect(settings.name).toBe("inflexa-dev");
            expect(settings.error).toBeNull();
            expect(settings.postgresPortFromEnv).toBe(field === "postgres");
        });
    }

    test("INFLEXA_STACK_NAME moves the name and no port", () => {
        const settings = stackSettings("development", { INFLEXA_STACK_NAME: "inflexa-b" });
        expect(settings).toEqual({ ...DEV_DEFAULTS, name: "inflexa-b" });
    });

    test("the variables set the ports and the name together (scenario: The variables set the ports and the name)", () => {
        const settings = stackSettings("development", {
            INFLEXA_CLIPROXY_PORT: "9418",
            INFLEXA_POSTGRES_PORT: "9534",
            INFLEXA_SEARXNG_PORT: "29538",
            INFLEXA_SERVER_PORT: "9536",
            INFLEXA_STACK_NAME: "inflexa-b",
        });
        expect(settings).toEqual({
            ports: { cliproxy: 9418, postgres: 9534, searxng: 29538, server: 9536 },
            name: "inflexa-b",
            postgresPortFromEnv: true,
            error: null,
        });
    });

    test("a Postgres port equal to the default of the channel still counts as named by the variable", () => {
        expect(stackSettings("development", { INFLEXA_POSTGRES_PORT: "8434" })).toEqual({ ...DEV_DEFAULTS, postgresPortFromEnv: true });
    });

    test("the ends of the port range are valid, and the names of the permitted shape are valid", () => {
        expect(stackSettings("development", { INFLEXA_SERVER_PORT: "1" }).ports.server).toBe(1);
        expect(stackSettings("development", { INFLEXA_SERVER_PORT: "65535" }).ports.server).toBe(65535);
        expect(stackSettings("development", { INFLEXA_SERVER_PORT: "00080" }).ports.server).toBe(80);
        for (const name of ["a", "0", "9lives", "inflexa-b", "inflexa_b", "a-b_c-9"]) {
            expect(stackSettings("development", { INFLEXA_STACK_NAME: name })).toEqual({ ...DEV_DEFAULTS, name });
        }
    });

    test("a production build ignores a valid value of each variable (scenario: A production build ignores the variables) (scenario: A production build ignores the variable)", () => {
        const vars = {
            INFLEXA_CLIPROXY_PORT: "9418",
            INFLEXA_POSTGRES_PORT: "9534",
            INFLEXA_SEARXNG_PORT: "29538",
            INFLEXA_SERVER_PORT: "9536",
            INFLEXA_STACK_NAME: "inflexa-b",
        };
        expect(stackSettings("production", vars)).toEqual(PRODUCTION_SETTINGS);
    });

    test("a production build does not check the variables (scenario: A production build does not check the variables)", () => {
        const vars = {
            INFLEXA_CLIPROXY_PORT: "abc",
            INFLEXA_POSTGRES_PORT: "70000",
            INFLEXA_SEARXNG_PORT: "0",
            INFLEXA_SERVER_PORT: "-1",
            INFLEXA_STACK_NAME: "Bad Name",
        };
        expect(stackSettings("production", vars)).toEqual(PRODUCTION_SETTINGS);
    });

    const BAD_PORTS = ["abc", "0", "00", "65536", "70000", "-1", "+80", "1e3", "1.5", "0x50", " 80", "80 ", "8 0", "80\n", "99999999999999999999"];

    for (const { variable, field } of PORT_VARS) {
        test(`a bad ${variable} gives an error that names it, and the ${field} port keeps its default (scenario: A bad value stops the command)`, () => {
            for (const bad of BAD_PORTS) {
                const settings = stackSettings("development", { [variable]: bad });
                expect(settings.error).not.toBeNull();
                expect(settings.error).toContain(`${variable} is ${JSON.stringify(bad)}`);
                for (const other of ALL_VARS) {
                    if (other !== variable) expect(settings.error).not.toContain(other);
                }
                expect(settings.ports).toEqual(DEV_DEFAULTS.ports);
                expect(settings.name).toBe("inflexa-dev");
                expect(settings.postgresPortFromEnv).toBe(false);
            }
        });
    }

    test("a bad INFLEXA_STACK_NAME gives an error that names it, and the name keeps the default", () => {
        for (const bad of ["Bad Name", "UPPER", "-lead", "_lead", "has space", "a.b", "a/b", "inflexa-b\n", " inflexa-b"]) {
            const settings = stackSettings("development", { INFLEXA_STACK_NAME: bad });
            expect(settings.error).toContain(`INFLEXA_STACK_NAME is ${JSON.stringify(bad)}`);
            for (const other of ALL_VARS) {
                if (other !== "INFLEXA_STACK_NAME") expect(settings.error).not.toContain(other);
            }
            expect(settings.name).toBe("inflexa-dev");
            expect(settings.ports).toEqual(DEV_DEFAULTS.ports);
        }
    });

    test("the message of a bad value is exact, and tells the person what to do", () => {
        expect(stackSettings("development", { INFLEXA_SERVER_PORT: "abc" }).error).toBe(
            'INFLEXA_SERVER_PORT is "abc", which is not a port number from 1 to 65535. Set it to a valid value, or unset it.',
        );
        expect(stackSettings("development", { INFLEXA_STACK_NAME: "Bad Name" }).error).toBe(
            'INFLEXA_STACK_NAME is "Bad Name", which is not a compose project name (at most 64 lowercase letters, digits, `-`, and `_`, starting with a letter or a digit). Set it to a valid value, or unset it.',
        );
    });

    test("a name of 64 characters is valid, and a name of 65 characters is an error that shows the first 64 characters and the length", () => {
        const name64 = `inflexa-${"b".repeat(56)}`;
        expect(name64).toHaveLength(64);
        expect(stackSettings("development", { INFLEXA_STACK_NAME: name64 })).toEqual({ ...DEV_DEFAULTS, name: name64 });

        const settings = stackSettings("development", { INFLEXA_STACK_NAME: `${name64}c` });
        expect(settings.error).toBe(
            `INFLEXA_STACK_NAME is "${name64}" (65 characters), which is not a compose project name (at most 64 lowercase letters, digits, \`-\`, and \`_\`, starting with a letter or a digit). Set it to a valid value, or unset it.`,
        );
        expect(settings.name).toBe("inflexa-dev");
    });

    test("a bad value of 64 characters is shown whole, and a value of some megabytes is shown as its first 64 characters and its length", () => {
        const value64 = "x".repeat(64);
        expect(stackSettings("development", { INFLEXA_SERVER_PORT: value64 }).error).toBe(
            `INFLEXA_SERVER_PORT is "${value64}", which is not a port number from 1 to 65535. Set it to a valid value, or unset it.`,
        );

        const huge = "9".repeat(4 * 1024 * 1024);
        const error = stackSettings("development", { INFLEXA_SERVER_PORT: huge }).error ?? "";
        expect(error.length).toBeLessThan(300);
        expect(error).toBe(
            `INFLEXA_SERVER_PORT is "${"9".repeat(64)}" (4194304 characters), which is not a port number from 1 to 65535. Set it to a valid value, or unset it.`,
        );
    });

    test("a value with a control character is escaped in the message, never printed raw", () => {
        const value = "a\u001b[31m\nb";
        for (const variable of ["INFLEXA_SERVER_PORT", "INFLEXA_STACK_NAME"]) {
            const error = stackSettings("development", { [variable]: value }).error ?? "";
            expect(error).toContain(`${variable} is "a\\u001b[31m\\nb"`);
            expect(error.split("").some((char) => char < " " || char === "\u007f")).toBe(false);
        }
    });

    test("each character outside printable ASCII is written as a braced hex escape, and no raw character is left in the message", () => {
        const cases: ReadonlyArray<readonly [string, string, string]> = [
            ["DEL", "a\u007fb", String.raw`\u{7f}`],
            ["a C1 control (CSI)", "a\u009bb", String.raw`\u{9b}`],
            ["a bidi mark (right-to-left override)", "a\u202eb", String.raw`\u{202e}`],
            ["a non-ASCII digit", "a\u0663b", String.raw`\u{663}`],
            ["a non-ASCII letter", "a\u00e4b", String.raw`\u{e4}`],
            ["a character outside the BMP (one escape, not two surrogates)", "a\u{1f600}b", String.raw`\u{1f600}`],
        ];
        for (const [label, value, escape] of cases) {
            for (const variable of ["INFLEXA_SERVER_PORT", "INFLEXA_STACK_NAME"]) {
                const error = stackSettings("development", { [variable]: value }).error ?? "";
                expect(error, `${label} in ${variable}`).toContain(`${variable} is "a${escape}b", which is `);
                expect(
                    error.split("").every((char) => char >= " " && char <= "~"),
                    `${label} in ${variable}`,
                ).toBe(true);
            }
        }
    });

    test("INFLEXA_STACK_NAME=inflexa is refused as the name of the production stack, and the name keeps the default (scenario: A production value is refused)", () => {
        const settings = stackSettings("development", { INFLEXA_STACK_NAME: "inflexa" });
        expect(settings).toEqual({
            ...DEV_DEFAULTS,
            error: 'INFLEXA_STACK_NAME is "inflexa", which is the name of the production stack. Set it to a valid value, or unset it.',
        });
    });

    test("a name that only starts or ends with the production name is a dev name, not the production name", () => {
        for (const name of ["inflexa-dev", "inflexa0", "xinflexa", "inflexa_"]) {
            expect(stackSettings("development", { INFLEXA_STACK_NAME: name })).toEqual({ ...DEV_DEFAULTS, name });
        }
    });

    for (const { variable, field } of PORT_VARS) {
        test(`${variable} with each port of the production stack gives an error that names it, and the ${field} port keeps its default (scenario: A production value is refused)`, () => {
            for (const port of Object.values(PRODUCTION_SETTINGS.ports)) {
                const settings = stackSettings("development", { [variable]: String(port) });
                expect(settings, `${variable}=${port}`).toEqual({
                    ...DEV_DEFAULTS,
                    error: `${variable} is "${port}", which is a port of the production stack. Set it to a valid value, or unset it.`,
                });
            }
        });
    }

    test("a port next to a production port is a dev port, and a production port with leading zeros is still refused", () => {
        for (const port of [28430, 28434, 28436, 28438]) {
            expect(stackSettings("development", { INFLEXA_CLIPROXY_PORT: String(port) }).ports.cliproxy, String(port)).toBe(port);
        }
        expect(stackSettings("development", { INFLEXA_POSTGRES_PORT: "028432" }).error).toBe(
            'INFLEXA_POSTGRES_PORT is "028432", which is a port of the production stack. Set it to a valid value, or unset it.',
        );
    });

    test("a former production port is not a port of the production stack, thus a dev variable can take it", () => {
        for (const port of [8317, 8431, 8432]) {
            expect(stackSettings("development", { INFLEXA_CLIPROXY_PORT: String(port) }), String(port)).toEqual({
                ...DEV_DEFAULTS,
                ports: { ...DEV_DEFAULTS.ports, cliproxy: port },
            });
        }
    });

    test("a production build accepts nothing from the variables, and gives no error for a production value", () => {
        expect(stackSettings("production", { INFLEXA_STACK_NAME: "inflexa", INFLEXA_POSTGRES_PORT: "28432" })).toEqual(PRODUCTION_SETTINGS);
    });

    test("with more than one bad variable, the error names the first of them in the order of the ports, then the name", () => {
        const settings = stackSettings("development", { INFLEXA_STACK_NAME: "Bad Name", INFLEXA_SERVER_PORT: "abc", INFLEXA_POSTGRES_PORT: "70000" });
        expect(settings.error).toContain("INFLEXA_POSTGRES_PORT");
        expect(settings.postgresPortFromEnv).toBe(false);
    });

    test("a bad value beside a valid one does not move the field of the bad value", () => {
        const settings = stackSettings("development", { INFLEXA_POSTGRES_PORT: "70000", INFLEXA_CLIPROXY_PORT: "9418" });
        expect(settings.error).toContain("INFLEXA_POSTGRES_PORT");
        expect(settings.ports.postgres).toBe(8434);
        expect(settings.postgresPortFromEnv).toBe(false);
    });

    test("stackPorts stays the pure defaults of the channel, and the reserved Postgres ports are the default of each channel and the former production default 8432", () => {
        expect(stackPorts("development")).toEqual(DEV_DEFAULTS.ports);
        expect(stackPorts("production")).toEqual(PRODUCTION_SETTINGS.ports);
        expect(reservedPostgresPorts).toEqual([28432, 8434, 8432]);
        for (const port of [28432, 8434, 8432]) expect(isReservedPostgresPort(port), String(port)).toBe(true);
        for (const port of [28431, 28433, 8433, 8431, 5432]) expect(isReservedPostgresPort(port), String(port)).toBe(false);
    });
});

describe("stackPaths", () => {
    const root = "/data/inflexa";
    // The default root, which holds the files that find the one server whatever the root of a process.
    const fixed = "/home/u/.local/share/inflexa";

    test("production paths are byte-identical to their historical form", () => {
        expect(stackPaths(root, fixed, "production")).toEqual({
            cliproxyConfigPath: join(root, "cliproxy", "config.yaml"),
            cliproxyAuthDir: join(root, "cliproxy", "auth"),
            postgresDataDir: join(root, "postgres"),
            sourcesDir: join(root, "sources"),
            previewsDir: join(root, "previews"),
            searxngSettingsPath: join(root, "searxng", "settings.yml"),
            composeFilePath: join(root, "docker-compose.yml"),
            setupStatePath: join(root, "setup-state.json"),
            postgresPendingDir: join(root, "postgres-pending"),
            serverFilePath: join(fixed, "server.json"),
            serverLogPath: join(fixed, "logs", "server.log"),
            licenseRecordPath: join(root, "license.json"),
            guiDir: join(root, "gui"),
            dbPath: join(root, "agent.db"),
        });
    });

    test("dev paths are the sibling variants (cliproxy-dev/, postgres-dev/, sources-dev/, searxng-dev/, docker-compose.dev.yml, license.dev.json, gui-dev/, agent.dev.db)", () => {
        expect(stackPaths(root, fixed, undefined)).toEqual({
            cliproxyConfigPath: join(root, "cliproxy-dev", "config.yaml"),
            cliproxyAuthDir: join(root, "cliproxy-dev", "auth"),
            postgresDataDir: join(root, "postgres-dev"),
            sourcesDir: join(root, "sources-dev"),
            previewsDir: join(root, "previews-dev"),
            searxngSettingsPath: join(root, "searxng-dev", "settings.yml"),
            composeFilePath: join(root, "docker-compose.dev.yml"),
            setupStatePath: join(root, "setup-state.dev.json"),
            postgresPendingDir: join(root, "postgres-pending-dev"),
            serverFilePath: join(fixed, "server.dev.json"),
            serverLogPath: join(fixed, "logs", "server.dev.log"),
            licenseRecordPath: join(root, "license.dev.json"),
            guiDir: join(root, "gui-dev"),
            dbPath: join(root, "agent.dev.db"),
        });
    });

    test("no stack path is shared across channels — the whole mount/compose surface is disjoint", () => {
        const prod = Object.values(stackPaths(root, fixed, "production"));
        const dev = Object.values(stackPaths(root, fixed, "development"));
        // Every prod path is absent from the dev set (and vice versa), and each path of the union is distinct:
        // a single shared entry would re-open a collision (shared PGDATA, one build rewriting the other's
        // compose file, a dev failure that redirects the wizard of an installed binary, or — worst — a
        // shared proxy credential dir the OAuth rotation would corrupt).
        for (const p of prod) expect(dev).not.toContain(p);
        expect(new Set([...prod, ...dev]).size).toBe(prod.length + dev.length);
    });
});

// The truth table behind env.ts's import-time data-loss guard. The guard itself runs during module
// evaluation — by the time this file executes it has already decided — so only the pure helper is
// reachable from a test. That this very suite imports env.ts without exploding is the guard's happy
// path: cli/bunfig.toml's preload stamped the marker before any test module loaded.
describe("isUnsandboxedTestRun", () => {
    test("bun test with no sandbox marker → refuse", () => {
        expect(isUnsandboxedTestRun("test", undefined)).toBe(true);
    });

    test("bun test with the preload's marker → allow", () => {
        expect(isUnsandboxedTestRun("test", "/tmp/inflexa-test-AbC123")).toBe(false);
    });

    test("an empty marker is not a marker (an env var set to the empty string)", () => {
        expect(isUnsandboxedTestRun("test", "")).toBe(true);
    });

    test("a built binary bakes NODE_ENV to its channel, never test → allow", () => {
        expect(isUnsandboxedTestRun("production", undefined)).toBe(false);
        expect(isUnsandboxedTestRun("development", undefined)).toBe(false);
    });

    test("bun run dev leaves NODE_ENV unset → allow", () => {
        expect(isUnsandboxedTestRun(undefined, undefined)).toBe(false);
    });
});

// The direct-connection secret channel is resolved on demand (never an eager `env` field) by
// resolveModelApiKey, parameterized by the connection's provider. Because it reads process.env at call
// time (not import), the precedence is directly testable here by driving the three variables.
describe("resolveModelApiKey — direct-connection key precedence (env only)", () => {
    const KEYS = ["INFLEXA_MODEL_API_KEY", "ANTHROPIC_API_KEY", "OPENAI_API_KEY"] as const;
    let restoreEnv = (): void => undefined;

    beforeEach(() => {
        // Isolate from the developer's real environment: snapshot then clear all three before each case.
        restoreEnv = clearEnvVars(process.env, KEYS);
    });
    afterEach(() => {
        restoreEnv();
    });

    test("the explicit INFLEXA_MODEL_API_KEY override wins over the provider variable", () => {
        process.env.INFLEXA_MODEL_API_KEY = "sk-override";
        process.env.ANTHROPIC_API_KEY = "sk-ant";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBe("sk-override");
    });

    test("provider anthropic falls back to ANTHROPIC_API_KEY when the override is unset", () => {
        process.env.ANTHROPIC_API_KEY = "sk-ant";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBe("sk-ant");
    });

    test("every other provider falls back to OPENAI_API_KEY (the openai-compatible long tail)", () => {
        process.env.OPENAI_API_KEY = "sk-openai";
        expect(resolveModelApiKey("openai")._unsafeUnwrap()).toBe("sk-openai");
        expect(resolveModelApiKey("deepseek")._unsafeUnwrap()).toBe("sk-openai");
    });

    test("anthropic ignores OPENAI_API_KEY", () => {
        process.env.OPENAI_API_KEY = "sk-openai";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBeUndefined();
    });

    test("a non-anthropic provider ignores ANTHROPIC_API_KEY", () => {
        process.env.ANTHROPIC_API_KEY = "sk-ant";
        expect(resolveModelApiKey("openai")._unsafeUnwrap()).toBeUndefined();
    });

    test("nothing set → undefined", () => {
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBeUndefined();
        expect(resolveModelApiKey("openai")._unsafeUnwrap()).toBeUndefined();
    });

    test.each([
        ["a line break inside", "sk-ant\n0123"],
        ["a space inside", "sk-ant 0123"],
        ["a character past U+00FF", "sk-ant\u01000123"],
        ["a letter outside ASCII", "sk-ant\u00e90123"],
        ["only white space", " \t "],
    ])("a key with %s is refused with the name of its variable and no text of the key", (_name, key) => {
        process.env.ANTHROPIC_API_KEY = key;
        const resolved = resolveModelApiKey("anthropic");
        expect(JSON.stringify(resolved)).not.toContain("sk-ant");
        expect(resolved._unsafeUnwrapErr()).toEqual({ type: "model_api_key_not_header_safe", var: "ANTHROPIC_API_KEY" });
    });

    test("an override that a header cannot carry is refused, and the provider variable does not take its place", () => {
        process.env.INFLEXA_MODEL_API_KEY = "sk-over\nride";
        process.env.ANTHROPIC_API_KEY = "sk-ant";
        const resolved = resolveModelApiKey("anthropic");
        expect(JSON.stringify(resolved)).not.toContain("sk-over");
        expect(resolved._unsafeUnwrapErr()).toEqual({ type: "model_api_key_not_header_safe", var: "INFLEXA_MODEL_API_KEY" });
    });

    test("the white space at the ends of a key is removed, as a header does", () => {
        process.env.ANTHROPIC_API_KEY = "  sk-ant\r\n";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBe("sk-ant");
    });

    test("an empty variable counts as unset: an empty override falls back to the provider variable", () => {
        process.env.INFLEXA_MODEL_API_KEY = "";
        process.env.ANTHROPIC_API_KEY = "sk-ant";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBe("sk-ant");
        process.env.ANTHROPIC_API_KEY = "";
        expect(resolveModelApiKey("anthropic")._unsafeUnwrap()).toBeUndefined();
    });
});

describe("providerApiKeyVar", () => {
    test("anthropic → ANTHROPIC_API_KEY; every other provider → OPENAI_API_KEY", () => {
        expect(providerApiKeyVar("anthropic")).toBe("ANTHROPIC_API_KEY");
        expect(providerApiKeyVar("openai")).toBe("OPENAI_API_KEY");
        expect(providerApiKeyVar("deepseek")).toBe("OPENAI_API_KEY");
    });
});

// The one-time setup detection: reports presence + raw base URLs, deliberately WITHOUT the key value
// (setup copies only the non-secret fields; the key stays an environment read via resolveModelApiKey).
describe("detectProviderEnv", () => {
    const KEYS = ["ANTHROPIC_API_KEY", "ANTHROPIC_BASE_URL", "OPENAI_API_KEY", "OPENAI_BASE_URL"] as const;
    let restoreEnv = (): void => undefined;

    beforeEach(() => {
        restoreEnv = clearEnvVars(process.env, KEYS);
    });
    afterEach(() => {
        restoreEnv();
    });

    test("reports whether each API key is set — never its value — plus the raw base URLs", () => {
        process.env.ANTHROPIC_API_KEY = "sk-ant-secret";
        process.env.ANTHROPIC_BASE_URL = "https://api.anthropic.com";
        const snap = detectProviderEnv();
        expect(snap).toEqual({
            anthropicApiKeySet: true,
            anthropicBaseURL: "https://api.anthropic.com",
            openaiApiKeySet: false,
            openaiBaseURL: undefined,
        });
        // The snapshot must never carry the key value.
        expect(JSON.stringify(snap)).not.toContain("sk-ant-secret");
    });

    test("an empty *_BASE_URL is treated as unset (undefined)", () => {
        process.env.OPENAI_API_KEY = "sk-openai";
        process.env.OPENAI_BASE_URL = "";
        const snap = detectProviderEnv();
        expect(snap.openaiApiKeySet).toBe(true);
        expect(snap.openaiBaseURL).toBeUndefined();
    });
});

describe("model-connection env documentation", () => {
    test("modelConnectionEnvDoc names INFLEXA_MODEL_API_KEY and the provider-conventional fallback vars", () => {
        const names = modelConnectionEnvDoc.map((d) => d.name);
        expect(names).toContain("INFLEXA_MODEL_API_KEY");
        expect(names.some((n) => n.includes("ANTHROPIC_API_KEY") && n.includes("OPENAI_API_KEY"))).toBe(true);
    });

    test("the secret is no longer an env field, so envDoc carries no modelApiKey entry", () => {
        expect(Object.keys(envDoc)).not.toContain("modelApiKey");
    });
});

// The api-key embedding secret's ONE channel: no flag, no answers-file key. Like resolveModelApiKey it is
// a CALL-TIME read (never a frozen `env` field), so the contract is directly testable by driving the
// variable — including the empty-string case, which must count as unset so an exported-but-blank variable
// fails setup's upfront check instead of persisting an empty key to config.json.
describe("resolveEmbeddingApiKey", () => {
    const saved = process.env[EMBEDDING_API_KEY_VAR];
    afterEach(() => {
        if (saved === undefined) unsetEnvVar(process.env, EMBEDDING_API_KEY_VAR);
        else process.env[EMBEDDING_API_KEY_VAR] = saved;
    });

    test("reads the live value at call time", () => {
        process.env[EMBEDDING_API_KEY_VAR] = "sk-embed";
        expect(resolveEmbeddingApiKey()).toBe("sk-embed");
    });

    test("unset and empty both resolve to undefined", () => {
        unsetEnvVar(process.env, EMBEDDING_API_KEY_VAR);
        expect(resolveEmbeddingApiKey()).toBeUndefined();
        process.env[EMBEDDING_API_KEY_VAR] = "";
        expect(resolveEmbeddingApiKey()).toBeUndefined();
    });

    test("the variable is documented for --help in its own list, never as an envDoc field", () => {
        // envDoc is key-locked to `env`'s fields; an on-demand secret has no field, so it rides a separate
        // list that src/cli/index.ts renders among the other var rows.
        expect(embeddingEnvDoc.map((d) => d.name)).toEqual([EMBEDDING_API_KEY_VAR]);
        expect(Object.keys(envDoc)).not.toContain("embeddingApiKey");
        expect(modelConnectionEnvDoc.map((d) => d.name)).not.toContain(EMBEDDING_API_KEY_VAR);
    });
});

describe("anthropicAuthTokenSet", () => {
    const saved = process.env.ANTHROPIC_AUTH_TOKEN;
    afterEach(() => {
        if (saved === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
        else process.env.ANTHROPIC_AUTH_TOKEN = saved;
    });
    test("reports presence of ANTHROPIC_AUTH_TOKEN without exposing its value", () => {
        delete process.env.ANTHROPIC_AUTH_TOKEN;
        expect(anthropicAuthTokenSet()).toBe(false);
        process.env.ANTHROPIC_AUTH_TOKEN = "sk-ant-oat-secret";
        expect(anthropicAuthTokenSet()).toBe(true);
    });
});

describe("reference-data paths", () => {});

const resolvedPathsSchema = z.object({
    env: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])),
    dataRoot: z.object({ path: z.string(), source: z.string(), defaultPath: z.string(), error: z.string().nullable() }),
});

describe("the base folders of the data and the configuration", () => {
    type ResolvedPaths = {
        env: Record<string, string | number | boolean>;
        dataRoot: { path: string; source: string; defaultPath: string; error: string | null };
        home: string;
    };

    // env.ts reads the variables and the config file at import, thus a child process imports it with the inputs under test.
    function resolvedPaths(vars: Record<string, string>, configText?: string): ResolvedPaths {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-env-")));
        try {
            if (configText !== undefined) {
                mkdirSync(join(home, ".config", "inflexa"), { recursive: true });
                writeFileSync(join(home, ".config", "inflexa", "config.json"), configText);
            }
            // The running binary, not `bun` from PATH: a shim on PATH can read HOME, which this child replaces.
            const run = Bun.spawnSync(
                [
                    process.execPath,
                    "-e",
                    `const { env, dataRoot } = await import(${JSON.stringify(join(import.meta.dir, "..", "env.ts"))}); console.log(JSON.stringify({ env, dataRoot }));`,
                ],
                {
                    cwd: home,
                    env: { PATH: process.env.PATH ?? "", HOME: home, NODE_ENV: "test", INFLEXA_TEST_SANDBOX: home, ...vars },
                },
            );
            expect(run.exitCode).toBe(0);
            return { ...parsedJson(run.stdout.toString(), resolvedPathsSchema), home };
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    }

    /** Each `env` path that lives in the data root: the documented data paths and the root itself. */
    function dataPaths(paths: ResolvedPaths): string[] {
        const documented = keysOf(envDoc).filter((key) => {
            const doc = envDoc[key];
            return doc.kind === "path" && doc.baseVar === "INFLEXA_DATA_DIR";
        });
        const keys: string[] = [...documented, "dataDir"];
        return keys.map((key) => String(paths.env[key]));
    }

    test.skipIf(process.platform === "win32")("a relative XDG_DATA_HOME or XDG_CONFIG_HOME is ignored, as the XDG Base Directory specification says", () => {
        const paths = resolvedPaths({ XDG_DATA_HOME: "relative/data", XDG_CONFIG_HOME: "relative/config" });
        expect(paths.env.dataDir).toBe(join(paths.home, ".local", "share", "inflexa"));
        expect(paths.env.configPath).toBe(join(paths.home, ".config", "inflexa", "config.json"));
    });

    test.skipIf(process.platform === "win32")("an absolute XDG_DATA_HOME and XDG_CONFIG_HOME are the base folders", () => {
        const paths = resolvedPaths({ XDG_DATA_HOME: "/srv/data", XDG_CONFIG_HOME: "/srv/config" });
        expect(paths.env.dataDir).toBe("/srv/data/inflexa");
        expect(paths.env.configPath).toBe("/srv/config/inflexa/config.json");
        expect(paths.dataRoot).toEqual({ path: "/srv/data/inflexa", source: "default", defaultPath: "/srv/data/inflexa", error: null });
    });

    test.skipIf(process.platform === "win32")("INFLEXA_DATA_DIR moves each data path, and the config stays under the config home", () => {
        const paths = resolvedPaths({ INFLEXA_DATA_DIR: "/scratch/u/inflexa" });
        expect(paths.dataRoot.source).toBe("env");
        expect(paths.env.dbPath).toBe("/scratch/u/inflexa/agent.dev.db");
        expect(paths.env.postgresDataDir).toBe("/scratch/u/inflexa/postgres-dev");
        for (const path of dataPaths(paths)) expect(path.startsWith("/scratch/u/inflexa")).toBe(true);
        expect(paths.env.configPath).toBe(join(paths.home, ".config", "inflexa", "config.json"));
        expect(paths.env.authPath).toBe(join(paths.home, ".config", "inflexa", "auth.json"));
    });

    test.skipIf(process.platform === "win32")(
        "the discovery file, the server log, and the locks stay in the default root, so each client finds the one server",
        () => {
            const paths = resolvedPaths({ INFLEXA_DATA_DIR: "/scratch/u/inflexa" });
            const fixed = join(paths.home, ".local", "share", "inflexa");
            expect(paths.env.serverFilePath).toBe(join(fixed, "server.dev.json"));
            expect(paths.env.serverLogPath).toBe(join(fixed, "logs", "server.dev.log"));
            expect(paths.env.locksDir).toBe(join(fixed, "locks"));
        },
    );

    test.skipIf(process.platform === "win32")("the dataDir key of the config file moves each data path", () => {
        const paths = resolvedPaths({}, JSON.stringify({ telemetry: false, dataDir: "/data/u/inflexa" }));
        expect(paths.dataRoot.source).toBe("config");
        for (const path of dataPaths(paths)) expect(path.startsWith("/data/u/inflexa")).toBe(true);
    });

    test.skipIf(process.platform === "win32")("INFLEXA_DATA_DIR wins over the config file", () => {
        const paths = resolvedPaths({ INFLEXA_DATA_DIR: "/scratch/u/inflexa" }, JSON.stringify({ dataDir: "/data/u/inflexa" }));
        expect(paths.dataRoot.path).toBe("/scratch/u/inflexa");
        expect(paths.dataRoot.source).toBe("env");
    });

    test.skipIf(process.platform === "win32")("a config file that is not JSON names no root, and the import does not fail", () => {
        const paths = resolvedPaths({}, "{ not json");
        expect(paths.dataRoot.source).toBe("default");
        expect(paths.env.dataDir).toBe(join(paths.home, ".local", "share", "inflexa"));
    });
});

describe("resolveDataRoot", () => {
    const defaultPath = "/home/u/.local/share/inflexa";
    const base = {
        envValue: undefined,
        configValue: undefined,
        defaultPath,
        home: "/home/u",
        platform: "linux",
        configPath: "/home/u/.config/inflexa/config.json",
    } as const;

    test("the variable wins over the config value, and the config value wins over the default", () => {
        expect(resolveDataRoot({ ...base, envValue: "/a", configValue: "/b" })).toEqual({ path: "/a", source: "env", defaultPath, error: null });
        expect(resolveDataRoot({ ...base, configValue: "/b" })).toEqual({ path: "/b", source: "config", defaultPath, error: null });
        expect(resolveDataRoot(base)).toEqual({ path: defaultPath, source: "default", defaultPath, error: null });
    });

    test("an empty value counts as unset", () => {
        expect(resolveDataRoot({ ...base, envValue: "", configValue: "" })).toEqual({ path: defaultPath, source: "default", defaultPath, error: null });
    });

    test("a leading ~ is the home folder", () => {
        expect(resolveDataRoot({ ...base, configValue: "~/inflexa" }).path).toBe("/home/u/inflexa");
        expect(resolveDataRoot({ ...base, envValue: "~" }).path).toBe("/home/u");
    });

    test("a relative value is an error that names the variable or the key, and the next source does not decide", () => {
        expect(resolveDataRoot({ ...base, envValue: "scratch/inflexa", configValue: "/b" })).toEqual({
            path: defaultPath,
            source: "env",
            defaultPath,
            error: 'INFLEXA_DATA_DIR is "scratch/inflexa", which is not an absolute path. Set it to an absolute path, for example /scratch/$USER/inflexa, or unset it.',
        });
        expect(resolveDataRoot({ ...base, configValue: "~other/inflexa" }).error).toBe(
            'The "dataDir" key of /home/u/.config/inflexa/config.json is "~other/inflexa", which is not an absolute path. Set it to an absolute path, for example /scratch/$USER/inflexa, or remove the key.',
        );
    });

    test("Windows refuses a custom root, because the Postgres data is in a named volume and not in the root", () => {
        const root = resolveDataRoot({ ...base, platform: "win32", envValue: "D:\\inflexa", defaultPath: "C:\\Users\\u\\AppData\\Local\\inflexa" });
        expect(root.error).toStartWith("Windows does not support a custom data root: the container engine keeps the Postgres data in a named volume");
        expect(resolveDataRoot({ ...base, platform: "win32" }).error).toBeNull();
    });
});

describe("the file pool of a server", () => {
    test("the size is 64 at the least, and 4 threads for each core above that", () => {
        expect(serverFsPoolSize(2)).toBe(64);
        expect(serverFsPoolSize(32)).toBe(128);
    });

    test("the server environment keeps a value of the base, and sets the size when the base has none", () => {
        expect(serverChildEnv({ PATH: "/bin", [fsPoolVar]: "8" })).toEqual({ PATH: "/bin", [fsPoolVar]: "8" });
        expect(serverChildEnv({ PATH: "/bin" })).toEqual({ PATH: "/bin", [fsPoolVar]: String(serverFsPoolSize(availableParallelism())) });
    });

    test("the walk environment holds no pool size, also when the base holds one", () => {
        const walk = walkChildEnv({ PATH: "/bin", [fsPoolVar]: "128", GOMAXPROCS: "128" });
        expect(walk).not.toHaveProperty(fsPoolVar);
        expect(walk).not.toHaveProperty("GOMAXPROCS");
        expect(walk.PATH).toBe("/bin");
    });

    // The child holds more opens on a FIFO with no writer than the default pool has threads, and fewer than the
    // pool of the server. Each such open blocks its thread in the kernel, the same as a call on a hung mount.
    const holdOpens = `
        const { spawnSync } = require("node:child_process");
        const { open, readdir } = require("node:fs/promises");
        const { mkdtempSync, rmSync } = require("node:fs");
        const { availableParallelism, tmpdir } = require("node:os");
        const { join } = require("node:path");
        const dir = mkdtempSync(join(tmpdir(), "inflexa-pool-"));
        const fifo = join(dir, "hung");
        spawnSync("mkfifo", [fifo]);
        const count = Math.max(16, 2 * availableParallelism());
        for (let i = 0; i < count; i++) void open(fifo, "r").catch(() => undefined);
        await Bun.sleep(300);
        const answer = await Promise.race([readdir(dir).then(() => "ok"), Bun.sleep(2000).then(() => "BLOCKED")]);
        console.log(answer);
        rmSync(dir, { recursive: true, force: true });
        process.exit(0);
    `;

    // The environment of the runner, without a pool size: a size that the runner sets would decide each result.
    function unsizedEnv(): Record<string, string | undefined> {
        return Object.fromEntries(Object.entries(Bun.env).filter(([name]) => name !== fsPoolVar && name !== "GOMAXPROCS"));
    }

    async function readFolderUnderHungOpens(childEnv: Record<string, string | undefined>): Promise<string> {
        const child = Bun.spawn({ cmd: [process.execPath, "-e", holdOpens], env: childEnv, stdin: "ignore", stdout: "pipe", stderr: "ignore" });
        try {
            const out = new Response(child.stdout).text();
            const answer = await Promise.race([out, Bun.sleep(10_000).then(() => "TIMEOUT")]);
            return answer.trim();
        } finally {
            // A child that hangs would keep its FIFO in the temp folder after the test.
            child.kill(9);
        }
    }

    test.skipIf(process.platform === "win32")("a process with the pool of the server reads a folder while hung opens hold threads", async () => {
        expect(await readFolderUnderHungOpens(serverChildEnv(unsizedEnv()))).toBe("ok");
    });

    test.skipIf(process.platform === "win32")("a process with the default pool blocks there, thus the proof can fail", async () => {
        expect(await readFolderUnderHungOpens(unsizedEnv())).toBe("BLOCKED");
    });
});

describe("terminalText", () => {
    test("removes the characters that a project name removes, and keeps each other one, the line break, and the tab", () => {
        const breaks = ["\r", "\u2028", "\u2029"];
        for (let code = 0; code <= 0xffff; code++) {
            const char = String.fromCharCode(code);
            const expected = char === "\n" || char === "\t" ? char : breaks.includes(char) ? "\n" : isRemovedCodePoint(code) ? "" : char;
            if (terminalText(char) !== expected) throw new Error(`U+${code.toString(16)} gives ${JSON.stringify(terminalText(char))}`);
        }
    });

    test("a carriage return before a line break makes no second line", () => {
        expect(terminalText("a\r\nb\rc\r\r\nd")).toBe("a\nb\nc\n\nd");
    });
});

describe("visibleText", () => {
    test("removes each character that a terminal acts on or does not show", () => {
        const cases: ReadonlyArray<readonly [string, string, string]> = [
            ["an escape sequence (ESC [ 2 J)", "a\u001b[2Jb", "a[2Jb"],
            ["a C1 control (CSI)", "a\u009bb", "ab"],
            ["DEL", "a\u007fb", "ab"],
            ["a line break and a tab", "a\n\tb", "ab"],
            ["a bidi mark (right-to-left override)", "a\u202eb", "ab"],
            ["a zero-width space", "a\u200bb", "ab"],
            ["a line separator", "a\u2028b", "ab"],
            ["a paragraph separator", "a\u2029b", "ab"],
        ];
        for (const [label, text, shown] of cases) expect(visibleText(text), label).toBe(shown);
    });

    test("keeps each other character, thus a letter, an em dash, and an emoji show as they are", () => {
        expect(visibleText("caf\u00e9 \u2014 \u{1f600}")).toBe("café — 😀");
    });

    test("keeps printable ASCII as it is, with no quotes and no JSON escapes", () => {
        const text = String.raw`{"error": {"type": "not_found_error", "path": "C:\models"}} ~`;
        expect(visibleText(text)).toBe(text);
    });

    test("joins a token that an invisible character divides", () => {
        expect(visibleText("key sk-test-\u0000123\u200b456 end").replaceAll("sk-test-123456", "<the credential>")).toBe("key <the credential> end");
    });
});
