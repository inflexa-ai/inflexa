# Tasks

- [x] 1.1 The real prefix comes from the real root. Tests: the working directory of a step, and the directory of a run, as a link into the staged inputs, and a root behind a link.
- [x] 1.2 The landing opens the target directory and writes through it. Tests: a swap right before and right after each file call, on Linux and on macOS, and a link at the name of the temporary file.
- [x] 1.3 A link at `data/inputs` that leads to itself stops no other write. Test in the chat context.
- [x] 2.1 The typecheck, the lint, and the tests of the callers of `confinedWrite`.
