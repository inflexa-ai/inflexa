import { type Counter, type Histogram, metrics } from "@opentelemetry/api";

export type MemoryFoldResult = "model" | "fallback" | "skipped";
export type MemoryTurnRecordKind = "card" | "delta";
export type MemoryRecallScope = "analysis" | "user";

type MemoryInstruments = {
    readonly entriesWritten: Counter;
    readonly foldCalls: Counter;
    readonly foldDuration: Histogram;
    readonly recallCalls: Counter;
    readonly recallHits: Histogram;
    readonly turnInjectedChars: Histogram;
};

let instruments: MemoryInstruments | undefined;

function getInstruments(): MemoryInstruments {
    if (instruments === undefined) {
        const meter = metrics.getMeter("cortex.harness.memory");
        instruments = {
            entriesWritten: meter.createCounter("cortex.harness.memory.entries_written", {
                description: "Memory entries and preferences written, by type and origin",
                unit: "{entry}",
            }),
            foldCalls: meter.createCounter("cortex.harness.memory.fold.calls", {
                description: "Run-synthesis fold calls, by result (model, fallback, skipped)",
                unit: "{call}",
            }),
            foldDuration: meter.createHistogram("cortex.harness.memory.fold.duration", {
                description: "Duration of run-synthesis fold calls",
                unit: "ms",
            }),
            recallCalls: meter.createCounter("cortex.harness.memory.recall.calls", {
                description: "Memory recall calls, by scope",
                unit: "{call}",
            }),
            recallHits: meter.createHistogram("cortex.harness.memory.recall.hits", {
                description: "Hit count returned by each memory recall call",
                unit: "{hit}",
            }),
            turnInjectedChars: meter.createHistogram("cortex.harness.memory.turn.injected_chars", {
                description: "Characters injected into a turn by memory card or delta",
                unit: "{char}",
            }),
        };
    }
    return instruments;
}

export function recordMemoryEntryWritten(type: string, origin: string, count = 1): void {
    if (count <= 0) return;
    getInstruments().entriesWritten.add(count, { type, origin });
}

export function recordMemoryFold(result: MemoryFoldResult, durationMs: number): void {
    const inst = getInstruments();
    inst.foldCalls.add(1, { result });
    inst.foldDuration.record(Math.max(0, durationMs), { result });
}

export function recordMemoryRecall(scope: MemoryRecallScope, hitCount: number): void {
    const inst = getInstruments();
    inst.recallCalls.add(1, { scope });
    inst.recallHits.record(Math.max(0, hitCount), { scope });
}

export function recordMemoryTurnInjectedChars(kind: MemoryTurnRecordKind, chars: number): void {
    getInstruments().turnInjectedChars.record(Math.max(0, chars), { kind });
}

/** Drop memoized instruments so the next record binds to the provider registered by a test. */
export function __resetMemoryMetricsForTest(): void {
    instruments = undefined;
}
