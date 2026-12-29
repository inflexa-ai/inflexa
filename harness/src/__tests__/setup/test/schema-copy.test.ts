/** The copy of the migrated schema against a schema that the migrations made. */

import { afterEach, expect, it, setDefaultTimeout } from "bun:test";
import type { Pool } from "pg";

import { withMigratedSchema, withSchemaBesideEngine, type TestSchema } from "../postgres.js";
import { readSchemaCopy } from "../schema-copy.js";

setDefaultTimeout(60_000);

const schemas: TestSchema[] = [];
const keep = async (schema: Promise<TestSchema>): Promise<Pool> => {
    schemas.push(await schema);
    return (await schema).pool;
};

afterEach(async () => {
    for (const schema of schemas.splice(0)) await schema.drop();
});

/**
 * Each fact of the catalog that a statement of the harness can meet, with no name of the schema in it. Postgres 18 stamps
 * each column with a `pg_attver` of its own at the DDL, thus the options leave it out.
 */
const CATALOG = {
    relations: `SELECT relname, relkind::text, relpersistence::text, reloptions FROM pg_class WHERE relnamespace = current_schema()::regnamespace ORDER BY relname`,
    columns: `SELECT c.relname, a.attname, row_number() OVER (PARTITION BY c.oid ORDER BY a.attnum)::int AS position, format_type(a.atttypid, a.atttypmod) AS type, a.attnotnull,
                     a.attcollation::regcollation::text AS collation, a.attidentity::text, a.attgenerated::text, a.attstorage::text, a.attcompression::text,
                     ARRAY(SELECT o FROM unnest(a.attoptions) AS o WHERE o NOT LIKE 'pg_attver=%') AS options,
                     a.attstattarget, pg_get_expr(d.adbin, d.adrelid) AS default_value
                FROM pg_attribute a JOIN pg_class c ON c.oid = a.attrelid LEFT JOIN pg_attrdef d ON d.adrelid = c.oid AND d.adnum = a.attnum
               WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped ORDER BY c.relname, a.attnum`,
    constraints: `SELECT conrelid::regclass::text AS relation, conname, contype::text, convalidated, pg_get_constraintdef(oid) AS definition
                    FROM pg_constraint WHERE connamespace = current_schema()::regnamespace ORDER BY relation, conname`,
    indexes: `SELECT pg_get_indexdef(i.indexrelid, 0, true) AS definition, i.indisprimary, i.indisunique, i.indisvalid, i.indisreplident, i.indisclustered
                FROM pg_index i JOIN pg_class c ON c.oid = i.indrelid WHERE c.relnamespace = current_schema()::regnamespace ORDER BY definition`,
    sequences: `SELECT c.relname, format_type(s.seqtypid, NULL) AS type, s.seqstart::text, s.seqincrement::text, s.seqmax::text, s.seqmin::text, s.seqcache::text, s.seqcycle,
                       pg_sequence_last_value(c.oid)::text AS last_value, d.deptype::text, d.refobjid::regclass::text AS owner, a.attname AS owner_column
                  FROM pg_sequence s JOIN pg_class c ON c.oid = s.seqrelid
                  LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
                  LEFT JOIN pg_attribute a ON a.attrelid = d.refobjid AND a.attnum = d.refobjsubid
                 WHERE c.relnamespace = current_schema()::regnamespace ORDER BY c.relname`,
    index_order: `SELECT i.indrelid::regclass::text AS relation, array_agg(c.relname::text ORDER BY i.indexrelid) AS names
                    FROM pg_index i JOIN pg_class c ON c.oid = i.indexrelid WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'i' GROUP BY 1 ORDER BY 1`,
    foreign_key_order: `SELECT array_agg(conrelid::regclass::text || '.' || conname ORDER BY oid) AS names
                          FROM pg_constraint WHERE connamespace = current_schema()::regnamespace AND contype = 'f'`,
} as const;

async function catalogOf(pool: Pool): Promise<Record<string, unknown[]>> {
    const facts: Record<string, unknown[]> = {};
    for (const [name, query] of Object.entries(CATALOG)) facts[name] = (await pool.query<Record<string, unknown>>(query)).rows;
    return facts;
}

/** The rows of each table that has one. The migrator records the time of each migration, thus its times differ. */
async function rowsOf(pool: Pool): Promise<Record<string, unknown[]>> {
    const { rows: tables } = await pool.query<{ name: string }>(
        "SELECT relname AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' ORDER BY relname",
    );
    const stored: Record<string, unknown[]> = {};
    for (const { name } of tables) {
        const { rows } = await pool.query<Record<string, unknown>>(`SELECT * FROM "${name}" ORDER BY 1`);
        if (rows.length > 0) stored[name] = name === "cortex_migration" ? rows.map((row) => row.name) : rows;
    }
    return stored;
}

it("a copy has the same catalog and the same rows as a schema that the migrations made", async () => {
    // The first schema of a file is the one that its database brings, and only the next ones are copies.
    await keep(withSchemaBesideEngine("cloned"));
    // The copy comes first, thus the migrations always run beside a full schema. A migration that looks at the objects of
    // each schema then makes a different result.
    const copy = await keep(withSchemaBesideEngine("copy"));
    const migrated = await keep(withMigratedSchema("copy_migrated"));

    const catalog = await catalogOf(migrated);
    expect(catalog.relations?.length).toBeGreaterThan(100);
    expect(await catalogOf(copy)).toEqual(catalog);
    const rows = await rowsOf(migrated);
    expect(rows.cortex_migration?.length).toBeGreaterThan(50);
    expect(await rowsOf(copy)).toEqual(rows);
});

it.each([
    ["function one", "CREATE FUNCTION one() RETURNS int LANGUAGE sql AS 'SELECT 1'"],
    ["relation seen of the kind v", "CREATE VIEW seen AS SELECT 1 AS one"],
    ["type mood", "CREATE TYPE mood AS ENUM ('sad', 'ok')"],
    ["trigger same", "CREATE TRIGGER same BEFORE UPDATE ON cortex_migration FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger()"],
    ["policy all_rows", "CREATE POLICY all_rows ON cortex_migration"],
    ["statistics pair", "CREATE STATISTICS pair ON name, timestamp FROM cortex_migration"],
    ["rule, child table, or row security of cortex_migration", "ALTER TABLE cortex_migration ENABLE ROW LEVEL SECURITY"],
    ["rule, child table, or row security of cortex_migration", "CREATE RULE kept AS ON DELETE TO cortex_migration DO INSTEAD NOTHING"],
    ["rule, child table, or row security of cortex_migration", "CREATE TABLE child () INHERITS (cortex_migration)"],
    [
        "trigger same, disabled trigger of cortex_migration",
        `CREATE TRIGGER same BEFORE UPDATE ON cortex_migration FOR EACH ROW EXECUTE FUNCTION suppress_redundant_updates_trigger();
         ALTER TABLE cortex_migration DISABLE TRIGGER same`,
    ],
])("the reader of the copy refuses a schema with the %s, which it does not write: %s", async (part, ddl) => {
    const pool = await keep(withSchemaBesideEngine("copy_unknown"));
    await pool.query(ddl);
    await expect(readSchemaCopy(pool)).rejects.toThrow(`does not know: ${part}. Add it to schema-copy.ts.`);
});
