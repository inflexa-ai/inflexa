import { Database } from "bun:sqlite";
import { closeSync, fsyncSync, openSync, readdirSync, renameSync, rmSync, statSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { randomUUIDv7 } from "bun";
import { Result, ok, err } from "neverthrow";
import type { DbError } from "./errors.ts";
import type { Migration } from "./util.ts";
import { messageOf } from "../lib/cause.ts";
import { acquireInstanceLock, instanceLockHolder, releaseInstanceLock } from "../lib/lock.ts";
import { printable } from "../lib/env.ts";
import { syncFolderResult } from "../lib/fs.ts";
import { getLogger } from "../lib/log.ts";
import { canonicalPath, isRootPath, parentPathOf, pathBaseName, pathFormOf } from "../lib/paths.ts";
import { projectNameFromFolder } from "../lib/project_name.ts";
import { chooseSourceEntry, EntryKeys, folderMount } from "../lib/source_entry.ts";

export const migrations: Migration[] = [
    {
        // Single baseline. Tables are declared parent-before-child so every FK is a backward
        // reference. Columns follow the house order: the identity triple (id, created_at,
        // updated_at) first and colocated, then core data, then foreign keys last.
        version: 1,
        up: `
            CREATE TABLE anchors (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                cached_path TEXT NOT NULL,
                marker_written INTEGER NOT NULL,
                last_seen INTEGER NOT NULL
            );
            CREATE TABLE projects (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                name TEXT NOT NULL UNIQUE,
                description TEXT,
                tags TEXT NOT NULL DEFAULT ''
            );
            CREATE TABLE analyses (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                name TEXT NOT NULL,
                slug TEXT NOT NULL,
                provenance TEXT,
                provenance_chain_hash TEXT,
                provenance_signature TEXT,
                provenance_prev_chain_hash TEXT,
                anchor_id TEXT NOT NULL REFERENCES anchors(id),
                project_id TEXT REFERENCES projects(id),
                -- The whole workspace (staged inputs, run artifacts, provenance exports) lives at
                -- …/analyses/<slug>/ under the anchor, so a slug must be unique within its anchor.
                -- This uniqueness is also what makes the harness workspace-root resolver injective.
                UNIQUE (anchor_id, slug)
            );
            CREATE INDEX idx_analyses_project ON analyses(project_id);
            CREATE INDEX idx_analyses_anchor ON analyses(anchor_id);
            -- Inputs are stored as references, never copies: the local filesystem is authoritative.
            -- Each row's path is relative-to-anchor when anchor_id is set (so it rides the anchor's
            -- UUID across moves/renames) and absolute otherwise. The analysis FK cascades — dropping
            -- an analysis takes its input refs with it. No identity triple: a ref is not an entity.
            -- anchor_id is nullable (raw absolute paths have no anchor), and SQLite treats each NULL
            -- as distinct in UNIQUE constraints — so a partial index pair covers both cases.
            CREATE TABLE analysis_inputs (
                path TEXT NOT NULL,
                is_dir INTEGER NOT NULL DEFAULT 0,
                analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE,
                anchor_id TEXT REFERENCES anchors(id)
            );
            CREATE INDEX idx_analysis_inputs_analysis ON analysis_inputs(analysis_id);
            CREATE UNIQUE INDEX uq_analysis_inputs_anchored
                ON analysis_inputs(analysis_id, path, anchor_id)
                WHERE anchor_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_analysis_inputs_unanchored
                ON analysis_inputs(analysis_id, path)
                WHERE anchor_id IS NULL;
            -- Chat tables: the row is the opaque JSON \`data\` blob; the only columns are the id and
            -- the FK indexes. A session links to its analysis (one analysis, many sessions) via the
            -- analysis_id column, not the blob. Deleting an analysis cascades to its sessions,
            -- which cascades to messages, which cascades to parts.
            CREATE TABLE sessions (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_sessions_analysis ON sessions(analysis_id);
            CREATE TABLE messages (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                session_id TEXT NOT NULL,
                FOREIGN KEY (session_id) REFERENCES sessions(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_messages_session ON messages(session_id);
            CREATE TABLE parts (
                id TEXT PRIMARY KEY,
                data TEXT NOT NULL,
                session_id TEXT NOT NULL,
                message_id TEXT NOT NULL,
                FOREIGN KEY (message_id) REFERENCES messages(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_parts_message ON parts(message_id);
            CREATE INDEX idx_parts_session ON parts(session_id);
        `,
    },
    {
        // A conversation is single-homed in the harness Postgres thread store: it owns the session's
        // identity, its title, its activity timestamps, and every message. These three SQLite tables
        // were the second home — frozen with no writer and no reader — so the drop retires them rather
        // than leave dead schema inviting a new reader and reopening "which store is authoritative".
        //
        // What the drop achieves, stated exactly: the transcript rows become permanently unreachable
        // and their pages return to the freelist for reuse. The bytes are NOT scrubbed, and reclaiming
        // them is deliberately not attempted here — VACUUM cannot run inside the transaction this
        // migration executes in, and it transiently needs roughly the database's size again in free
        // space, a cost no upgrade should impose on a user's disk.
        //
        // IF EXISTS on all three: the database is a file the user owns and may hand-edit or restore, so
        // a table they already removed must not hard-fail the migration on every launch and brick every
        // command over data that is otherwise intact (CLAUDE.md → local state can desync).
        //
        // Dropped child-first (parts → messages → sessions), though nothing forces that order today:
        // every foreign key on this set is ON DELETE CASCADE, so parent-first succeeds just as well.
        // The child-first order is kept so the step stays correct if a future key ever declines to
        // cascade. Each table's indexes go with it, so they need no statements of their own.
        version: 2,
        up: `
            DROP TABLE IF EXISTS parts;
            DROP TABLE IF EXISTS messages;
            DROP TABLE IF EXISTS sessions;
        `,
    },
    {
        // The local LLM-usage ledger: one row per completed LLM call the harness reports through its
        // UsageRecorder seam. `record_key` IS the identity — the harness guarantees that key is stable
        // across every replay of the same call, so minting a synthetic id beside it would create two
        // things that must agree about what "the same call" is. Writes upsert on it; a usage row is an
        // observation, not an entity, so it carries no id/created_at/updated_at triple (the same
        // exception analysis_inputs takes). Column order still follows the house rule: identity
        // (record_key + its arrival stamp) first, then core data — there is no foreign-key group here.
        //
        // NO foreign key on any column, deliberately. `scope_id` is minted harness-side and includes
        // synthetic workload ids this database will never hold (the embedding boot probe and the
        // embedding setup verifier both drive agent loops under invented analysis ids). The recorder is
        // contractually forbidden to throw, so a referential constraint would fire on exactly the rows
        // it must never fail on. `thread_id`/`run_id`/`step_id` are attribution too, not relations.
        //
        // The scope rides as a discriminant + id rather than a single analysis_id so both variants of
        // the harness's Scope union are representable and neither is silently discarded; a per-analysis
        // read simply constrains scope_kind = 'analysis'.
        //
        // Every token column is nullable with NO NOT NULL and NO DEFAULT. Absent must stay
        // distinguishable from zero: 'NOT NULL DEFAULT 0' would rewrite "this provider does not report
        // cache reads" into "this provider reported zero cache reads", an unknown dressed as a
        // measurement. Reads aggregate with SUM(), which skips NULLs and itself yields NULL for a group
        // in which nothing was reported, so the distinction survives aggregation as well. The five are
        // named for the harness ChatUsage fields they carry, one column per field.
        //
        // Exactly one index, on (scope_kind, scope_id): every surface filters the scope first and the
        // model/agent breakdowns group underneath that filter. No run_id or served_model_id index —
        // nothing queries by either without a scope, and an index whose only justification is a query
        // no surface makes is write cost with no reader.
        version: 3,
        up: `
            CREATE TABLE llm_usage (
                record_key TEXT PRIMARY KEY,
                recorded_at INTEGER NOT NULL,
                agent_id TEXT NOT NULL,
                call_path TEXT NOT NULL,
                scope_kind TEXT NOT NULL,
                scope_id TEXT NOT NULL,
                thread_id TEXT,
                run_id TEXT,
                step_id TEXT,
                requested_model_id TEXT,
                served_model_id TEXT,
                input_tokens INTEGER,
                output_tokens INTEGER,
                cache_creation_input_tokens INTEGER,
                cache_read_input_tokens INTEGER,
                reasoning_tokens INTEGER
            );
            CREATE INDEX idx_llm_usage_scope ON llm_usage(scope_kind, scope_id);
        `,
    },
    {
        // The detached transfer lifecycle of the package store: the runtime image, the
        // provisioner image, and the catalog. One row per kind, and the KIND is the id —
        // one transfer of a kind runs at a time, and "the transfer of that kind" is the
        // whole identity of the row, so a minted id beside it would make two things that
        // must agree about which row is current (the argument `llm_usage` makes for
        // `record_key`).
        //
        // `state` names the whole lifecycle. `declined` records a setup answer of no,
        // which starts no child; `canceled` records a transfer the user stopped. The
        // difference is load-bearing: only the second has a partial tree to drop.
        //
        // The byte and layer totals are nullable, and absent stays distinguishable from
        // zero: an image pull through the engine reports no byte total, and a catalog
        // transfer reports exact ones the moment its manifest resolves. `digest` records
        // what the last resolve saw (a manifest digest for the catalog, an image digest
        // for an image), which is how a reader learns of an update without the network.
        //
        // `holder_pid` names the child while one runs. Liveness does NOT come from this
        // column: the child holds an instance lock for its whole life, and a `running`
        // row with no live lock holder reads as `failed` (see modules/libs/transfers.ts).
        version: 4,
        up: `
            CREATE TABLE transfers (
                id TEXT PRIMARY KEY CHECK (id IN ('runtime_image', 'provisioner_image', 'catalog')),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('pending', 'running', 'installed', 'failed', 'declined', 'canceled')),
                bytes_transferred INTEGER NOT NULL DEFAULT 0,
                total_bytes INTEGER,
                layers_completed INTEGER NOT NULL DEFAULT 0,
                total_layers INTEGER,
                digest TEXT,
                message TEXT,
                holder_pid INTEGER
            );
        `,
    },
    {
        // The acquisition flights of `inflexa store add`: one row for each live flight.
        // A flight is the work of acquiring ONE normalized spec into the pool, and a
        // second request for that spec subscribes to the flight rather than starting a
        // second provisioner run.
        //
        // `id` IS the flight key — the ecosystem, the PEP 503 canonical name, and the
        // specifier, joined. The key is the whole identity of the flight, and a
        // single-column key lets the subscription table carry one foreign key. The three
        // parts ride their own columns as well, because a reader renders the spec.
        //
        // ONLY the two live states are permitted. A finished flight is not a cache: the
        // owner REMOVES the row when the flight ends, thus a failed acquisition leaves
        // nothing that would dedup the next request for the same spec. The CHECK is what
        // makes the reader's cast of the column sound.
        //
        // `holder_pid` is NOT NULL, because a row exists only while a process owns the
        // flight. That pid is the liveness signal: a row whose holder is dead is debris
        // from a killed process, and the next request sweeps it. A flight key is minted
        // at runtime, thus a lock file for each key would carry no more truth than this
        // column.
        //
        // A subscription is a reference row, not an entity, thus it carries no identity
        // triple — the same exception `analysis_inputs` takes. `analysis_id` is
        // nullable, because a plain `inflexa store add` in a terminal belongs to no
        // analysis and has no farm to extend. SQLite treats each NULL as distinct in a
        // UNIQUE constraint, so a partial index pair covers the two cases.
        version: 5,
        up: `
            CREATE TABLE package_store_flights (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('queued', 'running')),
                ecosystem TEXT CHECK (ecosystem IN ('python', 'r') OR ecosystem IS NULL),
                name TEXT NOT NULL,
                specifier TEXT NOT NULL,
                progress TEXT,
                holder_pid INTEGER NOT NULL
            );
            CREATE TABLE package_store_flight_subscriptions (
                flight_id TEXT NOT NULL REFERENCES package_store_flights(id) ON DELETE CASCADE,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_ps_flight_subs_flight ON package_store_flight_subscriptions(flight_id);
            CREATE UNIQUE INDEX uq_ps_flight_subs_analysis
                ON package_store_flight_subscriptions(flight_id, analysis_id)
                WHERE analysis_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_ps_flight_subs_host
                ON package_store_flight_subscriptions(flight_id)
                WHERE analysis_id IS NULL;
        `,
    },
    {
        // The pending set of `inflexa store add`. An approved add ENQUEUES here and
        // starts no provisioner run of its own: the flush takes the whole set into one
        // one-shot acquire run when the asks of the agent turn settle, or at once for a
        // direct terminal add. The set is host state in the database, because each
        // approved add runs as its own short-lived process (the run-inflexa subprocess)
        // and an in-memory set would not survive it.
        //
        // `ecosystem` is nullable: an unqualified name searches both ecosystems inside
        // the acquire run, and a name that both satisfy stops with the both-hit ask.
        //
        // `analysis_id` names the farm the add extends after the commit, and it clears
        // when the analysis leaves: the acquisition into the POOL stays worth keeping,
        // and only the farm work loses its target.
        version: 6,
        up: `
            CREATE TABLE pending_store_adds (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                name TEXT NOT NULL,
                specifier TEXT NOT NULL,
                ecosystem TEXT CHECK (ecosystem IN ('python', 'r') OR ecosystem IS NULL),
                analysis_id TEXT REFERENCES analyses(id) ON DELETE SET NULL
            );
        `,
    },
    {
        // The terminal `failed` state of a flight, with its durable `message`. A
        // refusal of a DETACHED flush has no other surface: the child runs with
        // ignored stdio, thus the row is where the reason survives the process.
        // The message records the WHOLE error text — the surfaces bound the
        // render, and a truncation here would destroy the one durable copy.
        //
        // A CHECK constraint cannot change in place, thus the table rebuilds. The
        // subscriptions rebuild WITH it, child first on the drop side: a DROP of
        // the old parent under `PRAGMA foreign_keys = ON` runs an implicit
        // DELETE, and the old CASCADE would then eat the copied subscriptions.
        // The RENAME at the end rewrites the FK of the new child onto the final
        // table name.
        version: 7,
        up: `
            CREATE TABLE package_store_flights_v7 (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'failed')),
                ecosystem TEXT CHECK (ecosystem IN ('python', 'r') OR ecosystem IS NULL),
                name TEXT NOT NULL,
                specifier TEXT NOT NULL,
                progress TEXT,
                message TEXT,
                holder_pid INTEGER NOT NULL
            );
            INSERT INTO package_store_flights_v7
                SELECT id, created_at, updated_at, state, ecosystem, name, specifier, progress, NULL, holder_pid
                FROM package_store_flights;
            CREATE TABLE package_store_flight_subscriptions_v7 (
                flight_id TEXT NOT NULL REFERENCES package_store_flights_v7(id) ON DELETE CASCADE,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE
            );
            INSERT INTO package_store_flight_subscriptions_v7
                SELECT flight_id, analysis_id FROM package_store_flight_subscriptions;
            DROP TABLE package_store_flight_subscriptions;
            DROP TABLE package_store_flights;
            ALTER TABLE package_store_flights_v7 RENAME TO package_store_flights;
            ALTER TABLE package_store_flight_subscriptions_v7 RENAME TO package_store_flight_subscriptions;
            CREATE INDEX idx_ps_flight_subs_flight ON package_store_flight_subscriptions(flight_id);
            CREATE UNIQUE INDEX uq_ps_flight_subs_analysis
                ON package_store_flight_subscriptions(flight_id, analysis_id)
                WHERE analysis_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_ps_flight_subs_host
                ON package_store_flight_subscriptions(flight_id)
                WHERE analysis_id IS NULL;
        `,
    },
    {
        // The phase of a transfer: which part of the work the child does right now. A
        // catalog transfer moves the bytes (`download`), and then it unpacks the layers
        // (`unpacking`). The two parts read the same on the byte counters — the last
        // byte lands before the unpacking starts — thus a surface cannot name the wait
        // from the counters alone.
        //
        // The column is NULLABLE with no default, and no backfill runs. An image
        // transfer declares no phase, and a row that a previous binary wrote knows none,
        // thus NULL is a normal value and every reader treats it as "no phase known". A
        // rollback drops nothing for the same reason.
        //
        // The CHECK names exactly the members of the union, the same as `state`, thus the
        // cast of the reader cannot widen. An additive ADD COLUMN appends the column at
        // the end of the table, and the phase belongs to the core-data group either way.
        version: 8,
        up: `
            ALTER TABLE transfers ADD COLUMN phase TEXT CHECK (phase IN ('download', 'unpacking') OR phase IS NULL);
        `,
    },
    {
        // The raw spelling of a store-add request, beside its canonical identity. The
        // `name` column is PEP 503 canonical, which keys the flight and the pool — but
        // an R installer needs the exact spelling (`GO.db`, not `go-db`), and a user
        // recognizes only the name that they typed. The identity cannot carry both
        // roles, thus the raw spelling gets its own column on the two request tables.
        //
        // The backfill copies `name`, because the canonical form is the only spelling
        // an old row still knows. The column stays NULLABLE and the readers fall back
        // to `name`, thus a rollback drops nothing and an unwritten row stays valid.
        version: 9,
        up: `
            ALTER TABLE pending_store_adds ADD COLUMN raw_name TEXT;
            UPDATE pending_store_adds SET raw_name = name;
            ALTER TABLE package_store_flights ADD COLUMN raw_name TEXT;
            UPDATE package_store_flights SET raw_name = name;
        `,
    },
    {
        // One spelling for each request. A request is a `PackageQuery` of the
        // harness `package-identity` capability, and a query holds ONE name: the
        // spelling that the caller wrote. The folded `name` column was the
        // identity of a Python distribution only, and on the R side it named
        // nothing that an installer can reach. Thus the two columns become one,
        // and the fold leaves the SQL.
        //
        // The backfill takes `raw_name`, which is the spelling that migration 9
        // recorded, and it falls back to `name` for a row that predates that
        // column. A live flight of `GO.db` keeps `GO.db`.
        //
        // The id of a flight IS its key, and the key now carries the spelling,
        // thus the rebuild mints it again from the backfilled columns. A kept id
        // would hold the fold: a later claim of `GO.db` computes `r::GO.db::`,
        // misses the `r::go-db::` row, and starts a second flight beside a
        // failed record that nothing ever clears. The recomputed key collides
        // with nothing, because two rows that share it shared the folded one too.
        // The subscriptions follow the same expression, because their foreign key
        // names the row that moved.
        //
        // A column cannot drop in place on the SQLite of this runtime, thus each
        // table rebuilds — the pattern of migration 7. The subscriptions rebuild
        // WITH the flights, child first on the drop side: a DROP of the old
        // parent under `PRAGMA foreign_keys = ON` runs an implicit DELETE, and
        // the old CASCADE would then eat the copied subscriptions. The RENAME at
        // the end rewrites the FK of the new child onto the final table name,
        // and the indexes come back with their own names, because a DROP TABLE
        // took the originals with it.
        version: 10,
        up: `
            CREATE TABLE pending_store_adds_v10 (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                spelling TEXT NOT NULL,
                specifier TEXT NOT NULL,
                ecosystem TEXT CHECK (ecosystem IN ('python', 'r') OR ecosystem IS NULL),
                analysis_id TEXT REFERENCES analyses(id) ON DELETE SET NULL
            );
            INSERT INTO pending_store_adds_v10
                SELECT id, created_at, COALESCE(raw_name, name), specifier, ecosystem, analysis_id
                FROM pending_store_adds;
            DROP TABLE pending_store_adds;
            ALTER TABLE pending_store_adds_v10 RENAME TO pending_store_adds;
            CREATE TABLE package_store_flights_v10 (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                state TEXT NOT NULL CHECK (state IN ('queued', 'running', 'failed')),
                ecosystem TEXT CHECK (ecosystem IN ('python', 'r') OR ecosystem IS NULL),
                spelling TEXT NOT NULL,
                specifier TEXT NOT NULL,
                progress TEXT,
                message TEXT,
                holder_pid INTEGER NOT NULL
            );
            INSERT INTO package_store_flights_v10
                SELECT COALESCE(ecosystem, 'any') || '::' || COALESCE(raw_name, name) || '::' || specifier,
                       created_at, updated_at, state, ecosystem, COALESCE(raw_name, name), specifier, progress, message, holder_pid
                FROM package_store_flights;
            CREATE TABLE package_store_flight_subscriptions_v10 (
                flight_id TEXT NOT NULL REFERENCES package_store_flights_v10(id) ON DELETE CASCADE,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE
            );
            INSERT INTO package_store_flight_subscriptions_v10
                SELECT COALESCE(f.ecosystem, 'any') || '::' || COALESCE(f.raw_name, f.name) || '::' || f.specifier, s.analysis_id
                FROM package_store_flight_subscriptions s
                JOIN package_store_flights f ON f.id = s.flight_id;
            DROP TABLE package_store_flight_subscriptions;
            DROP TABLE package_store_flights;
            ALTER TABLE package_store_flights_v10 RENAME TO package_store_flights;
            ALTER TABLE package_store_flight_subscriptions_v10 RENAME TO package_store_flight_subscriptions;
            CREATE INDEX idx_ps_flight_subs_flight ON package_store_flight_subscriptions(flight_id);
            CREATE UNIQUE INDEX uq_ps_flight_subs_analysis
                ON package_store_flight_subscriptions(flight_id, analysis_id)
                WHERE analysis_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_ps_flight_subs_host
                ON package_store_flight_subscriptions(flight_id)
                WHERE analysis_id IS NULL;
        `,
    },
    {
        // The time of the newest activity of an analysis, which the list shows and sorts by (epoch
        // milliseconds, as the other timestamps). An activity is a row change, a turn, an applied ask
        // answer, an input change, a run start or end, and a profile settle. Most of those leave no
        // SQLite record, thus the server raises this column at each one.
        //
        // The backfill takes `updated_at`, the only time an old row knows: a run, a turn, or an ask of
        // an old row left nothing in SQLite. The next activity corrects it. An older binary ignores
        // the column, and a row that it inserts gets the default 0 until a current binary raises it.
        //
        // An additive ADD COLUMN appends the column after the foreign keys. A rebuild of `analyses`
        // would put it in the house order, but the children of the table cascade on a drop of the
        // parent (see migration 10).
        version: 11,
        up: `
            ALTER TABLE analyses ADD COLUMN last_activity_at INTEGER NOT NULL DEFAULT 0;
            UPDATE analyses SET last_activity_at = updated_at;
            CREATE INDEX idx_analyses_activity ON analyses(last_activity_at, id);
        `,
    },
    {
        // Which terminal runs the person saw on this machine (epoch milliseconds, as the other timestamps).
        // A run lives in Postgres, thus `run_id` references no table here. A mark of a run that left no
        // trace in the ledger is harmless, and the cascade removes the marks of a deleted analysis.
        //
        // The baseline row is the time of this migration. A terminal run that ended before it counts as
        // seen with no mark, thus the first read after an upgrade does not list the whole history. The
        // time is read here, not from `_migrations.applied_at`, because a later squash of the migrations
        // into one baseline can lose that row. `julianday('now')` has sub-millisecond precision, which
        // `strftime('%s')` lacks.
        version: 12,
        up: `
            CREATE TABLE run_seen_marks (
                run_id TEXT PRIMARY KEY,
                seen_at INTEGER NOT NULL,
                analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_run_seen_marks_analysis ON run_seen_marks(analysis_id);
            CREATE TABLE run_seen_baseline (since INTEGER NOT NULL);
            INSERT INTO run_seen_baseline (since)
                VALUES (CAST(ROUND((julianday('now') - 2440587.5) * 86400000) AS INTEGER));
        `,
    },
    {
        // The pins and the recent files of the file picker (epoch milliseconds, as the other timestamps).
        // A pin is a fact of the machine, thus it has no analysis. A path is stored as its real path, so
        // two spellings of one folder share one row.
        //
        // A recent file belongs to one analysis, or to the machine scope (`analysis_id IS NULL`). SQLite
        // treats each NULL as distinct in a UNIQUE key, thus a partial index pair keeps one row for each
        // path of a scope (the pattern of `analysis_inputs`). The cascade removes the recent files of a
        // deleted analysis. `idx_recent_files_scope` serves the newest-first read of one scope, and it is
        // the lookup index of the foreign key.
        //
        // The table `picker_pins` is not bounded in the schema, and `recent_files` is bounded by the
        // write (100 rows for each scope). An older binary ignores both tables.
        version: 13,
        up: `
            CREATE TABLE picker_pins (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                path TEXT NOT NULL,
                label TEXT,
                is_dir INTEGER NOT NULL
            );
            CREATE UNIQUE INDEX uq_picker_pins_path ON picker_pins(path);
            CREATE TABLE recent_files (
                id TEXT PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                path TEXT NOT NULL,
                is_dir INTEGER NOT NULL,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE
            );
            CREATE INDEX idx_recent_files_scope ON recent_files(analysis_id, updated_at);
            CREATE UNIQUE INDEX uq_recent_files_analysis
                ON recent_files(path, analysis_id)
                WHERE analysis_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_recent_files_machine
                ON recent_files(path)
                WHERE analysis_id IS NULL;
        `,
    },
    {
        // A mandatory project, and one Local files source for each project in place of the inputs of an analysis.
        //
        // A project gains an optional home folder. At most one project has a folder, and a prune of the anchor
        // leaves the project with no folder. The `ADD COLUMN` has a NULL default, thus SQLite permits its
        // `REFERENCES` under `foreign_keys = ON`, and it changes only the schema text.
        //
        // `analyses.project_id` becomes required through two triggers, not `NOT NULL`: a rebuild of `analyses`
        // cascades a delete into each child of the table (see migration 10). The triggers can come before the
        // backfill of the code step, because the backfill writes no NULL.
        //
        // A source belongs to one project and has a kind: this change writes `local` only. The kinds are no `CHECK`
        // list, because a rebuild of `sources` under `foreign_keys = ON` deletes each item by the cascade. The paths
        // are the items: one live item for each real path of a source, in the POSIX or the win32 form. The `CHECK` of
        // `path` reads no disk, thus a segment that starts with a dot passes: a migrated input can hold one, the first
        // pass refuses it, and the temporary prefix of a relocate is one.
        //
        // The entry of an item is its name in the staged tree, and it never changes. `entry_key` is the fold of the
        // entry and then `/`. SQLite cannot compute the fold, thus one function of `src/lib/` is its only writer, and
        // the `CHECK` tests only the shape. No key of a source is a prefix of another key of that source: the entry
        // trigger holds it at each insert, and the code step makes it after the backfill, because a trigger that can
        // abort makes a statement journal for each insert, and the backfill then took more than twice the time.
        //
        // A remove keeps its row as a tombstone until a pass removed the staged files and the records of its entry.
        // The tombstone keeps its entry, thus no new item takes it meanwhile. Each partial index reads live items only.
        //
        // The state of the staged copy is a table apart from the report of the pass, because the view and the start
        // sweep read `source_states`, and a report in its row makes each of them read the report too. The outcome of
        // each item is `source_item_states`. A dev build has its own database file, thus no table has a channel.
        //
        // `legacy_input_moves` marks each analysis whose old `data/inputs` tree can still be in its workspace.
        // The view leaves out a marked sibling until the legacy move deletes the mark.
        //
        // `idx_analyses_project_activity` replaces `idx_analyses_project`: it serves the foreign-key lookup of
        // `project_id` and the sibling read of the view, which orders by the activity, with no sort.
        //
        // The code step moves each analysis with no project into the project of its folder, and each input into an
        // item of the Local files source of the project of its analysis, then drops `analysis_inputs`. It runs in code,
        // because each new row takes a UUIDv7 id, a project takes the name rule, and an item takes the entry rule.
        version: 14,
        up: String.raw`
            ALTER TABLE projects ADD COLUMN anchor_id TEXT REFERENCES anchors(id) ON DELETE SET NULL;
            CREATE UNIQUE INDEX uq_projects_anchor ON projects(anchor_id) WHERE anchor_id IS NOT NULL;
            CREATE TABLE sources (
                id TEXT NOT NULL PRIMARY KEY CHECK (id <> 'project'),
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                kind TEXT NOT NULL CHECK (kind <> ''),
                project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX uq_sources_project_kind ON sources(project_id, kind);
            CREATE TABLE source_items (
                id TEXT NOT NULL PRIMARY KEY,
                created_at INTEGER NOT NULL,
                updated_at INTEGER NOT NULL,
                path TEXT NOT NULL CHECK (
                    (substr(path, 1, 1) = '/' AND path <> '/' AND substr(path, -1) <> '/' AND instr(path, '//') = 0
                     AND instr(path || '/', '/./') = 0 AND instr(path || '/', '/../') = 0)
                    OR (instr(path, '/') = 0 AND substr(path, -1) <> '\'
                        AND instr(path || '\', '\.\') = 0 AND instr(path || '\', '\..\') = 0
                        AND ((path GLOB '[A-Z]:\?*' AND instr(substr(path, 3), '\\') = 0)
                          OR (path GLOB '\\[^\?.]*\?*\?*' AND instr(substr(path, 2), '\\') = 0)))
                ),
                entry TEXT NOT NULL CHECK (
                    entry <> '' AND substr(entry, 1, 1) <> '/' AND substr(entry, -1) <> '/' AND instr(entry, '//') = 0
                    AND instr('/' || entry || '/', '/./') = 0 AND instr('/' || entry || '/', '/../') = 0
                ),
                entry_key TEXT NOT NULL CHECK (
                    entry_key <> '/' AND substr(entry_key, -1) = '/'
                    AND length(entry_key) - length(replace(entry_key, '/', '')) = length(entry) - length(replace(entry, '/', '')) + 1
                ),
                is_dir INTEGER NOT NULL CHECK (is_dir IN (0, 1)),
                removed_at INTEGER,
                source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX uq_source_items_entry ON source_items(source_id, entry_key);
            CREATE UNIQUE INDEX uq_source_items_path ON source_items(source_id, path) WHERE removed_at IS NULL;
            CREATE INDEX idx_source_items_walk ON source_items(source_id, iif(is_dir, entry || '/', entry)) WHERE removed_at IS NULL;
            CREATE INDEX idx_source_items_tombstones ON source_items(source_id, removed_at, id) WHERE removed_at IS NOT NULL;
            CREATE INDEX idx_source_items_removed_path ON source_items(source_id, path) WHERE removed_at IS NOT NULL AND is_dir = 0;
            CREATE INDEX idx_source_items_live ON source_items(source_id, entry_key) WHERE removed_at IS NULL;
            CREATE TRIGGER trg_source_items_entry_update BEFORE UPDATE OF entry, entry_key, source_id ON source_items
                BEGIN SELECT RAISE(ABORT, 'source_items.entry never changes'); END;
            CREATE TRIGGER trg_source_items_tombstone BEFORE UPDATE OF removed_at ON source_items WHEN OLD.removed_at IS NOT NULL
                BEGIN SELECT RAISE(ABORT, 'source_items.removed_at never changes again'); END;
            CREATE TABLE source_item_states (
                state TEXT NOT NULL CHECK (state IN ('staged', 'refused', 'unreachable')),
                rule TEXT CHECK (rule IS NULL OR rule <> ''),
                reason TEXT CHECK (reason IS NULL OR reason <> ''),
                staged_files INTEGER NOT NULL CHECK (staged_files >= 0),
                staged_bytes INTEGER NOT NULL CHECK (staged_bytes >= 0),
                skipped_files INTEGER NOT NULL CHECK (skipped_files >= 0),
                refused_files INTEGER NOT NULL CHECK (refused_files >= 0),
                item_id TEXT NOT NULL PRIMARY KEY REFERENCES source_items(id) ON DELETE CASCADE,
                CHECK ((state = 'refused') = (rule IS NOT NULL)),
                CHECK ((state = 'unreachable') = (reason IS NOT NULL))
            ) WITHOUT ROWID;
            CREATE TABLE source_states (
                staged_bytes INTEGER NOT NULL DEFAULT 0 CHECK (staged_bytes >= 0),
                profile_pending INTEGER NOT NULL DEFAULT 0 CHECK (profile_pending IN (0, 1)),
                blocked INTEGER NOT NULL DEFAULT 0 CHECK (blocked IN (0, 1)),
                source_id TEXT NOT NULL PRIMARY KEY REFERENCES sources(id) ON DELETE CASCADE
            ) WITHOUT ROWID;
            CREATE INDEX idx_source_states_pending ON source_states(source_id) WHERE profile_pending = 1;
            CREATE TABLE source_reports (
                report TEXT NOT NULL CHECK (json_valid(report)),
                source_id TEXT NOT NULL PRIMARY KEY REFERENCES source_states(source_id) ON DELETE CASCADE
            );
            CREATE TABLE legacy_input_moves (
                analysis_id TEXT PRIMARY KEY REFERENCES analyses(id) ON DELETE CASCADE
            ) WITHOUT ROWID;
            INSERT INTO legacy_input_moves (analysis_id) SELECT id FROM analyses;
            DROP INDEX idx_analyses_project;
            CREATE INDEX idx_analyses_project_activity ON analyses(project_id, last_activity_at, id);
            CREATE TRIGGER trg_analyses_project_insert BEFORE INSERT ON analyses WHEN NEW.project_id IS NULL
                BEGIN SELECT RAISE(ABORT, 'analyses.project_id must not be NULL'); END;
            CREATE TRIGGER trg_analyses_project_update BEFORE UPDATE OF project_id ON analyses WHEN NEW.project_id IS NULL
                BEGIN SELECT RAISE(ABORT, 'analyses.project_id must not be NULL'); END;
        `,
        run: moveInputsIntoItems,
    },
    {
        // The consent of the person to a copy, and the count of the files that a pass left uncopied for want of it.
        //
        // `copy_allowed` is 0 for each item that exists now: no earlier add asked the person about a copy, thus no
        // item has the consent. The pass of an item with no consent stages no copy, and counts the file in
        // `uncopied_files` of the state of its item. The CHECK holds `uncopied_files` to an integer that is 0 or more. The
        // column has INTEGER affinity, thus a text of digits becomes an integer before the CHECK, and any other text or a
        // fraction fails it. The CHECK has no bound by `skipped_files`: the upsert of an older build writes
        // `skipped_files` and not `uncopied_files`, thus it can lower the first and keep the second, and a bound would
        // refuse that write and fail the pass of the older build.
        //
        // Each `ADD COLUMN` appends its column after the foreign key, against the house order. A rebuild of
        // `source_items` would put the column in order, but `source_item_states` cascades from it, and a drop of the
        // parent under `foreign_keys = ON` deletes each state (see migrations 10 and 11). The rebuild would also remake
        // six indexes and three triggers, one of them made by code. The `ADD COLUMN` with a constant default changes
        // only the schema text, and no row is rewritten. An older build ignores both columns: its inserts get the
        // default 0.
        version: 15,
        up: `
            ALTER TABLE source_items ADD COLUMN copy_allowed INTEGER NOT NULL DEFAULT 0 CHECK (copy_allowed IN (0, 1));
            ALTER TABLE source_item_states ADD COLUMN uncopied_files INTEGER NOT NULL DEFAULT 0 CHECK (typeof(uncopied_files) = 'integer' AND uncopied_files >= 0);
        `,
    },
    {
        // The standing item of the project folder, the download folder of a project, and the answer of the person about a copy.
        //
        // `uq_source_items_standing` holds a source to one live standing item. It leaves out tombstones, thus a tombstone
        // that was standing does not block the next standing item. `download_dir` NULL is the default folder, and
        // `copy_answer` NULL is no answer yet.
        //
        // Each `ADD COLUMN` appends its column after the foreign keys, for the reason of migration 15: a rebuild of
        // `source_items` or of `projects` deletes the rows that cascade from it. No row is rewritten.
        version: 16,
        up: `
            ALTER TABLE source_items ADD COLUMN standing INTEGER NOT NULL DEFAULT 0 CHECK (standing IN (0, 1));
            CREATE UNIQUE INDEX uq_source_items_standing ON source_items(source_id) WHERE standing = 1 AND removed_at IS NULL;
            ALTER TABLE projects ADD COLUMN download_dir TEXT CHECK (download_dir <> '');
            ALTER TABLE projects ADD COLUMN copy_answer INTEGER CHECK (copy_answer IN (0, 1));
        `,
    },
    {
        // The record of each staged file of a source: the version tag of the file of the person, and the size, the hash,
        // and the staged time of the staged bytes. A record with no hash names no bytes.
        //
        // The pass reads the records in pages in the byte order of the UTF-8 paths, which is the order of the key under
        // the `BINARY` collation. `WITHOUT ROWID` stores each record in that key, thus a page is one range of one B-tree.
        //
        // `size_bytes` has a test of its type, because SQLite keeps a text that is no number in an `INTEGER` column, and
        // sorts it above each number, thus such a text passes `>= 0`.
        version: 17,
        up: `
            CREATE TABLE staged_files (
                path TEXT NOT NULL CHECK (path <> ''),
                version_tag TEXT NOT NULL CHECK (version_tag <> ''),
                size_bytes INTEGER NOT NULL CHECK (typeof(size_bytes) = 'integer' AND size_bytes >= 0),
                sha256 TEXT CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*'),
                staged_at INTEGER,
                source_id TEXT NOT NULL REFERENCES sources(id) ON DELETE CASCADE,
                PRIMARY KEY (source_id, path),
                CHECK ((sha256 IS NULL) = (staged_at IS NULL))
            ) WITHOUT ROWID;
        `,
    },
    {
        // Whether the server gave the analysis its neutral name, and the analysis waits for the name of its goal.
        // Each analysis that exists has a name of its own, thus it gets 0.
        //
        // The `ADD COLUMN` appends the column after the foreign keys, for the reason of migration 15: a rebuild of
        // `analyses` deletes the rows that cascade from it. No row is rewritten. SQLite reads each row one time to
        // test the CHECK.
        version: 18,
        up: `
            ALTER TABLE analyses ADD COLUMN name_pending INTEGER NOT NULL DEFAULT 0 CHECK (name_pending IN (0, 1));
        `,
    },
    {
        // The pins of the findings and the files of an analysis. A pin never changes, thus it has no `updated_at`.
        //
        // It has no `project_id`: the project comes through `analyses`, thus a move of an analysis writes no pin.
        //
        // `uq_evidence_pins_evidence` holds one pin for one evidence of an analysis. It leads with `analysis_id`, thus
        // it is also the lookup index of the foreign key and of the reads of a project. The limit of the pins of a
        // project is not in the schema: `addEvidencePin` is the one writer, and a trigger would hold the limit a second time.
        version: 19,
        up: `
            CREATE TABLE evidence_pins (
                id TEXT NOT NULL PRIMARY KEY,
                created_at INTEGER NOT NULL,
                kind TEXT NOT NULL CHECK (kind IN ('finding', 'file')),
                evidence_id TEXT NOT NULL CHECK (evidence_id <> ''),
                analysis_id TEXT NOT NULL REFERENCES analyses(id) ON DELETE CASCADE
            );
            CREATE UNIQUE INDEX uq_evidence_pins_evidence ON evidence_pins(analysis_id, kind, evidence_id);
        `,
    },
    {
        // The key of each file that got a region, in a source or in the workspace of an analysis: exactly one of the two.
        // A person makes the rows by hand, thus an owner has few of them.
        //
        // The unique indexes of the key lead with the owner, thus they also serve the reads of an owner and the two
        // cascades. A path is unique only between the rows that are not gone. An identity is unique between all rows of an
        // owner, because a gone row whose file comes back takes that file again. Each index holds only the rows of its kind
        // of owner: a comparison of the owner column with a value implies `IS NOT NULL`, thus each query still uses it.
        //
        // `staged_files.identity` is the identity of the file that the pass staged: for a copy, the one of the original.
        // NULL: no pass read it yet, or a clear removed it with the hash. '': the file system gives none. Else it is the identity. The `CHECK` holds that a record
        // with no hash names no file, also not with ''. The `ADD COLUMN` appends the column after the foreign key, and rewrites no
        // row. SQLite reads each row one time to test the `CHECK`.
        //
        // `idx_staged_files_identity` serves the reads by identity, of one source and of all sources: the table is
        // `WITHOUT ROWID`, thus each entry also holds the source and the path. It holds the NULL entries too, thus
        // a read finds the records with no identity. A write of a page of records pays for it.
        //
        // `source_states.records_whole = 1` says that a pass proved a true record for each file of the source, and that no
        // other writer changed the records or the live items since the start of that pass. While it is 1, a cleanup can
        // delete the words of a key that no record holds, thus the default and each writer that proves nothing give 0. A
        // state from before the column takes 0, because no pass proved it.
        //
        // `record_changes` counts the changes that are not of a pass. A pass reads it at its start, and its last write gives
        // 1 only while the count is the same. The triggers of `source_items` raise it, thus a later writer of the items
        // cannot forget it, and `writeArrivedFiles` raises it for the records of a download. A trigger only updates: a new
        // state row would make its source visible in the views. A source with no state row counts as not whole.
        //
        // `source_reports.unproven_places` holds the places that the last pass did not prove. NULL: they are not known. It is
        // not in `source_states`, because the views and the routes read that table.
        //
        // `deleted_projects` holds each deleted project whose regions can still be in Postgres. It has no foreign key,
        // because the project is gone. It has no index on `created_at`: it holds only the deletes that wait for Postgres.
        version: 20,
        up: `
            CREATE TABLE file_keys (
                created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at >= 0),
                updated_at INTEGER NOT NULL CHECK (typeof(updated_at) = 'integer' AND updated_at >= 0),
                key TEXT NOT NULL CHECK (length(key) BETWEEN 1 AND 200),
                path TEXT NOT NULL CHECK (path <> ''),
                identity TEXT CHECK (identity <> ''),
                gone_at INTEGER CHECK (gone_at IS NULL OR (typeof(gone_at) = 'integer' AND gone_at >= 0)),
                source_id TEXT REFERENCES sources(id) ON DELETE CASCADE,
                analysis_id TEXT REFERENCES analyses(id) ON DELETE CASCADE,
                CHECK ((source_id IS NULL) <> (analysis_id IS NULL))
            );
            CREATE UNIQUE INDEX uq_file_keys_source_key ON file_keys(source_id, key) WHERE source_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_file_keys_analysis_key ON file_keys(analysis_id, key) WHERE analysis_id IS NOT NULL;
            CREATE UNIQUE INDEX uq_file_keys_source_path ON file_keys(source_id, path) WHERE source_id IS NOT NULL AND gone_at IS NULL;
            CREATE UNIQUE INDEX uq_file_keys_analysis_path ON file_keys(analysis_id, path) WHERE analysis_id IS NOT NULL AND gone_at IS NULL;
            CREATE UNIQUE INDEX uq_file_keys_source_identity ON file_keys(source_id, identity) WHERE source_id IS NOT NULL AND identity IS NOT NULL;
            CREATE UNIQUE INDEX uq_file_keys_analysis_identity ON file_keys(analysis_id, identity) WHERE analysis_id IS NOT NULL AND identity IS NOT NULL;
            ALTER TABLE staged_files ADD COLUMN identity TEXT CHECK (identity IS NULL OR sha256 IS NOT NULL);
            CREATE INDEX idx_staged_files_identity ON staged_files(identity);
            ALTER TABLE source_states ADD COLUMN records_whole INTEGER NOT NULL DEFAULT 0 CHECK (records_whole IN (0, 1));
            ALTER TABLE source_states ADD COLUMN record_changes INTEGER NOT NULL DEFAULT 0 CHECK (typeof(record_changes) = 'integer' AND record_changes >= 0);
            ALTER TABLE source_reports ADD COLUMN unproven_places TEXT
                CHECK (unproven_places IS NULL OR iif(json_valid(unproven_places), json_type(unproven_places) = 'array', 0));
            CREATE TRIGGER trg_source_items_changes_insert AFTER INSERT ON source_items WHEN NEW.removed_at IS NULL
                BEGIN UPDATE source_states SET record_changes = record_changes + 1, records_whole = 0 WHERE source_id = NEW.source_id; END;
            CREATE TRIGGER trg_source_items_changes_update AFTER UPDATE OF path, is_dir, copy_allowed, removed_at ON source_items
                WHEN (OLD.removed_at IS NULL OR NEW.removed_at IS NULL)
                    AND (OLD.path, OLD.is_dir, OLD.copy_allowed, OLD.removed_at) IS NOT (NEW.path, NEW.is_dir, NEW.copy_allowed, NEW.removed_at)
                BEGIN UPDATE source_states SET record_changes = record_changes + 1, records_whole = 0 WHERE source_id = NEW.source_id; END;
            CREATE TRIGGER trg_source_items_changes_delete AFTER DELETE ON source_items WHEN OLD.removed_at IS NULL
                BEGIN UPDATE source_states SET record_changes = record_changes + 1, records_whole = 0 WHERE source_id = OLD.source_id; END;
            CREATE TRIGGER trg_file_keys_key BEFORE UPDATE OF key ON file_keys
                BEGIN SELECT RAISE(ABORT, 'file_keys.key never changes'); END;
            CREATE TABLE deleted_projects (
                id TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
                created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at >= 0)
            );
        `,
    },
    {
        // The provenance log: one RFC 6962 tree for each row of `prov_logs`, and the newest row is the open log. A leaf has the
        // fields of the leaf record of the kernel, and the kernel makes the exact text again from them. `hash_index` is the
        // index of the stored hash in the layout of tlog.
        //
        // Each row of a log is permanent, except for the erase of an analysis. A `redact` leaf in the open log permits it in each
        // log: the other entries go away, and then the text and the salt of the subject become NULL. The triggers find the subject
        // of the open log by the text, thus the text of the open log goes last. Else the text of a closed log could never go away.
        // The row of the subject stays, because `max(id) + 1` would give its id again. The checkpoint with the `redact` needs the
        // finished erase, thus a signed `redact` is always true. Nothing connects the empty subject of a closed log with that
        // `redact`: the change that makes a second log must add it, for example with a nullable column.
        //
        // No erased text goes to a temporary file of SQLite. A statement of many rows that can end in an `ABORT` first copies each page
        // that it changes to such a file. Thus the delete trigger of the entries has `ROLLBACK`, and SQLite tests `analysis_id` at the
        // commit: the delete of an analysis also changes the pages of its child rows, and these can have old text.
        //
        // A closed log takes no leaf, no tree hash, no checkpoint, and no subject, because the first record of the log after it names
        // its size.
        //
        // `recursive_triggers` is off, thus an `INSERT OR REPLACE` deletes the old row with no delete trigger. Thus each insert
        // trigger has a rule for each unique key of its table, and "the next one" is such a rule. The triggers do not run for a
        // `DROP TABLE` or for a tool that writes the file: the signatures find that.
        //
        // A `CHECK` holds only what no later format can change, because a new `CHECK` is a rebuild of a permanent table. The
        // kernel tests the kinds, the forms, and the limits of the format. A copy of these rules here would refuse each entry of
        // a new kind, and the recorder would send that entry again for all time. A trigger names only `redact`: it is the last leaf
        // of a chain, because the kernel knows the last leaf only from our own read, and it is never the first one, because
        // nothing takes such a leaf back.
        //
        // `length`, `GLOB`, and `substr` stop at the first NUL of a text. Thus `origin` and `sha256` also compare the count of the
        // bytes. `subject` refuses only the NUL, because the kernel permits a subject that is not ASCII.
        //
        // `prov_log_payloads` has no foreign key, because its trigger tests more: the leaf and the subject are of one log and
        // have one subject key. An erased subject takes no entry, else the content of an old leaf could come back.
        //
        // `analysis_id` has no `ON DELETE` action, thus SQLite refuses the delete of an analysis before its erase, and a subject of
        // an analysis that is gone. It refuses them at the commit, and an erase empties its subject before that. Thus the insert
        // trigger of the leaves refuses a `redact` that is the first leaf of its subject. `analysis_id` comes from `subject`, thus
        // the two cannot disagree. The prefix `analysis:` is the one form of the kernel in these tables: a later form gets NULL,
        // thus no foreign key and no erase.
        //
        // `subject_key` of a subject is the hash of its salt and its text. SQL cannot make it, and without it no index goes
        // from a subject to its leaves.
        //
        // An entry of 2 KB fits in a page of a rowid table, and goes to an overflow page in a `WITHOUT ROWID` table. The writer
        // gives the `id`, because SQLite does not define `NEW.id` in a `BEFORE INSERT` trigger when the statement has none.
        // `parts` comes before `envelope`, thus a read of `parts` reads no overflow page.
        //
        // A checkpoint closes an append, thus its trigger tests that the append is complete. A tree of n leaves has
        // `floor(n / 2^k)` stored hashes at each level k. With one hash too few or too many, the rule of the next index would
        // refuse each later append.
        //
        // `prov_log_documents` is a copy that the next document replaces, thus it has no trigger.
        version: 21,
        up: `
            CREATE TABLE prov_logs (
                id INTEGER NOT NULL PRIMARY KEY CHECK (id > 0),
                created_at INTEGER NOT NULL CHECK (created_at >= 0),
                origin TEXT NOT NULL UNIQUE CHECK (length(origin) BETWEEN 1 AND 255 AND origin NOT GLOB '*[^!-*,-~]*')
                    CHECK (length(origin) = length(CAST(origin AS BLOB)))
            ) STRICT, WITHOUT ROWID;
            CREATE TABLE prov_log_leaves (
                leaf_index INTEGER NOT NULL CHECK (leaf_index >= 0),
                kind TEXT NOT NULL CHECK (kind <> ''),
                subject_key BLOB NOT NULL CHECK (length(subject_key) = 32),
                subject_seq INTEGER NOT NULL CHECK (subject_seq >= 0),
                prev_leaf_index INTEGER NOT NULL CHECK (prev_leaf_index >= -1),
                prev_leaf_hash BLOB NOT NULL CHECK (length(prev_leaf_hash) = 32),
                commitment BLOB NOT NULL CHECK (length(commitment) = 32),
                log_id INTEGER NOT NULL REFERENCES prov_logs(id),
                PRIMARY KEY (log_id, leaf_index),
                UNIQUE (log_id, subject_key, subject_seq),
                CHECK (prev_leaf_index < leaf_index),
                CHECK ((subject_seq = 0) = (prev_leaf_index = -1)),
                CHECK (subject_seq <= prev_leaf_index + 1),
                CHECK ((subject_seq = 0) = (prev_leaf_hash = zeroblob(32)))
            ) STRICT, WITHOUT ROWID;
            CREATE TABLE prov_log_hashes (
                hash_index INTEGER NOT NULL CHECK (hash_index >= 0),
                hash BLOB NOT NULL CHECK (length(hash) = 32),
                log_id INTEGER NOT NULL REFERENCES prov_logs(id),
                PRIMARY KEY (log_id, hash_index)
            ) STRICT, WITHOUT ROWID;
            CREATE TABLE prov_log_checkpoints (
                tree_size INTEGER NOT NULL CHECK (tree_size > 0),
                note TEXT NOT NULL CHECK (note <> ''),
                log_id INTEGER NOT NULL REFERENCES prov_logs(id),
                PRIMARY KEY (log_id, tree_size)
            ) STRICT, WITHOUT ROWID;
            CREATE TABLE prov_log_subjects (
                id INTEGER NOT NULL PRIMARY KEY CHECK (id > 0),
                subject TEXT CHECK (subject <> '') CHECK (instr(subject, char(0)) = 0),
                subject_key BLOB NOT NULL CHECK (length(subject_key) = 32),
                salt BLOB CHECK (length(salt) = 32),
                log_id INTEGER NOT NULL REFERENCES prov_logs(id),
                analysis_id TEXT AS (CASE WHEN substr(subject, 1, 9) = 'analysis:' THEN substr(subject, 10) END) STORED
                    REFERENCES analyses(id) DEFERRABLE INITIALLY DEFERRED,
                UNIQUE (log_id, subject),
                UNIQUE (log_id, subject_key),
                CHECK ((subject IS NULL) = (salt IS NULL))
            ) STRICT, WITHOUT ROWID;
            CREATE INDEX idx_prov_log_subjects_analysis ON prov_log_subjects(analysis_id);
            CREATE TABLE prov_log_payloads (
                id INTEGER NOT NULL PRIMARY KEY CHECK (id > 0),
                leaf_index INTEGER NOT NULL CHECK (leaf_index >= 0),
                event TEXT CHECK (event <> ''),
                part INTEGER CHECK (part > 0),
                parts INTEGER,
                nonce BLOB NOT NULL CHECK (length(nonce) = 32),
                envelope TEXT NOT NULL CHECK (envelope <> ''),
                log_id INTEGER NOT NULL,
                subject_id INTEGER NOT NULL,
                UNIQUE (log_id, leaf_index),
                UNIQUE (subject_id, event, part),
                CHECK ((event IS NULL) = (part IS NULL) AND (event IS NULL) = (parts IS NULL)),
                CHECK (part <= parts)
            ) STRICT;
            CREATE TABLE prov_log_documents (
                sha256 TEXT NOT NULL CHECK (length(sha256) = 64 AND sha256 NOT GLOB '*[^0-9a-f]*')
                    CHECK (length(sha256) = length(CAST(sha256 AS BLOB))),
                document TEXT NOT NULL CHECK (document <> ''),
                analysis_id TEXT NOT NULL PRIMARY KEY REFERENCES analyses(id) ON DELETE CASCADE
            ) STRICT;

            CREATE TRIGGER trg_prov_logs_insert BEFORE INSERT ON prov_logs BEGIN
                SELECT RAISE(ABORT, 'prov_logs.id is not the next one')
                    WHERE NEW.id IS NOT (SELECT coalesce(max(id), 0) + 1 FROM prov_logs);
                SELECT RAISE(ABORT, 'prov_logs.origin is in the table already')
                    WHERE EXISTS (SELECT 1 FROM prov_logs WHERE origin = NEW.origin);
            END;
            CREATE TRIGGER trg_prov_log_leaves_insert BEFORE INSERT ON prov_log_leaves BEGIN
                SELECT RAISE(ABORT, 'prov_log_leaves.log_id is a closed log') WHERE EXISTS (SELECT 1 FROM prov_logs WHERE id > NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_leaves.leaf_index is not the next one of its log')
                    WHERE NEW.leaf_index IS NOT (SELECT coalesce(max(leaf_index), -1) + 1 FROM prov_log_leaves WHERE log_id = NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_leaves.subject_seq is not the next one of its subject')
                    WHERE NEW.subject_seq IS NOT (
                        SELECT coalesce(max(subject_seq), -1) + 1 FROM prov_log_leaves WHERE log_id = NEW.log_id AND subject_key = NEW.subject_key
                    );
                SELECT RAISE(ABORT, 'prov_log_leaves.prev_leaf_index is not the leaf before it, or that leaf is a redact')
                    WHERE NEW.prev_leaf_index IS NOT coalesce((
                        SELECT leaf_index FROM prov_log_leaves
                        WHERE log_id = NEW.log_id AND subject_key = NEW.subject_key AND subject_seq = NEW.subject_seq - 1 AND kind <> 'redact'
                    ), -1);
                SELECT RAISE(ABORT, 'prov_log_leaves.kind is a redact in the first leaf of its subject') WHERE NEW.kind = 'redact' AND NEW.subject_seq = 0;
            END;
            CREATE TRIGGER trg_prov_log_hashes_insert BEFORE INSERT ON prov_log_hashes BEGIN
                SELECT RAISE(ABORT, 'prov_log_hashes.log_id is a closed log') WHERE EXISTS (SELECT 1 FROM prov_logs WHERE id > NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_hashes.hash_index is not the next one of its log')
                    WHERE NEW.hash_index IS NOT (SELECT coalesce(max(hash_index), -1) + 1 FROM prov_log_hashes WHERE log_id = NEW.log_id);
            END;
            CREATE TRIGGER trg_prov_log_checkpoints_insert BEFORE INSERT ON prov_log_checkpoints BEGIN
                SELECT RAISE(ABORT, 'prov_log_checkpoints.log_id is a closed log') WHERE EXISTS (SELECT 1 FROM prov_logs WHERE id > NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_checkpoints.tree_size is not the size of its log')
                    WHERE NEW.tree_size IS NOT (SELECT coalesce(max(leaf_index), -1) + 1 FROM prov_log_leaves WHERE log_id = NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_checkpoints.tree_size is in the log already')
                    WHERE EXISTS (SELECT 1 FROM prov_log_checkpoints WHERE log_id = NEW.log_id AND tree_size = NEW.tree_size);
                SELECT RAISE(ABORT, 'prov_log_checkpoints.note does not start with the origin of its log and its tree_size')
                    WHERE NOT EXISTS (
                        SELECT 1 FROM prov_logs WHERE id = NEW.log_id AND instr(NEW.note, origin || char(10) || NEW.tree_size || char(10)) = 1
                    );
                SELECT RAISE(ABORT, 'prov_log_checkpoints.tree_size does not have each of its tree hashes, and no more')
                    WHERE (SELECT coalesce(max(hash_index), -1) + 1 FROM prov_log_hashes WHERE log_id = NEW.log_id) IS NOT (
                        SELECT sum(NEW.tree_size >> value) FROM json_each('[${Array.from({ length: 53 }, (_, level) => level).join()}]')
                    );
                SELECT RAISE(ABORT, 'prov_log_checkpoints.tree_size has a leaf with no entry')
                    WHERE EXISTS (
                        SELECT 1 FROM prov_log_leaves l WHERE l.log_id = NEW.log_id
                        AND l.leaf_index >= (SELECT coalesce(max(tree_size), 0) FROM prov_log_checkpoints WHERE log_id = NEW.log_id)
                        AND NOT EXISTS (SELECT 1 FROM prov_log_payloads p WHERE p.log_id = l.log_id AND p.leaf_index = l.leaf_index)
                    );
                SELECT RAISE(ABORT, 'prov_log_checkpoints.tree_size has a redact whose subject is not empty')
                    WHERE EXISTS (
                        SELECT 1 FROM prov_log_leaves l CROSS JOIN prov_log_subjects s ON s.log_id = l.log_id AND s.subject_key = l.subject_key
                        WHERE l.log_id = NEW.log_id AND l.kind = 'redact' AND s.subject IS NOT NULL
                        AND l.leaf_index >= (SELECT coalesce(max(tree_size), 0) FROM prov_log_checkpoints WHERE log_id = NEW.log_id)
                    );
            END;
            CREATE TRIGGER trg_prov_log_subjects_insert BEFORE INSERT ON prov_log_subjects BEGIN
                SELECT RAISE(ABORT, 'prov_log_subjects.log_id is a closed log') WHERE EXISTS (SELECT 1 FROM prov_logs WHERE id > NEW.log_id);
                SELECT RAISE(ABORT, 'prov_log_subjects.id is not the next one')
                    WHERE NEW.id IS NOT (SELECT coalesce(max(id), 0) + 1 FROM prov_log_subjects);
                SELECT RAISE(ABORT, 'prov_log_subjects.subject is empty in a new row') WHERE NEW.subject IS NULL;
                SELECT RAISE(ABORT, 'prov_log_subjects.subject is in the log already')
                    WHERE EXISTS (SELECT 1 FROM prov_log_subjects WHERE log_id = NEW.log_id AND subject = NEW.subject);
                SELECT RAISE(ABORT, 'prov_log_subjects.subject_key is in the log already')
                    WHERE EXISTS (SELECT 1 FROM prov_log_subjects WHERE log_id = NEW.log_id AND subject_key = NEW.subject_key);
            END;
            CREATE TRIGGER trg_prov_log_payloads_insert BEFORE INSERT ON prov_log_payloads BEGIN
                SELECT RAISE(ABORT, 'prov_log_payloads.id is not the next one')
                    WHERE NEW.id IS NOT (SELECT coalesce(max(id), 0) + 1 FROM prov_log_payloads);
                SELECT RAISE(ABORT, 'prov_log_payloads.leaf_index has an entry already')
                    WHERE EXISTS (SELECT 1 FROM prov_log_payloads WHERE log_id = NEW.log_id AND leaf_index = NEW.leaf_index);
                SELECT RAISE(ABORT, 'prov_log_payloads.part of its event is in the table already')
                    WHERE EXISTS (SELECT 1 FROM prov_log_payloads WHERE subject_id = NEW.subject_id AND event = NEW.event AND part = NEW.part);
                SELECT RAISE(ABORT, 'prov_log_payloads.parts is not the one of its event')
                    WHERE NEW.parts <> (SELECT parts FROM prov_log_payloads WHERE subject_id = NEW.subject_id AND event = NEW.event LIMIT 1);
                SELECT RAISE(ABORT, 'prov_log_payloads.subject_id is not the subject of its leaf, or that subject is empty')
                    WHERE NOT EXISTS (
                        SELECT 1 FROM prov_log_leaves l CROSS JOIN prov_log_subjects s ON s.id = NEW.subject_id
                        WHERE l.log_id = NEW.log_id AND l.leaf_index = NEW.leaf_index AND s.log_id = l.log_id AND s.subject_key = l.subject_key
                        AND s.subject IS NOT NULL
                    );
            END;

            CREATE TRIGGER trg_prov_logs_update BEFORE UPDATE ON prov_logs
                BEGIN SELECT RAISE(ABORT, 'prov_logs never changes a row'); END;
            CREATE TRIGGER trg_prov_log_leaves_update BEFORE UPDATE ON prov_log_leaves
                BEGIN SELECT RAISE(ABORT, 'prov_log_leaves never changes a row'); END;
            CREATE TRIGGER trg_prov_log_hashes_update BEFORE UPDATE ON prov_log_hashes
                BEGIN SELECT RAISE(ABORT, 'prov_log_hashes never changes a row'); END;
            CREATE TRIGGER trg_prov_log_checkpoints_update BEFORE UPDATE ON prov_log_checkpoints
                BEGIN SELECT RAISE(ABORT, 'prov_log_checkpoints never changes a row'); END;
            CREATE TRIGGER trg_prov_log_subjects_update BEFORE UPDATE ON prov_log_subjects BEGIN
                SELECT RAISE(ABORT, 'prov_log_subjects changes a row only when it empties the subject')
                    WHERE NEW.subject IS NOT NULL OR (NEW.id, NEW.subject_key, NEW.log_id) IS NOT (OLD.id, OLD.subject_key, OLD.log_id);
                SELECT RAISE(ABORT, 'prov_log_subjects empties a subject only after a redact in the open log and the delete of each other entry')
                    WHERE NOT EXISTS (
                        SELECT 1 FROM (
                            SELECT l.kind, l.log_id, l.leaf_index
                            FROM prov_log_subjects s CROSS JOIN prov_log_leaves l ON l.log_id = s.log_id AND l.subject_key = s.subject_key
                            WHERE s.log_id = (SELECT max(id) FROM prov_logs) AND s.subject = OLD.subject AND s.analysis_id IS NOT NULL
                            ORDER BY l.subject_seq DESC LIMIT 1
                        ) head
                        WHERE head.kind = 'redact' AND NOT EXISTS (
                            SELECT 1 FROM prov_log_payloads WHERE subject_id = OLD.id AND (log_id, leaf_index) <> (head.log_id, head.leaf_index)
                        )
                    );
                SELECT RAISE(ABORT, 'prov_log_subjects empties a subject in the open log last')
                    WHERE OLD.log_id = (SELECT max(id) FROM prov_logs) AND EXISTS (
                        SELECT 1 FROM prov_logs g CROSS JOIN prov_log_subjects s ON s.log_id = g.id AND s.subject = OLD.subject WHERE g.id < OLD.log_id
                    );
            END;
            CREATE TRIGGER trg_prov_log_payloads_update BEFORE UPDATE ON prov_log_payloads
                BEGIN SELECT RAISE(ABORT, 'prov_log_payloads never changes a row'); END;
            CREATE TRIGGER trg_prov_logs_delete BEFORE DELETE ON prov_logs
                BEGIN SELECT RAISE(ABORT, 'prov_logs never deletes a row'); END;
            CREATE TRIGGER trg_prov_log_leaves_delete BEFORE DELETE ON prov_log_leaves
                BEGIN SELECT RAISE(ABORT, 'prov_log_leaves never deletes a row'); END;
            CREATE TRIGGER trg_prov_log_hashes_delete BEFORE DELETE ON prov_log_hashes
                BEGIN SELECT RAISE(ABORT, 'prov_log_hashes never deletes a row'); END;
            CREATE TRIGGER trg_prov_log_checkpoints_delete BEFORE DELETE ON prov_log_checkpoints
                BEGIN SELECT RAISE(ABORT, 'prov_log_checkpoints never deletes a row'); END;
            CREATE TRIGGER trg_prov_log_subjects_delete BEFORE DELETE ON prov_log_subjects
                BEGIN SELECT RAISE(ABORT, 'prov_log_subjects never deletes a row'); END;
            CREATE TRIGGER trg_prov_log_payloads_delete BEFORE DELETE ON prov_log_payloads BEGIN
                SELECT RAISE(ROLLBACK, 'prov_log_payloads deletes a row only after a redact of its analysis in the open log, and never the redact')
                    WHERE (
                        SELECT l.kind = 'redact' AND (l.log_id, l.leaf_index) <> (OLD.log_id, OLD.leaf_index)
                        FROM prov_log_subjects s CROSS JOIN prov_log_leaves l ON l.log_id = s.log_id AND l.subject_key = s.subject_key
                        WHERE s.log_id = (SELECT max(id) FROM prov_logs) AND s.subject = (SELECT subject FROM prov_log_subjects WHERE id = OLD.subject_id)
                        AND s.analysis_id IS NOT NULL ORDER BY l.subject_seq DESC LIMIT 1
                    ) IS NOT 1;
            END;
        `,
    },
    {
        // `deleted_analyses` holds each deleted analysis whose text can still be in the free pages of this file or in its WAL. Its
        // form is the one of `deleted_projects`. An earlier CLI deleted analyses and left their text in the free pages. No row names
        // them, thus the first row stands for all of them.
        version: 22,
        up: `
            CREATE TABLE deleted_analyses (
                id TEXT NOT NULL PRIMARY KEY CHECK (id <> ''),
                created_at INTEGER NOT NULL CHECK (typeof(created_at) = 'integer' AND created_at >= 0)
            );
            INSERT INTO deleted_analyses (id, created_at) VALUES ('before-this-table', 0);
        `,
    },
];

/** The most skipped inputs that one log line of migration 14 names. The line also gives the count of each one. */
const SKIPPED_INPUTS_LOGGED = 100;

/** Why the code step of migration 14 made no item of an input: its absolute path is not known, or it is a root. */
type SkippedInputReason = "anchor_row_gone" | "anchor_path_not_absolute" | "raw_path_not_absolute" | "root_path";

/**
 * The entry trigger: it refuses an insert whose key is a prefix of a key of its source, or has such a key as a prefix, a
 * tombstone included. Migration 14 makes it after its inserts, with the test of step 6. The first test is a range of
 * `uq_source_items_entry` (no `LIKE` and no `GLOB`, thus a `%`, `_`, `*`, or `[` of a name is only a character), and the
 * second reads the one key at or below the new key: the strings that start with a prefix are one range, and the
 * trigger refused each key between a prefix and a string under it. The clause on the path leaves out only the live row
 * of the path of a live insert, because a `BEFORE INSERT` trigger runs before the upsert of `addItems` finds that row.
 */
const ENTRY_TRIGGER = `
    CREATE TRIGGER trg_source_items_entry_insert BEFORE INSERT ON source_items
    WHEN (
      EXISTS (SELECT 1 FROM source_items e
            WHERE e.source_id = NEW.source_id
            AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
            AND e.entry_key >= NEW.entry_key
            AND e.entry_key < substr(NEW.entry_key, 1, length(NEW.entry_key) - 1) || '0')
      OR substr(NEW.entry_key, 1, length((SELECT e.entry_key FROM source_items e
            WHERE e.source_id = NEW.source_id AND e.entry_key <= NEW.entry_key
            AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
            ORDER BY e.entry_key DESC LIMIT 1)))
         = (SELECT e.entry_key FROM source_items e
            WHERE e.source_id = NEW.source_id AND e.entry_key <= NEW.entry_key
            AND (e.path <> NEW.path OR e.removed_at IS NOT NULL OR NEW.removed_at IS NOT NULL)
            ORDER BY e.entry_key DESC LIMIT 1))
    BEGIN SELECT RAISE(ABORT, 'source_items.entry overlaps an entry of its source'); END;
`;

type FolderHome = { id: string; name: string; anchorId: string | null; home: string };

type InputRow = {
    path: string;
    is_dir: number;
    analysis_id: string;
    anchor_id: string | null;
    cached_path: string | null;
    project_id: string;
    created_at: number;
};

/** The entries of the Local files source of one project that the code step makes. */
type SourceInMemory = { id: string; keys: EntryKeys; mounts: Map<string, string>; paths: Set<string> };

const MIGRATION_ITEM_CHUNK = 1000;

type BackfillItem = { id: string; createdAt: number; path: string; entry: string; key: string; isDir: number; sourceId: string };

/**
 * The code step of migration 14. Each statement reads or writes through `db`, in the transaction of the migration. The
 * order matters under the immediate foreign keys: a project row comes before the analyses that name it, the projects
 * of the analyses come before the read of the inputs, each source row comes before its items, and `analysis_inputs`
 * goes last. Missing references and unresolved paths from hand edits have recovery paths. If the code cannot
 * allocate a free mount, the transaction rolls back before the legacy inputs are dropped.
 */
function moveInputsIntoItems(db: Database): void {
    const log = getLogger("db");
    const now = Date.now();

    // Step 1: the folders of the analyses with no project or with a project row that is gone, in the order of the
    // anchor id, which is time-sortable, thus an older folder keeps its name. An anchor whose row is gone gives a project
    // with no home, because a value would fail the foreign key.
    const homes = db
        .query<{ anchor_id: string; cached_path: string | null }, []>(
            `SELECT h.anchor_id, n.cached_path
             FROM (SELECT DISTINCT a.anchor_id FROM analyses a
                   WHERE a.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = a.project_id)) h
             LEFT JOIN anchors n ON n.id = h.anchor_id
             ORDER BY h.anchor_id`,
        )
        .all();

    // Steps 2 and 3: the names come from one read of the taken names. The name rule applies to the base name of the
    // cached path in the form of that path, and to the empty string when the anchor row is gone.
    const taken = new Set(
        db
            .query<{ name: string }, []>("SELECT name FROM projects")
            .all()
            .map((row) => row.name),
    );
    const made: FolderHome[] = homes.map((home) => {
        const base = projectNameFromFolder(pathBaseName(home.cached_path ?? ""));
        let name = base;
        for (let n = 2; taken.has(name); n += 1) name = `${base} (${n})`;
        taken.add(name);
        return { id: randomUUIDv7(), name, anchorId: home.cached_path === null ? null : home.anchor_id, home: home.anchor_id };
    });
    if (made.length > 0) {
        const json = JSON.stringify(made);
        db.query(
            `INSERT INTO projects (id, created_at, updated_at, name, description, tags, anchor_id)
             SELECT r.value ->> 'id', ?1, ?1, r.value ->> 'name', NULL, '', r.value ->> 'anchorId' FROM json_each(?2) r`,
        ).run(now, json);
        db.query(
            `UPDATE analyses SET project_id = h.value ->> 'id' FROM json_each(?1) h
             WHERE analyses.anchor_id = h.value ->> 'home'
               AND (analyses.project_id IS NULL OR NOT EXISTS (SELECT 1 FROM projects p WHERE p.id = analyses.project_id))`,
        ).run(json);
    }

    // Step 4: a home for each project with no home, when its analyses are all in one anchor that has a row and no folder
    // project, and that anchor holds no analysis of another project. Two projects cannot get one anchor, because each of
    // them would hold each analysis of that anchor.
    db.query(
        `UPDATE projects SET updated_at = ?1, anchor_id = h.anchor_id
         FROM (SELECT project_id, MIN(anchor_id) AS anchor_id FROM analyses
               GROUP BY project_id HAVING COUNT(DISTINCT anchor_id) = 1) h
         WHERE projects.id = h.project_id
           AND projects.anchor_id IS NULL
           AND EXISTS (SELECT 1 FROM anchors n WHERE n.id = h.anchor_id)
           AND NOT EXISTS (SELECT 1 FROM projects p2 WHERE p2.anchor_id = h.anchor_id)
           AND NOT EXISTS (SELECT 1 FROM analyses o WHERE o.anchor_id = h.anchor_id AND o.project_id <> h.project_id)`,
    ).run(now);

    // Step 5: the oldest input of a source folder gets first choice of the mount name. Bound each write
    // batch while keeping the allocated keys, mounts, and paths across batches.
    const inputs = db.prepare<InputRow, []>(
        `SELECT i.path, i.is_dir, i.analysis_id, i.anchor_id, n.cached_path, a.project_id, a.created_at
         FROM analysis_inputs i JOIN analyses a ON a.id = i.analysis_id LEFT JOIN anchors n ON n.id = i.anchor_id
         ORDER BY a.created_at, i.rowid`,
    );
    const insertSources = db.prepare(
        `INSERT INTO sources (id, created_at, updated_at, kind, project_id)
         SELECT value ->> 'id', ?1, ?1, 'local', value ->> 'projectId' FROM json_each(?2)`,
    );
    const insertItems = db.prepare(
        `INSERT INTO source_items (id, created_at, updated_at, path, entry, entry_key, is_dir, source_id)
         SELECT value ->> 'id', value ->> 'createdAt', value ->> 'createdAt', value ->> 'path',
                value ->> 'entry', value ->> 'key', value ->> 'isDir', value ->> 'sourceId'
         FROM json_each(?)`,
    );
    const sourceBatch: { id: string; projectId: string }[] = [];
    const itemBatch: BackfillItem[] = [];
    function flushItems(): void {
        if (sourceBatch.length > 0) insertSources.run(now, JSON.stringify(sourceBatch));
        insertItems.run(JSON.stringify(itemBatch));
        sourceBatch.length = 0;
        itemBatch.length = 0;
    }
    const sources = new Map<string, SourceInMemory>();
    const fileFolders = new Map<string, ReturnType<typeof folderMount>>();
    const skipped: { analysisId: string; anchorId: string | null; path: string; reason: SkippedInputReason }[] = [];
    let skippedCount = 0;
    for (const input of inputs.iterate()) {
        const resolved = resolveInputPath(input.path, input.anchor_id, input.cached_path);
        if (resolved.type === "skipped") {
            skippedCount += 1;
            if (skipped.length < SKIPPED_INPUTS_LOGGED) {
                skipped.push({ analysisId: input.analysis_id, anchorId: input.anchor_id, path: input.path, reason: resolved.reason });
            }
            continue;
        }
        let source = sources.get(input.project_id);
        if (source === undefined) {
            source = { id: randomUUIDv7(), keys: new EntryKeys(), mounts: new Map(), paths: new Set() };
            sourceBatch.push({ id: source.id, projectId: input.project_id });
            sources.set(input.project_id, source);
        }
        if (source.paths.has(resolved.path)) continue;
        source.paths.add(resolved.path);
        const id = randomUUIDv7();
        const isDir = input.is_dir === 1;
        const folder = isDir ? resolved.path : parentPathOf(resolved.path);
        const mount = (isDir ? undefined : fileFolders.get(folder)) ?? folderMount(resolved.path, isDir);
        if (!isDir) fileFolders.set(folder, mount);
        const decided = chooseSourceEntry({ id, path: resolved.path, isDir }, mount, source);
        itemBatch.push({ id, createdAt: input.created_at, path: resolved.path, ...decided, isDir: isDir ? 1 : 0, sourceId: source.id });
        if (itemBatch.length === MIGRATION_ITEM_CHUNK) flushItems();
    }
    inputs.finalize();
    if (itemBatch.length > 0) flushItems();
    insertSources.finalize();
    insertItems.finalize();
    if (skippedCount > 0) {
        log.warn({ count: skippedCount, inputs: skipped }, "migration 14 made no item of these inputs, because their absolute path is not known");
    }

    // Step 6: no key of a source is a prefix of another key of that source. Two keys that are next to each other in the
    // order of the source show an overlap, by the interval rule. A row is an error of the clash rule in the code, thus the
    // migration rolls back. The trigger comes after the test, and guards each later insert.
    const overlap = db
        .query<{ k: string }, []>(
            `SELECT k FROM (SELECT entry_key AS k, lead(entry_key) OVER (PARTITION BY source_id ORDER BY entry_key) AS n FROM source_items)
             WHERE substr(n, 1, length(k)) = k LIMIT 1`,
        )
        .get();
    if (overlap !== null) throw new Error(`migration 14 made an entry that is a prefix of another entry: ${overlap.k}`);
    db.run(ENTRY_TRIGGER);

    // Step 7: no table refers to `analysis_inputs`, thus the drop deletes no other row.
    db.run("DROP TABLE analysis_inputs");
}

/**
 * The absolute path of an input with no read of the disk, in its canonical form: an anchored path against the cached
 * path of its anchor, and a raw path alone, each in its own form (`path.posix` or `path.win32`). An anchored `.` gives
 * the folder of its anchor. A root has no base name, thus no entry.
 */
function resolveInputPath(
    path: string,
    anchorId: string | null,
    anchorPath: string | null,
): { type: "resolved"; path: string } | { type: "skipped"; reason: SkippedInputReason } {
    if (anchorId !== null) {
        if (anchorPath === null) return { type: "skipped", reason: "anchor_row_gone" };
        if (pathFormOf(anchorPath) === null) return { type: "skipped", reason: "anchor_path_not_absolute" };
        const resolved = canonicalPath(path, anchorPath);
        if (resolved === null) return { type: "skipped", reason: "anchor_path_not_absolute" };
        return isRootPath(resolved) ? { type: "skipped", reason: "root_path" } : { type: "resolved", path: resolved };
    }
    const resolved = canonicalPath(path);
    if (resolved === null) return { type: "skipped", reason: "raw_path_not_absolute" };
    return isRootPath(resolved) ? { type: "skipped", reason: "root_path" } : { type: "resolved", path: resolved };
}

/** The instance lock that the runner holds while it reads the version again, copies the database, and migrates. */
const MIGRATE_LOCK_KEY = "db-migrate";

/** The migration before which the runner copies the database. Migration 14 drops `analysis_inputs`, which an older CLI reads. */
const COPY_BEFORE_VERSION = 14;

/** The longest wait for the migration lock. It stays below the 30 s that a client waits for the start of a server. */
const MIGRATE_LOCK_WAIT_MS = 20_000;

/** The interval between two tries of the migration lock. */
const MIGRATE_LOCK_RETRY_MS = 100;

/** What {@link runMigrations} takes from outside the database: the copy, the clock, and the wait. A test substitutes them. */
export type MigrateOpts = {
    /** Writes a copy of the database to the new file `target`. A throw is a failed copy. */
    copyDatabase: (db: Database, target: string) => void;
    /** Blocks the thread for `ms`. The runner is synchronous, because `db()` is. */
    sleepSync: (ms: number) => void;
    /** The time in epoch milliseconds. */
    now: () => number;
};

/** The production options of {@link runMigrations}. */
export const DEFAULT_MIGRATE_OPTS: MigrateOpts = {
    copyDatabase: (db, target) => {
        // The path is bound, never interpolated, because a data root can hold a quote.
        db.query("VACUUM INTO ?").run(target);
    },
    sleepSync: (ms) => {
        Bun.sleepSync(ms);
    },
    now: () => Date.now(),
};

/**
 * Applies each pending migration of `migrations`, in the order of its version, each in one `IMMEDIATE`
 * transaction with its code step. It refuses a database that {@link supportedVersion} refuses.
 *
 * A database with no pending migration takes no lock and writes no file: the version only grows, thus the read
 * outside the lock never skips a pending migration. Else the runner holds the instance lock `db-migrate`, and
 * reads the version again under it, thus two processes that start together apply a migration once. Inside each
 * transaction it reads the version a third time, because the lock fails open on a lock folder that it cannot
 * write. Before migration 14, a database at version 1 to 13 gets the copy `<file>.pre-14`, the rollback of the
 * upgrade, and a failed copy applies no migration.
 */
export function runMigrations(db: Database, migrations: Migration[], opts: MigrateOpts = DEFAULT_MIGRATE_OPTS): Result<void, DbError> {
    let supported: Result<number, DbError>;
    try {
        supported = supportedVersion(db, migrations);
        if (supported.isErr()) return err(supported.error);
        db.run(`
            CREATE TABLE IF NOT EXISTS _migrations (
                version INTEGER PRIMARY KEY,
                applied_at INTEGER NOT NULL
            )
        `);
    } catch (cause) {
        return err({ type: "migration_failed", message: "the read of the schema version failed", cause });
    }
    const version = supported.value;
    if (!migrations.some((m) => m.version > version)) return ok(undefined);

    return waitForMigrateLock(db, opts)
        .orElse((timeout) => refuseNewer(db, migrations).andThen(() => err(timeout)))
        .andThen(() => {
            try {
                return migrateUnderLock(db, migrations, opts);
            } finally {
                releaseInstanceLock(MIGRATE_LOCK_KEY);
            }
        });
}

/** The refusal of {@link supportedVersion} for the runner, which reads the version again after a newer process can have migrated. */
function refuseNewer(db: Database, migrations: Migration[]): Result<void, DbError> {
    try {
        return supportedVersion(db, migrations).map(() => undefined);
    } catch (cause) {
        return err({ type: "migration_failed", message: "the read of the schema version failed", cause });
    }
}

/**
 * The schema version of `db`, or the refusal of a version above the newest of `migrations`: a newer CLI wrote that
 * database, and its schema can lack what this CLI reads. It writes nothing. A read that fails throws, as SQLite does.
 * A caller that holds a prepared read of the version gives `version`.
 */
export function supportedVersion(db: Database, migrations: Migration[], version: number = appliedVersion(db)): Result<number, DbError> {
    const newest = Math.max(0, ...migrations.map((m) => m.version));
    if (version <= newest) return ok(version);
    return err({
        type: "schema_too_new",
        message:
            `The database ${printable(db.filename)} has the schema version ${version}, but this Inflexa supports only up to version ${newest}. ` +
            "A newer Inflexa wrote it. Run `inflexa upgrade`, then start Inflexa again",
        cause: null,
    });
}

/** The greatest version that `_migrations` holds, or 0, also when the table does not exist. */
function appliedVersion(db: Database): number {
    if (db.query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = '_migrations'").get() === null) return 0;
    return db.query<{ v: number | null }, []>("SELECT MAX(version) AS v FROM _migrations").get()?.v ?? 0;
}

/**
 * Takes the migration lock, and tries again each 100 ms for at most 20 s. The lock function does not wait: it
 * answers at once while a live process holds the key, and it reclaims the key of a holder that died.
 */
function waitForMigrateLock(db: Database, opts: MigrateOpts): Result<void, DbError> {
    const deadline = opts.now() + MIGRATE_LOCK_WAIT_MS;
    for (;;) {
        const outcome = acquireInstanceLock(MIGRATE_LOCK_KEY);
        if (outcome.acquired) return ok(undefined);
        if (opts.now() >= deadline) {
            const holder = outcome.holderHost === undefined ? `process ${outcome.holderPid}` : `process ${outcome.holderPid} on ${outcome.holderHost}`;
            return err({
                type: "migration_failed",
                message: `${holder} migrates ${basename(db.filename)}; start inflexa again after it ends`,
                cause: null,
            });
        }
        opts.sleepSync(MIGRATE_LOCK_RETRY_MS);
    }
}

/** The steps of the runner under the migration lock: the version again, the copy, then each pending migration. */
function migrateUnderLock(db: Database, migrations: Migration[], opts: MigrateOpts): Result<void, DbError> {
    let version: number;
    try {
        version = appliedVersion(db);
    } catch (cause) {
        return err({ type: "migration_failed", message: "the read of the schema version failed", cause });
    }

    const copies = version >= 1 && version < COPY_BEFORE_VERSION && migrations.some((m) => m.version === COPY_BEFORE_VERSION);
    // An in-memory database has no file to copy, and holds nothing that outlives the process.
    if (copies && db.filename !== "" && db.filename !== ":memory:") {
        const copied = copyBeforeMigration(db, opts);
        if (copied.isErr()) return err(copied.error);
    }

    for (const m of [...migrations].sort((a, b) => a.version - b.version)) {
        if (m.version <= version) continue;
        try {
            db.transaction(() => {
                if (appliedVersion(db) >= m.version) return;
                db.run(m.up);
                m.run?.(db);
                db.query("INSERT INTO _migrations (version, applied_at) VALUES (?, ?)").run(m.version, opts.now());
            }).immediate();
        } catch (cause) {
            return err({ type: "migration_failed", message: `migration ${m.version} failed, and the database stays at its last version`, cause });
        }
    }
    // A newer process can migrate while this one waits for the lock, or beside it when the lock fails open.
    return refuseNewer(db, migrations);
}

/**
 * Writes the copy `<file>.pre-14` of the database: `VACUUM INTO` a partial file under a new name, a read of its
 * version, a sync of its content, then a rename and a sync of the folder. The partial name is new at each attempt, because `VACUUM INTO`
 * refuses a target that exists, thus the partial file of a crash does not block the next attempt. A copy at version
 * 14 is no rollback: only a lock that failed open lets another process commit migration 14 before the copy, and then
 * the runner removes the partial file and keeps the earlier copy.
 */
function copyBeforeMigration(db: Database, opts: MigrateOpts): Result<void, DbError> {
    const file = db.filename;
    const dir = dirname(file);
    const copyName = `${basename(file)}.pre-${COPY_BEFORE_VERSION}`;
    const copyPath = join(dir, copyName);

    // A partial file of a crash is as large as the database, and on a full disk it makes each later copy fail. A
    // lock that failed open writes no lock file, and then another process can write its own partial file now.
    if (instanceLockHolder(MIGRATE_LOCK_KEY) === process.pid) removeStalePartials(dir, copyName);

    const partial = join(dir, `${copyName}.${randomUUIDv7()}.partial`);
    try {
        opts.copyDatabase(db, partial);
        const copied = new Database(partial, { readonly: true });
        let copiedVersion: number;
        try {
            copiedVersion = appliedVersion(copied);
        } finally {
            copied.close();
        }
        if (copiedVersion < COPY_BEFORE_VERSION) {
            // `VACUUM INTO` syncs the content of the copy only from SQLite 3.40, and macOS 13 has 3.39. A sync on Windows needs write access.
            const fd = openSync(partial, "r+");
            try {
                fsyncSync(fd);
            } finally {
                closeSync(fd);
            }
            renameSync(partial, copyPath);
            // Without this sync, a power loss after the commit of migration 14 can leave no `.pre-14` copy.
            // A file system that has no flush of a folder gives no error and keeps that risk, else no start on it could migrate.
            const synced = syncFolderResult(dir, "sync the folder of the database copy");
            if (synced.isErr()) {
                const { cause } = synced.error;
                return err({
                    type: "migration_failed",
                    message: `the copy of ${file} is written at ${copyPath}, but the folder ${dir} did not sync, and no migration ran (${messageOf(cause)}). Start inflexa again`,
                    cause,
                });
            }
        } else rmSync(partial, { force: true });
        return ok(undefined);
    } catch (cause) {
        try {
            rmSync(partial, { force: true });
        } catch (removeCause) {
            getLogger("db").warn({ err: removeCause, path: partial }, "the partial copy of a failed migration could not be removed");
        }
        return err({
            type: "migration_failed",
            message:
                `the copy of ${file} to ${copyPath} failed, and no migration ran (${messageOf(cause)}). ` +
                `The copy needs up to ${copyBound(file)} bytes of free space in ${dir} (the size of ${basename(file)} and its WAL). ` +
                "Free that space, then start inflexa again",
            cause,
        });
    }
}

/** The bytes that a copy of `file` can take at most: the file and its WAL, because `VACUUM INTO` writes only the pages in use. */
function copyBound(file: string): number {
    let bytes = 0;
    for (const path of [file, `${file}-wal`]) {
        try {
            bytes += statSync(path).size;
        } catch {
            // An absent WAL holds no page.
        }
    }
    return bytes;
}

/** Removes each `<copyName>.<id>.partial` of `dir`, and logs each one at `warn` with its path and size. A file that does not go stays, with a log line. */
function removeStalePartials(dir: string, copyName: string): void {
    const log = getLogger("db");
    let names: string[];
    try {
        names = readdirSync(dir);
    } catch (cause) {
        log.warn({ err: cause, dir }, "the folder of the database could not be read for partial copies");
        return;
    }
    for (const name of names) {
        if (!name.startsWith(`${copyName}.`) || !name.endsWith(".partial")) continue;
        const path = join(dir, name);
        try {
            const bytes = statSync(path).size;
            rmSync(path, { force: true });
            log.warn({ path, bytes }, "removed the partial copy of an earlier migration that did not end");
        } catch (cause) {
            log.warn({ err: cause, path }, "the partial copy of an earlier migration could not be removed");
        }
    }
}
