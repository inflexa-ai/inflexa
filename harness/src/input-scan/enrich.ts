/**
 * Per-shape header readout.
 *
 * Split by what the readout needs. A header that sits at the front of the file —
 * magic bytes, a `##` preamble, a delimited header row, a compressed prefix — is
 * reachable from a bounded read, so it runs in this process over the workspace read
 * seam (see `readout.ts`) and costs no sandbox round trip.
 *
 * A Parquet table and a DOCX or XLSX document under a byte cap run in a decode worker
 * (`lib/host-workers.ts`), because each parser takes user-supplied bytes. The Parquet
 * readout reads the footer of its file only, on the table decode of `read_table`, with no row. The HDF5
 * family and a PDF read in the sandbox, from
 * `decoder/container_readout.py`, a package asset delivered on the command line
 * through the existing `runSandboxExec` path.
 *
 * Cost is O(shapes), not O(files): shapes are observed from names and sizes alone, so
 * enrichment reads a bounded number of members per shape whatever the tree's size.
 */

import { readFile } from "node:fs/promises";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { EmitFn } from "../tools/define-tool.js";
import type { BoundLease } from "../sandbox/leases.js";
import { runSandboxExec } from "../tools/workspace/run-exec.js";
import type { ExecResult } from "../sandbox/types.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import type { OpenFile } from "../workspace/read-access.js";
import { ownBuffer, withDecodeSlot, type HostTaskFailure } from "../lib/host-workers.js";
import { DOCUMENT_READOUT_BYTES, isHostContainerFormat, type HostContainerFormat } from "./container-readout.js";
import { joinKeys } from "./readout.js";
import { TABLE_READ_CAP_BYTES } from "../tools/script/file-tools.js";
import type { TableAnswer } from "../workspace/decode-tasks.js";

import { READOUT_PREFIX_BYTES, readPrefix } from "./readout.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { presentAt } from "../lib/present.js";
import { collapseWhitespace } from "../lib/text.js";
import type { FileShape, HeaderReadout } from "./types.js";

/** Members decoded per shape. One is enough to characterise a set whose names already match. */
export const MEMBERS_DECODED_PER_SHAPE = 1;

/** Wall-clock bound on the container-decode exec. It opens footers, nothing more. */
const ENRICH_TIMEOUT_SECONDS = 120;

/** Characters of decoder stderr carried into a per-file reason. */
const MAX_STDERR_CHARS = 160;

/** The formats whose readout runs in the sandbox. */
export const SANDBOX_CONTAINER_FORMATS: ReadonlySet<string> = new Set(["hdf5", "h5ad", "loom", "pdf"]);

/** A container that reads in the host: a Parquet file on the path of `read_table`, or a zip document. */
type HostFormat = HostContainerFormat | "parquet";

function hostFormatOf(format: string): HostFormat | undefined {
    return format === "parquet" || isHostContainerFormat(format) ? format : undefined;
}

/** The first read of the end of a Parquet file. Most footers fit in it. */
const PARQUET_TAIL_BYTES = 64 * 1024;

/** The length of the footer and the magic bytes, after the footer of a Parquet file. */
const PARQUET_TRAILER_BYTES = 8;

/** Whether a target decodes in the sandbox. A wrapped container is no container that the decoder opens. */
function decodesInSandbox(target: ReadoutTargetSpec): boolean {
    return target.wrapper === undefined && SANDBOX_CONTAINER_FORMATS.has(target.format);
}

/**
 * The deadline of one container readout in the host. The decode slots serve each tenant of the process, and a readout
 * parses a footer or a small zip part, thus it never needs the whole deadline of a decode.
 */
const CONTAINER_READOUT_DEADLINE_MS = 5_000;

/**
 * The time of all the container readouts in the host of one call. A crafted container can take each readout to its
 * deadline, and a call reads one target for each set and some leftovers. The sandbox exec of the HDF5 readouts has
 * its own bound of {@link ENRICH_TIMEOUT_SECONDS}.
 */
export const CONTAINER_READOUT_BUDGET_MS = 30_000;

const BUDGET_SPENT = "readout budget spent";
const SKIPPED_AFTER_RESTART = "readout skipped after a restart: acquire a sandbox to read this file";
const CANCELLED = "container decode was cancelled";
const NEEDS_SANDBOX = "the host cannot read this format: acquire a sandbox to read this file";

const CONTAINER_DECODER = new URL("./decoder/container_readout.py", import.meta.url);

