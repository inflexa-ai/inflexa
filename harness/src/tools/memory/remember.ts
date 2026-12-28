/**
 * `remember` — the conversation agent's quiet, append-only write interface over `MemoryPort.write`.
 *
 * Replaces `update_working_memory`. Supports writing typed entries into the shared
 * analysis memory log (`scope: "analysis"`) and user preferences into the user's
 * organization scope (`scope: "user"`).
 *
 * When the model writes a `goal` (or cites a user turn via `quote`), the tool resolves
 * `quote` against genuine non-synthetic `user` messages in the current thread and attaches
 * a verifiable `quote_turn` link (`<threadId>:<seq>`) so an agent cannot adopt a goal
 * without a person turn stating or accepting it.
 */

import { err, ok, type Result, type ResultAsync } from "neverthrow";
import { z } from "zod";

import { analysisScopeOf } from "../../auth/types.js";
import type { DbError } from "../../lib/db-result.js";
import { toThrowable } from "../../lib/result.js";
import { MAX_MEMORY_TITLE_CHARS, MEMORY_CONFIDENCES, MEMORY_ENTRY_TYPES, type MemoryLink, type MemoryPort } from "../../memory/port.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";
import { durableStepKey } from "../workspace/edit-file.js";

export const MAX_MEMORY_ENTRY_CHARS = 4_000;
const MIN_VERIFIED_QUOTE_CHARS = 8;

// `quote_turn` is excluded from caller-supplied links; the tool constructs verified
// `quote_turn` links exclusively from `quote` matched against genuine user messages.
const TOOL_LINK_RELATIONS = ["supports", "supersedes", "refutes", "answers", "serves_goal", "refines", "drops", "duplicates", "from_run"] as const;

const LinkSchema = z.object({
    relation: z.enum(TOOL_LINK_RELATIONS),
    target: z.string().min(1),
});

const inputSchema = z
    .object({
        scope: z
            .enum(["analysis", "user"])
            .optional()
            .default("analysis")
            .describe(
                "`analysis` appends a typed entry to the shared analysis memory log (default). " +
                    "`user` saves a durable personal preference of the user in their organization.",
            ),
        type: z
            .enum(MEMORY_ENTRY_TYPES)
            .optional()
            .describe(
                "Required for scope='analysis': `goal`, `decision`, `constraint`, `hypothesis`, `question`, `finding`, `caveat`, or `deliverable`. Omit for scope='user'.",
            ),
        title: z.string().min(1).max(MAX_MEMORY_TITLE_CHARS).optional().describe("Optional short title (useful for findings and deliverables)."),
        text: z.string().min(1).max(MAX_MEMORY_ENTRY_CHARS).describe("Concise, self-contained text to remember."),
        confidence: z
            .enum(MEMORY_CONFIDENCES)
            .optional()
            .describe("Confidence level: `high`, `medium`, or `low`. Defaults to `high` for goal/decision/constraint, `medium` otherwise."),
        origin: z
            .enum(["user", "agent"])
            .optional()
            .describe("Whether the person directly stated this (`user`) or you derived it (`agent`). Defaults to `agent`."),
        quote: z
            .string()
            .min(1)
            .max(500)
            .optional()
            .describe(
                "REQUIRED when type='goal' (and used when refuting a claim on the user's explicit instruction): " +
                    "a verbatim excerpt from the user's message in this chat that shows it. Verified against actual user messages.",
            ),
        links: z
            .array(LinkSchema)
            .optional()
            .describe(
                "Optional typed links to existing entry ids (`supports`, `supersedes`, `refutes`, `answers`, `serves_goal`, `refines`, `drops`, `duplicates`) or a run (`from_run` with runId). " +
                    "Never invent an entry id or runId.",
            ),
        supersedes: z.string().min(1).optional().describe("For scope='user': optional preference id that this preference replaces."),
        drops: z.string().min(1).optional().describe("For scope='user': optional preference id to retire."),
    })
    .refine((d) => d.scope !== "analysis" || d.type !== undefined, {
        message: "type is required when scope is 'analysis'",
        path: ["type"],
    });

type Input = z.infer<typeof inputSchema>;

export type RememberOutput = {
    readonly ok: true;
    readonly scope: "analysis" | "user";
    readonly entryIds: readonly string[];
};

export type FindQuotedUserTurn = (args: {
    readonly analysisId: string;
    readonly threadId: string;
    readonly quote: string;
}) => ResultAsync<string | null, DbError>;

export type RememberToolDeps = {
    readonly memory: MemoryPort;
    readonly findQuotedUserTurn?: FindQuotedUserTurn;
    readonly stepKey?: () => string | undefined;
};

