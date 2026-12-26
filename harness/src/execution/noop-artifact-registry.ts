import { okAsync } from "neverthrow";

import type { DiskRootsDeps } from "../workspace/disk-roots.js";
import type { ArtifactRegistry } from "./artifact-registry.js";
import { createDiskStepFiles } from "./disk-step-files.js";

/**
 * The local artifact registry: `register` records nothing externally
 * and reports zero failures; `sync` is a no-op. The harness writes the items
 * of the step itself around this call (see `artifact-registration.ts`), so an embedder with no external provenance
 * system genuinely has nothing to register. `failedCount: 0` is the shape the
 * post-step fail-fast gate reads as success, so the local default never trips
 * it. The files of a step are on the disk of the host.
 */
export function createNoopArtifactRegistry(roots: DiskRootsDeps): ArtifactRegistry {
    return {
        ...createDiskStepFiles(roots),
        register: () => okAsync({ registered: [], failed: [], failedCount: 0 }),
        sync: () => okAsync(undefined),
    };
}