/** One file to read a header from, and what the scan already knows about its bytes. */
export type ReadoutTargetSpec = {
    readonly path: string;
    readonly format: string;
    readonly wrapper?: string;
};

export type ReadHeadersArgs = {
    readonly targets: readonly ReadoutTargetSpec[];
    readonly session: AgentSession;
    readonly fs: WorkspaceFilesystem;
    /** Omit the lease to skip the sandbox readouts; every other format still reads. */
    readonly lease?: BoundLease;
    /** Absolute in-sandbox path of the analysis root (`/{analysisId}`). An absolute target path is its own sandbox path. */
    readonly mountRoot: string;
    readonly emit: EmitFn;
    readonly signal?: AbortSignal;
    /** The time of the container readouts in the host. Default {@link CONTAINER_READOUT_BUDGET_MS}. */
    readonly budgetMs?: number;
    /**
     * Do not read a Parquet file in the host. A workflow that runs again after a stop during or after its readouts sets
     * it. A decode past its memory limit ends only its decode worker, but a kernel OOM of the container after an
     * overshoot of the limit stops the whole process, and it would stop each recovery at the same file.
     */
    readonly skipHostParquet?: boolean;
};

export type EnrichShapesArgs = {
    readonly shapes: readonly FileShape[];
    readonly session: AgentSession;
    readonly fs: WorkspaceFilesystem;
    /** Omit the lease to skip the sandbox readouts; every other format still reads. */
    readonly lease?: BoundLease;
    /** Absolute in-sandbox path of the analysis root (`/{analysisId}`). */
    readonly mountRoot: string;
    readonly emit: EmitFn;
    readonly signal?: AbortSignal;
};

/**
 * Read a header from each named file, keyed by path.
 *
 * A target whose readout failed carries an `unavailable` note rather than vanishing: the
 * readout is enrichment, and a menu without it still carries every structural observation
 * the agent's grouping rests on.
 */
export async function readHeaders(args: ReadHeadersArgs): Promise<Map<string, HeaderReadout>> {
    const readouts = new Map<string, HeaderReadout>();
    const containers: ReadoutTargetSpec[] = [];
    const inHost: { readonly path: string; readonly format: HostFormat }[] = [];
    const prefixed: ReadoutTargetSpec[] = [];
    for (const target of args.targets) {
        const { path } = target;
        const format = target.wrapper === undefined ? hostFormatOf(target.format) : undefined;
        if (decodesInSandbox(target)) containers.push(target);
        else if (format === "parquet" && args.skipHostParquet === true) readouts.set(path, { path, fields: {}, unavailable: SKIPPED_AFTER_RESTART });
        else if (format !== undefined) inHost.push({ path, format });
        else prefixed.push(target);
    }

    // The container readouts run one at a time, in one budget: the decode slots serve each tenant of the process, and
    // one profile holds at most one of them, for a bounded time.
    const readInHost = async (): Promise<void> => {
        const budget = AbortSignal.timeout(args.budgetMs ?? CONTAINER_READOUT_BUDGET_MS);
        const signal = args.signal === undefined ? budget : AbortSignal.any([args.signal, budget]);
        for (const { path, format } of inHost) {
            const readout = budget.aborted ? undefined : await readFromContainer(args, path, format, signal);
            const spent = readout === undefined || (budget.aborted && readout.unavailable === CANCELLED);
            readouts.set(path, spent ? { path, fields: {}, unavailable: BUDGET_SPENT } : readout);
        }
    };
    await Promise.all([readInHost(), readFromPrefixes(args, prefixed, readouts)]);

    const { lease } = args;
    if (containers.length > 0 && lease) {
        for (const [path, readout] of await decodeContainers(args, lease, containers)) readouts.set(path, readout);
    } else {
        for (const { path } of containers) readouts.set(path, { path, fields: {}, unavailable: NEEDS_SANDBOX });
    }
    return readouts;
}

/**
 * Read one member per shape and attach the readout.
 *
 * A shape whose readout failed keeps its `unavailable` note rather than losing the
 * shape, for the same reason.
 */
export async function enrichShapes(args: EnrichShapesArgs): Promise<FileShape[]> {
    const targets = new Map<string, FileShape>();
    for (const shape of args.shapes) {
        const path = shape.examplePaths.slice(0, MEMBERS_DECODED_PER_SHAPE)[0];
        if (path !== undefined && !targets.has(path)) targets.set(path, shape);
    }
    if (targets.size === 0) return [...args.shapes];

    const readouts = await readHeaders({
        ...args,
        targets: [...targets.entries()].map(([path, shape]) => ({ path, format: shape.format, wrapper: shape.wrapper })),
    });

    const byShape = new Map<string, HeaderReadout>();
    for (const [path, shape] of targets) {
        const readout = readouts.get(path);
        if (readout) byShape.set(shape.id, readout);
    }

    return args.shapes.map((shape) => {
        const header = byShape.get(shape.id);
        return header ? { ...shape, header } : shape;
    });
}

