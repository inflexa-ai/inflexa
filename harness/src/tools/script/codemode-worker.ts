/**
 * The entry of each heavy worker of the harness (`lib/host-workers.ts`). An embedder that bundles the harness, for
 * example a Bun single-file binary, adds this module as an entry of its build, and gives its embedded path as
 * `ScriptRuntime.workerUrl`.
 *
 * The entry selects its role from how it starts:
 *
 * - a child process with the argument `decode`: a decode worker, which runs the decode tasks of its host one at a time
 * - a worker thread whose worker data names the role `memory-thread`: the memory thread of a decode worker
 * - each other worker thread: the VM of a script. The pi-codemode worker starts when its module loads, thus the entry
 *   loads it only for a VM.
 */

import { serialize } from "node:v8";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { z } from "zod";

import { DECODE_ANSWER_LIMIT_BYTES, DECODE_WORKER_ROLE, packAnswer } from "../../lib/host-workers.js";
import { errorMessageOf, errorNameOf } from "../../lib/thrown.js";
import type { HostTask, HostTaskAnswer } from "../../workspace/decode-tasks.js";

/** How often the memory thread reads the resident memory of its process, and the process id of its host. */
const MEMORY_SAMPLE_MS = 10;

/** The exit code of a decode worker with no memory limit: a limit that does not parse, or a memory thread that ended. */
const NO_MEMORY_THREAD_EXIT = 70;

const MEMORY_THREAD_ROLE = "memory-thread";

/** The message of the memory thread when its samples start. */
const SAMPLING = "sampling";

const MiB = 1024 * 1024;

const MemoryThreadDataSchema = z.object({ role: z.literal(MEMORY_THREAD_ROLE), memoryLimitMib: z.number().int().positive(), host: z.number().int() });

/** A task of the host. `runDecodeTask` of the host process built it, thus the entry trusts its shape. */
const HostTaskSchema = z.custom<HostTask>((task) => task !== undefined);

const memoryThread = MemoryThreadDataSchema.safeParse(workerData);

/** Start the memory thread, and resolve when its samples start. A decode worker whose memory thread ends ends too. */
function startMemoryThread(memoryLimitMib: number): Promise<void> {
    const thread = new Worker(new URL(import.meta.url), { workerData: { role: MEMORY_THREAD_ROLE, memoryLimitMib, host: process.ppid } });
    thread.unref();
    thread.once("error", () => process.exit(NO_MEMORY_THREAD_EXIT));
    thread.once("exit", () => process.exit(NO_MEMORY_THREAD_EXIT));
    return new Promise((resolve) => thread.once("message", () => resolve()));
}

/**
 * The serialized reply to one task, with its answer packed. The host reads only a serialized reply, and it measures
 * the bytes first. An answer whose reply passes the limit of the channel is no answer.
 */
async function replyTo(message: unknown, startRss: number): Promise<Buffer> {
    const { runDecodeTask } = await import("../../workspace/decode-tasks.js");
    let reply: Buffer;
    try {
        const answer: HostTaskAnswer<HostTask> = await runDecodeTask(HostTaskSchema.parse(message));
        reply = serialize({ ok: true, answer: packAnswer(answer), grownMib: (process.memoryUsage.rss() - startRss) / MiB });
    } catch (cause) {
        return serialize({ ok: false, detail: `${errorNameOf(cause) ?? "Error"}: ${errorMessageOf(cause) ?? "an unknown fault"}` });
    }
    return reply.byteLength > DECODE_ANSWER_LIMIT_BYTES ? serialize({ ok: false, answerTooLarge: true }) : reply;
}

if (isMainThread && process.argv[2] === DECODE_WORKER_ROLE) {
    const limit = z.coerce.number().int().positive().safeParse(process.argv[3]);
    if (!limit.success) process.exit(NO_MEMORY_THREAD_EXIT);
    // A decode blocks the main thread, thus only a thread of its own can read the memory while it runs.
    const sampling = startMemoryThread(limit.data);
    // The resident memory after the start, when the memory thread samples and the decoders loaded.
    const started = Promise.all([sampling, import("../../workspace/decode-tasks.js")]).then(() => process.memoryUsage.rss());
    // The listener goes on before the first wait, because a task that comes with no listener is lost.
    process.on("message", (message: unknown) => {
        void started.then((startRss) => replyTo(message, startRss)).then((reply) => process.send?.(reply));
    });
    // The host is gone, thus no task comes.
    process.once("disconnect", () => process.exit(0));
} else if (memoryThread.success) {
    const { memoryLimitMib, host } = memoryThread.data;
    // oxlint-disable-next-line eslint-js/no-restricted-syntax -- the memory thread samples for the whole life of its process, and it ends with it
    setInterval(() => {
        // SIGKILL ends the whole process at once, and its host reads it as `out_of_memory`. A decode that blocks the
        // main thread sees no `disconnect`, thus the thread also ends a decode worker whose host is gone.
        if (process.memoryUsage.rss() > memoryLimitMib * MiB || process.ppid !== host) process.kill(process.pid, "SIGKILL");
    }, MEMORY_SAMPLE_MS);
    parentPort?.postMessage(SAMPLING);
} else {
    await import("@earendil-works/pi-codemode/worker");
}
