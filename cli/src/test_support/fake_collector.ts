import type { AnsweredBy, ProvenanceCollector } from "@inflexa-ai/harness";

type TemplateRender = Extract<ReturnType<ProvenanceCollector["getRecords"]>[number]["producer"], { type: "file_tool" }>["template"];

/**
 * The input and record shapes that the adapters read off the collector: the subset of the `InputRef` and
 * `ProvenanceRecord` of the harness that they touch. The barrel exports neither, thus these structural mirrors stand in.
 */
export type FakeInputRef = { path: string; hash: string; source: "input" | "project" | "artifact" | "own"; fileId?: string; analysisId?: string };
export type FakeProducer =
    | { type: "command"; command: string; args?: string[]; exitCode: number; durationMs?: number; timestamp: string; by: AnsweredBy }
    | { type: "file_tool"; tool: string; invocationId: string; by: AnsweredBy; template?: TemplateRender };
export type FakeRecord = { outputPath: string; producer: FakeProducer; inputs?: FakeInputRef[]; scriptPath?: string | null };
/** An earlier version of a step file, as `getSupersededRecords()` gives it. */
export type FakeVersion = FakeRecord & { outputHash: string; outputSize: number };

/**
 * A collector that answers `getRecords()`, `getTrackedInputs()`, and `getSupersededRecords()`, the members that the
 * provenance adapter reads. A structural stub is cleaner than the real class, whose private fields reject an object literal and whose
 * ingest methods need write fixtures. `producer` passes through by REFERENCE, thus a test forms a command group by
 * sharing one producer object across several records, which is how the real collector keys a multi-output command.
 */
export function fakeCollector(records: FakeRecord[] = [], trackedInputs: FakeInputRef[] = [], superseded: FakeVersion[] = []): ProvenanceCollector {
    const recs = records.map((r) => ({ outputPath: r.outputPath, producer: r.producer, inputs: r.inputs ?? [], scriptPath: r.scriptPath ?? null }));
    const versions = superseded.map((v) => ({ ...v, inputs: v.inputs ?? [], scriptPath: v.scriptPath ?? null }));
    // SAFETY: `ArtifactRegistrationInput.collector` is the harness class, which the barrel exports as a type only and which has private members, so no object literal satisfies it. The adapter reads only the members of the stub, and the records of the stub carry the fields that it reads.
    // oxlint-disable-next-line typescript/no-unsafe-type-assertion -- the class is harness-owned, exported as a type only, and the only members that the adapter reads are those of the stub
    return { getRecords: () => recs, getTrackedInputs: () => trackedInputs, getSupersededRecords: () => versions } as ProvenanceCollector;
}
