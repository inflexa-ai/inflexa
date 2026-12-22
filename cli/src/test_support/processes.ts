import { onTestFinished, spyOn } from "bun:test";
import { existsSync, readFileSync } from "node:fs";

import { isPidAlive } from "../lib/lock.ts";

/** The pids of each process whose command line holds `pattern`. `pgrep` leaves out its own process. */
export function processesOf(pattern: string): string[] {
    const found = Bun.spawnSync(["pgrep", "-f", pattern]);
    return found.stdout
        .toString()
        .split("\n")
        .filter((line) => line !== "");
}

/** Shell lines that write the pid `value` to `file` in one step, thus a reader never sees a part of it. */
export function writePid(value: "$$" | "$!", file: string): string {
    return `echo ${value} > "${file}.tmp"\nmv "${file}.tmp" "${file}"\n`;
}

/** The pid that the lines of {@link writePid} wrote to `file`. */
export function pidIn(file: string): number {
    return Number(readFileSync(file, "utf8"));
}

/** True after the script that wrote its own pid to `file` ended, and this process read its exit. */
export function scriptExited(file: string): boolean {
    return existsSync(file) && !isPidAlive(pidIn(file));
}

/**
 * The text that the code under test read from `stream` of the next child of `Bun.spawn`. The child gets a tee of its
 * pipe: the code reads one branch, and this watch reads the other. A tee gives each chunk to the two branches at once,
 * thus the code has each chunk of this text after one turn of the event loop. The pipe stays open until the code and the
 * watch stop their reads, and the watch stops at the end of the test.
 */
export function watchNextPipe(stream: "stdout" | "stderr"): () => string {
    const spawn = Bun.spawn;
    let text = "";
    function teed(...args: Parameters<typeof spawn>): ReturnType<typeof spawn> {
        spy.mockRestore();
        const child = spawn(...args);
        const pipe = child[stream];
        if (!(pipe instanceof ReadableStream)) return child;
        const [read, watched] = pipe.tee();
        Object.defineProperty(child, stream, { value: read });
        const reader = watched.getReader();
        onTestFinished(() => void reader.cancel());
        const decoder = new TextDecoder();
        void (async () => {
            for (let read = await reader.read(); !read.done; read = await reader.read()) text += decoder.decode(read.value, { stream: true });
        })();
        return child;
    }
    // SAFETY: `teed` passes each argument to the real `spawn` and gives its child, thus it serves each overload.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the parameters of an overloaded function have no one type (see SAFETY)
    const spy = spyOn(Bun, "spawn").mockImplementation(teed as typeof spawn);
    onTestFinished(() => spy.mockRestore());
    return () => text;
}
