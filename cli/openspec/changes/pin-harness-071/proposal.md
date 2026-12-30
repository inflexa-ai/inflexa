## Why

The CLI release uses the published harness. It needs the harness that accepts the current view contract and a data reader that can answer aggregate questions.

## What Changes

- Update the CLI dependency to harness 0.71.0.
- Use the data reader image that answers aggregate questions and excludes the slide label from its preview.
- Preserve the view fields from the harness in the local chat API.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `local-server`: The chat API accepts the current view reference and returns the view on a card.
- `data-reader`: The pinned reader answers aggregate questions and omits the label from a slide preview.

## Impact

The CLI package, its reader image, and its chat API. The local API keeps its version.
