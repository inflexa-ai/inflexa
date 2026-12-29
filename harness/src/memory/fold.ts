/**
 * Internal fold of one run synthesis (`runs/{runId}/synthesis.json`) into typed
 * append-only analysis memory entries and links.
 *
 * One small-model call compares the new synthesis findings and limitations against
 * active entries. Deterministic post-rules validate every target id, block invalid
 * link shapes (such as `supports` targeting a `goal`), cap extracted open questions
 * at 3, and degrade gracefully to deterministic appends if the model call fails.
 */

import { randomUUID } from "node:crypto";
import { z } from "zod";

import type { AgentSession } from "../auth/types.js";
import type { UsageRecorder } from "../billing/usage-recorder.js";
import { createNoopLogger } from "../lib/console-logger.js";
import type { Logger } from "../lib/logger.js";
import { safeParseJsonAs } from "../lib/parse-json.js";
import type { ObserverModel } from "../loop/compaction.js";
import { continueLoop, finalText } from "../loop/run-loop.js";
import type { AgentDefinition } from "../loop/types.js";
import { cutWithoutSecrets } from "../input-sanitization.js";
import { cutText, isAllDigits } from "../lib/text.js";
import { isSafeEvidencePath, MAX_EVIDENCE_LINKS_PER_KIND, MAX_PMID_CHARS, type RunSynthesis } from "../schemas/run-synthesis.js";
import { recordMemoryFold, type MemoryFoldResult } from "./metrics.js";
import type { MemoryAuthor, MemoryEntryWithState, MemoryFindingVerdict, MemoryLink } from "./port.js";

export const MAX_FOLD_OPEN_QUESTIONS = 3;

const FOLD_SYSTEM_PROMPT = `You fold the synthesis of one bioinformatics analysis run into the shared append-only memory log of the analysis.
Output ONE valid JSON object only, with no markdown fences and no surrounding prose.

For each new finding (by its index k), compare it with active_log entries:
- "duplicate": the exact same claim as an existing finding (target = that entry id).
- "supersedes": the same question as an existing entry, with a newer or corrected answer (target = that entry id).
- "refutes": contradicts an existing finding or hypothesis (target = that entry id).
- "new": none of the above (target = null).

Also provide:
- "supports": list of existing non-goal entry ids (findings or hypotheses) this finding supports.
- "answers": list of existing question or hypothesis entry ids this finding settles.
- "serves_goal": the active goal entry id this finding serves, or null.

From limitations, extract at most 3 open_questions: concrete questions a later run, a new dataset, or the user can answer (max 180 chars each). Skip generic caveats.
List answered_questions where a new finding (by index by_finding_k) answers an existing open question id.

Exact JSON shape:
{"findings":[{"k":0,"relation":"new","target":null,"supports":[],"answers":[],"serves_goal":null}],"open_questions":[{"text":"...","from_limitation":0}],"answered_questions":[{"question":"E1","by_finding_k":0}]}`;

const FoldFindingDecisionSchema = z.object({
    k: z.number().int().min(0),
    relation: z.enum(["new", "duplicate", "supersedes", "refutes"]).default("new"),
    target: z.string().nullable().optional(),
    supports: z.array(z.string()).optional().default([]),
    answers: z.array(z.string()).optional().default([]),
    serves_goal: z.string().nullable().optional(),
});

const FoldOpenQuestionSchema = z.object({
    text: z.string().min(1),
    from_limitation: z.number().int().min(0).optional(),
});

const FoldAnsweredQuestionSchema = z.object({
    question: z.string().min(1),
    by_finding_k: z.number().int().min(0),
});

const FoldResponseSchema = z.object({
    findings: z.array(FoldFindingDecisionSchema).optional().default([]),
    open_questions: z.array(FoldOpenQuestionSchema).optional().default([]),
    answered_questions: z.array(FoldAnsweredQuestionSchema).optional().default([]),
});

type FoldResponse = z.infer<typeof FoldResponseSchema>;

export type FoldedEntryDraft = {
    readonly id: string;
    readonly type: "finding" | "question" | "caveat";
    readonly title?: string;
    readonly text: string;
    readonly confidence: "high" | "medium" | "low";
    readonly verdict?: MemoryFindingVerdict;
    readonly origin: "synthesis";
    readonly author: MemoryAuthor;
    readonly links: readonly MemoryLink[];
};

export type FoldSynthesisDeps = {
    readonly observer?: ObserverModel;
    readonly usageRecorder?: UsageRecorder;
    readonly logger?: Logger;
    readonly newId?: () => string;
};

function stripCodeFence(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed.startsWith("```")) return trimmed;
    const firstNewline = trimmed.indexOf("\n");
    const afterOpen = firstNewline >= 0 ? trimmed.slice(firstNewline + 1) : trimmed.slice(3);
    const closed = afterOpen.trimEnd();
    return (closed.endsWith("```") ? closed.slice(0, -3) : closed).trim();
}

