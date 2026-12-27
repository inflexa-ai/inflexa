/**
 * A region: a named shape that a person, or an agent for a person, drew on a file. It serves an image, a volume, and a
 * map of cells. The routes of each host and the apps take these schemas, thus each host gives the same bodies.
 *
 * Browser-safe: imports only `zod` and the modules beside it.
 */

import { z } from "zod";

import { slicesOf } from "./dataset-slices.js";

export { slicesOf } from "./dataset-slices.js";

/** The regions of one file in one project. */
export const MAX_FILE_REGIONS = 200;
export const MIN_REGION_CORNERS = 3;
export const MAX_REGION_CORNERS = 64;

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
]);
export type RegionPlace = z.infer<typeof RegionPlaceSchema>;

export const RegionNameSchema = text(100);

/** What a person or an agent draws. `versionTag` is the version of the file, compared for equality only, or null when the caller has none. */
export const DrawnRegionSchema = z.strictObject({ name: RegionNameSchema, versionTag: text(200).nullable(), place: RegionPlaceSchema });
export type DrawnRegion = z.infer<typeof DrawnRegionSchema>;

/** The body of a new region. `path` is the path that the host gave to the app. */
export const NewFileRegionSchema = z.strictObject({ path: z.string().min(1), ...DrawnRegionSchema.shape });
export type NewFileRegion = z.infer<typeof NewFileRegionSchema>;

/** The body of a change of a region: its name, its place, or both. The kind of the place cannot change. */
export const UpdateFileRegionSchema = z
    .strictObject({ name: RegionNameSchema.optional(), place: RegionPlaceSchema.optional() })
    .refine(({ name, place }) => name !== undefined || place !== undefined, { message: "a name, a place, or both" });
export type UpdateFileRegion = z.infer<typeof UpdateFileRegionSchema>;

/** A region as each host gives it. An app can be older than its host, thus a member that it does not know is no fault. */
export const FileRegionSchema = z.object({
    id: z.string(),
    ...DrawnRegionSchema.shape,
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
