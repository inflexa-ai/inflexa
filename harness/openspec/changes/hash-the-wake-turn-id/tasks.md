## 1. The failing test

- [x] 1.1 Two threads whose item and call ids meet as text: each turn gets its own sub-agent

## 2. The id

- [x] 2.1 `wakeTurnIdOf` hashes the item id, and it is the one function that makes the id
- [x] 2.2 The claim gives the item id, and `holdWakeItem` takes it

## 3. The deploy

- [x] 3.1 A test for each case of an old id: a turn that runs, a claim with no turn, a held item, and a turn that ended before its take

## 4. The text

- [x] 4.1 `CONTEXT.md`
- [x] 4.2 Typecheck, lint, and the tests of the changed files
