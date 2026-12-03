# Tasks

## 1. The look of the activation page

- [x] 1.1 Write the style of the activation page in `cli/src/server/routes/gui.ts` with the tokens of the himmel theme, the dark theme through `prefers-color-scheme`, and the look of the card, the button, the input, the notice, and the code. Verify: `bun run typecheck` and `bun run lint` pass.
- [x] 1.2 Add the card markup and the inline SVG wordmark outside `#view` in the HTML of the page, with no change to the script. Verify: the existing tests in `src/server/routes/test/gui.test.ts` pass, the CSP hash test included.
- [x] 1.3 Add tests for the scenarios of the new requirement in `src/server/routes/test/gui.test.ts`. Parse the page with `HTMLRewriter`, as `inlineBlocks` does. Assert no element with `src`, no `<link>`, no `url(`, `@import`, or `@font-face` in the style, a `prefers-color-scheme: dark` block, and the SVG wordmark (`role="img"`, label "Inflexa") outside `#view`. Verify: the tests pass, and the same assertion fails on a fixture page with a font file.
- [x] 1.4 Take a screenshot of each state at 390 px and 1280 px, in the light and the dark theme. Method: a Bun script serves `guiRoutes` with a fake gate and a fake `/api/v1/license` for each state, and Playwright from the himmel clone drives Chromium. The states: `signed_out`, a typed key, `signed_out` with a notice, `signing_in`, `unlicensed`, `checking`, `failed`, and no session (401). The script records each request outside `/gui/` and `/api/v1/license`, and each console error. Verify: the files are in `tmp/claude/screens-958/` of the clone.
- [ ] 1.5 Attach the screenshots to the pull request body. Verify: the pull request shows them.
