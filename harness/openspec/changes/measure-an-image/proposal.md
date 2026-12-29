## Why

A person asks "Which share of the cells is CD8+ inside the tumor, and which outside?", or "How many nuclei are in here?". Today the agent starts a run for this, and the answer comes minutes later. The data reader can measure the image in seconds, beside the data.

## What Changes

- The data reader gets the read `measure`: the numbers of each channel in a shape, and the separate objects of one channel with each channel in them and around them.
- The harness gets the script tool `measure_image` over the port that `measure_rows` uses.
- An image of colors, for example of stained tissue, gets no numbers.

## Capabilities

### Modified Capabilities
- `data-reader-images`: the read of the numbers.
- `script-tools`: the tool that asks for them.

## Impact

- `images/data-reader`: additive. The new library is scipy (BSD-3-Clause). A host needs the new image before it uses a harness with this tool.
- `harness`: no new port. A host that gives `askDataReader` gets both tools.
