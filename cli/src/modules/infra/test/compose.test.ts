import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { ok, err } from "neverthrow";
import { z } from "zod";

import * as compose from "../compose.ts";
import {
    POSTGRES_CONTAINER_NAME,
    PROXY_IMAGE,
    SEARXNG_CONTAINER_NAME,
    SEARXNG_IMAGE,
    POSTGRES_VOLUME_NAME,
    PROXY_CONTAINER_NAME,
    composeMissingMessage,
    ensureMountSources,
    generateComposeFile,
    mountManifest,
    postgresDataLocation,
    removePostgresVolume,
    writeComposeFile,
    type ComposeHost,
    type ConnectionMode,
} from "../compose.ts";
import { up } from "../lifecycle.ts";
import { ensurePostgresReady } from "../postgres.ts";
import { DEFAULT_IMAGE } from "../postgres_types.ts";
import * as config from "../../../lib/config.ts";
import { resolveConnectionMode, resolvePostgresAddress } from "../../../lib/config.ts";
import * as container from "../../../lib/container.ts";
import { runtimes, type EnginePullOutcome, type EnginePullProgress } from "../../../lib/container.ts";
import { env } from "../../../lib/env.ts";
import { ASCII_DIGITS, ASCII_LOWERCASE, ASCII_UPPERCASE, consistsOf, isAsciiDigits } from "../../../lib/text.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { isLowerHex } from "../../../test_support/text_shapes.ts";
import type { BootPullProgress } from "../../../api/server.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { until } from "../../../test_support/until.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { DEFAULT_STACK_VARS } from "../../../test_support/own_stack.ts";
import { runStackChild, srcPath } from "../../../test_support/stack_child.ts";
import { describeCause } from "../../../lib/cause.ts";
import { present } from "../../../lib/present.ts";

/**
 * True for a character that a YAML reader of compose folds or refuses when it is raw in a double-quoted scalar: a C0 or
 * C1 control character, DEL, the line separator, the paragraph separator, U+FFFE, or U+FFFF.
 */
function isUnsafeRaw(ch: string): boolean {
    const code = ch.charCodeAt(0);
    return code < 0x20 || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029 || code === 0xfffe || code === 0xffff;
}

function codePointName(ch: string): string {
    return `U+${ch.charCodeAt(0).toString(16).toUpperCase().padStart(4, "0")}`;
}

/** Each raw character of `yaml` that {@link isUnsafeRaw} names, but the LF that ends a line, as `U+XXXX`. */
function rawControls(yaml: string): string[] {
    const found: string[] = [];
    for (let at = 0; at < yaml.length; at++) {
        if (isUnsafeRaw(yaml.charAt(at)) && yaml.charAt(at) !== "\n") found.push(codePointName(yaml.charAt(at)));
    }
    return found;
}

/** `text` with each character that {@link isUnsafeRaw} names as `<U+XXXX>`, thus the diff of a failed assertion shows it. */
function visible(text: string): string {
    let out = "";
    for (let at = 0; at < text.length; at++) {
        const ch = text.charAt(at);
        out += isUnsafeRaw(ch) ? `<${codePointName(ch)}>` : ch;
    }
    return out;
}

/** The text between the quotation marks of `key` of the Postgres environment in `yaml`, as the file holds it. */
function postgresScalar(yaml: string, key: "POSTGRES_DB" | "POSTGRES_USER" | "POSTGRES_PASSWORD"): string {
    const prefix = `      ${key}: "`;
    const line = present(
        yaml.split("\n").find((l) => l.startsWith(prefix)),
        `the ${key} line`,
    );
    return line.slice(prefix.length, -1);
}

/** Undoes the escapes that a host path of these tests holds (`\\`, `\"`, and the `$$` of compose) in one left-to-right pass. */
function unescapePath(text: string): string {
    let out = "";
    for (let at = 0; at < text.length; at++) {
        const ch = text.charAt(at);
        const next = text.charAt(at + 1);
        if ((ch === "\\" && (next === '"' || next === "\\")) || (ch === "$" && next === "$")) {
            out += next;
            at++;
        } else {
            out += ch;
        }
    }
    return out;
}

/** True for a drive letter, a colon, and a backslash at the start: `C:\`. */
function isWindowsDrivePath(path: string): boolean {
    return consistsOf(path.charAt(0), ASCII_LOWERCASE + ASCII_UPPERCASE) && path.slice(1, 3) === ":\\";
}

/** True when `yaml` holds a backslash and `U` with no backslash before the backslash: `\U` that no escape pairs. */
function hasLoneBackslashU(yaml: string): boolean {
    for (let at = yaml.indexOf("\\U"); at !== -1; at = yaml.indexOf("\\U", at + 1)) {
        if (at > 0 && yaml.charAt(at - 1) !== "\\") return true;
    }
    return false;
}

/** True for `<yyyy>.<mm>.<dd>-<hex>@sha256:<64 hex>`: a dated tag with a digest, never a floating tag. */
function isDatedDigestPin(reference: string): boolean {
    const [tag, digest, ...afterDigest] = reference.split("@sha256:");
    if (tag === undefined || digest === undefined || afterDigest.length > 0) return false;
    const [date, build, ...afterBuild] = tag.split("-");
    if (date === undefined || build === undefined || afterBuild.length > 0) return false;
    const parts = date.split(".");
    const [year, month, day] = parts;
    const isDate = parts.length === 3 && year?.length === 4 && month?.length === 2 && day?.length === 2 && parts.every(isAsciiDigits);
    return isDate && consistsOf(build, `${ASCII_DIGITS}abcdef`) && isLowerHex(digest, 64);
}

/**
 * Every absolute host path bound as a volume in a generated compose file, read back with {@link unescapePath}. A
 * volume scalar is `"<host>:<container>"`. The container path is absolute and holds no `:`, so the LAST `:/` splits
 * the two — a drive letter (`C:\`) never matches it, and a port mapping (`127.0.0.1:8432:5432`) has none. The scalar
 * is matched up to the last `"` of the line, because an escaped quotation mark can sit inside it. A named volume's
 * source is a bare name, not an absolute path, so the final filter drops it: a named volume is not a bind mount.
 */
function bindMountHosts(yaml: string): string[] {
    const hosts: string[] = [];
    for (const line of yaml.split("\n")) {
        const item = line.trim();
        if (!item.startsWith("-")) continue;
        const quoted = item.slice(1).trim();
        if (quoted.length < 2 || !quoted.startsWith('"') || !quoted.endsWith('"')) continue;
        const value = quoted.slice(1, -1);
        const split = value.lastIndexOf(":/");
        if (split === -1) continue;
        const host = unescapePath(value.slice(0, split));
        if (host.startsWith("/") || isWindowsDrivePath(host)) hosts.push(host);
    }
    return hosts;
}

// No maintainer has a Windows host, so every Windows branch is proven through the ComposeHost seam. The
// paths are the shape `%LOCALAPPDATA%\inflexa\…` takes — the shape issue #560 was reported with.
const windowsHost: ComposeHost = {
    platform: "win32",
    cliproxyConfigPath: String.raw`C:\Users\dana\AppData\Local\inflexa\cliproxy\config.yaml`,
    cliproxyAuthDir: String.raw`C:\Users\dana\AppData\Local\inflexa\cliproxy\auth`,
    postgresDataDir: String.raw`C:\Users\dana\AppData\Local\inflexa\postgres`,
    searxngSettingsPath: String.raw`C:\Users\dana\AppData\Local\inflexa\searxng\settings.yml`,
};

// A quotation mark is legal in a POSIX path (and illegal in a Windows one), so the `"` escape is proven
// on a linux host.
const quotedPosixHost: ComposeHost = {
    platform: "linux",
    cliproxyConfigPath: '/home/da"na/.local/share/inflexa/cliproxy/config.yaml',
    cliproxyAuthDir: '/home/da"na/.local/share/inflexa/cliproxy/auth',
    postgresDataDir: '/home/da"na/.local/share/inflexa/postgres',
    searxngSettingsPath: '/home/da"na/.local/share/inflexa/searxng/settings.yml',
};

describe("host paths in the compose file", () => {
    test("a Windows path has every backslash doubled, and reads back as the exact path", () => {
        const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy", windowsHost);
        expect(yaml).toContain(String.raw`- "C:\\Users\\dana\\AppData\\Local\\inflexa\\cliproxy\\config.yaml:/CLIProxyAPI/config.yaml"`);
        expect(yaml).toContain(String.raw`- "C:\\Users\\dana\\AppData\\Local\\inflexa\\cliproxy\\auth:/root/.cli-proxy-api"`);
        expect(yaml).toContain(String.raw`- "C:\\Users\\dana\\AppData\\Local\\inflexa\\searxng\\settings.yml:/etc/searxng/settings.yml:ro"`);
        // No raw single backslash survives: `\U` is the escape that made the compose tool reject the file.
        expect(hasLoneBackslashU(yaml)).toBe(false);
        expect(bindMountHosts(yaml)).toEqual([windowsHost.cliproxyConfigPath, windowsHost.cliproxyAuthDir, windowsHost.searxngSettingsPath]);
    });

    test("a quotation mark in a path is escaped, and reads back as the exact path", () => {
        const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy", quotedPosixHost);
        expect(yaml).toContain(String.raw`- "/home/da\"na/.local/share/inflexa/postgres:/var/lib/postgresql"`);
        expect(yaml).toContain(String.raw`- "/home/da\"na/.local/share/inflexa/searxng/settings.yml:/etc/searxng/settings.yml:ro"`);
        expect(bindMountHosts(yaml)).toEqual([
            quotedPosixHost.cliproxyConfigPath,
            quotedPosixHost.cliproxyAuthDir,
            quotedPosixHost.postgresDataDir,
            quotedPosixHost.searxngSettingsPath,
        ]);
    });

    test("a path with no backslash and no quotation mark is written as it is", () => {
        const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy");
        expect(yaml).toContain(`      - "${env.cliproxyConfigPath}:/CLIProxyAPI/config.yaml"\n`);
        expect(yaml).toContain(`      - "${env.cliproxyAuthDir}:/root/.cli-proxy-api"\n`);
        expect(yaml).toContain(`      - "${env.postgresDataDir}:/var/lib/postgresql"\n`);
        expect(yaml).toContain(`      - "${env.searxngSettingsPath}:/etc/searxng/settings.yml:ro"\n`);
    });
});

