# Design

## Decisions

**The list uses the open of the preview.** `openTarget` walks the path link by link, applies the rule, and opens the end of the walk. One function holds the rule for the preview, the read, and the list.

**Not a root value.** The value `within` of the read refuses each link that leads out of the named folder. It does not tell a link of the person from a link of an agent, thus it would stop the folder of large data that the person linked.

**The server compares the folder before and after the read.** Node has no folder read through an open handle, thus the list reads by path. The server keeps the handle open, and it compares the device and the inode of the path with the handle before the read and after it. The folder preview does the same compare after the read.

## Risks

- A folder that becomes a link and becomes the same folder again during one list is not seen, as in the folder preview.
- While the disk does not show the folder of the analysis, the rule applies to each link, also to one of the person.
