# Design

## Decisions

**One rule gives the folder name on each system.** The characters that Windows refuses become `-` on macOS and Linux too, thus a name gives the same folder everywhere, and a synced or copied folder opens on each system. The project keeps its name.

**The server never uses a folder that exists.** An exclusive `mkdir` makes the folder, and it fails for a folder, a file, a link, and a name that differs only in its case. Then the server tries the next number. A read before the `mkdir` would have a gap between the two. An empty folder counts too, because the server cannot know why a person made it.

**The new folder becomes the home folder of the project.** Thus the next analyses and the downloads go there, and a file that a person puts there is a file of the project. The write is in the transaction of the creation, and only while the project has no home folder.

**A creation that makes a folder holds a lock of its project.** The second of two first creations waits, reads the project again, and finds the folder of the first. The key is the project id and not the path of `~/Inflexa`, because that path has two forms while the folder is new below a link. Two projects need no common lock, because the exclusive `mkdir` keeps them apart. The order of the locks is the first folder of the project, then the folder, then the project.

**The database decides which folder is the first.** A creation that names a folder does not take the lock above, thus it can write the first analysis of the project in between. The transaction therefore sets the home folder only while the project has no home folder and no analysis, and else it writes nothing. The creation then removes its new folder and uses the folder of the project.

**The folder comes after each check that can refuse.** A refused source or a missing consent thus makes no folder. A failure after the `mkdir` removes the anchor row, the marker, and then the folder with `rmdir`, which refuses a folder that holds something. The row goes first: its foreign key refuses the delete when an analysis uses the anchor, and then the marker stays too. A new folder always gets a new anchor id, and never the id of a marker that is there. Thus the removal names an id of its own creation, and it can touch no other folder.

## Risks

- When the database refuses the delete of the anchor row, a folder that holds only the marker stays, with a warning in the log. The next try gets the next number.
- After the `mkdir`, the server makes sure that the path is a folder and not a link. A gap of a few microseconds stays before the marker, and only a process of the same person can use it.