describe("the escape of a value in the compose file", () => {
    function withPassword(password: string): string {
        return generateComposeFile({ ...resolvePostgresAddress(), password }, "direct", quotedPosixHost);
    }

    function ch(code: number): string {
        return String.fromCodePoint(code);
    }

    test("each escape class gives its exact text in the double-quoted scalar of the Postgres password", () => {
        const table: [string, string][] = [
            ["inflexa", "inflexa"],
            [`caf${ch(0xe9)} ${ch(0x1f600)}`, `caf${ch(0xe9)} ${ch(0x1f600)}`],
            ["a\\b", "a\\\\b"],
            ['a"b', 'a\\"b'],
            ["pa$word", "pa$$word"],
            ["pa${word}", "pa$${word}"],
            ["pa$$word", "pa$$$$word"],
            ["a\nb", "a\\nb"],
            ["a\rb", "a\\x0db"],
            ["a\tb", "a\\x09b"],
            ["a\x01b", "a\\x01b"],
            ["a\x1fb", "a\\x1fb"],
            ["a\x7fb", "a\\x7fb"],
            [`a${ch(0x80)}b`, "a\\x80b"],
            [`a${ch(0x85)}b`, "a\\x85b"],
            [`a${ch(0x9f)}b`, "a\\x9fb"],
            [`a${ch(0x2028)}b`, "a\\Lb"],
            [`a${ch(0x2029)}b`, "a\\Pb"],
            [`a${ch(0xfffe)}b`, "a\\ufffeb"],
            [`a${ch(0xffff)}b`, "a\\uffffb"],
        ];
        expect(table.map(([value]) => visible(postgresScalar(withPassword(value), "POSTGRES_PASSWORD")))).toEqual(table.map(([, text]) => text));
    });

    test("no value of a character that a YAML reader folds or refuses puts that character raw in the file", () => {
        // NUL is not in the sweep: the setup answers refuse it.
        const codes = [
            ...Array.from({ length: 0x1f }, (_, index) => index + 1),
            ...Array.from({ length: 0x21 }, (_, index) => index + 0x7f),
            0x2028,
            0x2029,
            0xfffe,
            0xffff,
        ];
        expect(codes.flatMap((code) => rawControls(withPassword(`a${ch(code)}b`)))).toEqual([]);
    });

    test("a `$` in the database, the user, and each host path is written as `$$`, the escape of compose for one `$`", () => {
        const dollarHost: ComposeHost = {
            platform: "linux",
            cliproxyConfigPath: "/home/da$na/.local/share/inflexa/cliproxy/config.yaml",
            cliproxyAuthDir: "/home/da$na/.local/share/inflexa/cliproxy/auth",
            postgresDataDir: "/home/da$na/.local/share/inflexa/postgres",
            searxngSettingsPath: "/home/da$na/.local/share/inflexa/searxng/settings.yml",
        };
        const yaml = generateComposeFile(
            { ...{ ...resolvePostgresAddress(), password: "test-password" }, database: "in$db", user: "us$er" },
            "cliproxy",
            dollarHost,
        );
        expect([postgresScalar(yaml, "POSTGRES_DB"), postgresScalar(yaml, "POSTGRES_USER")]).toEqual(["in$$db", "us$$er"]);
        expect(yaml).toContain('      - "/home/da$$na/.local/share/inflexa/postgres:/var/lib/postgresql"\n');
        expect(bindMountHosts(yaml)).toEqual([
            dollarHost.cliproxyConfigPath,
            dollarHost.cliproxyAuthDir,
            dollarHost.postgresDataDir,
            dollarHost.searxngSettingsPath,
        ]);
    });
});

describe("the SearXNG service", () => {
    const modes: ConnectionMode[] = ["cliproxy", "direct"];
    for (const mode of modes) {
        test(`${mode}: defined with the pinned image, the loopback-only port, and the read-only settings mount`, () => {
            const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, mode);
            expect(yaml).toContain(`  ${SEARXNG_CONTAINER_NAME}:`);
            expect(yaml).toContain(`container_name: ${SEARXNG_CONTAINER_NAME}`);
            // The pin literal itself, then its dated-tag + digest FORM: never a floating tag.
            expect(yaml).toContain(`image: ${SEARXNG_IMAGE}`);
            const pinPrefix = "image: docker.io/searxng/searxng:";
            const pinAt = yaml.indexOf(pinPrefix);
            const pinEnd = yaml.indexOf("\n", pinAt);
            expect(pinAt).toBeGreaterThanOrEqual(0);
            expect(pinEnd).toBeGreaterThan(pinAt);
            expect(isDatedDigestPin(yaml.slice(pinAt + pinPrefix.length, pinEnd))).toBe(true);
            expect(yaml).toContain(`"127.0.0.1:${env.searxngPort}:8080"`);
            expect(yaml).toContain(`"${env.searxngSettingsPath}:/etc/searxng/settings.yml:ro"`);
            expect(yaml).toContain("restart: unless-stopped");
        });
    }
});

describe("Postgres data location", () => {
    const modes: ConnectionMode[] = ["cliproxy", "direct"];

    test("win32 persists into the named volume; every other platform bind-mounts the data dir", () => {
        expect(postgresDataLocation(windowsHost)).toEqual({ kind: "volume", name: POSTGRES_VOLUME_NAME });
        for (const platform of ["darwin", "linux"] as const) {
            expect(postgresDataLocation({ ...quotedPosixHost, platform })).toEqual({ kind: "bind", path: quotedPosixHost.postgresDataDir });
        }
    });

    test("the volume name is channel-aware, through the same prefix as the container name", () => {
        expect(POSTGRES_VOLUME_NAME).toBe(`${POSTGRES_CONTAINER_NAME}-data`);
    });

    for (const mode of modes) {
        test(`${mode}: a Windows host mounts the named volume and declares it with an explicit name`, () => {
            const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, mode, windowsHost);
            expect(yaml).toContain(`      - "${POSTGRES_VOLUME_NAME}:/var/lib/postgresql"\n`);
            expect(yaml).toContain(`\nvolumes:\n  ${POSTGRES_VOLUME_NAME}:\n    name: ${POSTGRES_VOLUME_NAME}\n`);
            // The data directory is mounted nowhere — neither raw nor escaped.
            expect(yaml).not.toContain(windowsHost.postgresDataDir);
            expect(yaml).not.toContain(windowsHost.postgresDataDir.replaceAll("\\", "\\\\"));
        });

        for (const platform of ["darwin", "linux"] as const) {
            test(`${mode}: a ${platform} host has no top-level volumes block`, () => {
                const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, mode, { ...quotedPosixHost, platform });
                // Service-level `volumes:` keys are indented, so a line-start match sees only the top level.
                expect(yaml.startsWith("volumes:") || yaml.includes("\nvolumes:")).toBe(false);
            });
        }
    }
});

describe("mount manifest coverage", () => {
    const modes: ConnectionMode[] = ["cliproxy", "direct"];
    for (const mode of modes) {
        test(`every bind-mount source in the ${mode} compose file appears in the manifest`, () => {
            const conn = { ...resolvePostgresAddress(), password: "test-password" };
            const hosts = bindMountHosts(generateComposeFile(conn, mode));
            // Guard the extractor itself: a regression that stopped matching volume lines would make this
            // test vacuously pass, so assert it actually found mounts for this mode.
            expect(hosts.length).toBeGreaterThan(0);

            const covered = new Set(mountManifest(mode).map((source) => source.path));
            for (const host of hosts) expect(covered.has(host)).toBe(true);
        });
    }

    test("direct mode lists the postgres data dir and the searxng settings file; cliproxy adds the config file + auth dir", () => {
        const direct = mountManifest("direct");
        expect(direct.map((source) => source.path)).toEqual([env.postgresDataDir, env.searxngSettingsPath]);
        expect(direct.find((source) => source.path === env.searxngSettingsPath)?.kind).toBe("file");

        const cliproxy = mountManifest("cliproxy");
        expect(cliproxy.find((source) => source.path === env.cliproxyConfigPath)?.kind).toBe("file");
        expect(cliproxy.find((source) => source.path === env.cliproxyAuthDir)?.kind).toBe("directory");
        expect(cliproxy.find((source) => source.path === env.postgresDataDir)?.kind).toBe("directory");
        expect(cliproxy.find((source) => source.path === env.searxngSettingsPath)?.kind).toBe("file");
    });

    // A named volume is not a mount source, so on a Windows host the manifest lists no Postgres data dir.
    test("a Windows host: every bind mount of the cliproxy file is in the manifest, and nothing else is", () => {
        const hosts = bindMountHosts(generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy", windowsHost));
        expect(hosts.length).toBe(3);
        expect(mountManifest("cliproxy", windowsHost).map((source) => source.path)).toEqual(hosts);
    });

    test("a Windows host in direct mode mounts only the settings file, and the manifest covers exactly it", () => {
        const hosts = bindMountHosts(generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "direct", windowsHost));
        expect(hosts).toEqual([windowsHost.searxngSettingsPath]);
        const manifest = mountManifest("direct", windowsHost);
        expect(manifest.map((source) => source.path)).toEqual(hosts);
        expect(manifest[0]?.kind).toBe("file");
    });
});

// ensureMountSources touches REAL host paths (config file, auth dir, postgres data dir, searxng settings)
// under the mkdtemp sandbox. Guard first (data-loss backstop) and reap them between tests.
describe("ensureMountSources integrity guard", () => {
    const configPath = env.cliproxyConfigPath;
    const cliproxyDir = dirname(configPath);
    const searxngDir = dirname(env.searxngSettingsPath);

    function reset(): void {
        assertTestSandbox(cliproxyDir);
        rmSync(cliproxyDir, { recursive: true, force: true });
        assertTestSandbox(searxngDir);
        rmSync(searxngDir, { recursive: true, force: true });
        assertTestSandbox(env.postgresDataDir);
        rmSync(env.postgresDataDir, { recursive: true, force: true });
    }
    beforeEach(reset);
    afterEach(reset);

    test("cliproxy: the proxy config and the searxng settings exist as FILES (never directories) before the engine would run", async () => {
        (await ensureMountSources("cliproxy"))._unsafeUnwrap();
        // The ordering property: after the guard, the file-typed sources are real files, so a subsequent
        // engine invocation can never manufacture a directory at their paths. Verified at the guard rather
        // than by spawning a real engine.
        expect(statSync(configPath).isFile()).toBe(true);
        expect(statSync(env.searxngSettingsPath).isFile()).toBe(true);
        expect(statSync(env.cliproxyAuthDir).isDirectory()).toBe(true);
        expect(statSync(env.postgresDataDir).isDirectory()).toBe(true);
    });

    test("direct: the postgres data dir and the searxng settings file are provisioned; no proxy config is written", async () => {
        (await ensureMountSources("direct"))._unsafeUnwrap();
        expect(statSync(env.postgresDataDir).isDirectory()).toBe(true);
        expect(statSync(env.searxngSettingsPath).isFile()).toBe(true);
        expect(existsSync(configPath)).toBe(false);
    });

    test("win32: the guard makes no Postgres data dir, because a named volume holds the data", async () => {
        // The sandboxed POSIX paths with the win32 platform: a Windows path string here would be a
        // relative name on this host, and a wrong guard would then litter the working directory.
        (
            await ensureMountSources("direct", { ...windowsHost, postgresDataDir: env.postgresDataDir, searxngSettingsPath: env.searxngSettingsPath })
        )._unsafeUnwrap();
        expect(existsSync(env.postgresDataDir)).toBe(false);
    });

    test("heals an empty directory manufactured at the config path", async () => {
        mkdirSync(configPath, { recursive: true });
        (await ensureMountSources("cliproxy"))._unsafeUnwrap();
        expect(statSync(configPath).isFile()).toBe(true);
    });

    test("heals an empty directory manufactured at the searxng settings path", async () => {
        mkdirSync(env.searxngSettingsPath, { recursive: true });
        (await ensureMountSources("direct"))._unsafeUnwrap();
        expect(statSync(env.searxngSettingsPath).isFile()).toBe(true);
    });

    test("refuses a non-empty occupant with a typed path_occupied error, deleting nothing", async () => {
        mkdirSync(configPath, { recursive: true });
        writeFileSync(join(configPath, "keep.txt"), "precious");

        const error = (await ensureMountSources("cliproxy"))._unsafeUnwrapErr();
        expect(error.type).toBe("path_occupied");
        // The guard propagates the occupant kind so the message can name it (a non-empty directory here).
        if (error.type === "path_occupied") expect(error.occupant).toBe("non_empty_directory");
        expect(statSync(configPath).isDirectory()).toBe(true);
        expect(readFileSync(join(configPath, "keep.txt"), "utf8")).toBe("precious");
    });

    test("is a no-op on already-healthy state: a second run changes nothing", async () => {
        (await ensureMountSources("cliproxy"))._unsafeUnwrap();
        const before = readFileSync(configPath, "utf8");
        const settingsBefore = readFileSync(env.searxngSettingsPath, "utf8");

        (await ensureMountSources("cliproxy"))._unsafeUnwrap();
        expect(readFileSync(configPath, "utf8")).toBe(before);
        expect(readFileSync(env.searxngSettingsPath, "utf8")).toBe(settingsBefore);
    });
});

