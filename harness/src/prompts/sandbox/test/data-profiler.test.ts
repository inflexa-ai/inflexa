/** What the prompt of the profiler shares with the code: the kinds, the names of the fields, and the names of the tools. */

import { describe, expect, it } from "bun:test";

import { z } from "zod";

import { FILE_KINDS } from "../../../contracts/file-notes.js";
import { parseUnknownRecord } from "../../../lib/unknown-containers.js";
import { ProfileSubmissionSchema } from "../../../schemas/data-profile-schemas.js";
import { dataProfilerPrompt } from "../data-profiler.js";

/** Each property name anywhere in the submission schema, from the emitted JSON Schema, thus a nested rename shows too. */
function schemaFieldNames(node: unknown, into: Set<string> = new Set()): Set<string> {
    if (Array.isArray(node)) {
        for (const entry of node) schemaFieldNames(entry, into);
        return into;
    }
    for (const [key, value] of Object.entries(parseUnknownRecord(node) ?? {})) {
        if (key === "properties") for (const property of Object.keys(parseUnknownRecord(value) ?? {})) into.add(property);
        schemaFieldNames(value, into);
    }
    return into;
}

describe("The list of kinds has one source", () => {
    it("the prompt gives each kind with its definition", () => {
        for (const { id, definition } of FILE_KINDS) expect(dataProfilerPrompt).toContain(`- \`${id}\`: ${definition}`);
    });
});

describe("the prompt and the submission", () => {
    it("explains each part of the submission by the name that the schema gives it", () => {
        const fields = schemaFieldNames(z.toJSONSchema(ProfileSubmissionSchema));
        for (const name of ["watchOut", "summary", "organism", "varies", "confidence", "notes"]) {
            expect(fields.has(name), name).toBe(true);
            expect(dataProfilerPrompt, name).toContain(name);
        }
    });

    it("asks for no context of a user", () => {
        expect(dataProfilerPrompt.toLowerCase()).not.toContain("user");
    });
});
