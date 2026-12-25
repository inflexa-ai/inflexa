import { describe, expect, it } from "bun:test";
import { z } from "zod";

import { readFixture } from "../__fixtures__/fixture-runner.js";
import { presentGet } from "../../../lib/present.js";

describe("the UniProtKB oracle", () => {
    it("marks no field of the entry component as required", () => {
        // The published OpenAPI document is the evidence that the all-optional
        // search schema is contract-correct, and not a widening without a
        // reason.
        const oracle = z
            .object({
                components: z.object({
                    schemas: z.record(
                        z.string(),
                        z.object({
                            required: z.array(z.string()).optional(),
                            properties: z.record(z.string(), z.json()).optional(),
                        }),
                    ),
                }),
            })
            .parse(readFixture("uniprot", "uniprotkb_openapi.json"));
        const entry = presentGet(oracle.components.schemas, "UniProtKBEntry");

        expect(entry.required).toBeUndefined();
        expect(Object.keys(entry.properties ?? {})).toContain("genes");
    });
});
