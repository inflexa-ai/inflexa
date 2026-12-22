# Proposal

## Why

`look_at_block` shows one block for each call, and the record needs a look at each chart. Thus a report of ten charts costs ten model requests that differ in one id only. The maintainer asked on 2026-12-22 for a look at a group of blocks.

## What Changes

- **BREAKING** for a reader of the tool call: `look_at_block` takes `blockIds`, a list, in place of `blockId`. Its result gives one entry for each block.
- One call shows up to 20 blocks and up to 10 MB of pictures, in the order of the request. The model reads the id of the block before each picture.
- A block with no picture states its reason, and the other blocks still show. Each chart that the look showed gets its stamp.
- The prompt and the preview tell the agent to look at all the charts of `chartsToLookAt` in one call.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `report-verification`: the look at a list of blocks.
- `report-session-agent`: the call detail of the look.

## Impact

- Code: `harness/src/tools/report-session/look-at-block.ts`, the picture of a tool result (an optional label), and the prompt of the report agent.
- The tables do not change. The look stamps each chart with the present statement.
