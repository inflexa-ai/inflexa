import { expect } from "bun:test";
import { z } from "zod";

import { fixtureCase, runFixtureSuite } from "../__fixtures__/fixture-runner.js";
import { TargetAssociationsDataSchema, TargetSafetyDataSchema } from "../opentargets-client.js";

// Each fixture holds the whole GraphQL response. Thus each schema under test is
// the `data` schema inside the same envelope that `gqlFetch` validates.
const TargetAssociationsResponseSchema = z.object({ data: TargetAssociationsDataSchema });
const TargetSafetyResponseSchema = z.object({ data: TargetSafetyDataSchema });

runFixtureSuite("Open Targets golden fixtures", [
    fixtureCase({
        name: "TargetAssociationsDataSchema",
        provider: "opentargets",
        fixture: "target_TP53.json",
        drift: "target_TP53.drift.json",
        schema: TargetAssociationsResponseSchema,
        assertOutput: (res) => {
            expect(res.data.target?.approvedSymbol).toBe("TP53");
            expect(res.data.target?.tractability?.length).toBeGreaterThan(0);
            expect(res.data.associations?.associatedDiseases?.rows?.[0]?.disease.name).toBe("Li-Fraumeni syndrome");
        },
    }),
    fixtureCase({
        name: "TargetAssociationsDataSchema, an id that Open Targets does not hold",
        provider: "opentargets",
        fixture: "target_invalid.json",
        drift: "target_TP53.drift.json",
        schema: TargetAssociationsResponseSchema,
        assertOutput: (res) => {
            // The SDL marks `Query.target` nullable, thus the explicit null is
            // data. `searchTargetAssociations` reads it and returns `null`, which
            // is the not-found answer, and never a thrown error.
            expect(res.data.target).toBeNull();
            expect(res.data.associations).toBeNull();
        },
    }),
    fixtureCase({
        name: "TargetSafetyDataSchema",
        provider: "opentargets",
        fixture: "safety_TP53.json",
        drift: "safety_TP53.drift.json",
        schema: TargetSafetyResponseSchema,
        assertOutput: (res) => {
            const liabilities = res.data.target?.safetyLiabilities ?? [];
            expect(liabilities.length).toBe(4);
            // A biosample row carries an explicit null label, and the schema admits it.
            expect(liabilities.some((liability) => (liability.biosamples ?? []).some((biosample) => biosample.tissueLabel === null))).toBe(true);
        },
    }),
]);
