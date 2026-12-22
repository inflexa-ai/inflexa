/** What the container readouts in the host share: their deadline, and the reason that a readout shows when it gives nothing. */

import type { HostTaskFailure } from "../lib/host-workers.js";

/**
 * The deadline of one container readout in the host. The decode slots serve each tenant of the process, and a readout
 * parses a footer or a small zip part, thus it never needs the whole deadline of a decode.
 */
export const CONTAINER_READOUT_DEADLINE_MS = 5_000;

/** Why a container readout gave nothing, when its signal ended it. */
export const READOUT_CANCELLED = "container decode was cancelled";

export function readoutTooLarge(what: "file" | "footer", cap: number): string {
    return `${what} larger than the readout's byte cap of ${String(cap / (1024 * 1024))} MiB: acquire a sandbox to read this file`;
}

export function readoutFailure(failure: HostTaskFailure): string {
    switch (failure.kind) {
        case "out_of_memory":
            return "container decode passed the memory of its worker";
        case "timed_out":
            return "container decode passed its time limit";
        case "aborted":
            return READOUT_CANCELLED;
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