// writeComposeFile writes the REAL env.composeFilePath (sandboxed under the test preload). Guard first
// (data-loss backstop) and reap it between tests.
describe("compose regeneration on mode drift", () => {
    const composeFilePath = env.composeFilePath;

    function reset(): void {
        assertTestSandbox(composeFilePath);
        rmSync(composeFilePath, { force: true });
    }
    beforeEach(reset);
    afterEach(reset);

    // Every compose entry point (`up`, `ensurePostgresReady`, `ensureProxyReady`, setup) regenerates the
    // file from current config via writeComposeFile before the mount-source guard runs, so an on-disk file
    // left under an earlier mode is always overwritten for the current mode — the guard and the executed
    // file cannot drift. These assert the regenerate (not write-if-missing) semantics directly: a
    // stale-mode file present on disk is rewritten for the mode the entry point resolves now.
    test("a cliproxy file on disk is regenerated for direct mode before the guard would run", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        writeComposeFile(conn, "cliproxy")._unsafeUnwrap();
        expect(readFileSync(composeFilePath, "utf8")).toContain(`${PROXY_CONTAINER_NAME}:`);

        writeComposeFile(conn, "direct")._unsafeUnwrap();
        const regenerated = readFileSync(composeFilePath, "utf8");
        expect(regenerated).not.toContain(`${PROXY_CONTAINER_NAME}:`);
        // The proxy image and its file-typed config mount vanish with the service, matching direct's manifest.
        expect(regenerated).not.toContain("cli-proxy-api");
        expect(regenerated).toContain(`${POSTGRES_CONTAINER_NAME}:`);
    });

    test("a direct file on disk is regenerated for cliproxy mode before the guard would run", () => {
        const conn = { ...resolvePostgresAddress(), password: "test-password" };
        writeComposeFile(conn, "direct")._unsafeUnwrap();
        expect(readFileSync(composeFilePath, "utf8")).not.toContain(`${PROXY_CONTAINER_NAME}:`);

        writeComposeFile(conn, "cliproxy")._unsafeUnwrap();
        const regenerated = readFileSync(composeFilePath, "utf8");
        expect(regenerated).toContain(`${PROXY_CONTAINER_NAME}:`);
        expect(regenerated).toContain(`${POSTGRES_CONTAINER_NAME}:`);
    });

    test("the compose file that the write makes for the Postgres password `pa$word` holds `pa$$word` (scenario: A password with a dollar sign)", () => {
        writeComposeFile({ ...resolvePostgresAddress(), password: "pa$word" }, "direct")._unsafeUnwrap();
        expect(readFileSync(composeFilePath, "utf8")).toContain('\n      POSTGRES_PASSWORD: "pa$$word"\n');
    });

    // The umask of the runner decides the mode of a file that the write makes without a mode. A umask of 077 alone gives
    // 0600, thus the test sets 022, which gives 0644 to such a file.
    test.skipIf(process.platform === "win32")("a compose file that did not exist is made with mode 0600, because it holds the Postgres password", () => {
        expect(existsSync(composeFilePath)).toBe(false);
        const umask = process.umask(0o022);
        try {
            writeComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "direct")._unsafeUnwrap();
        } finally {
            process.umask(umask);
        }
        expect(statSync(composeFilePath).mode & 0o777).toBe(0o600);
    });

    test.skipIf(process.platform === "win32")(
        "a rewrite of a compose file with a wider mode gives it mode 0600 again, because it holds the Postgres password",
        () => {
            const conn = { ...resolvePostgresAddress(), password: "test-password" };
            for (const wider of [0o644, 0o640]) {
                writeComposeFile(conn, "direct")._unsafeUnwrap();
                chmodSync(composeFilePath, wider);
                expect(statSync(composeFilePath).mode & 0o777).toBe(wider);

                writeComposeFile(conn, "cliproxy")._unsafeUnwrap();
                expect(statSync(composeFilePath).mode & 0o777, wider.toString(8)).toBe(0o600);
                expect(readFileSync(composeFilePath, "utf8")).toContain(`${PROXY_CONTAINER_NAME}:`);
            }
        },
    );

    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a compose file that cannot be written is compose_file_write_failed with the cause, and stays as it was",
        () => {
            const conn = { ...resolvePostgresAddress(), password: "test-password" };
            writeComposeFile(conn, "direct")._unsafeUnwrap();
            const before = readFileSync(composeFilePath, "utf8");
            const folder = dirname(composeFilePath);
            const folderMode = statSync(folder).mode & 0o777;
            chmodSync(folder, 0o500);
            const failure = writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr();
            chmodSync(folder, folderMode);

            expect(failure.type).toBe("compose_file_write_failed");
            expect(failure.message).toStartWith("Failed to write compose file: ");
            expect(failure.message).toContain("EACCES");
            expect(readFileSync(composeFilePath, "utf8")).toBe(before);
            expect(readdirSync(folder).filter((name) => name.endsWith(".tmp"))).toEqual([]);
        },
    );
});

// The block above proves writeComposeFile's regenerate semantics in isolation; these prove the two
// launch-time entry points actually WIRE that regeneration in — rewriting the compose file for the
// current mode before they hand off to composeUp. The regression they guard is a "write-if-missing"
// reintroduction, where a stale-mode file left on disk would survive and the engine would execute the
// wrong service set. Driven with cross-module spies (Bun's spyOn on a module namespace intercepts an
// importer's call) on the runtime gate and the engine steps, so no real container runtime is spawned;
// writeComposeFile runs for real and the composeUp spy captures the on-disk file at the hand-off point.
describe("entry-point compose regeneration wiring", () => {
    const composeFilePath = env.composeFilePath;
    const spies: { mockRestore: () => void }[] = [];

    function reset(): void {
        assertTestSandbox(composeFilePath);
        rmSync(composeFilePath, { force: true });
    }
    beforeEach(reset);
    afterEach(() => {
        for (const s of spies) s.mockRestore();
        spies.length = 0;
        reset();
    });

    function hasProxyService(yaml: string): boolean {
        return yaml.includes(`${PROXY_CONTAINER_NAME}:`);
    }

    // Seed the compose file for the OPPOSITE of the mode config resolves now, so the assertion is
    // independent of what the test env resolves to: the proxy service is present iff mode is cliproxy.
    function seedStaleComposeFile(): { currentMode: ConnectionMode; staleMode: ConnectionMode } {
        const currentMode = resolveConnectionMode();
        const staleMode: ConnectionMode = currentMode === "cliproxy" ? "direct" : "cliproxy";
        writeComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, staleMode)._unsafeUnwrap();
        expect(hasProxyService(readFileSync(composeFilePath, "utf8"))).toBe(staleMode === "cliproxy");
        return { currentMode, staleMode };
    }

    test("`up` regenerates the compose file for the current mode before composeUp", async () => {
        const { currentMode } = seedStaleComposeFile();
        // `up` runs the login gate of `ensureProxyReady` before the compose steps. A staged credential passes it
        // with no prompt, and the proxy config that the gate writes is removed with the credential.
        const credentialPath = join(env.cliproxyAuthDir, "compose-test.json");
        const configExisted = existsSync(env.cliproxyConfigPath);
        assertTestSandbox(credentialPath);
        assertTestSandbox(env.cliproxyConfigPath);
        mkdirSync(env.cliproxyAuthDir, { recursive: true });
        writeFileSync(credentialPath, JSON.stringify({ type: "gemini" }));

        // mockImplementation (not mockResolvedValue) so each `ok(...)`/`err(...)` is a RETURNED Result the
        // neverthrow lint counts as handled, rather than an unconsumed Result passed as an argument.
        spies.push(spyOn(config, "ensureRuntime").mockImplementation(() => Promise.resolve(ok(runtimes.docker))));
        spies.push(spyOn(compose, "composeAvailable").mockResolvedValue(true));
        // The data-root check of the gate inspects the Postgres container. No container is no conflict.
        spies.push(spyOn(container, "capture").mockImplementation(() => Promise.resolve({ code: 1, stdout: "", stderr: "stub: no such container" })));
        spies.push(spyOn(compose, "composePullIfMissing").mockImplementation(() => Promise.resolve(ok(undefined))));
        spies.push(spyOn(compose, "composeProxyRunning").mockImplementation(() => Promise.resolve(ok(false))));
        let composeAtHandoff = "";
        spies.push(
            spyOn(compose, "composeUp").mockImplementation(() =>
                Promise.try(() => {
                    composeAtHandoff = readFileSync(composeFilePath, "utf8");
                    // An error ends the gate before the credential probe, which would wait on a proxy that no test runs.
                    return err({ type: "container_start_failed", message: "stub: short-circuit after compose file capture" });
                }),
            ),
        );

        try {
            expect(await up()).toBe(false);
        } finally {
            rmSync(credentialPath, { force: true });
            if (!configExisted) rmSync(env.cliproxyConfigPath, { force: true });
        }

        // The stale opposite-mode file was overwritten for the current mode before the engine hand-off.
        expect(composeAtHandoff).not.toBe("");
        expect(hasProxyService(composeAtHandoff)).toBe(currentMode === "cliproxy");
    });

    test("`ensurePostgresReady` regenerates the compose file for the current mode before composeUp", async () => {
        const { currentMode } = seedStaleComposeFile();

        spies.push(spyOn(config, "ensureRuntime").mockImplementation(() => Promise.resolve(ok(runtimes.docker))));
        let composeAtHandoff = "";
        spies.push(
            spyOn(compose, "composeUp").mockImplementation(() =>
                Promise.try(() => {
                    composeAtHandoff = readFileSync(composeFilePath, "utf8");
                    // Error return short-circuits the gate before waitForReady/ensureVectorExtension (which
                    // would spawn real docker); ensurePostgresReady sets no process.exitCode of its own.
                    return err({ type: "container_start_failed", message: "stub: short-circuit after compose file capture" });
                }),
            ),
        );

        (await ensurePostgresReady())._unsafeUnwrapErr();

        expect(hasProxyService(composeAtHandoff)).toBe(currentMode === "cliproxy");
    });
});

// The engine's `name=` filter matches substrings, so the parsing must demand an exact line match —
// otherwise any container whose name merely CONTAINS the proxy's would count as the proxy running
// and trigger a restart of a container that never served the stale credential.
describe("composeProxyRunning", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    function stubPs(result: { code: number; stdout: string; stderr: string }): void {
        spies.push(spyOn(container, "capture").mockImplementation(() => Promise.resolve(result)));
    }

    test("an exact name line reads as running", async () => {
        stubPs({ code: 0, stdout: `${PROXY_CONTAINER_NAME}\n`, stderr: "" });
        expect((await compose.composeProxyRunning(runtimes.docker))._unsafeUnwrap()).toBe(true);
    });

    test("a superset name is NOT the proxy — the engine filter is substring, the verdict must not be", async () => {
        stubPs({ code: 0, stdout: `${PROXY_CONTAINER_NAME}-login\n`, stderr: "" });
        expect((await compose.composeProxyRunning(runtimes.docker))._unsafeUnwrap()).toBe(false);
    });

    test("no matching container reads as not running", async () => {
        stubPs({ code: 0, stdout: "\n", stderr: "" });
        expect((await compose.composeProxyRunning(runtimes.docker))._unsafeUnwrap()).toBe(false);
    });

    test("an engine failure is an error, not a verdict", async () => {
        stubPs({ code: 1, stderr: "cannot connect to the daemon", stdout: "" });
        expect((await compose.composeProxyRunning(runtimes.docker)).isErr()).toBe(true);
    });
});

