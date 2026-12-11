# Tasks

- [x] 1.1 Change the test of the page in `src/server/routes/test/gui.test.ts` to the exact policy with `'wasm-unsafe-eval'` and with no `'unsafe-eval'`. A 304 of the page carries the same policy. Run it and record the failure output.
- [x] 1.2 Add `'wasm-unsafe-eval'` to the `script-src` of `pageCsp` in `src/server/routes/gui.ts`. The test of 1.1 passes.
- [x] 1.3 Serve a built bundle of Inflexa Pro through the real route with a gate that is ready, in Chromium and in WebKit. A script that the served page loads calls the highlighter of the bundle. With the old policy, the browser refuses the WebAssembly module. With the new policy, the highlighter gives colors, and `eval` stays refused. Record the result in the pull request.
- [x] 1.4 Run `bun run typecheck`, `bun run lint`, and the tests of the changed file. Each passes.
