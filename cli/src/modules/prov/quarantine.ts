/**
 * Process-lifetime fail-closed quarantine set for analyses whose stored provenance or external
 * chain-head anchor failed validation. Kept in its own leaf module so both the recorder (`prov.ts`)
 * and read-side materialization (`document.ts`) share one owner with no circular imports.
 */
const corruptAnalyses = new Set<string>();

export function isAnalysisQuarantined(analysisId: string): boolean {
    return corruptAnalyses.has(analysisId);
}

export function quarantineAnalysis(analysisId: string): void {
    corruptAnalyses.add(analysisId);
}

export function clearAnalysisQuarantine(analysisId: string): void {
    corruptAnalyses.delete(analysisId);
}

export function resetQuarantineForTests(): void {
    corruptAnalyses.clear();
}
