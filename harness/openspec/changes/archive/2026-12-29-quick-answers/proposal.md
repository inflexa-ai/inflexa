## Why

A person circles cells on a map and asks "What are these?". Today the agent starts a run for this, and the answer comes minutes later. The data reader can answer in a second, because it reads only a part of the file, beside the data.

## What Changes

- The data reader gets the read `aggregate`: how many cells of each group pass some filters, and for some columns and genes the count, the sum, and the count above 0. It goes over all cells and never over a sample.
- A matrix gives many genes in one pass.
- The harness gets a script tool that asks the reader, and a port for the host that signs the grant.
- No code of an agent reaches the reader. It takes fixed kinds of questions only.

## Capabilities

### Modified Capabilities
- `data-reader-cells`: the read over groups of cells.
- `script-tools`: the tool that asks the reader.

## Impact

- `images/data-reader`: additive. The apps of today do not change. A host needs the new image before it uses the read.
- `harness`: a new optional port. A host that gives none has no such tool.
- `cli`: signs a grant for the agent, as it does for the page.
