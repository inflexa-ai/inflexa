/** The columns and the row count of a Parquet file, from its footer. No page decodes, and no row leaves the decode worker. */

import { err, ok, type Result } from "neverthrow";

import type { AgentSession } from "../auth/types.js";
import { ownBuffer, withDecodeSlot } from "../lib/host-workers.js";
import { TABLE_READ_CAP_BYTES } from "../tools/script/file-tools.js";
import type { OpenFile, ReadAccess } from "../workspace/read-access.js";
import { CONTAINER_READOUT_DEADLINE_MS, READOUT_CANCELLED, readoutFailure, readoutTooLarge } from "./host-readout.js";

/** The first read of the end of a Parquet file. Most footers fit in it. */
const PARQUET_TAIL_BYTES = 64 * 1024;

/** The length of the footer and the magic bytes, after the footer of a Parquet file. */
const PARQUET_TRAILER_BYTES = 8;

export type ParquetHeader = { readonly columns: readonly string[]; readonly rowCount: number };

/** Read the header of one Parquet file in a decode slot. The error is the reason that a readout shows. */
export async function readParquetHeader(
    readAccess: ReadAccess,
    session: AgentSession,
    path: string,
    signal: AbortSignal,
): Promise<Result<ParquetHeader, string>> {
    const held = await withDecodeSlot(signal, async (run): Promise<Result<ParquetHeader, string>> => {
        const read = await readAccess.open(session, path, {}, parquetFooter);
        if (read.isErr()) return err("container unreadable (failed)");
        if (read.value.kind !== "ok") return err(`container unreadable (${read.value.kind})`);
        const footer = read.value.value;
        if (typeof footer === "string") return err(footer);
        const table = await run(
            { kind: "table", bytes: ownBuffer(footer), path, format: "parquet", options: { limit: 0, cellBudget: 1, numericText: false } },
            { deadlineMs: CONTAINER_READOUT_DEADLINE_MS },
        );
        if (table.isErr()) return err(readoutFailure(table.error));
        if (table.value.kind !== "rows") return err("the parquet read did not succeed");
        return ok({ columns: table.value.columns, rowCount: table.value.totalRows });
    });
    return held.isOk() ? held.value : err(READOUT_CANCELLED);
}

/** The end of a Parquet file from the start of its footer. A trailer that declares a wrong length gives what the decode refuses. */
async function parquetFooter({ file, bytes }: OpenFile): Promise<Buffer | string> {
    const tail = await bytes(Math.max(0, file.size - PARQUET_TAIL_BYTES), PARQUET_TAIL_BYTES);
    if (tail.length < PARQUET_TRAILER_BYTES || tail.toString("latin1", tail.length - 4) !== "PAR1") return tail;
    const length = tail.readUInt32LE(tail.length - PARQUET_TRAILER_BYTES) + PARQUET_TRAILER_BYTES;
    if (length <= tail.length || length > file.size) return tail;
    if (length > TABLE_READ_CAP_BYTES) return readoutTooLarge("footer", TABLE_READ_CAP_BYTES);
    return Buffer.concat([await bytes(file.size - length, length - tail.length), tail]);
}
