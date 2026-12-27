/** The words of a stored profile that the planner reads after the upgrade that splits the listing from the words. */

import { afterEach, beforeEach, describe, expect, it } from "bun:test";

import { makeWorkflowTable, newDatabase, type OwnDatabase } from "../../__tests__/setup/own-database.js";
import { fileItem, groupItem, overview, profileResult } from "../../contracts/__fixtures__/data-profile.js";
import { readBoundedIndexRootProfiles } from "../../state/index-root-profiles.js";
import { initCortexState } from "../../state/init.js";
import { migrateTo } from "../../state/test/migration-replay.js";
import { buildIndexRootProfilesOrientation } from "../data-profile-orientation.js";

const BEFORE_THE_SPLIT = "20261226210000_keep_the_regions_of_a_file";
const SHEET = "meta/samples.csv";

const RESULT = JSON.stringify(
    profileResult(
        [
            fileItem(`/project/d1/${SHEET}`, { description: "The samples.", kind: "sample-sheet", watchOut: "Sample S7 is small" }),
            groupItem("reads", "/project/d1/raw/{}.fastq", { description: "The raw reads.", kind: "reads" }, { members: 2, files: 2 }),
        ],
        { overview: overview({ summary: "Bulk RNA-seq of skin." }) },
    ),
);

describe("the profile that the planner reads after the upgrade", () => {
    let database: OwnDatabase;

    beforeEach(async () => {
        database = await newDatabase();
    });

    afterEach(async () => {
        await database.drop();
    });

    async function plannerText(listed: readonly { readonly path: string; readonly key: string | null }[]): Promise<string> {
        const { pool } = database;
        await makeWorkflowTable(pool);
        await migrateTo(pool, BEFORE_THE_SPLIT);
        // A stored target of the earlier release has no `fileKey`.
        await pool.query(
            `INSERT INTO cortex_index_root_profiles (index_root_id, status, started_at, completed_at, result) VALUES ('d1', 'completed', now(), now(), $1::jsonb)`,
            [RESULT.replaceAll('"fileKey":null,', "").replaceAll(',"fileKey":null', "")],
        );
        await pool.query(
            `INSERT INTO cortex_items (owner_kind, owner_id, path, origin, shape, size_bytes, version, modified_at, file_id)
             SELECT 'index_root', 'd1', path, 'listed', 'file', 1, 'v1', now(), key FROM unnest($1::text[], $2::text[]) AS i(path, key)`,
            [listed.map(({ path }) => path), listed.map(({ key }) => key)],
        );
        await initCortexState(pool);
        const [row] = (await readBoundedIndexRootProfiles(pool, ["d1"], 4, [{ indexRootId: "d1", protected: false }]))._unsafeUnwrap();
        if (row === undefined) throw new Error("no profile");
        return buildIndexRootProfilesOrientation([{ ...row, name: "Skin" }]) ?? "";
    }

    for (const key of ["k-sheet", null]) {
        it(`has the words of each file and group that the drive listed before it, ${key === null ? "also for a file with no key" : "for a file with a key"}`, async () => {
            const text = await plannerText([
                { path: SHEET, key },
                { path: "raw/s1.fastq", key: null },
            ]);
            for (const words of ["Bulk RNA-seq of skin.", "The samples.", "Sample S7 is small", "The raw reads."]) expect(text).toContain(words);
        });
    }
});
