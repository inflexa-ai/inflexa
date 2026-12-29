/**
 * The DDL that makes a copy of a migrated schema. The migrations send hundreds of statements, and the copy is
 * one text, read from the catalog of a schema that the real migrations made. `test/schema-copy.test.ts` compares the
 * catalog of a copy with the catalog of a migrated schema.
 */

import type { Pool } from "pg";

/**
 * Each part is read with the source schema first in the search path. Postgres then writes each name of that schema with
 * no qualifier, thus the text makes its objects in the first schema of the session that runs it.
 *
 * The indexes and the foreign keys keep the order in which the migrations made them, by their numeric oid. Postgres
 * selects between two equal indexes and orders the checks of two foreign keys by that order.
 */
const PARTS = `
WITH tables AS (
    SELECT c.oid, quote_ident(c.relname) AS name, c.reloptions FROM pg_class c WHERE c.relnamespace = current_schema()::regnamespace AND c.relkind = 'r'
), sequences AS (
    SELECT quote_ident(c.relname) AS name, d.deptype, d.refobjid AS table_oid, d.refobjsubid AS attnum,
           format('INCREMENT %s MINVALUE %s MAXVALUE %s START %s CACHE %s %s', s.seqincrement, s.seqmin, s.seqmax,
                  s.seqstart, s.seqcache, CASE WHEN s.seqcycle THEN 'CYCLE' ELSE 'NO CYCLE' END) AS shape,
           format_type(s.seqtypid, NULL) AS type
      FROM pg_class c
      JOIN pg_sequence s ON s.seqrelid = c.oid
      LEFT JOIN pg_depend d ON d.classid = 'pg_class'::regclass AND d.objid = c.oid AND d.refclassid = 'pg_class'::regclass AND d.deptype IN ('a', 'i')
     WHERE c.relnamespace = current_schema()::regnamespace
), columns AS (
    SELECT a.attrelid, a.attnum,
           concat_ws(' ', quote_ident(a.attname), format_type(a.atttypid, a.atttypmod),
               CASE WHEN a.attstorage <> t.typstorage THEN 'STORAGE ' || CASE a.attstorage WHEN 'p' THEN 'PLAIN' WHEN 'e' THEN 'EXTERNAL' WHEN 'm' THEN 'MAIN' ELSE 'EXTENDED' END END,
               CASE a.attcompression WHEN 'l' THEN 'COMPRESSION lz4' WHEN 'p' THEN 'COMPRESSION pglz' END,
               CASE WHEN a.attcollation <> t.typcollation THEN (SELECT 'COLLATE ' || n.nspname || '.' || quote_ident(l.collname) FROM pg_collation l JOIN pg_namespace n ON n.oid = l.collnamespace WHERE l.oid = a.attcollation) END,
               CASE WHEN a.attidentity <> '' THEN (SELECT format('GENERATED %s AS IDENTITY (SEQUENCE NAME %s %s)', CASE a.attidentity WHEN 'a' THEN 'ALWAYS' ELSE 'BY DEFAULT' END, s.name, s.shape) FROM sequences s WHERE s.deptype = 'i' AND s.table_oid = a.attrelid AND s.attnum = a.attnum)
                    WHEN a.attgenerated <> '' THEN format('GENERATED ALWAYS AS (%s) %s', pg_get_expr(d.adbin, d.adrelid), CASE a.attgenerated WHEN 's' THEN 'STORED' ELSE 'VIRTUAL' END)
                    WHEN d.adbin IS NOT NULL THEN 'DEFAULT ' || pg_get_expr(d.adbin, d.adrelid) END) AS definition
      FROM pg_attribute a
      JOIN tables ON tables.oid = a.attrelid
      JOIN pg_type t ON t.oid = a.atttypid
      LEFT JOIN pg_attrdef d ON d.adrelid = a.attrelid AND d.adnum = a.attnum
     WHERE a.attnum > 0 AND NOT a.attisdropped
), constraints AS (
    SELECT c.conrelid, c.oid, c.conindid,
           CASE WHEN c.contype = 'f' OR NOT c.convalidated THEN 5 WHEN c.contype IN ('p', 'u', 'x') THEN 4 ELSE 2 END AS rank,
           format('CONSTRAINT %I %s', c.conname, pg_get_constraintdef(c.oid, true)) AS definition
      FROM pg_constraint c JOIN tables ON tables.oid = c.conrelid
), parts AS (
    SELECT 1 AS rank, 0::bigint AS made, s.name, format('CREATE SEQUENCE %s AS %s %s', s.name, s.type, s.shape) AS ddl FROM sequences s WHERE s.deptype IS DISTINCT FROM 'i'
    UNION ALL
    SELECT 2, 0, t.name, format('CREATE TABLE %s (%s)%s', t.name,
               concat_ws(', ', (SELECT string_agg(c.definition, ', ' ORDER BY c.attnum) FROM columns c WHERE c.attrelid = t.oid),
                               (SELECT string_agg(k.definition, ', ' ORDER BY k.definition) FROM constraints k WHERE k.conrelid = t.oid AND k.rank = 2)),
               CASE WHEN t.reloptions IS NULL THEN '' ELSE format(' WITH (%s)', array_to_string(t.reloptions, ', ')) END)
      FROM tables t
    UNION ALL
    SELECT 3, 0, s.name, format('ALTER SEQUENCE %s OWNED BY %s.%I', s.name, t.name, a.attname)
      FROM sequences s JOIN tables t ON t.oid = s.table_oid JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = s.attnum WHERE s.deptype = 'a'
    UNION ALL
    SELECT 3, 0, t.name || a.attname, format('ALTER TABLE %s ALTER COLUMN %I SET STATISTICS %s', t.name, a.attname, a.attstattarget)
      FROM pg_attribute a JOIN tables t ON t.oid = a.attrelid WHERE a.attnum > 0 AND NOT a.attisdropped AND a.attstattarget >= 0
    UNION ALL
    SELECT 4, i.indexrelid::bigint, '', pg_get_indexdef(i.indexrelid, 0, true)
      FROM pg_index i JOIN tables ON tables.oid = i.indrelid WHERE NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid = i.indexrelid AND c.contype IN ('p', 'u', 'x'))
    UNION ALL
    SELECT k.rank, CASE k.rank WHEN 4 THEN k.conindid ELSE k.oid END::bigint, '', format('ALTER TABLE %s ADD %s', t.name, k.definition) FROM constraints k JOIN tables t ON t.oid = k.conrelid WHERE k.rank > 2
)
SELECT rank, ddl FROM parts ORDER BY rank, made, name`;

