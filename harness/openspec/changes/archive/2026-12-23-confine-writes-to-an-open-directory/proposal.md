# Proposal

## Why

A file tool of an agent can write into the staged inputs, which are immutable. The landing checks a path, and then it uses the path again: a script that swaps a directory for a symbolic link between the two aims the write into another place. And a step trusts its working directory: when that directory is itself a link, each write goes to the target of the link. A run with such a swap put 7 files into `data/inputs` in 6,259 writes. Also, a link at `data/inputs` that leads to itself makes each write of a chat fail.

## What Changes

- The landing opens the target directory, proves where the open directory is, and writes through it.
- The write is refused when a directory between the root of the workspace and the working directory is a symbolic link that leads elsewhere.
- A symbolic link at `data/inputs` that leads to itself stops no write outside it.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-workspace-tools`: where a confined write can land.

## Impact

- Harness: `tools/workspace/mutator.ts`, and one helper of `workspace/confined-open.ts`. The step tools, the chat tools, and the scratch of the scripts share this landing. No interface changes, no migration, and no configuration.
