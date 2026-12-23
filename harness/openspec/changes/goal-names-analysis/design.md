# Design

## Decisions

**The rule is a pure function over the goal chain.** The host owns the record of the analysis, thus the host decides when to rename and guards the name of a person. The harness only gives the name.

**The name is the title of the goal, else its text through `deriveThreadTitle`.** The cut at a word is the rule of the thread titles. No model call names an analysis.
