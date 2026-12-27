import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { presentFirst } from "../lib/present.js";
import { HARNESS_PROVIDER_NAMESPACE, SYNTHETIC_MESSAGE_KEY } from "./ai-sdk-message-storage.js";
import type {
    FindingNeighborhoodsTooLarge,
    FindingRef,
    MemoryAuthor,
    MemoryConfidence,
    MemoryEntry,
    MemoryEntryOrigin,
    MemoryEntryType,
    MemoryFindingVerdict,
    MemoryLink,
    UserPreference,
} from "./port.js";

export type NewAnalysisEntryRow = {
    readonly id: string;
    readonly type: MemoryEntryType;
    readonly title?: string;
    readonly text: string;
    readonly verdict?: MemoryFindingVerdict;
    readonly confidence: MemoryConfidence;
    readonly origin: MemoryEntryOrigin;
    readonly author: MemoryAuthor;
    readonly links: readonly MemoryLink[];
};

export type AppendAnalysisEntriesResult =
    | { readonly kind: "ok"; readonly entryIds: readonly string[]; readonly replayed: boolean }
    | { readonly kind: "unknown_link_target"; readonly target: string }
    | { readonly kind: "invalid_quote_turn"; readonly target: string }
    | { readonly kind: "unknown_run"; readonly runId: string };

export type AppendUserPreferencesResult =
    | { readonly kind: "ok"; readonly ids: readonly string[]; readonly replayed: boolean }
    | { readonly kind: "unknown_target"; readonly target: string };

type WriteScope = { readonly analysisId?: string; readonly orgId?: string; readonly userId?: string };

type WriteRow = {
    readonly analysis_id: string | null;
    readonly org_id: string | null;
    readonly user_id: string | null;
    readonly entry_ids: string[];
};

function lockAndReadWrite(
    client: TransactionQuerier,
    op: string,
    scope: WriteScope,
    callKey: string | undefined,
): ResultAsync<readonly string[] | null, DbError> {
    const { analysisId, orgId, userId } = scope;
    const lockKey = JSON.stringify(["memory", analysisId ?? null, orgId ?? null, userId ?? null]);
    // Thread locks use signed 32-bit keys in the bigint space. Move scope keys out of that range.
    // Read the ledger in the next statement so its snapshot includes writes committed while the lock was waiting.
    return tryQuery(`${op}.lock`, () =>
        client.query(
            `SELECT pg_advisory_xact_lock(CASE WHEN scope.key BETWEEN -2147483648 AND 2147483647
                                             THEN scope.key + 4294967296 ELSE scope.key END),
                    CASE WHEN $2::text IS NOT NULL THEN pg_advisory_xact_lock(1296387407, hashtext($2)) END
             FROM (SELECT hashtextextended($1, 0) AS key) scope`,
            [lockKey, callKey ?? null],
        ),
    ).andThen(() => (callKey === undefined ? okAsync(null) : readMemoryWriteReplay(client, { ...scope, callKey })));
}

export function readMemoryWriteReplay(
    pool: Querier,
    { callKey, analysisId, orgId, userId }: WriteScope & { readonly callKey: string },
): ResultAsync<readonly string[] | null, DbError> {
    const op = "memory.readMemoryWriteReplay";
    return tryQuery(op, async () => {
        const { rows } = await pool.query<WriteRow>("SELECT analysis_id, org_id, user_id, entry_ids FROM cortex_memory_writes WHERE call_key = $1", [callKey]);
        return rows[0];
    }).andThen<readonly string[] | null, DbError>((row) => {
        if (row === undefined) return okAsync(null);
        if (row.analysis_id === (analysisId ?? null) && row.org_id === (orgId ?? null) && row.user_id === (userId ?? null)) {
            return okAsync(row.entry_ids);
        }
        return errAsync({ type: "mutation_failed", op, cause: new Error("Memory write key belongs to a different scope") });
    });
}

const GENUINE_USER_MESSAGE = `m.message_envelope->'message'->>'role' = 'user'
    AND m.message_envelope->'message'->'providerOptions'->'${HARNESS_PROVIDER_NAMESPACE}'->>'${SYNTHETIC_MESSAGE_KEY}' IS DISTINCT FROM 'true'`;

const DISPLAY_USER_MESSAGE_ID = `(jsonb_path_query_first(m.display_envelope, '$.messages[*] ? (@.role == "user" && @.id.type() == "string" && @.id != "").id') #>> '{}')`;
const DISPLAY_HAS_MESSAGE_ID = `COALESCE(jsonb_path_exists(m.display_envelope, '$.messages[*] ? (@.id.type() == "string" && @.id != "")'), false)`;

