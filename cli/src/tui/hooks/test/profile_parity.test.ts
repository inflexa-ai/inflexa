import { afterEach, describe, expect, test } from "bun:test";
import { errAsync, okAsync } from "neverthrow";
import { createRoot } from "solid-js";

import type { ChatContext, DataProfileState, DataProfileView } from "../../../api/runs.ts";
import { describeClientError, type ClientError } from "../../../client/api.ts";
import { asStr256 } from "../../../lib/types.ts";
import { buildAnalysis, buildWorkspace } from "../../../test_support/builders.ts";
import type { Notice } from "../../theme.ts";
import type { Workspace } from "../../contexts/workspace.ts";
import { __resetBootForTest, __setBootStateForTest } from "../boot.ts";
import { __resetSidebarLiveForTest, refreshSidebarData, type RefreshOpts } from "../sidebar_live.ts";
import { __resetProfileParityForTest, driveProfileParity, watchProfileParity, type ParityDriverOpts, type ParityWatchOpts } from "../profile_parity.ts";

// The chat-context edge of the TUI (tui-harness-chat): the ask maps onto the sidebar and the notices offline, with an
// injected server read, and the reactive edge is driven with an injected `drive`, the real boot store, and the real
// sidebar snapshot.

const ANALYSIS = buildAnalysis({ id: "a1", name: asStr256("My analysis") });

/** A 500 of the server, as the client gives it. */
const SERVER_ERROR: ClientError = { type: "http", status: 500, body: { error: "internal_error", message: "The server failed to handle the request." } };

const CONTEXT: ChatContext = { analysisId: ANALYSIS.id, agentId: "conversation-agent", dataProfile: { status: null } };

/** Driver options whose `check` answers `answer`, and whose `refreshSidebar` and `notify` record calls. */
function driverOpts(answer: () => ReturnType<ParityDriverOpts["check"]> = () => okAsync(CONTEXT)): {
    opts: ParityDriverOpts;
    refreshedWith: string[];
    notices: Notice[];
    checks: string[];
} {
    const refreshedWith: string[] = [];
    const notices: Notice[] = [];
    const checks: string[] = [];
    const opts: ParityDriverOpts = {
        check: (analysisId) => {
            checks.push(analysisId);
            return answer();
        },
        refreshSidebar: (analysisId) => {
            refreshedWith.push(analysisId);
            return Promise.resolve();
        },
        notify: (notice) => {
            notices.push(notice);
        },
    };
    return { opts, refreshedWith, notices, checks };
}

describe("driveProfileParity", () => {
    test("an answer reads the sidebar again and raises no notice", async () => {
        const { opts, refreshedWith, notices } = driverOpts();
        await driveProfileParity(ANALYSIS, { currentAnalysisId: () => ANALYSIS.id }, opts);
        expect(refreshedWith).toEqual([ANALYSIS.id]);
        expect(notices).toEqual([]);
    });

    test("a failed ask is a warn notice with the error of the server, and pokes no sidebar", async () => {
        const { opts, refreshedWith, notices } = driverOpts(() => errAsync(SERVER_ERROR));
        await driveProfileParity(ANALYSIS, { currentAnalysisId: () => ANALYSIS.id }, opts);
        expect(refreshedWith).toEqual([]);
        expect(notices).toEqual([{ kind: "warn", text: `Could not read the context of "My analysis": ${describeClientError(SERVER_ERROR)}` }]);
    });

    test("a swap while the ask is in flight drops the poke and the notice", async () => {
        const { opts, refreshedWith, notices } = driverOpts(() => errAsync(SERVER_ERROR));
        let reads = 0;
        await driveProfileParity(ANALYSIS, { currentAnalysisId: () => (reads++ === 0 ? ANALYSIS.id : "a2") }, opts);
        expect(refreshedWith).toEqual([]);
        expect(notices).toEqual([]);
    });

    test("an analysis that is not open any more is not asked for", async () => {
        const { opts, checks } = driverOpts();
        await driveProfileParity(ANALYSIS, { currentAnalysisId: () => "a2" }, opts);
        expect(checks).toEqual([]);
    });
});

// --- the reactive edge (boot ready / swap) --------------------------------------------------------

afterEach(() => {
    __resetProfileParityForTest();
    __resetBootForTest();
    __resetSidebarLiveForTest();
});

function bootReady(): void {
    __setBootStateForTest({ phase: "ready", model: "m", connection: { provider: "anthropic", mode: "cliproxy" } });
}

/** A mutable workspace stand-in — the reactive edge reads `.analysis` off it live (no reactive store). */
function wsMut(id: string): Workspace {
    return buildWorkspace({ analysis: buildAnalysis({ id, name: asStr256(`n-${id}`) }) });
}

/** Record every `drive` call. */
function watchRecorder(): { opts: ParityWatchOpts; drives: string[] } {
    const drives: string[] = [];
    return {
        opts: {
            drive: (analysis) => {
                drives.push(analysis.id);
            },
        },
        drives,
    };
}

/** Mount `watchProfileParity` in a disposable reactive root; returns the dispose. */
function mountWatch(ws: Workspace, opts: ParityWatchOpts): () => void {
    let dispose: () => void = () => undefined;
    createRoot((d) => {
        dispose = d;
        watchProfileParity(ws, opts);
    });
    return dispose;
}

function profileState(over: Partial<DataProfileState>): DataProfileState {
    return {
        status: "running",
        error: null,
        startedAt: "2026-07-08T00:00:00.000Z",
        completedAt: null,
        result: null,
        workflowId: null,
        seedInputCount: null,
        ...over,
    };
}

/** Refresh options that publish `profile` as the profile snapshot, with no runs. */
function refreshOpts(profile: DataProfileView): RefreshOpts {
    return {
        ready: () => true,
        loadProfile: () => okAsync(profile),
        loadRuns: () => okAsync([]),
        loadActiveRuns: () => okAsync([]),
        loadRun: () => errAsync(SERVER_ERROR),
    };
}

describe("watchProfileParity — boot ready / swap edge", () => {
    test("never asks before ready, then asks once at the ready edge", () => {
        const h = watchRecorder();
        const dispose = mountWatch(wsMut("A"), h.opts);
        try {
            expect(h.drives).toEqual([]);
            bootReady();
            expect(h.drives).toEqual(["A"]);
        } finally {
            dispose();
        }
    });

    test("de-dups per analysis: a second mount of the same analysis does not ask again", () => {
        bootReady();
        const h = watchRecorder();
        const first = mountWatch(wsMut("A"), h.opts);
        first();
        const second = mountWatch(wsMut("A"), h.opts);
        try {
            expect(h.drives).toEqual(["A"]);
        } finally {
            second();
        }
    });

    test("a different analysis asks again", () => {
        bootReady();
        const h = watchRecorder();
        const first = mountWatch(wsMut("A"), h.opts);
        first();
        const second = mountWatch(wsMut("B"), h.opts);
        try {
            expect(h.drives).toEqual(["A", "B"]);
        } finally {
            second();
        }
    });

    test("a settled profile asks nothing (scenario: A settled profile runs no pass)", async () => {
        bootReady();
        const h = watchRecorder();
        const dispose = mountWatch(wsMut("A"), h.opts);
        try {
            await refreshSidebarData("A", refreshOpts(profileState({ status: "running" })));
            await refreshSidebarData("A", refreshOpts(profileState({ status: "completed", completedAt: "2026-07-08T00:01:00.000Z" })));
            expect(h.drives).toEqual(["A"]);
        } finally {
            dispose();
        }
    });
});
