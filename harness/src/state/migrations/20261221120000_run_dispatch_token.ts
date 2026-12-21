import { sql } from "kysely";
import type { Migration } from "kysely/migration";

// A rolling deploy keeps a host of the old release that reads and writes `cortex_retry_attempts.dispatch_token`, thus
// the column stays and only loses NOT NULL. A run that an old host reserved has no token on its row. The new code can
// neither fail nor fence such a run, and the boot repair (`reconcileOrphanedRuns`) ends it.
// `claimed_token` is the token that the workflow of the run holds after its claim. It stays NULL on a row of an old
// release: a run with no claim is still guarded by its workflow row. Its check is `NOT VALID`, because the migrations
// run in one transaction, and a validation would read each row under the `ACCESS EXCLUSIVE` lock of the `ADD COLUMN`.
// Each stored row satisfies the check: its claim is NULL. `IS NOT DISTINCT FROM` refuses a claim on a row with no token.
export const runDispatchToken: Migration = {
    async up(db) {
        await sql`ALTER TABLE cortex_runs
            ADD COLUMN IF NOT EXISTS dispatch_token UUID,
            ADD COLUMN IF NOT EXISTS claimed_token UUID`.execute(db);
        await sql`DO $$
            BEGIN
                IF NOT EXISTS (SELECT FROM pg_constraint
                                WHERE conrelid = 'cortex_runs'::regclass AND conname = 'cortex_runs_claimed_token_check') THEN
                    ALTER TABLE cortex_runs ADD CONSTRAINT cortex_runs_claimed_token_check
                        CHECK (claimed_token IS NULL OR claimed_token IS NOT DISTINCT FROM dispatch_token) NOT VALID;
                END IF;
            END $$`.execute(db);
        await sql`DO $$
            BEGIN
                IF EXISTS (
                    SELECT 1 FROM pg_attribute
                    WHERE attrelid = 'cortex_retry_attempts'::regclass
                      AND attname = 'dispatch_token' AND NOT attisdropped
                ) THEN
                    ALTER TABLE cortex_retry_attempts ALTER COLUMN dispatch_token DROP NOT NULL;
                END IF;
            END $$`.execute(db);
    },
};
