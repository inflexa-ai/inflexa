import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { z } from "zod";

import { readConfig, writeConfig } from "../../../lib/config.ts";
import { runtimes } from "../../../lib/container.ts";
import { env } from "../../../lib/env.ts";
import { parsedJson } from "../../../test_support/json.ts";
import { assertTestSandbox } from "../../../test_support/sandbox.ts";
import { runStackChild, srcPath } from "../../../test_support/stack_child.ts";
import { readCredentialVerdict } from "../credential_state.ts";
import { managementKeyPath } from "../proxy_config.ts";

// `readCredentialVerdict` runs `docker exec` and reads the HTTP answer from its stdout. The test points the docker
// binary at a fake that is ready (`info`) and prints a chosen answer for `exec`, so the check of the status line
// runs as it does against a real proxy.

const realBin = runtimes.docker.bin;
let dir = "";

beforeEach(() => {
    assertTestSandbox(env.configPath);
    assertTestSandbox(managementKeyPath());
    dir = mkdtempSync(join(tmpdir(), "credstate-"));
    const bin = join(dir, "docker");
    writeFileSync(
        bin,
        `#!/bin/sh
case "$1" in
  info) exit 0 ;;
  exec) printf '%s\\n' "$@" > '${join(dir, "exec-args.txt")}'; cat '${join(dir, "answer.txt")}'; exit 0 ;;
esac
exit 1
`,
    );
    chmodSync(bin, 0o755);
    runtimes.docker.bin = bin;
    writeConfig({ ...readConfig(), runtime: "docker" })._unsafeUnwrap();
    mkdirSync(dirname(managementKeyPath()), { recursive: true });
    writeFileSync(managementKeyPath(), "management-key\n");
});

afterEach(() => {
    assertTestSandbox(env.configPath);
    assertTestSandbox(managementKeyPath());
    runtimes.docker.bin = realBin;
    rmSync(env.configPath, { force: true });
    rmSync(managementKeyPath(), { force: true });
    rmSync(dir, { recursive: true, force: true });
});

const BODY = '{"files":[]}';

/** The result of a read when the proxy prints `answer`. */
async function readAnswer(answer: string) {
    writeFileSync(join(dir, "answer.txt"), answer);
    return readCredentialVerdict();
}

describe("readCredentialVerdict — the status line of the management API", () => {
    test("HTTP/1.0 and HTTP/1.1 with status 200 are a good answer", async () => {
        for (const version of ["HTTP/1.0", "HTTP/1.1"]) {
            const result = await readAnswer(`${version} 200 OK\r\nContent-Type: application/json\r\n\r\n${BODY}`);
            expect(result._unsafeUnwrap()).toEqual({ kind: "unknown" });
        }
    });

    test("any other version is a bad response that names the status line", async () => {
        for (const version of ["HTTP/1.2", "HTTP/2.0", "HTTP/1.", "HTTP/1.10", "http/1.1", "XHTTP/1.1"]) {
            const status = `${version} 200 OK`;
            const result = await readAnswer(`${status}\r\n\r\n${BODY}`);
            expect(result._unsafeUnwrapErr()).toEqual({ type: "bad_response", detail: status });
        }
    });

    test("any other status is a bad response that names the status line", async () => {
        for (const status of ["HTTP/1.1 201 Created", "HTTP/1.1 2000 OK", "HTTP/1.1 200", "HTTP/1.1  200 OK", "HTTP/1.1 404 Not Found", " HTTP/1.1 200 OK"]) {
            const result = await readAnswer(`${status}\r\n\r\n${BODY}`);
            expect(result._unsafeUnwrapErr()).toEqual({ type: "bad_response", detail: status });
        }
    });

    test("an answer with no blank line after the head is a bad response", async () => {
        const result = await readAnswer("HTTP/1.1 200 OK\r\nContent-Type: application/json\r\n");
        expect(result._unsafeUnwrapErr()).toEqual({ type: "bad_response", detail: "HTTP/1.1 200 OK" });
    });

    test("a good status with a body that is not the auth-files list is a bad response", async () => {
        const result = await readAnswer("HTTP/1.1 200 OK\r\n\r\nnot json");
        expect(result._unsafeUnwrapErr()).toEqual({ type: "bad_response", detail: "unexpected auth-files body" });
    });
});

// An entry of `/v0/management/auth-files` as CLIProxyAPI v8.1.18 writes it for a Claude credential: the fields of
// buildAuthFileEntryLocked (internal/api/handlers/management/auth_files.go), with the status that its refresh left.
function v8Entry(fields: { status: string; status_message: string; disabled?: boolean; cooldowns?: { reason: string; retry_at: string }[] }) {
    return {
        id: "claude-user@example.com.json",
        name: "claude-user@example.com.json",
        type: "claude",
        provider: "claude",
        label: "user@example.com",
        disabled: false,
        unavailable: fields.status === "error",
        runtime_only: false,
        source: "file",
        ...fields,
    };
}

/** The result of a read when the proxy lists `files`. */
async function readFiles(files: readonly object[]) {
    return readAnswer(
        `HTTP/1.0 200 OK\r\nContent-Type: application/json; charset=utf-8\r\n\r\n${JSON.stringify({ files, observed_at: "2026-12-09T10:24:46Z" })}`,
    );
}

