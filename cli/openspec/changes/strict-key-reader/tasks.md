# Tasks

## 1. The key file

- [x] 1.1 Write the failing tests of the absent, damaged, unreadable, and mismatched file, and record their output
- [x] 1.2 Make one strict read path, delete the removal of the file and the latch, and make the tests of 1.1 pass
- [x] 1.3 Make the first write durable, with a unique temporary name; test a kill before and after the link, and two processes at the first start

## 2. The message

- [x] 2.1 Give the path and the remedy in the log, `prov verify`, and `prov export`; test the two routes and the flush with a repair
- [x] 2.2 Queue the notice at the start of the TUI, and see it in a real start with a temporary config folder

## 3. Checks

- [x] 3.1 Run the tests of the changed packages, the lint, and the typecheck

## 4. The first review

- [x] 4.1 Write the failing test of a delete with a damaged key, then refuse that delete before it changes anything
- [x] 4.2 Flush before a verification; test a repair and then a verification
- [x] 4.3 Say in the message to repair the key before Inflexa stops