export function createRememberTool(deps: RememberToolDeps): Tool<Input, RememberOutput> {
    const stepKey = deps.stepKey ?? durableStepKey;

    return defineTool({
        id: "remember",
        inline: true,
        quiet: true,
        description:
            "Record a durable item in memory without telling the user. Memory is append-only: never overwrite or delete earlier facts — " +
            "link a new entry with `supersedes`, `refines`, `drops`, `answers`, `supports`, or `refutes`.\n\n" +
            '- `scope: "analysis"` (default): shared across all threads of this analysis. Types:\n' +
            "  - `goal`: what the person wants to find out in this analysis. You decide when a question became the goal: it needs more than one answer, " +
            "and the work serves it. A lookup, or a question about one file, is no goal. Write it as a short scientific question, because it gives the analysis its name. " +
            "MUST include `quote`: the exact words of the person that show it. Do not ask for a goal, and do not wait for one. " +
            "When the work moves on, link the new goal with `refines` or `supersedes`.\n" +
            "  - `constraint`: a binding rule (user-stated or derived).\n" +
            "  - `decision`: a methodological or analytical choice.\n" +
            "  - `hypothesis`: an active testable hypothesis.\n" +
            "  - `question`: an open scientific question.\n" +
            "  - `finding`: a conclusion (run syntheses are folded automatically; add chat findings only when not already in a run synthesis, and link `from_run` when citing a run).\n" +
            "  - `caveat`: a limitation or confound.\n" +
            "  - `deliverable`: a produced artifact status (report, manuscript, table).\n" +
            '- `scope: "user"`: a durable personal preference of the user in this organization (citation style, preferred format, conventions).',
        inputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: (input) => (input.scope === "user" ? "remember user preference" : `remember ${input.type ?? "entry"}`),
        execute: async (input, ctx): Promise<Result<RememberOutput, ToolError>> => {
            const scope = analysisScopeOf(ctx.session.scope);
            // A tool call from the conversation agent always carries agent authorship —
            // the model cannot self-assign `person` authority to confirm or refute claims.
            const author = { kind: "agent" as const, id: ctx.session.provenance.agentId, chatId: scope.threadId };

            if (input.scope === "user") {
                const orgId = ctx.session.identity.org.trim();
                if (orgId.length === 0) {
                    return err({
                        error: "user-level preference memory is unavailable because this session carries no organization id.",
                        retryable: false,
                    });
                }
                const written = await deps.memory.write({
                    scope: { kind: "user", orgId, userId: ctx.session.identity.user },
                    draft: {
                        kind: "preference",
                        text: input.text,
                        source: input.origin === "user" ? "stated" : "observed",
                        supersedes: input.supersedes,
                        drops: input.drops,
                    },
                    author,
                    callKey: stepKey(),
                    session: ctx.session,
                });
                if (written.isErr()) {
                    if (written.error.type === "memory_access_denied") return err({ error: written.error.reason, retryable: false });
                    throw toThrowable(written.error);
                }
                if (!written.value.accepted) return err({ error: written.value.reason, retryable: true });
                return ok({ ok: true, scope: "user", entryIds: written.value.entryIds });
            }

            const entryType = input.type;
            if (entryType === undefined) return err({ error: "type is required when scope is 'analysis'", retryable: true });

            const links: MemoryLink[] = [...(input.links ?? [])];
            if (input.quote !== undefined) {
                const trimmedQuote = input.quote.trim();
                if (trimmedQuote.length < MIN_VERIFIED_QUOTE_CHARS) {
                    return err({
                        error: `quote must be at least ${MIN_VERIFIED_QUOTE_CHARS} characters from the user's message so it unambiguously cites their statement.`,
                        retryable: true,
                    });
                }
                if (scope.threadId === undefined || deps.findQuotedUserTurn === undefined) {
                    return err({
                        error: "cannot verify `quote` without an active conversation thread.",
                        retryable: false,
                    });
                }
                const found = await deps.findQuotedUserTurn({
                    analysisId: scope.analysisId,
                    threadId: scope.threadId,
                    quote: trimmedQuote,
                });
                if (found.isErr()) throw toThrowable(found.error);
                if (found.value === null) {
                    return err({
                        error: "No genuine user message in this thread contains that quote. Quote the user's exact words that show the goal or the decision.",
                        retryable: true,
                    });
                }
                if (!links.some((link) => link.relation === "quote_turn" && link.target === found.value)) {
                    links.push({ relation: "quote_turn", target: found.value });
                }
            }

            const defaultConfidence = entryType === "goal" || entryType === "decision" || entryType === "constraint" ? "high" : "medium";
            const written = await deps.memory.write({
                scope: { kind: "analysis", analysisId: scope.analysisId },
                draft: {
                    kind: "entry",
                    type: entryType,
                    title: input.title,
                    text: input.text,
                    confidence: input.confidence ?? defaultConfidence,
                    links,
                    origin: "chat",
                },
                author,
                callKey: stepKey(),
                session: ctx.session,
            });
            if (written.isErr()) {
                if (written.error.type === "memory_access_denied") return err({ error: written.error.reason, retryable: false });
                throw toThrowable(written.error);
            }
            if (!written.value.accepted) return err({ error: written.value.reason, retryable: true });
            return ok({ ok: true, scope: "analysis", entryIds: written.value.entryIds });
        },
    });
}
