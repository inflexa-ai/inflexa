/**
 * A check of the Thrift metadata of a Parquet file before the reader parses it.
 *
 * The reader (hyparquet) sizes each list from the declared count and makes one value for each element. A struct
 * element past the end of the bytes reads as an empty object and throws nothing. Thus a footer of a few bytes can
 * declare a list of any length, and the heap limit of a worker does not contain that allocation. Each element that the reader reads inside the bytes takes at least one
 * byte, and each element belongs to one list. Thus the elements of all the lists of a correct footer are no more than
 * its bytes, and a footer that declares more is refused before the reader sees it.
 */

const STOP = 0;
const TRUE = 1;
const FALSE = 2;
const BYTE = 3;
const I16 = 4;
const I32 = 5;
const I64 = 6;
const DOUBLE = 7;
const BINARY = 8;
const LIST = 9;
const STRUCT = 12;

/** Thrown by the walk where the reader would read past the bytes or meet a type that it does not parse. */
class Refused extends Error {}

type Walk = { readonly bytes: Uint8Array; offset: number; elements: number };

function byte(walk: Walk): number {
    const value = walk.bytes[walk.offset];
    if (value === undefined) throw new Refused();
    walk.offset += 1;
    return value;
}

/** The varint of the reader, with its 32-bit arithmetic, thus a count here is the count that the reader uses. */
function varint(walk: Walk): number {
    let result = 0;
    for (let shift = 0; ; shift += 7) {
        const next = byte(walk);
        result |= (next & 0x7f) << shift;
        if ((next & 0x80) === 0) return result;
    }
}

function element(walk: Walk, type: number): void {
    switch (type) {
        case TRUE:
        case FALSE:
            return;
        case BYTE:
            byte(walk);
            return;
        case I16:
        case I32:
        case I64:
            varint(walk);
            return;
        case DOUBLE:
            if (walk.offset + 8 > walk.bytes.length) throw new Refused();
            walk.offset += 8;
            return;
        case BINARY: {
            const length = varint(walk);
            if (length < 0 || walk.offset + length > walk.bytes.length) throw new Refused();
            walk.offset += length;
            return;
        }
        case LIST: {
            const header = byte(walk);
            const type = header & 0x0f;
            const size = header >> 4 === 15 ? varint(walk) : header >> 4;
            walk.elements -= size;
            if (size < 0 || walk.elements < 0) throw new Refused();
            const elementType = type === TRUE || type === FALSE ? BYTE : type;
            for (let i = 0; i < size; i++) element(walk, elementType);
            return;
        }
        case STRUCT:
            struct(walk);
            return;
        default:
            throw new Refused();
    }
}

function struct(walk: Walk): void {
    while (walk.offset < walk.bytes.length) {
        const header = byte(walk);
        const type = header & 0x0f;
        if (type === STOP) return;
        if (header >> 4 === 0) varint(walk);
        element(walk, type);
    }
}

/**
 * Whether the metadata of a Parquet file declares no more list elements than its bytes. The walk reads the bytes once.
 * A file with no Parquet trailer passes, because the reader refuses it before it parses.
 */
export function parquetFooterFits(file: Uint8Array): boolean {
    if (file.length < 8) return true;
    const view = new DataView(file.buffer, file.byteOffset, file.byteLength);
    const length = view.getUint32(file.length - 8, true);
    if (length > file.length - 8) return true;
    const start = file.length - 8 - length;
    const walk: Walk = { bytes: file, offset: start, elements: file.length - start };
    try {
        struct(walk);
        return true;
    } catch (error) {
        // A nesting deeper than the stack throws a RangeError here, and it throws one in the reader too.
        if (error instanceof Refused || error instanceof RangeError) return false;
        throw error;
    }
}
