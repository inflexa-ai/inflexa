# Tasks

## 1. The tests that fail first

- [x] 1.1 The tool: each of the six types gives a picture and an id, a table past the limit and a wrong column give a reason, and a call with both forms or none fails the check of the input
- [x] 1.2 The card: `show_user` gives an `svg` card with the picture, the light ground, and the figure
- [x] 1.3 The size: a large heatmap holds one PNG, a larger one has no `figure`, and the largest one is refused
- [x] 1.4 The part: a bad `figure` becomes absent, and the part keeps its markup

## 2. The change

- [x] 2.1 The contract and the schema of the presentation part
- [x] 2.2 The input, the derivation, and the picture in `draw_chart`
- [x] 2.3 The kept card in the store, and `show_user`

## 3. The boundary and the proof

- [x] 3.1 One JSON fixture of a real part for each type, written by the real tool, with a test that fails when a fixture is stale
- [x] 3.2 An eval case where a figure type fits, and the present chart cases, before and after
- [x] 3.3 The CLI opens the picture of a figure card with no change
