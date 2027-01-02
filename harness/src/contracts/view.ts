/**
 * What one tab of the workbench shows, as plain values.
 *
 * The app keeps a `View` as its state, a chat message carries it, and an agent gives one back. Thus it holds no row of
 * the file, no option of a chart, no theme, and no pixel. It names a column as the file does.
 *
 * A member with a default is always present after the parse, and each default is null, false, or empty. Thus a text can
 * leave such a member out, and the parse gives it back. The other defaults are the kind `region` of a region filter of
 * cells, and the plane `axial` of a volume.
 *
 * A strict reader of an earlier version refuses a view with a member that it does not know. Thus a member that joins the
 * contract later has no default: it is absent, and never null, in a view that does not use it.
 *
 * Browser-safe: imports only `zod`, `neverthrow`, and the modules beside it.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { groupValues, MAX_REGION_CORNERS, MIN_REGION_CORNERS, moreOutlines, outlineCorners, RegionPointSchema, VOLUME_PLANES } from "./file-regions.js";
import {
    boxRule,
    column,
    group,
    isRising,
    lassoRule,
    listOf,
    MAX_FILTER_ITEMS,
    MAX_VIEW_NAMES,
    nonEmpty,
    orNull,
    partRange,
    RANGE_ENDS,
    rangeRule,
    setsMembers,
    valuesRule,
    ViewRegionSchema,
    ViewRowSchema,
} from "./row-rules.js";
import {
    chartCamera,
    chartSettings,
    hiddenGroups,
    labelPoints,
    opacity,
    pair,
    plainSetting,
    pointSize,
    ViewChartSchema,
    type ChartSetting,
} from "./view-charts.js";

export {
    isInRange,
    lassoTest,
    MAX_FILTER_ITEMS,
    MAX_LASSO_CORNERS,
    MAX_VIEW_NAMES,
    UPSET_SET_LIMIT,
    ViewRegionSchema,
    ViewRowSchema,
    type LassoRule,
    type ViewGroup,
    type ViewRegion,
    type ViewRow,
} from "./row-rules.js";
export {
    CHART_SETTINGS,
    pathsOfChart,
    rolesOf,
    survivalFault,
    VIEW_CHARTS,
    ViewChartSchema,
    type ChartSelection,
    type ChartSetting,
    type ColumnKind,
    type ColumnRole,
    type ViewChart,
    type ViewChartType,
} from "./view-charts.js";

/** The version of the shape. Each holder of a `View` keeps the version beside it: the reference of a message, and the state of an app. */
export const VIEW_VERSION = 1;

export const MAX_VIEW_FILTERS = 32;
const MAX_CHOSEN_ROLES = 32;
/** The genes that the table of the cells shows as columns. */
export const MAX_TABLE_GENES = 50;
/** The most genes that multi-channel per-gene coloring holds. */
export const MAX_EACH_GENES = 3;
/** The most genes that a single-channel standardized gene score holds. */
export const MAX_SCORE_GENES = 30;

const id = nonEmpty;
/**
 * A file that a tab shows. `path` is the path that an agent names, `/{analysisId}/...` or `/project/{indexRootId}/...`, thus it tells
 * whether the file is of the analysis or of the project. `version` is null when the host has none.
 */
const source = z.strictObject({ path: nonEmpty, version: orNull(nonEmpty) });

/** The conditions of a number, and of a text. A condition of a text ignores the case. */
export const NUMBER_TESTS = [
    "equals",
    "notEqual",
    "lessThan",
    "lessThanOrEqual",
    "greaterThan",
    "greaterThanOrEqual",
    "absGreaterThan",
    "absLessThan",
] as const;
export const TEXT_TESTS = ["contains", "notContains", "equals", "notEqual", "startsWith", "endsWith"] as const;

/** Whether the filter removes the rows that match, in place of the other rows. */
const exclude = z.boolean().default(false);

/** The conditions of one column. */
const columnFilters = [
    z.strictObject({ kind: z.literal("number"), column: column(), test: z.enum(NUMBER_TESTS), value: z.number() }),
    z.strictObject({ ...partRange, exclude }).refine(isRising, RANGE_ENDS),
    z.strictObject({ kind: z.literal("text"), column: column(), test: z.enum(TEXT_TESTS), value: z.string() }),
    z.strictObject({ kind: z.literal("blank").describe("The rows with no value in the column."), column: column(), exclude }),
    z.strictObject({ kind: z.literal("set"), column: column(), values: z.array(z.string()).min(1).max(MAX_FILTER_ITEMS), group, exclude }),
] as const;

