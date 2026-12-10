import { afterEach, describe, expect, test } from "bun:test";
import { rmSync } from "node:fs";

import { env } from "../../lib/env.ts";
import { readConfig } from "../../lib/config.ts";
import { runCliAsync } from "../../test_support/cli.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { cliServerScope } from "../../test_support/server.ts";

// The server of each test stays in the phase `starting`, as a server that a command starts is during its boot.
const e2e = cliServerScope();

afterEach(() => {
    assertTestSandbox(env.agentsDir);
    rmSync(env.agentsDir, { recursive: true, force: true });
    rmSync(env.configPath, { force: true });
});

describe("the role commands while the server boots (e2e)", () => {
    test("inflexa agent clone --use makes the clone the active agent of its role", async () => {
        const result = await runCliAsync(["agent", "clone", "planner", "lab-planner", "--use"], { env: e2e.server().childEnv });

        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('The planner agent is "lab-planner".');
        expect(readConfig().roles).toEqual({ planner: "lab-planner" });
    });

    test("inflexa agent use makes an agent the active agent of its role", async () => {
        expect((await runCliAsync(["agent", "clone", "planner", "lab-planner"], { env: e2e.server().childEnv })).exitCode).toBe(0);

        const result = await runCliAsync(["agent", "use", "lab-planner"], { env: e2e.server().childEnv });

        expect(result.stderr).toBe("");
        expect(result.exitCode).toBe(0);
        expect(result.stdout).toContain('The planner agent is "lab-planner".');
        expect(readConfig().roles).toEqual({ planner: "lab-planner" });
    });
});
