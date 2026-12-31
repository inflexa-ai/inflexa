/** The stop of a background call whose process is gone: what the provenance log keeps. No turn runs here, thus the test takes the registrations. */

import { afterAll, beforeAll, expect, it } from "bun:test";
import { err } from "neverthrow";
import type { Pool } from "pg";

import { withSchema } from "../../__tests__/setup/postgres.js";
import { keepingRecorder, keptFacts } from "../../__tests__/setup/prov-facts.js";
import { takeRegistrations } from "../../__tests__/setup/registrations.js";
import { insertCall } from "../../background/call-rows.js";
import { createNoopUsageRecorder } from "../../billing/noop-usage-recorder.js";
import { createThreadStore } from "../../memory/thread-store.js";
import { callKeyOf } from "../../provenance/event-id.js";
import { unusedChatProvider } from "../../providers/__fixtures__/chat-provider.js";
import { EMPTY_PROJECT_VIEW } from "../../workspace/project-view.js";
import { refusingReadAccess } from "../../workspace/__fixtures__/read-access.js";
import { registerChatTurns } from "../chat-turn-workflow.js";

const ANALYSIS = "aaaaaaaa-0000-4000-8000-000000000001";

let pool: Pool;
let drop: () => Promise<void>;
beforeAll(async () => {
    ({ pool, drop } = await withSchema("stop-lost-call"));
});
afterAll(async () => {
    await drop();
});

it("keeps one gap for a write, and none for a lookup (scenario: A stop of a call with no process)", async () => {
    (await createThreadStore(pool).createThread({ threadId: "t-1", analysisId: ANALYSIS, userId: "u-1" }))._unsafeUnwrap();
    const registrations = takeRegistrations();
    try {
        const turns = registerChatTurns({
            pool,
            resolveProjectView: () => Promise.resolve(EMPTY_PROJECT_VIEW),
            readAccess: refusingReadAccess,
            agents: { forThread: (threadType) => err({ type: "unregistered_thread_type", threadType }) },
            provider: unusedChatProvider(),
            observer: { provider: unusedChatProvider(), model: "small-test" },
            usageRecorder: createNoopUsageRecorder(),
            provRecorder: keepingRecorder(pool),
        });
        for (const tool of ["lookup", "write_file"]) {
            const callId = `turn-1:${tool}`;
            const identity = { executorId: "a-host-that-is-gone", incarnation: "first" };
            // The lease is over, thus no process holds the call.
            (await insertCall(pool, { callId, threadId: "t-1", turnId: "turn-1", toolCallId: tool, tool, identity, leaseMs: -1 }))._unsafeUnwrap();
            expect(await turns.stopCall(callId)).toEqual({ kind: "stopped" });
            expect(await turns.stopCall(callId)).toEqual({ kind: "ended", state: "canceled" });
        }
    } finally {
        registrations.restore();
    }

    const eventId = `call:${callKeyOf({ turnId: "turn-1", callId: "write_file" })}/interrupted`;
    expect(await keptFacts(pool, ANALYSIS)).toEqual([{ eventId, gap: "interrupted", delta: null }]);
});
