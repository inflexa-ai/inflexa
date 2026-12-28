/**
 * The heavy workers of the host process: a decode of untrusted file content, and the VM of a script.
 *
 * A decode of a file can need much more memory than the file holds, for example a parquet table of 16 MiB that
 * decodes to gigabytes of rows. In the host such a decode stops the whole process: V8 throws past its heap cap, or
 * the kernel kills the container. Each decode thus runs in a decode worker, a child process whose memory thread ends
 * it past {@link DECODE_SLOT_MIB} of resident memory. The limit covers the V8 heap and the typed arrays, under
 * Node and Bun. A decode past it ends only its decode worker, and its caller gets `out_of_memory`. A decode worker that
 * gave an answer serves the next decode of its slot, thus a small read starts no process.
 *
 * A drawing runs in a decode worker of its own with {@link DRAWING_SLOT_MIB}. The process draws one picture at a time,
 * thus one decode slot of the budget holds the memory of a drawing.
 *
 * The VM of a script runs in a script worker, a child process too: a relay on its main thread, and the VM in a
 * worker thread of that process. The child starts with the V8 limits of a script worker as its own flags, thus no heap
 * flag of the host loosens them. Its VM memory is wasm memory with its own limit.
 *
 * The memory of a container belongs to the process, thus the slots are module state for the whole process, the
 * same as the per-host budgets of `host-concurrency.ts`. A task that finds each slot held waits for one. The host gives
 * the memory of its workers at boot ({@link configureHostWorkers}), and the slots fit in it. A host sizes its own heap
 * cap beside that memory.
 *
 * Each worker starts from the one harness worker entry, `tools/script/codemode-worker.js`, which selects its role from
 * how it starts. A host that bundles the harness already embeds that entry for `run_script`, and `assembleCoreRuntime`
 * gives its path here.
 */

import { fork, type ChildProcess } from "node:child_process";
import { lstatSync, mkdtempSync, readFileSync, renameSync, rmdirSync, rmSync, writeFileSync, type Stats } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { deserialize } from "node:v8";

import { err, ok, ResultAsync, type Result } from "neverthrow";
import { z } from "zod";

import type { DecodeTask, DrawTask, HostTask, HostTaskAnswer } from "../workspace/decode-tasks.js";
import { packRows, unpackRows } from "./packed-rows.js";
import { errorMessageOf } from "./thrown.js";
import { isUnknownArray } from "./unknown-array.js";

/**
 * The wall-clock deadline of each decode task. The memory limit does not bound the CPU time of a decode, for example a
 * zip entry whose index understates its size.
 */
export const DECODE_DEADLINE_MS = 60_000;

/**
 * The V8 old-generation limit of each isolate of a script worker, and the memory of its VM. An isolate holds the JSON of
 * a nested result and the printed output. The VM is wasm memory outside V8.
 */
export const SCRIPT_WORKER_HEAP_MIB = 128;
export const SCRIPT_VM_MEMORY_MIB = 256;

/**
 * The semi-space of each isolate of a heavy worker. `--max-semi-space-size` sets it, and V8 makes a young generation
 * of three semi-spaces. With the default of V8, a decode worker holds up to 200 MiB of garbage, which its memory limit
 * counts.
 */
const WORKER_SEMI_SPACE_MIB = 8;
const WORKER_YOUNG_GENERATION_MIB = 3 * WORKER_SEMI_SPACE_MIB;

/**
 * The process of a script worker beside its isolates and its VM: the runtime at rest, the code of the wasm module, and
 * the thread stacks. A Node child has 50 MiB of resident memory before its isolates and its VM, a Bun child 30 MiB.
 * Measured under Node: 143 MiB while the VM waits in a tool call, 675 MiB under a 62 MiB UTF-16 nested result plus
 * 160 MiB held in the VM, and 855 MiB under 4 concurrent 62 MiB UTF-16 results (plateauing at 1049 MiB at 16
 * concurrent calls, identical to sequential).
 */
const SCRIPT_WORKER_BASELINE_MIB = 64;

/**
 * The budget of one slot: a decode worker, or a script worker with its two isolates and its VM. The memory thread of a
 * decode worker ends it past {@link DECODE_SLOT_MIB} of resident memory. A script worker passes its budget by the
 * buffers that one message takes in its channel, its relay, and its thread, and the spec names that margin for the host.
 */
