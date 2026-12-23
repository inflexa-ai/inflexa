# Tasks

## 1. The rules

- [x] 1.1 `redactSplitSecrets` finds a split key of each format of `redactSecrets` (`harness-tools`), and a password with a space in a connection string. The gaps are a space, a line end, U+00A0, U+200B, U+00AD, U+2800, and U+1D159. Tests with real forms of keys and with normal text.
- [x] 1.2 `redactSecrets` keeps `bearer` in normal text, and it still removes a token.

## 2. The memory

- [x] 2.1 The write of an entry, of a preference, and of the end of a run removes secrets before the store and the embedding. Tests on the stored rows and on the embedded text.

## 3. Checks

- [x] 3.1 The typecheck, the lint, and the format. The tests of the callers of `redactSecrets` are green.
- [x] 3.2 A run of the rule over the text of the repository marks no normal text.
