/**
 * The picture of a file that the data reader of the host opens: an image with channels or a slide, one slice of a scan, and a map of cells.
 * The reader draws the first two beside the data. A map of cells draws here, with the chart code of a table.
 */

import { err, ok, type Result } from "neverthrow";
import { z } from "zod";

import { channelLooks } from "../../contracts/channel-colors.js";
import { VOLUME_PLANES } from "../../contracts/file-regions.js";
import { FileViewSchema, type ViewFilter, type ViewOf } from "../../contracts/view.js";
import { allWithConcurrency } from "../../lib/async-utils.js";
import { ownBuffer } from "../../lib/host-workers.js";
import { imageBox } from "../../report-render/figure-image.js";
import { isPng, type DrawView } from "../../report-render/picture.js";
import { shortText, type ViewFacts } from "../../report-render/view-facts.js";
import { binaryAnswer, type ReaderArray } from "../../workspace/data-reader-bytes.js";
import type { ReadableFile } from "../../workspace/read-access.js";
import { MODEL_IMAGE_BYTE_LIMIT, type ToolContext } from "../define-tool.js";
import {
    answerAboutFiles,
    answerList,
    DEFAULT_DATA_READER_TOOL_OPTS,
    ERROR_NAMES,
    findImage,
    findRows,
    namesText,
    quoted,
    READS_AT_ONCE,
    refusal,
    WRONG_ANSWER,
    type AskFile,
    type DataReaderCallDeps,
    type DataReaderToolOpts,
    type Failure,
    type RefusedReads,
} from "../script/data-reader-tool.js";
import { TABLE_CELL_BUDGET, TABLE_READ_CAP_BYTES } from "../script/file-tools.js";
import { filesOfScan } from "../script/measure-volume.js";
import { drawFrom } from "./draw-view.js";

/** The largest picture of the reader (`images/data-reader/data_reader/limits.py`). It is the screen of a camera, because an app tells no size of its own. */
const PICTURE = { width: 1_024, height: 768 } as const;
/** More cells cover each other at this size. */
const DRAWN_CELLS = 50_000;

const pair = z.tuple([z.number(), z.number()]);

export type ImageShown = {
    readonly image: string;
    /** Each image of the file. */
    readonly images: readonly string[];
    readonly width: number;
    readonly height: number;
    /** The side of a pixel of the full image, and not of the picture. Null: the file does not say it. */
    readonly fullPixelMicrometers: number | null;
    /** The part that the picture shows, in pixels of the full image. */
    readonly shown: { readonly x: readonly [number, number]; readonly y: readonly [number, number] };
    readonly plane: number;
    readonly planes: number;
    readonly time: number;
    readonly times: number;
    /** The channels in the picture. None: an image of colors. */
    readonly channels: readonly { readonly place: number; readonly name: string; readonly color: string; readonly range: readonly [number, number] }[];
    readonly otherChannels: readonly { readonly place: number; readonly name: string }[];
};

export type SliceShown = {
    readonly plane: (typeof VOLUME_PLANES)[number];
    readonly slice: number;
    readonly slices: number;
    /** The middle of the slice in mm of the patient in RAS. */
    readonly place: readonly [number, number, number];
    /** The values that draw as black and as white. */
    readonly window: readonly [number, number];
    readonly unit: string | null;
    readonly leftOfPicture: string;
    readonly topOfPicture: string;
};

export type CellsShown = { readonly map: string; readonly color: string; readonly cellsInFile: number; readonly cellsRead: number; readonly sample?: string };

export type DrawnReaderFile = {
    readonly png: Uint8Array;
    readonly told: { readonly image?: ImageShown; readonly slice?: SliceShown; readonly cells?: CellsShown; readonly facts?: ViewFacts };
    /** The members that the view sets and the picture does not show. */
    readonly leftOut: readonly string[];
};

export type ReaderView = ViewOf<"image"> | ViewOf<"volume"> | ViewOf<"cells">;

