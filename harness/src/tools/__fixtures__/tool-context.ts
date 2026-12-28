/**
 * Test-only `ToolContext` builder. Not a `*.test.ts` file, so the test
 * runner ignores it; imported by the tool unit tests.
 */

import { createCallLock } from "../../loop/call-lock.js";
import { makeSession } from "../../providers/__fixtures__/session.js";
import type { ToolContext } from "../define-tool.js";

/** A `ToolContext` plus the list of events its `emit` recorded. */
export type TestToolContext = {
    readonly ctx: ToolContext;
    /** Every event passed to `ctx.emit`, in call order. */
    readonly emitted: unknown[];
};

/** Build a `ToolContext` for tests; `emit` records into `emitted`. */
export function makeToolContext(signal?: AbortSignal): TestToolContext {
    const emitted: unknown[] = [];
    const ctx: ToolContext = {
        invocationId: "test-tool-call",
        by: { model: "test-model" },
        session: makeSession(),
        signal: signal ?? new AbortController().signal,
        callLock: createCallLock(),
        emit: (event) => {
            emitted.push(event);
        },
    };
    return { ctx, emitted };
}