function quoteTurnOf(target: string): { threadId: string; seq: string } | undefined {
    const separator = target.lastIndexOf(":");
    if (separator <= 0) return undefined;
    const seq = target.slice(separator + 1);
    if (seq.length === 0 || seq.length > 19 || (seq.length > 1 && seq.startsWith("0"))) return undefined;
    if (Array.from(seq).some((char) => char < "0" || char > "9") || BigInt(seq) > 9223372036854775807n) return undefined;
    return { threadId: target.slice(0, separator), seq };
}

type AnalysisLink = MemoryLink & {
    readonly source_id: string;
    readonly position: number;
    readonly earlier: boolean;
    readonly blank_target: boolean;
    readonly thread_id?: string;
    readonly message_seq?: string;
};

function analysisLinksOf(entries: readonly NewAnalysisEntryRow[]): AnalysisLink[] {
    const earlierIds = new Set<string>();
    const links: AnalysisLink[] = [];
    for (const entry of entries) {
        for (const link of entry.links) {
            const quote = link.relation === "quote_turn" ? quoteTurnOf(link.target) : undefined;
            links.push({
                ...link,
                source_id: entry.id,
                position: links.length,
                earlier: earlierIds.has(link.target),
                blank_target: link.target.trim().length === 0,
                thread_id: quote?.threadId,
                message_seq: quote?.seq,
            });
        }
        earlierIds.add(entry.id);
    }
    return links;
}

function lockQuotedThreads(client: TransactionQuerier, analysisId: string, links: readonly AnalysisLink[]): ResultAsync<string[], DbError> {
    const quotes = links.filter(({ relation }) => relation === "quote_turn");
    if (quotes.length === 0) return okAsync([]);
    // Use the thread history lock and sort by its actual key, including when thread IDs hash to the same value.
    return tryQuery("memory.appendAnalysisEntries.lockQuotedThreads", async () => {
        const { rows } = await client.query<{ thread_id: string }>(
            `SELECT thread_id, pg_advisory_xact_lock_shared(lock_key)
             FROM (
                 SELECT DISTINCT t.thread_id, hashtext(t.thread_id) AS lock_key
                 FROM cortex_analysis_threads t
                 JOIN jsonb_to_recordset($2::jsonb) AS q(target text, thread_id text)
                     ON t.thread_id = q.thread_id OR starts_with(q.target, t.thread_id || ':msg:')
                 WHERE t.analysis_id = $1
             ) quoted_threads
             ORDER BY lock_key, thread_id`,
            [analysisId, JSON.stringify(quotes)],
        );
        return rows.map(({ thread_id }) => thread_id);
    });
}

