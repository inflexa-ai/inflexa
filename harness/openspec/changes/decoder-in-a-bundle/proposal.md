## Why

The released `inflexa` binary cannot read the header of an HDF5, h5ad, h5mu, h5Seurat, loom, cool, mcool, or PDF file. Each readout says "container decoder is missing from this build". The harness reads its Python decoder from a file beside its own module at runtime, and a bundler carries only the modules. Each host that bundles the harness has the same defect.

## What Changes

- The package holds the text of the decoder in a JavaScript module, thus a bundler carries it like each other module.
- `container_readout.py` stays the one source: ruff lints it and pytest covers it. The build of the harness writes the module of `dist/` from that file.
- The Python file leaves `dist/`, and the readout "container decoder is missing from this build" goes, because that state cannot occur.
- The smoke test of the package loads the module with no file beside it, and compares its text with the Python file.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `input-scan-manifest`: the decoder of the sandbox readouts works in a host that bundles the package.

## Impact

- `src/input-scan/enrich.ts`, a new module `src/input-scan/container-readout-source.ts`, `scripts/copy-assets.mjs`, and `scripts/smoke.mjs`. No migration, no config key, and no change of the public API.
- A host gets the fix with the version of the harness that holds it.