const rowList = { kind: z.literal("rows"), rows: z.array(ViewRowSchema).min(1).max(MAX_FILTER_ITEMS) };
const rowsFilter = z.strictObject({ ...rowList, exclude });

/** One condition of the shown rows. A row shows when it passes each filter. */
export const ViewFilterSchema = z.discriminatedUnion("kind", [
    ...columnFilters,
    rowsFilter,
    z.strictObject({ ...setsMembers, exclude }),
    z.strictObject({ kind: z.literal("region"), region: ViewRegionSchema, exclude }),
]);
export type ViewFilter = z.infer<typeof ViewFilterSchema>;

const rowRule = z.strictObject({ kind: z.literal("row"), ...ViewRowSchema.shape });
const rowsRule = z.strictObject(rowList);

/** What the person selected. A rule names it, thus a selection of any size has one length. */
export const ViewSelectionRuleSchema = z.discriminatedUnion("kind", [
    boxRule,
    lassoRule,
    rangeRule,
    rowRule,
    rowsRule,
    z.strictObject({ kind: z.literal("cell"), ...ViewRowSchema.shape, column: column() }),
    z.strictObject({ kind: z.literal("column"), column: column() }),
    valuesRule(MAX_VIEW_NAMES),
    z.strictObject(setsMembers),
    z.strictObject({ kind: z.literal("saved"), id, name: nonEmpty }).describe("A saved region of the table."),
]);
export type ViewSelectionRule = z.infer<typeof ViewSelectionRuleSchema>;

/** `count` is null until the app counted the rows of the rule, and `names` holds the first of them. */
const selected = { count: orNull(z.int().min(0)), names: listOf(z.string(), MAX_VIEW_NAMES) };

/** The rows of the file that the app read. `of` is null when nobody counted them. The selection holds no row past the read ones. */
const partlyRead = orNull(z.strictObject({ rows: z.int().min(0), of: orNull(z.int().min(0)) })).describe(
    "Null means that the app read the whole table. Else the count and the names come from the first `rows` of the `of` rows only.",
);

export const ViewSelectionSchema = z.strictObject({ rule: ViewSelectionRuleSchema, ...selected, read: partlyRead });
export type ViewSelection = z.infer<typeof ViewSelectionSchema>;

const form = orNull(z.enum(["chart", "both", "table"])).describe("Null lets the app pick.");

const tableState = z
    .strictObject({
        sort: listOf(z.strictObject({ column: column(), descending: z.boolean().default(false) }), 8).describe(
            "The first key first. A `bar` chart sorts by its own columns.",
        ),
        hidden: listOf(column(), 1_000).describe("The hidden columns."),
        search: orNull(nonEmpty),
    })
    .prefault({});

const hideRegions = z.boolean().default(false).describe("The saved regions.");

const saved = orNull(z.strictObject({ id, name: nonEmpty })).describe("Null is an unsaved shape.");

/** A place on one map of cells, in the values of its axes. */
const cellRegion = z.discriminatedUnion("kind", [
    z.strictObject({ kind: z.literal("box"), x: pair, y: pair, saved }),
    z.strictObject({ kind: z.literal("lasso"), corners: outlineCorners, moreOutlines, saved }),
]);

export const ImageRegionSchema = z.union([z.strictObject({ x: pair, y: pair, saved }), z.strictObject({ corners: outlineCorners, moreOutlines, saved })]);

/** The cells of whole groups, on each map. The filter `set` with the same column and values keeps the same cells. */
const groupsRule = z.strictObject({ kind: z.literal("groups"), column: column(), values: groupValues, saved });

const volumeRegion = z.strictObject({
    corners: z.array(RegionPointSchema).min(MIN_REGION_CORNERS).max(MAX_REGION_CORNERS),
    through: orNull(RegionPointSchema).describe("A point on the last slice of the region. Null is one slice."),
    saved,
});

/** The conditions of cells that name no single cell. A condition with no kind is a region. */
const cellConditions = [
    z.strictObject({
        kind: z.literal("region").optional().default("region"),
        region: cellRegion,
        map: nonEmpty.describe("The map of the region."),
        exclude,
    }),
    ...columnFilters,
] as const;
/** A shape on two columns of any file with rows, for example a gate of a cytometer. A table draws the same shapes. */
const planeCondition = z.strictObject({ kind: z.literal("region"), region: ViewRegionSchema, exclude });
/** The conditions that name no single row. A region with a `map` is of a file of cells. */
export const RowConditionSchema = z.union([z.discriminatedUnion("kind", cellConditions), planeCondition]);
export type RowCondition = z.infer<typeof RowConditionSchema>;

