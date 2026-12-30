/**
 * The Kaplan-Meier estimate of a table with one row for each subject: the product limit of each group, with the limits,
 * the censored counts, and the numbers at risk. The rows are the curve that `figures/km.ts` draws.
 *
 * Browser-safe.
 */

import { err, ok, type Result } from "neverthrow";

import type { ViewChart } from "../contracts/view.js";
import type { ChartEncoding } from "../contracts/report-blocks.js";
import type { ChartRow } from "./chart.js";
import { MOST_GROUPS } from "./design.js";
import { noGroupName, toNumber, type ChartGroup } from "./figures/common.js";
import { MAX_FACT_GROUPS, shortText, type ViewFacts } from "./view-facts.js";
import { allRows, cellOf, missingFrom, setTest, type ViewColumn, type ViewTable } from "./view-rows.js";

const METHOD = "Kaplan-Meier (product limit), with 95% log-log limits (Greenwood)";

/** The 97.5% quantile of the normal distribution. */
const Z = 1.959963984540054;

/** The most values and characters of a column in the sentence of a refusal. */
const MAX_NAMED_VALUES = 10;
const MAX_NAMED_CHARS = 80;

type KmStep = {
    readonly time: number;
    readonly survival: number;
    readonly low: number;
    readonly high: number;
    readonly censored: number;
    readonly atRisk: number;
};

export type KmEstimate = {
    readonly rows: ChartRow[];
    /** The column of the file that gives the time. */
    readonly time: string;
    readonly encoding: ChartEncoding;
    /** The used rows of each group. */
    readonly groups: readonly ChartGroup[];
    /** The name of the rows with no group, or `undefined` when each row has one. */
    readonly noGroup: string | undefined;
    readonly facts: NonNullable<ViewFacts["estimate"]>;
};

type FollowUps = { readonly events: number[]; readonly censored: number[] };

const quoted = (cell: string | number): string => `"${shortText(String(cell), MAX_NAMED_CHARS)}"`;