export const DECODE_SLOT_MIB = 512;
export const SCRIPT_SLOT_MIB = 2 * (SCRIPT_WORKER_HEAP_MIB + WORKER_YOUNG_GENERATION_MIB) + SCRIPT_VM_MEMORY_MIB + SCRIPT_WORKER_BASELINE_MIB;

/**
 * The memory limit of a drawing. A heatmap of 200 x 100 cells draws at a peak of up to 488 MiB under Bun on Linux, thus
 * the slot of a decode leaves it almost no room.
 */
export const DRAWING_SLOT_MIB = 768;

/** What one drawing at a time adds to the memory of the decode slots. */
const DRAWING_EXTRA_MIB = DRAWING_SLOT_MIB - DECODE_SLOT_MIB;

/** The most worker memory that a host can give, 1 TiB. A larger value is a mistake, for example bytes in place of MiB. */
const MAX_HOST_WORKER_MEMORY_MIB = 1024 * 1024;

/** The worker memory of a host that gives none: two decode slots, one of them with a drawing, and three script slots. */
export const DEFAULT_HOST_WORKER_MEMORY_MIB = 2 * DECODE_SLOT_MIB + DRAWING_EXTRA_MIB + 3 * SCRIPT_SLOT_MIB;

/** The slots that a worker memory gives, and the memory that the slots hold at most. */
export type HostWorkerBudget = { readonly decodeSlots: number; readonly scriptSlots: number; readonly memoryMib: number };

/**
 * The slots that fit in `memoryMib`. Two fifths of the slots decode, because a decode is short and a script holds its
 * slot while it waits on its lookups. Each kind gets at least one slot, thus a memory under the two smallest slots
 * still runs one decode and one script, and `memoryMib` of the budget is then more than the host gave.
 */
export function hostWorkerBudget(memoryMib: number): HostWorkerBudget {
    if (!Number.isFinite(memoryMib) || memoryMib < 1 || memoryMib > MAX_HOST_WORKER_MEMORY_MIB)
        throw new Error(`hostWorkerMemoryMib must be a number of MiB from 1 to ${String(MAX_HOST_WORKER_MEMORY_MIB)}, not ${String(memoryMib)}`);
    // The slots differ in size, thus the count starts at the most slots that could fit, and it falls until they fit.
    for (let total = Math.max(2, Math.floor(memoryMib / Math.min(DECODE_SLOT_MIB, SCRIPT_SLOT_MIB))); ; total -= 1) {
        const decodeSlots = Math.max(1, Math.min(total - 1, Math.round(total * 0.4)));
        const scriptSlots = total - decodeSlots;
        const budget = { decodeSlots, scriptSlots, memoryMib: decodeSlots * DECODE_SLOT_MIB + DRAWING_EXTRA_MIB + scriptSlots * SCRIPT_SLOT_MIB };
        if (total === 2 || budget.memoryMib <= memoryMib) return budget;
    }
}

/** Why a heavy task gave no answer. */
export type HostTaskFailure =
    | { readonly kind: "out_of_memory" }
    | { readonly kind: "timed_out" }
    | { readonly kind: "crashed"; readonly detail: string }
    | { readonly kind: "aborted" }
    | { readonly kind: "answer_too_large" };

/** The argument that starts the worker entry as a decode worker, before the memory limit in MiB. */
export const DECODE_WORKER_ROLE = "decode";

/** The argument that starts the worker entry as a script worker, the child process of the VM of a script. */
export const SCRIPT_WORKER_ROLE = "script";

/** The message type a script worker emits after its VM thread finishes consuming one host message, keeping at most one in flight. */
export const SCRIPT_WORKER_ACK = "script-worker:ack";

/** Zod schema matching a script worker reply acknowledgement message. */
export const ScriptWorkerAckSchema = z.object({ type: z.literal(SCRIPT_WORKER_ACK) });

/**
 * The most bytes of the reply to one task, as the channel carries it. A decode worker refuses a larger answer as
 * `answer_too_large`, and the host refuses a larger message, thus the host holds at most this much of each slot from a
 * worker that runs as written. The channel reads a whole message before the host measures it, thus a worker that a
 * file takes over through a parser can send more. The cell budget of a table does not bound the bytes of its cells.
 */
