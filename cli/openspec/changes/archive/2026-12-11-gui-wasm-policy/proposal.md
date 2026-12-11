# Proposal

## Why

The page of Inflexa Pro at `/gui/` highlights code with a WebAssembly module. The `Content-Security-Policy` of the page has no source that lets it compile WebAssembly, thus each browser refuses the module on the main thread, and most code shows no colors (inflexa#1019).

## What Changes

- The `script-src` of `index.html` gets `'wasm-unsafe-eval'`. The page can compile WebAssembly. It still cannot run a text as JavaScript.

## Capabilities

### New Capabilities

### Modified Capabilities
- `local-server`: the policy of the page names `'wasm-unsafe-eval'` and its reason.

## Impact

- `cli/src/server/routes/gui.ts`: the policy of `index.html`.
- No change to the policy of the activation page, of the report pages, or of the served files. No change to `API_VERSION`. No dependency.
