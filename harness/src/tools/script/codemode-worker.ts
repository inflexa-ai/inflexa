/**
 * The entry of each heavy worker of the harness (`lib/host-workers.ts`). An embedder that bundles the harness, for
 * example a Bun single-file binary, adds this module as an entry of its build, and gives its embedded path as
 * `ScriptRuntime.workerUrl`.
 *
 * The entry selects its role from how it starts:
 *
 * - a child process with the argument `decode`: a decode worker, which runs the decode tasks of its host one at a time
 * - a child process with the argument `script`: a script worker, which relays the messages between its host and the VM
 *   of a script, a worker thread of that process
 * - a worker thread whose worker data names the role `memory-thread`: the memory thread of a decode worker
 * - each other worker thread: the VM of a script. The pi-codemode worker starts when its module loads, thus the entry
 *   loads it only for a VM.
 */

import { serialize } from "node:v8";
import { isMainThread, parentPort, Worker, workerData } from "node:worker_threads";

import { z } from "zod";

import { DECODE_ANSWER_LIMIT_BYTES, DECODE_WORKER_ROLE, packAnswer, SCRIPT_WORKER_ACK, SCRIPT_WORKER_ROLE } from "../../lib/host-workers.js";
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

/**
 * The first message of a script worker: the start data of its VM, and the bytes of the QuickJS module when the host gives
 * a path. With no bytes, the module comes from the package beside the entry. The host built the message, thus the entry
 * trusts the shape of the data.
 */
const ScriptStartSchema = z.looseObject({ code: z.string(), wasm: z.instanceof(Uint8Array).optional() });
const VmCrashSchema = z.looseObject({ type: z.literal("crash"), message: z.string() });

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
} else if (isMainThread && process.argv[2] === SCRIPT_WORKER_ROLE) {
    // The channel can close before this code runs, thus the check follows the listener.
    process.once("disconnect", () => process.exit(0));
    if (!process.connected) process.exit(0);
    const send = (message: unknown): void => {
        if (!process.connected || process.send === undefined) return;
        try {
            // Passing a callback suppresses Node's unhandled `process` `'error'` event on async `EPIPE` when the host disconnects mid-write.
            process.send(message, () => undefined);
        } catch {
            // The channel closed between the check and the send; `disconnect` exits this process.
        }
    };
    let failed = false;
    /** End the worker with a code other than 0, after the fault reaches the host. */
    const fail = (message: string): void => {
        if (failed) return;
        failed = true;
        const exit = (): void => process.exit(1);
        if (process.connected && process.send !== undefined) {
            try {
                process.send({ type: "crash", message }, exit);
                return;
            } catch {
                // Fall through to exit when the channel rejects the final crash report.
            }
        }
        exit();
    };
    // The listener goes on before the first wait, because a message that comes with no listener is lost.
    process.once("message", (start: unknown) => {
        let started: Worker | undefined;
        const pending: unknown[] = [];
        const relay = (message: unknown): void => {
            if (failed) return;
            if (started === undefined) {
                pending.push(message);
                return;
            }
            try {
                started.postMessage(message);
            } catch (cause) {
                fail(`the script worker did not relay a message: ${errorNameOf(cause) ?? "Error"}: ${errorMessageOf(cause) ?? "an unknown fault"}`);
            }
        };
        // A message that comes before the thread runs waits for it; the host owns 1-in-flight reply gating via `SCRIPT_WORKER_ACK`.
        process.on("message", relay);
        void (async () => {
            try {
                const { wasm, ...data } = ScriptStartSchema.parse(start);
                const module = wasm === undefined ? await (await import("@earendil-works/pi-codemode")).loadQuickJSWasm() : await WebAssembly.compile(wasm);
                const thread = new Worker(new URL(import.meta.url), { workerData: { ...data, wasm: module, interrupt: new SharedArrayBuffer(4) } });
                thread.on("message", (message: unknown) => {
                    const crash = VmCrashSchema.safeParse(message);
                    if (crash.success) {
                        fail(crash.data.message);
                        return;
                    }
                    send(message);
                });
                thread.on("error", (error) => fail(`${errorNameOf(error) ?? "Error"}: ${errorMessageOf(error) ?? "an unknown fault"}`));
                // The thread stays alive until the host ends this worker, thus its exit is a fault.
                thread.once("exit", (code) => fail(`the VM thread of the script worker exited with code ${String(code)} before the script settled`));
                started = thread;
                for (const queued of pending.splice(0)) relay(queued);
            } catch (cause) {
                fail(`the script worker did not start: ${errorNameOf(cause) ?? "Error"}: ${errorMessageOf(cause) ?? "an unknown fault"}`);
            }
        })();
    });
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
    if (parentPort !== null) {
        const port = parentPort;
        const on = port.on.bind(port);
        // pi-codemode does not export `startVm` and attaches its one `"message"` listener after the VM starts.
        // Wrapping that single registration keeps `parentPort` paused until the VM is ready (buffering early messages)
        // and posts an ack right after `session.deliver` returns so the host keeps at most one message in flight.
        Object.defineProperty(port, "on", {
            configurable: true,
            writable: true,
            value: (event: string, listener: (...args: unknown[]) => void): typeof port => {
                if (event !== "message") return on(event, listener);
                Object.defineProperty(port, "on", { configurable: true, writable: true, value: on });
                return on("message", (message: unknown) => {
                    try {
                        listener(message);
                    } finally {
                        port.postMessage({ type: SCRIPT_WORKER_ACK });
                    }
                });
            },
        });
    }
    await import("@earendil-works/pi-codemode/worker");
}