export const DECODE_ANSWER_LIMIT_BYTES = 32 * 1024 * 1024;

/**
 * The reply of a decode worker to one task: the answer and the growth of its resident memory since its start, an
 * answer past {@link DECODE_ANSWER_LIMIT_BYTES}, or the fault of a task that threw. The worker sends the reply
 * serialized, with the answer packed (`packAnswer`), thus the host measures it before it reads it.
 */
export type HostTaskReply<T extends HostTask = HostTask> =
    | { readonly ok: true; readonly answer: HostTaskAnswer<T>; readonly grownMib: number }
    | { readonly ok: false; readonly answerTooLarge: true }
    | { readonly ok: false; readonly detail: string };

/**
 * The reply to a task of the kind `T`. The decode worker parses untrusted bytes, thus the host parses each message
 * of it. The entry made the answer with `runDecodeTask` from the task, thus the schema takes its shape as the answer
 * of `T`, and a caller reads only the kinds of the answer.
 */
function replySchemaOf<T extends HostTask>(): z.ZodType<HostTaskReply<T>> {
    return z.union([
        z.object({ ok: z.literal(true), answer: z.custom<HostTaskAnswer<T>>((answer) => answer !== undefined), grownMib: z.number() }),
        z.object({ ok: z.literal(false), answerTooLarge: z.literal(true) }),
        z.object({ ok: z.literal(false), detail: z.string() }),
    ]);
}

/** An answer of rows, packed or not. Only a packed one is a reply. */
const RowsAnswerSchema = z.looseObject({ kind: z.literal("rows") });

/** A table answer as the channel carries it: the cells of each row under `columns`. */
const PackedRowsSchema = z.looseObject({ kind: z.literal("rows"), columns: z.array(z.string()), cells: z.custom<unknown[]>(Array.isArray) });

/** The answer as the channel of a decode worker carries it: a table answer sends its rows packed. */
export function packAnswer(answer: HostTaskAnswer<HostTask>): unknown {
    if (answer.kind !== "rows") return answer;
    const { rows, ...rest } = answer;
    return { ...rest, cells: packRows(rows, answer.columns).cells };
}

/**
 * The answer of `task` from the channel. A table answer with more cells than the budget of its task, or with a row
 * that is not a list of cells, is no answer, thus the host iterates no more than the budget.
 */
export function unpackAnswer(task: HostTask, wire: unknown): unknown {
    const packed = PackedRowsSchema.safeParse(wire);
    if (!packed.success) return RowsAnswerSchema.safeParse(wire).success ? undefined : wire;
    const { columns, cells, ...rest } = packed.data;
    // A row with no column still makes one object, thus it counts as one cell.
    if (task.kind !== "table" || cells.length * Math.max(columns.length, 1) > task.options.cellBudget) return undefined;
    // A spread makes each empty place of the list `undefined`, and `every` skips an empty place.
    const listed = [...cells];
    if (!listed.every(isUnknownArray)) return undefined;
    return { ...rest, columns, rows: unpackRows({ columns, cells: listed }) };
}

/** A reply that carries an answer, before the answer unpacks. */
const PackedReplySchema = z.looseObject({ ok: z.literal(true), answer: z.looseObject({ kind: z.string() }) });

/**
 * The reply in `message` with its answer unpacked, or `undefined` for a message that is no serialized reply of its
 * size. The host measures the bytes before it deserializes them.
 */
function replyOf(task: HostTask, message: unknown): unknown {
    if (!(message instanceof Uint8Array) || message.byteLength > DECODE_ANSWER_LIMIT_BYTES) return undefined;
    let reply: unknown;
    try {
        reply = deserialize(message);
    } catch {
        return undefined;
    }
    const packed = PackedReplySchema.safeParse(reply);
    return packed.success ? { ...packed.data, answer: unpackAnswer(task, packed.data.answer) } : reply;
}

/** The most characters of the fault of a task that the host keeps. */
const FAULT_DETAIL_CHARS = 500;

/**
 * The growth of the resident memory of a decode worker past which it ends after its answer. A worker keeps the memory
 * of a large decode, and its memory thread counts that memory against the next task, thus only a worker near its start
 * serves again.
 */
const REUSE_GROWTH_MIB = 64;

let entryOverride: string | URL | undefined;

