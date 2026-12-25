# Tasks

- [x] 1.1 Tests of the routes: two savers of one agent file, prompt, skill file, and template file; a change by a text editor; a file that is gone; a new file whose name is taken; a save with no base; a stale `PATCH` with `enabled`; a `PATCH` of `enabled` and of an attachment with no base. Verify that they fail because the save overwrites
- [x] 1.2 The digest in each read, the compare before each write, and the 409. Verify with the tests of 1.1
- [x] 1.3 `inflexa agent show` prints the digest, `inflexa agent set` sends it, prints the next one, and uses the current digest when the option is absent. Verify with a test of the command