function validateAnalysisLinks(
    client: TransactionQuerier,
    analysisId: string,
    links: readonly AnalysisLink[],
    validateRunIds: boolean,
    lockedThreadIds: readonly string[],
): ResultAsync<Exclude<AppendAnalysisEntriesResult, { kind: "ok" }> | undefined, DbError> {
    if (links.length === 0) return okAsync(undefined);
    return tryQuery("memory.appendAnalysisEntries.validateLinks", async () => {
        const { rows } = await client.query<MemoryLink>(
            `SELECT l.relation, l.target
             FROM jsonb_to_recordset($2::jsonb) AS l(relation text, target text, position int, earlier boolean, blank_target boolean, thread_id text, message_seq bigint)
             WHERE CASE
                 WHEN l.relation = 'quote_turn' THEN NOT EXISTS (
                     SELECT FROM cortex_analysis_threads t
                     JOIN messages m ON m.thread_id = t.thread_id
                     WHERE t.analysis_id = $1 AND t.thread_id = l.thread_id AND m.seq = l.message_seq AND ${GENUINE_USER_MESSAGE}
                       AND t.thread_id = ANY($4::text[]) AND NOT ${DISPLAY_HAS_MESSAGE_ID}
                       AND NOT EXISTS (SELECT FROM cortex_message_ids i WHERE i.thread_id = m.thread_id AND i.seq = m.seq)
                 ) AND NOT EXISTS (
                     SELECT FROM cortex_analysis_threads t
                     CROSS JOIN LATERAL (SELECT substr(l.target, length(t.thread_id || ':msg:') + 1) AS message_id) AS quoted
                     LEFT JOIN cortex_message_ids i ON i.thread_id = t.thread_id AND i.message_id = quoted.message_id
                     WHERE t.analysis_id = $1 AND t.thread_id = ANY($4::text[])
                       AND starts_with(l.target, t.thread_id || ':msg:') AND quoted.message_id <> ''
                       AND CASE WHEN i.seq IS NOT NULL THEN EXISTS (
                           SELECT FROM messages m WHERE m.thread_id = t.thread_id AND m.seq = i.seq AND ${GENUINE_USER_MESSAGE}
                             AND (${DISPLAY_USER_MESSAGE_ID} IS NULL
                                  OR m.display_envelope->'messages' @> jsonb_build_array(jsonb_build_object('role', 'user', 'id', quoted.message_id)))
                       ) ELSE EXISTS (
                           SELECT FROM messages m
                           WHERE m.thread_id = t.thread_id AND ${GENUINE_USER_MESSAGE}
                             AND m.display_envelope->'messages' @> jsonb_build_array(jsonb_build_object('role', 'user', 'id', quoted.message_id))
                       ) END
                 )
                 WHEN l.relation = 'from_run' THEN $3 AND NOT EXISTS (
                     SELECT FROM cortex_runs r WHERE r.run_id = l.target AND r.analysis_id = $1
                 )
                 WHEN l.relation = 'cites' THEN l.blank_target
                     OR octet_length(btrim(l.target)) > 64
                     OR btrim(l.target) !~ '^pmid:[0-9]{1,32}$'
                 WHEN l.relation IN ('file', 'deliverable') THEN l.blank_target
                     OR octet_length(btrim(l.target)) > 512
                     OR btrim(l.target) ~ '^/'
                     OR btrim(l.target) ~ '(^|/)\\.\\.($|/)'
                     OR btrim(l.target) ~ '[[:cntrl:]]'
                     OR ($3 AND NOT EXISTS (
                         SELECT FROM cortex_outputs f WHERE f.analysis_id = $1 AND f.path = l.target
                     ))
                 ELSE NOT l.earlier AND NOT EXISTS (
                     SELECT FROM cortex_memory_entries e WHERE e.analysis_id = $1 AND e.id = l.target
                 )
             END
             ORDER BY l.position LIMIT 1`,
            [analysisId, JSON.stringify(links), validateRunIds, lockedThreadIds],
        );
        const invalid = rows[0];
        if (invalid === undefined) return undefined;
        if (invalid.relation === "quote_turn") return { kind: "invalid_quote_turn", target: invalid.target };
        if (invalid.relation === "from_run") return { kind: "unknown_run", runId: invalid.target };
        return { kind: "unknown_link_target", target: invalid.target };
    });
}

function insertAnalysisEntries(
    client: TransactionQuerier,
    analysisId: string,
    entries: readonly NewAnalysisEntryRow[],
    links: readonly AnalysisLink[],
    callKey: string | undefined,
): ResultAsync<AppendAnalysisEntriesResult, DbError> {
    const entryIds = entries.map((entry) => entry.id);
    if (entries.length === 0 && callKey === undefined) return okAsync({ kind: "ok", entryIds, replayed: false });
    const data = entries.map(({ author, id, type, title, text, verdict, confidence, origin }, position) => ({
        id,
        type,
        title,
        text,
        verdict,
        confidence,
        origin,
        position,
        author_kind: author.kind,
        author_id: author.id,
        author_chat_id: author.chatId,
        author_run_id: author.runId,
        author_step_id: author.stepId,
    }));
    return tryMutation("memory.appendAnalysisEntries.insert", async () => {
        await client.query(
            `WITH entries AS (
                 INSERT INTO cortex_memory_entries
                     (id, analysis_id, type, title, text, verdict, confidence, origin, author_kind, author_id, author_chat_id, author_run_id, author_step_id)
                 SELECT id, $1, type, title, text, verdict, confidence, origin, author_kind, author_id, author_chat_id, author_run_id, author_step_id
                 FROM jsonb_to_recordset($2::jsonb) AS e(
                     id text, type text, title text, text text, verdict text, confidence text, origin text, position int,
                     author_kind text, author_id text, author_chat_id text, author_run_id text, author_step_id text
                 )
                 ORDER BY position
                 RETURNING id
             ), links AS (
                 INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target, target_entry_id)
                 SELECT $1, l.source_id, l.relation, l.target,
                        CASE WHEN l.relation IN ('from_run', 'quote_turn', 'file', 'deliverable', 'cites') THEN NULL ELSE l.target END
                 FROM jsonb_to_recordset($3::jsonb) AS l(source_id text, relation text, target text, position int)
                 JOIN entries e ON e.id = l.source_id
                 ORDER BY l.position
                 ON CONFLICT (analysis_id, source_id, relation, target) DO NOTHING
             )
             INSERT INTO cortex_memory_writes (call_key, analysis_id, entry_ids)
             SELECT $4, $1, $5::text[] WHERE $4::text IS NOT NULL`,
            [analysisId, JSON.stringify(data), JSON.stringify(links), callKey ?? null, entryIds],
        );
        return { kind: "ok", entryIds, replayed: false };
    });
}

