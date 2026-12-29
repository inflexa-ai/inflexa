import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import { spawn } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { text } from "node:stream/consumers";
import { fileURLToPath } from "node:url";

const TEST_CONTAINER = fileURLToPath(new URL("../test-container.ts", import.meta.url));
const REMOVAL = "DELETE /containers/c0ffee?force=true&v=true";

let dir: string;

beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), "tc-"));
});

afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
});

/**
 * Run `bun test --bail` over two files, against a Docker that records each removal. The first file asks for the removal
 * of `c0ffee`. The test of the second file waits, reports to the same Docker, thus the record shows the order, and then
 * runs `last`.
 */
async function run({
    last = "",
    waitMs = 0,
    removal = () => new Response(null, { status: 204 }),
}: {
    last?: string;
    waitMs?: number;
    removal?: () => Response;
}) {
    const record: string[] = [];
    const socket = join(dir, "docker.sock");
    await using _docker = Bun.serve({
        unix: socket,
        fetch(request) {
            const { pathname, search } = new URL(request.url);
            if (pathname === "/last-test") record.push("the last test");
            if (request.method !== "DELETE") return Response.json({ OperatingSystem: "test" });
            record.push(`DELETE ${pathname}${search}`);
            return removal();
        },
    });
    const files = [join(dir, "a.test.ts"), join(dir, "b.test.ts")] as const;
    await writeFile(
        files[0],
        `import { it } from "bun:test";
import { removeAtProcessEnd } from ${JSON.stringify(TEST_CONTAINER)};
removeAtProcessEnd("c0ffee");
it("passes", () => {});`,
    );
    await writeFile(
        files[1],
        `import { it } from "bun:test";
it("last", async () => {
    Bun.gc(true);
    await Bun.sleep(${waitMs});
    await fetch("http://docker/last-test", { unix: ${JSON.stringify(socket)} });
    ${last}
});`,
    );
    const proc = spawn(process.execPath, ["test", "--bail", ...files], {
        cwd: dir,
        // Its own process group, thus a signal to the group does not reach this test run.
        detached: true,
        // Only these: a Docker setting of the developer, for example TLS, would send the removal to a real Docker.
        // The host override stops a search for the gateway when this test runs in a container.
        env: { PATH: process.env.PATH, HOME: dir, DOCKER_HOST: `unix://${socket}`, TESTCONTAINERS_HOST_OVERRIDE: "localhost" },
        stdio: ["ignore", "ignore", "pipe"],
        timeout: 20_000,
    });
    const exited = new Promise<number | string | null>((resolve) => {
        proc.once("exit", (code, signal) => {
            resolve(signal ?? code);
        });
    });
    // The child that removes the container holds stderr, thus the stream ends after the removal.
    const stderr = await text(proc.stderr);
    return { exit: await exited, record, stderr };
}

describe("the test container of a run", () => {
    it("goes after the last test file", async () => {
        // An early removal needs less than this wait to reach Docker.
        const { exit, record } = await run({ waitMs: 2_000 });
        expect(exit).toBe(0);
        expect(record).toEqual(["the last test", REMOVAL]);
        // The wait and the start of two Bun processes take 3 to 5 s in CI. The limit of `spawn` must end a run that hangs.
    }, 30_000);

    it("goes when a failure stops the run", async () => {
        const { exit, record, stderr } = await run({ last: `throw new Error("no");` });
        expect(exit).toBe(1);
        expect(stderr).toContain("Bailed out");
        expect(record).toEqual(["the last test", REMOVAL]);
    });

    it("goes when the process gets a kill", async () => {
        const { exit, record } = await run({ last: `process.kill(process.pid, "SIGKILL"); await Bun.sleep(5_000);` });
        expect(exit).toBe("SIGKILL");
        expect(record).toEqual(["the last test", REMOVAL]);
    });

    it("goes when a Ctrl-C reaches the whole process group", async () => {
        const { exit, record } = await run({ last: `process.kill(0, "SIGINT"); await Bun.sleep(5_000);` });
        expect(exit).toBe("SIGINT");
        expect(record).toEqual(["the last test", REMOVAL]);
    });

    it("shows the error of Docker when the removal fails", async () => {
        const { exit, record, stderr } = await run({ removal: () => Response.json({ message: "the disk is read-only" }, { status: 500 }) });
        expect(exit).toBe(0);
        expect(record).toEqual(["the last test", REMOVAL]);
        expect(stderr).toContain("the disk is read-only");
    });
});
