# Proposal

## Why

The test preload emptied `INFLEXA_STACK_NAME`, thus each test process had the name of the default dev stack. A test that called `down()` with a real container engine stopped and removed the running dev containers of the developer.

## What Changes

- The preload gives each test process a random stack name and free ports.
- In a test, an engine command on a default stack name throws before its spawn.

## Capabilities

### Modified Capabilities

- `test-harness`: the stack of a test process.

## Impact

- `cli/src/test_support/preload.ts`, `cli/src/test_support/stack_child.ts`, `cli/src/lib/env.ts`, `cli/src/lib/container.ts`, and the two engine calls of `cli/src/modules/infra`.
- No change for a person: the guard is off outside of a test.
