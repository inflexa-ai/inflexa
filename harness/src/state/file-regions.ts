/**
 * The regions of a file: the rows of `cortex_file_regions`. A region hangs on a project and on the key that the host
 * gives for its file, thus a rename of the file changes no row. No row has a foreign key, thus a region stays when an
 * index root goes.
 */

import { randomUUID } from "node:crypto";

import { err, errAsync, ok, okAsync, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import {
    DrawnRegionSchema,
    FileRegionSchema,
    MAX_FILE_REGIONS,
    UpdateFileRegionSchema,
    type DrawnRegion,
    type FileRegion,
    type UpdateFileRegion,
} from "../contracts/file-regions.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "./db.js";

/** A file in a project. `previousKey` is the key of the file before a move for which the host made a new key. */
export type RegionFile = { readonly projectId: string; readonly fileKey: string; readonly previousKey: string | null };

export type NewRegionWrite = {
    /** A UUID. A caller that can run again gives it, thus the second run writes no second region. */
    readonly id?: string;
    readonly author: string | null;
    readonly byAgent: boolean;
    readonly region: DrawnRegion;
};

export type MakeRegionError = DbError | { readonly type: "region_limit_reached" };

const COLUMNS = "id, name, version_tag, place, author, by_agent, created_at, updated_at";

/** The first key of the advisory lock of the regions of one key of a file. */
const REGION_LOCK_SPACE = 5_220_932;

type RegionRow = {
    id: string;
    name: string;
    version_tag: string | null;
    place: unknown;
    author: string | null;
    by_agent: boolean;
    created_at: Date;
    updated_at: Date;
};

function toRegion(row: RegionRow): FileRegion {
    return FileRegionSchema.parse({
        id: row.id,
        name: row.name,
        versionTag: row.version_tag,
        place: row.place,
        author: row.author,
        byAgent: row.by_agent,
        createdAt: row.created_at.toISOString(),
        updatedAt: row.updated_at.toISOString(),
    });
}

/** An ID that is no UUID names no region, and the database refuses it as a value of the column. */
function isRegionId(regionId: string): boolean {
    return z.guid().safeParse(regionId).success;
}

/** A value goes to the database only when its schema admits it, because one bad row makes each later list of the file throw. */
function admit<T>(schema: z.ZodType<T>, value: unknown, op: string, constraint: string): Result<T, DbError> {
    const parsed = schema.safeParse(value);
    return parsed.success ? ok(parsed.data) : err({ type: "constraint_violation", op, constraint, cause: parsed.error });
}

/** The keys under which the file can have regions. */
function keysOf({ fileKey, previousKey }: RegionFile): string[] {
    return previousKey === null || previousKey === fileKey ? [fileKey] : [fileKey, previousKey];
}

/** The regions of one file, the oldest first. The id breaks a tie of the time. */
export function listFileRegions(q: Querier, file: RegionFile): ResultAsync<FileRegion[], DbError> {
    return tryQuery("fileRegions.list", async () => {
        const { rows } = await q.query<RegionRow>({
            text: `SELECT ${COLUMNS} FROM cortex_file_regions
                   WHERE file_key = ANY($1::text[]) AND project_id = $2
                   ORDER BY created_at, id`,
            values: [keysOf(file), file.projectId],
        });
        return rows.map(toRegion);
    });
}

/**
 * One statement: give the row that holds the id, else write the region when the file has less than the limit. No row
 * in the answer is the limit. The caller holds the locks of the keys, thus the count sees each earlier region.
 */
const MAKE_REGION = `WITH held AS (
        SELECT ${COLUMNS}, (project_id = $2 AND file_key = ANY($3::text[])) AS same_file
        FROM cortex_file_regions WHERE id = $1
    ), added AS (
        INSERT INTO cortex_file_regions (id, project_id, file_key, name, version_tag, place, author, by_agent)
        SELECT $1::uuid, $2, $4, $5, $6, $7::jsonb, $8, $9::boolean
        WHERE NOT EXISTS (SELECT FROM held)
          AND (SELECT count(*) FROM cortex_file_regions WHERE file_key = ANY($3::text[]) AND project_id = $2) < $10::int
        RETURNING ${COLUMNS}, true AS same_file
    )
    SELECT * FROM held UNION ALL SELECT * FROM added`;

function insertRegion(client: TransactionQuerier, file: RegionFile, write: NewRegionWrite): ResultAsync<FileRegion, MakeRegionError> {
    const { region } = write;
    return tryMutation("fileRegions.make", async () => {
        const { rows } = await client.query<RegionRow & { same_file: boolean }>({
            text: MAKE_REGION,
            values: [
                write.id ?? randomUUID(),
                file.projectId,
                keysOf(file),
                file.fileKey,
                region.name,
                region.versionTag,
                JSON.stringify(region.place),
                write.author,
                write.byAgent,
                MAX_FILE_REGIONS,
            ],
        });
        const row = rows[0];
        return row === undefined ? undefined : { sameFile: row.same_file, region: toRegion(row) };
    }).andThen((made) => {
        if (made === undefined) return errAsync<FileRegion, MakeRegionError>({ type: "region_limit_reached" });
        if (made.sameFile) return okAsync<FileRegion, MakeRegionError>(made.region);
        return errAsync<FileRegion, MakeRegionError>({
            type: "constraint_violation",
            op: "fileRegions.make",
            constraint: "cortex_file_regions_pkey",
            cause: new Error("the id belongs to a region of another file"),
        });
    });
}

/**
 * Make each write that shares a key wait for the earlier one, until the commit. It is a statement before the count,
 * because a statement does not see a row that commits while it waits. The locks are taken in one order, thus two writes
 * cannot each hold the lock that the other wants.
 *
 * A writer that does not know the previous key of a file does not count its regions. Thus a file can get more than the
 * limit from a drawing between a move and the look that follows it.
 */
function lockKeys(client: TransactionQuerier, file: RegionFile): ResultAsync<void, DbError> {
    return tryQuery("fileRegions.lock", async () => {
        await client.query({
            text: `SELECT pg_advisory_xact_lock($1, k.key)
                   FROM (SELECT DISTINCT hashtext(f.name) AS key FROM unnest($2::text[]) AS f(name) ORDER BY key) AS k`,
            values: [REGION_LOCK_SPACE, keysOf(file).map((key) => JSON.stringify([file.projectId, key]))],
        });
    });
}

/** Make a region of a file, or give the region that already has the id of the write. */
export function makeFileRegion(pool: Connectable, file: RegionFile, write: NewRegionWrite): ResultAsync<FileRegion, MakeRegionError> {
    const region = admit(DrawnRegionSchema, write.region, "fileRegions.make", "DrawnRegionSchema");
    if (region.isErr()) return errAsync(region.error);
    return withTransaction<FileRegion, MakeRegionError>(pool, "fileRegions.make", (client) =>
        lockKeys(client, file).andThen(() => insertRegion(client, file, { ...write, region: region.value })),
    );
}

/** The kind of a place cannot change. */
export type UpdateRegionError = DbError | { readonly type: "region_kind_fixed" };

/** No row in the answer is a region that is gone, and a row with no id is a place of another kind. */
const UPDATE_REGION = `WITH held AS (
        SELECT id FROM cortex_file_regions WHERE id = $1 AND project_id = $2 FOR UPDATE
    ), changed AS (
        UPDATE cortex_file_regions r SET name = COALESCE($3, r.name), place = COALESCE($4::jsonb, r.place), updated_at = clock_timestamp()
        FROM held
        WHERE r.id = held.id AND ($4::jsonb IS NULL OR r.place ->> 'kind' = $4::jsonb ->> 'kind')
        RETURNING r.*
    )
    SELECT ${COLUMNS.split(", ")
        .map((column) => `c.${column}`)
        .join(", ")} FROM held LEFT JOIN changed c ON true`;

/** Give the region with its new name, its new place, or both, or `null` when the project has no region of the id. */
export function updateFileRegion(
    q: Querier,
    { projectId, regionId, name, place }: { readonly projectId: string; readonly regionId: string } & Readonly<UpdateFileRegion>,
): ResultAsync<FileRegion | null, UpdateRegionError> {
    const change = admit(UpdateFileRegionSchema, { name, place }, "fileRegions.update", "UpdateFileRegionSchema");
    if (change.isErr()) return errAsync(change.error);
    if (!isRegionId(regionId)) return okAsync(null);
    return tryMutation("fileRegions.update", async () => {
        const { rows } = await q.query<RegionRow | { id: null }>({
            text: UPDATE_REGION,
            values: [regionId, projectId, change.value.name ?? null, change.value.place === undefined ? null : JSON.stringify(change.value.place)],
        });
        const row = rows[0];
        if (row === undefined) return null;
        return row.id === null ? "region_kind_fixed" : toRegion(row);
    }).andThen((region): Result<FileRegion | null, UpdateRegionError> => (region === "region_kind_fixed" ? err({ type: region }) : ok(region)));
}

export function deleteFileRegion(q: Querier, region: { readonly projectId: string; readonly regionId: string }): ResultAsync<void, DbError> {
    if (!isRegionId(region.regionId)) return okAsync(undefined);
    return tryMutation("fileRegions.delete", async () => {
        await q.query({ text: "DELETE FROM cortex_file_regions WHERE id = $1 AND project_id = $2", values: [region.regionId, region.projectId] });
    });
}

export function deleteFileRegionsOfProject(q: Querier, projectId: string): ResultAsync<void, DbError> {
    return tryMutation("fileRegions.deleteOfProject", async () => {
        await q.query({ text: "DELETE FROM cortex_file_regions WHERE project_id = $1", values: [projectId] });
    });
}