/**
 * Size the heavy workers of the process from the worker memory of the host, and start each worker from `entry`, the
 * embedded entry of a bundled host. An absent value keeps the default. The composition root calls it one time at
 * boot, before any work, and it gives the budget that it set.
 */
export function configureHostWorkers(config: { readonly memoryMib?: number; readonly entry?: string | URL }): HostWorkerBudget {
    const budget = hostWorkerBudget(config.memoryMib ?? DEFAULT_HOST_WORKER_MEMORY_MIB);
    entryOverride = config.entry;
    for (const worker of idleDecodeWorkers.splice(0)) worker.kill("SIGKILL");
    decodeSlots.width = budget.decodeSlots;
    scriptSlots.width = budget.scriptSlots;
    return budget;
}

/** The entry of each heavy worker. A source run under Bun (the tests) names the `.ts` file, and the published package the `.js` file. */
function hostWorkerEntry(): string | URL {
    if (entryOverride !== undefined) return entryOverride;
    return new URL(import.meta.url.endsWith(".ts") ? "../tools/script/codemode-worker.ts" : "../tools/script/codemode-worker.js", import.meta.url);
}

type Slots = { width: number; inUse: number; readonly waiting: Array<() => void> };

/** An abortable bounded-concurrency slot queue. */
export type SlotQueue = {
    readonly acquire: (signal?: AbortSignal) => Promise<(() => void) | undefined>;
};

/** Create an abortable bounded-concurrency slot queue of `width` permits. */
export function createSlotQueue(width: number): SlotQueue {
    const slots: Slots = { width, inUse: 0, waiting: [] };
    return { acquire: (signal?: AbortSignal) => acquire(slots, signal) };
}

const defaultBudget = hostWorkerBudget(DEFAULT_HOST_WORKER_MEMORY_MIB);
const decodeSlots: Slots = { width: defaultBudget.decodeSlots, inUse: 0, waiting: [] };
const scriptSlots: Slots = { width: defaultBudget.scriptSlots, inUse: 0, waiting: [] };

/** The queue of the drawings. A drawing holds it and a decode slot. */
const drawingSlots: Slots = { width: 1, inUse: 0, waiting: [] };

/** The decode workers that wait for a task. There is at most one for each decode slot, because each one served a slot. */
const idleDecodeWorkers: ChildProcess[] = [];

/**
 * Wait for a slot, and give the function that frees it, or `undefined` when `signal` aborts first. An aborted wait
 * leaves the queue. The function frees the slot one time only.
 */
async function acquire(slots: Slots, signal?: AbortSignal): Promise<(() => void) | undefined> {
    if (signal?.aborted === true) return undefined;
    if (slots.inUse >= slots.width) {
        const granted = await new Promise<boolean>((resolve) => {
            const grant = (): void => {
                signal?.removeEventListener("abort", leave);
                resolve(true);
            };
            const leave = (): void => {
                const at = slots.waiting.indexOf(grant);
                if (at !== -1) slots.waiting.splice(at, 1);
                resolve(false);
            };
            slots.waiting.push(grant);
            signal?.addEventListener("abort", leave, { once: true });
        });
        if (!granted) return undefined;
    } else {
        slots.inUse += 1;
    }
    let freed = false;
    return () => {
        if (freed) return;
        freed = true;
        // A waiting task takes the slot directly, thus `inUse` stays the same and no new task can pass it.
        const next = slots.waiting.shift();
        if (next === undefined) slots.inUse -= 1;
        else next();
    };
}

/** Wait for a script slot, and give the function that frees it. Rejects with `signal`'s abort reason if `signal` aborts while waiting. */
export async function acquireScriptSlot(signal?: AbortSignal): Promise<() => void> {
    const free = await acquire(scriptSlots, signal);
    if (free === undefined) {
        signal?.throwIfAborted();
        throw new Error("a script slot wait with no signal ended with no slot");
    }
    return free;
}

/** The process ids of the decode workers that wait for a task, for a test. */
export function idleDecodeWorkersForTest(): number[] {
    return idleDecodeWorkers.map((worker) => worker.pid ?? -1);
}

/** The slots that are held and the tasks that wait, for a test. */
export function hostWorkerSlotsForTest(): {
    decode: { width: number; inUse: number; waiting: number };
    script: { width: number; inUse: number; waiting: number };
} {
    return {
        decode: { width: decodeSlots.width, inUse: decodeSlots.inUse, waiting: decodeSlots.waiting.length },
        script: { width: scriptSlots.width, inUse: scriptSlots.inUse, waiting: scriptSlots.waiting.length },
    };
}

