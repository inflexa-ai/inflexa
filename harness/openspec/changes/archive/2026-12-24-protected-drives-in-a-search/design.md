## Context

One port, `resolveProjectView`, gives the view of each session: an analysis, a project, and an index root. One function, `searchReadableFiles`, serves the tool of the agent and a route of a host. One statement, `fileSearchStatement`, reads the items and the notes of the owners in the reach.

## Decisions

1. **The flag is on the index root of the view, and it is necessary.** The view is the only thing that the harness knows about the rights of a person, and a search resolves it each time. An optional field makes a forgotten flag into a leak that nothing shows. A copy in a table gets old.
2. **Three facts say that an output is on a protected index root.** The output place of the view says where an analysis writes now. `outputsProtected` of the view is the word of the host about each output of the analysis. It is necessary, because an output with no recorded copy tells nothing after the drive leaves the project. The harness cannot read an output place that is `null` as protected, because a host with no drive gives `null` for each analysis. `cortex_items.stored_index_root_id` says where the copy of a file is. The place alone shows a note again after a person moves the output place or removes the mount, because the old copies stay. A stored id that is no open index root of the view is protected, thus a mount that the view does not name stays closed.
   - A group is protected when one of its files is, because its note speaks for each file. A dimension of an analysis is protected when one file of the analysis is, because no table joins it to its files.
   - The names of the columns of an item come from its content, thus the same rule leaves them out.
   - An index root gets a new id at each mount, thus the stored id of an old output names an id that is gone. The output is open again when the output place of the view is an open index root that lists the file at the same path, version, size, and shape. An id that the view still names as protected has no such exception: a version is unique in one index root only, thus an equal file on another drive proves nothing. The view answers for the project of the person. A write of the new id at the end of a listing is not safe: a listing knows no project, and two projects can mount one drive under two ids.
   - An output place that the view does not list, or that is protected, protects the analysis. The state of an unknown index root is not known.
   - A view with two entries for one index root or one analysis that disagree on the value or on the output place is refused, because each choice between them is a guess.
3. **The statement applies the rule, not a filter of its hits.** A filter after the statement drops hits after the limit, thus a page is short, and the count of the hits by meaning shows that a hidden note is near.
4. **`namesOnly` is not a reason of `unread`.** The search reads the names of these index roots. `unread` says that a file can be missing.
5. **The rule runs in each search.** A stored id can name an index root that the view does not have, thus an empty list of protected index roots proves nothing. The cost is in decision 6.
6. **The outputs that are open again are one set.** The statement takes the `INTERSECT` of the outputs with an old stored id at their output places and the listed files there, and the test of an item is one key lookup. A set operation is a hash or a sort, thus old statistics and a small `work_mem` cannot make it quadratic. Two other forms are worse. A list with `NOT IN` in an `OR` is quadratic when it does not fit in `work_mem`: 24 s for 20,000 outputs with 64 kB. A probe of the primary key for each item is linear, but its estimate turns on the optimization of JIT: 0.7 s by words and 1.0 s by meaning.
   - The times for 50,000 outputs with embeddings of 1,536 numbers, by words and by meaning, on a machine with other load: 0.18 and 0.30 s before the change, 0.27 and 0.39 s with nothing protected, 0.37 and 0.52 s with half of the outputs protected, and 0.43 and 0.63 s when each output has an old id.

## Risks

- The notes of a protected index root stay in the database, and the agent can still read a file of the drive with its other tools. The order is about the search.
- An output on an open drive that comes from a protected file keeps its note. The harness knows no such link in a search.
