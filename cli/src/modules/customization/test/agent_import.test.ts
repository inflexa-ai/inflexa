import { describe, expect, test } from "bun:test";
import type { ResolvedAgent } from "@inflexa-ai/harness";

import { cloneDefinition } from "../agent_import.ts";

describe("cloneDefinition", () => {
    const analyst: ResolvedAgent = {
        id: "analyst",
        name: "Analyst",
        role: "executor",
        description: "Runs an analysis step.",
        prompt: "You are the analyst.",
        builtin: true,
        attachments: { connectors: ["pubmed"], mcp: ["lims"], skills: ["single-cell"] },
    };

    test("a clone of a built-in executor keeps its prompt, its description, and its attachments as resolved", () => {
        expect(cloneDefinition(analyst, "analyst", "my-analyst")._unsafeUnwrap()).toEqual({
            id: "my-analyst",
            name: "my-analyst",
            role: "executor",
            description: "Runs an analysis step.",
            prompt: "You are the analyst.",
            connectors: ["pubmed"],
            mcp: ["lims"],
            skills: ["single-cell"],
        });
    });

    test("a clone of an agent of a different role keeps the role", () => {
        const planner: ResolvedAgent = { ...analyst, id: "planner", role: "planner", prompt: "You plan." };

        expect(cloneDefinition(planner, "planner", "my-planner")._unsafeUnwrap()).toMatchObject({ id: "my-planner", role: "planner", prompt: "You plan." });
    });

    test("an agent that the catalog does not hold cannot clone", () => {
        expect(cloneDefinition(undefined, "analyst", "copy")._unsafeUnwrapErr()).toEqual({ type: "unknown_agent", id: "analyst" });
    });
});
