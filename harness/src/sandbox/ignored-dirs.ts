/**
 * Directory names that are tooling noise (interpreter caches, dependency
 * trees) rather than analysis artifacts. A host leaves them out of the results
 * of a step (`ArtifactRegistry.resultsOf`).
 */
export const IGNORED_DIRS = new Set([".ruff_cache", "__pycache__", ".cache", ".ipynb_checkpoints", "node_modules", ".Rproj.user"]);
