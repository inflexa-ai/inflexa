# Proposal

## Why

The memory stores the text of an entry as it comes. A person can write a key into a chat, and an agent can then remember it. Each person who can read the analysis sees the entries, thus the key goes to all of them. The redaction of a chat message does not prevent this: a space or an invisible character inside a key hides the key from it.

## What Changes

- The memory removes secrets one time, where it takes an entry or a preference, before it stores or embeds a text. This includes the entries of a run.
- The removal also finds a key that white space, an invisible character, or a blank symbol splits.
- `redactSecrets` keeps the word `bearer` in normal text. Today it changes "a bearer of the BRCA1 mutation".

## Capabilities

### New Capabilities

None.

### Modified Capabilities

- `memory-module`: no stored text holds a secret of a known form.
- `harness-tools`: what counts as a `Bearer` token.

## Impact

- Harness: `input-sanitization.ts` and `memory/postgres-memory.ts`. No migration, and no change of an interface.
- An entry that the memory already holds stays as it is.
