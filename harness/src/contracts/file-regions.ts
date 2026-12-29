/**
 * A region: a named shape that a person, or an agent for a person, drew on a file. It serves an image, a volume, a
 * map of cells, and a table with its charts. The routes of each host and the apps take these schemas, thus each host gives the same bodies.
 *
 * Browser-safe: imports only `zod` and the modules beside it.
 */

import { z } from "zod";

import { slicesOf } from "./dataset-slices.js";
import { boxRule, column, lassoRule, valuesRule } from "./row-rules.js";

export { slicesOf } from "./dataset-slices.js";

/** The regions of one file in one project. */
export const MAX_FILE_REGIONS = 200;
export const MIN_REGION_CORNERS = 3;
export const MAX_REGION_CORNERS = 64;
/** The names of one region of a table, and the characters of all its names together. */
export const MAX_REGION_NAMES = 1_000;
export const MAX_REGION_NAME_CHARS = 65_536;
/** The bytes of the places of all regions on the table of one file, because one read gives them all. */
export const MAX_TABLE_REGION_BYTES = 1024 * 1024;

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- no builtin tests a set of code points: the control characters, the separators of lines, and the marks of a text direction, which can show a name as another one. With `u`, `Cs` is only an unpaired surrogate.
const REFUSED = /[\p{Cc}\p{Cs}\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff]/u;

/** Text of 1 to `most` code points with no control character and no mark of a text direction. The database cannot hold an unpaired surrogate. */
const text = (most: number): z.ZodString =>
    z.string().refine((value) => value !== "" && value.length <= 2 * most && Array.from(value).length <= most && !REFUSED.test(value), {
        message: `1 to ${String(most)} characters, and no control character`,
    });

export const RegionPairSchema = z.tuple([z.number(), z.number()]);
/** x, y, and z in mm of the patient in RAS: x to the right, y to the front, z to the head. */
export const RegionPointSchema = z.tuple([z.number(), z.number(), z.number()]);
export type RegionPair = z.infer<typeof RegionPairSchema>;
export type RegionPoint = z.infer<typeof RegionPointSchema>;

function isOpen(corners: readonly (readonly number[])[]): boolean {
    const [first, last] = [corners[0], corners.at(-1)];
    return first === undefined || last === undefined || first.some((value, axis) => value !== last[axis]);
}

/** The shape closes itself, thus the last corner is not the first one again. */
const cornersOf = <Corner extends z.ZodType<readonly number[]>>(corner: Corner): z.ZodArray<Corner> =>
    z.array(corner).min(MIN_REGION_CORNERS).max(MAX_REGION_CORNERS).refine(isOpen, { message: "the last corner is not the first one again" });

/** The first and the last layer, both in it. Null is all layers. */
const layers = z
    .tuple([z.int().min(0), z.int().min(0)])
    .refine(([first, last]) => first <= last, { message: "the first layer is not after the last one" })
    .nullable();

export const VOLUME_PLANES = ["axial", "coronal", "sagittal"] as const;

const namesRule = valuesRule(MAX_REGION_NAMES).refine(({ values }) => values.reduce((sum, value) => sum + value.length, 0) <= MAX_REGION_NAME_CHARS, {
    message: `at most ${String(MAX_REGION_NAME_CHARS)} characters of names`,
    path: ["values"],
});

// oxlint-disable-next-line eslint-js/no-restricted-syntax -- with `u`, `Cs` is only an unpaired surrogate, and the target of the library has no `isWellFormed`.
const UNPAIRED = /\p{Cs}/u;

/** A column and a value of a table are data, thus each character is good that the database can hold. */
const isStorable = (text: string | null | undefined): boolean => typeof text !== "string" || !(text.includes("\u0000") || UNPAIRED.test(text));

function textsOfRule(rule: z.infer<typeof tableRule>): (string | null | undefined)[] {
    if (rule.kind === "box" || rule.kind === "lasso") return [rule.x.column, rule.y.column];
    return [rule.column, rule.group?.column, rule.group?.value, ...rule.values];
}

const tableRule = z.discriminatedUnion("kind", [boxRule, lassoRule, namesRule]);

/**
 * Rows of a table by what they are, thus the region holds in each chart of the table and in a new version of the file. It
 * names no row by its number. `nameColumn` names the rows for a reader. `sheet` is null for a file that has no sheets.
 */
const tablePlace = z
    .strictObject({
        kind: z.literal("table"),
        sheet: column().nullable(),
        nameColumn: column().nullable(),
        rule: tableRule,
    })
    .refine(({ sheet, nameColumn, rule }) => [sheet, nameColumn, ...textsOfRule(rule)].every(isStorable), {
        message: "no NUL character and no unpaired surrogate",
    });
export type TableRegionPlace = z.infer<typeof tablePlace>;