// `inflexa down --delete-data` calls this on EVERY platform, so the absent branch is the common one: a
// host that is not Windows never has the volume.
describe("removePostgresVolume", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /** Script `capture` by subcommand (`volume inspect` / `volume rm`) and record every call's args. */
    function stubVolume(exits: { inspect: number; rm: number; rmStderr?: string }): string[][] {
        const calls: string[][] = [];
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) => {
                calls.push(args);
                return Promise.resolve(
                    args[1] === "inspect" ? { code: exits.inspect, stdout: "", stderr: "" } : { code: exits.rm, stdout: "", stderr: exits.rmStderr ?? "" },
                );
            }),
        );
        return calls;
    }

    test("an absent volume is ok, and no removal is attempted", async () => {
        const calls = stubVolume({ inspect: 1, rm: 0 });
        expect((await removePostgresVolume(runtimes.docker))._unsafeUnwrap()).toBe("absent");
        expect(calls).toEqual([["volume", "inspect", POSTGRES_VOLUME_NAME]]);
    });

    test("a present volume is removed by its explicit name, through the engine", async () => {
        const calls = stubVolume({ inspect: 0, rm: 0 });
        expect((await removePostgresVolume(runtimes.podman))._unsafeUnwrap()).toBe("removed");
        expect(calls).toEqual([
            ["volume", "inspect", POSTGRES_VOLUME_NAME],
            ["volume", "rm", POSTGRES_VOLUME_NAME],
        ]);
    });

    test("an engine refusal is a typed error that carries the engine's text", async () => {
        stubVolume({ inspect: 0, rm: 1, rmStderr: "volume is in use\n" });
        const error = (await removePostgresVolume(runtimes.docker))._unsafeUnwrapErr();
        expect(error.type).toBe("volume_remove_failed");
        expect(error.message).toContain("volume is in use");
        expect(error.message).toContain(`docker volume rm ${POSTGRES_VOLUME_NAME}`);
    });
});

describe("composePullIfMissing", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    type Pull = { reports?: number[]; outcome?: EnginePullOutcome };

    /**
     * Script the engine. `held` lists the images the engine holds before the pull. A pull that completes adds its
     * image to the engine unless `holdsAfterPull` is false. `socket` is the resolved engine socket.
     */
    function script(opts: {
        held?: string[];
        socket?: string;
        holdsAfterPull?: boolean;
        sizes?: Record<string, number | null>;
        /** The size reads answer when it settles. Absent: at once. */
        sizesWait?: Promise<void>;
        pulls?: Record<string, Pull>;
        /** The pulls report and end when it settles. Absent: at once. */
        pullsWait?: Promise<void>;
    }) {
        const held = new Set(opts.held ?? []);
        const inherited: string[][] = [];
        const pulled: Array<{ socket: string; image: string }> = [];
        const logs: string[] = [];
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) => Promise.resolve({ code: held.has(args[2] ?? "") ? 0 : 1, stdout: "", stderr: "" })),
            spyOn(container, "inherit").mockImplementation((_rt, args) => {
                inherited.push(args);
                return Promise.resolve(0);
            }),
            spyOn(container, "resolveEngineApiSocket").mockImplementation(() => Promise.resolve(opts.socket)),
            spyOn(container, "resolveImageTotalBytes").mockImplementation(async (_rt, image) => {
                await opts.sizesWait;
                return opts.sizes?.[image] ?? null;
            }),
            spyOn(container, "pullImageThroughEngine").mockImplementation((socket, image, onProgress) =>
                Promise.try(async () => {
                    pulled.push({ socket, image });
                    await opts.pullsWait;
                    const pull = opts.pulls?.[image] ?? {};
                    for (const doneBytes of pull.reports ?? []) onProgress({ doneBytes, layersCompleted: 0 } satisfies EnginePullProgress);
                    const outcome = pull.outcome ?? { kind: "completed" };
                    if (outcome.kind === "completed" && opts.holdsAfterPull !== false) held.add(image);
                    return outcome;
                }),
            ),
            spyOn(console, "log").mockImplementation((line: unknown) => {
                logs.push(describeCause(line));
            }),
        );
        return { inherited, pulled, logs };
    }

    test("nothing is missing: no pull, no line, no report", async () => {
        const run = script({ held: [PROXY_IMAGE, SEARXNG_IMAGE, DEFAULT_IMAGE], socket: "/engine.sock" });
        const reports: BootPullProgress[] = [];

        expect((await compose.composePullIfMissing(runtimes.podman, "cliproxy", (p) => reports.push(p))).isOk()).toBe(true);

        expect(run.pulled).toEqual([]);
        expect(run.inherited).toEqual([]);
        expect(run.logs).toEqual([]);
        expect(reports).toEqual([]);
    });

    test("no socket path pulls with `compose pull` and reports only the start of the pull", async () => {
        const run = script({ socket: undefined });
        const reports: BootPullProgress[] = [];

        expect((await compose.composePullIfMissing(runtimes.docker, "direct", (p) => reports.push(p))).isOk()).toBe(true);

        expect(run.pulled).toEqual([]);
        expect(run.inherited).toHaveLength(1);
        expect(run.inherited[0]).toContain("compose");
        expect(run.inherited[0]?.at(-1)).toBe("pull");
        expect(reports).toEqual([{ doneBytes: 0, totalBytes: null }]);
    });

    test("scenario: the pull reports at its start — 0 bytes and no total before the sizes and the first byte, then the total when the sizes resolve", async () => {
        const sizes = Promise.withResolvers<undefined>();
        const pulls = Promise.withResolvers<undefined>();
        script({
            socket: "/engine.sock",
            sizes: { [SEARXNG_IMAGE]: 50, [DEFAULT_IMAGE]: 200 },
            sizesWait: sizes.promise.then(() => undefined),
            pulls: { [DEFAULT_IMAGE]: { reports: [40] } },
            pullsWait: pulls.promise.then(() => undefined),
        });
        const reports: BootPullProgress[] = [];

        const pulling = compose.composePullIfMissing(runtimes.podman, "direct", (p) => reports.push(p));
        await until(() => reports.length === 1);
        expect(reports).toEqual([{ doneBytes: 0, totalBytes: null }]);

        sizes.resolve(undefined);
        await until(() => reports.length === 2);
        pulls.resolve(undefined);
        await awaitOk(pulling);

        expect(reports).toEqual([
            { doneBytes: 0, totalBytes: null },
            { doneBytes: 0, totalBytes: 250 },
            { doneBytes: 40, totalBytes: 250 },
        ]);
    });

    test("the pull does not wait for the sizes, and a size that comes after the end of the pull gives no report", async () => {
        const sizes = Promise.withResolvers<undefined>();
        script({
            socket: "/engine.sock",
            sizes: { [SEARXNG_IMAGE]: 50, [DEFAULT_IMAGE]: 200 },
            sizesWait: sizes.promise.then(() => undefined),
            pulls: { [DEFAULT_IMAGE]: { reports: [40] } },
        });
        const reports: BootPullProgress[] = [];

        await awaitOk(compose.composePullIfMissing(runtimes.podman, "direct", (p) => reports.push(p)));
        sizes.resolve(undefined);
        await Promise.sleep(0);

        expect(reports).toEqual([
            { doneBytes: 0, totalBytes: null },
            { doneBytes: 40, totalBytes: null },
        ]);
    });

    test("a socket path pulls each missing image through the engine and reports the summed bytes with the summed total", async () => {
        const pulls = Promise.withResolvers<undefined>();
        const run = script({
            socket: "/engine.sock",
            held: [],
            sizes: { [PROXY_IMAGE]: 100, [SEARXNG_IMAGE]: 50, [DEFAULT_IMAGE]: 200 },
            pulls: { [PROXY_IMAGE]: { reports: [30] }, [DEFAULT_IMAGE]: { reports: [50, 120] } },
            pullsWait: pulls.promise.then(() => undefined),
        });
        const reports: BootPullProgress[] = [];

        const pulling = compose.composePullIfMissing(runtimes.podman, "cliproxy", (p) => reports.push(p));
        await until(() => reports.some((report) => report.totalBytes !== null));
        pulls.resolve(undefined);
        expect((await pulling).isOk()).toBe(true);

        expect(run.pulled).toEqual([
            { socket: "/engine.sock", image: PROXY_IMAGE },
            { socket: "/engine.sock", image: SEARXNG_IMAGE },
            { socket: "/engine.sock", image: DEFAULT_IMAGE },
        ]);
        expect(run.inherited).toEqual([]);
        expect(reports).toEqual([
            { doneBytes: 0, totalBytes: null },
            { doneBytes: 0, totalBytes: 350 },
            { doneBytes: 30, totalBytes: 350 },
            { doneBytes: 80, totalBytes: 350 },
            { doneBytes: 150, totalBytes: 350 },
        ]);
    });

    test("only the missing image pulls", async () => {
        const run = script({ socket: "/engine.sock", held: [PROXY_IMAGE, SEARXNG_IMAGE] });

        expect((await compose.composePullIfMissing(runtimes.podman, "cliproxy", () => undefined)).isOk()).toBe(true);

        expect(run.pulled.map((p) => p.image)).toEqual([DEFAULT_IMAGE]);
    });

    test("an unknown size keeps totalBytes null", async () => {
        script({
            socket: "/engine.sock",
            sizes: { [PROXY_IMAGE]: 100, [DEFAULT_IMAGE]: null },
            pulls: { [PROXY_IMAGE]: { reports: [10] } },
        });
        const reports: BootPullProgress[] = [];

        expect((await compose.composePullIfMissing(runtimes.podman, "cliproxy", (p) => reports.push(p))).isOk()).toBe(true);

        expect(reports).toEqual([
            { doneBytes: 0, totalBytes: null },
            { doneBytes: 10, totalBytes: null },
        ]);
    });

    test("a failed pull gives image_pull_failed with the image and the message of the engine, and no compose pull", async () => {
        const run = script({
            socket: "/engine.sock",
            pulls: { [DEFAULT_IMAGE]: { outcome: { kind: "failed", message: "manifest unknown" } } },
        });

        const error = (await compose.composePullIfMissing(runtimes.podman, "cliproxy", () => undefined))._unsafeUnwrapErr();

        expect(error.type).toBe("image_pull_failed");
        expect(error.type === "image_pull_failed" ? error.image : "").toBe(DEFAULT_IMAGE);
        expect(error.message).toContain("manifest unknown");
        // All three pulls settled before the outcome was read.
        expect(run.pulled).toHaveLength(3);
        expect(run.inherited).toEqual([]);
    });

    test("an engine pull that falls back to `compose pull` keeps the last figure of the engine pull", async () => {
        script({
            socket: "/engine.sock",
            pulls: { [SEARXNG_IMAGE]: { reports: [25] }, [DEFAULT_IMAGE]: { outcome: { kind: "unavailable" } } },
        });
        const reports: BootPullProgress[] = [];

        await awaitOk(compose.composePullIfMissing(runtimes.podman, "direct", (p) => reports.push(p)));

        expect(reports.at(-1)).toEqual({ doneBytes: 25, totalBytes: null });
    });

    test("an unavailable pull pulls with `compose pull`", async () => {
        const run = script({ socket: "/engine.sock", pulls: { [DEFAULT_IMAGE]: { outcome: { kind: "unavailable" } } } });

        expect((await compose.composePullIfMissing(runtimes.podman, "direct", () => undefined)).isOk()).toBe(true);

        expect(run.inherited).toHaveLength(1);
        expect(run.inherited[0]?.at(-1)).toBe("pull");
    });

    test("a completed pull whose image the engine does not hold pulls with `compose pull`", async () => {
        const run = script({ socket: "/engine.sock", holdsAfterPull: false });
        const reports: BootPullProgress[] = [];

        expect((await compose.composePullIfMissing(runtimes.podman, "direct", (p) => reports.push(p))).isOk()).toBe(true);

        expect(run.pulled).toHaveLength(2);
        expect(run.inherited).toHaveLength(1);
        expect(reports).toEqual([{ doneBytes: 0, totalBytes: null }]);
    });

    test("writes a start line and an outcome line", async () => {
        const run = script({ socket: "/engine.sock" });

        await awaitOk(compose.composePullIfMissing(runtimes.podman, "direct", () => undefined));

        expect(run.logs).toEqual(["  Pulling container images (this may take a moment)…", "  Container images are ready."]);
    });

    test("writes a failure line when the pull fails", async () => {
        const run = script({ socket: "/engine.sock", pulls: { [DEFAULT_IMAGE]: { outcome: { kind: "failed", message: "denied" } } } });

        expect((await compose.composePullIfMissing(runtimes.podman, "direct", () => undefined))._unsafeUnwrapErr()).toMatchObject({
            type: "image_pull_failed",
            image: DEFAULT_IMAGE,
        });

        expect(run.logs).toEqual(["  Pulling container images (this may take a moment)…", "  The pull of the container images failed."]);
    });
});

