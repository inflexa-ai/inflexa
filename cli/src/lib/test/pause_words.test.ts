import { describe, expect, test } from "bun:test";

import { describePauseCause, describePausedWait } from "../pause_words.ts";

describe("describePauseCause", () => {
    test("a sign-in of the organization names an admin, not the person", () => {
        const target = { kind: "mcp" as const, url: "https://lims.example/mcp" };

        expect(describePauseCause({ state: "paused", cause: { kind: "sign-in", target, owner: "org" } })).toBe(
            "the MCP server https://lims.example/mcp needs a sign-in of an admin of the organization",
        );
        expect(describePauseCause({ state: "paused", cause: { kind: "sign-in", target, owner: "user" } })).toBe(
            "the MCP server https://lims.example/mcp needs a sign-in of the person",
        );
    });

    test("a wait that retries names a service of the host that does not answer, and a paused wait names a refusal", () => {
        const wait = { attempt: 0, cause: { kind: "host" as const, reason: "storage_unavailable" } };

        expect(describePausedWait({ ...wait, state: "retrying" })).toBe("retrying: a service of the host does not answer (storage_unavailable), retry 1");
        expect(describePausedWait({ ...wait, state: "paused" })).toBe("paused: the host paused the work (storage_unavailable)");
    });
});
