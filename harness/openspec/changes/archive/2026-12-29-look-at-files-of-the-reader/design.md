## Context

The reader opens the files beside the data. The harness cannot hold a slide or a scan, and a model takes a picture of at most 3,750,000 bytes.

## Decisions

- **The reader draws an image and a slice.** The alternative is to send the tiles to the harness and to mix them there. It moves up to 400 MB for a part of a slide, and it needs a decoder of JPEG beside the mix.
- **The request names no size.** 1,024 × 768 pixels of noise are 2.4 MB as a PNG, thus each picture fits into an answer and into a model.
- **A map of cells draws in the harness.** The chart code of the tables has the figure, its names, and its facts. The reads `map`, `column`, and `feature` give at most 50,000 cells, and more of them cover each other at this size.
- **The camera of a view has a screen of 1,024 × 768 pixels**, because an app does not tell its own size.
- **A condition that the picture cannot take refuses it.** A picture without the condition shows other cells than the person sees.

## Risks

- A range makes a weak channel look bright. The result names the range of each channel, and the description of `look` tells the agent about it.
