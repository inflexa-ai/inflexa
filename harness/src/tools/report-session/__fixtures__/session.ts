/** One report session in memory, for the tests of the session tools. */

import type { Scope } from "../../../auth/types.js";
import type { DraftDocument } from "../../../report-model/draft.js";
import type { ReportSnapshot } from "../../../report-model/reference-resolver.js";
import type { DerivationRecord, RenderedView } from "../../../state/report-session-state.js";
import { makeToolContext } from "../../__fixtures__/tool-context.js";
import type { ToolContext } from "../../define-tool.js";
import type { ReportSessionStateGateway } from "../../report-authoring/authoring-tools.js";

export const SESSION_ANALYSIS_ID = "analysis-001";

export type MemorySession = {
    readonly gateway: ReportSessionStateGateway;
    /** Replace the draft, the same as an edit of the agent. */
    amend(document: DraftDocument): void;
    /** The view that the last preview saved. */
    rendered(): RenderedView | undefined;
    /** Let each later save and each later stamp fail. */
    failWrites(): void;
};

export function memorySession(
    threadId: string,
    document: DraftDocument,
    snapshot: ReportSnapshot,
    derivations: readonly DerivationRecord[] = [],
): MemorySession {
    let draft = document;
    let rendered: RenderedView | undefined;
    let failing = false;
    const seen = new Map<string, string>();
    const written = (thread: string, write: () => void): ReturnType<ReportSessionStateGateway["stampSeenChart"]> => {
        if (failing) return Promise.resolve({ outcome: "failed", detail: "the store is down" });
        if (thread !== threadId) return Promise.resolve({ outcome: "absent" });
        write();
        return Promise.resolve({ outcome: "stamped" });
    };
    return {
        gateway: {
            load: (thread) =>
                Promise.resolve(
                    thread === threadId
                        ? {
                              outcome: "found",
                              state: { document: structuredClone(draft), snapshot },
                              analysisId: SESSION_ANALYSIS_ID,
                              token: null,
                              seenCharts: Object.fromEntries(seen),
                              renderedHash: rendered?.hash ?? null,
                              derivations,
                          }
                        : { outcome: "absent" },
                ),
            persist: () => Promise.resolve({ outcome: "persisted" }),
            claimScript: () => Promise.resolve({ outcome: "claimed", changes: [] }),
            saveRenderedView: (thread, view) =>
                written(thread, () => {
                    rendered = view;
                }),
            stampSeenChart: (thread, blockId, hash) => written(thread, () => seen.set(blockId, hash)),
        },
        amend: (next) => {
            draft = next;
        },
        rendered: () => rendered,
        failWrites: () => {
            failing = true;
        },
    };
}

/** A tool context whose scope names a report thread, beside the events that its emit recorded. */
export function sessionContext(threadId: string, analysisId = SESSION_ANALYSIS_ID): { ctx: ToolContext; emitted: unknown[] } {
    const { ctx, emitted } = makeToolContext();
    const scope: Scope = { kind: "analysis", analysisId, projectId: "p1", threadId };
    return { ctx: { ...ctx, session: { ...ctx.session, scope } }, emitted };
}
