/**
 * The regions of a file: the rows of `cortex_file_regions`. A region hangs on a project and on the key that the host
 * gives for its file, thus a rename of the file changes no row. No row has a foreign key, thus a region stays when an
 * index root goes.
 *
 * Order of the locks: a new region, and a change to a place of a table, take the advisory lock of the project and key,
 * then write the one row. A rename and a change to a place of another kind lock only the row. No statement holds two
 * rows, and no cleanup or removal deletes a region.
 */

import { randomUUID } from "node:crypto";

import { err, errAsync, ok, okAsync, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import {
    DrawnRegionSchema,
    FileRegionSchema,
    MAX_FILE_REGIONS,
    MAX_TABLE_REGION_BYTES,
    UpdateFileRegionSchema,
    type DrawnRegion,
    type FileRegion,
    type UpdateFileRegion,
} from "../contracts/file-regions.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import { isUuid } from "../lib/uuid.js";
import type { Querier } from "./db.js";

/** A file in a project, by the key that the host gives for it. */
export type RegionFile = { readonly projectId: string; readonly fileKey: string };

export type NewRegionWrite = {
    /** A UUID. A caller that can run again gives it, thus the second run writes no second region. */
    readonly id?: string;
    readonly author: string | null;
    readonly byAgent: boolean;
    readonly region: DrawnRegion;
};

export type MakeRegionError = DbError | { readonly type: "region_limit_reached" } | { readonly type: "region_size_limit_reached" };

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
    return isUuid(regionId);
}

/** A value goes to the database only when its schema admits it, because one bad row makes each later list of the file throw. */
function admit<T>(schema: z.ZodType<T>, value: unknown, op: string, constraint: string): Result<T, DbError> {
    const parsed = schema.safeParse(value);
    return parsed.success ? ok(parsed.data) : err({ type: "constraint_violation", op, constraint, cause: parsed.error });
}

/** The regions of one file, the oldest first. The id breaks a tie of the time. */
export function listFileRegions(q: Querier, file: RegionFile): ResultAsync<FileRegion[], DbError> {
    return tryQuery("fileRegions.list", async () => {
        const { rows } = await q.query<RegionRow>({
            text: `SELECT ${COLUMNS} FROM cortex_file_regions
                   WHERE file_key = $1 AND project_id = $2
                   ORDER BY created_at, id`,
            values: [file.fileKey, file.projectId],
        });
        return rows.map(toRegion);
    });
}

/**
 * One statement: give the row that holds the id, else write the region when the file has less than the count limit and,
 * for a place of a table, when the places of its tables stay in the size limit. An answer with no id is a limit. The
 * caller holds the lock of the key, thus the count and the sum see each earlier region.
 */
const MAKE_REGION = `WITH held AS (
        SELECT ${COLUMNS}, (project_id = $2 AND file_key = $3) AS same_file
        FROM cortex_file_regions WHERE id = $1
    ), used AS (
        SELECT count(*) AS regions, COALESCE(sum(octet_length(place::text)) FILTER (WHERE place ->> 'kind' = 'table'), 0) AS table_bytes
        FROM cortex_file_regions WHERE file_key = $3 AND project_id = $2
    ), added AS (
        INSERT INTO cortex_file_regions (id, project_id, file_key, name, version_tag, place, author, by_agent)
        SELECT $1::uuid, $2, $3, $4, $5, $6::jsonb, $7, $8::boolean
        FROM used
        WHERE NOT EXISTS (SELECT FROM held)
          AND used.regions < $9::int
          AND ($6::jsonb ->> 'kind' <> 'table' OR used.table_bytes + octet_length($6::jsonb::text) <= $10::int)
        RETURNING ${COLUMNS}, true AS same_file
    )
    SELECT used.regions >= $9::int AS count_reached, r.*
    FROM used LEFT JOIN (SELECT * FROM held UNION ALL SELECT * FROM added) AS r ON true`;

