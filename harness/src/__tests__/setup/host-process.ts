/** A host process of a test that stops one. The process says each step on a line of stdout, and it waits for a byte of stdin. */

import type { Pool } from "pg";

import { poolConnectionEnv } from "./dbos.js";

export type HostProcess = {
    /** Resolves when the host said the line. */
    readonly said: (line: string) => Promise<void>;
    /** The lines that the host said until now. */
    readonly lines: () => readonly string[];
    readonly go: () => void;
    readonly kill: () => Promise<void>;
};

const WAIT_MS = 25_000;

export async function until(what: string, condition: () => boolean | Promise<boolean>): Promise<void> {
    const deadline = Date.now() + WAIT_MS;
    while (!(await condition())) {
        if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
        await Bun.sleep(20);
    }
}

/** Run `script` on the database of `pool`, which it gets as `DB_PG_*`. */
export function startHostProcess(script: string, pool: Pool, env: Record<string, string>): HostProcess {
    const { host, port, user, password, database } = poolConnectionEnv(pool);
    const child = Bun.spawn(["bun", script], {
        env: { ...process.env, DB_PG_HOST: host, DB_PG_PORT: port, DB_PG_USER: user, DB_PG_PASSWORD: password, DB_PG_NAME: database, ...env },
        stdin: "pipe",
        stdout: "pipe",
        stderr: "inherit",
    });
    let output = "";
    void (async () => {
        const decoder = new TextDecoder();
        for await (const chunk of child.stdout) output += decoder.decode(chunk, { stream: true });
    })();
    const lines = (): readonly string[] => output.split("\n");
    return {
        lines,
        said: (line) =>
            until(`"${line}" of the host`, () => {
                if (child.exitCode !== null) throw new Error(`the host exited with ${child.exitCode} before "${line}": ${output}`);
                return lines().includes(line);
            }),
        go: () => {
            void child.stdin.write("\n");
            void child.stdin.flush();
        },
        kill: async () => {
            child.kill("SIGKILL");
            await child.exited;
        },
    };
}
