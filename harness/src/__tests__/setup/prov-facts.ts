/** The facts of the provenance log that a unit of work keeps, with no log: the rows of a recorder that never sends. */

import { createKeypairSigner } from "@inflexa-ai/prov-kernel";
import { errAsync, type ResultAsync } from "neverthrow";
import { z } from "zod";

import type { Connectable } from "../../lib/db-result.js";
import type { Logger } from "../../lib/logger.js";
import { parseJsonAs } from "../../lib/parse-json.js";
import { entryOf, type ProvActors, type ProvFact } from "../../provenance/event-map.js";
import { createProvRecorder, type ProvRecorder } from "../../provenance/recorder.js";
import type { Querier } from "../../state/db.js";
import { silentLogger } from "./logger.js";

const actors: ProvActors = {
    program: () => ({ kind: "system", label: "host", version: "1.0.0" }),
    person: (id) => ({ kind: "user", id }),
    starterOf: (id) => ({ kind: "user", id }),
    providerOf: () => undefined,
};

const signer = createKeypairSigner(await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]));
const unused = (): ResultAsync<never, { type: "retry"; cause: Error }> => errAsync({ type: "retry", cause: new Error("the test has no log") });

/** A recorder that keeps facts and never sends one. Do not start it. */
export function keepingRecorder(pool: Querier & Connectable, logger: Logger = silentLogger): ProvRecorder {
    return createProvRecorder({ pool, logger, log: { store: { originOf: unused, append: unused, read: unused, writeDocument: unused }, signer, actors } });
}

type KeptFact = { readonly eventId: string; readonly gap: string | null; readonly delta: unknown };

/** The kept facts of an analysis, in the order in which they came. */
export async function keptFacts(pool: Querier, analysisId: string): Promise<KeptFact[]> {
    const { rows } = await pool.query<{ event_id: string; gap: string | null; delta: string | null }>(
        "SELECT event_id, gap, delta FROM cortex_prov_events WHERE analysis_id = $1 ORDER BY seq",
        [analysisId],
    );
    return rows.map(({ event_id, gap, delta }) => ({ eventId: event_id, gap, delta: delta === null ? null : parseJsonAs(delta, z.json()) }));
}

/** What {@link keptFacts} gives for these facts. An expected fact that is a gap would equal each other gap, thus it is an error of the test. */
export function asKept(facts: readonly ProvFact[]): KeptFact[] {
    return facts.map((fact) => {
        const entry = entryOf(fact, actors);
        if (entry.kind === "gap") throw new Error(`the expected fact ${fact.type} is a gap`, { cause: entry });
        return { eventId: entry.eventId, gap: null, delta: parseJsonAs(JSON.stringify(entry.delta), z.json()) };
    });
}