/** Parse and schema-validate the first JSON object from a model reply, tolerating optional code fences. */
export function parseJsonObject<T>(raw: string, schema: z.ZodType<T>): z.ZodSafeParseResult<T> {
    const unfenced = stripCodeFence(raw);
    try {
        return safeParseJsonAs(unfenced, schema);
    } catch {
        const start = unfenced.indexOf("{");
        const end = unfenced.lastIndexOf("}");
        if (start >= 0 && end > start) {
            return safeParseJsonAs(unfenced.slice(start, end + 1), schema);
        }
        throw new Error("no JSON object found in model reply");
    }
}

function emptyFoldResponse(): FoldResponse {
    return { findings: [], open_questions: [], answered_questions: [] };
}

function buildFoldPayload(active: readonly MemoryEntryWithState[], synthesis: RunSynthesis): string {
    const activeLog = active
        .filter(
            (entry) =>
                entry.state === "active" &&
                entry.confidence !== "low" &&
                (entry.type === "goal" || entry.type === "hypothesis" || entry.type === "question" || entry.type === "finding"),
        )
        .map((entry) => ({
            id: entry.id,
            type: entry.type,
            text: cutText(entry.title ?? entry.text, 220),
            confidence: entry.confidence,
        }));
    const newFindings = synthesis.findings.map((finding, k) => ({
        k,
        title: cutWithoutSecrets(finding.title, 220),
        description: cutWithoutSecrets(finding.description, 450),
        verdict: finding.verdict,
        confidence: finding.confidence,
        confirmation: cutWithoutSecrets(finding.confirmation, 200),
        citations: finding.references.map((r) => `pmid:${r.pmid} (${r.concordance})`),
        files: finding.files,
        deliverables: finding.deliverables,
        step: finding.stepId,
    }));
    const limitations = synthesis.limitations.map((text, i) => ({
        i,
        text: cutWithoutSecrets(text, 300),
    }));
    return JSON.stringify({ active_log: activeLog, new_findings: newFindings, limitations });
}

function foldAgent(model: string): AgentDefinition {
    return {
        id: "memory-run-fold",
        systemPrompt: FOLD_SYSTEM_PROMPT,
        model,
        tools: [],
        maxIterations: 1,
    };
}

/**
 * Fold one run synthesis against active analysis entries, returning the immutable
 * entry drafts ready for atomic persistence.
 */
