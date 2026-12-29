## Decisions

**Absent, and never null.** Each reader of a view is strict. A default of null for `moreOutlines` would go out with each shape, and an earlier app would lose all of them.

**A refusal, and no answer in parts.** The refusal tells the agent how to count each cell one time: the outlines before the asked one are conditions with `exclude: true`. A tool that asks many times itself can come later, with no change of the contract.