/** Where a region is. The unit of the corners belongs to the kind. */
export const RegionPlaceSchema = z.discriminatedUnion("kind", [
    /** The corners are pixels of the full image. `image` is the name of the image in the file, or null for its first image. */
    z.strictObject({ kind: z.literal("image"), image: text(200).nullable(), layers, corners: cornersOf(RegionPairSchema) }),
    /**
     * The corners are on one slice, which can be at an angle to the patient. `through` is a point on the last slice, or
     * null for one slice. `plane` is the plane of the viewer.
     */
    z.strictObject({ kind: z.literal("volume"), plane: z.enum(VOLUME_PLANES), corners: cornersOf(RegionPointSchema), through: RegionPointSchema.nullable() }),
    /** The corners are coordinates of the map. */
    z.strictObject({ kind: z.literal("cells"), map: text(200), corners: cornersOf(RegionPairSchema) }),
    tablePlace,
]);
export type RegionPlace = z.infer<typeof RegionPlaceSchema>;

export const RegionNameSchema = text(100);

/** The version of the file, compared for equality only, or null when the caller has none. */
const versionTag = text(200).nullable();

/** What a person or an agent draws. */
export const DrawnRegionSchema = z.strictObject({ name: RegionNameSchema, versionTag, place: RegionPlaceSchema });
export type DrawnRegion = z.infer<typeof DrawnRegionSchema>;

/** The body of a new region. `path` is the path that the host gave to the app. */
export const NewFileRegionSchema = z.strictObject({ path: z.string().min(1), ...DrawnRegionSchema.shape });
export type NewFileRegion = z.infer<typeof NewFileRegionSchema>;

const RELOAD = "Reload the page";

/** The exact form of a time that a read gives. Another form can name a time between two milliseconds, and PostgreSQL has no year 0. */
const readTime = z.iso.datetime({ precision: 3, error: RELOAD }).refine((time) => !time.startsWith("0000"), { error: RELOAD });

/**
 * The body of a change of a region: its name, its place, or both. The kind of the place cannot change. A new place comes
 * with the version of the file that it was drawn on, because the version of the old place is not true for it. `updatedAt`
 * is the text of the region that the person had open, thus a change of another person in between refuses this one.
 */
export const UpdateFileRegionSchema = z
    .strictObject({
        updatedAt: readTime,
        name: RegionNameSchema.optional(),
        place: RegionPlaceSchema.optional(),
        versionTag: versionTag.optional(),
    })
    .refine(({ name, place }) => name !== undefined || place !== undefined, { message: "a name, a place, or both" })
    .refine(({ place, versionTag }) => (place === undefined) === (versionTag === undefined), {
        message: "with a place, and only with it: the version of the file, or null",
        path: ["versionTag"],
    });
export type UpdateFileRegion = z.infer<typeof UpdateFileRegionSchema>;

/** The message for a person when a refused change has no correct `updatedAt`, else `undefined`. Only a page that is older than its host sends none. */
export function reloadMessageOf(error: z.ZodError): string | undefined {
    return error.issues.find(({ path }) => path[0] === "updatedAt")?.message;
}

/** A place of a kind that a newer version stored. `stored` is that kind. One such region must not hide the other ones of its file. */
const unknownPlace = z.strictObject({ kind: z.literal("unknown"), stored: z.string() });
const anyPlace = z.union([
    RegionPlaceSchema,
    unknownPlace,
    z.looseObject({ kind: z.string() }).transform(({ kind }): z.infer<typeof unknownPlace> => ({ kind: "unknown", stored: kind })),
]);

/** A region as each host gives it. An app can be older than its host, thus a member that it does not know is no fault. */
export const FileRegionSchema = z.object({
    id: z.string(),
    ...DrawnRegionSchema.shape,
    place: anyPlace,
    /** The ID of the person who drew it, or for whom an agent did. */
    author: z.string().nullable(),
    byAgent: z.boolean(),
    /** ISO 8601. */
    createdAt: z.string(),
    updatedAt: z.string(),
});
export type FileRegion = z.infer<typeof FileRegionSchema>;

/** The answer to a read of the regions of a file, the oldest first. */
export const FileRegionsSchema = z.object({ regions: z.array(FileRegionSchema) });
export type FileRegions = z.infer<typeof FileRegionsSchema>;

export const ZARR_FILES = ["zarr.json", ".zgroup", ".zattrs", ".zarray"];

/**
 * The one file that holds the regions of a dataset of many files, from the names of the files directly in its folder:
 * the metadata of a Zarr store, else the slice with the smallest name by code unit.
 */
export function datasetFileOf(names: readonly string[]): string | undefined {
    const held = new Set(names);
    const metadata = ZARR_FILES.find((name) => held.has(name));
    if (metadata !== undefined) return metadata;
    return slicesOf(names.map((path) => ({ path })))
        .map(({ path }) => path)
        .reduce<string | undefined>((least, name) => (least === undefined || name < least ? name : least), undefined);
}