/** Read the header of each target whose first bytes hold it. */
async function readFromPrefixes(args: ReadHeadersArgs, targets: readonly ReadoutTargetSpec[], readouts: Map<string, HeaderReadout>): Promise<void> {
    const read = await args.fs.readAccess.firstBytes(
        args.session,
        targets.map(({ path }) => path),
        READOUT_PREFIX_BYTES,
        (prefix, file, index) => {
            const { format, wrapper } = presentAt(targets, index, "a readout target");
            return readPrefix({ prefix, format, wrapper, more: file.size > prefix.length });
        },
    );
    for (const [index, { path }] of targets.entries()) {
        const outcome = presentAt(read, index, "the readout of a target");
        const readout = outcome.kind === "ok" ? outcome.value : { fields: {}, unavailable: `prefix unreadable (${outcome.kind})` };
        readouts.set(path, { path, fields: readout.fields, unavailable: readout.unavailable });
    }
}

/**
 * Read a container in a decode worker. The bytes load inside the decode slot, thus the process holds the bytes of at
 * most the decode slots. A Parquet file gives its footer to the table decode, with no row: the footer gives the
 * columns and the row count, and no page decodes.
 */
async function readFromContainer(args: ReadHeadersArgs, path: string, format: HostFormat, signal: AbortSignal): Promise<HeaderReadout> {
    const held = await withDecodeSlot(signal, async (run): Promise<HeaderReadout> => {
        const bytes = await containerBytes(args, path, format);
        if (typeof bytes === "string") return { path, fields: {}, unavailable: bytes };
        const buffer = ownBuffer(bytes);
        const options = { deadlineMs: CONTAINER_READOUT_DEADLINE_MS };
        if (format === "parquet") {
            const table = await run({ kind: "table", bytes: buffer, path, format, options: { limit: 0, cellBudget: 1, numericText: false } }, options);
            return table.isErr() ? { path, fields: {}, unavailable: decodeFailure(table.error) } : parquetReadout(path, table.value);
        }
        const answer = await run({ kind: "container-readout", bytes: buffer, path, format }, options);
        if (answer.isErr()) return { path, fields: {}, unavailable: decodeFailure(answer.error) };
        return { path, fields: answer.value.readout.fields, unavailable: answer.value.readout.unavailable };
    });
    return held.isOk() ? held.value : { path, fields: {}, unavailable: CANCELLED };
}

/** The fields of a Parquet table read with no row: its columns and its row count. */
function parquetReadout(path: string, table: TableAnswer): HeaderReadout {
    if (table.kind !== "rows") return { path, fields: {}, unavailable: "the parquet read did not succeed" };
    return { path, fields: { columnCount: table.columns.length, columns: joinKeys(table.columns), rowCount: table.totalRows } };
}

/** The bytes of a container that its readout parses, or why the readout reads none. */
async function containerBytes(args: ReadHeadersArgs, path: string, format: HostFormat): Promise<Buffer | string> {
    const read = await args.fs.readAccess.open(args.session, path, {}, (open) => (format === "parquet" ? parquetFooter(open) : wholeDocument(open)));
    return read.match(
        (outcome) => (outcome.kind === "ok" ? outcome.value : `container unreadable (${outcome.kind})`),
        () => "container unreadable (failed)",
    );
}

async function wholeDocument({ file, bytes }: OpenFile): Promise<Buffer | string> {
    return file.size > DOCUMENT_READOUT_BYTES ? tooLarge("file", DOCUMENT_READOUT_BYTES) : bytes(0, file.size);
}

/** The end of a Parquet file from the start of its footer. A trailer that declares a wrong length gives what the decode refuses. */
async function parquetFooter({ file, bytes }: OpenFile): Promise<Buffer | string> {
    const tail = await bytes(Math.max(0, file.size - PARQUET_TAIL_BYTES), PARQUET_TAIL_BYTES);
    if (tail.length < PARQUET_TRAILER_BYTES || tail.toString("latin1", tail.length - 4) !== "PAR1") return tail;
    const length = tail.readUInt32LE(tail.length - PARQUET_TRAILER_BYTES) + PARQUET_TRAILER_BYTES;
    if (length <= tail.length || length > file.size) return tail;
    if (length > TABLE_READ_CAP_BYTES) return tooLarge("footer", TABLE_READ_CAP_BYTES);
    return Buffer.concat([await bytes(file.size - length, length - tail.length), tail]);
}

