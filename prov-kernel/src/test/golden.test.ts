import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { ProvDocument } from "@inflexa-ai/tsprov";
import { buildDocumentModel, PROV_UNIFY_OPTIONS, type ProvDocumentModelInternal } from "../document.js";
import { applyProvEvent } from "../events.js";
import type { ProvActor } from "../types.js";
import { GOLDEN_ANALYSIS, GOLDEN_NAMES, goldenEvents, goldenUser } from "./golden_history.js";
import { parseProvJson } from "./prov-json.js";

/**
 * The golden document: a small, fully deterministic document built from fixed ids, fixed epoch-ms
 * timestamps, an injected fixed clock, and a counting action-id minter under the default digest,
 * compared BYTE-FOR-BYTE against the committed fixture. It guards cross-recorder drift — any
 * change to a QName derivation, a relation-id scheme, an attribute name, a time encoding, or the
 * unify semantics shows up here as a fixture diff, and an independent writer (e.g. a Go
 * implementation) can target the same fixture. Never uses `Date.now()` or a real clock.
 *
 * Deliberate coverage: the lifecycle builders and the generic lifecycle action, a user agent
 * (opaque id plus email), a resolved and an unresolved `scriptPath`, an empty `args` vector (no
 * `inflexa:args` attribute), all three `file_written` generation arms (`command`, `step`, and
 * `call` — the call once step-scoped and once thread-scoped), a plain-boolean `inflexa:isDir`, a
 * typed-int `inflexa:size`, and a non-zero-millisecond formal time. The session and report family
 * adds both session kinds (the conversation arm mints no entity), a parent thread, the four block
 * acts, a repeated `inflexa:source` attribute, and the version entity with its specialization. The
 * plan approval carries a payload time that precedes the start of its run, and the run `wasInformedBy` it. A
 * download adds the source entities, and a file that derives from each one. One of its files has a size above
 * the range of `xsd:int`. The input is removed and added again, thus its attribution occurs two times with equal content.
 */

function makeModel(): ProvDocumentModelInternal {
    let actionN = 0;
    return buildDocumentModel({
        now: () => new Date(1_699_999_999_500),
        mintActionId: () => `golden-${++actionN}`,
    });
}

/** The events of the golden document in order, one function for each append. The third append is an action of a host. */
function goldenHistory(m: ProvDocumentModelInternal): ((doc: ProvDocument) => void)[] {
    const appends = goldenEvents.map((event) => (doc: ProvDocument) => applyProvEvent(m, doc, event));
    const hostAction = (doc: ProvDocument): void => void m.appendLifecycleAction(doc, GOLDEN_ANALYSIS, goldenUser, "inflexa:HostDefinedAction");
    return [...appends.slice(0, 2), hostAction, ...appends.slice(2)];
}

const subject = { analysisId: GOLDEN_ANALYSIS, ...GOLDEN_NAMES };

function buildGoldenDocument(): ProvDocument {
    const m = makeModel();
    const doc = m.freshDocument(subject);
    for (const append of goldenHistory(m)) append(doc);
    return doc;
}

const fixture = readFileSync(new URL("../__fixtures__/golden-document.json", import.meta.url), "utf8");

describe("golden document", () => {
    test("the deterministic document serializes to the committed fixture bytes", () => {
        const json = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        expect(json).toBe(fixture);
    });

    test("a later outcome of the run and of the step replaces each value of the earlier one", () => {
        const m = makeModel();
        const doc = m.freshDocument(subject);
        const actor: ProvActor = { kind: "system", label: "golden-host", version: "1.0.0" };
        const by = { analysisId: GOLDEN_ANALYSIS, actor };
        for (const append of goldenHistory(m)) append(doc);
        applyProvEvent(m, doc, {
            type: "run_completed",
            ...by,
            outcome: { runId: "r1", status: "partial", completedAtMs: 1_700_000_300_000, durationMs: 300_000 },
        });
        applyProvEvent(m, doc, {
            type: "step_completed",
            ...by,
            model: "anthropic/golden-model",
            outcome: { runId: "r1", stepId: "s1", status: "failed", completedAtMs: 1_700_000_250_000, durationMs: 250_000 },
        });
        const { activity } = parseProvJson(doc.unified(PROV_UNIFY_OPTIONS).serialize("json"));
        expect(activity?.["inflexa:run-r1"]).toMatchObject({
            "prov:endTime": "2023-11-14T22:18:20+00:00",
            "inflexa:status": "partial",
            "inflexa:durationMs": { $: "300000", type: "xsd:int" },
        });
        expect(activity?.["inflexa:step-r1-s1"]).toMatchObject({
            "prov:endTime": "2023-11-14T22:17:30+00:00",
            "inflexa:status": "failed",
            "inflexa:durationMs": { $: "250000", type: "xsd:int" },
        });
    });

    test("building the document twice yields identical bytes", () => {
        const a = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        const b = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        expect(a).toBe(b);
    });

    test("a snapshot at each point of the history plus the tail gives the bytes of the whole history", () => {
        const whole = buildGoldenDocument().unified(PROV_UNIFY_OPTIONS).serialize("json");
        const events = goldenHistory(makeModel()).length;
        for (let point = 0; point <= events; point++) {
            const m = makeModel();
            const history = goldenHistory(m);
            const head = m.freshDocument(subject);
            for (const append of history.slice(0, point)) append(head);
            const doc = m.loadDocument(subject, head.unified(PROV_UNIFY_OPTIONS).serialize("json"))._unsafeUnwrap();
            for (const append of history.slice(point)) append(doc);
            expect({ point, json: doc.unified(PROV_UNIFY_OPTIONS).serialize("json") }).toEqual({ point, json: whole });
        }
    });
});
