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

function binary(walk: Walk): Uint8Array {
    const length = varint(walk);
    const start = walk.offset;
    if (length < 0 || start + length > walk.bytes.length) throw new Refused();
    walk.offset += length;
    return walk.bytes.subarray(start, walk.offset);
}

function listHeader(walk: Walk): { readonly type: number; readonly size: number } {
    const header = byte(walk);
    const size = header >> 4 === 15 ? varint(walk) : header >> 4;
    walk.elements -= size;
    if (size < 0 || walk.elements < 0) throw new Refused();
    return { type: header & 0x0f, size };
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
            binary(walk);
            return;
        }
        case LIST: {
            const { type, size } = listHeader(walk);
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

/**
 * Walk a struct. `use` reads the value of a field and gives `true`, or it leaves the value to the walk. The answer is
 * `false` for a struct that the bytes cut, which the reader takes as an empty rest.
 */
function struct(walk: Walk, use: (field: number, type: number) => boolean = () => false): boolean {
    let field = 0;
    while (walk.offset < walk.bytes.length) {
        const header = byte(walk);
        const type = header & 0x0f;
        if (type === STOP) return true;
        field = header >> 4 === 0 ? zigzag(varint(walk)) : field + (header >> 4);
        if (!use(field, type)) element(walk, type);
    }
    return false;
}

function zigzag(value: number): number {
    return (value >>> 1) ^ -(value & 1);
}

/** A count of 64 bits, zigzag-encoded. The walk refuses a negative count and a count past the safe integers. */
function count(walk: Walk): number {
    let value = 0n;
    for (let shift = 0n; ; shift += 7n) {
        const next = byte(walk);
        value |= BigInt(next & 0x7f) << shift;
        if ((next & 0x80) === 0) break;
        if (shift === 63n) throw new Refused();
    }
    if ((value & 1n) === 1n || value >> 1n > BigInt(Number.MAX_SAFE_INTEGER)) throw new Refused();
    return Number(value >> 1n);
}

/**
 * The most names that {@link parquetColumns} gives, and the most bytes of all of them, as the first bytes of a delimited
 * table have. A footer can declare millions of names or one name of many megabytes, and each name goes from the decode
 * worker into the memory of the host.
 */
export const MAX_COLUMN_NAMES = 10_000;
const MAX_COLUMN_NAME_BYTES = 256 * 1024;

/** The columns in the schema list: the direct children of its first element, in the depth-first order of the list. */
function columnNames(walk: Walk): Pick<ParquetColumns, "columns" | "columnCount"> {
    const { type, size } = listHeader(walk);
    if (type !== STRUCT || size === 0) throw new Refused();
    const names: string[] = [];
    let declared = 0;
    let columnCount = 0;
    let nameBytes = 0;
    // The elements that the current column still holds below it.
    let nested = 0;
    for (let index = 0; index < size; index++) {
        let name: Uint8Array | undefined;
        let children = 0;
        const whole = struct(walk, (field, fieldType) => {
            if (field === 4 && fieldType === BINARY) name = binary(walk);
            else if (field === 5 && fieldType === I32) children = zigzag(varint(walk));
            else return false;
            return true;
        });
        if (!whole || children < 0) throw new Refused();
        if (index === 0) {
            declared = children;
        } else if (nested > 0) {
            nested += children - 1;
        } else {
            if (name === undefined) throw new Refused();
            columnCount += 1;
            nameBytes += name.byteLength;
            if (names.length < MAX_COLUMN_NAMES && nameBytes <= MAX_COLUMN_NAME_BYTES)
                names.push(Buffer.from(name.buffer, name.byteOffset, name.byteLength).toString("utf8"));
            nested = children;
        }
    }
    if (columnCount !== declared || nested !== 0) throw new Refused();
    return { columns: names, columnCount };
}

/** The walk over the metadata of a file, or `undefined` for a file with no Parquet trailer or with a wrong length in it. */
function metadataOf(file: Uint8Array): Walk | undefined {
    if (file.length < 8) return undefined;
    const length = new DataView(file.buffer, file.byteOffset, file.byteLength).getUint32(file.length - 8, true);
    if (length > file.length - 8) return undefined;
    const offset = file.length - 8 - length;
    return { bytes: file, offset, elements: file.length - offset };
}

/** What `read` gives, or `undefined` for metadata that the walk refuses. */
function refusedAsUndefined<T>(read: () => T): T | undefined {
    try {
        return read();
    } catch (error) {
        // A nesting deeper than the stack throws a RangeError here, and it throws one in the reader too.
        if (error instanceof Refused || error instanceof RangeError) return undefined;
        throw error;
    }
}

/** `columns` holds the first names inside the two bounds, and `columnCount` counts each column. */
export type ParquetColumns = { readonly columns: readonly string[]; readonly columnCount: number; readonly rowCount: number };

/**
 * The columns and the count of the rows, or `undefined` for a file that is no Parquet. The walk reads the bytes once and
 * keeps only the names, thus no footer takes a decode worker past its memory. The reader has no such bound: it makes an
 * object for each element, and it copies the path of each nested element.
 */
export function parquetColumns(file: Uint8Array): ParquetColumns | undefined {
    const metadata = metadataOf(file);
    if (metadata === undefined || Buffer.from(file.buffer, file.byteOffset, file.byteLength).toString("latin1", file.length - 4) !== "PAR1") return undefined;
    const walk: Walk = { offset: metadata.offset, bytes: file.subarray(0, file.length - 8), elements: metadata.elements - 8 };
    return refusedAsUndefined(() => {
        let columns: ReturnType<typeof columnNames> | undefined;
        let rowCount: number | undefined;
        const whole = struct(walk, (field, type) => {
            if (field === 2 && type === LIST) columns = columnNames(walk);
            else if (field === 3 && type === I64) rowCount = count(walk);
            else return false;
            return true;
        });
        if (!whole || columns === undefined || rowCount === undefined) throw new Refused();
        return { ...columns, rowCount };
    });
}

/**
 * Whether the metadata of a Parquet file declares no more list elements than its bytes. The walk reads the bytes once.
 * A file with no Parquet trailer passes, because the reader refuses it before it parses.
 */
export function parquetFooterFits(file: Uint8Array): boolean {
    const walk = metadataOf(file);
    if (walk === undefined) return true;
    return (
        refusedAsUndefined(() => {
            struct(walk);
            return true;
        }) ?? false
    );
}
