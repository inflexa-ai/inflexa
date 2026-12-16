/**
 * `recall_memory` — relevance-ranked read tool over `MemoryPort.recall`.
 */

import { ok, type Result } from "neverthrow";
import { z } from "zod";

import { scopeResource } from "../../auth/types.js";
import { toThrowable } from "../../lib/result.js";
import { MEMORY_ENTRY_TYPES, resolveOrgIdOf, type MemoryEntryWithState, type MemoryPort, type ResolveOrgId, type UserPreference } from "../../memory/port.js";
import { defineTool, type Tool, type ToolError } from "../define-tool.js";

const inputSchema = z.object({
    scope: z
        .enum(["analysis", "user"])
        .optional()
        .default("analysis")
        .describe(
            "`analysis` searches the shared append-only log of this analysis (default). `user` searches the current user's organization-scoped preferences.",
        ),
    query: z.string().min(1).max(500).describe("Keywords or question describing what to recall from memory."),
    types: z
        .array(z.enum(MEMORY_ENTRY_TYPES))
        .optional()
        .describe("Optional filter on analysis entry types (`goal`, `decision`, `constraint`, `hypothesis`, `question`, `finding`, `caveat`, `deliverable`)."),
    limit: z.number().int().min(1).max(30).optional().default(10).describe("Maximum number of entries to return (1-30, default 10)."),
    includeInactive: z
        .boolean()
        .optional()
        .default(false)
        .describe("When true, also include superseded, refined, dropped, answered, and refuted entries (low-confidence entries are always excluded)."),
});

export type RecallMemoryOutput =
    | {
          readonly scope: "analysis";
          readonly hits: readonly { readonly score: number; readonly entry: MemoryEntryWithState }[];
      }
    | {
          readonly scope: "user";
          readonly hits: readonly { readonly score: number; readonly preference: UserPreference }[];
      };

export function createRecallMemoryTool(deps: {
    readonly memory: MemoryPort;
    readonly resolveOrgId?: ResolveOrgId;
}): Tool<z.infer<typeof inputSchema>, RecallMemoryOutput> {
    return defineTool({
        id: "recall_memory",
        inline: true,
        quiet: true,
        description:
            'Search durable memory by relevance. Use `scope: "analysis"` (default) to find older findings, hypotheses, questions, decisions, constraints, caveats, or deliverables from this analysis (each hit includes its id, derived state, confidence, and links). ' +
            'Use `scope: "user"` to check the user\'s preferences within their organization.',
        inputSchema,
        view: {
            input: (input) => input,
            result: (_input, result) => result,
            error: true,
        },
        describeCall: (input) => {
            const trimmed = input.query.trim();
            return trimmed.length > 0 ? `recall ${input.scope}: ${trimmed}` : `recall ${input.scope} memory`;
        },
        execute: async (input, ctx): Promise<Result<RecallMemoryOutput, ToolError>> => {
            if (input.scope === "user") {
                const orgId = await resolveOrgIdOf(deps.resolveOrgId, ctx.session);
                if (orgId === undefined) {
                    return ok({ scope: "user", hits: [] });
                }
                const recalled = await deps.memory.recall({
                    scope: { kind: "user", orgId, userId: ctx.session.identity.user },
                    query: input.query,
                    limit: input.limit,
                    includeInactive: input.includeInactive,
                    session: ctx.session,
                });
                if (recalled.isErr()) {
                    if (recalled.error.type === "memory_access_denied") throw new Error(recalled.error.reason);
                    throw toThrowable(recalled.error);
                }
                return ok({
                    scope: "user",
                    hits: recalled.value.kind === "user" ? recalled.value.hits : [],
                });
            }

            const analysisId = scopeResource(ctx.session.scope).resourceId;
            const recalled = await deps.memory.recall({
                scope: { kind: "analysis", analysisId },
                query: input.query,
                types: input.types,
                limit: input.limit,
                includeInactive: input.includeInactive,
                session: ctx.session,
            });
            if (recalled.isErr()) {
                if (recalled.error.type === "memory_access_denied") throw new Error(recalled.error.reason);
                throw toThrowable(recalled.error);
            }
            return ok({
                scope: "analysis",
                hits: recalled.value.kind === "analysis" ? recalled.value.hits : [],
            });
        },
    });
}
