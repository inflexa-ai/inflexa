import { createHash } from "node:crypto";
import type { ItemRef } from "../types/source.ts";
import { parentPathOf, pathBaseName } from "./paths.ts";

/** The most bytes of a record key of the harness (`isStagedPath`). An entry is the start of each key of its item, thus a longer entry names no record. */
export const RECORD_KEY_MAX_BYTES = 1024;

/** The most bytes of one segment of a name that a file system keeps: 255 on APFS, NTFS, ext4, and the others. */
export const NAME_MAX_BYTES = 255;

/** The metadata files of a Zarr store of version 2. No reader can open the store without them. */
const ZARR_METADATA: ReadonlySet<string> = new Set([".zgroup", ".zarray", ".zattrs", ".zmetadata"]);

/** Whether the source leaves out the entry at `below` a folder item, with `/` as the separator, because a segment of it is hidden. */
export function isHiddenBelow(below: string, isFile: boolean): boolean {
    const segments = below.split("/");
    return segments.some((segment, at) => segment.startsWith(".") && !(isFile && at === segments.length - 1 && ZARR_METADATA.has(segment)));
}

/**
 * The fold of an entry for the compare of the clash rule: the NFC form, then the upper case, then the lower case.
 * APFS and NTFS compare names with no regard to case, and APFS also with no regard to the Unicode normalization, thus
 * `Data` and `data` name one staged folder there. The fold can join two names that a file system keeps apart (`ß` and
 * `ss`): such a pair only gets a longer entry.
 */
export function foldEntry(text: string): string {
    return text.normalize("NFC").toUpperCase().toLowerCase();
}

/**
 * The key of an entry: its fold and then `/`. The entry `t` is above the entry `u`, or equal to it, exactly when the
 * key of `t` is a prefix of the key of `u`. This is the only writer of `source_items.entry_key`, because SQLite cannot
 * compute a Unicode fold.
 */
export function entryKey(entry: string): string {
    return `${foldEntry(entry)}/`;
}

/** `text` cut to at most `maxBytes` bytes of UTF-8, at the end of a code point. */
function cutUtf8(text: string, maxBytes: number): string {
    if (Buffer.byteLength(text) <= maxBytes) return text;
    let bytes = 0;
    let kept = "";
    for (const char of text) {
        const size = Buffer.byteLength(char);
        if (bytes + size > maxBytes) break;
        bytes += size;
        kept += char;
    }
    return kept;
}

/**
 * The keys of the entries of one source, in memory, for the clash rule. A key is free when no key of the set starts
 * with it (it is not an entry, and not a folder above an entry) and no key of the set is a prefix of it (no entry is
 * above it). Each key ends with `/`, thus a prefix of a key that is a key ends at a `/` of the key.
 */
export class EntryKeys {
    readonly #keys = new Set<string>();
    /** Each proper prefix that ends with `/` of a key of the set. */
    readonly #above = new Set<string>();

    /** Whether `key` is free in the set. */
    isFree(key: string): boolean {
        if (this.#keys.has(key) || this.#above.has(key)) return false;
        for (let at = key.indexOf("/"); at !== -1; at = key.indexOf("/", at + 1)) {
            if (this.#keys.has(key.slice(0, at + 1))) return false;
        }
        return true;
    }

    /** Takes `key`. The caller makes sure that it is free. */
    add(key: string): void {
        this.#keys.add(key);
        for (let at = key.indexOf("/"); at !== -1 && at < key.length - 1; at = key.indexOf("/", at + 1)) this.#above.add(key.slice(0, at + 1));
    }
}

type FolderMount = { folderKey: string; path: string; base: string; plain: string; hashed: string };

export function folderMount(path: string, isDir: boolean): FolderMount {
    const folder = isDir ? path : parentPathOf(path);
    const folderKey = `${isDir ? "dir" : "files"}:${folder}`;
    const base = pathBaseName(folder) || "root";
    const hash = createHash("sha256").update(folderKey).digest("hex").slice(0, 8);
    return { folderKey, path: folder, base, plain: cutUtf8(base, NAME_MAX_BYTES), hashed: cutUtf8(base, NAME_MAX_BYTES - 9) + "-" + hash };
}

export function fallbackMount(base: string, id: string): string {
    return `${cutUtf8(base, NAME_MAX_BYTES - 13)}-${id.replaceAll("-", "").slice(-12)}`;
}

type SourceEntries = {
    keys: EntryKeys;
    mounts: Map<string, string>;
    blockedMounts?: ReadonlySet<string>;
    blockedFiles?: ReadonlySet<string>;
};

export function chooseSourceEntry(ref: ItemRef, mount: FolderMount, state: SourceEntries): { entry: string; key: string } {
    const file = ref.isDir ? "" : `/${pathBaseName(ref.path)}`;
    const shared = state.mounts.get(mount.folderKey);
    const sharedKey = shared === undefined ? undefined : entryKey(shared + file);
    const isolated = state.blockedFiles?.has(ref.path) || (sharedKey !== undefined && !state.keys.isFree(sharedKey));
    if (shared !== undefined && sharedKey !== undefined && !isolated) {
        state.keys.add(sharedKey);
        return { entry: shared + file, key: sharedKey };
    }

    const freeMount = (name: string): boolean => {
        const key = entryKey(name);
        return state.keys.isFree(key) && !state.blockedMounts?.has(key);
    };
    const fallback = fallbackMount(mount.base, ref.id);
    const candidates = isolated ? [fallback] : [mount.plain, mount.hashed, fallback];
    const name = candidates.find(freeMount);
    // The caller holds the write transaction. A collision of the shortened ID must roll back the add.
    if (name === undefined) throw new Error(`no free mount folder for ${ref.path}`);
    const entry = name + file;
    const key = entryKey(entry);
    state.keys.add(key);
    if (!ref.isDir && !isolated) state.mounts.set(mount.folderKey, name);
    return { entry, key };
}
