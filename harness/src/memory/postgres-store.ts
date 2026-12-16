import { errAsync, okAsync, type ResultAsync } from "neverthrow";

import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError, type TransactionQuerier } from "../lib/db-result.js";
import type { Querier } from "../state/db.js";
import { presentFirst } from "../lib/present.js";
import { HARNESS_PROVIDER_NAMESPACE, SYNTHETIC_MESSAGE_KEY } from "./ai-sdk-message-storage.js";
import type { MemoryAuthor, MemoryConfidence, MemoryEntry, MemoryEntryOrigin, MemoryEntryType, MemoryLink, UserPreference } from "./port.js";

export type NewAnalysisEntryRow = {
    readonly id: string;
    readonly type: MemoryEntryType;
    readonly title?: string;
    readonly text: string;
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

export type AppendUserPreferenceResult =
    | { readonly kind: "ok"; readonly id: string; readonly replayed: boolean; readonly deduplicated: boolean }
    | { readonly kind: "unknown_target"; readonly target: string };

type WriteScope =
    | { readonly analysisId: string; readonly orgId?: never; readonly userId?: never }
    | { readonly analysisId?: never; readonly orgId: string; readonly userId: string };

type WriteRow = {
    readonly analysis_id: string | null;
    readonly org_id: string | null;
    readonly user_id: string | null;
    readonly entry_ids: string[];
};

function lockAndReadWrite(client: TransactionQuerier, op: string, scope: WriteScope, callKey: string | undefined): ResultAsync<WriteRow | undefined, DbError> {
    const { analysisId, orgId, userId } = scope;
    const lockKey = JSON.stringify(["memory", analysisId ?? null, orgId ?? null, userId ?? null]);
    // The global ledger key uses the two-integer advisory lock space, separate from the scope lock.
    // Read the ledger in the next statement so its snapshot includes writes committed while the lock was waiting.
    return tryQuery(`${op}.lock`, () =>
        client.query(
            `SELECT pg_advisory_xact_lock(hashtextextended($1, 0)),
                    CASE WHEN $2::text IS NOT NULL THEN pg_advisory_xact_lock(1296387407, hashtext($2)) END`,
            [lockKey, callKey ?? null],
        ),
    ).andThen(() => {
        if (callKey === undefined) return okAsync(undefined);
        return tryQuery(`${op}.replay`, async () => {
            const { rows } = await client.query<WriteRow>("SELECT analysis_id, org_id, user_id, entry_ids FROM cortex_memory_writes WHERE call_key = $1", [
                callKey,
            ]);
            return rows[0];
        }).andThen((row) => {
            if (row === undefined || (row.analysis_id === (analysisId ?? null) && row.org_id === (orgId ?? null) && row.user_id === (userId ?? null))) {
                return okAsync(row);
            }
            return errAsync<WriteRow | undefined, DbError>({ type: "mutation_failed", op, cause: new Error("Memory write key belongs to a different scope") });
        });
    });
}

const GENUINE_USER_MESSAGE = `m.message_envelope->'message'->>'role' = 'user'
    AND m.message_envelope->'message'->'providerOptions'->'${HARNESS_PROVIDER_NAMESPACE}'->>'${SYNTHETIC_MESSAGE_KEY}' IS DISTINCT FROM 'true'`;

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
                thread_id: quote?.threadId,
                message_seq: quote?.seq,
            });
        }
        earlierIds.add(entry.id);
    }
    return links;
}

