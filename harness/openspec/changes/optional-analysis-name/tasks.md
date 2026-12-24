## 1. The failing tests

- [x] 1.1 `chat-frame.test.ts`: `checkChatPart` takes a card whose `fromAnalysis` has only the id
- [x] 1.2 `workspace-search.test.ts` and `list-files.test.ts`: the shown result of each of the three tools has the id and not the name, also when it is cut, and the model reads the name

## 2. The change

- [x] 2.1 The name is optional in the type and in the schema of the card
- [x] 2.2 The three views give the id only
- [x] 2.3 Typecheck, lint, format, and the tests of the changed files