describe("composeMissingMessage", () => {
    test("Docker names the Compose v2 plugin package", () => {
        const message = composeMissingMessage(container.runtimes.docker, () => null);
        expect(message).toContain("`docker compose`");
        expect(message).toContain("docker-compose-plugin");
        expect(message).toContain("docker-compose-v2");
        expect(message).not.toContain("v1 command");
    });

    test("a docker-compose v1 on the PATH is named, and the message still asks for v2", () => {
        const message = composeMissingMessage(container.runtimes.docker, (bin) => (bin === "docker-compose" ? "/usr/bin/docker-compose" : null));
        expect(message).toContain("The `docker-compose` v1 command is on the PATH, but Inflexa needs Compose v2.");
    });

    test("Podman names podman-compose", () => {
        expect(composeMissingMessage(container.runtimes.podman, () => null)).toContain("podman-compose");
    });
});

// The data root is per process, but the container names and the compose project are per machine. A second root
// must not recreate the Postgres container under a server that uses it.
describe("composeUp and the Postgres of a different data root", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
    });

    /** Script `container inspect` with `inspect`, and record each `compose` call. */
    function stubEngine(inspect: { code: number; stdout: string }): string[][] {
        const composeCalls: string[][] = [];
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) => {
                if (args[0] === "container" && args[1] === "inspect") return Promise.resolve({ ...inspect, stderr: "" });
                composeCalls.push(args);
                return Promise.resolve({ code: 0, stdout: "", stderr: "" });
            }),
        );
        return composeCalls;
    }

    function mounts(source: string): string {
        return JSON.stringify([
            { Type: "bind", Source: "/elsewhere/searxng/settings.yml", Destination: "/etc/searxng/settings.yml" },
            { Type: "bind", Source: source, Destination: "/var/lib/postgresql" },
        ]);
    }

    test("a running Postgres with the data of a different root stops the compose, and the message says how to stop it", async () => {
        const calls = stubEngine({ code: 0, stdout: `true ${mounts("/old/inflexa/postgres-dev")}\n` });
        const error = (await compose.composeUp(runtimes.docker, "direct"))._unsafeUnwrapErr();
        expect(error.type).toBe("data_root_conflict");
        expect(error.message).toBe(
            `The running ${compose.POSTGRES_CONTAINER_NAME} keeps its data in /old/inflexa/postgres-dev, but this data root puts it in ${env.postgresDataDir}. ` +
                "Stop the server and the stack of the other root first: run `inflexa server stop`, then `INFLEXA_DATA_DIR=/old/inflexa inflexa down`. Then run the command again.",
        );
        expect(calls).toEqual([]);
    });

    test("a running Postgres with the data of this root composes", async () => {
        const calls = stubEngine({ code: 0, stdout: `true ${mounts(env.postgresDataDir)}\n` });
        await awaitOk(compose.composeUp(runtimes.docker, "direct"));
        expect(calls.some((args) => args.includes("up"))).toBe(true);
    });

    test("a stopped Postgres of a different root, or no Postgres at all, composes", async () => {
        const stopped = stubEngine({ code: 0, stdout: `false ${mounts("/old/inflexa/postgres-dev")}\n` });
        await awaitOk(compose.composeUp(runtimes.docker, "direct"));
        expect(stopped.some((args) => args.includes("up"))).toBe(true);
        for (const spy of spies.splice(0)) spy.mockRestore();

        const absent = stubEngine({ code: 1, stdout: "" });
        await awaitOk(compose.composeUp(runtimes.docker, "direct"));
        expect(absent.some((args) => args.includes("up"))).toBe(true);
    });

    test("a check that the engine does not answer in its limit stops the compose, because the running Postgres can have a different root", async () => {
        const calls = stubEngine({ code: container.CAPTURE_TIMEOUT_CODE, stdout: "" });
        const error = (await compose.composeUp(runtimes.docker, "direct", { timeoutMs: 60_000 }))._unsafeUnwrapErr();
        expect(error).toEqual({
            type: "data_root_conflict",
            message: `Docker did not say in time if ${compose.POSTGRES_CONTAINER_NAME} runs with the data of a different root, thus nothing started. Make sure that Docker answers, then try again.`,
        });
        expect(calls).toEqual([]);
    });
});