export type DrawReaderFileDeps = DataReaderCallDeps & { readonly draw: DrawView; readonly opts?: DataReaderToolOpts };

const ToldFactsSchema = z.looseObject({ viewer: z.string() });

/** What each refusal of a read means. An older reader knows no picture, and it gives `bad_request`. */
const REFUSED: RefusedReads = {
    bad_request: "the view names a part that the file does not have, or the data reader of this installation draws no pictures yet",
    too_large: "the file needs more memory than the data reader has",
    unsupported: "the data reader does not open this form of the file, or the scan says that a text is in its pixels, which can name the patient",
};

/** Draw a file. `path` is the one that the agent named. The error is a sentence for the agent. `files` are the ones that the reader got. */
export async function drawReaderFile(
    view: ReaderView,
    path: string,
    { draw, opts = DEFAULT_DATA_READER_TOOL_OPTS, ...deps }: DrawReaderFileDeps,
    ctx: Pick<ToolContext, "session" | "signal">,
): Promise<{ readonly drawn: Result<DrawnReaderFile, string>; readonly files: readonly ReadableFile[] }> {
    let files: readonly ReadableFile[] = [];
    const drawn = await answerAboutFiles<DrawnReaderFile>(deps, opts, ctx, {
        path,
        refused: REFUSED,
        findFiles:
            view.kind === "volume"
                ? () => filesOfScan(deps, ctx.session, path, undefined)
                : view.kind === "image"
                  ? () => findImage(deps, ctx.session, path)
                  : () => findRows(deps, ctx.session, path),
        answerOf: (ask, asked) => {
            files = asked;
            switch (view.kind) {
                case "image":
                    return drawImage(view, ask);
                case "volume":
                    return drawSlice(view, ask);
                case "cells":
                    return drawCells(view, path, ask, draw, ctx.signal);
                default: {
                    const unhandled: never = view;
                    throw new Error(`unhandled view: ${JSON.stringify(unhandled)}`);
                }
            }
        },
    });
    return { drawn: drawn.map(({ png, told, leftOut }) => ({ png, told, leftOut })).mapErr(({ error }) => error), files };
}

/** The PNG of a drawing of the reader. The reader made it from the bytes of a person, thus the host holds it to the bounds of the contract. */
function pngOf(arrays: ReadonlyMap<string, ReaderArray>): Uint8Array | undefined {
    const png = arrays.get("png");
    if (!(png instanceof Uint8Array) || !isPng(png) || png.byteLength > MODEL_IMAGE_BYTE_LIMIT) return undefined;
    const box = imageBox({ mediaType: "image/png", bytes: png });
    return box !== undefined && box.widthPx <= PICTURE.width && box.heightPx <= PICTURE.height ? png : undefined;
}

const ImagesSchema = z.object({
    images: answerList(
        z.object({
            name: z.string(),
            levels: z.array(z.object({ width: z.number(), height: z.number() })).min(1),
            micrometers: z.number().nullable(),
            planes: z.int().min(1),
            times: z.int().min(1),
            pixels: z.discriminatedUnion("kind", [
                z.object({ kind: z.literal("color") }),
                z.object({ kind: z.literal("channels"), channels: answerList(z.object({ name: z.string(), range: pair.nullable() })) }),
            ]),
        }),
    ),
});
const PictureSchema = z.object({ box: z.object({ x: pair, y: pair }), ranges: z.array(pair) });

/** The members that a view sets, of the ones that the picture does not have. */
const setOf = (members: Readonly<Record<string, boolean>>): string[] => Object.keys(members).filter((name) => members[name]);

