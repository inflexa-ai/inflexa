## Why

The chat agent of the harness can ask the data reader about the cells of a file (`measure_rows`). The local server runs the reader and signs its grants, thus only this server can give the agent an answer.

## What Changes

- The server gives the harness runtime the port `askDataReader`. A runtime with no server has none, and its agent has no such tool.
- A question of an agent opens its file with the confinement of the harness, at the version that the harness found.
- The grant of a question ends with its answer, thus many questions close no file that a page has open.

## Capabilities

### Modified Capabilities
- `data-reader`: the questions of an agent.

## Impact

- `cli/src/server/data_reader.ts`, `cli/src/modules/harness/reader_questions.ts`, and the boot of the runtime.
- The pinned image of the reader must have the read `aggregate`. The pinned image of now does not have it, thus the server gives no port with that image, and the agent has no such tool. A new pin removes this condition (task 2.1).