// The names are constants of the module and `env` freezes the ports at import, thus a child process imports the
// compose module with the variables set and prints the generated files.
describe("the stack of a build with variables", () => {
    const composeSchema = z.object({
        linux: z.string(),
        linuxDirect: z.string(),
        windows: z.string(),
        names: z.object({ proxy: z.string(), postgres: z.string(), searxng: z.string(), volume: z.string() }),
        ports: z.object({ cliproxy: z.number(), cliproxyContainer: z.number(), postgres: z.number(), searxng: z.number() }),
    });

    async function composeInChild(vars: Record<string, string>): Promise<z.infer<typeof composeSchema>> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const compose = await import(${JSON.stringify(srcPath("modules/infra/compose.ts"))});
            const { resolvePostgresAddress } = await import(${JSON.stringify(srcPath("lib/config.ts"))});
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const windowsHost = {
                platform: "win32",
                cliproxyConfigPath: "C:\\\\inflexa\\\\cliproxy\\\\config.yaml",
                cliproxyAuthDir: "C:\\\\inflexa\\\\cliproxy\\\\auth",
                postgresDataDir: "C:\\\\inflexa\\\\postgres",
                searxngSettingsPath: "C:\\\\inflexa\\\\searxng\\\\settings.yml",
            };
            const conn = { ...resolvePostgresAddress(), password: "test-password" };
            console.log(JSON.stringify({
                linux: compose.generateComposeFile(conn, "cliproxy", { ...windowsHost, platform: "linux" }),
                linuxDirect: compose.generateComposeFile(conn, "direct", { ...windowsHost, platform: "linux" }),
                windows: compose.generateComposeFile(conn, "cliproxy", windowsHost),
                names: { proxy: compose.PROXY_CONTAINER_NAME, postgres: compose.POSTGRES_CONTAINER_NAME, searxng: compose.SEARXNG_CONTAINER_NAME, volume: compose.POSTGRES_VOLUME_NAME },
                ports: { cliproxy: env.cliproxyPort, cliproxyContainer: env.cliproxyContainerPort, postgres: conn.port, searxng: env.searxngPort },
            }));
        `;
        const run = await runStackChild(script, { vars });
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
        return parsedJson(run.stdout, composeSchema);
    }

    const STACK_B = {
        INFLEXA_STACK_NAME: "inflexa-b",
        INFLEXA_CLIPROXY_PORT: "9418",
        INFLEXA_POSTGRES_PORT: "9534",
        INFLEXA_SEARXNG_PORT: "29538",
    };

    test("no variable leaves the dev names and the dev ports (scenario: No variable leaves the dev defaults)", async () => {
        const out = await composeInChild(DEFAULT_STACK_VARS);
        expect(out.names).toEqual({
            proxy: "inflexa-dev-cliproxy",
            postgres: "inflexa-dev-postgres",
            searxng: "inflexa-dev-searxng",
            volume: "inflexa-dev-postgres-data",
        });
        expect(out.ports).toEqual({ cliproxy: 8318, cliproxyContainer: 8318, postgres: 8434, searxng: 28438 });
        expect(out.linux).toContain('\nname: "inflexa-dev"\nservices:\n');
        expect(out.linux).toContain("    container_name: inflexa-dev-cliproxy\n");
        expect(out.linux).toContain("    container_name: inflexa-dev-postgres\n");
        expect(out.linux).toContain("    container_name: inflexa-dev-searxng\n");
        expect(out.linux).toContain('\nnetworks:\n  "inflexa-dev":\n    driver: bridge\n');
        expect(out.linux).toContain('      - "127.0.0.1:8318:8318"\n');
        expect(out.linux).toContain('      - "127.0.0.1:8434:5432"\n');
        expect(out.linux).toContain('      - "127.0.0.1:28438:8080"\n');
    });

    test("the variables set the project, the containers, the network, and the published ports (scenario: The variables set the ports and the name)", async () => {
        const out = await composeInChild(STACK_B);
        expect(out.names).toEqual({
            proxy: "inflexa-b-cliproxy",
            postgres: "inflexa-b-postgres",
            searxng: "inflexa-b-searxng",
            volume: "inflexa-b-postgres-data",
        });
        expect(out.linux).toContain('\nname: "inflexa-b"\nservices:\n');
        expect(out.linux).toContain("    container_name: inflexa-b-cliproxy\n");
        expect(out.linux).toContain("    container_name: inflexa-b-postgres\n");
        expect(out.linux).toContain("    container_name: inflexa-b-searxng\n");
        expect(out.linux).toContain('\nnetworks:\n  "inflexa-b":\n    driver: bridge\n');
        expect(out.linux).toContain('      - "127.0.0.1:9418:8318"\n');
        expect(out.linux).toContain('      - "127.0.0.1:9534:5432"\n');
        expect(out.linux).toContain('      - "127.0.0.1:29538:8080"\n');
        // Each service sits on the network of the stack, and no service keeps the name of the base stack.
        expect(out.linux.split('    networks:\n      - "inflexa-b"\n').length - 1).toBe(3);
        expect(out.linux).not.toContain("inflexa-dev");
    });

    test("a custom proxy port moves the host port only: the container port, the config port, and the probe port stay (scenario: A custom host port keeps the container port)", async () => {
        const out = await composeInChild({ ...DEFAULT_STACK_VARS, INFLEXA_CLIPROXY_PORT: "9418" });
        expect(out.ports).toEqual({ cliproxy: 9418, cliproxyContainer: 8318, postgres: 8434, searxng: 28438 });
        expect(out.linux).toContain('      - "127.0.0.1:9418:8318"\n');
        expect(out.linux).not.toContain("9418:9418");
        // The other names and ports keep the dev defaults.
        expect(out.names.proxy).toBe("inflexa-dev-cliproxy");
        expect(out.linux).toContain('      - "127.0.0.1:8434:5432"\n');
        expect(out.linux).toContain('      - "127.0.0.1:28438:8080"\n');
    });

    // A name that YAML reads as a boolean, a null, or a number is a valid stack name. Unquoted, it would make
    // `name:` and the network a non-string, and compose refuses the file with an error that names no variable.
    test("a stack name that YAML reads as another type is quoted, and the file parses to string names", async () => {
        const parsedSchema = z.object({
            yaml: z.string(),
            parsed: z.object({
                name: z.json(),
                networkKeys: z.array(z.string()),
                serviceNetworks: z.array(z.array(z.json())),
            }),
        });
        for (const stackName of ["true", "0", "null", "1e3"]) {
            const script = `
                await import(${JSON.stringify(srcPath("extensions/index.ts"))});
                const compose = await import(${JSON.stringify(srcPath("modules/infra/compose.ts"))});
                const { resolvePostgresAddress } = await import(${JSON.stringify(srcPath("lib/config.ts"))});
                const yaml = compose.generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy");
                const file = Bun.YAML.parse(yaml);
                console.log(JSON.stringify({ yaml, parsed: { name: file.name, networkKeys: Object.keys(file.networks), serviceNetworks: Object.values(file.services).map((service) => service.networks) } }));
            `;
            const run = await runStackChild(script, { vars: { INFLEXA_STACK_NAME: stackName } });
            expect(run.stderr).toBe("");
            expect(run.exitCode).toBe(0);
            const { yaml, parsed } = parsedJson(run.stdout, parsedSchema);
            expect(yaml).toContain(`\nname: "${stackName}"\nservices:\n`);
            expect(yaml).toContain(`\nnetworks:\n  "${stackName}":\n    driver: bridge\n`);
            expect(yaml.split(`    networks:\n      - "${stackName}"\n`).length - 1).toBe(3);
            expect(parsed.name).toBe(stackName);
            expect(parsed.networkKeys).toEqual([stackName]);
            expect(parsed.serviceNetworks).toEqual([[stackName], [stackName], [stackName]]);
        }
    });

    test("a Windows host takes the volume name from the stack name, and declares it", async () => {
        const out = await composeInChild(STACK_B);
        expect(out.windows).toContain('      - "inflexa-b-postgres-data:/var/lib/postgresql"\n');
        expect(out.windows).toContain("\nvolumes:\n  inflexa-b-postgres-data:\n    name: inflexa-b-postgres-data\n");
        expect(out.windows).toContain('\nname: "inflexa-b"\nservices:\n');
        expect(out.windows).not.toContain("inflexa-dev");
    });

    test("a production build ignores the variables, does not check a bad one, and publishes the 2843x block over the container ports (scenario: A production build ignores the variables) (scenario: The production host port moves over the same container port)", async () => {
        const production = { INFLEXA_BUILD_CHANNEL: "production" };
        const valid = await composeInChild({ ...production, ...STACK_B });
        const bad = await composeInChild({ ...production, ...STACK_B, INFLEXA_STACK_NAME: "Bad Name", INFLEXA_POSTGRES_PORT: "70000" });
        for (const out of [valid, bad]) {
            expect(out.names).toEqual({ proxy: "inflexa-cliproxy", postgres: "inflexa-postgres", searxng: "inflexa-searxng", volume: "inflexa-postgres-data" });
            expect(out.ports).toEqual({ cliproxy: 28433, cliproxyContainer: 8317, postgres: 28432, searxng: 28437 });
            expect(out.linux).toContain('\nname: "inflexa"\nservices:\n');
            expect(out.linux).toContain('\nnetworks:\n  "inflexa":\n    driver: bridge\n');
            expect(out.linux).toContain('      - "127.0.0.1:28433:8317"\n');
            expect(out.linux).toContain('      - "127.0.0.1:28432:5432"\n');
            expect(out.linux).toContain('      - "127.0.0.1:28437:8080"\n');
            for (const former of ["127.0.0.1:8317:", "127.0.0.1:8432:", "28433:28433"]) expect(out.linux).not.toContain(former);
        }
    });

    test("a production build in direct mode publishes Postgres on 28432 and defines no proxy (scenario: A direct connection moves Postgres only)", async () => {
        const out = await composeInChild({ INFLEXA_BUILD_CHANNEL: "production" });
        expect(out.linuxDirect).toContain('      - "127.0.0.1:28432:5432"\n');
        expect(out.linuxDirect).toContain('      - "127.0.0.1:28437:8080"\n');
        expect(out.linuxDirect).toContain("\nservices:\n  inflexa-postgres:\n");
        for (const absent of ["inflexa-cliproxy", ":8317", "127.0.0.1:8432:"]) expect(out.linuxDirect).not.toContain(absent);
    });
});

// The compose file lives in the data root, with the Postgres data and the proxy credentials. A file of another stack
// there shows that two stacks share the root. `env` freezes the stack name at import, so a child process runs the write
// and the `down` with its own name, over a compose file that the child puts in its own data root. The engine is a fake
// binary that records each call, and a refused `down` must record none.
/** What a child finds at the compose path before it acts: the text of a file, a directory, a FIFO, or nothing. */
type ComposeInitial = string | { directory: true } | { fifo: true } | null;

// A directory is not a regular file to each user. A mode of 000 does not stop a read by root, thus a CI runner as root would pass.
const COMPOSE_DIRECTORY = { directory: true } as const;
// A read of a FIFO with no writer blocks the process, thus the check must refuse it before a read.
const COMPOSE_FIFO = { fifo: true } as const;

describe("the compose file of a data root that another stack owns", () => {
    const resultSchema = z.object({
        ok: z.boolean(),
        error: z.object({ type: z.string(), message: z.string() }).nullable(),
        composePath: z.string(),
        after: z.string().nullable(),
        afterIsDirectory: z.boolean(),
        afterIsFifo: z.boolean(),
    });

    let engineDir = "";
    beforeEach(() => {
        engineDir = mkdtempSync(join(tmpdir(), "inflexa-compose-engine-"));
        writeFileSync(join(engineDir, "docker"), `#!/bin/sh\nprintf '%s\\n' "$*" >> '${join(engineDir, "calls.txt")}'\nexit 0\n`);
        chmodSync(join(engineDir, "docker"), 0o755);
    });
    afterEach(() => {
        rmSync(engineDir, { recursive: true, force: true });
    });

    /** The engine calls that the fake binary recorded, one text for each call. */
    function engineCalls(): string[] {
        const path = join(engineDir, "calls.txt");
        return existsSync(path)
            ? readFileSync(path, "utf8")
                  .split("\n")
                  .filter((line) => line !== "")
            : [];
    }

    async function run(
        action: "write" | "down",
        stackName: string | null,
        initial: ComposeInitial,
        dataDir: string | null = null,
    ): Promise<z.infer<typeof resultSchema>> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } = await import("node:fs");
            const { dirname } = await import("node:path");
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const { runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
            const compose = await import(${JSON.stringify(srcPath("modules/infra/compose.ts"))});
            runtimes.docker.bin = ${JSON.stringify(join(engineDir, "docker"))};
            const initial = ${JSON.stringify(initial)};
            if (initial !== null) {
                mkdirSync(dirname(env.composeFilePath), { recursive: true });
                if (typeof initial === "string") writeFileSync(env.composeFilePath, initial);
                else if ("directory" in initial) mkdirSync(env.composeFilePath);
                else {
                    const made = Bun.spawnSync(["mkfifo", env.composeFilePath]);
                    if (made.exitCode !== 0) throw new Error("mkfifo failed: " + made.stderr.toString());
                }
            }
            const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
            const result = ${JSON.stringify(action)} === "write" ? compose.writeComposeFile(conn, "cliproxy") : await compose.composeDown(runtimes.docker);
            console.log(JSON.stringify({
                ok: result.isOk(),
                error: result.isErr() ? { type: result.error.type, message: result.error.message } : null,
                composePath: env.composeFilePath,
                after: existsSync(env.composeFilePath) && statSync(env.composeFilePath).isFile() ? readFileSync(env.composeFilePath, "utf8") : null,
                afterIsDirectory: existsSync(env.composeFilePath) && statSync(env.composeFilePath).isDirectory(),
                afterIsFifo: existsSync(env.composeFilePath) && statSync(env.composeFilePath).isFIFO(),
            }));
        `;
        const vars: Record<string, string> = { INFLEXA_STACK_NAME: stackName ?? "" };
        if (dataDir !== null) vars.INFLEXA_DATA_DIR = dataDir;
        const child = await runStackChild(script, { vars, killAfterMs: CHILD_KILL_MS });
        expect(child.stderr).toBe("");
        expect(child.exitCode).toBe(0);
        return parsedJson(child.stdout, resultSchema);
    }

    const QUOTED_A = 'name: "inflexa-a"\nservices:\n';
    const UNQUOTED_A = "name: inflexa-a\nservices:\n";
    /** The refusal of a path that is not a regular file: a directory or a FIFO. */
    function notRegularMessage(composePath: string): string {
        return `The compose file ${JSON.stringify(composePath)} is not a file of the CLI (it is not a regular file), thus its stack is not known. Delete it.`;
    }
    /** Below the timeout of a test that runs one child, so a child that blocks fails its assertions and does not stay. */
    const CHILD_KILL_MS = 8_000;

    for (const [form, file] of [
        ["a quoted", QUOTED_A],
        ["an unquoted", UNQUOTED_A],
    ] as const) {
        test(`writing refuses ${form} name of another stack, names the file, both names and the two ways out, and leaves the file as it was (scenario: A second stack on the data root of the first stack is refused)`, async () => {
            const out = await run("write", "inflexa-b", file);
            expect(out.ok).toBe(false);
            expect(out.error?.type).toBe("data_root_conflict");
            const message = out.error?.message ?? "";
            expect(message).toContain(`The compose file ${JSON.stringify(out.composePath)} belongs to the stack "inflexa-a"`);
            expect(message).toContain('this process runs the stack "inflexa-b"');
            expect(message).toContain("XDG_DATA_HOME");
            expect(message).toContain("Give this stack its own data home and config home (an absolute XDG_DATA_HOME and XDG_CONFIG_HOME). ");
            expect(message).not.toContain("INFLEXA_DATA_DIR");
            expect(message).toContain("run `INFLEXA_STACK_NAME=inflexa-a inflexa down`, then delete the compose file.");
            expect(out.after).toBe(file);
        });

        test(`down refuses ${form} name of another stack before any engine call, and leaves the file as it was`, async () => {
            const out = await run("down", "inflexa-b", file);
            expect(out.ok).toBe(false);
            expect(out.error?.type).toBe("data_root_conflict");
            expect(out.error?.message).toContain(`The compose file ${JSON.stringify(out.composePath)} belongs to the stack "inflexa-a"`);
            expect(out.error?.message).toContain("run `INFLEXA_STACK_NAME=inflexa-a inflexa down`, then delete the compose file.");
            expect(engineCalls()).toEqual([]);
            expect(out.after).toBe(file);
        });
    }

    test("a refusal also holds against the default dev name: a file of inflexa-a, no variable", async () => {
        const out = await run("write", null, QUOTED_A);
        expect(out.error?.type).toBe("data_root_conflict");
        expect(out.error?.message).toContain('this process runs the stack "inflexa-dev"');
        expect(out.after).toBe(QUOTED_A);
    });

    for (const [form, file] of [
        ["quoted", 'name: "inflexa-b"\nservices:\n'],
        ["unquoted", "name: inflexa-b\nservices:\n"],
    ] as const) {
        test(`the same ${form} name passes: the write replaces the file, and down calls the engine (scenario: The same name and a missing file pass)`, async () => {
            const written = await run("write", "inflexa-b", file);
            expect(written.error).toBeNull();
            expect(written.ok).toBe(true);
            expect(written.after).not.toBe(file);
            expect(written.after).toContain('\nname: "inflexa-b"\nservices:\n');

            const down = await run("down", "inflexa-b", file);
            expect(down.error).toBeNull();
            expect(down.ok).toBe(true);
            const calls = engineCalls();
            expect(calls).toHaveLength(1);
            expect(calls[0]).toContain(`compose -p inflexa-b -f ${down.composePath} down`);
        });
    }

    test("the unquoted form of the default dev name passes, and the write quotes it", async () => {
        const out = await run("write", null, "name: inflexa-dev\nservices:\n");
        expect(out.error).toBeNull();
        expect(out.after).toContain('\nname: "inflexa-dev"\nservices:\n');
    });

    test("a missing file passes: the write makes the file, and down calls the engine", async () => {
        const written = await run("write", "inflexa-b", null);
        expect(written.error).toBeNull();
        expect(written.after).toContain('\nname: "inflexa-b"\nservices:\n');

        const down = await run("down", "inflexa-b", null);
        expect(down.error).toBeNull();
        expect(down.ok).toBe(true);
        expect(engineCalls()).toHaveLength(1);
    });

    test("a file saved with CRLF line ends and the same name is not refused, quoted or unquoted", async () => {
        for (const file of ['name: "inflexa-b"\r\nservices:\r\n', "name: inflexa-b\r\nservices:\r\n"]) {
            const out = await run("write", "inflexa-b", file);
            expect(out.error).toBeNull();
            expect(out.after).toContain('\nname: "inflexa-b"\nservices:\n');
        }
    });

    // `inflexa down --delete-data` asks the person to type a phrase. A refusal must come before the prompt, and before any
    // engine call that changes a container. The fake engine answers each call with success and records it.
    async function downInChild(
        stackName: string,
        initial: string | typeof COMPOSE_DIRECTORY,
        deleteData: boolean,
    ): Promise<{ exitCode: number; stdout: string; stderr: string; path: string }> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { mkdirSync, writeFileSync } = await import("node:fs");
            const { dirname } = await import("node:path");
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const { runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
            const { down } = await import(${JSON.stringify(srcPath("modules/infra/lifecycle.ts"))});
            runtimes.docker.bin = ${JSON.stringify(join(engineDir, "docker"))};
            const initial = ${JSON.stringify(initial)};
            mkdirSync(dirname(env.composeFilePath), { recursive: true });
            if (typeof initial === "string") writeFileSync(env.composeFilePath, initial);
            else mkdirSync(env.composeFilePath);
            console.log("COMPOSE_PATH=" + env.composeFilePath);
            await down({ deleteData: ${JSON.stringify(deleteData)} });
        `;
        const child = await runStackChild(script, {
            vars: { INFLEXA_STACK_NAME: stackName },
            configText: JSON.stringify({ telemetry: false, runtime: "docker" }),
        });
        const path =
            child.stdout
                .split("\n")
                .find((line) => line.startsWith("COMPOSE_PATH="))
                ?.slice("COMPOSE_PATH=".length) ?? "";
        return { ...child, path };
    }

    test("inflexa down --delete-data with the file of another stack prints the refusal, exits 1, and neither asks nor calls compose", async () => {
        const out = await downInChild("inflexa-b", QUOTED_A, true);
        expect(out.stderr).toContain(
            `The compose file ${JSON.stringify(out.path)} belongs to the stack "inflexa-a", but this process runs the stack "inflexa-b".`,
        );
        expect(out.stderr).toContain("run `INFLEXA_STACK_NAME=inflexa-a inflexa down`, then delete the compose file.");
        expect(out.exitCode).toBe(1);
        expect(out.stdout).not.toContain("permanently delete");
        expect(out.stdout).not.toContain("Aborted");
        expect(out.stdout).not.toContain("Stopping inflexa containers");
        expect(engineCalls().filter((call) => call.includes("compose"))).toEqual([]);
    });

    test("inflexa down --delete-data with the file of the same name reaches the prompt (control)", async () => {
        const out = await downInChild("inflexa-b", 'name: "inflexa-b"\nservices:\n', true);
        expect(out.stdout).toContain("This will permanently delete:");
        expect(out.stderr).not.toContain("belongs to the stack");
    });

    // With no `runtime` in config.json, `ensureRuntime` probes the engine with `info` and pins the runtime that answers
    // in config.json. A refusal must come before that probe and that write.
    async function lifecycleWithNoRuntimePin(
        action: "up" | "down",
        stackName: string,
        initial: string,
    ): Promise<{ exitCode: number; stdout: string; stderr: string; path: string; configWritten: boolean }> {
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { existsSync, mkdirSync, writeFileSync } = await import("node:fs");
            const { dirname } = await import("node:path");
            const { env } = await import(${JSON.stringify(srcPath("lib/env.ts"))});
            const { runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
            const { down, up } = await import(${JSON.stringify(srcPath("modules/infra/lifecycle.ts"))});
            runtimes.docker.bin = ${JSON.stringify(join(engineDir, "docker"))};
            mkdirSync(dirname(env.composeFilePath), { recursive: true });
            writeFileSync(env.composeFilePath, ${JSON.stringify(initial)});
            console.log("COMPOSE_PATH=" + env.composeFilePath);
            if (${JSON.stringify(action)} === "up") process.exitCode = (await up()) ? 0 : 1;
            else await down({ deleteData: false });
            console.log("CONFIG_WRITTEN=" + existsSync(env.configPath));
        `;
        const child = await runStackChild(script, { vars: { INFLEXA_STACK_NAME: stackName }, killAfterMs: CHILD_KILL_MS });
        const line = (prefix: string): string =>
            child.stdout
                .split("\n")
                .find((text) => text.startsWith(prefix))
                ?.slice(prefix.length) ?? "";
        return { ...child, path: line("COMPOSE_PATH="), configWritten: line("CONFIG_WRITTEN=") === "true" };
    }

    for (const action of ["up", "down"] as const) {
        test(`inflexa ${action} with the file of another stack refuses before the runtime gate: exit 1, no config.json, no engine call (scenario: A second stack on the data root of the first stack is refused)`, async () => {
            const out = await lifecycleWithNoRuntimePin(action, "inflexa-b", QUOTED_A);
            expect(out.stderr).toContain(
                `The compose file ${JSON.stringify(out.path)} belongs to the stack "inflexa-a", but this process runs the stack "inflexa-b".`,
            );
            expect(out.exitCode).toBe(1);
            expect(out.configWritten).toBe(false);
            expect(out.stdout).not.toContain("saving it as the container runtime");
            expect(engineCalls()).toEqual([]);
        });
    }

    test("inflexa down with the file of the same name and no runtime pin passes the runtime gate: it pins the runtime in config.json and calls compose down (control)", async () => {
        const out = await lifecycleWithNoRuntimePin("down", "inflexa-b", 'name: "inflexa-b"\nservices:\n');
        expect(out.stderr).toBe("");
        expect(out.exitCode).toBe(0);
        expect(out.configWritten).toBe(true);
        expect(out.stdout).toContain("saving it as the container runtime");
        expect(engineCalls()).toEqual(["info", "rm --force inflexa-b-reader", `compose -p inflexa-b -f ${out.path} down`]);
    });

    test("inflexa down --delete-data with a compose file of no recognized name line prints the refusal, exits 1, and neither asks nor calls compose (scenario: A compose file with no recognized name line is refused)", async () => {
        const out = await downInChild("inflexa-b", "name:\tinflexa-b\nservices:\n", true);
        expect(out.stderr).toContain(
            `The compose file ${JSON.stringify(out.path)} has no top-level \`name: <stack>\` line, thus its stack is not known. Stop its containers, then delete the file.`,
        );
        expect(out.exitCode).toBe(1);
        expect(out.stdout).not.toContain("permanently delete");
        expect(out.stdout).not.toContain("Stopping inflexa containers");
        expect(engineCalls().filter((call) => call.includes("compose"))).toEqual([]);
    });

    for (const action of ["write", "down"] as const) {
        test(`${action} refuses a directory at the compose path as not a file of the CLI, names the file, calls no engine, and leaves the path as it was (scenario: An unreadable compose file is refused)`, async () => {
            const out = await run(action, "inflexa-b", COMPOSE_DIRECTORY);
            expect(out.ok).toBe(false);
            expect(out.error?.type).toBe("data_root_conflict");
            expect(out.error?.message).toBe(notRegularMessage(out.composePath));
            expect(engineCalls()).toEqual([]);
            expect(out.afterIsDirectory).toBe(true);
        });

        test.skipIf(process.platform === "win32")(
            `${action} refuses a FIFO at the compose path without a read that blocks, calls no engine, and leaves the FIFO (scenario: An unreadable compose file is refused)`,
            async () => {
                const out = await run(action, "inflexa-b", COMPOSE_FIFO);
                expect(out.ok).toBe(false);
                expect(out.error).toEqual({
                    type: "data_root_conflict",
                    message: notRegularMessage(out.composePath),
                });
                expect(engineCalls()).toEqual([]);
                expect(out.afterIsFifo).toBe(true);
            },
            CHILD_KILL_MS + 4_000,
        );
    }

    test("inflexa down with a directory at the compose path prints the refusal, exits 1, and neither asks nor calls compose (scenario: An unreadable compose file is refused)", async () => {
        const out = await downInChild("inflexa-b", COMPOSE_DIRECTORY, true);
        expect(out.stderr).toContain(notRegularMessage(out.path));
        expect(out.exitCode).toBe(1);
        expect(out.stdout).not.toContain("permanently delete");
        expect(out.stdout).not.toContain("Stopping inflexa containers");
        expect(engineCalls().filter((call) => call.includes("compose"))).toEqual([]);
    });

    // ESC, DEL, and a bidi override in the data root. The path comes from the environment, and a terminal acts on each.
    test("the refusal gives the path of the compose file with each control character escaped, for another stack and for a directory at the compose path", async () => {
        const dataDir = join(engineDir, "root\u001b[31m\u007fx‮y");
        const shownDir = `${engineDir}/${String.raw`root\u001b[31m\u{7f}x\u{202e}y`}`;
        for (const initial of [QUOTED_A, COMPOSE_DIRECTORY]) {
            rmSync(dataDir, { recursive: true, force: true });
            const out = await run("write", "inflexa-b", initial, dataDir);
            expect(dirname(out.composePath)).toBe(dataDir);
            const message = out.error?.message ?? "";
            expect(message).toContain(`compose file "${shownDir}/${basename(out.composePath)}"`);
            expect(message.split("").every((char) => char >= " " && char <= "~")).toBe(true);
        }
    });
});

