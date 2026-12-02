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
