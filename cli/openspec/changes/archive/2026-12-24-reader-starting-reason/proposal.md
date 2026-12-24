# Proposal

## Why

The first use of the data reader downloads its image, which takes minutes. The answer `reader_starting` is the same for that download and for a start of some seconds. Thus a page cannot tell the person what they wait for.

## What Changes

- The answer 503 `reader_starting` has `details.reason`: `download` or `start`.
- `details.bytes` is the size of the download, when the registry tells it. It is the whole size, not the progress.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `data-reader`: the details of the answer during a start.

## Impact

- `cli/src/modules/infra/reader_container.ts`, `cli/src/server/data_reader.ts`, `cli/src/server/routes/reader.ts`, `cli/src/api/reader.ts`.
- Additive: the answer had no details before, thus `API_VERSION` stays.
- The size is a read of the registry beside the download. It has a limit of time, and its failure only leaves `bytes` out.