/** The process ids of the script workers that run, for a test. */
export function scriptWorkersForTest(): number[] {
    return scriptWorkers.map((worker) => worker.pid ?? -1);
}

/** The options of one task: the cancel, and the deadline. */
export type HostTaskOptions = {
    readonly signal?: AbortSignal;
    readonly deadlineMs?: number;
};

/** Run one task in a slot that the caller holds. */
type TaskRun<Task extends HostTask> = <T extends Task>(task: T, options?: HostTaskOptions) => ResultAsync<HostTaskAnswer<T>, HostTaskFailure>;
export type DecodeRun = TaskRun<DecodeTask>;
export type DrawingRun = TaskRun<DrawTask>;

/** The slot that a task runs in. */
type SlotKind = "decode" | "drawing";

type Outcome<T extends HostTask> = { ok: true; answer: HostTaskAnswer<T> } | { ok: false; failure: HostTaskFailure };

/** The roots of the files that a Bun executable embeds. A child process sees none of them. */
const BUN_EMBEDDED_ROOTS = ["/$bunfs/", "B:/~BUN/", "B:\\~BUN\\"];

/** The name of the copy of an embedded entry in its directory. */
const ENTRY_COPY = "host-worker.js";

/** The copy of an embedded entry: its private directory, and the embedded entry that it copies. */
let entryCopy: { readonly directory: string; readonly embedded: string } | undefined;

/** Each directory of a copy that this process made, for the cleanup at its exit. */
const copyDirectories: string[] = [];

/**
 * Whether `path` is a directory that only this user owns and reaches. A cleaner of the temporary directory can remove
 * the directory of a long-lived host, and another user can then make a directory with the same name. A platform with
 * no user id (Windows) reports no mode bits of use, thus there the check is that the path is a directory.
 */
function isPrivateDirectory(path: string): boolean {
    let stat: Stats;
    try {
        stat = lstatSync(path);
    } catch {
        return false;
    }
    const uid = process.getuid?.();
    return stat.isDirectory() && (uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0));
}

/** Whether `path` is a regular file of this user. A cleaner of the temporary directory can remove the copy alone. */
function isOwnFile(path: string): boolean {
    let stat: Stats;
    try {
        stat = lstatSync(path);
    } catch {
        return false;
    }
    const uid = process.getuid?.();
    return stat.isFile() && (uid === undefined || stat.uid === uid);
}

/** Remove each directory of a copy that is still private to this user: its one file, then the empty directory. */
function removeEntryCopies(): void {
    for (const directory of copyDirectories) {
        if (!isPrivateDirectory(directory)) continue;
        try {
            rmSync(join(directory, ENTRY_COPY), { force: true });
            rmdirSync(directory);
        } catch {
            // A directory that another file holds stays; the process ends anyway.
        }
    }
}

/**
 * The copy of `embedded`, the entry inside a Bun executable, made again when it is gone, not private, or of another
 * entry. A child process sees no embedded file. The entry is one bundled file, thus the copy needs no other file. The
 * copy goes to a temporary name first, thus a partial write never stands as the copy. Only this user writes into its
 * directory, thus a copy that is there is the copy that the host wrote.
 */
function copyOfEmbeddedEntry(embedded: string): string {
    if (
        entryCopy === undefined ||
        entryCopy.embedded !== embedded ||
        !isPrivateDirectory(entryCopy.directory) ||
        !isOwnFile(join(entryCopy.directory, ENTRY_COPY))
    ) {
        const bytes = readFileSync(embedded);
        const directory = mkdtempSync(join(tmpdir(), "harness-worker-"));
        const part = join(directory, `${ENTRY_COPY}.part`);
        try {
            writeFileSync(part, bytes, { mode: 0o600, flag: "wx" });
            renameSync(part, join(directory, ENTRY_COPY));
        } catch (error) {
            rmSync(directory, { recursive: true, force: true });
            throw error;
        }
        if (copyDirectories.length === 0) process.once("exit", removeEntryCopies);
        copyDirectories.push(directory);
        entryCopy = { directory, embedded };
    }
    return join(entryCopy.directory, ENTRY_COPY);
}