/** One condition of the shown cells. */
const cellFilter = z.discriminatedUnion("kind", [...cellConditions, rowsFilter]);

export const STRUCTURE_COLORINGS = ["secondary", "confidence", "chain"] as const;
export const ResiduesSchema = z.strictObject({ chain: z.string(), start: z.int(), end: z.int() });

const GENOME_TRACKS = ["genes", "coverage", "reads", "variants"] as const;

const CELL_COLUMN = "A column of the cells, else their names (the index name in the file, or `cell`), else the gene of that name.";

const cellColor = z.discriminatedUnion("by", [
    z.strictObject({ by: z.literal("column"), column: column() }),
    z
        .strictObject({
            by: z.literal("genes"),
            genes: z.array(nonEmpty).min(1).max(MAX_SCORE_GENES),
            average: z.boolean().default(false).describe("One color for the standardized gene score across the genes, not one color per gene."),
        })
        .refine(({ genes, average }) => average || genes.length <= MAX_EACH_GENES, {
            message: `More than ${String(MAX_EACH_GENES)} genes require \`average: true\` (gene score).`,
            path: ["genes"],
        }),
]);

export const SpatialOverlaySchema = z.strictObject({
    shown: z.boolean(),
    table: nonEmpty.optional(),
    color: z.union([cellColor, z.null()]).optional(),
    opacity: z.number().min(0).max(1).optional(),
    pointSize: z.number().positive().optional(),
    style: z.enum(["fill", "outline"]).optional(),
    shapes: z.array(nonEmpty).max(32).optional(),
    labels: z.array(nonEmpty).max(32).optional(),
    points: z.array(nonEmpty).max(32).optional(),
});
export type SpatialOverlay = z.infer<typeof SpatialOverlaySchema>;

