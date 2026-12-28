import { dlopen, FFIType } from "bun:ffi";

/** `\\?\Volume{GUID}\` and its NUL have 50 units, and the name of a file system has at most `MAX_PATH` with its NUL. */
const NAME_UNITS = 261;

const names = new Map<bigint, string | null>();

function textOf(units: Uint16Array): string {
    const end = units.indexOf(0);
    return String.fromCharCode(...units.subarray(0, end === -1 ? units.length : end));
}

/** The file system of each volume of this computer that is ready now, by its serial number. */
function localVolumes(): Map<bigint, string> {
    const found = new Map<bigint, string>();
    const kernel = dlopen("kernel32.dll", {
        FindFirstVolumeW: { args: [FFIType.ptr, FFIType.u32], returns: FFIType.i64 },
        FindNextVolumeW: { args: [FFIType.i64, FFIType.ptr, FFIType.u32], returns: FFIType.i32 },
        FindVolumeClose: { args: [FFIType.i64], returns: FFIType.i32 },
        GetVolumeInformationW: {
            args: [FFIType.ptr, FFIType.ptr, FFIType.u32, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.ptr, FFIType.u32],
            returns: FFIType.i32,
        },
    }).symbols;
    const volume = new Uint16Array(NAME_UNITS);
    const search = kernel.FindFirstVolumeW(volume, volume.length);
    if (search === -1n) return found;
    try {
        do {
            const serial = new Uint32Array(1);
            const name = new Uint16Array(NAME_UNITS);
            // A volume that is locked or has no disk gives no answer.
            if (kernel.GetVolumeInformationW(volume, null, 0, serial, null, null, name, name.length) !== 0) found.set(BigInt(serial[0] ?? 0), textOf(name));
        } while (kernel.FindNextVolumeW(search, volume, volume.length) !== 0);
    } finally {
        kernel.FindVolumeClose(search);
    }
    return found;
}

/**
 * The name of the file system of the volume of this computer with the serial number `dev`, for example `NTFS`. `null` for each
 * other volume: a network drive is one, because a server that is not Windows can call its file system `NTFS` too. A drive that
 * connects later has a serial number that no call saw before, thus the answer for a serial number never changes.
 */
export function localFileSystemOf(dev: bigint): string | null {
    const known = names.get(dev);
    if (known !== undefined) return known;
    for (const [serial, name] of localVolumes()) names.set(serial, name);
    const name = names.get(dev) ?? null;
    names.set(dev, name);
    return name;
}