/**
 * Start a heavy worker from `entry`: a child process with no environment variable of the host, in the directory of the
 * entry, which holds no `bunfig.toml` and no `.env` of the host. The empty environment prevents an accidental leak only:
 * a worker runs as the user of the host, thus it is a bound of memory, not of access. Under Node, `nodeExecArgv` is the
 * whole list of flags of the child, never `process.execArgv` of the host: a V8 heap flag of the host loosens each limit
 * that the child sets. The heap limit of a decode worker sits past its memory limit, thus the memory thread ends it
 * first, and a small container does not give V8 a default heap under the limit. Bun has no V8 heap, and it loads no
 * `.env` file with `--no-env-file`.
 */
function forkWorker(entry: string | URL, args: readonly string[], nodeExecArgv: readonly string[]): ChildProcess {
    const raw = entry instanceof URL ? fileURLToPath(entry) : entry;
    const embedded = BUN_EMBEDDED_ROOTS.some((root) => raw.startsWith(root));
    const file = embedded ? copyOfEmbeddedEntry(raw) : resolve(raw);
    const underBun = Object.hasOwn(process.versions, "bun");
    // Node propagates `NODE_V8_COVERAGE` through `env: {}` unless the key is present with `undefined`.
    const env: NodeJS.ProcessEnv = embedded ? { BUN_BE_BUN: "1", NODE_V8_COVERAGE: undefined } : { NODE_V8_COVERAGE: undefined };
    return fork(file, [...args], {
        cwd: dirname(file),
        env,
        execArgv: underBun ? ["--no-env-file"] : [...nodeExecArgv],
        serialization: "advanced",
        stdio: ["ignore", "ignore", "ignore", "ipc"],
    });
}

/** Start a decode worker that ends past `limitMib`. See {@link forkWorker} for its environment and its flags. */
function startDecodeWorker(limitMib: number): ChildProcess {
    const worker = forkWorker(
        hostWorkerEntry(),
        [DECODE_WORKER_ROLE, String(limitMib)],
        [`--max-old-space-size=${String(2 * limitMib)}`, `--max-semi-space-size=${String(WORKER_SEMI_SPACE_MIB)}`],
    );
    const drop = (): void => {
        const at = idleDecodeWorkers.indexOf(worker);
        if (at !== -1) idleDecodeWorkers.splice(at, 1);
    };
    worker.once("exit", drop);
    worker.once("close", drop);
    // A decode worker sends only the reply to its task, thus a message while it waits is a fault.
    worker.on("message", () => {
        if (idleDecodeWorkers.includes(worker)) worker.kill("SIGKILL");
    });
    return worker;
}

/** The script workers that run. */
const scriptWorkers: ChildProcess[] = [];

/**
 * Start a script worker from `entry`, defaulting to the configured worker entry override or the entry beside this
 * module, and hold the host open while it runs. Each isolate of the child gets the V8 limits of a script worker. The
 * caller owns the worker: it ends it with `SIGKILL` when the VM stops, and it frees the script slot when the worker
 * exited.
 */
export function startScriptWorker(entry?: string | URL): ChildProcess {
    const worker = forkWorker(
        entry ?? hostWorkerEntry(),
        [SCRIPT_WORKER_ROLE],
        [`--max-old-space-size=${String(SCRIPT_WORKER_HEAP_MIB)}`, `--max-semi-space-size=${String(WORKER_SEMI_SPACE_MIB)}`],
    );
    holdOpen(worker, true);
    if (worker.pid !== undefined) {
        scriptWorkers.push(worker);
        const drop = (): void => {
            const at = scriptWorkers.indexOf(worker);
            if (at !== -1) scriptWorkers.splice(at, 1);
        };
        worker.once("exit", drop);
        worker.once("close", drop);
    }
    return worker;
}

/** Let the host process end while `worker` waits for a task, or keep it alive while `worker` runs one. */
export function holdOpen(worker: ChildProcess, open: boolean): void {
    // Node holds the IPC channel apart from the process. Bun gives a channel with no `ref`, and the process holds it.
    const channel: { readonly ref?: () => void; readonly unref?: () => void } | null | undefined = worker.channel;
    if (open) {
        worker.ref();
        channel?.ref?.();
    } else {
        worker.unref();
        channel?.unref?.();
    }
}