function tooLarge(what: "file" | "footer", cap: number): string {
    return `${what} larger than the readout's byte cap of ${String(cap / (1024 * 1024))} MiB: acquire a sandbox to read this file`;
}

function decodeFailure(failure: HostTaskFailure): string {
    switch (failure.kind) {
        case "out_of_memory":
            return "container decode passed the memory of its worker";
        case "timed_out":
            return "container decode passed its time limit";
        case "aborted":
            return CANCELLED;
        case "answer_too_large":
            return "container decode gave an answer past its size limit";
        case "crashed":
            return `container decode failed: ${failure.detail}`;
        default: {
            const unhandled: never = failure;
            throw new Error(`unhandled worker failure: ${JSON.stringify(unhandled)}`);
        }
    }
}

/** One JSON line the decoder prints on stdout: the path it read, its fields, or why it could not. */
const ReadoutLineSchema = z.object({
    path: z.string().optional(),
    fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    unavailable: z.string().optional(),
});

async function decodeContainers(args: ReadHeadersArgs, lease: BoundLease, containers: readonly ReadoutTargetSpec[]): Promise<Map<string, HeaderReadout>> {
    const readouts = new Map<string, HeaderReadout>();
    const source = await readFile(CONTAINER_DECODER, "utf8").catch(() => undefined);
    if (source === undefined) {
        for (const { path } of containers) readouts.set(path, { path, fields: {}, unavailable: "container decoder is missing from this build" });
        return readouts;
    }

    const byAbsolute = new Map<string, ReadoutTargetSpec>();
    for (const target of containers) byAbsolute.set(target.path.startsWith("/") ? target.path : `${args.mountRoot}/${target.path}`, target);

    const ran = await runSandboxExec({
        lease,
        command: ["python3", "-c", source, ...byAbsolute.keys()],
        timeoutSeconds: ENRICH_TIMEOUT_SECONDS,
        emit: args.emit,
    });
    if (ran.isErr()) {
        for (const { path } of containers) readouts.set(path, { path, fields: {}, unavailable: ran.error.error });
        return readouts;
    }
    const result = ran.value;

    for (const line of result.stdout.split("\n")) {
        const trimmed = line.trim();
        if (!trimmed.startsWith("{")) continue;
        let parsed: z.ZodSafeParseResult<z.infer<typeof ReadoutLineSchema>>;
        try {
            parsed = safeParseJsonAs(trimmed, ReadoutLineSchema);
        } catch {
            // The sandbox caps stdout and a timeout can stop the decoder mid-write, so the last line can be cut.
            continue;
        }
        if (!parsed.success) continue;
        const target = parsed.data.path ? byAbsolute.get(parsed.data.path) : undefined;
        if (!target) continue;
        readouts.set(target.path, {
            path: target.path,
            fields: parsed.data.fields ?? {},
            unavailable: parsed.data.unavailable,
        });
    }

    // A target the decoder said nothing about is told WHY, from the exec's own outcome: the
    // decoder reports per path and exits 0 even when every path failed, so a silent gap is
    // the exec itself having timed out, died, or never started — and "reported nothing" on
    // its own is the one thing a reader cannot diagnose.
    const failure = describeExecFailure(result);
    for (const { path } of containers) {
        if (!readouts.has(path)) readouts.set(path, { path, fields: {}, unavailable: failure });
    }
    return readouts;
}

const CUT_OUTPUT_REASON = "container decoder output was cut at the sandbox byte cap";

function describeExecFailure(result: ExecResult): string {
    const cut = result.stdoutTruncated ? ` (${CUT_OUTPUT_REASON})` : "";
    if (result.timedOut) return `container decoder timed out after ${ENRICH_TIMEOUT_SECONDS}s${cut}`;
    if (result.syntheticFailure) return `container decoder did not complete: ${result.syntheticFailure.reason}${cut}`;
    if (result.exitCode !== 0) {
        const stderr = collapseWhitespace(result.stderr).slice(0, MAX_STDERR_CHARS);
        return `container decoder exited ${result.exitCode ?? "with no code"}${stderr ? `: ${stderr}` : ""}${cut}`;
    }
    if (result.stdoutTruncated) return CUT_OUTPUT_REASON;
    return "container decoder reported nothing for this member";
}
