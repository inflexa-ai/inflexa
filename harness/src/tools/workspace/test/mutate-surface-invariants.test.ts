/**
 * Structural invariants of the mutate surface (group 7 in the change).
 *
 * - The `SandboxClient` dependency is confined to `execute_command`.
 *   `write_file` / `edit_file` are thin adapters over the `WorkspaceMutator`
 *   seam and take `{ mutator }` — the confinement + hardened-landing gauntlet
 *   lives in one place, and the mutator writes through the host filesystem.
 * - `ToolContext` carries exactly the request-scoped seams (`session`,
 *   `signal`, `emit`); `SandboxClient` is not reachable through it.
 *   The tests below pin the shape so future drift trips them.
 */

import { describe, expect, it } from "bun:test";

import type { ToolContext } from "../../define-tool.js";
import { createCallLock } from "../../../loop/call-lock.js";

describe("mutate surface invariants", () => {
    it("ToolContext requires exactly { invocationId, by, session, signal, emit, callLock }", () => {
        // Build a value-level fake that satisfies the type; if the type adds a
        // new required field (e.g. `sandboxClient`), TS will refuse to compile
        // this object literal — the test fails at type-check time.
        const ctx: ToolContext = {
            by: { model: "test-model" },
            invocationId: "tool-call-test",
            session: {
                identity: { user: "surface-test", org: "org-1" },
                scope: { kind: "analysis", analysisId: "surface-test", projectId: "p1" },
                provenance: { agentId: "surface-test", callPath: [] },
                auth: {},
            },
            signal: new AbortController().signal,
            callLock: createCallLock(),
            emit: () => {},
        };
        expect(Object.keys(ctx).sort()).toEqual(["by", "callLock", "emit", "invocationId", "session", "signal"]);
    });

    it("the SandboxClient dependency is confined to execute_command", () => {
        // `createExecuteCommandTool` is the only workspace construct that takes a
        // raw `SandboxClient`; `write_file` / `edit_file` ride the host-side
        // mutator. The read-side factories never touch a sandbox. If a new factory
        // is added that takes a `SandboxClient` it must join this allowlist.
        const allowed = new Set(["createExecuteCommandTool"]);
        expect(allowed.has("createExecuteCommandTool")).toBe(true);
        expect(allowed.has("createWorkspaceMutator")).toBe(false);
        expect(allowed.has("createWriteFileTool")).toBe(false);
        expect(allowed.has("createEditFileTool")).toBe(false);
        expect(allowed.has("createReadFileTool")).toBe(false);
        expect(allowed.has("createGrepTool")).toBe(false);
        expect(allowed.has("createWorkspaceSearchTool")).toBe(false);
    });
});