export function appendAnalysisEntries(
    pool: Querier & Connectable,
    args: {
        readonly analysisId: string;
        readonly entries: readonly NewAnalysisEntryRow[];
        readonly callKey?: string;
        readonly validateRunIds?: boolean;
    },
): ResultAsync<AppendAnalysisEntriesResult, DbError> {
    const op = "memory.appendAnalysisEntries";
    const { analysisId, entries, callKey, validateRunIds } = args;
    return withTransaction(pool, op, (client) =>
        lockAndReadWrite(client, op, { analysisId }, callKey).andThen((replay) => {
            if (replay !== null) return okAsync<AppendAnalysisEntriesResult>({ kind: "ok", entryIds: replay, replayed: true });
            const links = analysisLinksOf(entries);
            // Take a fresh validation snapshot after waiting. Only threads covered by the locks can satisfy a quote.
            return lockQuotedThreads(client, analysisId, links)
                .andThen((lockedThreadIds) => validateAnalysisLinks(client, analysisId, links, validateRunIds ?? false, lockedThreadIds))
                .andThen((invalid) => (invalid === undefined ? insertAnalysisEntries(client, analysisId, entries, links, callKey) : okAsync(invalid)));
        }),
    );
}

type AuthorRow = {
    readonly author_kind: MemoryAuthor["kind"];
    readonly author_id: string;
    readonly author_chat_id: string | null;
    readonly author_run_id?: string | null;
    readonly author_step_id?: string | null;
};

function authorOf(row: AuthorRow): MemoryAuthor {
    return {
        kind: row.author_kind,
        id: row.author_id,
        chatId: row.author_chat_id ?? undefined,
        runId: row.author_run_id ?? undefined,
        stepId: row.author_step_id ?? undefined,
    };
}

type EntryRow = AuthorRow & {
    readonly id: string;
    readonly seq: string;
    readonly type: MemoryEntryType;
    readonly title: string | null;
    readonly text: string;
    readonly verdict: MemoryFindingVerdict | null;
    readonly confidence: MemoryConfidence;
    readonly origin: MemoryEntryOrigin;
    readonly created_at: Date;
    readonly links: MemoryLink[];
};

export const MAX_ANALYSIS_MEMORY_ROWS = 2_000;

const ENTRY_COLUMNS = `e.id, e.seq::text, e.type, e.title, e.text, e.verdict, e.confidence, e.origin, e.author_kind, e.author_id,
    e.author_chat_id, e.author_run_id, e.author_step_id, e.created_at, COALESCE(links.items, '[]'::jsonb) AS links`;

/** The join that gives the links of the entry `e`, in the order of their writes. */
function entryLinks(analysisId: string): string {
    return `CROSS JOIN LATERAL (
        SELECT jsonb_agg(jsonb_build_object('relation', l.relation, 'target', l.target) ORDER BY l.id) AS items
        FROM cortex_memory_links l WHERE l.analysis_id = ${analysisId} AND l.source_id = e.id
    ) links`;
}

function entryOf(row: EntryRow): MemoryEntry {
    return {
        id: row.id,
        seq: Number(row.seq),
        type: row.type,
        title: row.title ?? undefined,
        text: row.text,
        verdict: row.verdict ?? undefined,
        confidence: row.confidence,
        origin: row.origin,
        author: authorOf(row),
        at: row.created_at.toISOString(),
        links: row.links,
    };
}

export function loadAnalysisEntries(pool: Querier, analysisId: string, opts?: { readonly limit?: number }): ResultAsync<MemoryEntry[], DbError> {
    return tryQuery("memory.loadAnalysisEntries", async () => {
        const { rows } = await pool.query<EntryRow>(
            `WITH selected AS (
                 SELECT * FROM cortex_memory_entries WHERE analysis_id = $1 AND type IN ('goal', 'constraint', 'decision')
                 UNION ALL
                 (SELECT * FROM cortex_memory_entries WHERE analysis_id = $1 AND type NOT IN ('goal', 'constraint', 'decision')
                  ORDER BY seq DESC LIMIT $2)
             ), linked_sources AS (
                 SELECT DISTINCT l.source_id
                 FROM selected s
                 JOIN cortex_memory_links l ON l.analysis_id = $1 AND l.target_entry_id = s.id
                 WHERE NOT EXISTS (SELECT FROM selected already_selected WHERE already_selected.id = l.source_id)
             ), included AS (
                 SELECT * FROM selected
                 UNION ALL
                 SELECT e.* FROM linked_sources l JOIN cortex_memory_entries e ON e.analysis_id = $1 AND e.id = l.source_id
             )
             SELECT ${ENTRY_COLUMNS}
             FROM included e
             ${entryLinks("$1")}
             ORDER BY e.seq`,
            [analysisId, opts?.limit ?? MAX_ANALYSIS_MEMORY_ROWS],
        );
        return rows.map(entryOf);
    });
}