export const ViewSchema = z.discriminatedUnion("kind", [
    z.strictObject({
        kind: z.literal("table"),
        source,
        sheet: orNull(nonEmpty).describe("Workbook sheet, or GMT, BIOM 1.0 JSON, or FASTQ table name. Null is first."),
        form,
        chart: orNull(ViewChartSchema).describe("Null lets the app pick the chart from the columns."),
        chosen: z
            .array(z.strictObject({ role: nonEmpty, column: orNull(column()), by: z.enum(["person", "app"]) }))
            .max(MAX_CHOSEN_ROLES)
            .nullable()
            .optional()
            .describe("Who set the column of a role, while the chart holds that column there. You set each other one."),
        axes: chartSettings.axes,
        hideRegions: z.boolean().optional().describe("The saved regions."),
        camera: chartSettings.camera,
        filters: listOf(ViewFilterSchema, MAX_VIEW_FILTERS),
        table: tableState,
        labels: chartSettings.labels,
        selection: orNull(ViewSelectionSchema),
        look: chartSettings.look,
        columnNames: listOf(z.strictObject({ column: column(), name: nonEmpty }), 1_000).describe("The name that a person reads for a column."),
    }),
    z.strictObject({
        kind: z.literal("file"),
        source,
        place: orNull(
            z.discriminatedUnion("kind", [
                z.strictObject({ kind: z.literal("page"), page: z.int().min(1) }),
                z.strictObject({ kind: z.literal("line"), line: z.int().min(1) }),
                z
                    .strictObject({ kind: z.literal("cells"), from: z.int().min(1), to: z.int().min(1) })
                    .refine(isRising, RANGE_ENDS)
                    .describe("The cells of a notebook by their place in the file, not by their execution count."),
            ]),
        ),
        hideCode: z.boolean().default(false).describe("The code of a notebook."),
    }),
    z.strictObject({ kind: z.literal("run"), runId: id, stepId: orNull(id) }),
    z.strictObject({ kind: z.literal("plan"), planId: id }),
    z.strictObject({ kind: z.literal("report"), threadId: id }),
    z.strictObject({ kind: z.literal("agent"), threadId: id }),
    z.strictObject({
        kind: z.literal("cells"),
        source,
        form,
        map: orNull(nonEmpty).describe("The name of the map, for example of a UMAP."),
        color: orNull(cellColor),
        range: orNull(pair).describe("The values at the two ends of the color scale."),
        layer: nonEmpty.optional(),
        scaleTransform: z.enum(["linear", "log1p"]).optional(),
        clipOutliers: z.boolean().optional(),
        split: orNull(column("One map for each value of the column.")),
        opacity,
        pointSize,
        hiddenGroups,
        hideNames: z.boolean().default(false).describe("The names of the groups on the map."),
        hideRegions,
        camera: chartCamera,
        labels: z.strictObject({ points: labelPoints }).prefault({}),
        filters: listOf(cellFilter, MAX_VIEW_FILTERS).describe(CELL_COLUMN),
        table: tableState.describe(CELL_COLUMN),
        genes: listOf(nonEmpty, MAX_TABLE_GENES).describe("The genes that the table shows as columns."),
        selection: orNull(
            z.strictObject({
                rule: z
                    .discriminatedUnion("kind", [...cellRegion.options, groupsRule, rowRule, rowsRule])
                    .describe("A region of the shown map, whole groups of cells, or rows of the table."),
                ...selected,
            }),
        ),
    }),
    z.strictObject({
        kind: z.literal("image"),
        source,
        image: orNull(nonEmpty).describe("The name of the image in the file. Null is its first image."),
        plane: orNull(z.int().min(0)),
        time: orNull(z.int().min(0)),
        channels: orNull(z.array(z.int().min(0)).max(8)).describe("The shown channels."),
        ranges: listOf(z.strictObject({ channel: z.string(), range: pair }), 64),
        // oxlint-disable-next-line eslint-js/no-restricted-syntax -- zod has no schema for a color, and each side that draws takes this one form.
        colors: listOf(z.strictObject({ channel: z.string(), color: z.string().regex(/^#[0-9a-f]{6}$/) }), 64),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in pixels of the full image, and the screen pixels for each one. Null is the whole image.",
        ),
        coordinateSystem: nonEmpty.optional(),
        overlay: SpatialOverlaySchema.optional(),
        hideRegions,
        region: orNull(ImageRegionSchema).describe("The selected rectangle or free shape of the shown image, in pixels of the full image."),
    }),
    z.strictObject({
        kind: z.literal("volume"),
        source,
        plane: z.enum(VOLUME_PLANES).default("axial"),
        place: orNull(z.tuple([z.number(), z.number(), z.number()])).describe("The point of the three planes, in mm."),
        slice: orNull(z.int().min(0)).describe(
            "From 0, as the slider counts: along the shown plane from the left, the back, or the feet of the patient, or in the order of the series for tilted and uneven slices. `place` wins over it. Null of both is the middle.",
        ),
        camera: orNull(z.strictObject({ center: pair, zoom: z.number().positive() })).describe(
            "The middle in mm of the plane, and the screen pixels for each mm. Null is the whole slice.",
        ),
        window: orNull(pair),
        hideRegions,
        region: orNull(volumeRegion).describe("The selected shape on one slice of `plane`: x, y, and z of each corner in mm in RAS."),
    }),
    z.strictObject({
        kind: z.literal("genome"),
        source,
        locus: orNull(nonEmpty).describe("For example `chr17:7,661,779-7,687,550`."),
        hiddenTracks: listOf(z.enum(GENOME_TRACKS), GENOME_TRACKS.length),
    }),
    z.strictObject({
        kind: z.literal("structure"),
        source,
        coloring: orNull(z.enum(STRUCTURE_COLORINGS)),
        residues: orNull(ResiduesSchema),
    }),
]);
export type View = z.infer<typeof ViewSchema>;
/** A `View` as an agent or a link writes it: a member with a default can be absent. */
export type ViewInput = z.input<typeof ViewSchema>;
export type ViewOf<Kind extends View["kind"]> = Extract<View, { kind: Kind }>;

/** A view of a file. */
export type FileView = Extract<View, { source: unknown }>;

export const FileViewSchema: z.ZodType<FileView> = ViewSchema.transform((view, ctx): FileView => {
    if ("source" in view) return view;
    ctx.addIssue({ code: "custom", message: "The view shows no file." });
    return z.NEVER;
});

type MemberOf<Kind extends FileView["kind"]> = Exclude<keyof ViewOf<Kind>, "kind" | "source">;

/** How the agent learns the value: `drawn`, the content reports the value that shows, also for a null of the state, or `held`, the state goes as it is. */
type MemberRead = "drawn" | "held";
/** Who changes the member: the agent with a `ViewUpdate`, or only the person. */
type MemberSetter = "agent" | "person";

const held = { read: "held", set: "agent" } as const;
const drawn = { read: "drawn", set: "agent" } as const;
const ofPerson = { read: "held", set: "person" } as const;

/** The decision for each member of each view of a file: how the agent reads it, and what sets it. A member with no decision does not compile. */
export const VIEW_MEMBERS = {
    table: {
        sheet: drawn,
        form: drawn,
        chart: drawn,
        chosen: ofPerson,
        axes: held,
        hideRegions: held,
        camera: held,
        filters: held,
        table: held,
        labels: held,
        selection: ofPerson,
        look: held,
        columnNames: held,
    },
    file: { place: held, hideCode: held },
    cells: {
        form: drawn,
        map: drawn,
        color: drawn,
        range: held,
        layer: ofPerson,
        scaleTransform: ofPerson,
        clipOutliers: ofPerson,
        split: held,
        opacity: held,
        pointSize: held,
        hiddenGroups: held,
        hideNames: held,
        hideRegions: held,
        camera: held,
        labels: drawn,
        filters: drawn,
        table: held,
        genes: held,
        selection: ofPerson,
    },
    image: {
        image: drawn,
        plane: drawn,
        time: drawn,
        channels: drawn,
        ranges: drawn,
        colors: drawn,
        camera: held,
        coordinateSystem: ofPerson,
        overlay: ofPerson,
        hideRegions: held,
        region: ofPerson,
    },
    volume: {
        plane: held,
        place: held,
        slice: drawn,
        camera: held,
        window: drawn,
        hideRegions: held,
        region: ofPerson,
    },
    genome: { locus: held, hiddenTracks: held },
    structure: { coloring: held, residues: held },
} as const satisfies { readonly [Kind in FileView["kind"]]: Readonly<Record<MemberOf<Kind>, { readonly read: MemberRead; readonly set: MemberSetter }>> };

type AgentMember<Kind extends FileView["kind"]> = {
    [Member in MemberOf<Kind>]: (typeof VIEW_MEMBERS)[Kind] extends Readonly<Record<Member, { readonly set: "agent" }>> ? Member : never;
}[MemberOf<Kind>];

/** A group of members, for example `look`, is an object that is always there. Each other object can be null, and it is one value. */
type UpdateOf<Value> = null extends Value
    ? Value
    : Value extends readonly unknown[]
      ? Value
      : Value extends object
        ? { [Member in keyof Value]?: UpdateOf<Value[Member]> }
        : Value;

/** The members of a view that the agent named. A group merges member by member, and each other member is a whole value. */
export type ViewUpdate<Kind extends FileView["kind"]> = [AgentMember<Kind>] extends [never]
    ? Record<string, never>
    : { [Member in AgentMember<Kind>]?: UpdateOf<ViewOf<Kind>[Member]> };

/** The members of a group. The prefault of a schema marks one, and a value with a default of its own is no group. */
function groupOf(schema: unknown): z.core.$ZodShape | undefined {
    const inner = schema instanceof z.ZodPrefault ? schema.unwrap() : undefined;
    return inner instanceof z.ZodObject ? inner.shape : undefined;
}

/** The schema of a member with no default, because a default would name a member that the agent did not name. */
function withoutDefault(schema: z.core.$ZodType): z.core.$ZodType {
    return schema instanceof z.ZodDefault ? withoutDefault(schema.unwrap()) : schema;
}

function updateSchemaOf(shape: z.core.$ZodShape): z.ZodObject {
    const members = Object.entries(shape).map(([name, schema]) => {
        const group = groupOf(schema);
        const member = z.optional(group === undefined ? withoutDefault(schema) : updateSchemaOf(group));
        const description = z.globalRegistry.get(schema)?.description;
        return [name, description === undefined ? member : member.describe(description)] as const;
    });
    return z.strictObject(Object.fromEntries(members));
}

const viewShapes = new Map<View["kind"], z.core.$ZodShape>(ViewSchema.options.map(({ shape }) => [shape.kind.value, shape]));

function shapeOf(kind: FileView["kind"]): z.core.$ZodShape {
    const shape = viewShapes.get(kind);
    if (shape === undefined) throw new Error(`no view of the kind ${kind}`);
    return shape;
}

function agentSchemaOf(kind: FileView["kind"]): z.ZodObject {
    const ofAgent = Object.entries<{ readonly set: MemberSetter }>(VIEW_MEMBERS[kind]).flatMap(([member, { set }]) => (set === "agent" ? [member] : []));
    const shape = shapeOf(kind);
    return updateSchemaOf(Object.fromEntries(Object.entries(shape).filter(([member]) => ofAgent.includes(member))));
}

/** The strict schema of the update of each kind, with no default in it. */
export const ViewUpdateSchemas: Readonly<Record<FileView["kind"], z.ZodObject>> = {
    table: agentSchemaOf("table"),
    file: agentSchemaOf("file"),
    cells: agentSchemaOf("cells"),
    image: agentSchemaOf("image"),
    volume: agentSchemaOf("volume"),
    genome: agentSchemaOf("genome"),
    structure: agentSchemaOf("structure"),
};

const MembersSchema = z.looseObject({});

function merged(shape: z.core.$ZodShape, value: object, update: object): object {
    const changes: [string, unknown][] = Object.entries(update);
    const members = new Map<string, unknown>(Object.entries(value));
    for (const [name, change] of changes) {
        const group = groupOf(shape[name]);
        const [before, next] = [members.get(name), change].map((one) => (group === undefined ? undefined : MembersSchema.safeParse(one).data));
        members.set(name, group !== undefined && before !== undefined && next !== undefined ? merged(group, before, next) : change);
    }
    return Object.fromEntries(members);
}

/** One update of a view of the kind, with another one over it. */
export function updateWith(kind: FileView["kind"], update: object, over: object): object {
    return merged(shapeOf(kind), update, over);
}

/** The update that puts each setting back to the value of the chart itself. */
export function withoutSettings(settings: readonly ChartSetting[]): object {
    const one = (place: ChartSetting): object =>
        MembersSchema.parse(place.split(".").reduceRight<unknown>((value, name) => ({ [name]: value }), plainSetting(place)));
    return settings.reduce<object>((update, place) => updateWith("table", update, one(place)), {});
}

/** The view with an update over it, as `ViewUpdateSchemas` reads one. The error names what does not go together. */
export function viewWith(view: FileView, update: object): Result<FileView, string> {
    const parsed = FileViewSchema.safeParse(merged(shapeOf(view.kind), view, update));
    return parsed.success ? ok(parsed.data) : err(parsed.error.issues.map(({ path, message }) => `${path.join(".")}: ${message}`).join("; "));
}

/** One view of a file, with what the agent changes in it now. */
type ShownView = {
    [Kind in FileView["kind"]]: { view: ViewOf<Kind>; update?: ViewUpdate<Kind> };
}[FileView["kind"]];

/**
 * What a card shows beside the chat. With an `update`, the agent shows it now: the app puts the update over the view of
 * the file that is open, else it opens `view`. With none, the person opens `view` from the card. The view holds no
 * selection, because that belongs to the person.
 *
 * With `beside`, the app shows the two views beside each other. `linked` says that the person asked to link their filters.
 * Its absence changes no link: the one that the person made stays, and a new comparison starts with none.
 *
 * With `ownTab`, the app opens the view in a new tab, also when another tab shows its file: the same call showed the file
 * before, thus a change of that tab would take the earlier view away.
 */
export type LiveView = ShownView & { version: typeof VIEW_VERSION; ownTab?: true; beside?: ShownView & { linked?: true } };

/** The kind of the view picks the schema of its update, and a bad update reads as absent. */
function shownView({ view, update }: { readonly view: FileView; readonly update?: unknown }): ShownView {
    const read = ViewUpdateSchemas[view.kind].safeParse(update);
    const isWhole = read.success && viewWith(view, read.data).isOk();
    // SAFETY: `ViewUpdateSchemas` gives the schema of the kind of this view, thus the update belongs to it.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the reason is in the comment above
    return (isWhole ? { view, update: read.data } : { view }) as ShownView;
}

// oxlint-disable-next-line @inflexa-ai/no-empty-schema -- `shownView` reads the update, and a bad one is absent.
const update = z.unknown().optional();

/** A `beside` that this build cannot read is absent, thus the first view stays. */
const besideSchema = z
    .object({ view: FileViewSchema, update, linked: z.literal(true).optional() })
    .optional()
    .catch(undefined);

export const LiveViewSchema: z.ZodType<LiveView> = z
    .object({ version: z.literal(VIEW_VERSION), view: FileViewSchema, update, ownTab: z.literal(true).optional().catch(undefined), beside: besideSchema })
    .transform(({ version, ownTab, beside, ...first }): LiveView => {
        const live: LiveView = { version, ...shownView(first) };
        if (ownTab === true) live.ownTab = true;
        if (beside === undefined) return live;
        return { ...live, beside: { ...shownView(beside), linked: beside.linked } };
    });
