# Proposal

## Why

The redaction of a secret must hold for the text that the harness keeps.

## What Changes

- The redaction reads the composed form of a text, beside the text itself. One function does it for each caller.
- A text with no secret comes back as it is.
- Two secrets that overlap get one marker.

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `harness-tools`: what the redaction reads.

## Impact

- `redactSecrets` and `redactSplitSecrets` keep their signatures. No shape changes.
