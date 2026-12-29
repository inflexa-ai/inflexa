/**
 * The open ask of a run agent. The run agent is a child of the analysis, not of a chat, thus its parent is the person:
 * each person with access to the analysis can answer its ask, where the run shows, and no chat answers it. A chat can
 * put a suggestion on the ask, and the person sends it or changes it.
 *
 * The ask lives on the thread of the run agent: `pending_ask_id`, `pending_ask_question`, and `pending_ask_detail`
 * with the options, the fallback, its deadline, and the suggestion of a chat.
 */

import { err, ok, okAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { KindRegistry } from "../inbox/kinds.js";
import { putItemWith, type ItemPayload } from "../inbox/items.js";
import { signalThreads } from "../inbox/thread-events.js";
import { tryMutation, tryQuery, withTransaction, type Connectable, type DbError } from "../lib/db-result.js";
import { scopeResource, type AgentSession } from "../auth/types.js";
import type { Querier } from "../state/db.js";
import { defineTool, type Tool } from "../tools/define-tool.js";
import { hasHiddenCharacter } from "../input-sanitization.js";
import { terminalTextSchema } from "../tools/terminal-text.js";

export type RunAskOption = { readonly id: string; readonly label: string };

export const RunAskDetailSchema = z.object({
    question: z.string(),
    options: z.array(z.object({ id: z.string(), label: z.string() })),
    /** The answer that applies at `fallbackAt`: its text, or the words "accept the blocker". */
    fallback: z.string().optional(),
    /** The option that the fallback picks. */
    fallbackOption: z.string().optional(),
    fallbackAt: z.string().optional(),
    /** The answer that a chat suggests, for the person to send or change. */
    suggestion: z.string().optional(),
});

export type RunAskDetail = z.infer<typeof RunAskDetailSchema>;

/** The open ask of the run agent of one run, as a host shows it. */
export type RunAsk = RunAskDetail & {
    readonly runId: string;
    /** The handle of the run agent, for example `run-3f9a1c2e`. */
    readonly handle: string;
    readonly askId: string;
};

/** The answer of a person: a text, an option of the ask, or the fallback of the ask now. */
export type RunAskReply = { readonly kind: "answer"; readonly text: string } | { readonly kind: "option"; readonly id: string } | { readonly kind: "fallback" };

export type RunAskAnswerOutcome =
    | { readonly kind: "applied"; readonly text: string }
    | { readonly kind: "not_found" }
    | { readonly kind: "already_answered" }
    | { readonly kind: "invalid"; readonly error: string }
    /** The person of the answer did not launch the run. Only the launcher of a run answers its asks. */
    | { readonly kind: "refused" };

const OpenAskRowSchema = z.object({
    run_id: z.string(),
    instance_key: z.string(),
    pending_ask_id: z.string(),
    pending_ask_detail: RunAskDetailSchema,
});

function runAskOf(row: unknown): RunAsk {
    const parsed = OpenAskRowSchema.parse(row);
    return {
        ...parsed.pending_ask_detail,
        runId: parsed.run_id,
        handle: `run-${parsed.instance_key}`,
        askId: parsed.pending_ask_id,
    };
}

/** The open asks of the run agents of an analysis, oldest run first. A run thread that is deleted gives none. */
export function openRunAsksOf(pool: Querier, analysisId: string): ResultAsync<RunAsk[], DbError> {
    return tryQuery("runAsks.open", async () => {
        const { rows } = await pool.query(
            `SELECT run_id, instance_key, pending_ask_id, pending_ask_detail FROM cortex_analysis_threads
              WHERE analysis_id = $1 AND thread_type = 'run' AND deleted_at IS NULL AND pending_ask_id IS NOT NULL AND pending_ask_detail IS NOT NULL
              ORDER BY created_at`,
            [analysisId],
        );
        return rows.map(runAskOf);
    });
}

/**
 * The open asks of the run agents of the runs `runIds`, in one read. A run with no open ask gives none, and neither does a
 * run thread that is deleted. With a `scope`, the read holds only the runs of that analysis. Without one, it reads over the
 * analyses.
 */
export function openRunAsksOfRuns(pool: Querier, runIds: readonly string[], scope?: { readonly analysisId: string }): ResultAsync<RunAsk[], DbError> {
    if (runIds.length === 0) return okAsync([]);
    return tryQuery("runAsks.openOfRuns", async () => {
        const { rows } = await pool.query(
            `SELECT run_id, instance_key, pending_ask_id, pending_ask_detail FROM cortex_analysis_threads
              WHERE run_id = ANY($1::text[]) AND thread_type = 'run' AND deleted_at IS NULL AND pending_ask_id IS NOT NULL AND pending_ask_detail IS NOT NULL
              ${scope === undefined ? "" : "AND analysis_id = $2"}
              ORDER BY created_at`,
            scope === undefined ? [[...runIds]] : [[...runIds], scope.analysisId],
        );
        return rows.map(runAskOf);
    });
}

/** The text that a reply gives the run agent, or the error of a reply that the ask cannot take. */
function textOfReply(detail: RunAskDetail, reply: RunAskReply): { readonly text: string } | { readonly error: string } {
    switch (reply.kind) {
        case "answer":
            return reply.text.trim().length === 0 ? { error: "An answer needs text." } : { text: reply.text };
        case "option": {
            const option = detail.options.find((candidate) => candidate.id === reply.id);
            return option === undefined ? { error: `The ask has no option ${reply.id}.` } : { text: option.label };
        }
        case "fallback":
            return detail.fallback === undefined ? { error: "The ask has no fallback." } : { text: detail.fallback };
        default: {
            const exhaustive: never = reply;
            throw new Error(`unknown reply: ${JSON.stringify(exhaustive)}`);
        }
    }
}

const AnsweredRowSchema = z.object({
    thread_id: z.string(),
    instance_key: z.string(),
    instance_generation: z.number(),
    pending_ask_id: z.string().nullable(),
    pending_ask_detail: RunAskDetailSchema.nullable(),
    launcher: z.string().nullable(),
});

/**
 * Answer the open ask of the run agent of a run, as the person of the session. Only the launcher of the run answers. The
 * first answer wins: the answer item and the clear of the ask commit together under the lock of the thread, thus a
 * second answer finds no open ask.
 */
export function answerRunAsk(
    pool: Connectable,
    kinds: KindRegistry,
    input: {
        readonly session: AgentSession;
        readonly runId: string;
        readonly askId: string;
        readonly reply: RunAskReply;
    },
): ResultAsync<RunAskAnswerOutcome, DbError> {
    return withTransaction(pool, "runAsks.answer", (client) =>
        tryQuery("runAsks.answer.lock", async () => {
            const { rows } = await client.query(
                `SELECT t.thread_id, t.instance_key, t.instance_generation, t.pending_ask_id, t.pending_ask_detail, r.user_id AS launcher
                   FROM cortex_analysis_threads t JOIN cortex_runs r ON r.run_id = t.run_id
                  WHERE t.thread_type = 'run' AND t.run_id = $1 FOR UPDATE OF t`,
                [input.runId],
            );
            return rows[0] === undefined ? null : AnsweredRowSchema.parse(rows[0]);
        }).andThen((row): ResultAsync<RunAskAnswerOutcome, DbError> => {
            if (row === null) return okAsync({ kind: "not_found" });
            if (row.launcher !== input.session.identity.user) return okAsync({ kind: "refused" });
            if (row.pending_ask_id !== input.askId || row.pending_ask_detail === null) return okAsync({ kind: "already_answered" });
            const resolved = textOfReply(row.pending_ask_detail, input.reply);
            if ("error" in resolved) return okAsync({ kind: "invalid", error: resolved.error });
            const payload: ItemPayload = {
                from: "the user",
                to: `run-${row.instance_key}`,
                instance: row.thread_id,
                generation: row.instance_generation,
                askId: input.askId,
                text: resolved.text,
            };
            if (input.reply.kind === "option") payload.option = input.reply.id;
            if (input.reply.kind === "fallback") payload.acceptedFallback = true;
            const answer = kinds.itemOf("agent.answer", {
                threadId: row.thread_id,
                source: "person",
                payload,
            });
            return putItemWith(client, answer).andThen((put) =>
                put === "duplicate"
                    ? okAsync<RunAskAnswerOutcome, DbError>({
                          kind: "already_answered",
                      })
                    : tryMutation("runAsks.answer.clear", () =>
                          client.query(
                              "UPDATE cortex_analysis_threads SET pending_ask_id = NULL, pending_ask_question = NULL, pending_ask_detail = NULL WHERE thread_id = $1",
                              [row.thread_id],
                          ),
                      )
                          .andThen(() => subscribedThreads(client, input.runId))
                          .andThen((threads) => signalThreads(client, [row.thread_id, ...threads], "ask"))
                          .map((): RunAskAnswerOutcome => ({
                              kind: "applied",
                              text: resolved.text,
                          })),
            );
        }),
    );
}

function subscribedThreads(client: Querier, runId: string): ResultAsync<string[], DbError> {
    return tryQuery("runAsks.subscribers", async () => {
        const { rows } = await client.query<{ thread_id: string }>("SELECT thread_id FROM cortex_run_subscriptions WHERE run_id = $1", [runId]);
        return rows.map((row) => row.thread_id);
    });
}

/** Put the suggestion of a chat on the open ask of a run agent. `no_ask`: the run agent of the handle has no open ask. */
export function suggestRunAnswer(
    pool: Connectable,
    input: {
        readonly analysisId: string;
        readonly handle: string;
        readonly text: string;
    },
): ResultAsync<"suggested" | "no_ask", DbError> {
    const key = input.handle.startsWith("run-") ? input.handle.slice("run-".length) : "";
    return withTransaction(pool, "runAsks.suggest", (client) =>
        tryQuery("runAsks.suggest.set", async () => {
            const { rows } = await client.query<{
                thread_id: string;
                run_id: string;
            }>(
                `UPDATE cortex_analysis_threads SET pending_ask_detail = jsonb_set(pending_ask_detail, '{suggestion}', to_jsonb($3::text))
                  WHERE analysis_id = $1 AND thread_type = 'run' AND instance_key = $2 AND pending_ask_id IS NOT NULL AND pending_ask_detail IS NOT NULL
                  RETURNING thread_id, run_id`,
                [input.analysisId, key, input.text],
            );
            return rows[0] ?? null;
        }).andThen((row) =>
            row === null
                ? okAsync<"suggested" | "no_ask", DbError>("no_ask")
                : subscribedThreads(client, row.run_id)
                      .andThen((threads) => signalThreads(client, [row.thread_id, ...threads], "ask"))
                      .map((): "suggested" | "no_ask" => "suggested"),
        ),
    );
}

/**
 * `suggest_answer` of a chat: a suggested answer to the open ask of a run agent. The person sends it or changes it, thus
 * the chat never answers the ask itself.
 */
export function createSuggestAnswerTool(deps: { readonly pool: Connectable }): Tool {
    return defineTool({
        id: "suggest_answer",
        description:
            "Suggest an answer to the open question of a run agent, when the user asks you for help with it. " +
            "The suggestion shows on the question, and the user sends it or changes it. Base it on the facts of this conversation, and say why in your reply. The run agent gets only `text`, thus an assumption that the answer rests on stands there too.",
        inputSchema: z.object({
            to: z.string().min(1).describe("The handle of the run agent, for example run-3f9a1c2e."),
            text: terminalTextSchema("The answer that you suggest, in the words that the run agent gets.").refine(
                (text) => !text.includes("\r") && !hasHiddenCharacter(text),
                "The text holds a character that the person does not see on the card. Write it with plain characters.",
            ),
        }),
        view: { input: (input) => input, error: true },
        describeCall: ({ to, text }) => `${to}: ${text}`,
        execute: async (input, ctx) => {
            const suggested = await suggestRunAnswer(deps.pool, {
                analysisId: scopeResource(ctx.session.scope).resourceId,
                handle: input.to,
                text: input.text,
            });
            if (suggested.isErr())
                return err({
                    error: "The suggestion could not be stored.",
                    retryable: true,
                });
            return suggested.value === "suggested"
                ? ok({ event: "suggested", to: input.to })
                : err({
                      error: `The ${input.to} has no open question.`,
                      retryable: false,
                  });
        },
    });
}
