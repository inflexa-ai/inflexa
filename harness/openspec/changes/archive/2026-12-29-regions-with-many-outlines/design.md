## Decisions

**`moreOutlines` beside `corners`, and not a list that replaces it.** The reader of an earlier version refuses a member that it does not know, and then gives the place as `unknown`. Thus it never draws a part of a region as the whole one. A region with one outline must keep its form, or an earlier app loses each region. For the same reason the member is absent when there is one outline: a default of null would go out with each region.

**One form for one outline.** An empty `moreOutlines` is refused.

**The kind stays.** The kind of a place cannot change, thus a new kind for many outlines would stop a person who adds a second outline to a region.

**No volume.** The outline of a volume has a slice of its own. Nobody asked for many of them.

**Groups by name have their own kind.** They have no map and no corners, and they are valid on each map. A region has at most as many names as one `set` condition of a view, thus one question to the data reader answers about it.

**One limit for each kind.** 200 regions with 100 outlines of 64 corners are more than 30 MB, and one read gives them all. The limit of 1 MiB for tables now counts each place. 200 regions with one outline of 64 corners stay below it, with 17 digits in each number.

**The names are checked at the drawing.** An agent cannot delete a region, thus a wrong name leaves an empty region for the person. The check asks the data reader. A read that fails stops the save. When the host has no reader, or the reader does not open the file, nothing proves that a name is wrong. The region is saved, and the answer says that nobody checked the names, as for a table that the host cannot read.