async function drawImage(view: ViewOf<"image">, ask: AskFile): Promise<Result<DrawnReaderFile, Failure>> {
    const answered = await ask({ kind: "facts" }, ToldFactsSchema);
    if (answered.isErr()) return err(answered.error);
    if (answered.value.viewer !== "tiles") return err(refusal("the file is no image"));
    const facts = ImagesSchema.safeParse(answered.value);
    if (!facts.success) return err(WRONG_ANSWER);
    const { images } = facts.data;
    const names = images.map(({ name }) => name);
    const image = view.image === null ? images[0] : images.find(({ name }) => name === view.image);
    const [full] = image?.levels ?? [];
    if (image === undefined || full === undefined) return err(refusal(`the file has no image ${quoted(view.image ?? "")}; its images are ${namesText(names)}`));
    // The defaults are the ones of the app: the middle plane, the first time, and the first channels.
    const plane = Math.min(view.plane ?? Math.floor((image.planes - 1) / 2), image.planes - 1);
    const time = Math.min(view.time ?? 0, image.times - 1);
    const known = image.pixels.kind === "color" ? [] : image.pixels.channels;
    const looks = channelLooks(known.map(({ name }) => name));
    const places = known.length === 0 ? [] : [...new Set(view.channels ?? known.flatMap((_channel, at) => (looks[at]?.shown === true ? [at] : [])))];
    const absent = places.find((place) => known[place] === undefined);
    if (absent !== undefined)
        return err(refusal(`the image has no channel ${String(absent)}; its channels are ${namesText(known.map(({ name }) => name))}, from 0`));
    if (known.length > 0 && places.length === 0) return err(refusal("the view shows no channel; name one in `channels`"));
    const ranges = new Map(view.ranges.filter(({ range }) => range[0] < range[1]).map(({ channel, range }) => [channel, range]));
    const colors = new Map(view.colors.map(({ channel, color }) => [channel, color]));
    const channels = places.map((place) => {
        const { name = "", range = null } = known[place] ?? {};
        return {
            channel: place,
            name,
            color: colors.get(name) ?? looks[place]?.color ?? "#ffffff",
            range: ranges.get(name) ?? range,
            ground: looks[place]?.ground === true,
        };
    });
    const { camera } = view;
    const sideOf = (axis: 0 | 1, length: number): [number, number] => {
        const [middle, half] = [camera?.center[axis] ?? 0, length / (camera?.zoom ?? 1) / 2];
        return [middle - half, middle + half];
    };
    const box = camera === null ? null : { x: sideOf(0, PICTURE.width), y: sideOf(1, PICTURE.height) };
    if (box !== null && (box.x[1] <= 0 || box.y[1] <= 0 || box.x[0] >= full.width || box.y[0] >= full.height))
        return err(refusal(`the camera shows no part of the image, which has ${String(full.width)} × ${String(full.height)} pixels`));
    const answer = await ask(
        { kind: "picture", image: image.name, plane, time, box, channels: channels.map(({ name: _name, ...one }) => one) },
        binaryAnswer(PictureSchema),
    );
    if (answer.isErr()) return err(answer.error);
    const { header, arrays } = answer.value;
    const png = pngOf(arrays);
    if (png === undefined || header.ranges.length !== channels.length) return err(WRONG_ANSWER);
    return ok({
        png,
        told: {
            image: {
                image: shortText(image.name),
                images: names.slice(0, ERROR_NAMES).map((name) => shortText(name)),
                ...full,
                fullPixelMicrometers: image.micrometers,
                shown: header.box,
                plane,
                planes: image.planes,
                time,
                times: image.times,
                channels: channels.map(({ channel, name, color }, at) => ({
                    place: channel,
                    name: shortText(name),
                    color,
                    range: header.ranges[at] ?? [0, 1],
                })),
                otherChannels: known
                    .map(({ name }, place) => ({ place, name: shortText(name) }))
                    .filter(({ place }) => !places.includes(place))
                    .slice(0, ERROR_NAMES),
            },
        },
        leftOut: setOf({ region: view.region !== null }),
    });
}

