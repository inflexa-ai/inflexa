/**
 * The view that a call of `look` or `show` names: the members of the agent over the view that the person has open, or
 * over the defaults of the file.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import type { OpenViews } from "../../app/open-view.js";
import { pathsOfView } from "../../app/turn-references.js";
import type { AgentSession } from "../../auth/types.js";
import type { FileReferenceEntry } from "../../contracts/chat-parts.js";
import { endedBy, isNew, type Members } from "../../contracts/view-ends.js";
import { chartScale, typesWith, undrawnSettings } from "../../contracts/view-charts.js";
import {
    FileViewSchema,
    pathsOfChart,
    updateWith,
    VIEW_CHARTS,
    ViewChartSchema,
    viewWith,
    ViewUpdateSchemas,
    type ChartSetting,
    type FileView,
    type ViewChart,
    type ViewChartType,
} from "../../contracts/view.js";
import { unwrapOrThrow } from "../../lib/result.js";
import { chartParts } from "../../report-render/view-rows.js";
import { isSafeId, RUNS_ROOT, SYNTHESIS_STEP_ID } from "../../workspace/paths.js";
import { below, parseReadPath, type ReadableFile, type ReadAccess, type ReadTarget } from "../../workspace/read-access.js";
import { validatePath } from "../lib/path-validation.js";

const path = z.string().min(1);

// oxlint-disable-next-line typescript/explicit-function-return-type -- the shape of the schema is the type.
const calledKind = <Kind extends FileView["kind"]>(kind: Kind) => z.strictObject({ kind: z.literal(kind), path, ...ViewUpdateSchemas[kind].shape });

export const KINDS = ["table", "file", "cells", "image", "volume", "genome", "structure"] as const satisfies readonly FileView["kind"][];

/** A view as the agent names it: its kind, its file, and only the members that the agent sets. */
export const CalledViewSchema = z.discriminatedUnion("kind", [
    calledKind("table"),
    calledKind("file"),
    calledKind("cells"),
    calledKind("image"),
    calledKind("volume"),
    calledKind("genome"),
    calledKind("structure"),
]);
export type CalledViewInput = z.infer<typeof CalledViewSchema>;

/** A view that no strict schema read yet. The error is a sentence for the agent. */
export function readCalledView(named: unknown): Result<CalledViewInput, string> {
    const parsed = CalledViewSchema.safeParse(named);
    if (parsed.success) return ok(parsed.data);
    return err(parsed.error.issues.map(({ path, message }) => [path.join("."), message].filter((part) => part !== "").join(": ")).join("; "));
}

export type CalledView = {
    /** The full view, with the canonical path of each file. */
    readonly view: FileView;
    /** The members that the agent named, and the ones that a named one ends. */
    readonly update: object;
    /** Whether the agent named no member. */
    readonly isPlain: boolean;
    /** Whether the person had the file open as this kind when they sent the message. */
    readonly isOpen: boolean;
    /** The file as a card names it. */
    readonly entry: Pick<FileReferenceEntry, "path" | "fromAnalysis">;
};

/** The chart with `at` of the path of each file that it reads beside its table. */
function placedChart(chart: ViewChart, at: (path: string) => string): ViewChart {
    const ofFile = <File extends { readonly dataPath: string }>(file: File | undefined): File | undefined => file && { ...file, dataPath: at(file.dataPath) };
    switch (chart.type) {
        case "heatmap":
            return chart.trees === undefined ? chart : { ...chart, trees: { x: ofFile(chart.trees.x), y: ofFile(chart.trees.y) } };
        case "bar":
        case "box":
            return { ...chart, tests: ofFile(chart.tests) };
        case "lollipop":
            return { ...chart, track: ofFile(chart.track) };
        case "locuszoom":
            return { ...chart, track: ofFile(chart.track) };
        default:
            return chart;
    }
}

/** Another sheet has other rows and columns, and another image has other channels, thus each starts with no state of the open one but its hidden regions. */
function startOf(open: FileView, asked: Members): FileView | undefined {
    const isOther = (open.kind === "table" && isNew(asked, "sheet", open.sheet)) || (open.kind === "image" && isNew(asked, "image", open.image));
    return isOther ? FileViewSchema.parse({ kind: open.kind, source: open.source, hideRegions: open.hideRegions }) : undefined;
}

/** Whether a path names a file of a step of a run, in the own analysis or in another one. Only a step writes there. */
function isStepFile(path: string): boolean {
    const parsed = parseReadPath(path);
    const inTree = parsed.kind === "relative" ? below(parsed.path) : parsed.kind === "tree" ? below(parsed.rest) : undefined;
    const [root, runId, stepId, ...file] = inTree?.split("/") ?? [];
    if (root !== RUNS_ROOT || runId === undefined || stepId === undefined || file.length === 0) return false;
    return isSafeId(runId) && isSafeId(stepId) && stepId !== SYNTHESIS_STEP_ID;
}

const TESTS_OF_A_RUN =
    "the `tests` of a chart come from a run: `dataPath` is a file of a step of a run, for example `runs/run-abc/step-2/output/tests.csv`; nothing was drawn";

const NO_PLACE = "the path has a `..` segment, names a place that you cannot read, or names a whole drive or analysis";
const FIND_IT = "find it with `workspace_search` or `list_files`";

