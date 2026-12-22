import { expect } from "bun:test";

import { presentAt } from "../../../lib/present.js";
import { fixtureCase, runFixtureSuite } from "../__fixtures__/fixture-runner.js";
import { ReactomeParticipantsSchema, ReactomeSearchResponseSchema } from "../pathway-client.js";

runFixtureSuite("Reactome golden fixtures", [
    fixtureCase({
        name: "ReactomeSearchResponseSchema",
        provider: "reactome",
        fixture: "search-query-TP53.json",
        drift: "search-query-TP53.drift.json",
        schema: ReactomeSearchResponseSchema,
        assertOutput: (response) => {
            const entry = response.results?.[0]?.entries?.[0];
            expect(entry?.stId).toBe("R-HSA-5633007");
            // A search hit carries the query inside `<span class="highlighting">`.
            expect(entry?.name).toContain('<span class="highlighting"');
        },
    }),
    fixtureCase({
        name: "ReactomeParticipantsSchema",
        provider: "reactome",
        fixture: "data-participants.json",
        drift: "data-participants.drift.json",
        schema: ReactomeParticipantsSchema,
        assertOutput: (participants) => {
            expect(presentAt(participants, 0).displayName).toBe("p-T389/412-RPS6KB1 [cytosol]");
        },
    }),
]);
