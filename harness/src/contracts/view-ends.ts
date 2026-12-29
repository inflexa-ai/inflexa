/** What a change of an open view ends in it. Browser-safe: imports only the modules beside it. */

import { ViewChartSchema, type FileView, type ViewChart, type ViewOf } from "./view.js";

export type Members = Readonly<Record<string, unknown>>;

/** Whether the agent names the member with another value than the open one. */
export const isNew = (asked: Members, member: string, open: unknown): boolean => member in asked && JSON.stringify(asked[member]) !== JSON.stringify(open);

/**
 * The members of the open view that a change of the agent ends, because they hold values of what was there before. The
 * harness puts them into the `update` of a view that the message carried. An app does the same for each other open tab:
 * `viewWith(tab, updateWith(tab.kind, endedBy(tab, update), update))`. This is only for a tab with the same sheet or image.
 * Another one has other rows or channels, thus a tab takes the full view of the agent, and nothing of the open one stays.
 */
export function endedBy(open: FileView, asked: Members): object {
    const ended: Record<string, unknown> = {};
    switch (open.kind) {
        case "table":
            return endedInTable(open, asked);
        case "cells":
            if (isNew(asked, "map", open.map)) ended.camera = null;
            if (isNew(asked, "color", open.color)) Object.assign(ended, { range: null, hiddenGroups: [] });
            return ended;
        case "volume":
            if (isNew(asked, "plane", open.plane)) Object.assign(ended, { slice: null, camera: null });
            // The point of the three planes wins over a slice.
            if (typeof asked.slice === "number") ended.place = null;
            return ended;
        case "file":
        case "image":
        case "genome":
        case "structure":
            return ended;
        default: {
            const unhandled: never = open;
            throw new Error(`unhandled view: ${JSON.stringify(unhandled)}`);
        }
    }
}

const chartMember = ViewChartSchema.nullish();

type ChartColumn = "x" | "y" | "group" | "color";

function endedInTable(open: ViewOf<"table">, asked: Members): object {
    const ended: Record<string, unknown> = {};
    const chart = chartMember.parse(asked.chart);
    if (chart !== undefined) {
        const columnsOf = (one: ViewChart | null): Partial<Readonly<Record<ChartColumn, string>>> => one ?? {};
        const isOther = (column: ChartColumn): boolean => columnsOf(chart)[column] !== columnsOf(open.chart)[column];
        const isOtherType = chart?.type !== open.chart?.type;
        const free = { min: null, max: null, log: false };
        const axes = { ...open.axes };
        if (isOtherType || isOther("x")) axes.x = free;
        if (isOtherType || isOther("y")) axes.y = free;
        const other = Object.entries(axes).filter(([, axis]) => axis === free);
        if (other.length > 0) Object.assign(ended, { axes: Object.fromEntries(other), camera: null });
        if (isOther("group") || isOther("color")) ended.look = { hiddenGroups: [] };
        if (chart !== null && open.form === "table" && !("form" in asked)) ended.form = "chart";
    }
    // The limits must show, and the camera wins over them.
    if ("axes" in asked) ended.camera = null;
    return ended;
}