/** The most entries of one `loadFindingNeighborhoods`, and the most state links of its subjects. */
export const MAX_FINDING_NEIGHBORHOOD_ENTRIES = 2_000;

/**
 * The part of the logs that fixes what the Evidence view shows of each named finding, keyed by analysis, each part in
 * `seq` order. A part holds each named finding, each entry that one of them refutes, and each entry whose link to one of
 * those can change the answer. A part past the bound is an error and never a cut, because a cut gives a wrong state.
 *
 * The filters only leave out what `derive.ts` cannot read for a named finding: a low entry is not shown and changes no
 * state, and only a medium finding needs a supporter.
 */
export function loadFindingNeighborhoods(
    pool: Querier,
    refs: readonly FindingRef[],
): ResultAsync<ReadonlyMap<string, readonly MemoryEntry[]>, DbError | FindingNeighborhoodsTooLarge> {
    return tryQuery("memory.loadFindingNeighborhoods", async () => {
        // A cut of the `refutes` scan of `subjects` also cuts `incoming`, which reads each of those links again. Thus
        // `links_cut` covers the two.
        const { rows } = await pool.query<EntryRow & { readonly analysis_id: string; readonly links_cut: boolean }>(
            `WITH named AS (
                 SELECT DISTINCT e.analysis_id, e.id, e.confidence
                 FROM UNNEST($1::text[], $2::text[]) AS ref(analysis_id, id)
                 JOIN cortex_memory_entries e ON e.analysis_id = ref.analysis_id AND e.id = ref.id
                 WHERE e.type = 'finding' AND e.confidence <> 'low'
             ), subjects AS (
                 SELECT analysis_id, id FROM named
                 UNION
                 (SELECT l.analysis_id, l.target_entry_id
                  FROM named n
                  JOIN cortex_memory_links l ON l.analysis_id = n.analysis_id AND l.source_id = n.id AND l.relation = 'refutes'
                  JOIN cortex_memory_entries t ON t.analysis_id = l.analysis_id AND t.id = l.target_entry_id
                  WHERE t.confidence <> 'low'
                  LIMIT $3)
             ), incoming AS (
                 SELECT l.analysis_id, l.source_id AS id
                 FROM subjects s
                 JOIN cortex_memory_links l ON l.analysis_id = s.analysis_id AND l.target_entry_id = s.id
                 JOIN cortex_memory_entries source ON source.analysis_id = l.analysis_id AND source.id = l.source_id
                 WHERE source.confidence <> 'low'
                   AND (l.relation IN ('supersedes', 'refines', 'drops', 'refutes', 'answers')
                        OR (l.relation = 'supports'
                            AND (s.analysis_id, s.id) IN (SELECT analysis_id, id FROM named WHERE confidence = 'medium')))
                 LIMIT $3
             ), needed AS (
                 SELECT analysis_id, id FROM subjects
                 UNION
                 SELECT analysis_id, id FROM incoming
                 LIMIT $3
             )
             SELECT e.analysis_id, (SELECT count(*) FROM incoming) = $3 AS links_cut, ${ENTRY_COLUMNS}
             FROM needed n
             JOIN cortex_memory_entries e ON e.analysis_id = n.analysis_id AND e.id = n.id
             ${entryLinks("e.analysis_id")}
             ORDER BY e.seq`,
            [refs.map((ref) => ref.analysisId), refs.map((ref) => ref.findingId), MAX_FINDING_NEIGHBORHOOD_ENTRIES + 1],
        );
        return rows;
    }).andThen<ReadonlyMap<string, readonly MemoryEntry[]>, DbError | FindingNeighborhoodsTooLarge>((rows) => {
        if (rows.length > MAX_FINDING_NEIGHBORHOOD_ENTRIES || rows[0]?.links_cut === true) {
            return errAsync({ type: "finding_neighborhoods_too_large", limit: MAX_FINDING_NEIGHBORHOOD_ENTRIES });
        }
        const logs = new Map<string, MemoryEntry[]>();
        for (const row of rows) {
            const log = logs.get(row.analysis_id);
            if (log === undefined) logs.set(row.analysis_id, [entryOf(row)]);
            else log.push(entryOf(row));
        }
        return okAsync(logs);
    });
}

