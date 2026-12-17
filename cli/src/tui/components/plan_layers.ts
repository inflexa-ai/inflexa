/** A topological layer of plan steps whose dependencies all appear in earlier layers. */
export type PlanLayer<T> = {
    /** 1-based layer number (`1` = root steps with no in-plan dependencies). */
    readonly layer: number;
    /** Display label (`L1`, `L2`, ...). */
    readonly label: string;
    /** Steps belonging to this layer, in original plan order. */
    readonly steps: readonly T[];
};

/**
 * Group plan steps into topological layers (`L1`, `L2`, ...) from `depends_on`.
 *
 * Unknown dependency ids are ignored, original order is preserved within each layer,
 * and cyclic steps are placed into a final trailing layer so no step is ever dropped.
 */
export function groupStepsByLayer<T extends { readonly id: string; readonly depends_on: readonly string[] }>(steps: readonly T[]): PlanLayer<T>[] {
    if (steps.length === 0) return [];
    const byId = new Map<string, T>();
    const order = new Map<string, number>();
    for (let i = 0; i < steps.length; i += 1) {
        const step = steps[i];
        if (step === undefined) continue;
        byId.set(step.id, step);
        order.set(step.id, i);
    }

    const inDegree = new Map<string, number>();
    const dependents = new Map<string, string[]>();
    for (const step of steps) {
        const validDeps = new Set(step.depends_on.filter((dep) => dep !== step.id && byId.has(dep)));
        inDegree.set(step.id, validDeps.size);
        for (const dep of validDeps) {
            const list = dependents.get(dep) ?? [];
            list.push(step.id);
            dependents.set(dep, list);
        }
    }

    const placed = new Set<string>();
    const layers: PlanLayer<T>[] = [];
    let current = steps.filter((step) => (inDegree.get(step.id) ?? 0) === 0);

    while (current.length > 0) {
        const layerNum = layers.length + 1;
        layers.push({ layer: layerNum, label: `L${layerNum}`, steps: current });
        const nextSet = new Set<string>();
        for (const step of current) {
            placed.add(step.id);
            for (const depId of dependents.get(step.id) ?? []) {
                const remaining = (inDegree.get(depId) ?? 0) - 1;
                inDegree.set(depId, remaining);
                if (remaining === 0 && !placed.has(depId)) nextSet.add(depId);
            }
        }
        const sortedIds = [...nextSet].sort((a, b) => (order.get(a) ?? 0) - (order.get(b) ?? 0));
        const nextSteps: T[] = [];
        for (const id of sortedIds) {
            const step = byId.get(id);
            if (step !== undefined) nextSteps.push(step);
        }
        current = nextSteps;
    }

    const cyclic = steps.filter((step) => !placed.has(step.id));
    if (cyclic.length > 0) {
        const layerNum = layers.length + 1;
        layers.push({ layer: layerNum, label: `L${layerNum}`, steps: cyclic });
    }
    return layers;
}
