/**
 * Record each staged file of a source: its version tag, its size, the SHA-256 of its bytes, and its staged time from
 * the database clock. An embedder writes the rows in its own transactions, and the reconcile of a step reads the hash
 * of a project read from them.
 *
 * `path` is `COLLATE "C"`, thus the records of a source are one range of the key, and the records under a path are
 * one range of that range. The checks refuse each path that the staging rule refuses: a path that is not relative, a
 * segment that is empty, `.`, or `..`, a path of more than 1024 bytes, and a control character, a line or paragraph
 * separator, a bidi format character, a byte order mark, or a backslash. A text value of a UTF-8 database is valid
 * UTF-8 already. A hash and a staged time are both set or both NULL, thus a record with a hash always has the time
 * that the reconcile compares with the start of a step.
 *
 * The table is new, thus its key locks nothing that a host writes.
 */

import { sql } from "kysely";
import type { Migration } from "kysely/migration";

const REFUSED_CHARACTERS = String.raw`[\u0001-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\u200e\u200f\u061c\ufeff\\]`;

const BAD_SEGMENT = String.raw`(^|/)(\.{1,2})?(/|$)`;

export const recordTheStagedFilesOfTheSources: Migration = {
    async up(db) {
        await sql
            .raw(
                `CREATE TABLE IF NOT EXISTS cortex_source_files (
                    source_id TEXT NOT NULL
                        CONSTRAINT cortex_source_files_source_id_check
                        CHECK (source_id ~ '^[A-Za-z0-9_.-]+$' AND source_id NOT IN ('.', '..', 'project')),
                    path TEXT COLLATE "C" NOT NULL
                        CONSTRAINT cortex_source_files_path_check
                        CHECK (octet_length(path) <= 1024 AND path !~ '${BAD_SEGMENT}' AND path !~ '${REFUSED_CHARACTERS}'),
                    version_tag TEXT NOT NULL,
                    size_bytes BIGINT NOT NULL CONSTRAINT cortex_source_files_size_check CHECK (size_bytes >= 0),
                    sha256 TEXT CONSTRAINT cortex_source_files_sha256_check CHECK (sha256 ~ '^[0-9a-f]{64}$'),
                    staged_at TIMESTAMPTZ,
                    CONSTRAINT cortex_source_files_staged_check CHECK ((sha256 IS NULL) = (staged_at IS NULL)),
                    PRIMARY KEY (source_id, path)
                )`,
            )
            .execute(db);
    },
};
