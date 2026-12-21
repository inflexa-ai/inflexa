# Tasks

## 1. The contract

- [x] 1.1 Add `src/contracts/report-selection.ts`: the message schema, the type and version constants, the bounds, and `ReportHostOriginSchema` with the branded `ReportHostOrigin`.
- [x] 1.2 Test the schema and the origin parse: the accepted shape, each refused shape, and each refused origin.

## 2. The page script

- [x] 2.1 Add the selection relay script to `report-render/page.ts`, with the origin, the kind map, and the bound as build-time arguments.
- [x] 2.2 `renderReportPage` takes `hostOrigin`, collects the kind of each block id within the id bound, and the skeleton writes the script only with an origin.
- [x] 2.3 Test through the rendered page: run its script over the DOM of the page, and assert the exact message and target origin, no script without an origin, no post outside a frame, the originating block rules, and the bound.

## 3. The wiring

- [x] 3.1 The preview tool, the report-session agent, and `assembleCoreRuntime` take the origin and pass it to the render.
- [x] 3.2 Export the contract from `src/index.ts`.
- [x] 3.3 Typecheck, lint, format, and run the changed tests.

## Workflow follow-up

- Sync the delta spec and archive the change as the last commit.
