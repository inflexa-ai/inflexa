# Design

## Context

`pageCsp` in `cli/src/server/routes/gui.ts` makes the policy of `index.html`. Its `script-src` holds `'self'` and the SHA-256 of each inline script. With a `script-src` that has neither `'wasm-unsafe-eval'` nor `'unsafe-eval'`, a browser refuses to compile WebAssembly with a `CompileError`.

## Decisions

- **Add `'wasm-unsafe-eval'` to `script-src`.** It is the one source that permits WebAssembly and nothing else. `eval`, `new Function`, and an inline script with no hash stay refused.
- **Not `'unsafe-eval'`.** It also permits WebAssembly, but it lets the page run a text as JavaScript.
- **The source is fixed, not derived from the bundle.** The server does not read the bundle for a `.wasm` file, because a bundle can hold a module as text in a script.

## Risks

- A script that already runs in the page can compile a WebAssembly module. The module calls only the functions that the script gives to it, thus it gets no access that the script does not have.
