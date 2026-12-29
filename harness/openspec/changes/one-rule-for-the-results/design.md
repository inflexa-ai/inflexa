# Design

## One statement for a page

The counts and the entries of a page come from one statement. With two statements, a finding that is written between them gives a row that is a result and a count that does not hold it. A page past the end still has the counts.

## One SQL expression

The count is over all rows of an analysis and the row is on one page, thus the rule must run in the database. `IS_RESULT_SQL` is one expression, and the statements of the two reads hold it. It never gives `NULL`.

## The findings

Only a `file` link of an entry of the type `finding` counts. A `deliverable` link does not, because it also names the script and the log that support the finding. A link counts when its target is equal to the path of the output. A finding of a synthesis can name a file that is not there, and such a link changes nothing.

The number of the links of an analysis has no limit, and the planner has no good estimate of it for a new analysis. Thus the statement builds one `jsonb` object of the named paths and looks up each refused row in it. Three other forms read the links again for each row, or cost more:

- `path IN (SELECT ...)` hashes the links only while the planner thinks that they fit in the memory of a hash. With 100,000 links above that limit, the list did not end in 10 s. The object takes 247 ms.
- A join with the distinct targets became a nested loop with no statistics, and it did not end in 10 s.
- One probe of the primary key for the entry of each link took 310 to 540 ms.

A finding that a later one replaces still names its file. The file stays a result, because a person can open it from the history of the findings.

## The list

The list holds the written lists of the hosts, and not a general library of file types. Such a library calls `eps`, `ps`, `rtf`, and `hic` code or text, and these are results.
