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
 * `decoder/container_readout.py`, whose text goes on the command line
 * through the existing `runSandboxExec` path.
 *
 * Cost is O(shapes), not O(files): shapes are observed from names and sizes alone, so
 * enrichment reads a bounded number of members per shape whatever the tree's size.
 */

import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { EmitFn } from "../tools/define-tool.js";
import type { BoundLease } from "../sandbox/leases.js";
import { runSandboxExec } from "../tools/workspace/run-exec.js";
import type { ExecResult } from "../sandbox/types.js";
import type { WorkspaceFilesystem } from "../workspace/filesystem.js";
import { ownBuffer, withDecodeSlot } from "../lib/host-workers.js";
import { DOCUMENT_READOUT_BYTES, isHostContainerFormat, type HostContainerFormat } from "./container-readout.js";
import { CONTAINER_READOUT_SOURCE } from "./container-readout-source.js";
import { joinKeys } from "./readout.js";

import { CONTAINER_READOUT_DEADLINE_MS, READOUT_CANCELLED, readoutFailure, readoutTooLarge } from "./host-readout.js";
import { footerThrough, readParquetHeader } from "./parquet-header.js";
import { READOUT_PREFIX_BYTES, readPrefix } from "./readout.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import { presentAt } from "../lib/present.js";
import { collapseWhitespace, cutText } from "../lib/text.js";
import type { FileShape, HeaderReadout } from "./types.js";

/** Members decoded per shape. One is enough to characterise a set whose names already match. */
export const MEMBERS_DECODED_PER_SHAPE = 1;

/** Wall-clock bound on the container-decode exec. It opens footers, nothing more. */
const ENRICH_TIMEOUT_SECONDS = 120;

/** Characters of decoder stderr carried into a per-file reason. */
const MAX_STDERR_CHARS = 160;

/** The formats whose readout runs in the sandbox. */
export const SANDBOX_CONTAINER_FORMATS: ReadonlySet<string> = new Set(["hdf5", "h5ad", "h5mu", "h5seurat", "loom", "cool", "mcool", "pdf"]);

/** A container that reads in the host: a Parquet file on the path of `read_table`, or a zip document. */
type HostFormat = HostContainerFormat | "parquet";

function hostFormatOf(format: string): HostFormat | undefined {
    return format === "parquet" || isHostContainerFormat(format) ? format : undefined;
}

/** Whether a target decodes in the sandbox. A wrapped container is no container that the decoder opens. */
function decodesInSandbox(target: ReadoutTargetSpec): boolean {
    return target.wrapper === undefined && SANDBOX_CONTAINER_FORMATS.has(target.format);
}

/**
 * The time of all the container readouts in the host of one call. A crafted container can take each readout to its
 * deadline, and a call reads one target for each set and some leftovers. The sandbox exec of the HDF5 readouts has
 * its own bound of {@link ENRICH_TIMEOUT_SECONDS}.
 */
export const CONTAINER_READOUT_BUDGET_MS = 30_000;

const BUDGET_SPENT = "readout budget spent";
const SKIPPED_AFTER_RESTART = "readout skipped after a restart: acquire a sandbox to read this file";
const NEEDS_SANDBOX = "the host cannot read this format: acquire a sandbox to read this file";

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
            const spent = readout === undefined || (budget.aborted && readout.unavailable === READOUT_CANCELLED);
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
        if (header === undefined) return shape;
        // A version is no fact for the agent that reads the shapes.
        const { version: _version, ...shown } = header;
        return { ...shape, header: shown };
    });
}

