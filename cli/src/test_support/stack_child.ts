import { randomUUIDv7 } from "bun";
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

import { ownStackVars } from "./own_stack.ts";

/** What a child that imports the CLI source sees and prints. */
export type StackChildResult = { exitCode: number; stdout: string; stderr: string };

/** What {@link runStackChild} lets a test choose beyond the script. */
export type StackChildOpts = {
    /** The variables of the child, over a bare environment. Set the stack variables, and `INFLEXA_BUILD_CHANNEL`, here. */
    vars: Record<string, string>;
    /** The text of `config.json` in the config home of the child. No file when it is absent. */
    configText?: string;
    /** Kill the child with SIGKILL after this many milliseconds, so a child that blocks cannot outlive its test. */
    killAfterMs?: number;
};

/** The absolute path of a file under `src/`, for an `import()` in the script of a child. */
export function srcPath(relative: string): string {
    return join(import.meta.dir, "..", relative);
}

/** A port of `127.0.0.1` that no process holds at the time of the call: the OS gives a free one, and the probe lets it go. */
export function freeLocalPort(): number {
    const listener = Bun.listen({ hostname: "127.0.0.1", port: 0, socket: { data: () => undefined } });
    const port = listener.port;
    listener.stop(true);
    return port;
}

/**
 * The environment of a child of a test, over a bare environment: its home, its data home, and its config home are in
 * `home`, and the `NODE_ENV` and the sandbox marker satisfy the data-loss guard of `lib/env.ts` with `home`. `vars` comes
 * last, thus it can set a stack variable. The child has a stack of its own ({@link ownStackVars}). A test of the defaults gives `DEFAULT_STACK_VARS`. Give the child `home` as its working directory too, so that Bun loads no
 * `cli/.env` for it.
 */
export function stackChildEnv(home: string, vars: Record<string, string>): Record<string, string> {
    return {
        PATH: Bun.env.PATH ?? "",
        HOME: home,
        XDG_DATA_HOME: join(home, "data"),
        XDG_CONFIG_HOME: join(home, "config"),
        LOCALAPPDATA: join(home, "data"),
        APPDATA: join(home, "config"),
        NODE_ENV: "test",
        INFLEXA_TEST_SANDBOX: home,
        ...ownStackVars(),
        ...vars,
    };
}

/**
 * Run `script` in a child Bun process whose environment holds only `opts.vars`, so a test can set the variables
 * that `lib/env.ts` freezes at import (the stack ports and the stack name).
 *
 * The child never reads the sandbox of the test process. Its home, its data home, and its config home are a fresh
 * temp directory, and its working directory is that directory, so Bun loads no `cli/.env` for it. The `NODE_ENV`
 * and the sandbox marker satisfy the data-loss guard of `lib/env.ts` with that temp directory. The running binary
 * starts it, not `bun` from the PATH, because a shim on the PATH can read `HOME`.
 *
 * The parent waits without a block of its event loop, and the child writes to files, not to pipes (see
 * `runWithCapturedStreams` in `cli.ts`).
 */
export async function runStackChild(script: string, opts: StackChildOpts): Promise<StackChildResult> {
    const home = realpathSync(mkdtempSync(join(tmpdir(), `inflexa-stack-${randomUUIDv7()}-`)));
    try {
        if (opts.configText !== undefined) {
            const configPath = join(home, "config", "inflexa", "config.json");
            mkdirSync(dirname(configPath), { recursive: true });
            writeFileSync(configPath, opts.configText);
        }
        const outPath = join(home, "child.stdout");
        const errPath = join(home, "child.stderr");
        const proc = Bun.spawn([process.execPath, "-e", script], {
            cwd: home,
            env: stackChildEnv(home, opts.vars),
            stdin: "ignore",
            stdout: Bun.file(outPath),
            stderr: Bun.file(errPath),
            timeout: opts.killAfterMs,
            killSignal: "SIGKILL",
        });
        const exitCode = await proc.exited;
        return { exitCode, stdout: readFileSync(outPath, "utf8"), stderr: readFileSync(errPath, "utf8") };
    } finally {
        rmSync(home, { recursive: true, force: true });
    }
}
