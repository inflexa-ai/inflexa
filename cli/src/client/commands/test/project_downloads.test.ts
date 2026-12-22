import { afterEach, beforeEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";

import { runCliAsync } from "../../../test_support/cli.ts";
import { freshDb } from "../../../test_support/db.ts";
import { awaitOk } from "../../../test_support/result.ts";
import { startTestServer, type TestServer } from "../../../test_support/server.ts";
import { realTempDir } from "../../../test_support/temp_dir.ts";
import { createAnalysis } from "../../analyses.ts";

let server: TestServer;
let base = "";

beforeEach(() => {
    freshDb();
    server = startTestServer();
    base = realTempDir("inflexa-downloads-");
});

afterEach(async () => {
    await server.stop();
    rmSync(base, { recursive: true, force: true });
});

test("scenario: `project downloads show` prints the default folder and makes none, and `set` takes a folder relative to the working directory", async () => {
    const dir = join(base, "trial");
    mkdirSync(join(dir, "refs"), { recursive: true });
    await awaitOk(createAnalysis({ name: "rna", folder: dir }, server.clientOpts));
    const run = (...args: string[]): ReturnType<typeof runCliAsync> => runCliAsync(["project", "downloads", ...args], { cwd: dir, env: server.childEnv });

    const shown = await run("show");
    expect(shown).toMatchObject({ exitCode: 0, stdout: `${join(dir, "downloads")}\n` });
    expect(existsSync(join(dir, "downloads"))).toBe(false);

    const chosen = `${JSON.stringify({ path: join(dir, "refs"), set: true }, null, 2)}\n`;
    expect((await run("set", "refs")).exitCode).toBe(0);
    expect((await run("show", "--json")).stdout).toBe(chosen);

    const refused = await run("set", "/");
    expect(refused.exitCode).toBe(1);
    expect(refused.stderr).toContain("/: ");
    expect((await run("show", "--json")).stdout).toBe(chosen);
});
