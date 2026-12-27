/** What the profile of an index root wrote, as a test compares it. */

import type { Querier } from "../../state/db.js";

export type ProfileWords = {
    readonly target: "item" | "group" | "dimension";
    /** The listed path of a file, else the key of the group or of the dimension. */
    readonly key: string;
    readonly name: string | null;
    readonly title: string | null;
    readonly words: string | null;
    readonly embedded: boolean;
};

/** The groups and the dimensions of an index root, and the words of a profile on the files that it lists, by key. */
export async function profileWordsOf(q: Querier, indexRootId: string): Promise<ProfileWords[]> {
    const { rows } = await q.query<ProfileWords>({
        text: `SELECT * FROM (
                   SELECT g.target, g.key, g.name, NULL AS title, g.words, g.embedding IS NOT NULL AS embedded
                   FROM cortex_group_notes g WHERE g.index_root_id = $1
                   UNION ALL
                   SELECT n.target, l.path, NULL, n.title, n.words, n.embedding IS NOT NULL
                   FROM cortex_file_notes n JOIN cortex_listed_files l ON l.file_key = n.file_key
                   WHERE l.index_root_id = $1 AND n.index_root_id IS NOT NULL) AS w
               ORDER BY w.key COLLATE "C"`,
        values: [indexRootId],
    });
    return rows;
}
