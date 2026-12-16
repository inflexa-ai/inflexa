# Tasks

## 1. Tests first

- [ ] 1.1 `config.test.ts`: a direct observer with no choice takes the choice of `conversation`, and a cliproxy observer keeps the small model
- [ ] 1.2 `runtime.test.ts`: a proxy that answers `not_found` for the small model gives the observer the chat model, with one `warn` record
- [ ] 1.3 `runtime.test.ts`: an inconclusive check keeps the small model, and a direct boot sends no check

## 2. The change

- [ ] 2.1 `observerFollowsChat` is true for a direct connection with no observer choice
- [ ] 2.2 `BootSeams.checkModelAccess`, and the boot check of the small model of a proxy observer
- [ ] 2.3 The agents route: Auto of the observer on a live runtime checks the small model; test first in the route test
- [ ] 2.4 The doc comments of `savedModelChoice`, `observerFollowsChat`, and `observerSaved`