/** Read the header of each target whose first bytes hold it. */
async function readFromPrefixes(args: ReadHeadersArgs, targets: readonly ReadoutTargetSpec[], readouts: Map<string, HeaderReadout>): Promise<void> {
    const read = await args.fs.readAccess.firstBytes(
        args.session,
        targets.map(({ path }) => path),
        READOUT_PREFIX_BYTES,
        async (prefix, file, index) => {
            const { format, wrapper } = presentAt(targets, index, "a readout target");
            return { version: file.version, readout: await readPrefix({ prefix, format, wrapper, more: file.size > prefix.length }) };
        },
    );
    for (const [index, { path }] of targets.entries()) {
        const outcome = presentAt(read, index, "the readout of a target");
        if (outcome.kind !== "ok") {
            readouts.set(path, { path, fields: {}, unavailable: `prefix unreadable (${outcome.kind})` });
            continue;
        }
        const { version, readout } = outcome.value;
        readouts.set(path, { path, fields: readout.fields, unavailable: readout.unavailable, version });
    }
}

/**
 * Read a container in a decode worker. The bytes load inside the decode slot, thus the process holds the bytes of at
 * most the decode slots.
 */
async function readFromContainer(args: ReadHeadersArgs, path: string, format: HostFormat, signal: AbortSignal): Promise<HeaderReadout> {
    if (format === "parquet") {
        const header = await readParquetHeader(footerThrough(args.fs.readAccess, args.session), path, signal);
        if (header.isErr()) return { path, fields: {}, unavailable: header.error };
        const { columns, columnCount, rowCount, file } = header.value;
        return { path, fields: { columnCount, columns: joinKeys(columns), rowCount }, version: file.version };
    }
    const held = await withDecodeSlot(signal, async (run): Promise<HeaderReadout> => {
        const document = await documentBytes(args, path);
        if (typeof document === "string") return { path, fields: {}, unavailable: document };
        const answer = await run({ kind: "container-readout", bytes: ownBuffer(document.bytes), path, format }, { deadlineMs: CONTAINER_READOUT_DEADLINE_MS });
        if (answer.isErr()) return { path, fields: {}, unavailable: readoutFailure(answer.error) };
        return { path, fields: answer.value.readout.fields, unavailable: answer.value.readout.unavailable, version: document.version };
    });
    return held.isOk() ? held.value : { path, fields: {}, unavailable: READOUT_CANCELLED };
}

/** The whole bytes of a document that its readout parses, or why the readout reads none. */
async function documentBytes(args: ReadHeadersArgs, path: string): Promise<{ readonly bytes: Buffer; readonly version: string } | string> {
    const read = await args.fs.readAccess.open(args.session, path, {}, async ({ file, bytes }) =>
        file.size > DOCUMENT_READOUT_BYTES ? readoutTooLarge("file", DOCUMENT_READOUT_BYTES) : { bytes: await bytes(0, file.size), version: file.version },
    );
    return read.match(
        (outcome) => (outcome.kind === "ok" ? outcome.value : `container unreadable (${outcome.kind})`),
        () => "container unreadable (failed)",
    );
}

/** One JSON line the decoder prints on stdout: the path it read, its fields, or why it could not. */
const ReadoutLineSchema = z.object({
    path: z.string().optional(),
    fields: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
    unavailable: z.string().optional(),
});

async function decodeContainers(args: ReadHeadersArgs, lease: BoundLease, containers: readonly ReadoutTargetSpec[]): Promise<Map<string, HeaderReadout>> {
    const readouts = new Map<string, HeaderReadout>();
    const byAbsolute = new Map<string, ReadoutTargetSpec>();
    for (const target of containers) byAbsolute.set(target.path.startsWith("/") ? target.path : `${args.mountRoot}/${target.path}`, target);

    const ran = await runSandboxExec({
        lease,
        command: ["python3", "-c", CONTAINER_READOUT_SOURCE, ...byAbsolute.keys()],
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
        const stderr = cutText(collapseWhitespace(result.stderr), MAX_STDERR_CHARS);
        return `container decoder exited ${result.exitCode ?? "with no code"}${stderr ? `: ${stderr}` : ""}${cut}`;
    }
    if (result.stdoutTruncated) return CUT_OUTPUT_REASON;
    return "container decoder reported nothing for this member";
}