/** What the copy does not write. A migration that adds one of these must also add it to {@link PARTS}. */
const UNKNOWN_PARTS = `
SELECT 'relation ' || relname || ' of the kind ' || relkind::text AS part FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind NOT IN ('r', 'i', 'S', 't')
UNION ALL SELECT 'function ' || proname FROM pg_proc WHERE pronamespace = current_schema()::regnamespace
UNION ALL SELECT 'trigger ' || tgname FROM pg_trigger JOIN pg_class c ON c.oid = tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND NOT tgisinternal
UNION ALL SELECT 'policy ' || polname FROM pg_policy JOIN pg_class c ON c.oid = polrelid WHERE c.relnamespace = current_schema()::regnamespace
UNION ALL SELECT 'rule, child table, or row security of ' || relname FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' AND (relhasrules OR relhassubclass OR relrowsecurity)
UNION ALL SELECT DISTINCT 'disabled trigger of ' || c.relname FROM pg_trigger JOIN pg_class c ON c.oid = tgrelid WHERE c.relnamespace = current_schema()::regnamespace AND tgenabled <> 'O'
UNION ALL SELECT 'statistics ' || stxname FROM pg_statistic_ext WHERE stxnamespace = current_schema()::regnamespace
UNION ALL SELECT 'type ' || typname FROM pg_type WHERE typnamespace = current_schema()::regnamespace AND typtype <> 'c' AND typcategory <> 'A'`;

/** The rows that the migrations leave, for example the record of the migrator. */
async function rowsOf(pool: Pool): Promise<string[]> {
    const { rows: tables } = await pool.query<{ name: string }>(
        "SELECT quote_ident(relname) AS name FROM pg_class WHERE relnamespace = current_schema()::regnamespace AND relkind = 'r' ORDER BY relname",
    );
    const inserts: string[] = [];
    for (const { name } of tables) {
        const { rows } = await pool.query<{ ddl: string }>(
            `SELECT format('INSERT INTO ${name} OVERRIDING SYSTEM VALUE SELECT * FROM json_populate_recordset(NULL::${name}, %L)', json_agg(t)) AS ddl FROM ${name} t HAVING count(*) > 0`,
        );
        inserts.push(...rows.map(({ ddl }) => ddl));
    }
    return inserts;
}

/** The statements that make a copy of the first schema of the search path of `pool`. */
export async function readSchemaCopy(pool: Pool): Promise<string> {
    const { rows: unknown } = await pool.query<{ part: string }>(UNKNOWN_PARTS);
    if (unknown.length > 0) {
        throw new Error(`The copy of the migrated schema does not know: ${unknown.map(({ part }) => part).join(", ")}. Add it to schema-copy.ts.`);
    }
    const { rows } = await pool.query<{ rank: number; ddl: string }>(PARTS);
    const ddl = (from: number, to: number): string[] => rows.filter(({ rank }) => rank >= from && rank <= to).map((row) => row.ddl);
    // The rows come before the foreign keys, thus the order of the tables does not matter. CREATE TABLE drops a NOT VALID,
    // thus such a constraint comes with the foreign keys.
    return [...ddl(1, 4), ...(await rowsOf(pool)), ...ddl(5, 5)].join(";\n");
}
