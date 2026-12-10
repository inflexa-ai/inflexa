import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";

import { readServerDiscovery } from "../../client/api.ts";
import { env } from "../../lib/env.ts";
import { instanceLockPath, SETUP_RUN_LOCK_KEY } from "../../lib/lock.ts";
import { present } from "../../lib/present.ts";
import { writeServerDiscovery } from "../../server/serve.ts";
import { assertTestSandbox } from "../../test_support/sandbox.ts";
import { cliServerScope } from "../../test_support/server.ts";
import { until } from "../../test_support/until.ts";

const ENTRY = join(import.meta.dir, "..", "..", "index.ts");

// The server of each test stays in the phase `starting`, as a server that a command starts is during its boot.
const e2e = cliServerScope();

afterEach(() => {
    assertTestSandbox(env.configPath);
    rmSync(env.configPath, { force: true });
    rmSync(instanceLockPath(SETUP_RUN_LOCK_KEY), { force: true });
});

/**
 * Start `inflexa setup --yes --embeddings off` against the server file `serverFile`. The PATH of the child is an empty
 * folder, thus no container engine is found: a setup that is not refused writes the embedding answer, then stops at the
 * runtime probe, and no container starts.
 */
function spawnSetup(serverFile: string): Bun.Subprocess<"ignore", "ignore", "pipe"> {
    const noTools = e2e.tmp("inflexa-no-tools-");
    return Bun.spawn([process.execPath, "run", ENTRY, "setup", "--yes", "--embeddings", "off"], {
        env: { ...Bun.env, INFLEXA_SERVER_FILE: serverFile, PATH: noTools },
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
    });
}

describe("inflexa setup and a server that boots (e2e)", () => {
    test("a server in `starting` refuses the run: exit 1 with the reason, no config write, and no marker (scenario: A setup run does not start while the server boots)", async () => {
        const child = spawnSetup(e2e.server().discoveryPath);
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

        expect(stderr).toContain(`An Inflexa server boots now (pid ${process.pid}).`);
        expect(code).toBe(1);
        expect(existsSync(env.configPath)).toBe(false);
        expect(existsSync(instanceLockPath(SETUP_RUN_LOCK_KEY))).toBe(false);
    });

    test("a run with no server passes the claim, writes, fails at the runtime probe, and removes its marker at its end", async () => {
        const child = spawnSetup(join(e2e.tmp("inflexa-no-server-"), "server.json"));
        const [code, stderr] = await Promise.all([child.exited, new Response(child.stderr).text()]);

        expect(stderr).toContain("No usable container runtime found");
        expect(code).toBe(1);
        expect(existsSync(env.configPath)).toBe(true);
        expect(existsSync(instanceLockPath(SETUP_RUN_LOCK_KEY))).toBe(false);
    });

    test("Ctrl+C while the run reads the server phase removes the marker of the run (scenario: Ctrl+C removes the marker)", async () => {
        // A listener that never answers keeps the run in its read of the phase, with the marker on disk.
        const hung = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Promise<Response>(() => undefined) });
        const discovery = present(readServerDiscovery(e2e.server().discoveryPath)._unsafeUnwrap());
        const serverFile = join(e2e.tmp("inflexa-hung-server-"), "server.json");
        writeServerDiscovery(serverFile, { ...discovery, port: present(hung.port) })._unsafeUnwrap();
        try {
            const child = spawnSetup(serverFile);
            // The start of a child can take longer than one second. The read of the phase then waits 2 s for the listener.
            await until(() => existsSync(instanceLockPath(SETUP_RUN_LOCK_KEY)), 10_000);
            expect(existsSync(instanceLockPath(SETUP_RUN_LOCK_KEY))).toBe(true);

            child.kill("SIGINT");
            await child.exited;

            // A SIGINT with no handler also gives `exited` 130, but with `signalCode` set and no exit code.
            expect(child.signalCode).toBeNull();
            expect(child.exitCode).toBe(130);
            expect(existsSync(instanceLockPath(SETUP_RUN_LOCK_KEY))).toBe(false);
            expect(existsSync(env.configPath)).toBe(false);
        } finally {
            await hung.stop(true);
        }
    }, 20_000);
});
