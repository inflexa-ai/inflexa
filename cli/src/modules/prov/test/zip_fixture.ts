import { crc32, deflateRawSync } from "node:zlib";

/** Spec for one entry in a test ZIP archive built by {@link buildZip}. */
export type ZipEntrySpec = {
    name: string;
    data: Uint8Array;
    method?: number;
    flags?: number;
    dataDescriptor?: boolean;
    unsignedDataDescriptor?: boolean;
    zip64?: boolean;
    /** Emit a Zip64 extra (`0x0001`) in LFH + 64-bit data descriptor while keeping 32-bit CD sizes (like streamed Python zipfile). */
    streamedLfhZip64?: boolean;
    omitLfhZip64?: boolean;
    overrideCrc?: number;
    overrideUncomp?: number;
    rawCompressed?: Uint8Array;
    /** The external attributes of the central entry. */
    attributes?: number;
    host?: number;
};

/** Options for {@link buildZip}. */
export type BuildZipOpts = {
    zip64Eocd?: boolean;
    forceTotalEntries?: number;
    forceCdSize?: number;
    diskNumber?: number;
};

/** Minimal PKWARE ZIP writer for test fixtures (supports stored, deflate, data descriptors, Zip64, and hostile overrides). */
export function buildZip(entries: readonly ZipEntrySpec[], opts: BuildZipOpts = {}): Buffer {
    const localParts: Buffer[] = [];
    const cdParts: Buffer[] = [];
    let offset = 0;

    for (const spec of entries) {
        const nameBuf = Buffer.from(spec.name, "latin1");
        const method = spec.method ?? 8;
        const rawData = Buffer.from(spec.data);
        const compData = spec.rawCompressed !== undefined ? Buffer.from(spec.rawCompressed) : method === 8 ? deflateRawSync(rawData) : rawData;
        const entryCrc = spec.overrideCrc ?? crc32(rawData) >>> 0;
        const compSize = compData.length;
        const uncompSize = spec.overrideUncomp ?? rawData.length;
        const useDd = spec.dataDescriptor === true || spec.streamedLfhZip64 === true;
        const flags = (spec.flags ?? 0) | (useDd ? 0x0008 : 0);

        let lfhZip64Extra: Buffer = Buffer.alloc(0);
        if (spec.streamedLfhZip64 === true || (spec.zip64 === true && useDd && spec.omitLfhZip64 !== true)) {
            const buf = Buffer.alloc(4 + 16);
            buf.writeUInt16LE(0x0001, 0);
            buf.writeUInt16LE(16, 2);
            lfhZip64Extra = buf;
        } else if (spec.zip64 === true && spec.omitLfhZip64 !== true) {
            const buf = Buffer.alloc(4 + 16);
            buf.writeUInt16LE(0x0001, 0);
            buf.writeUInt16LE(16, 2);
            buf.writeBigUInt64LE(BigInt(uncompSize), 4);
            buf.writeBigUInt64LE(BigInt(compSize), 12);
            lfhZip64Extra = buf;
        }
        const lfhExtra = lfhZip64Extra;

        const lfh = Buffer.alloc(30);
        lfh.writeUInt32LE(0x04034b50, 0);
        lfh.writeUInt16LE(spec.zip64 === true || spec.streamedLfhZip64 === true ? 45 : 20, 4);
        lfh.writeUInt16LE(flags, 6);
        lfh.writeUInt16LE(method, 8);
        lfh.writeUInt32LE(useDd ? 0 : entryCrc, 14);
        lfh.writeUInt32LE(useDd ? 0 : spec.zip64 === true ? 0xffffffff : compSize, 18);
        lfh.writeUInt32LE(useDd ? 0 : spec.zip64 === true ? 0xffffffff : uncompSize, 22);
        lfh.writeUInt16LE(nameBuf.length, 26);
        lfh.writeUInt16LE(lfhExtra.length, 28);

        const localHeaderOffset = offset;
        localParts.push(lfh, nameBuf, lfhExtra, compData);
        offset += lfh.length + nameBuf.length + lfhExtra.length + compData.length;

        if (useDd) {
            const ddCrc = entryCrc;
            const dd64 = spec.zip64 === true || spec.streamedLfhZip64 === true;
            const withSig = spec.unsignedDataDescriptor !== true;
            const ddLen = (withSig ? 4 : 0) + (dd64 ? 20 : 12);
            const dd = Buffer.alloc(ddLen);
            let cur = 0;
            if (withSig) {
                dd.writeUInt32LE(0x08074b50, cur);
                cur += 4;
            }
            dd.writeUInt32LE(ddCrc, cur);
            cur += 4;
            if (dd64) {
                dd.writeBigUInt64LE(BigInt(compSize), cur);
                dd.writeBigUInt64LE(BigInt(uncompSize), cur + 8);
            } else {
                dd.writeUInt32LE(compSize, cur);
                dd.writeUInt32LE(uncompSize, cur + 4);
            }
            localParts.push(dd);
            offset += dd.length;
        }

        const cdExtra =
            spec.zip64 === true
                ? (() => {
                      const buf = Buffer.alloc(4 + 24);
                      buf.writeUInt16LE(0x0001, 0);
                      buf.writeUInt16LE(24, 2);
                      buf.writeBigUInt64LE(BigInt(uncompSize), 4);
                      buf.writeBigUInt64LE(BigInt(compSize), 12);
                      buf.writeBigUInt64LE(BigInt(localHeaderOffset), 20);
                      return buf;
                  })()
                : Buffer.alloc(0);

        const cdh = Buffer.alloc(46);
        cdh.writeUInt32LE(0x02014b50, 0);
        cdh.writeUInt8(spec.zip64 === true ? 45 : 20, 4);
        cdh.writeUInt8(spec.host ?? 0, 5);
        cdh.writeUInt16LE(spec.zip64 === true || spec.streamedLfhZip64 === true ? 45 : 20, 6);
        cdh.writeUInt16LE(flags, 8);
        cdh.writeUInt16LE(method, 10);
        cdh.writeUInt32LE(entryCrc, 16);
        cdh.writeUInt32LE(spec.zip64 === true ? 0xffffffff : compSize, 20);
        cdh.writeUInt32LE(spec.zip64 === true ? 0xffffffff : uncompSize, 24);
        cdh.writeUInt16LE(nameBuf.length, 28);
        cdh.writeUInt16LE(cdExtra.length, 30);
        cdh.writeUInt32LE(spec.attributes ?? 0, 38);
        cdh.writeUInt32LE(spec.zip64 === true ? 0xffffffff : localHeaderOffset, 42);
        cdParts.push(cdh, nameBuf, cdExtra);
    }

    const cdOffset = offset;
    const cdBuf = Buffer.concat(cdParts);
    const cdSize = cdBuf.length;

    const tailParts: Buffer[] = [cdBuf];
    const useZip64Eocd = opts.zip64Eocd === true || opts.forceTotalEntries !== undefined || opts.forceCdSize !== undefined;
    if (useZip64Eocd) {
        const z64EocdOffset = cdOffset + cdSize;
        const z64 = Buffer.alloc(56);
        z64.writeUInt32LE(0x06064b50, 0);
        z64.writeBigUInt64LE(44n, 4);
        z64.writeUInt16LE(45, 12);
        z64.writeUInt16LE(45, 14);
        z64.writeUInt32LE(opts.diskNumber ?? 0, 16);
        z64.writeUInt32LE(0, 20);
        const total = BigInt(opts.forceTotalEntries ?? entries.length);
        z64.writeBigUInt64LE(total, 24);
        z64.writeBigUInt64LE(total, 32);
        z64.writeBigUInt64LE(BigInt(opts.forceCdSize ?? cdSize), 40);
        z64.writeBigUInt64LE(BigInt(cdOffset), 48);

        const locator = Buffer.alloc(20);
        locator.writeUInt32LE(0x07064b50, 0);
        locator.writeUInt32LE(0, 4);
        locator.writeBigUInt64LE(BigInt(z64EocdOffset), 8);
        locator.writeUInt32LE(1, 16);

        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(0xffff, 8);
        eocd.writeUInt16LE(0xffff, 10);
        eocd.writeUInt32LE(0xffffffff, 12);
        eocd.writeUInt32LE(0xffffffff, 16);

        tailParts.push(z64, locator, eocd);
    } else {
        const eocd = Buffer.alloc(22);
        eocd.writeUInt32LE(0x06054b50, 0);
        eocd.writeUInt16LE(opts.diskNumber ?? 0, 4);
        eocd.writeUInt16LE(entries.length, 8);
        eocd.writeUInt16LE(entries.length, 10);
        eocd.writeUInt32LE(cdSize, 12);
        eocd.writeUInt32LE(cdOffset, 16);
        tailParts.push(eocd);
    }

    return Buffer.concat([...localParts, ...tailParts]);
}

/** Pack a `path -> utf8 text` map into a ZIP buffer for tests. */
export function filesToZip(files: Record<string, string | null>, entryOpts: Partial<ZipEntrySpec> = {}, zipOpts: BuildZipOpts = {}): Buffer {
    const specs: ZipEntrySpec[] = [];
    for (const [name, text] of Object.entries(files)) {
        if (text === null) continue;
        specs.push({ name, data: Buffer.from(text, "utf8"), ...entryOpts });
    }
    return buildZip(specs, zipOpts);
}
