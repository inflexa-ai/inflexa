/** The limit and the cursor of a page. The text form of a cursor is base64url of a position that the read defines. */

export type InvalidCursor = { type: "invalid_cursor" };

/** A limit of a caller as a whole number from 1 to `max`. `NaN` gives 1. */
export function clampLimit(limit: number, max: number): number {
    return Math.min(Math.max(Math.trunc(limit) || 1, 1), max);
}

const MAX_CURSOR_LENGTH = 2048;

export function encodeCursor(position: string): string {
    return Buffer.from(position).toString("base64url");
}

/**
 * The position of a cursor, or `null` for a text that no page gave. A cursor that does not encode back to itself is
 * malformed base64url or invalid UTF-8, and a NUL cannot go into a Postgres `text`.
 */
export function decodeCursor(cursor: string): string | null {
    if (cursor.length > MAX_CURSOR_LENGTH) return null;
    const position = Buffer.from(cursor, "base64url").toString("utf8");
    return encodeCursor(position) !== cursor || position.includes("\u0000") ? null : position;
}

const MIN_BIGINT = -(2n ** 63n);
const MAX_BIGINT = 2n ** 63n - 1n;

/** Whether a part of a position is a Postgres `bigint` in its canonical form. */
export function isBigintText(text: string): boolean {
    try {
        const n = BigInt(text);
        return String(n) === text && n >= MIN_BIGINT && n <= MAX_BIGINT;
    } catch {
        return false;
    }
}