const SliceSchema = z.object({
    slice: z.number(),
    slices: z.number(),
    place: z.tuple([z.number(), z.number(), z.number()]),
    window: pair,
    unit: z.string().nullable(),
});

/** The sides of the patient at the edges of each plane, as the app draws it. */
const SIDES = {
    axial: { leftOfPicture: "the right of the patient", topOfPicture: "the front of the patient" },
    coronal: { leftOfPicture: "the right of the patient", topOfPicture: "the head" },
    sagittal: { leftOfPicture: "the back of the patient", topOfPicture: "the head" },
} as const satisfies Record<ViewOf<"volume">["plane"], object>;

async function drawSlice(view: ViewOf<"volume">, ask: AskFile): Promise<Result<DrawnReaderFile, Failure>> {
    const { plane, place, slice, window } = view;
    const answer = await ask(
        { kind: "slice", plane, at: place ?? slice, window: window !== null && window[0] < window[1] ? window : null },
        binaryAnswer(SliceSchema),
    );
    if (answer.isErr())
        return err(
            answer.error.type === "not_found"
                ? refusal("the file is no scan: the data reader draws a NIfTI file and the folder of a DICOM series")
                : answer.error,
        );
    const { header, arrays } = answer.value;
    const png = pngOf(arrays);
    if (png === undefined) return err(WRONG_ANSWER);
    return ok({ png, told: { slice: { plane, ...header, ...SIDES[plane] } }, leftOut: setOf({ region: view.region !== null, camera: view.camera !== null }) });
}

const CellFactsSchema = z.object({
    cells: z.number(),
    featureParts: z.int().min(0).max(100),
    index: z.string().nullable(),
    maps: answerList(z.object({ name: z.string(), axes: z.object({ x: z.string(), y: z.string() }) })),
    columns: answerList(z.object({ name: z.string(), kind: z.enum(["groups", "values"]), cofactor: z.number().positive().optional() })),
});
type CellFacts = z.infer<typeof CellFactsSchema>;
const CellsHeaderSchema = z.object({ cells: z.number(), shown: z.int().min(0), names: answerList(z.string()).optional() });

type Cell = string | number | null;
/** The columns of the table that the chart draws, by their name. */
type Columns = Map<string, readonly Cell[]>;

/** A column of clusters or of cell types, which says more than a sample or a batch. */
const CELL_GROUPS = ["celltype", "annotation", "cluster", "leiden", "louvain"] as const;
const saysWhatCellsAre = (column: string): boolean => {
    const plain = column.toLowerCase().replaceAll("_", "").replaceAll(" ", "").replaceAll(".", "");
    return CELL_GROUPS.some((word) => plain.includes(word));
};
const SAMPLE = "The picture and the counts in `facts` are of a sample. They are no counts of the file: `measure_rows` gives them.";
const LONG_NAMES = refusal("the names in the file are too long for a picture of this many cells");
/** The name of the one group of a file with no column of groups. */
const ALL_CELLS = "all cells";

const numbersOf = (values: ReaderArray | undefined): (number | null)[] | undefined =>
    values && Array.from(values, (value) => (Number.isFinite(value) ? value : null));

/** The names in the file that the table of one picture can hold. Each answer has a bound, and a view can ask for many columns. */
type TextRoom = { left: number };

async function columnValues(ask: AskFile, name: string, limit: number, room: TextRoom): Promise<Result<Cell[], Failure>> {
    if (room.left < 0) return err(LONG_NAMES);
    const answer = await ask({ kind: "column", column: name, limit }, binaryAnswer(CellsHeaderSchema));
    if (answer.isErr()) return err(answer.error);
    const { header, arrays } = answer.value;
    for (const one of header.names ?? []) room.left -= one.length;
    if (room.left < 0) return err(LONG_NAMES);
    const codes = arrays.get("codes");
    const cells = codes === undefined ? numbersOf(arrays.get("values")) : Array.from(codes, (code) => header.names?.[code] ?? null);
    return cells === undefined ? err(WRONG_ANSWER) : ok(cells);
}

