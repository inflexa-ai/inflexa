/** The binary answer of the data reader: the length of a header, the header, and each array at a multiple of 8 bytes. */

import { Result } from "neverthrow";
import { z } from "zod";

import { parseJsonAs } from "../lib/parse-json.js";

const TYPES = { u1: Uint8Array, u2: Uint16Array, i1: Int8Array, i2: Int16Array, i4: Int32Array, f4: Float32Array, f8: Float64Array } as const;
export type ReaderArray = InstanceType<(typeof TYPES)[keyof typeof TYPES]>;

const ArraysSchema = z.looseObject({
    arrays: z.array(z.object({ name: z.string(), type: z.enum(["u1", "u2", "i1", "i2", "i4", "f4", "f8"]), length: z.int().min(0) })).max(100),
});

export type BinaryAnswer<Header> = { readonly header: Header; readonly arrays: ReadonlyMap<string, ReaderArray> };

const LENGTH_BYTES = 4;
const STEP = 8;

function readArrays<Header>(bytes: Uint8Array, headerSchema: z.ZodType<Header>): BinaryAnswer<Header> {
    let at = LENGTH_BYTES + new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(0, true);
    const text = new TextDecoder().decode(bytes.subarray(LENGTH_BYTES, at));
    const arrays = new Map<string, ReaderArray>();
    for (const { name, type, length } of parseJsonAs(text, ArraysSchema).arrays) {
        at = Math.ceil(at / STEP) * STEP;
        const made = TYPES[type];
        const end = at + length * made.BYTES_PER_ELEMENT;
        if (end > bytes.byteLength) throw new Error("an array ends after the answer");
        // A copy of these bytes alone: they can start at a place that no number has. The `slice` of a Buffer makes no copy.
        arrays.set(name, new made(new Uint8Array(bytes.subarray(at, end)).buffer));
        at = end;
    }
    return { header: parseJsonAs(text, headerSchema), arrays };
}

/** An answer of a read whose numbers come as bytes, with a header of this form. */
export function binaryAnswer<Header>(header: z.ZodType<Header>): z.ZodType<BinaryAnswer<Header>> {
    return z.object({ bytes: z.instanceof(Uint8Array) }).transform(({ bytes }, ctx) => {
        const read = Result.fromThrowable(readArrays<Header>)(bytes, header);
        if (read.isOk()) return read.value;
        ctx.addIssue("the bytes do not have the form of the contract");
        return z.NEVER;
    });
}
