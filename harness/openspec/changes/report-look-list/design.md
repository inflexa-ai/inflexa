# Design

## Context

A tool result carries its pictures as a list beside its JSON. The conversation sends each picture again with each later request, thus the count and the bytes of one look need a bound.

## Decisions

1. **The tool keeps its name and takes a list only.** A second form for one block is a second way to do one thing.
2. **A label on a picture.** The model reads the block id as a text before each picture. The order alone is not enough, because a block with no picture leaves a gap in the list.
3. **A bound on the count in the schema, and a bound on the bytes at the draw.** A block past the bytes states its reason, and a smaller one after it still shows.
4. **One stamp for each chart, with the present statement of the store.** A look holds at most 20 of them. A stamp that fails removes the picture of its block only.

## Risks / Trade-offs

- [A model names a block two times] → The look shows it one time.
