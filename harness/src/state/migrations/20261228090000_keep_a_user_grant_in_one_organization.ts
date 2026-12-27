import { sql } from "kysely";
import type { Migration } from "kysely/migration";

export const keepAUserGrantInOneOrganization: Migration = {
    async up(db) {
        // Kysely refuses a new migration that sorts before one it already applied.
        const { rows } = await sql<{ has_about_line: boolean }>`
            SELECT EXISTS (SELECT FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'cortex_runs' AND column_name = 'about_line') AS has_about_line`.execute(db);
        if (rows[0]?.has_about_line !== true) {
            throw new Error(
                "Cannot apply the approvals migration because 20261227200000_keep_the_line_about_an_analysis is missing. Deploy a release that includes both migrations.",
            );
        }

        await sql`ALTER TABLE cortex_asks ADD COLUMN IF NOT EXISTS org_id TEXT`.execute(db);

        // Only the local host identifies the organization of its old grants. A replay must keep grants that already name an organization.
        await sql`DO $$
        BEGIN
            IF NOT EXISTS (SELECT FROM information_schema.columns
                           WHERE table_schema = current_schema() AND table_name = 'cortex_user_grants' AND column_name = 'org_id') THEN
                ALTER TABLE cortex_user_grants ADD COLUMN org_id TEXT NOT NULL DEFAULT 'local';
                DELETE FROM cortex_user_grants WHERE user_id <> 'local';
                ALTER TABLE cortex_user_grants
                    ALTER COLUMN org_id DROP DEFAULT,
                    DROP CONSTRAINT cortex_user_grants_pkey,
                    ADD PRIMARY KEY (org_id, user_id, grant_key),
                    ADD CONSTRAINT cortex_user_grants_org_id_check CHECK (org_id <> '');
            END IF;
        END
        $$`.execute(db);
    },
};
