import { expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Result } from "neverthrow";
import { z } from "zod";

import type { ServerDiscovery } from "../../api/server.ts";
import { readServerDiscovery } from "../../client/api.ts";
import { SERVE_DETACHED_CHILD_FLAG } from "../../lib/child_flags.ts";
import { describeCause } from "../../lib/cause.ts";
import { isPidAlive } from "../../lib/lock.ts";
import { freeLocalPort, srcPath, stackChildEnv } from "../../test_support/stack_child.ts";
import { sessionHandoverPath } from "../serve.ts";

/** A bound on each wait of this file. A child that does not answer in it fails the test, and the watchdog kills it. */
const WAIT_MS = 20_000;
const WATCHDOG_MS = 50_000;

/** Kill `pid` with SIGKILL. A process that exited before the kill is the end that the kill wants. */
function killHard(pid: number): void {
    Result.fromThrowable(
        () => process.kill(pid, "SIGKILL"),
        () => undefined,
    )().match(
        () => undefined,
        () => undefined,
    );
}

/** The value that `read` gives first, other than `null`, or the error of `what` after {@link WAIT_MS}. */
async function until<T>(what: string, read: () => T | null | Promise<T | null>): Promise<T> {
    const deadline = Date.now() + WAIT_MS;
    for (;;) {
        const value = await read();
        if (value !== null) return value;
        if (Date.now() > deadline) throw new Error(`no ${what} within ${WAIT_MS} ms`);
        await Promise.sleep(25);
    }
}

/** The status of a request, or the error code of a request that got no response, for example `ECONNRESET`. */
async function statusOf(url: string, init: RequestInit = {}): Promise<number | string> {
    return fetch(url, { ...init, signal: AbortSignal.timeout(8_000) }).then(
        (response) => response.status,
        (cause: unknown) => `no response: ${z.object({ code: z.string() }).safeParse(cause).data?.code ?? describeCause(cause)}`,
    );
}

// Two real server processes in a temp home: the first one, and the successor that its restart starts. Each has its home,
// data home, config home, and discovery file in a temp folder, and a free port, thus no file of this sandbox and no port
// of a server of the person. With no config, the phase is `setup_required`: the runtime never boots, thus a stop ends
// within milliseconds, and the scenario needs the container stack for no step but the phase `ready`. A watchdog kills
// each process past its limit, and the `finally` kills each one that still runs.
test.skipIf(process.platform === "win32")(
    "a server in `setup_required` answers 202 to a `now` restart, its successor keeps the browser session, and answers 202 to a `now` stop (scenario: A browser session survives the restart)",
    async () => {
        const home = realpathSync(mkdtempSync(join(tmpdir(), "inflexa-restart-")));
        const serverFile = join(home, "server.test.json");
        const log = join(home, "first.log");
        const first = Bun.spawn([process.execPath, srcPath("index.ts"), "server", "start", SERVE_DETACHED_CHILD_FLAG], {
            cwd: home,
            env: stackChildEnv(home, { INFLEXA_SERVER_FILE: serverFile, INFLEXA_SERVER_PORT: String(freeLocalPort()) }),
            stdin: "ignore",
            stdout: Bun.file(log),
            stderr: Bun.file(log),
        });
        // The pids of the successors that this test saw start, and not yet saw exit. A pid of an exit can be reused by a
        // process of the person, thus no kill goes to it. The kill of `first` is a no-op after its exit.
        const pids = new Set<number>();
        const killAll = (): void => {
            first.kill("SIGKILL");
            for (const pid of pids) killHard(pid);
        };
        let ended = false;
        AbortSignal.timeout(WATCHDOG_MS).addEventListener("abort", () => {
            if (!ended) killAll();
        });
        const discovery = (): ServerDiscovery | null => readServerDiscovery(serverFile).unwrapOr(null);
        let successorPending = false;
        try {
            const d1 = await until(`discovery file of the first server (log: ${log})`, discovery);
            const base = `http://127.0.0.1:${d1.port}/api/v1`;
            const bearer = { Authorization: `Bearer ${d1.token}` };
            // The boot attempt of the start reads the setup gate: the phase is `starting` until it settles.
            await until("the phase `setup_required`", async () => {
                const state = z.object({ phase: z.string() }).parse(await (await fetch(`${base}/server`, { headers: bearer })).json());
                return state.phase === "setup_required" ? state.phase : null;
            });

            const nonce = z.object({ nonce: z.string() }).parse(await (await fetch(`${base}/session/nonce`, { method: "POST", headers: bearer })).json()).nonce;
            const signIn = await fetch(`${base}/session?nonce=${nonce}&next=/gui/`, { redirect: "manual" });
            const cookie = (signIn.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
            const browser = { Cookie: cookie, "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Dest": "empty" };
            expect(await statusOf(`${base}/server`, { headers: browser })).toBe(200);

            const now = { method: "POST", headers: { ...bearer, "Content-Type": "application/json" }, body: JSON.stringify({ mode: "now" }) };
            successorPending = true;
            expect(await statusOf(`${base}/server/restart`, now)).toBe(202);
            expect(await first.exited).toBe(0);

            const d2 = await until("discovery file of the successor", () => {
                const found = discovery();
                return found !== null && found.pid !== d1.pid ? found : null;
            });
            pids.add(d2.pid);
            successorPending = false;
            expect(d2.port).toBe(d1.port);
            expect(await statusOf(`${base}/server`, { headers: browser })).toBe(200);
            expect(await statusOf(`${base}/server`, { headers: bearer })).toBe(401);
            expect(existsSync(sessionHandoverPath(serverFile))).toBe(false);

            const stopNow = { ...now, headers: { ...now.headers, Authorization: `Bearer ${d2.token}` } };
            expect(await statusOf(`${base}/server/shutdown`, stopNow)).toBe(202);
            await until("exit of the successor", () => (isPidAlive(d2.pid) ? null : true));
            pids.delete(d2.pid);
            expect(existsSync(serverFile)).toBe(false);
        } catch (failure) {
            throw new Error(`${describeCause(failure)}\n--- the log of the first server ---\n${existsSync(log) ? readFileSync(log, "utf8") : ""}`, {
                cause: failure,
            });
        } finally {
            ended = true;
            killAll();
            // A restart that a failure cut short can still start its successor: it binds after the kill of the first server.
            if (successorPending) {
                const late = await until("discovery file of a late successor", () => {
                    const found = discovery();
                    return found !== null && found.pid !== first.pid ? found.pid : null;
                }).catch(() => null);
                if (late !== null) killHard(late);
            }
            rmSync(home, { recursive: true, force: true });
        }
    },
    60_000,
);