type MadeRow = { count_reached: boolean } & ((RegionRow & { same_file: boolean }) | { id: null });

function insertRegion(client: TransactionQuerier, file: RegionFile, write: NewRegionWrite): ResultAsync<FileRegion, MakeRegionError> {
    const { region } = write;
    return tryMutation("fileRegions.make", async () => {
        const { rows } = await client.query<MadeRow>({
            text: MAKE_REGION,
            values: [
                write.id ?? randomUUID(),
                file.projectId,
                file.fileKey,
                region.name,
                region.versionTag,
                JSON.stringify(region.place),
                write.author,
                write.byAgent,
                MAX_FILE_REGIONS,
                MAX_TABLE_REGION_BYTES,
            ],
        });
        const row = rows[0];
        // `used` is one row of an aggregate under a left join, thus the statement always gives a row.
        if (row === undefined) throw new Error("the statement of a new region gave no row");
        if (row.id === null) return row.count_reached ? ("region_limit_reached" as const) : ("region_size_limit_reached" as const);
        return { sameFile: row.same_file, region: toRegion(row) };
    }).andThen((made) => {
        if (typeof made === "string") return errAsync<FileRegion, MakeRegionError>({ type: made });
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
 * Make each write of one key wait for the earlier one, until the commit. Under READ COMMITTED, the separate statement
 * for the count and the sum sees rows that committed while the lock waited.
 */
function lockKey(client: TransactionQuerier, file: RegionFile): ResultAsync<void, DbError> {
    return tryQuery("fileRegions.lock", async () => {
        await client.query({
            text: "SELECT pg_advisory_xact_lock($1, hashtext($2))",
            values: [REGION_LOCK_SPACE, JSON.stringify([file.projectId, file.fileKey])],
        });
    });
}

/** Make a region of a file, or give the region that already has the id of the write. */
export function makeFileRegion(pool: Connectable, file: RegionFile, write: NewRegionWrite): ResultAsync<FileRegion, MakeRegionError> {
    const region = admit(DrawnRegionSchema, write.region, "fileRegions.make", "DrawnRegionSchema");
    if (region.isErr()) return errAsync(region.error);
    return withTransaction<FileRegion, MakeRegionError>(pool, "fileRegions.make", (client) =>
        tryQuery("fileRegions.make", () => client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED"))
            .andThen(() => lockKey(client, file))
            .andThen(() => insertRegion(client, file, { ...write, region: region.value })),
    );
}

/** Why the statement of a change writes nothing, the first one that is true. */
type Refusal = "stale_revision" | "region_kind_fixed" | "region_size_limit_reached";

/** A stale change names an older time than the region has, and `region` is the region as it is. The kind of a place cannot change. */
export type UpdateRegionError =
    | DbError
    | { readonly type: "stale_revision"; readonly region: FileRegion }
    | { readonly type: Exclude<Refusal, "stale_revision"> };

/** Take the lock of the key of a region. Give false when the lookup sees no region of the project. */
function lockKeyOfRegion(client: TransactionQuerier, projectId: string, regionId: string): ResultAsync<boolean, DbError> {
    return tryQuery("fileRegions.keyOfRegion", async () => {
        const { rows } = await client.query<{ file_key: string }>({
            text: "SELECT file_key FROM cortex_file_regions WHERE id = $1 AND project_id = $2",
            values: [regionId, projectId],
        });
        return rows[0]?.file_key;
    }).andThen((fileKey) => (fileKey === undefined ? okAsync(false) : lockKey(client, { projectId, fileKey }).map(() => true)));
}

/**
 * No row in the answer is a region that is gone. A refused change gives its reason with the row that `held` locked, which
 * can be newer than the snapshot of the statement. Only a place of a table that gets larger reads the other regions, thus
 * a file over the limit still takes a smaller one.
 *
 * A read cuts `updated_at` to milliseconds, thus `$7` names each time of its millisecond. The range does not depend on the
 * time zone of the session. A change adds at least 1 ms, thus two versions never read the same, also when the clock goes back.
 */
const UPDATE_REGION = `WITH held AS (
        SELECT ${COLUMNS}, project_id, file_key FROM cortex_file_regions WHERE id = $1 AND project_id = $2 FOR UPDATE
    ), judged AS (
        SELECT ${COLUMNS},
            CASE
                WHEN h.updated_at < $7::timestamptz OR h.updated_at >= $7::timestamptz + interval '1 millisecond' THEN 'stale_revision'
                WHEN h.place ->> 'kind' <> $4::jsonb ->> 'kind' THEN 'region_kind_fixed'
                WHEN $4::jsonb ->> 'kind' = 'table' AND octet_length($4::jsonb::text) > octet_length(h.place::text)
                    AND octet_length($4::jsonb::text) + (
                        SELECT COALESCE(sum(octet_length(o.place::text)), 0) FROM cortex_file_regions o
                        WHERE o.file_key = h.file_key AND o.project_id = h.project_id AND o.id <> h.id AND o.place ->> 'kind' = 'table'
                    ) > $5::int THEN 'region_size_limit_reached'
            END AS refusal
        FROM held h
    ), changed AS (
        UPDATE cortex_file_regions r SET name = COALESCE($3, r.name), place = COALESCE($4::jsonb, r.place),
            version_tag = CASE WHEN $4::jsonb IS NULL THEN r.version_tag ELSE $6::text END,
            updated_at = GREATEST(clock_timestamp(), r.updated_at + interval '1 millisecond')
        FROM judged j
        WHERE r.id = j.id AND j.refusal IS NULL
        RETURNING r.*
    )
    SELECT refusal, ${COLUMNS} FROM judged WHERE refusal IS NOT NULL
    UNION ALL
    SELECT NULL, ${COLUMNS} FROM changed`;

type ChangedRow = RegionRow & { refusal: Refusal | null };

/** Give the region with its new name, its new place, or both, or `null` when the project has no region of the id. */
export function updateFileRegion(
    pool: Connectable,
    { projectId, regionId, updatedAt, name, place, versionTag }: { readonly projectId: string; readonly regionId: string } & Readonly<UpdateFileRegion>,
): ResultAsync<FileRegion | null, UpdateRegionError> {
    const change = admit(UpdateFileRegionSchema, { updatedAt, name, place, versionTag }, "fileRegions.update", "UpdateFileRegionSchema");
    if (change.isErr()) return errAsync(change.error);
    if (!isRegionId(regionId)) return okAsync(null);
    const next = change.value;
    return withTransaction<FileRegion | null, UpdateRegionError>(pool, "fileRegions.update", (client) =>
        tryQuery("fileRegions.update", () => client.query("SET TRANSACTION ISOLATION LEVEL READ COMMITTED"))
            .andThen(() => (next.place?.kind === "table" ? lockKeyOfRegion(client, projectId, regionId) : okAsync(true)))
            .andThen((canUpdate) => {
                if (!canUpdate) return okAsync(null);
                return tryMutation("fileRegions.update", async () => {
                    const { rows } = await client.query<ChangedRow>({
                        text: UPDATE_REGION,
                        values: [
                            regionId,
                            projectId,
                            next.name ?? null,
                            next.place === undefined ? null : JSON.stringify(next.place),
                            MAX_TABLE_REGION_BYTES,
                            next.versionTag ?? null,
                            next.updatedAt,
                        ],
                    });
                    const row = rows[0];
                    return row === undefined ? null : { refusal: row.refusal, region: toRegion(row) };
                });
            })
            .andThen((answer): Result<FileRegion | null, UpdateRegionError> => {
                if (answer === null) return ok(null);
                const { refusal, region } = answer;
                if (refusal === null) return ok(region);
                return err(refusal === "stale_revision" ? { type: refusal, region } : { type: refusal });
            }),
    );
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
