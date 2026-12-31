import { ResultAsync } from "neverthrow";

/**
 * Render a byte count with IEC labels, in the largest unit that keeps it readable: whole bytes and
 * `B` below 1024, then one decimal and `KiB`, `MiB`, `GiB`, or `TiB`. A count above the top unit stays
 * in `TiB`. It is not `Number.prototype.formatBytes`, which labels with `KB` and rounds differently.
 */
export function formatIecBytes(bytes: number): string {
    if (bytes < 1024) return `${bytes} B`;
    let value = bytes / 1024;
    for (const unit of ["KiB", "MiB", "GiB"]) {
        if (value < 1024) return `${value.toFixed(1)} ${unit}`;
        value /= 1024;
    }
    return `${value.toFixed(1)} TiB`;
}

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

/** The text of `bytes`, with a byte order mark kept, or `null` when a byte is not UTF-8. */
export function decodeStrictUtf8(bytes: Uint8Array): string | null {
    try {
        return strictUtf8.decode(bytes);
    } catch {
        return null;
    }
}

/**
 * The first bytes of a stream as text, and how the read ended: at the end of the stream, past the bound, or at a read
 * fault. A caller tells an output that is too large from a pipe that failed.
 */
export type StreamPrefix =
    { readonly text: string; readonly end: "whole" | "bound" } | { readonly text: string; readonly end: "fault"; readonly cause: unknown };

/** A {@link StreamPrefix} with the bytes as they came. */
export type BytePrefix =
    | { readonly bytes: Uint8Array<ArrayBuffer>; readonly end: "whole" | "bound" }
    | { readonly bytes: Uint8Array<ArrayBuffer>; readonly end: "fault"; readonly cause: unknown };

/** Options of {@link readPrefix} and {@link readBytePrefix}. */
export type ReadPrefixOpts = {
    /** The bytes at the start of the stream that the text keeps. Absent: the bytes up to `maxBytes`. */
    readonly keepBytes?: number;
    /** An abort cancels the stream. A read that the abort stops ends with a fault whose cause is the reason of the abort, and a read past its bound ends at the bound. */
    readonly signal?: AbortSignal;
};

/**
 * Read at most `maxBytes` bytes of `stream`, and give the first `keepBytes` of them as text, with how the read ended. A
 * stream that the code does not control, for example the answer of an endpoint or the output of a helper command, can
 * be endless, thus the read stops past the bound and cancels the rest. A `keepBytes` below `maxBytes` reads the bytes
 * after the kept ones and drops them, because a cancel closes a pipe that a running command still writes to.
 */
export async function readPrefix(stream: ReadableStream<Uint8Array> | null, maxBytes: number, opts: ReadPrefixOpts = {}): Promise<StreamPrefix> {
    const { bytes, ...rest } = await readBytePrefix(stream, maxBytes, opts);
    return { text: new TextDecoder().decode(bytes), ...rest };
}

/** {@link readPrefix} for content that the caller passes on as bytes. */
export async function readBytePrefix(stream: ReadableStream<Uint8Array> | null, maxBytes: number, opts: ReadPrefixOpts = {}): Promise<BytePrefix> {
    if (stream === null) return { bytes: new Uint8Array(), end: "whole" };
    const keepBytes = Math.min(opts.keepBytes ?? maxBytes, maxBytes);
    const { signal } = opts;
    const reader = stream.getReader();
    const chunks: Uint8Array[] = [];
    let kept = 0;
    let bytes = 0;
    const prefix = (): Uint8Array<ArrayBuffer> => Buffer.concat(chunks).subarray(0, keepBytes);
    // A cancel that fails changes nothing: the read ends either way. A cancel settles the read that waits.
    const cancel = (reason?: unknown): Promise<void> => reader.cancel(reason).catch(() => undefined);
    const abort = (): void => void cancel(signal?.reason);
    signal?.addEventListener("abort", abort, { once: true });
    if (signal?.aborted) abort();
    try {
        for (;;) {
            const read = await ResultAsync.fromPromise(reader.read(), (cause) => cause);
            if (signal?.aborted) return { bytes: prefix(), end: "fault", cause: signal.reason };
            if (read.isErr()) return { bytes: prefix(), end: "fault", cause: read.error };
            if (read.value.done) return { bytes: prefix(), end: "whole" };
            bytes += read.value.value.byteLength;
            if (kept < keepBytes) {
                chunks.push(read.value.value);
                kept += read.value.value.byteLength;
            }
            if (bytes > maxBytes) {
                await cancel();
                return { bytes: prefix(), end: "bound" };
            }
        }
    } finally {
        signal?.removeEventListener("abort", abort);
    }
}
