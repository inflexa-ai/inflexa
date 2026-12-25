/**
 * A change column: each of its values says that a gene went up, went down, or did not change. Each chart that splits its rows
 * by such a column gives the values the colors and the order of this module, and an app that draws a legend can use the same rule.
 *
 * Browser-safe.
 */

import { readTableCell } from "../contracts/table-cell.js";
import type { Cell } from "./chart.js";
import { CHART_PALETTE, CHART_WIDE_PALETTE, MUTED_CHART_COLOR } from "./design.js";

export type Change = "up" | "down" | "none";

const CHANGE_WORDS: ReadonlyMap<string, Change> = new Map([
    ["up", "up"],
    ["upregulated", "up"],
    ["down", "down"],
    ["downregulated", "down"],
    ["notchanged", "none"],
    ["nochange", "none"],
    ["unchanged", "none"],
    ["notsignificant", "none"],
    ["notsig", "none"],
    ["ns", "none"],
]);

/** A column can hold a name for each row, thus the read stops at more different names than the palette has colors. */
const MAX_CHANGE_NAMES = CHART_WIDE_PALETTE.length;

/** The most characters of a name of a change, with its spaces, hyphens, and underscores. */
const MAX_CHANGE_NAME_LENGTH = 40;

const CHANGE_ORDER: readonly (Change | undefined)[] = ["up", "down", "none", undefined];

export const CHANGE_COLORS: Readonly<Record<Change, string>> = { up: CHART_PALETTE[1], down: CHART_PALETTE[0], none: MUTED_CHART_COLOR };

/** The change that one value names, in any case, and with or without spaces, hyphens, and underscores. */
export function changeOf(value: Cell | null | undefined): Change | undefined {
    return CHANGE_WORDS.get(String(value).toLowerCase().replaceAll(" ", "").replaceAll("-", "").replaceAll("_", ""));
}

/**
 * True when each value names a change, and one of them names a direction. Give the values of the whole file, because the rows
 * that a filter leaves can hide a value that names no change. A missing cell is not a value.
 */
export function isChangeColumn(values: Iterable<Cell | null | undefined>): boolean {
    let hasDirection = false;
    const names = new Set<Cell>();
    for (const value of values) {
        if (value === null || value === undefined || names.has(value)) continue;
        if (typeof value === "string" && readTableCell(value).kind === "missing") continue;
        if (names.size === MAX_CHANGE_NAMES || String(value).length > MAX_CHANGE_NAME_LENGTH) return false;
        names.add(value);
        const change = changeOf(value);
        if (change === undefined) return false;
        hasDirection ||= change !== "none";
    }
    return hasDirection;
}

/** The groups of a change column in the order up, down, no change, then the rows with no value. */
export function inChangeOrder<T>(groups: readonly T[], valueOf: (group: T) => Cell | null | undefined): T[] {
    const placeOf = (group: T): number => CHANGE_ORDER.indexOf(changeOf(valueOf(group)));
    return [...groups].sort((a, b) => placeOf(a) - placeOf(b));
}