function vectorLiteral(vector: readonly number[]): string {
    return `[${vector.join(",")}]`;
}

export function upsertMemoryEmbeddings(
    pool: Querier,
    analysisId: string,
    rows: readonly { readonly entryId: string; readonly embedding: readonly number[] }[],
): ResultAsync<void, DbError> {
    if (rows.length === 0) return okAsync(undefined);
    const byId = new Map(rows.map(({ entryId, embedding }) => [entryId, vectorLiteral(embedding)]));
    return tryMutation("memory.upsertMemoryEmbeddings", async () => {
        await pool.query(
            `INSERT INTO cortex_memory_embeddings (entry_id, analysis_id, embedding)
             SELECT entry_id, $1, embedding::vector FROM UNNEST($2::text[], $3::text[]) AS named(entry_id, embedding)
             ORDER BY entry_id
             ON CONFLICT (entry_id) DO UPDATE SET analysis_id = EXCLUDED.analysis_id, embedding = EXCLUDED.embedding`,
            [analysisId, Array.from(byId.keys()), Array.from(byId.values())],
        );
    });
}

export function scoreMemoryEmbeddings(
    pool: Querier,
    analysisId: string,
    queryVector: readonly number[],
    limit: number,
    eligibleEntryIds?: readonly string[],
): ResultAsync<ReadonlyMap<string, number>, DbError> {
    if (queryVector.length === 0 || limit <= 0 || eligibleEntryIds?.length === 0) return okAsync(new Map());
    const candidateFilter = eligibleEntryIds === undefined ? "" : "AND entry_id = ANY($4::text[])";
    const params = [analysisId, vectorLiteral(queryVector), limit];
    return tryQuery("memory.scoreMemoryEmbeddings", async () => {
        const { rows } = await pool.query<{ entry_id: string; similarity: number }>(
            `SELECT entry_id, LEAST(1, GREATEST(0, 1 - NULLIF(distance, 'NaN'::double precision))) AS similarity
             FROM (
                 SELECT entry_id, embedding <=> $2::vector AS distance
                 FROM cortex_memory_embeddings
                 WHERE analysis_id = $1 AND vector_dims(embedding) = vector_dims($2::vector)
                   ${candidateFilter}
                 ORDER BY distance, entry_id LIMIT $3
             ) AS closest
             ORDER BY distance, entry_id`,
            eligibleEntryIds === undefined ? params : [...params, eligibleEntryIds],
        );
        return new Map(rows.map(({ entry_id, similarity }) => [entry_id, similarity]));
    });
}

/** `$1` is the organization and `$2` is the person. */
const SCOPED_PREFERENCES = `WITH preferences AS NOT MATERIALIZED (
    SELECT * FROM cortex_user_memory WHERE org_id = $1 AND user_id = $2
), replaced AS MATERIALIZED (
    SELECT target.id
    FROM preferences p
    CROSS JOIN LATERAL (VALUES (p.supersedes_id), (p.drops_id)) AS target(id)
    WHERE target.id IS NOT NULL
)`;

// `NOT IN`, and not `NOT EXISTS`: it keeps one hash of the ids, where the planner can give an anti-join a nested loop.
// `replaced` holds no NULL, thus the two forms give the same rows.
const PREFERENCE_IS_ACTIVE = "p.id NOT IN (SELECT id FROM replaced)";

type PreferenceItem = {
    readonly id: string;
    readonly text: string;
    readonly source: "stated" | "observed";
    readonly author: MemoryAuthor;
    readonly supersedes?: string;
    readonly drops?: string;
};

type PreferenceBatch = {
    readonly orgId: string;
    readonly userId: string;
    readonly callKey?: string;
    readonly items: readonly PreferenceItem[];
};

