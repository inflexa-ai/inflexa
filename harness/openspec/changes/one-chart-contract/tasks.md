# Tasks

## 1. The table

- [x] 1.1 Move the schemas of the charts and of their settings into `contracts/view-charts.ts`, with the kind of each role, the settings, and the selection. Verify: `view.test.ts` and `live-view.test.ts` pass with no change
- [x] 1.2 Add the test over each type: each role has a kind, each selection names its own roles. Verify: `view-charts.test.ts`

## 2. The drawing

- [x] 2.1 Draw each setting from the table, with no list of types in `view-look.ts`. Verify: the test over each type and each setting
- [x] 2.2 Draw the text size of a figure in its picture. Verify: a test of the picture of a heatmap
- [x] 2.3 Give the count of the points that a log scale leaves out. Verify: a test of the facts
- [x] 2.4 Give a reason for a column of texts in a role of numbers. Verify: a test over each type

## 3. The calls

- [x] 3.1 Refuse a named setting that the chart does not draw, and end it at another chart type. Verify: `called-view.test.ts`, `view-ends.test.ts`
- [x] 3.2 Make the descriptions from the table. Verify: a test of the schema, and the size of the schema in the report

## 4. Two views beside each other

- [x] 4.1 Add `beside` to the live view, and withhold it with the right of both files. Verify: `live-view.test.ts`, `chat-turn-references.test.ts`
- [x] 4.2 Add `beside` to `show`, with what the person got. Verify: `show.test.ts`

- [x] 4.3 Add the title of each axis and who set a column. Verify: `chart-settings.test.ts`, `view-charts.test.ts`, `view-ends.test.ts`

## 5. The proof

- [x] 5.1 Read the views of the tests and of the eval trials before and after the change. Verify: the parsed views are equal, the drawn options are equal, and the report names each other one with its reason
- [x] 5.2 Run evals: a log volcano, two files beside each other, a setting that the chart does not have, and a comparison with no request for a link. Verify: the results in the report
