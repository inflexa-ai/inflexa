## Context

See proposal.md, and the design of the change of the same name in `harness/openspec`, which owns the rule.

## Decisions

**The route copies the count of the harness.** The detail has the step rows, but it calls the same read, because the test of a pause is not in these rows.

**`null` and an absent field differ.** `null` says that no retry accepts the run. An absent field says that the read failed, as for the other counts of the run.

## Risks / Trade-offs

- [One more grouped read for each page] → The statement selects by the ids of the page, thus the page size bounds it.