function insertUserPreferences(client: TransactionQuerier, op: string, args: PreferenceBatch): ResultAsync<AppendUserPreferencesResult, DbError> {
    const data = args.items.map(({ id, text, source, author, supersedes, drops }, position) => ({
        id,
        text,
        source,
        position,
        author_kind: author.kind,
        author_id: author.id,
        author_chat_id: author.chatId,
        supersedes_id: supersedes,
        drops_id: drops,
    }));
    // Explicit edits always append. Deduplication must see which preferences an earlier item deactivated.
    return tryMutation(`${op}.insert`, async () => {
        const { rows } = await client.query<{ target: string | null; ids: string[] }>(
            `${SCOPED_PREFERENCES}, items AS (
                 SELECT r.*, lower(btrim(r.text)) AS normalized_text, (r.supersedes_id IS NOT NULL OR r.drops_id IS NOT NULL) AS changes_state
                 FROM jsonb_to_recordset($3::jsonb) AS r(
                     id text, text text, source text, position int, author_kind text, author_id text, author_chat_id text,
                     supersedes_id text, drops_id text
                 )
             ), targets AS (
                 SELECT i.position, target.id, target.priority
                 FROM items i
                 CROSS JOIN LATERAL (VALUES (i.supersedes_id, 0), (i.drops_id, 1)) AS target(id, priority)
                 WHERE target.id IS NOT NULL
             ), missing AS (
                 SELECT t.id FROM targets t WHERE NOT EXISTS (SELECT FROM preferences p WHERE p.id = t.id)
                 ORDER BY t.position, t.priority LIMIT 1
             ), first_changes AS (
                 SELECT id, min(position) AS position FROM targets GROUP BY id
             ), matches AS (
                 SELECT i.*, existing.id AS existing_id,
                        max(i.position) FILTER (WHERE i.changes_state) OVER (PARTITION BY i.normalized_text ORDER BY i.position) AS latest_edit
                 FROM items i
                 LEFT JOIN LATERAL (
                     SELECT p.id
                     FROM preferences p
                     LEFT JOIN first_changes f ON f.id = p.id
                     WHERE NOT i.changes_state AND lower(btrim(p.text)) = i.normalized_text AND ${PREFERENCE_IS_ACTIVE}
                       AND (f.position IS NULL OR f.position > i.position)
                     ORDER BY p.seq DESC LIMIT 1
                 ) existing ON true
             ), resolved AS (
                 SELECT m.*, COALESCE(latest_edit, min(position) FILTER (WHERE existing_id IS NULL AND latest_edit IS NULL)
                     OVER (PARTITION BY normalized_text ORDER BY position)) AS batch_position
                 FROM matches m
             ), inserted AS (
                 INSERT INTO cortex_user_memory
                     (org_id, user_id, id, text, source, author_kind, author_id, author_chat_id, supersedes_id, drops_id)
                 SELECT $1, $2, id, text, source, author_kind, author_id, author_chat_id, supersedes_id, drops_id
                 FROM resolved WHERE position = batch_position AND NOT EXISTS (SELECT FROM missing)
                 ORDER BY position RETURNING id
             ), outcome AS (
                 SELECT ARRAY(
                     SELECT COALESCE(batch.id, r.existing_id)
                     FROM resolved r LEFT JOIN items batch ON batch.position = r.batch_position
                     ORDER BY r.position
                 ) AS ids
             ), recorded AS (
                 INSERT INTO cortex_memory_writes (call_key, org_id, user_id, entry_ids)
                 SELECT $4, $1, $2, ids FROM outcome WHERE $4::text IS NOT NULL AND NOT EXISTS (SELECT FROM missing)
             )
             SELECT (SELECT id FROM missing) AS target, ids FROM outcome`,
            [args.orgId, args.userId, JSON.stringify(data), args.callKey ?? null],
        );
        const { target, ids } = presentFirst(rows, "the preference write result");
        if (target !== null) return { kind: "unknown_target", target };
        return { kind: "ok", ids, replayed: false };
    });
}

export function appendUserPreferences(pool: Querier & Connectable, args: PreferenceBatch): ResultAsync<AppendUserPreferencesResult, DbError> {
    const op = "memory.appendUserPreferences";
    return withTransaction(pool, op, (client) =>
        lockAndReadWrite(client, op, { orgId: args.orgId, userId: args.userId }, args.callKey).andThen<AppendUserPreferencesResult, DbError>((replay) =>
            replay === null ? insertUserPreferences(client, op, args) : okAsync({ kind: "ok", ids: replay, replayed: true }),
        ),
    );
}

type PreferenceRow = AuthorRow & {
    readonly id: string;
    readonly seq: string;
    readonly text: string;
    readonly source: UserPreference["source"];
    readonly active: boolean;
    readonly created_at: Date;
};

/**
 * The newest `limit` preferences of a person, the newest first: the active ones only, unless `includeInactive`.
 * `before` is the `seq` of the last preference of the page before.
 */