async function geneValues(ask: AskFile, { featureParts }: CellFacts, name: string, limit: number): Promise<Result<Cell[], Failure>> {
    if (featureParts === 0) return err(refusal("a gene of this file is too large to read here"));
    const parts = await allWithConcurrency(
        Array.from({ length: featureParts }, (_, part) => () => ask({ kind: "feature", feature: name, part, limit }, binaryAnswer(CellsHeaderSchema))),
        READS_AT_ONCE,
    );
    const cells: Cell[] = [];
    for (const part of parts) {
        if (part.isErr()) return err(part.error.type === "not_found" ? refusal(`the file has no column and no gene ${quoted(name)}`) : part.error);
        const values = numbersOf(part.value.arrays.get("values"));
        if (values === undefined) return err(WRONG_ANSWER);
        cells.push(...values);
    }
    return ok(cells);
}

/** The columns of the table that hold the places on the map. */
type Axes = { readonly x: string; readonly y: string };

/** The conditions as the chart of a table takes them, with the axes of the map as two columns. A condition that it cannot take refuses the picture, because without it the picture shows other cells. */
function filtersOf({ filters }: ViewOf<"cells">, map: CellFacts["maps"][number], axes: Axes): Result<ViewFilter[], Failure> {
    const taken: ViewFilter[] = [];
    for (const one of filters) {
        if (one.kind === "rows")
            return err(refusal("a filter of single cells has no picture here; `measure_rows` and `look` take conditions of columns and regions"));
        if (one.kind !== "region" || !("map" in one)) {
            taken.push(one);
            continue;
        }
        const { region, exclude } = one;
        if (one.map !== map.name)
            return err(refusal(`the filter is a region of the map ${quoted(one.map)}, and the picture shows ${quoted(map.name)}; look at that map`));
        if (region.kind === "box") {
            const [x, y] = [region.x, region.y].map((side) => ({ from: Math.min(...side), to: Math.max(...side) }));
            if (x !== undefined && y !== undefined)
                taken.push({ kind: "region", region: { kind: "box", x: { column: axes.x, ...x }, y: { column: axes.y, ...y } }, exclude });
        } else if ((region.moreOutlines ?? []).length > 0) return err(refusal("the filter is a region with many outlines, which has no picture here"));
        else {
            const axis = { log: false, zero: null };
            taken.push({
                kind: "region",
                region: { kind: "lasso", x: { column: axes.x, ...axis }, y: { column: axes.y, ...axis }, corners: region.corners },
                exclude,
            });
        }
    }
    return ok(taken);
}

const columnsOfFilter = (filter: ViewFilter): string[] => {
    if (filter.kind === "rows") return [];
    if (filter.kind === "region") return [filter.region.x.column, filter.region.y.column];
    if (filter.kind === "sets") return [filter.element, filter.set];
    return "group" in filter && filter.group !== undefined ? [filter.column, filter.group.column] : [filter.column];
};

