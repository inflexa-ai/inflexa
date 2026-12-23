## 1. The tests that a simple version fails. Each one is shown red with its guard removed

- [x] 1.1 A step in `paused` recovers in an outage, and its row stays
- [x] 1.2 A restart during a wait that shows, and the host answers before the first attempt: the row goes away

## 2. The store

- [x] 2.1 The write and the clear of a wait in place, and the read of its messages, with tests of the state

## 3. The wait

- [x] 3.1 The row holds the state of the wait, and the looks of one workflow run one after the other
- [x] 3.2 The row after about 1 minute, with a quiet time that a test can set
- [x] 3.3 The look at the own row before the first attempt, thus a restart keeps a hold and clears an old row
- [x] 3.4 Try now, hold, and stop, also when a statement fails or is late

## 4. The text

- [x] 4.1 `CONTEXT.md`
- [x] 4.2 Typecheck, lint, and the tests of the changed files
