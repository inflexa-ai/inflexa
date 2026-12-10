import { describe, expect, test } from "bun:test";

import { describePauseCause } from "../pause_words.ts";

describe("describePauseCause", () => {
    test("a sign-in of the organization names an admin, not the person", () => {
        const target = { kind: "mcp" as const, url: "https://lims.example/mcp" };

        expect(describePauseCause({ kind: "sign-in", target, owner: "org" })).toBe(
            "the MCP server https://lims.example/mcp needs a sign-in of an admin of the organization",
        );
        expect(describePauseCause({ kind: "sign-in", target, owner: "user" })).toBe("the MCP server https://lims.example/mcp needs a sign-in of the person");
    });
});