function validateAnalysisLinks(
    client: TransactionQuerier,
    analysisId: string,
    links: readonly AnalysisLink[],
    validateRunIds: boolean,
): ResultAsync<Exclude<AppendAnalysisEntriesResult, { kind: "ok" }> | undefined, DbError> {
    if (links.length === 0) return okAsync(undefined);
    return tryQuery("memory.appendAnalysisEntries.validateLinks", async () => {
        const { rows } = await client.query<MemoryLink>(
            `SELECT l.relation, l.target
             FROM jsonb_to_recordset($2::jsonb) AS l(relation text, target text, position int, earlier boolean, thread_id text, message_seq bigint)
             WHERE CASE l.relation
                 WHEN 'quote_turn' THEN NOT EXISTS (
                     SELECT FROM cortex_analysis_threads t
                     JOIN messages m ON m.thread_id = t.thread_id
                     WHERE t.analysis_id = $1 AND t.thread_id = l.thread_id AND m.seq = l.message_seq AND ${GENUINE_USER_MESSAGE}
                 )
                 WHEN 'from_run' THEN $3 AND NOT EXISTS (
                     SELECT FROM cortex_runs r WHERE r.run_id = l.target AND r.analysis_id = $1
                 )
                 ELSE NOT l.earlier AND NOT EXISTS (
                     SELECT FROM cortex_memory_entries e WHERE e.analysis_id = $1 AND e.id = l.target
                 )
             END
             ORDER BY l.position LIMIT 1`,
            [analysisId, JSON.stringify(links), validateRunIds],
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
    const data = entries.map(({ author, id, type, title, text, confidence, origin }, position) => ({
        id,
        type,
        title,
        text,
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
                     (id, analysis_id, type, title, text, confidence, origin, author_kind, author_id, author_chat_id, author_run_id, author_step_id)
                 SELECT id, $1, type, title, text, confidence, origin, author_kind, author_id, author_chat_id, author_run_id, author_step_id
                 FROM jsonb_to_recordset($2::jsonb) AS e(
                     id text, type text, title text, text text, confidence text, origin text, position int,
                     author_kind text, author_id text, author_chat_id text, author_run_id text, author_step_id text
                 )
                 ORDER BY position
                 RETURNING id
             ), links AS (
                 INSERT INTO cortex_memory_links (analysis_id, source_id, relation, target)
                 SELECT $1, l.source_id, l.relation, l.target
                 FROM jsonb_to_recordset($3::jsonb) AS l(source_id text, relation text, target text, position int)
                 JOIN entries e ON e.id = l.source_id
                 ORDER BY l.position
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
            if (replay !== undefined) return okAsync<AppendAnalysisEntriesResult>({ kind: "ok", entryIds: replay.entry_ids, replayed: true });
            const links = analysisLinksOf(entries);
            return validateAnalysisLinks(client, analysisId, links, validateRunIds ?? false).andThen((invalid) =>
                invalid === undefined ? insertAnalysisEntries(client, analysisId, entries, links, callKey) : okAsync(invalid),
            );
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
    readonly confidence: MemoryConfidence;
    readonly origin: MemoryEntryOrigin;
    readonly created_at: Date;
};

type LinkRow = MemoryLink & { readonly source_id: string };

export function loadAnalysisEntries(pool: Querier, analysisId: string): ResultAsync<MemoryEntry[], DbError> {
    return tryQuery("memory.loadAnalysisEntries.entries", async () => {
        const { rows } = await pool.query<EntryRow>(
            `SELECT id, seq::text, type, title, text, confidence, origin, author_kind, author_id, author_chat_id,
                    author_run_id, author_step_id, created_at
             FROM cortex_memory_entries WHERE analysis_id = $1 ORDER BY cortex_memory_entries.seq`,
            [analysisId],
        );
        return rows;
    }).andThen((entries) =>
        tryQuery("memory.loadAnalysisEntries.links", async () => {
            // Restrict the second read to the first read's entries even if another append has committed.
            const { rows } = await pool.query<LinkRow>(
                `SELECT source_id, relation, target FROM cortex_memory_links
                 WHERE analysis_id = $1 AND source_id = ANY($2::text[]) ORDER BY id`,
                [analysisId, entries.map((entry) => entry.id)],
            );
            const linksByEntry = new Map<string, MemoryLink[]>();
            for (const { source_id, relation, target } of rows) {
                const link = { relation, target };
                const links = linksByEntry.get(source_id);
                if (links === undefined) linksByEntry.set(source_id, [link]);
                else links.push(link);
            }
            return entries.map((entry) => ({
                id: entry.id,
                seq: Number(entry.seq),
                type: entry.type,
                title: entry.title ?? undefined,
                text: entry.text,
                confidence: entry.confidence,
                origin: entry.origin,
                author: authorOf(entry),
                at: entry.created_at.toISOString(),
                links: linksByEntry.get(entry.id) ?? [],
            }));
        }),
    );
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
): ResultAsync<ReadonlyMap<string, number>, DbError> {
    if (queryVector.length === 0 || limit <= 0) return okAsync(new Map());
    return tryQuery("memory.scoreMemoryEmbeddings", async () => {
        const { rows } = await pool.query<{ entry_id: string; similarity: number }>(
            `SELECT entry_id, LEAST(1, GREATEST(0, 1 - NULLIF(distance, 'NaN'::double precision))) AS similarity
             FROM (
                 SELECT entry_id, embedding <=> $2::vector AS distance
                 FROM cortex_memory_embeddings
                 WHERE analysis_id = $1 AND vector_dims(embedding) = vector_dims($2::vector)
                 ORDER BY distance, entry_id LIMIT $3
             ) AS closest
             ORDER BY distance, entry_id`,
            [analysisId, vectorLiteral(queryVector), limit],
        );
        return new Map(rows.map(({ entry_id, similarity }) => [entry_id, similarity]));
    });
}

const SCOPED_PREFERENCES = `WITH preferences AS NOT MATERIALIZED (
    SELECT * FROM cortex_user_memory WHERE org_id = $1 AND user_id = $2
), latest_changes AS (
    SELECT target.id, max(p.seq) AS seq
    FROM preferences p
    CROSS JOIN LATERAL (VALUES (p.supersedes_id), (p.drops_id)) AS target(id)
    WHERE target.id IS NOT NULL
    GROUP BY target.id
)`;

const PREFERENCE_IS_ACTIVE = "COALESCE(latest_changes.seq <= p.seq, true)";

type NewPreference = {
    readonly id: string;
    readonly orgId: string;
    readonly userId: string;
    readonly text: string;
    readonly source: "stated" | "observed";
    readonly author: MemoryAuthor;
    readonly supersedes?: string;
    readonly drops?: string;
    readonly callKey?: string;
};

function insertUserPreference(client: TransactionQuerier, args: NewPreference): ResultAsync<AppendUserPreferenceResult, DbError> {
    return tryMutation("memory.appendUserPreference.insert", async () => {
        const { rows } = await client.query<{ target: string | null; id: string | null; deduplicated: boolean }>(
            `${SCOPED_PREFERENCES}, missing AS (
                 SELECT requested.id
                 FROM UNNEST(ARRAY[$9::text, $10::text]) WITH ORDINALITY AS requested(id, position)
                 WHERE requested.id IS NOT NULL AND NOT EXISTS (SELECT FROM preferences p WHERE p.id = requested.id)
                 ORDER BY requested.position LIMIT 1
             ), existing AS (
                 SELECT p.id FROM preferences p LEFT JOIN latest_changes ON latest_changes.id = p.id
                 WHERE $9 IS NULL AND $10 IS NULL AND lower(btrim(p.text)) = lower(btrim($4)) AND ${PREFERENCE_IS_ACTIVE}
                 ORDER BY p.seq DESC LIMIT 1
             ), inserted AS (
                 INSERT INTO cortex_user_memory
                     (org_id, user_id, id, text, source, author_kind, author_id, author_chat_id, supersedes_id, drops_id)
                 SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10
                 WHERE NOT EXISTS (SELECT FROM missing) AND NOT EXISTS (SELECT FROM existing)
                 RETURNING id
             ), resolved AS (
                 SELECT id FROM inserted UNION ALL SELECT id FROM existing
             ), recorded AS (
                 INSERT INTO cortex_memory_writes (call_key, org_id, user_id, entry_ids)
                 SELECT $11, $1, $2, ARRAY[id] FROM resolved WHERE $11::text IS NOT NULL
             )
             SELECT (SELECT id FROM missing) AS target, (SELECT id FROM resolved) AS id, EXISTS (SELECT FROM existing) AS deduplicated`,
            [
                args.orgId,
                args.userId,
                args.id,
                args.text,
                args.source,
                args.author.kind,
                args.author.id,
                args.author.chatId ?? null,
                args.supersedes ?? null,
                args.drops ?? null,
                args.callKey ?? null,
            ],
        );
        const { target, id, deduplicated } = presentFirst(rows, "the preference write result");
        if (target !== null) return { kind: "unknown_target", target };
        if (id === null) throw new Error("Preference write returned no id");
        return { kind: "ok", id, replayed: false, deduplicated };
    });
}

export function appendUserPreference(pool: Querier & Connectable, args: NewPreference): ResultAsync<AppendUserPreferenceResult, DbError> {
    const op = "memory.appendUserPreference";
    return withTransaction(pool, op, (client) =>
        lockAndReadWrite(client, op, { orgId: args.orgId, userId: args.userId }, args.callKey).andThen<AppendUserPreferenceResult, DbError>((replay) => {
            if (replay === undefined) return insertUserPreference(client, args);
            const id = replay.entry_ids[0];
            if (id === undefined) return errAsync({ type: "mutation_failed", op, cause: new Error("Preference write has no recorded id") });
            return okAsync({ kind: "ok", id, replayed: true, deduplicated: false });
        }),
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

export function loadUserPreferences(pool: Querier, orgId: string, userId: string): ResultAsync<UserPreference[], DbError> {
    return tryQuery("memory.loadUserPreferences", async () => {
        const { rows } = await pool.query<PreferenceRow>(
            `${SCOPED_PREFERENCES}
             SELECT p.id, p.seq::text, p.text, p.source, p.author_kind, p.author_id, p.author_chat_id, p.created_at, ${PREFERENCE_IS_ACTIVE} AS active
             FROM preferences p LEFT JOIN latest_changes ON latest_changes.id = p.id
             ORDER BY p.seq`,
            [orgId, userId],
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
    return tryQuery("memory.findQuotedUserTurn", async () => {
        const { rows } = await pool.query<{ seq: string }>(
            `WITH needle AS (SELECT lower(btrim(regexp_replace($3, '[[:space:]]+', ' ', 'g'))) AS quote)
             SELECT m.seq::text
             FROM cortex_analysis_threads t JOIN messages m ON m.thread_id = t.thread_id
             CROSS JOIN needle
             CROSS JOIN LATERAL (SELECT m.message_envelope->'message'->'content' AS content) AS user_message
             WHERE t.analysis_id = $1 AND t.thread_id = $2 AND ${GENUINE_USER_MESSAGE} AND needle.quote <> ''
             AND strpos(lower(btrim(regexp_replace(
                 CASE json_typeof(user_message.content)
                     WHEN 'string' THEN user_message.content #>> '{}'
                     WHEN 'array' THEN (
                         SELECT string_agg(part->>'text', ' ' ORDER BY position)
                         FROM json_array_elements(user_message.content) WITH ORDINALITY AS parts(part, position)
                         WHERE part->>'type' = 'text'
                     )
                 END, '[[:space:]]+', ' ', 'g'))), needle.quote) > 0
             ORDER BY m.seq DESC LIMIT 1`,
            [args.analysisId, args.threadId, args.quote],
        );
        const row = rows[0];
        return row === undefined ? null : `${args.threadId}:${row.seq}`;
    });
}
