## Context

`enrich.ts` read `new URL("./decoder/container_readout.py", import.meta.url)`. Under Node or Bun from `node_modules`, the file is there, because the build copied it into `dist/`. In a bundle, `import.meta.url` is the address of the bundle, and no Python file is beside it. The read error became a readout with a reason, thus no test and no log showed the defect.

## Decisions

1. **The build writes the text into a module.** `src/input-scan/container-readout-source.ts` reads the Python file, thus the tests and a run from source use the file itself. `scripts/copy-assets.mjs` then replaces the emitted `dist/input-scan/container-readout-source.js` with a module that holds the text as a literal.
   - An import with `{ type: "text" }` needs a bundler. Node cannot load it, and a host can run the package on Node with no bundle.
   - A path that the host gives, as for the worker of `run_script`, makes each host repair the same defect. A worker needs its own entry, and a text does not.
2. **The missing decoder is no state.** The module loads with `enrich.ts` or the import of the harness fails. A readout that hides a broken build is what kept this defect unseen.
3. **The test runs a bundle of `dist/`.** It bundles the built `enrich.js` into an empty folder and calls `readHeaders`. Thus a read of a file beside a module fails the test, at the load of the bundle and on the path of the sandbox readouts. The install of the package builds `dist/`, thus the test runs in the CI with no new step. A `dist/` that is older than the Python file fails the test too.

## Risks

- The text is in the memory of each process that loads the harness: about 5 kB.
