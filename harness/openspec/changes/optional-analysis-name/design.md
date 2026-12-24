## Context

The schema of `data-file-reference` holds the id and the name of the other analysis. The three tools show their whole result (`view.result`), and `makeToolCallValue` makes a JSON text of it and cuts a text above 8 KiB.

## Goals / Non-Goals

**Goals:**
- A card with the id only reaches the client.
- The shown result of the three tools holds the id only, also when the cut divides it.

**Non-Goals:**
- The result that the model reads.
- `read_file` and `grep`: their views show no result.
- The shown result of a script, which holds what the script gives back.

## Decisions

**1. The view of the tool removes the name.** The view gets the value before the JSON text and the cut, thus the cut cannot leave a part of the name. No later step has to change a shown text.

**2. One function for the three views.** `withAnalysisId` changes `fromAnalysis` to the id and keeps each other field. The search uses it for each hit.

**3. The marker of the read access keeps its necessary name.** Only the contract of the card is optional, thus the harness still cannot forget the name.

## Risks / Trade-offs

- A client that shows the name as a necessary value breaks at the typecheck. → That is the purpose. A card with no name must still show that the file is from another analysis.
