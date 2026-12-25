# Design

## Decisions

**The rule holds the axes on which the person drew it.** Thus a lasso means the same rows for each reader and after each change of the chart. The alternative, the scale of the chart that shows, needs the chart beside each rule, and it gives other rows after a change.

**An axis is `log` or not.** `-log10` of a p value and `log10` differ only by the sign. A line that is straight on one is straight on the other, thus the two need no value of their own.

**A 0 has a place only when the rule names it.** A logarithm has no place for 0, and a volcano plot draws a p value of 0 at a height that depends on the other points. The app knows this height, thus it writes the value with this height as `zero`. A negative value has no place on a logarithm.

**A corner at 0 or below takes the end of the logarithm.** This end is the logarithm of the smallest positive number, `Number.MIN_VALUE`, thus it is a finite place. The app computes a corner from its drawn place. A place above the largest height that a number can hold gives a corner of 0. No row has a place past this end, thus the lasso still holds the rows under it. A refusal would remove the selection.

**`lassoTest(rule)` gives a function of a point.** It takes the logarithms of the corners one time, because a table can have a million rows. For a million rows and 64 corners on one logarithm, it takes 0.3 s, and a function that takes the rule with each point takes 0.9 s.

## Risks

- A corner is a number of the column, thus its place has the error of one logarithm. This error is far below one pixel.
