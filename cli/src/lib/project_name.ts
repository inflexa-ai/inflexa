import type { Database } from "bun:sqlite";

import { isAsciiDigits } from "./text.ts";

/**
 * The most code points that a folder name keeps. A suffix ` (n)` of at most 8 characters then stays in the
 * 256 code points of `Str256`.
 */
const PROJECT_NAME_MAX_CODE_POINTS = 248;

/** The name of a folder project whose folder name has no character left after the rule. */
const EMPTY_PROJECT_NAME = "Project";

/**
 * Whether a code point is one that a terminal acts on or that changes the order of the text: a control character
 * (C0, DEL, and C1), the line separator, the paragraph separator, or a bidi format character (ALM, LRM, RLM, the
 * embeddings and overrides, and the isolates). A folder name with an escape sequence must not reach a terminal.
 */
export function isRemovedCodePoint(code: number): boolean {
    return (
        code < 0x20 ||
        (code >= 0x7f && code <= 0x9f) ||
        code === 0x2028 ||
        code === 0x2029 ||
        code === 0x061c ||
        code === 0x200e ||
        code === 0x200f ||
        (code >= 0x202a && code <= 0x202e) ||
        (code >= 0x2066 && code <= 0x2069)
    );
}

/**
 * The name of a project made from the base name of its folder: each control character, line or paragraph
 * separator, and bidi format character removed, cut to 248 code points, then trimmed, and `Project` when nothing
 * is left. The cut comes before the trim, thus a cut never leaves a trailing space.
 */
export function projectNameFromFolder(folderName: string): string {
    let kept = "";
    let count = 0;
    for (const char of folderName) {
        if (count === PROJECT_NAME_MAX_CODE_POINTS) break;
        if (isRemovedCodePoint(char.codePointAt(0) ?? 0)) continue;
        kept += char;
        count += 1;
    }
    const trimmed = kept.trim();
    return trimmed === "" ? EMPTY_PROJECT_NAME : trimmed;
}

/** The characters that a file name cannot hold on Windows. macOS and Linux refuse only `/`. */
const NOT_IN_FOLDER_NAME = '/\\:*?"<>|';

/** The device names of Windows. A file name with one of them before its first dot names the device. */
const DEVICE_NAMES: ReadonlySet<string> = new Set([
    "con",
    "prn",
    "aux",
    "nul",
    "conin$",
    "conout$",
    "clock$",
    ...["com", "lpt"].flatMap((device) => Array.from("123456789¹²³", (port) => device + port)),
]);

/** The most UTF-8 bytes of a folder name from a project name. A number after it stays in the 255 bytes of a file name. */
const FOLDER_NAME_MAX_BYTES = 200;

/**
 * The name of a folder for a project, by one rule on each system: no control or bidi character, no byte order mark, `-` for each character
 * that Windows refuses, no dot at the start (a hidden folder), and no dot or space at the end (Windows drops them).
 * {@link EMPTY_PROJECT_NAME} when nothing is left, and before a device name of Windows.
 */
export function folderNameOfProject(projectName: string): string {
    let kept = "";
    let bytes = 0;
    for (const char of projectName) {
        const code = char.codePointAt(0) ?? 0;
        // The source rules refuse a path with a byte order mark, and the folder of a project is a source of files.
        if (isRemovedCodePoint(code) || code === 0xfeff) continue;
        const next = NOT_IN_FOLDER_NAME.includes(char) ? "-" : char;
        if (kept === "" && (next === "." || next.trim() === "")) continue;
        bytes += Buffer.byteLength(next);
        if (bytes > FOLDER_NAME_MAX_BYTES) break;
        kept += next;
    }
    let end = kept.length;
    while (end > 0 && (kept[end - 1] === "." || kept[end - 1]?.trim() === "")) end -= 1;
    const name = kept.slice(0, end);
    if (name === "") return EMPTY_PROJECT_NAME;
    const stem = name.split(".", 1)[0]?.trim().toLowerCase() ?? "";
    return DEVICE_NAMES.has(stem) ? folderNameOfProject(`${EMPTY_PROJECT_NAME} ${name}`) : name;
}

/**
 * A path or a name for a person: each code point that the name rule removes (a control character, a line or
 * paragraph separator, or a bidi format character) written as `\u{hex}`, and each other character as it is, with no
 * quotes. Thus `données` shows as it is, and a bidi mark or an escape sequence of a file name cannot reach a
 * terminal or reorder the text.
 */
export function displayPath(path: string): string {
    let out = "";
    for (const char of path) {
        const code = char.codePointAt(0) ?? 0;
        out += isRemovedCodePoint(code) ? `\\u{${code.toString(16)}}` : char;
    }
    return out;
}

/**
 * `base` when no project has that name, else `base (n)` with the smallest `n` of 2 and up that no project has.
 *
 * It reads the taken names in one statement on `conn`, because the code step of migration 14 can use only the
 * connection that it gets. The range arm reads each name that starts with `base (`: `)` is the character after
 * `(`. A `GLOB` or `LIKE` form is wrong, because a folder name can hold `*`, `?`, `[`, `%`, or `_`.
 */
export function uniqueProjectName(conn: Database, base: string): string {
    // The statement selects `name` by name, so the row shape below holds.
    const rows = conn
        .query<{ name: string }, { $base: string }>("SELECT name FROM projects WHERE name = $base OR (name >= $base || ' (' AND name < $base || ' )')")
        .all({ $base: base });
    if (!rows.some((row) => row.name === base)) return base;

    const taken = new Set<number>();
    for (const { name } of rows) {
        const suffix = name.slice(base.length);
        if (!suffix.startsWith(" (") || !suffix.endsWith(")")) continue;
        const digits = suffix.slice(2, -1);
        if (isAsciiDigits(digits)) taken.add(Number(digits));
    }
    let n = 2;
    while (taken.has(n)) n += 1;
    return `${base} (${n})`;
}
