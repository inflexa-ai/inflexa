import { afterEach, beforeEach, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";

import { DEFAULT_STACK_VARS, STACK_VARS } from "../../test_support/own_stack.ts";
import { runStackChild, srcPath, stackChildEnv, type StackChildResult } from "../../test_support/stack_child.ts";
import { currentEngineRefusal, engineRefusal, env, stackPorts } from "../env.ts";

let bin = "";

// A fake engine that notes each call, thus no command of this file reaches a real one.
beforeEach(() => {
    bin = mkdtempSync(join(tmpdir(), "inflexa-fake-engine-"));
    for (const name of ["docker", "podman"]) {
        writeFileSync(join(bin, name), `#!/bin/sh\necho "$*" >> "${join(bin, "calls")}"\n`);
        chmodSync(join(bin, name), 0o755);
    }
});

afterEach(() => rmSync(bin, { recursive: true, force: true }));

const load = (path: string): string => `await import(${JSON.stringify(srcPath(path))})`;

const COMMANDS = {
    capture: `await container.capture(container.runtimes.docker, ["rm", "--force", "x"])`,
    "capture of podman": `await container.capture(container.runtimes.podman, ["rm", "--force", "x"])`,
    stream: `await container.stream(container.runtimes.docker, ["pull", "x"], () => undefined)`,
    inherit: `await container.inherit(container.runtimes.docker, ["compose", "down"])`,
    "the pull through the socket": `await container.pullImageThroughEngine("/nonexistent.sock", "x", () => undefined)`,
    "the provider login": `await (${load("modules/infra/setup.ts")}).loginProvider(container.runtimes.docker, "claude", { onAuthorize: () => undefined })`,
    "the credential check": `
        const { mkdirSync, writeFileSync } = await import("node:fs");
        const { dirname } = await import("node:path");
        const { managementKeyPath } = ${load("modules/infra/proxy_config.ts")};
        mkdirSync(dirname(managementKeyPath()), { recursive: true });
        writeFileSync(managementKeyPath(), "key\\n");
        await (${load("modules/infra/credential_state.ts")}).readCredentialVerdict()`,
    down: `await (${load("modules/infra/lifecycle.ts")}).down({ deleteData: false })`,
    up: `await (${load("modules/infra/lifecycle.ts")}).up()`,
};

function runCommand(command: string, vars: Record<string, string>): Promise<StackChildResult> {
    const script = `
        ${load("extensions/index.ts")};
        const container = ${load("lib/container.ts")};
        ${command};
    `;
    return runStackChild(script, {
        vars: { PATH: `${bin}${delimiter}${Bun.env.PATH ?? ""}`, ...vars },
        configText: JSON.stringify({ telemetry: false, runtime: "docker" }),
        killAfterMs: 20_000,
    });
}

const engineCalls = (): string | null => (existsSync(join(bin, "calls")) ? readFileSync(join(bin, "calls"), "utf8") : null);

async function expectRefused(command: string, vars: Record<string, string>, stack: string): Promise<void> {
    const child = await runCommand(command, vars);
    expect(engineCalls()).toBeNull();
    expect(child.stderr).toContain(`the stack "${stack}" belongs to the person`);
    expect(child.exitCode).not.toBe(0);
}

test("the process of a test has a stack and ports of its own (scenario: The process of a test)", () => {
    expect(env.stackName).toStartWith("inflexa-test-");
    const ports = [env.serverPort, env.cliproxyPort, env.postgresPort, env.searxngPort];
    expect(new Set(ports).size).toBe(4);
    for (const channel of ["development", "production"]) for (const port of Object.values(stackPorts(channel))) expect(ports).not.toContain(port);
    expect(currentEngineRefusal()).toBeNull();
});

test("the refusal names the stack that a command would reach", () => {
    const refused = (testRun: boolean, name: string, project?: string): boolean => engineRefusal(testRun, name, project) !== null;
    expect(["inflexa", "inflexa-dev"].map((name) => refused(true, name))).toEqual([true, true]);
    expect(["inflexa", "inflexa-dev"].map((name) => refused(false, name))).toEqual([false, false]);
    expect(refused(true, "inflexa-test-own")).toBe(false);
    expect(refused(true, "inflexa-test-own", "")).toBe(false);
    expect(refused(true, "inflexa-test-own", "inflexa-test-own")).toBe(false);
    expect(engineRefusal(true, "inflexa-test-own", "inflexa-dev")).toContain('the stack "inflexa-dev"');
    expect(engineRefusal(true, "inflexa-dev", "inflexa-test-own")).toContain('the stack "inflexa-dev"');
    expect(refused(false, "inflexa", "other")).toBe(false);
});

for (const [name, command] of Object.entries(COMMANDS)) {
    test.skipIf(process.platform === "win32").each([
        ["development", "inflexa-dev"],
        ["production", "inflexa"],
    ])(
        `${name} in a test on the default stack of a %s build runs no engine command (scenario: An engine command on a default stack)`,
        async (channel, stack) => {
            await expectRefused(command, { ...DEFAULT_STACK_VARS, INFLEXA_BUILD_CHANNEL: channel }, stack);
        },
    );
}

test.skipIf(process.platform === "win32").each([
    ["the default dev name", { INFLEXA_STACK_NAME: "inflexa-dev" }],
    ["a bad name, which leaves the default", { INFLEXA_STACK_NAME: "Bad Name" }],
    ["a compose project of the person (scenario: A compose project of the environment)", { COMPOSE_PROJECT_NAME: "inflexa-dev" }],
    ["the marker of the test sandbox and another NODE_ENV", { ...DEFAULT_STACK_VARS, NODE_ENV: "development" }],
])("a child with %s runs no engine command", async (_name, vars) => {
    await expectRefused(COMMANDS.capture, vars, "inflexa-dev");
});

test.skipIf(process.platform === "win32")("a compose project that a test sets after the import is refused too", async () => {
    await expectRefused(`process.env.COMPOSE_PROJECT_NAME = "inflexa-dev"; ${COMMANDS.capture}`, {}, "inflexa-dev");
});

test("a child of a test has a name and ports of its own", () => {
    const child = stackChildEnv("/nonexistent", {});
    const values = STACK_VARS.map((name) => child[name] ?? "");
    expect(new Set(values).size).toBe(STACK_VARS.length);
    for (const name of STACK_VARS) expect({ name, value: child[name] }).not.toEqual({ name, value: Bun.env[name] });
    for (const port of Object.values(stackPorts("development"))) expect(values).not.toContain(String(port));
});

test.skipIf(process.platform === "win32").each([
    ["a test with a stack of its own (scenario: An engine command on a stack of the test)", {}],
    ["a process that is no test (scenario: A person runs a command)", { ...DEFAULT_STACK_VARS, NODE_ENV: "", INFLEXA_TEST_SANDBOX: "" }],
])("%s runs its engine command", async (_name, vars) => {
    const child = await runCommand(COMMANDS.capture, vars);
    expect(child.stderr).toBe("");
    expect(engineCalls()).toBe("rm --force x\n");
});
