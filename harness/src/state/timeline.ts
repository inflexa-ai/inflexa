import { errAsync, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { tryQuery, type DbError } from "../lib/db-result.js";
import { MEMORY_FINDING_VERDICTS, type MemoryFindingVerdict } from "../memory/port.js";
import type { Querier } from "./db.js";
import { RunStatus, type TerminalRunStatus } from "./schema.js";

export const TIMELINE_KINDS = ["runStarted", "runEnded", "reportDrafted", "findingAdded", "figureSaved"] as const;

export type TimelineKind = (typeof TIMELINE_KINDS)[number];

type TimelineBase = {
    /** The kind and the source key, joined by a colon. */
    readonly id: string;
    /** ISO 8601 with microseconds. */
    readonly at: string;
    readonly userId: string | null;
};

export type TimelineEvent =
    | (TimelineBase & {
          readonly kind: "runStarted";
          readonly runId: string;
          readonly planId: string | null;
          readonly title: string | null;
      })
    | (TimelineBase & {
          readonly kind: "runEnded";
          readonly runId: string;
          readonly planId: string | null;
          readonly title: string | null;
          readonly status: TerminalRunStatus;
      })
    | (TimelineBase & {
          readonly kind: "reportDrafted";
          readonly threadId: string;
          readonly versionId: string;
          readonly title: string | null;
      })
    | (TimelineBase & {
          readonly kind: "findingAdded";
          readonly entryId: string;
          readonly title: string | null;
          readonly text: string;
          readonly verdict: MemoryFindingVerdict | null;
          readonly runId: string | null;
      })
    | (TimelineBase & {
          readonly kind: "figureSaved";
          readonly path: string;
          readonly runId: string;
          readonly stepId: string | null;
      });

export type TimelinePage = {
    events: TimelineEvent[];
    /** The cursor after the last event, or null when the page exhausts the results. */
    nextCursor: string | null;
};

export type InvalidCursor = { type: "invalid_cursor" };

type TimelineRow = TimelineEvent & { readonly atUs: string };
type TimelineCursor = { readonly atUs: string; readonly id: string };

const COLUMNS = ["user_id", "run_id", "plan_id", "title", "status", "thread_id", "version_id", "entry_id", "text", "verdict", "path", "step_id"] as const;

type Column = (typeof COLUMNS)[number];

const TerminalStatus = RunStatus.exclude(["running"]);

const Common = { at_us_text: z.string(), id: z.string(), user_id: z.string().nullable() };

const TimelineRowSchema = z.discriminatedUnion("kind", [
    z.object({
        ...Common,
        kind: z.literal("runStarted"),
        run_id: z.string(),
        plan_id: z.string().nullable(),
        title: z.string().nullable(),
    }),
    z.object({
        ...Common,
        kind: z.literal("runEnded"),
        run_id: z.string(),
        plan_id: z.string().nullable(),
        title: z.string().nullable(),
        status: TerminalStatus,
    }),
    z.object({
        ...Common,
        kind: z.literal("reportDrafted"),
        thread_id: z.string(),
        version_id: z.string(),
        title: z.string().nullable(),
    }),
    z.object({
        ...Common,
        kind: z.literal("findingAdded"),
        entry_id: z.string(),
        title: z.string().nullable(),
        text: z.string(),
        verdict: z.enum(MEMORY_FINDING_VERDICTS).nullable(),
        run_id: z.string().nullable(),
    }),
    z.object({
        ...Common,
        kind: z.literal("figureSaved"),
        path: z.string(),
        run_id: z.string(),
        step_id: z.string().nullable(),
    }),
]);

type RawRow = z.infer<typeof TimelineRowSchema>;

function trimmedTitle(title: string | null): string | null {
    const trimmed = title?.trim() ?? "";
    return trimmed === "" ? null : trimmed;
}

// Keep the sub-millisecond digits so the displayed time has the same precision as the order.
function isoOfMicros(atUs: string): string {
    const micros = BigInt(atUs);
    const rest = ((micros % 1000n) + 1000n) % 1000n;
    const millis = (micros - rest) / 1000n;
    return `${new Date(Number(millis)).toISOString().slice(0, -1)}${rest.toString().padStart(3, "0")}Z`;
}

function rowOf(raw: RawRow): TimelineRow {
    const base = {
        id: raw.id,
        atUs: raw.at_us_text,
        at: isoOfMicros(raw.at_us_text),
        userId: raw.user_id,
    };
    switch (raw.kind) {
        case "runStarted":
            return { ...base, kind: raw.kind, runId: raw.run_id, planId: raw.plan_id, title: trimmedTitle(raw.title) };
        case "runEnded":
            return {
                ...base,
                kind: raw.kind,
                runId: raw.run_id,
                planId: raw.plan_id,
                title: trimmedTitle(raw.title),
                status: raw.status,
            };
        case "reportDrafted":
            return { ...base, kind: raw.kind, threadId: raw.thread_id, versionId: raw.version_id, title: raw.title };
        case "findingAdded":
            return {
                ...base,
                kind: raw.kind,
                entryId: raw.entry_id,
                title: raw.title,
                text: raw.text,
                verdict: raw.verdict,
                runId: raw.run_id,
            };
        case "figureSaved":
            return { ...base, kind: raw.kind, path: raw.path, runId: raw.run_id, stepId: raw.step_id };
        default: {
            const exhaustive: never = raw;
            return exhaustive;
        }
    }
}

// EXTRACT returns an exact numeric, which preserves the microseconds before the bigint cast.
const micros = (timestamp: string): string => `(EXTRACT(EPOCH FROM ${timestamp}) * 1000000)::bigint`;

/**
 * The id carries `COLLATE "C"`, so the order of ties and the keyset comparison do not depend on the locale of the
 * database: the cursor of a page reads the same order that the page was cut in.
 */
const eventId = (kind: TimelineKind, key: string): string => `('${kind}:' || ${key}) COLLATE "C"`;

const KEYSET = `WHERE (k.at_us, k.id) < ($3::bigint, $4::text COLLATE "C")`;

function projection(exprs: Partial<Record<Column, string>>): string {
    return COLUMNS.map((column) => `${exprs[column] ?? "NULL::text"} AS ${column}`).join(", ");
}

function branch(
    kind: TimelineKind,
    opts: {
        readonly source: string;
        readonly columns: Partial<Record<Column, string>>;
        readonly join?: string;
        readonly cursor: boolean;
    },
): string {
    return `(SELECT '${kind}'::text AS kind, page.at_us, page.id, ${projection(opts.columns)}
      FROM (SELECT k.* FROM (${opts.source}) k
             ${opts.cursor ? KEYSET : ""}
             ORDER BY k.at_us DESC, k.id DESC
             LIMIT $2) page
      ${opts.join ?? ""})`;
}

const RUN_STATUS_ENDED = `(${TerminalStatus.options.map((status) => `'${status}'`).join(", ")})`;

const PLAN_TITLE = `CASE WHEN jsonb_typeof(p.plan->'title') = 'string' THEN p.plan->>'title' END`;

const PLAN_JOIN = `LEFT JOIN cortex_plans p ON p.plan_id = page.plan_id AND p.analysis_id = $1`;

function branchOf(kind: TimelineKind, cursor: boolean): string {
    switch (kind) {
        case "runStarted":
            return branch(kind, {
                source: `SELECT ${micros("r.started_at::timestamptz")} AS at_us, ${eventId(kind, "r.run_id")} AS id,
                        r.run_id, r.plan_id, r.user_id
                   FROM cortex_runs r WHERE r.analysis_id = $1`,
                columns: { user_id: "page.user_id", run_id: "page.run_id", plan_id: "page.plan_id", title: PLAN_TITLE },
                join: PLAN_JOIN,
                cursor,
            });
        case "runEnded":
            return branch(kind, {
                source: `SELECT ${micros("r.completed_at::timestamptz")} AS at_us, ${eventId(kind, "r.run_id")} AS id,
                        r.run_id, r.plan_id, r.user_id, r.status
                   FROM cortex_runs r
                  WHERE r.analysis_id = $1 AND r.completed_at IS NOT NULL AND r.status IN ${RUN_STATUS_ENDED}`,
                columns: {
                    user_id: "page.user_id",
                    run_id: "page.run_id",
                    plan_id: "page.plan_id",
                    title: PLAN_TITLE,
                    status: "page.status",
                },
                join: PLAN_JOIN,
                cursor,
            });
        case "reportDrafted":
            // Filter thread liveness before the limit so deleted threads cannot displace live reports.
            return branch(kind, {
                source: `SELECT ${micros("v.created_at")} AS at_us, ${eventId(kind, "v.version_id")} AS id,
                        v.thread_id, v.version_id, t.title, t.user_id
                   FROM cortex_report_versions v
                   JOIN cortex_analysis_threads t ON t.thread_id = v.thread_id AND t.analysis_id = v.analysis_id
                  WHERE v.analysis_id = $1 AND t.deleted_at IS NULL`,
                columns: {
                    user_id: "page.user_id",
                    thread_id: "page.thread_id",
                    version_id: "page.version_id",
                    title: "page.title",
                },
                cursor,
            });
        case "findingAdded":
            return branch(kind, {
                source: `SELECT ${micros("e.created_at")} AS at_us, ${eventId(kind, "e.id")} AS id,
                        e.id AS entry_id, e.title, e.text, e.verdict, e.author_run_id AS run_id,
                        CASE WHEN e.author_kind = 'person' THEN e.author_id END AS user_id
                   FROM cortex_memory_entries e
                  WHERE e.analysis_id = $1 AND e.type = 'finding' AND e.confidence <> 'low'`,
                columns: {
                    user_id: "page.user_id",
                    run_id: "page.run_id",
                    entry_id: "page.entry_id",
                    title: "page.title",
                    text: "page.text",
                    verdict: "page.verdict",
                },
                cursor,
            });
        case "figureSaved":
            return branch(kind, {
                source: `SELECT ${micros("i.created_at")} AS at_us, ${eventId(kind, "i.path")} AS id,
                        i.path, i.run_id, i.step_id
                   FROM cortex_items i
                  WHERE i.owner_id = $1 AND i.owner_kind = 'analysis' AND i.origin = 'step' AND i.role = 'output'
                    AND i.artifact_type = 'figure'`,
                columns: { user_id: "r.user_id", run_id: "page.run_id", path: "page.path", step_id: "page.step_id" },
                join: `LEFT JOIN cortex_runs r ON r.run_id = page.run_id AND r.analysis_id = $1`,
                cursor,
            });
        default: {
            const exhaustive: never = kind;
            return exhaustive;
        }
    }
}

const MIN_BIGINT = -(2n ** 63n);
const MAX_BIGINT = 2n ** 63n - 1n;

function isBigintText(text: string): boolean {
    try {
        const n = BigInt(text);
        return String(n) === text && n >= MIN_BIGINT && n <= MAX_BIGINT;
    } catch {
        return false;
    }
}

const MAX_CURSOR_LENGTH = 2048;

/**
 * The cursor is base64url of `<at_us>:<id>`. The time has no colon, thus the first colon ends it. A cursor that does
 * not encode back to itself is malformed base64url or invalid UTF-8, and a NUL cannot go into a Postgres `text`.
 */
function decodeCursor(raw: string): TimelineCursor | null {
    if (raw.length > MAX_CURSOR_LENGTH) return null;
    const text = Buffer.from(raw, "base64url").toString("utf8");
    if (Buffer.from(text).toString("base64url") !== raw || text.includes("\u0000")) return null;
    const colon = text.indexOf(":");
    if (colon < 0) return null;
    const atUs = text.slice(0, colon);
    const id = text.slice(colon + 1);
    return id !== "" && isBigintText(atUs) ? { atUs, id } : null;
}

function encodeCursor(key: TimelineCursor): string {
    return Buffer.from(`${key.atUs}:${key.id}`).toString("base64url");
}

function eventOf(row: TimelineRow): TimelineEvent {
    const { atUs: _cursorTime, ...event } = row;
    return event;
}

export function queryAnalysisTimeline(
    pool: Querier,
    analysisId: string,
    opts: { limit: number; kinds: ReadonlySet<TimelineKind>; cursor?: string },
): ResultAsync<TimelinePage, DbError | InvalidCursor> {
    const after = opts.cursor === undefined ? undefined : decodeCursor(opts.cursor);
    if (after === null) return errAsync({ type: "invalid_cursor" });

    const branches = TIMELINE_KINDS.filter((kind) => opts.kinds.has(kind)).map((kind) => branchOf(kind, after !== undefined));
    if (branches.length === 0) return okAsync({ events: [], nextCursor: null });

    return tryQuery("timeline.queryAnalysisTimeline", async () => {
        const { rows } = await pool.query({
            text: `SELECT u.kind, u.at_us::text AS at_us_text, u.id, ${COLUMNS.map((column) => `u.${column}`).join(", ")}
               FROM (${branches.join("\n UNION ALL\n")}) u
              ORDER BY u.at_us DESC, u.id DESC
              LIMIT $2`,
            values: [analysisId, opts.limit + 1, ...(after === undefined ? [] : [after.atUs, after.id])],
        });
        const timelineRows = rows.map((raw) => rowOf(TimelineRowSchema.parse(raw)));
        const page = timelineRows.slice(0, opts.limit);
        const last = page.at(-1);
        return {
            events: page.map(eventOf),
            nextCursor: timelineRows.length > opts.limit && last !== undefined ? encodeCursor({ atUs: last.atUs, id: last.id }) : null,
        };
    });
}