/** End `worker`, and resolve when its process exited. */
function endWorker(worker: ChildProcess): Promise<void> {
    if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null) return Promise.resolve();
    // The host stays open for the exit, because the caller frees or uses the slot of the worker after it.
    holdOpen(worker, true);
    return new Promise((resolve) => {
        worker.once("exit", () => resolve());
        // An `error` is no exit, and one with no listener ends the host.
        worker.on("error", () => undefined);
        worker.kill("SIGKILL");
    });
}

/**
 * Run one decode in an idle decode worker, or in a new one. The answer is the value that the task gave, and the decode
 * worker then waits for the next task. A drawing runs in a new worker, which ends after its answer. Each other outcome
 * ends the decode worker, and the outcome resolves after it exited, thus the caller frees the slot of a process that
 * holds no memory. A task that throws is `crashed`. An exit by `SIGKILL` that the host did not send is `out_of_memory`:
 * the memory thread sends it, and so does the OOM killer of the kernel. A decode worker past its deadline is
 * `timed_out`, and `signal` ends it as `aborted`, also a signal that aborted before the start.
 */
function runInDecodeWorker<T extends HostTask>(slot: SlotKind, task: T, options: HostTaskOptions): Promise<Outcome<T>> {
    return new Promise((resolve) => {
        if (options.signal?.aborted === true) {
            resolve({ ok: false, failure: { kind: "aborted" } });
            return;
        }
        let worker: ChildProcess;
        try {
            worker = slot === "drawing" ? startDecodeWorker(DRAWING_SLOT_MIB) : (idleDecodeWorkers.pop() ?? startDecodeWorker(DECODE_SLOT_MIB));
        } catch (cause) {
            resolve({ ok: false, failure: { kind: "crashed", detail: `the decode worker did not start: ${errorMessageOf(cause) ?? "an unknown fault"}` } });
            return;
        }
        holdOpen(worker, true);
        let ended: HostTaskFailure | undefined;
        const deadline = AbortSignal.timeout(options.deadlineMs ?? DECODE_DEADLINE_MS);
        const detach = (): void => {
            deadline.removeEventListener("abort", onDeadline);
            options.signal?.removeEventListener("abort", onAbort);
            worker.off("message", onMessage);
            worker.off("exit", onExit);
            worker.off("error", onError);
        };
        const end = (failure: HostTaskFailure): void => {
            if (ended !== undefined) return;
            ended = failure;
            // A process that exited, or one that never started, sends no more `exit`, and a kill has no process to reach.
            if (worker.pid === undefined || worker.exitCode !== null || worker.signalCode !== null || !worker.kill("SIGKILL"))
                onExit(worker.exitCode, worker.signalCode);
        };
        const onExit = (code: number | null, signal: NodeJS.Signals | null): void => {
            detach();
            const failure: HostTaskFailure =
                ended ??
                (signal === "SIGKILL"
                    ? { kind: "out_of_memory" }
                    : {
                          kind: "crashed",
                          detail: `the decode worker exited with ${typeof signal === "string" ? `signal ${signal}` : `code ${String(code)}`} and no answer`,
                      });
            resolve({ ok: false, failure });
        };
        const onMessage = (message: unknown): void => {
            const reply = replySchemaOf<T>().safeParse(replyOf(task, message));
            if (!reply.success) {
                end({ kind: "crashed", detail: "the decode worker sent a message that is not a reply" });
                return;
            }
            if (!reply.data.ok) {
                end(
                    "answerTooLarge" in reply.data ? { kind: "answer_too_large" } : { kind: "crashed", detail: reply.data.detail.slice(0, FAULT_DETAIL_CHARS) },
                );
                return;
            }
            if (ended !== undefined) return;
            detach();
            const done: Outcome<T> = { ok: true, answer: reply.data.answer };
            if (slot === "decode" && reply.data.grownMib <= REUSE_GROWTH_MIB) {
                holdOpen(worker, false);
                idleDecodeWorkers.push(worker);
                resolve(done);
                return;
            }
            // The answer resolves after the exit, thus the caller frees the slot of a process that holds no memory.
            void endWorker(worker).then(() => resolve(done));
        };
        const onError = (error: Error): void => end({ kind: "crashed", detail: `the decode worker failed: ${errorMessageOf(error) ?? "an unknown fault"}` });
        const onAbort = (): void => end({ kind: "aborted" });
        const onDeadline = (): void => end({ kind: "timed_out" });
        worker.on("message", onMessage);
        worker.on("exit", onExit);
        worker.on("error", onError);
        options.signal?.addEventListener("abort", onAbort, { once: true });
        deadline.addEventListener("abort", onDeadline, { once: true });
        try {
            worker.send(task, (error) => {
                if (error !== null) onError(error);
            });
        } catch (cause) {
            end({ kind: "crashed", detail: `the decode worker took no task: ${errorMessageOf(cause) ?? "an unknown fault"}` });
        }
    });
}

