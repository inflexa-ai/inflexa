import { createEffect, on } from "solid-js";
import type { ResultAsync } from "neverthrow";

import type { ChatContext } from "../../api/runs.ts";
import { describeClientError, type ClientError } from "../../client/api.ts";
import { fetchChatContext } from "../../client/runs.ts";
import type { Analysis } from "../../types/analysis.ts";
import type { Notice } from "../theme.ts";
import type { Workspace } from "../contexts/workspace.ts";
import { bootState } from "./boot.ts";
import { notify } from "./notice.ts";
import { refreshSidebarData } from "./sidebar_live.ts";

// The chat-context edge of the TUI (tui-harness-chat, "The local server keeps the profiles of the sources at parity,
// and the TUI asks at its edges"): the TUI asks the server for the chat context when the boot reaches `ready` with
// an analysis open, and again when the open analysis changes in place. The server owns the rest. A settled profile
// asks nothing, because the sidebar reads the settled state at its next poll. The de-dup memory below is module
// state — the same singleton shape as status.ts / notice.ts, correct because one chat screen is mounted at a time.

// The analysis id we last asked the chat context for. Module state so a repaint or a settled boot phase never asks
// again for an analysis already handled; a genuine swap to a different id asks again.
let lastAskedAnalysisId: string | null = null;

/** Test hook: forget the last analysis asked for. Test-only. */
export function __resetProfileParityForTest(): void {
    lastAskedAnalysisId = null;
}

/** Where an ask reports. `currentAnalysisId` is a live read of the open analysis, thus an ask drops what a swap made stale. */
export type DriveScope = {
    readonly currentAnalysisId: () => string | null;
};

/** The reactive watch's effectful edge, injectable so the boot/swap trigger is unit-testable offline. */
export type ParityWatchOpts = {
    /** Ask for the chat context of a live analysis, fire-and-forget. Real: {@link driveProfileParity}. */
    readonly drive: (analysis: Analysis, scope: DriveScope) => void;
};

const DEFAULT_PARITY_WATCH_OPTS: ParityWatchOpts = {
    drive: (analysis, scope) => void driveProfileParity(analysis, scope),
};

/**
 * Ask for the chat context at its one edge: the boot reaches `ready` with an analysis open, or the open analysis
 * changes in place. De-duped by the analysis id while one server stays ready, thus a repaint does not ask again; never
 * asks before `ready` (no runtime to ask). Called once from App's setup body (inside its reactive owner). `opts` is
 * injected only by tests.
 */
export function watchProfileParity(workspace: Workspace, opts: ParityWatchOpts = DEFAULT_PARITY_WATCH_OPTS): void {
    createEffect(
        on(
            () => [bootState().phase, workspace.analysis?.id ?? null] as const,
            ([phase, analysisId]) => {
                // Another server becomes ready next, for example after a change of the model connection. It knows no open of this chat.
                if (phase !== "ready") lastAskedAnalysisId = null;
                if (phase !== "ready" || analysisId === null) return;
                if (analysisId === lastAskedAnalysisId) return;
                const analysis = workspace.analysis;
                if (!analysis) return;
                lastAskedAnalysisId = analysisId;
                // A LIVE read of the open analysis (not the captured `analysis`), thus the ask can detect a swap
                // when its request resolves.
                opts.drive(analysis, { currentAnalysisId: () => workspace.analysis?.id ?? null });
            },
        ),
    );
}

/** The effectful edges of an ask, injectable so the outcome→side-effect mapping is unit-testable offline. */
export type ParityDriverOpts = {
    /** Real: `GET {A}/chat-context`. */
    readonly check: (analysisId: string) => ResultAsync<ChatContext, ClientError>;
    /** Re-read the sidebar's snapshots for an analysis. Real: {@link refreshSidebarData}. */
    readonly refreshSidebar: (analysisId: string) => Promise<void>;
    /** Raise a transient toast. Real: {@link notify}. */
    readonly notify: (notice: Notice) => void;
};

const DEFAULT_PARITY_DRIVER_OPTS: ParityDriverOpts = {
    check: (analysisId) => fetchChatContext(analysisId),
    refreshSidebar: refreshSidebarData,
    notify,
};

/**
 * Ask the server for the chat context, then read the sidebar again. A failed ask is a warn notice. When the open
 * analysis changed while the request was in flight, drop both the poke and the notice: `refreshSidebarData`'s
 * generation token is last-STARTED-wins, not analysis-keyed, thus a poke with a stale id would tear the snapshots of
 * the old analysis into the store that the user views for the new one.
 */
export async function driveProfileParity(analysis: Analysis, scope: DriveScope, opts: ParityDriverOpts = DEFAULT_PARITY_DRIVER_OPTS): Promise<void> {
    if (scope.currentAnalysisId() !== analysis.id) return;
    const context = await opts.check(analysis.id);
    if (scope.currentAnalysisId() !== analysis.id) return;
    context.match(
        () => void opts.refreshSidebar(analysis.id),
        (e) => opts.notify({ kind: "warn", text: `Could not read the context of "${analysis.name}": ${describeClientError(e)}` }),
    );
}