async function drawCells(
    view: ViewOf<"cells">,
    path: string,
    ask: AskFile,
    draw: DrawView,
    signal: AbortSignal | undefined,
): Promise<Result<DrawnReaderFile, Failure>> {
    const wanted = view.filters.length * 2 + (view.color?.by === "genes" ? view.color.genes.length : 1);
    // The two axes, the color, and the drawn forms of a cytometer stand beside them.
    const limit = Math.min(DRAWN_CELLS, Math.floor(TABLE_CELL_BUDGET / (wanted + 5)));
    const answered = await ask({ kind: "facts", limit }, ToldFactsSchema);
    if (answered.isErr()) return err(answered.error);
    if (answered.value.viewer !== "cells") return err(refusal("the file has no cells"));
    const parsed = CellFactsSchema.safeParse(answered.value);
    if (!parsed.success) return err(WRONG_ANSWER);
    const facts = parsed.data;
    const { maps, columns: known } = facts;
    const names = maps.map(({ name }) => name);
    const map = view.map === null ? (maps.find(({ name }) => name.toLowerCase().includes("umap")) ?? maps[0]) : maps.find(({ name }) => name === view.map);
    if (map === undefined)
        return err(
            refusal(view.map === null ? "the file has no map of its cells" : `the file has no map ${quoted(view.map)}; its maps are ${namesText(names)}`),
        );
    // A column of the file can have the name of an axis, or of a value that this table makes, with other numbers.
    const taken = new Set([
        ...known.map(({ name }) => name),
        ...(facts.index === null ? [] : [facts.index]),
        ...(view.color?.by === "genes" ? view.color.genes : []),
        // A filter can name a gene too.
        ...view.filters.flatMap((one) => (one.kind === "region" && "map" in one ? [] : columnsOfFilter(one))),
    ]);
    const freeName = (name: string): string => {
        const free = taken.has(name) ? freeName(`${name} (drawn)`) : name;
        taken.add(free);
        return free;
    };
    const places = { x: freeName(map.axes.x), y: freeName(map.axes.y) };
    const filters = filtersOf(view, map, places);
    if (filters.isErr()) return err(filters.error);

    const groups = known.filter(({ kind }) => kind === "groups").map(({ name }) => name);
    const first = groups.find((name) => saysWhatCellsAre(name)) ?? groups[0];
    const color = view.color ?? (first === undefined ? null : { by: "column" as const, column: first });
    if (color?.by === "genes" && color.genes.length > 1 && !color.average)
        return err(refusal("the picture has one gene, or the standardized gene score with `average`; look at each gene on its own"));
    const isColumn = (name: string): boolean => name === facts.index || known.some((column) => column.name === name);
    // A color of genes is never the column of that name.
    const genes = new Map(color?.by === "genes" ? color.genes.map((name) => [isColumn(name) ? freeName(`${name} (gene)`) : name, name]) : []);
    const colorNames = color?.by === "column" ? [color.column] : [...genes.keys()];

    const others = [...new Set([...colorNames, ...filters.value.flatMap(columnsOfFilter)])].filter((name) => name !== places.x && name !== places.y);
    const mapped = await ask({ kind: "map", map: map.name, limit }, binaryAnswer(CellsHeaderSchema));
    if (mapped.isErr()) return err(mapped.error);
    const { header, arrays } = mapped.value;
    const [x, y] = [numbersOf(arrays.get("x")), numbersOf(arrays.get("y"))];
    if (x === undefined || y === undefined) return err(WRONG_ANSWER);
    const table: Columns = new Map([
        [places.x, x],
        [places.y, y],
    ]);
    const room: TextRoom = { left: TABLE_READ_CAP_BYTES };
    const read = await allWithConcurrency(
        others.map((name) => async () => ({
            name,
            values: await (!genes.has(name) && isColumn(name) ? columnValues(ask, name, limit, room) : geneValues(ask, facts, genes.get(name) ?? name, limit)),
        })),
        READS_AT_ONCE,
    );
    for (const { name, values } of read) {
        if (values.isErr()) return err(values.error);
        table.set(name, values.value);
    }
    if ([...table.values()].some((values) => values.length !== header.shown)) return err(WRONG_ANSWER);

    /** The name of the column that draws. A channel of a cytometer draws as an `asinh`, and a filter still reads the values of the file. */
    const drawnName = (name: string, held = name): string => {
        const cofactor = known.find((column) => column.name === name)?.cofactor;
        if (cofactor === undefined) return held;
        const scaled = freeName(`asinh(${name} / ${String(cofactor)})`);
        table.set(
            scaled,
            (table.get(held) ?? []).map((value) => (typeof value === "number" ? Math.asinh(value / cofactor) : null)),
        );
        return scaled;
    };
    const axes = { x: drawnName(map.axes.x, places.x), y: drawnName(map.axes.y, places.y) };
    let colorName = "";
    if (color === null) {
        colorName = freeName(ALL_CELLS);
        table.set(colorName, new Array<Cell>(header.shown).fill(ALL_CELLS));
    } else if (colorNames.length === 1 && colorNames[0] !== undefined) colorName = drawnName(colorNames[0]);
    else {
        colorName = freeName(`score of ${colorNames.join(", ")}`);
        table.set(colorName, geneScoreOf(colorNames.map((name) => table.get(name) ?? [])));
    }
    const isGroups = color === null || (table.get(colorName) ?? []).some((value) => typeof value === "string");

    const called = FileViewSchema.parse({
        kind: "table",
        source: { path },
        chart: { type: "embedding", ...axes, group: isGroups ? colorName : undefined, color: isGroups ? undefined : colorName },
        camera: view.camera,
        filters: filters.value,
        look: { opacity: view.opacity, pointSize: view.pointSize, hiddenGroups: view.hiddenGroups },
    });
    if (called.kind !== "table" || called.chart === null) throw new Error("the map of the cells made no chart");
    const bytes = rowsOf(table, header.shown);
    if (bytes === undefined) return err(LONG_NAMES);
    const file = { path, bytes, format: "json" as const };
    const drawn = await drawFrom({ ...called, chart: called.chart }, undefined, () => Promise.resolve(ok({ table: file, trees: {} })), { draw, signal });
    return drawn
        .map(({ png, facts: found }) => ({
            png,
            told: {
                cells: {
                    map: shortText(map.name),
                    color: shortText(colorName),
                    cellsInFile: header.cells,
                    cellsRead: header.shown,
                    sample: header.shown < header.cells ? SAMPLE : undefined,
                },
                facts: found,
            },
            leftOut: setOf({
                range: view.range !== null,
                split: view.split !== null,
                selection: view.selection !== null,
                labels: view.labels.points.length > 0,
            }),
        }))
        .mapErr(({ reason }) => refusal(reason));
}

