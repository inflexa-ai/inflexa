## 1. The failing tests, against a first version with `recordPause` and a clear only after a wait

- [ ] 1.1 A step in `paused` recovers in an outage, and its row stays
- [ ] 1.2 A restart during a wait that shows, and the host answers before the first attempt: the row goes away

## 2. The store

- [ ] 2.1 The write and the clear of a wait in place, and the read of its messages, with tests of the state

## 3. The wait

- [ ] 3.1 One wait holds its topic, its start, and its row across its attempts
- [ ] 3.2 The row after about 1 minute, with a quiet time that a test can set
- [ ] 3.3 The clear when an attempt passes, also with no wait before it
- [ ] 3.4 Try now, hold, and stop

## 4. The text

- [ ] 4.1 `CONTEXT.md`
- [ ] 4.2 Typecheck, lint, and the tests of the changed files
