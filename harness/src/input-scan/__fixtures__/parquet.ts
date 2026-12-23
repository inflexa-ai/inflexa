const varint = (value: number): number[] => (value < 0x80 ? [value] : [(value & 0x7f) | 0x80, ...varint(value >>> 7)]);
const text = (value: string): Buffer => Buffer.concat([Buffer.from(varint(Buffer.byteLength(value))), Buffer.from(value)]);

/** A file of only the metadata and the Parquet trailer. */
function fileOf(metadata: Buffer): Buffer {
    const length = Buffer.alloc(4);
    length.writeUInt32LE(metadata.length);
    return Buffer.concat([Buffer.from("PAR1"), metadata, length, Buffer.from("PAR1")]);
}

/**
 * A footer of about `size` bytes with one column that nests `depth` groups, and as many leaves in the last one as fit.
 * A reader that keeps the path of each leaf needs `depth` times the memory of the leaves.
 */
export function deepParquet(size: number, depth: number): Buffer {
    const group = (children: number): Buffer => Buffer.concat([Buffer.from([0x48]), text("g"), Buffer.from([0x15, ...varint(children * 2), 0])]);
    const leaf = Buffer.concat([Buffer.from([0x48]), text("x"), Buffer.from([0])]);
    const leaves = Math.floor((size - depth * 8) / leaf.length);
    const schema = [...Array.from({ length: depth }, () => group(1)), group(leaves), Buffer.alloc(leaves * leaf.length, leaf)];
    return fileOf(Buffer.concat([Buffer.from([0x15, 2, 0x19, 0xfc, ...varint(depth + 1 + leaves)]), ...schema, Buffer.from([0x16, 0, 0x19, 0x0c, 0])]));
}

/** The bytes of a Parquet table with no row and one integer column for each name, thus a test picks the count and the length of the names. */
export function parquetWithColumns(names: readonly string[]): Buffer {
    // The metadata in the Thrift compact protocol: a field is a byte with its distance and its type, and an integer is a zigzag varint.
    const root = Buffer.concat([Buffer.from([0x48]), text("schema"), Buffer.from([0x15, ...varint(names.length * 2), 0])]);
    const columns = names.map((name) => Buffer.concat([Buffer.from([0x15, 2, 0x25, 2, 0x18]), text(name), Buffer.from([0])]));
    const metadata = Buffer.concat([Buffer.from([0x15, 2, 0x19, 0xfc, ...varint(names.length + 1)]), root, ...columns, Buffer.from([0x16, 0, 0x19, 0x0c, 0])]);
    return fileOf(metadata);
}