// The guard runs in the process of the test too: the stack name there is the one of the preload, and the compose file is in the
// sandbox. `postgresRootConflict` runs it first, so each early gate refuses before an engine call.
describe("composeFileConflict and postgresRootConflict", () => {
    const spies: Array<{ mockRestore: () => void }> = [];
    const OWN_NAME = env.stackName;

    function writeCompose(text: string): void {
        assertTestSandbox(env.composeFilePath);
        mkdirSync(dirname(env.composeFilePath), { recursive: true });
        writeFileSync(env.composeFilePath, text);
    }
    function removeCompose(): void {
        assertTestSandbox(env.composeFilePath);
        rmSync(env.composeFilePath, { recursive: true, force: true });
    }
    beforeEach(removeCompose);
    afterEach(() => {
        for (const spy of spies.splice(0)) spy.mockRestore();
        removeCompose();
    });

    function recordEngine(): string[][] {
        const calls: string[][] = [];
        spies.push(
            spyOn(container, "capture").mockImplementation((_rt, args) => {
                calls.push(args);
                return Promise.resolve({ code: 1, stdout: "", stderr: "" });
            }),
        );
        return calls;
    }

    function expectedMessage(owner: string): string {
        return (
            `The compose file ${JSON.stringify(env.composeFilePath)} belongs to the stack "${owner}", but this process runs the stack "${OWN_NAME}". ` +
            "Two stacks must not share a data root. Give this stack its own data home and config home (an absolute XDG_DATA_HOME and XDG_CONFIG_HOME). " +
            `To rename the stack of this data root, run \`INFLEXA_STACK_NAME=${owner} inflexa down\`, then delete the compose file.`
        );
    }

    test("the file of another stack gives the exact message, with the rename command of the old name", () => {
        writeCompose('name: "inflexa-a"\nservices:\n');
        expect(compose.composeFileConflict()).toBe(expectedMessage("inflexa-a"));
        writeCompose("name: inflexa-a\nservices:\n");
        expect(compose.composeFileConflict()).toBe(expectedMessage("inflexa-a"));
    });

    test("a missing file and the same name, quoted or unquoted, give no conflict", () => {
        expect(compose.composeFileConflict()).toBeNull();
        for (const text of [`name: "${OWN_NAME}"\nservices:\n`, `name: ${OWN_NAME}\nservices:\n`]) {
            writeCompose(text);
            expect(compose.composeFileConflict()).toBeNull();
        }
    });

    // Each spelling names the own stack where it names one, thus only the shape of the line can cause the refusal.
    const UNRECOGNIZED_NAME_LINES: ReadonlyArray<readonly [string, string]> = [
        ["an empty file", ""],
        ["no name key", "services:\n"],
        ["a tab after the colon", `name:\t${OWN_NAME}\nservices:\n`],
        ["a space before the colon", `name : ${OWN_NAME}\nservices:\n`],
        ["the value on the next line", `name:\n  ${OWN_NAME}\nservices:\n`],
        ["an empty value", "name: \nservices:\n"],
        ["an empty value with a CRLF line end", "name: \r\nservices:\r\n"],
        ["two name lines", `name: ${OWN_NAME}\nname: ${OWN_NAME}\nservices:\n`],
    ];

    test("a compose file with no recognized top-level name line is refused by the check, the write, down, and postgresRootConflict with zero engine calls, and stays as it was (scenario: A compose file with no recognized name line is refused)", async () => {
        const message =
            `The compose file ${JSON.stringify(env.composeFilePath)} has no top-level \`name: <stack>\` line, thus its stack is not known. ` +
            "Stop its containers, then delete the file.";
        const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
        for (const [form, text] of UNRECOGNIZED_NAME_LINES) {
            writeCompose(text);
            const calls = recordEngine();
            expect(compose.composeFileConflict(), form).toBe(message);
            expect(writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr(), form).toEqual({ type: "data_root_conflict", message });
            expect((await compose.composeDown(runtimes.docker))._unsafeUnwrapErr(), form).toEqual({ type: "data_root_conflict", message });
            expect(await compose.postgresRootConflict(runtimes.docker), form).toBe(message);
            expect(calls, form).toEqual([]);
            expect(readFileSync(env.composeFilePath, "utf8"), form).toBe(text);
            for (const spy of spies.splice(0)) spy.mockRestore();
        }
    });

    test("a nested `name:` key of a service or a volume is not a top-level name line: the generated files of each host pass", () => {
        writeCompose(`name: ${OWN_NAME}\nservices:\n  db:\n    name: other\n  name: other\n`);
        expect(compose.composeFileConflict()).toBeNull();
        // The Windows file declares its named volume with an indented `name:` line under the top-level one.
        for (const host of [windowsHost, quotedPosixHost]) {
            const yaml = generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy", host);
            writeCompose(yaml);
            expect(compose.composeFileConflict(), host.platform).toBeNull();
        }
        expect(generateComposeFile({ ...resolvePostgresAddress(), password: "test-password" }, "cliproxy", windowsHost)).toContain(
            `\n    name: ${POSTGRES_VOLUME_NAME}\n`,
        );
    });

    test("a file saved with CRLF line ends gives no false conflict, and a CRLF owner is named without the carriage return", () => {
        for (const text of [`name: "${OWN_NAME}"\r\nservices:\r\n`, `name: ${OWN_NAME}\r\nservices:\r\n`]) {
            writeCompose(text);
            expect(compose.composeFileConflict()).toBeNull();
        }
        writeCompose('name: "inflexa-a"\r\nservices:\r\n');
        expect(compose.composeFileConflict()).toBe(expectedMessage("inflexa-a"));
    });

    test("an owner that is not a stack name is printed escaped, and the message has no rename command with the variable", () => {
        const owners: ReadonlyArray<readonly [string, string]> = [
            ["a\u001b[31mb", String.raw`a\u001b[31mb`],
            ["a\u007fb", String.raw`a\u{7f}b`],
            ["a\u009bb", String.raw`a\u{9b}b`],
            ["a‮b", String.raw`a\u{202e}b`],
            ["näme", String.raw`n\u{e4}me`],
            ["Bad Name", "Bad Name"],
            ["a".repeat(65), "a".repeat(65)],
        ];
        for (const [owner, shown] of owners) {
            writeCompose(`name: "${owner}"\nservices:\n`);
            const message = compose.composeFileConflict() ?? "";
            expect(message, shown).toContain(`belongs to the stack "${shown}", but`);
            expect(message, shown).toContain("To rename the stack of this data root, stop its containers, then delete the compose file.");
            expect(message, shown).not.toContain("INFLEXA_STACK_NAME=");
            expect(
                message.split("").every((char) => char >= " " && char <= "~"),
                shown,
            ).toBe(true);
        }
    });

    test("postgresRootConflict returns the message of the file of another stack with zero engine calls", async () => {
        writeCompose('name: "inflexa-a"\nservices:\n');
        const calls = recordEngine();
        expect(await compose.postgresRootConflict(runtimes.docker)).toBe(expectedMessage("inflexa-a"));
        expect(calls).toEqual([]);
    });

    test("a directory at the compose path is refused by the check, the write, down, and postgresRootConflict with zero engine calls, and stays as it was (scenario: An unreadable compose file is refused)", async () => {
        assertTestSandbox(env.composeFilePath);
        mkdirSync(env.composeFilePath, { recursive: true });
        const calls = recordEngine();
        const message = compose.composeFileConflict() ?? "";
        expect(message).toBe(
            `The compose file ${JSON.stringify(env.composeFilePath)} is not a file of the CLI (it is not a regular file), thus its stack is not known. Delete it.`,
        );
        const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
        expect(writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
        expect((await compose.composeDown(runtimes.docker))._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
        expect(await compose.postgresRootConflict(runtimes.docker)).toBe(message);
        expect(calls).toEqual([]);
        expect(statSync(env.composeFilePath).isDirectory()).toBe(true);
        expect(readdirSync(env.composeFilePath)).toEqual([]);
    });

    /** A file of the own stack, padded with a YAML comment to `bytes` bytes, thus only its size can cause a refusal. */
    function ownFileOfSize(bytes: number): string {
        const head = `name: "${OWN_NAME}"\nservices:\n#`;
        return `${head}${"x".repeat(bytes - head.length - 1)}\n`;
    }

    test("a compose file of more than 64 KiB is refused by the check, the write, down, and postgresRootConflict with the size and zero engine calls, and stays as it was (scenario: An unreadable compose file is refused)", async () => {
        const text = ownFileOfSize(64 * 1024 + 1);
        writeCompose(text);
        expect(statSync(env.composeFilePath).size).toBe(65537);
        const calls = recordEngine();
        const message = `The compose file ${JSON.stringify(env.composeFilePath)} is not a file of the CLI (it holds 65537 bytes, more than 65536), thus its stack is not known. Delete it.`;
        expect(compose.composeFileConflict()).toBe(message);
        const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
        expect(writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
        expect((await compose.composeDown(runtimes.docker))._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
        expect(await compose.postgresRootConflict(runtimes.docker)).toBe(message);
        expect(calls).toEqual([]);
        expect(readFileSync(env.composeFilePath, "utf8")).toBe(text);
    });

    // A symbolic link to itself fails the stat with ELOOP, and a file of mode 000 passes the stat and fails the read. Each is an
    // error that a person can repair, thus the message names the cause and does not call the file foreign.
    test.skipIf(process.platform === "win32")(
        "a stat error other than ENOENT refuses with the cause and the advice to make the file readable, with zero engine calls (scenario: An unreadable compose file is refused)",
        async () => {
            assertTestSandbox(env.composeFilePath);
            mkdirSync(dirname(env.composeFilePath), { recursive: true });
            symlinkSync(env.composeFilePath, env.composeFilePath);
            const calls = recordEngine();
            const message = compose.composeFileConflict() ?? "";
            expect(message).toStartWith(`Cannot read the compose file ${JSON.stringify(env.composeFilePath)}, thus its stack is not known: "`);
            expect(message).toContain("ELOOP");
            expect(message).toEndWith('". Make the file readable, or delete it.');
            const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
            expect(writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
            expect((await compose.composeDown(runtimes.docker))._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
            expect(calls).toEqual([]);
            expect(lstatSync(env.composeFilePath).isSymbolicLink()).toBe(true);
        },
    );

    // Root reads a file of mode 000, thus the read would pass and the test would prove nothing.
    test.skipIf(process.platform === "win32" || process.getuid?.() === 0)(
        "a read error after the stat refuses with the cause and the advice to make the file readable, and the file stays as it was (scenario: An unreadable compose file is refused)",
        async () => {
            const text = `name: "${OWN_NAME}"\nservices:\n`;
            writeCompose(text);
            chmodSync(env.composeFilePath, 0o000);
            try {
                const calls = recordEngine();
                const message = compose.composeFileConflict() ?? "";
                expect(message).toStartWith(`Cannot read the compose file ${JSON.stringify(env.composeFilePath)}, thus its stack is not known: "`);
                expect(message).toContain("EACCES");
                expect(message).toEndWith('". Make the file readable, or delete it.');
                const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
                expect(writeComposeFile(conn, "cliproxy")._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
                expect((await compose.composeDown(runtimes.docker))._unsafeUnwrapErr()).toEqual({ type: "data_root_conflict", message });
                expect(calls).toEqual([]);
                expect(statSync(env.composeFilePath).mode & 0o777).toBe(0o000);
            } finally {
                chmodSync(env.composeFilePath, 0o600);
            }
            expect(readFileSync(env.composeFilePath, "utf8")).toBe(text);
        },
    );

    test("a compose file of exactly 64 KiB with the own name line passes the check and the write", () => {
        writeCompose(ownFileOfSize(64 * 1024));
        expect(statSync(env.composeFilePath).size).toBe(65536);
        expect(compose.composeFileConflict()).toBeNull();
        const conn = { host: "localhost", port: 8434, database: "inflexa", user: "inflexa", password: "inflexa" };
        writeComposeFile(conn, "cliproxy")._unsafeUnwrap();
        expect(readFileSync(env.composeFilePath, "utf8")).toContain(`\nname: "${OWN_NAME}"\nservices:\n`);
    });

    test("postgresRootConflict with the file of the same name goes on to the engine inspect, as before", async () => {
        writeCompose(`name: "${OWN_NAME}"\nservices:\n`);
        const calls = recordEngine();
        expect(await compose.postgresRootConflict(runtimes.docker)).toBeNull();
        expect(calls).toHaveLength(1);
        expect(calls[0]?.slice(0, 2)).toEqual(["container", "inspect"]);
    });
});