export function loadNewestPreferences(
    pool: Querier,
    { orgId, userId }: { readonly orgId: string; readonly userId: string },
    opts: { readonly limit: number; readonly includeInactive?: boolean; readonly before?: string },
): ResultAsync<UserPreference[], DbError> {
    const includeInactive = opts.includeInactive ?? false;
    const values: unknown[] = [orgId, userId, opts.limit];
    const older = opts.before === undefined ? "" : `AND p.seq < $${values.push(opts.before)}::bigint`;
    return tryQuery("memory.loadNewestPreferences", async () => {
        const { rows } = await pool.query<PreferenceRow>(
            `${SCOPED_PREFERENCES}
             SELECT p.id, p.seq::text, p.text, p.source, p.author_kind, p.author_id, p.author_chat_id, p.created_at,
                    ${includeInactive ? PREFERENCE_IS_ACTIVE : "true"} AS active
             FROM preferences p
             WHERE ${includeInactive ? "true" : PREFERENCE_IS_ACTIVE} ${older}
             ORDER BY p.seq DESC
             LIMIT $3`,
            values,
        );
        return rows.map((row) => ({
            id: row.id,
            seq: Number(row.seq),
            orgId,
            userId,
            text: row.text,
            source: row.source,
            author: authorOf(row),
            at: row.created_at.toISOString(),
            active: row.active,
        }));
    });
}

export function findQuotedUserTurn(
    pool: Querier,
    args: { readonly analysisId: string; readonly threadId: string; readonly quote: string },
): ResultAsync<string | null, DbError> {
    return findQuotedUserTurns(pool, { analysisId: args.analysisId, threadId: args.threadId, quotes: [args.quote] })
        .map(([match]) => match ?? null)
        .mapErr((error) => ({ ...error, op: "memory.findQuotedUserTurn" }));
}

export function findQuotedUserTurns(
    pool: Querier,
    args: { readonly analysisId: string; readonly threadId: string; readonly quotes: readonly string[] },
): ResultAsync<readonly (string | null)[], DbError> {
    if (args.quotes.length === 0) return okAsync([]);
    const quotes = args.quotes.map((quote, position) => ({ quote, position }));
    return tryQuery("memory.findQuotedUserTurns", async () => {
        const { rows } = await pool.query<{ seq: string | null; message_id: string | null; seq_allowed: boolean | null }>(
            `WITH needles AS (
                 SELECT position, lower(btrim(regexp_replace(quote, '[[:space:]]+', ' ', 'g'))) AS quote
                 FROM jsonb_to_recordset($3::jsonb) AS q(quote text, position int)
             )
             SELECT m.seq::text, CASE WHEN m.display_id IS NULL THEN NULLIF(indexed.message_id, '') WHEN NOT EXISTS (
                 SELECT FROM cortex_message_ids i WHERE i.thread_id = $2 AND i.message_id = m.display_id AND i.seq <> m.seq
             ) THEN m.display_id END AS message_id,
             NOT m.has_display_id AND indexed.message_id IS NULL AS seq_allowed
             FROM needles q
             LEFT JOIN LATERAL (
                 SELECT m.seq, ${DISPLAY_USER_MESSAGE_ID} AS display_id, ${DISPLAY_HAS_MESSAGE_ID} AS has_display_id
                 FROM cortex_analysis_threads t JOIN messages m ON m.thread_id = t.thread_id
                 CROSS JOIN LATERAL (SELECT m.message_envelope->'message'->'content' AS content) AS user_message
                 WHERE t.analysis_id = $1 AND t.thread_id = $2 AND ${GENUINE_USER_MESSAGE} AND q.quote <> ''
                 AND strpos(lower(btrim(regexp_replace(
                     CASE json_typeof(user_message.content)
                         WHEN 'string' THEN user_message.content #>> '{}'
                         WHEN 'array' THEN (
                             SELECT string_agg(part->>'text', ' ' ORDER BY position)
                             FROM json_array_elements(user_message.content) WITH ORDINALITY AS parts(part, position)
                             WHERE part->>'type' = 'text'
                         )
                     END, '[[:space:]]+', ' ', 'g'))), q.quote) > 0
                 ORDER BY m.seq DESC LIMIT 1
             ) m ON true
             LEFT JOIN LATERAL (
                 SELECT i.message_id FROM cortex_message_ids i
                 WHERE i.thread_id = $2 AND i.seq = m.seq
                 ORDER BY (i.message_id = ''), i.message_id LIMIT 1
             ) indexed ON true
             ORDER BY q.position`,
            [args.analysisId, args.threadId, JSON.stringify(quotes)],
        );
        return rows.map(({ seq, message_id, seq_allowed }) => {
            if (message_id !== null) return `${args.threadId}:msg:${message_id}`;
            return seq !== null && seq_allowed ? `${args.threadId}:${seq}` : null;
        });
    });
}