/** The canonical path and the place of each file. The error is a sentence for the agent. */
async function placesOf(
    paths: readonly string[],
    { readAccess, session }: Pick<ViewDeps, "readAccess" | "session">,
): Promise<Result<ReadonlyMap<string, ReadTarget>, string>> {
    const malformed = paths.find((one) => !one.startsWith("/") && validatePath(one) !== null);
    if (malformed !== undefined) return err(`${malformed}: ${NO_PLACE}; ${FIND_IT}`);
    const found = unwrapOrThrow(await readAccess.findEach(session, paths));
    const places = new Map<string, ReadTarget>();
    for (const [index, one] of paths.entries()) {
        const outcome = found[index];
        if (outcome?.kind === "not_found") return err(`${one}: no file is there; ${FIND_IT}`);
        const target = outcome?.kind === "file" ? outcome.file.target : outcome?.kind === "directory" ? outcome.target : undefined;
        if (target === undefined || validatePath(target.relative) !== null) return err(`${one}: ${NO_PLACE}; ${FIND_IT}`);
        places.set(one, target);
    }
    return ok(places);
}

const quoted = (settings: readonly ChartSetting[]): string => settings.map((setting) => `\`${setting}\``).join(", ");

/** The refusal of the settings that the agent named and the chart does not draw, or `undefined`. */
function settingRefusal(type: ViewChartType, asked: Members): string | undefined {
    const undrawn = undrawnSettings(type, asked);
    const [first] = undrawn;
    if (first === undefined) return undefined;
    const onLog = undrawn.filter((setting) => setting.endsWith(".log") && chartScale(type, setting === "axes.x.log" ? "x" : "y") !== "linear");
    const why = onLog.length > 0 ? `The axis of ${quoted(onLog)} shows a logarithm already. ` : "";
    const others = typesWith(first).join(", ");
    return `a ${type} does not draw ${quoted(undrawn)}. ${why}It draws ${quoted(VIEW_CHARTS[type].settings)}. \`${first}\` is for ${others}. Leave it out or take another type; nothing was drawn`;
}

export type ViewDeps = {
    readonly readAccess: Pick<ReadAccess, "findEach">;
    readonly session: AgentSession;
    readonly open: OpenViews | undefined;
    /** Whether the view shows beside another one of the call, thus it goes over the second side of a file that is open beside itself. */
    readonly isBeside?: boolean;
};

/**
 * The refusal of a call whose session lost a file of its views, or `undefined`. A draw takes seconds, and the person can
 * lose the right in this time. The host lists each file again, because the path of an own file needs no other decision.
 */
export async function lostRight(
    views: readonly FileView[],
    { readAccess, session }: Pick<ViewDeps, "readAccess" | "session">,
    /** The files that a draw read, for example the slices of a scan. Another file at one of their paths gives no right to the drawn one. */
    drawn: readonly ReadableFile[] = [],
): Promise<string | undefined> {
    const paths = [...new Set(views.flatMap(pathsOfView)), ...drawn.map(({ target }) => target.canonical)];
    const found = paths.length === 0 ? [] : (await readAccess.findEach(session, paths)).unwrapOr([]);
    if (!paths.every((_path, index) => found[index]?.kind === "file" || found[index]?.kind === "directory"))
        return "you cannot read each file of the call any more; nothing was shown";
    const now = found.slice(paths.length - drawn.length);
    const isSame = drawn.every(({ version }, index) => {
        const one = now[index];
        return one?.kind === "file" && one.file.version === version;
    });
    return isSame ? undefined : "a file of the call changed while it was drawn; nothing was shown, and you can look again";
}

/** The view of one call. The error is a sentence for the agent. */
export async function calledView(
    { kind, path: named, ...members }: CalledViewInput,
    { open, isBeside = false, ...reader }: ViewDeps,
): Promise<Result<CalledView, string>> {
    const asked: Members = members;
    const chart = ViewChartSchema.nullish().parse(asked.chart);
    const places = await placesOf([named, ...pathsOfChart(chart ?? null)], reader);
    if (places.isErr()) return err(places.error);
    const at = (one: string): string => places.value.get(one)?.canonical ?? one;
    const source = { path: at(named) };
    const sides = open?.views.filter((view) => view.kind === kind && view.source.path === source.path);
    const held = isBeside ? sides?.at(-1) : sides?.[0];
    if (held !== undefined && "filters" in asked && open?.isCut === true) {
        return err("the message left a part of the open view out, and it can be a filter of the person; name no `filters`, or ask them to set the filter");
    }
    const placed = chart == null ? asked : { ...asked, chart: placedChart(chart, at) };
    const fresh = held && startOf(held, placed);
    // The app takes the view of another sheet or image whole, thus nothing of the open one is left to end.
    const update = held === undefined || fresh !== undefined ? placed : updateWith(kind, endedBy(held, placed), placed);
    const file = places.value.get(named);
    return viewWith(fresh ?? held ?? FileViewSchema.parse({ kind, source }), update).andThen((view) => {
        const undrawn = view.kind === "table" && view.chart !== null ? settingRefusal(view.chart.type, asked) : undefined;
        if (undrawn !== undefined) return err(undrawn);
        const tests = view.kind === "table" && view.chart !== null ? chartParts(view.chart).tests : undefined;
        if (tests !== undefined && !isStepFile(tests.dataPath)) return err(TESTS_OF_A_RUN);
        return ok({
            view,
            update,
            isPlain: Object.keys(asked).length === 0,
            isOpen: held !== undefined,
            entry: { path: file === undefined || file.root.kind === "index_root" ? source.path : file.relative, fromAnalysis: file?.fromAnalysis },
        });
    });
}