/** The curve of each group of the shown rows, in the order of their first row. The error is a sentence for the reader of a refusal. */
export function kmEstimate(chart: Extract<ViewChart, { type: "km" }>, table: ViewTable, shown: readonly number[]): Result<KmEstimate, string> {
    const { x, event, eventIs, group, subject } = chart;
    if (x === event) return err("time and event must use different columns; nothing was drawn");
    const absent = [x, event, group, subject].find((name) => name !== undefined && !table.columns.has(name));
    if (absent !== undefined) return err(`the file has no column ${quoted(absent)}; nothing was drawn`);
    const columnOf = (name: string | undefined): ViewColumn | undefined => (name === undefined ? undefined : table.columns.get(name));
    const [times, events, groups, subjects] = [columnOf(x), columnOf(event), columnOf(group), columnOf(subject)];
    if (times === undefined || events === undefined || event === undefined || eventIs === undefined)
        return err("a curve from one row for each subject needs `x`, `event`, and `eventIs`; nothing was drawn");

    // A value that is only misspelled would count its events as censored, and the wrong curve looks right.
    const unknown = missingFrom(eventIs, events, allRows(table));
    if (unknown.length > 0) {
        const held = [...new Set(allRows(table).flatMap((index) => cellOf(events, index) ?? []))];
        const values = held.slice(0, MAX_NAMED_VALUES).map(quoted).join(", ");
        const more = held.length > MAX_NAMED_VALUES ? `, and ${String(held.length - MAX_NAMED_VALUES)} more` : "";
        const names = unknown.slice(0, MAX_NAMED_VALUES).map(quoted).join(", ");
        return err(`\`eventIs\` names ${names}, and the column ${shortText(event, MAX_NAMED_CHARS)} holds ${values}${more}; nothing was drawn`);
    }

    const isEvent = setTest(events, eventIs);
    const curves = new Map<string | undefined, FollowUps>();
    const censoredValues = new Set<string | number>();
    const rowsOfSubject = new Map<string | number, number>();
    let used = 0;
    let hasUnnamed = subjects === undefined;
    for (const index of shown) {
        const time = toNumber(cellOf(times, index));
        const status = cellOf(events, index);
        if (time === null || time < 0 || status === undefined) continue;
        used += 1;
        const cell = groups === undefined ? undefined : cellOf(groups, index);
        const key = cell === undefined ? undefined : String(cell);
        const curve = curves.get(key) ?? { events: [], censored: [] };
        curves.set(key, curve);
        if (isEvent(index)) curve.events.push(time);
        else {
            curve.censored.push(time);
            censoredValues.add(status);
        }
        const who = subjects === undefined ? undefined : cellOf(subjects, index);
        if (who === undefined) hasUnnamed = true;
        else rowsOfSubject.set(who, (rowsOfSubject.get(who) ?? 0) + 1);
    }
    if (used === 0) return err(`no row has a time of 0 or more in ${quoted(x)} and a value in ${quoted(event)}; nothing was drawn`);
    if (curves.size > MOST_GROUPS) {
        return err(
            `the column ${shortText(group ?? "", MAX_NAMED_CHARS)} has ${String(curves.size)} groups, and a Kaplan-Meier chart takes ${String(MOST_GROUPS)} at most; nothing was drawn`,
        );
    }
    const repeated = [...rowsOfSubject.values()].filter((rows) => rows > 1).length;
    if (repeated > 0) {
        return err(
            `the column ${shortText(subject ?? "", MAX_NAMED_CHARS)} names ${String(repeated)} of ${String(rowsOfSubject.size)} subjects in more than one row, ` +
                "and a Kaplan-Meier curve counts each subject one time; use a table or a filter with one row for each subject; nothing was drawn",
        );
    }
    const noGroup = noGroupName([...curves.keys()]);
    const nameOf = (key: string | undefined): string => key ?? noGroup;
    return ok({
        rows: [...curves].flatMap(([key, followUps]) => productLimit(followUps).map((step) => ({ ...step, group: nameOf(key) }))),
        groups: groups === undefined ? [] : [...curves].map(([key, { events, censored }]) => ({ name: nameOf(key), rows: events.length + censored.length })),
        noGroup: curves.has(undefined) ? noGroup : undefined,
        time: x,
        encoding: { x: "time", y: "survival", low: "low", high: "high", censor: "censored", risk: "atRisk", group: group === undefined ? undefined : "group" },
        facts: {
            method: METHOD,
            used,
            leftOut: shown.length - used,
            unit: hasUnnamed ? "rows" : "subjects",
            censored: [...censoredValues].slice(0, MAX_FACT_GROUPS).map((value) => shortText(String(value))),
        },
    });
}

/** The curve of one group, from its start at 1. At one time, the events come before the censored subjects. */
function productLimit({ events, censored }: FollowUps): KmStep[] {
    const [died, left] = [Float64Array.from(events).sort(), Float64Array.from(censored).sort()];
    let atRisk = died.length + left.length;
    let survival = 1;
    let greenwood = 0;
    let [nextDied, nextLeft] = [0, 0];
    const steps: KmStep[] = [{ time: 0, survival, low: 1, high: 1, censored: 0, atRisk }];
    while (atRisk > 0) {
        const time = Math.min(died[nextDied] ?? Number.POSITIVE_INFINITY, left[nextLeft] ?? Number.POSITIVE_INFINITY);
        const [firstDied, firstLeft] = [nextDied, nextLeft];
        while (died[nextDied] === time) nextDied += 1;
        while (left[nextLeft] === time) nextLeft += 1;
        const [events, censored] = [nextDied - firstDied, nextLeft - firstLeft];
        survival *= (atRisk - events) / atRisk;
        greenwood += events / (atRisk * (atRisk - events));
        steps.push({ time, survival, ...logLogLimits(survival, greenwood), censored, atRisk });
        atRisk -= events + censored;
    }
    return steps;
}

/** A curve at 1 or at 0 has no logarithm of its logarithm, thus its limits are the curve itself, as in lifelines. */
function logLogLimits(survival: number, greenwood: number): Pick<KmStep, "low" | "high"> {
    if (survival <= 0 || survival >= 1) return { low: survival, high: survival };
    const width = (Z * Math.sqrt(greenwood)) / Math.log(survival);
    return { low: survival ** Math.exp(-width), high: survival ** Math.exp(width) };
}