describe("readCredentialVerdict — the dead-login status messages of CLIProxyAPI v8.1.18", () => {
    test.each(["unauthorized (refresh token invalid)", "invalid grant (retrying)", "unauthorized", "invalid_grant"])(
        "scenario: A rejected refresh token is a dead login — `%s`",
        async (message) => {
            expect((await readFiles([v8Entry({ status: "error", status_message: message })]))._unsafeUnwrap()).toEqual({ kind: "login_dead" });
        },
    );

    test("scenario: A transient refresh failure is not a dead login — `token expired`", async () => {
        expect((await readFiles([v8Entry({ status: "error", status_message: "token expired" })]))._unsafeUnwrap()).toEqual({ kind: "unknown" });
    });

    test("scenario: One live credential keeps the verdict open", async () => {
        const files = [v8Entry({ status: "error", status_message: "unauthorized (refresh token invalid)" }), v8Entry({ status: "active", status_message: "" })];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "unknown" });
    });

    test("a disabled credential with a dead status gives no verdict", async () => {
        const files = [v8Entry({ status: "error", status_message: "unauthorized", disabled: true })];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "unknown" });
    });

    test("a disabled live credential beside a dead one does not keep the verdict open", async () => {
        const files = [v8Entry({ status: "active", status_message: "", disabled: true }), v8Entry({ status: "error", status_message: "unauthorized" })];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "login_dead" });
    });

    test.each(["unauthorized", "invalid_grant"])("a dead-login cooldown `%s` on a credential that is not in error is a dead login", async (reason) => {
        const files = [v8Entry({ status: "active", status_message: "", cooldowns: [{ reason, retry_at: "2026-12-09T12:00:00Z" }] })];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "login_dead" });
    });

    test("a dead-login message on a credential that is not in error gives no verdict", async () => {
        const files = [v8Entry({ status: "active", status_message: "unauthorized (refresh token invalid)" })];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "unknown" });
    });

    test("scenario: A rate limit gives the earliest retry time", async () => {
        const files = [
            v8Entry({ status: "active", status_message: "", cooldowns: [{ reason: "quota", retry_at: "2026-12-09T12:00:00Z" }] }),
            v8Entry({ status: "active", status_message: "", cooldowns: [{ reason: "credential_quota", retry_at: "2026-12-09T11:30:00Z" }] }),
        ];
        expect((await readFiles(files))._unsafeUnwrap()).toEqual({ kind: "rate_limited", retryAt: new Date("2026-12-09T11:30:00Z") });
    });
});

// The probe runs inside the container of the proxy, which listens on the port of the channel default whatever host port
// a variable names. A fake docker records the arguments of `exec`, which hold the script and the container name.
describe("readCredentialVerdict — the probe of the container", () => {
    test("in a dev build with no variable, the probe dials port 8318 of the dev container", async () => {
        expect((await readAnswer(`HTTP/1.1 200 OK\r\n\r\n${BODY}`)).isOk()).toBe(true);
        const args = readFileSync(join(dir, "exec-args.txt"), "utf8").split("\n");
        expect(args.some((arg) => arg.startsWith("exec 3<>/dev/tcp/127.0.0.1/8318 && "))).toBe(true);
        expect(args).toContain("inflexa-dev-cliproxy");
    });

    test("a custom host port and a custom name move the container name and not the port of the probe (scenario: A custom host port keeps the container port)", async () => {
        // The child uses the fake docker of this test, and a key file under its own data root.
        writeFileSync(join(dir, "answer.txt"), `HTTP/1.1 200 OK\r\n\r\n${BODY}`);
        const script = `
            await import(${JSON.stringify(srcPath("extensions/index.ts"))});
            const { mkdirSync, writeFileSync } = await import("node:fs");
            const { dirname } = await import("node:path");
            const { runtimes } = await import(${JSON.stringify(srcPath("lib/container.ts"))});
            const { managementKeyPath } = await import(${JSON.stringify(srcPath("modules/infra/proxy_config.ts"))});
            const { readCredentialVerdict } = await import(${JSON.stringify(srcPath("modules/infra/credential_state.ts"))});
            runtimes.docker.bin = ${JSON.stringify(join(dir, "docker"))};
            mkdirSync(dirname(managementKeyPath()), { recursive: true });
            writeFileSync(managementKeyPath(), "management-key\\n");
            console.log(JSON.stringify({ ok: (await readCredentialVerdict()).isOk() }));
        `;
        const run = await runStackChild(script, {
            vars: { INFLEXA_CLIPROXY_PORT: "9418", INFLEXA_STACK_NAME: "inflexa-b" },
            configText: JSON.stringify({ telemetry: false, runtime: "docker" }),
        });
        expect(run.stderr).toBe("");
        expect(run.exitCode).toBe(0);
        expect(parsedJson(run.stdout, z.object({ ok: z.boolean() }))).toEqual({ ok: true });
        const args = readFileSync(join(dir, "exec-args.txt"), "utf8").split("\n");
        expect(args.some((arg) => arg.startsWith("exec 3<>/dev/tcp/127.0.0.1/8318 && "))).toBe(true);
        expect(args.some((arg) => arg.includes("9418"))).toBe(false);
        expect(args).toContain("inflexa-b-cliproxy");
    });
});