/** Standardized gene signature score: z-score each gene across cells, then average across genes. */
function geneScoreOf(columns: readonly (readonly Cell[])[]): Cell[] {
    const count = columns[0]?.length ?? 0;
    const standardized = columns.map((values) => {
        let sum = 0;
        let finite = 0;
        for (const value of values) {
            if (typeof value === "number" && Number.isFinite(value)) {
                sum += value;
                finite += 1;
            }
        }
        if (finite === 0) return values.map(() => null);
        const mean = sum / finite;
        let sq = 0;
        for (const value of values) {
            if (typeof value === "number" && Number.isFinite(value)) sq += (value - mean) ** 2;
        }
        const std = Math.sqrt(sq / finite);
        return values.map((value) => (typeof value === "number" && Number.isFinite(value) ? (std > 0 ? (value - mean) / std : 0) : null));
    });
    return Array.from({ length: count }, (_, at) => {
        let sum = 0;
        let held = 0;
        for (const column of standardized) {
            const value = column[at];
            if (value !== null && value !== undefined) {
                sum += value;
                held += 1;
            }
        }
        return held === 0 ? null : sum / held;
    });
}

/** The columns as the rows of a JSON table, or `undefined` for more bytes than a table can have. The file can give one very long name to each cell, and each row repeats it. */
function rowsOf(columns: Columns, count: number): ArrayBuffer | undefined {
    const rows: string[] = [];
    let size = 2;
    for (let at = 0; at < count; at += 1) {
        const row = JSON.stringify(Object.fromEntries([...columns].map(([name, values]) => [name, values[at] ?? null])));
        size += Buffer.byteLength(row) + 1;
        if (size > TABLE_READ_CAP_BYTES) return undefined;
        rows.push(row);
    }
    return ownBuffer(new TextEncoder().encode(`[${rows.join(",")}]`));
}
