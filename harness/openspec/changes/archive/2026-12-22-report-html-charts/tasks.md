# Tasks

## 1. The scripts of the file
- [x] 1.1 The page script and its bundle in the build. Verify: the manifest entry resolves after `bun run build`, and a test bundles it with no Node module.
- [x] 1.2 The policy, the scripts, and the data blocks in the page. Verify: tests of the file, with a hostile text in each place.

## 2. The live charts and the sort
- [x] 2.1 The live chart, its picture, and the zoom. Verify: tests of the zoom with the real chart runtime, and two real reports and eleven chart types in a browser.
- [x] 2.2 The sort of a table. Verify: tests on the DOM of the file.
- [x] 2.3 The print. Verify: the PDF of the file before and after, in a browser.

## 3. The hosts
- [x] 3.1 The text of the CLI. Verify: the CLI tests and the binary assets test.
- [x] 3.2 The size of a short and of a long report, before and after.

## Workflow follow-up
- At the sync, rename two scenarios of `report-design-system` in the main spec, because openspec refuses a renamed scenario in a delta: "A chart card carries the download menu" becomes "A chart card carries no download menu", and "The table carries the enhancer controls" becomes "The table carries the sort headers".
- At the sync, correct the Purpose of `report-export`: it says "one HTML file with no script".