/**
 * Hold a slot for `body`, and free it when `body` ends. A caller reads the bytes of a file inside `body`, thus a read
 * that waits for a slot holds no bytes, and the process holds the bytes of at most the decode slots. A drawing waits in
 * the queue of the drawings first, thus a drawing that waits for another one holds no decode slot. An abort of `signal`
 * while the caller waits gives `aborted`, and `body` does not run.
 *
 * A `body` that ends before a read that it started gives the read to `outlast`. The decode slot then stays held until
 * the read ends, because the read still holds its bytes.
 */
async function withSlot<Task extends HostTask, R>(
    slot: SlotKind,
    signal: AbortSignal | undefined,
    body: (run: TaskRun<Task>, outlast: (read: Promise<unknown>) => void) => Promise<R>,
): Promise<Result<R, { readonly kind: "aborted" }>> {
    const run: TaskRun<Task> = (task, options = {}) =>
        new ResultAsync(
            runInDecodeWorker(slot, task, { ...options, signal: options.signal ?? signal }).then((outcome) =>
                outcome.ok ? ok(outcome.answer) : err(outcome.failure),
            ),
        );
    const freeDrawing = slot === "drawing" ? await acquire(drawingSlots, signal) : () => undefined;
    if (freeDrawing === undefined) return err({ kind: "aborted" });
    let freeDecode: (() => void) | undefined;
    let left: Promise<unknown> | undefined;
    try {
        freeDecode = await acquire(decodeSlots, signal);
        if (freeDecode === undefined) return err({ kind: "aborted" });
        // The slot of a drawing holds no memory for an idle decode worker beside it.
        const idle = slot === "drawing" ? idleDecodeWorkers.pop() : undefined;
        if (idle !== undefined) await endWorker(idle);
        if (signal?.aborted === true) return err({ kind: "aborted" });
        return ok(
            await body(run, (read) => {
                left = read;
            }),
        );
    } finally {
        freeDrawing();
        if (freeDecode !== undefined) {
            if (left === undefined) freeDecode();
            else void left.then(freeDecode, freeDecode);
        }
    }
}

/** Hold a decode slot for `body`. See {@link withSlot}. */
export function withDecodeSlot<R>(signal: AbortSignal | undefined, body: (run: DecodeRun) => Promise<R>): Promise<Result<R, { readonly kind: "aborted" }>> {
    return withSlot("decode", signal, body);
}

/** Hold the slot of a drawing for `body`. See {@link withSlot}. */
export function withDrawingSlot<R>(
    signal: AbortSignal | undefined,
    body: (run: DrawingRun, outlast: (read: Promise<unknown>) => void) => Promise<R>,
): Promise<Result<R, { readonly kind: "aborted" }>> {
    return withSlot("drawing", signal, body);
}

/** Run one decode in a decode slot, after the slot is free. See {@link withDecodeSlot}. */
export function runHostTask<T extends DecodeTask>(task: T, options: HostTaskOptions = {}): ResultAsync<HostTaskAnswer<T>, HostTaskFailure> {
    return new ResultAsync(withDecodeSlot(options.signal, (run) => Promise.resolve(run(task, options)))).andThen((ran) => ran);
}

/**
 * The exact buffer of `bytes`: the buffer of a view that covers it whole, or a copy of a view of part of a buffer (a
 * pooled `Buffer`). A task carries the buffer to its decode worker, thus it carries no other bytes of the pool.
 */
export function ownBuffer(bytes: Uint8Array): ArrayBuffer {
    if (bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength && bytes.buffer instanceof ArrayBuffer) return bytes.buffer;
    const copy = new ArrayBuffer(bytes.byteLength);
    new Uint8Array(copy).set(bytes);
    return copy;
}
