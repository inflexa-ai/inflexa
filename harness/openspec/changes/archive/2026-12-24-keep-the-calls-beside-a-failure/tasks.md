## 1. The loop

- [x] 1.1 Give the bad order in tests: a call that ends after the failure beside it (`paused` and `retrying`, also after a crash), and after an abort of the caller (a stop and a time limit give the same signal)
- [x] 1.2 Wait for the started calls before the fold and before the pause
- [x] 1.3 Limit the wait after an abort of the caller
- [x] 1.4 Start no call after the cut, and let a cancel win over each other end
- [x] 1.5 Give the stopped result to a call that started and gave none
- [x] 1.6 Select the end after the step is stored, by its rank and by the order of the calls
- [x] 1.7 End the wait at a cancel of the workflow