export async function foldRunSynthesis(
    deps: FoldSynthesisDeps,
    args: {
        readonly runId: string;
        readonly synthesis: RunSynthesis;
        readonly activeEntries: readonly MemoryEntryWithState[];
        readonly author: MemoryAuthor;
        readonly session?: AgentSession;
    },
): Promise<FoldedEntryDraft[]> {
    const { runId, synthesis, activeEntries, author, session } = args;
    const startMs = performance.now();
    if (synthesis.findings.length === 0 && synthesis.limitations.length === 0) {
        recordMemoryFold("skipped", performance.now() - startMs);
        return [];
    }

    const logger = (deps.logger ?? createNoopLogger()).named("memory.fold").with({ runId });
    const mintId = deps.newId ?? (() => `mem_${randomUUID().slice(0, 12)}`);

    let parsed: FoldResponse = emptyFoldResponse();
    let foldResult: MemoryFoldResult = "fallback";
    if (deps.observer !== undefined && session !== undefined) {
        try {
            const payload = buildFoldPayload(activeEntries, synthesis);
            const result = await continueLoop(
                foldAgent(deps.observer.model),
                [],
                {
                    text: payload,
                    mask: "none",
                    maxRequests: 1,
                    accountingAgentId: "memory-run-fold",
                    endOnRequestRefusal: true,
                },
                session,
                {
                    provider: deps.observer.provider,
                    signal: new AbortController().signal,
                    emit: () => undefined,
                    logger: deps.logger,
                    usageRecorder: deps.usageRecorder,
                    promptCache: "off",
                },
            );
            const text = finalText(result.messages).trim();
            if (result.finish.reason === "stop" && text.length > 0) {
                const candidate = parseJsonObject(text, FoldResponseSchema);
                if (candidate.success) {
                    parsed = candidate.data;
                    foldResult = "model";
                } else {
                    logger.warn("run synthesis fold output failed schema validation; using deterministic append", {
                        issues: candidate.error.issues.map((i) => i.message),
                    });
                }
            } else {
                logger.warn("run synthesis fold returned no usable text; using deterministic append", { finishReason: result.finish.reason });
            }
        } catch (cause) {
            logger.warn("run synthesis fold model call failed; using deterministic append", logger.errorFields(cause));
        }
    }
    recordMemoryFold(foldResult, performance.now() - startMs);

    const activeById = new Map<string, MemoryEntryWithState>();
    for (const entry of activeEntries) {
        if (entry.state === "active" && entry.confidence !== "low") {
            activeById.set(entry.id, entry);
        }
    }

    const decisionByIndex = new Map(parsed.findings.map((decision) => [decision.k, decision]));
    const answeredByFinding = new Map<number, string[]>();
    for (const ans of parsed.answered_questions) {
        const target = activeById.get(ans.question);
        if (target === undefined || (target.type !== "question" && target.type !== "hypothesis")) continue;
        const list = answeredByFinding.get(ans.by_finding_k);
        if (list !== undefined) list.push(target.id);
        else answeredByFinding.set(ans.by_finding_k, [target.id]);
    }

    const drafts: FoldedEntryDraft[] = [];

    for (let k = 0; k < synthesis.findings.length; k++) {
        const finding = synthesis.findings[k];
        if (finding === undefined) continue;
        const decision = decisionByIndex.get(k);
        const links: MemoryLink[] = [{ relation: "from_run", target: runId }];
        const seenLinkKeys = new Set<string>([`from_run:${runId}`]);
        const addLink = (relation: MemoryLink["relation"], target: string): void => {
            const key = `${relation}:${target}`;
            if (seenLinkKeys.has(key)) return;
            seenLinkKeys.add(key);
            links.push({ relation, target });
        };

        if (decision !== undefined) {
            const primaryTarget = decision.target ? activeById.get(decision.target) : undefined;
            // Run-synthesis findings may only duplicate, supersede, or refute other findings or hypotheses —
            // never an adopted goal, user constraint, decision, question, or deliverable.
            if (primaryTarget !== undefined && (primaryTarget.type === "finding" || primaryTarget.type === "hypothesis")) {
                if (decision.relation === "duplicate") addLink("duplicates", primaryTarget.id);
                else if (decision.relation === "supersedes") addLink("supersedes", primaryTarget.id);
                else if (decision.relation === "refutes") addLink("refutes", primaryTarget.id);
            }
            if (finding.verdict !== "not_supported") {
                for (const supportId of decision.supports) {
                    const target = activeById.get(supportId);
                    // `supports` targets only findings or hypotheses; goal alignment uses `serves_goal`.
                    if (target !== undefined && (target.type === "finding" || target.type === "hypothesis")) {
                        addLink("supports", target.id);
                    }
                }
            }
            for (const answerId of decision.answers) {
                const target = activeById.get(answerId);
                if (target !== undefined && (target.type === "question" || target.type === "hypothesis")) {
                    addLink("answers", target.id);
                }
            }
            if (decision.serves_goal) {
                const goalTarget = activeById.get(decision.serves_goal);
                if (goalTarget !== undefined && goalTarget.type === "goal") addLink("serves_goal", goalTarget.id);
            }
        }

        for (const extraAnswerId of answeredByFinding.get(k) ?? []) {
            addLink("answers", extraAnswerId);
        }
        // Data from the synthesis goes into the entry and its links by code, never through the fold model.
        let citesCount = 0;
        for (const ref of finding.references) {
            if (citesCount >= MAX_EVIDENCE_LINKS_PER_KIND) break;
            const pmid = ref.pmid.trim();
            if (pmid.length > 0 && pmid.length <= MAX_PMID_CHARS && isAllDigits(pmid)) {
                addLink("cites", `pmid:${pmid}`);
                citesCount += 1;
            }
        }
        let fileCount = 0;
        for (const filePath of finding.files) {
            if (fileCount >= MAX_EVIDENCE_LINKS_PER_KIND) break;
            const trimmed = filePath.trim();
            if (isSafeEvidencePath(trimmed)) {
                addLink("file", trimmed);
                fileCount += 1;
            }
        }
        let deliverableCount = 0;
        for (const deliverablePath of finding.deliverables) {
            if (deliverableCount >= MAX_EVIDENCE_LINKS_PER_KIND) break;
            const trimmed = deliverablePath.trim();
            if (isSafeEvidencePath(trimmed)) {
                addLink("deliverable", trimmed);
                deliverableCount += 1;
            }
        }

        const confirmation = finding.confirmation.trim();
        const description = finding.description.trim();
        const confirmationLabel = finding.verdict === "not_supported" ? "Basis" : "Confirmed by";
        const text = confirmation.length > 0 && !description.includes(confirmation) ? `${description} (${confirmationLabel}: ${confirmation})` : description;

        drafts.push({
            id: mintId(),
            type: "finding",
            title: finding.title,
            text,
            confidence: finding.confidence,
            verdict: finding.verdict,
            origin: "synthesis",
            author: { ...author, runId, stepId: finding.stepId },
            links,
        });
    }

    const questions = parsed.open_questions
        .map((q) => q.text.trim())
        .filter((text) => text.length > 0)
        .slice(0, MAX_FOLD_OPEN_QUESTIONS);
    for (const text of questions) {
        drafts.push({
            id: mintId(),
            type: "question",
            text,
            confidence: "medium",
            origin: "synthesis",
            author: { ...author, runId },
            links: [{ relation: "from_run", target: runId }],
        });
    }

    for (const limitation of synthesis.limitations) {
        const trimmed = limitation.trim();
        if (trimmed.length === 0) continue;
        drafts.push({
            id: mintId(),
            type: "caveat",
            text: trimmed,
            confidence: "medium",
            origin: "synthesis",
            author: { ...author, runId },
            links: [{ relation: "from_run", target: runId }],
        });
    }

    return drafts;
}
