## Context

One statement, `fileSearchStatement`, gives the hits of a search. It joins sets that it makes itself: the covered files, the shielded notes, the notes with their distance, and the matches by words. The planner has no statistics for such a set. It takes the estimate from the statistics of the tables, and these do not know the owners of a project directly after a mass write.

## Decisions

1. **No set of the statement is the partner of a join.** With an estimate of one row the planner takes a nested loop, which compares each row with each row. The covered files, the shielded notes, and the outputs that are open again are each one `jsonb` object, and the test of a row is one `?`. The cost is linear for each estimate. A match by words and a distance are columns of one row, thus the notes and the matches need no join.
2. **No `ANALYZE` after a listing.** It repairs the estimate only after it ends, a search in the time between stays slow, and it adds a cost to each listing. In a large table, its sample can still miss a small project.
3. **A test counts the compared rows, not the time.** 400 outputs and 400 files with no statistics: 241,001 rows thrown away by joins before the change, and fewer than 4,000 after it.
4. **The read of the notes of a list of paths reads the items of the page one time.** `queryFileNotes` joins the items since the rule of the protected drives. With an estimate of one row, that join read each output of the analysis for each path, and it tested the listed copy for each pair. The paths that can give a note are now one array, which the statement makes one time, thus it has no join. The `OFFSET 0` of the test of the listed copy stays: without it, the planner makes a hash of all the listed files, and one path takes 23 ms, not 0.1 ms.

## The measurement

20,000 outputs with notes and 50,000 files, 20 analyses, one warm run, by words and by meaning, on a machine with other load.

| Statistics | Before | After |
| --- | --- | --- |
| No statistics | more than 20 s, and 0.73 s | 0.22 and 0.19 s |
| They know only another project | more than 20 s | 0.15 and 0.17 s |
| They know the outputs and not the files | 0.12 and 0.19 s | 0.08 and 0.09 s |
| They know all | 0.13 and 0.19 s | 0.08 and 0.12 s |

A word that is in each file: 0.22 to 0.33 s. Embeddings of 1,536 numbers: 0.18 to 0.48 s. 2,000 analyses: 0.14 to 0.34 s. 20,000 protected outputs in 4,000 groups with no statistics: 0.41 s, and more than 20 s before. Beside 200,000 outputs of other projects: 0.16 to 0.34 s. The part of the covered files names the analyses of the reach a second time. Without that, the planner does not take the list through the join, and it reads the outputs of each other project.

`queryFileNotes`, 100 paths, one analysis with 20,000 outputs:

| Statistics | Stored copy | Before | After |
| --- | --- | --- | --- |
| None | In the open index root | 155 ms | 2.2 ms |
| None | An old id, after a new mount | 1,685 ms | 2.2 ms |
| They know all | In the open index root | 1.3 ms | 0.7 ms |
| They know all | An old id, after a new mount | 1.2 ms | 0.9 ms |

## Risks

- **Memory.** `work_mem` does not bound a `jsonb` object. Measured at the bound of 50,000 outputs, with an output place at the top of the index root: 4 MB with paths of 60 bytes, and 50 MB when each path has the maximum of 1,024 bytes. A folder of the output place comes before each path, and it can have 1,024 bytes too, thus the maximum is about 100 MB. A version and the key of a group have no maximum in the tables. One search holds at most three such sets. The database refuses an object of more than 256 MB: about 130,000 outputs in one project at both maximum lengths, and some millions at usual lengths. Past the bound the search still gives its hits and a warning, thus this change adds no hard limit.
- **One scan for each page.** With no statistics, `queryFileNotes` reads the outputs of the analysis one time for each page of 1,000 paths: 2 ms for 20,000 outputs. The cost is linear, and with current statistics the read takes the key.
