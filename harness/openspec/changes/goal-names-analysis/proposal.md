# Proposal

## Why

An analysis that starts with no name gets its name from its goal. Each host needs the same name for the same goal, thus the rule belongs to the harness. The goal view does not carry the title of the goal, thus a host cannot apply a rule.

## What Changes

- `GoalChainView` carries `title`, the title of the current goal, when the goal has one.
- `analysisNameOfGoal` gives the name of an analysis from a goal chain.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `memory-module`: the title in the goal chain, and the name rule.

## Impact

- `harness/src/memory`. The field is optional and additive in the evidence and the catching-up views.
