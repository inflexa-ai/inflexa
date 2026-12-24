# Design

## Context

Before this change, the hits by words have the order: the place of the weakest word, the distance of the note, the path, and then the id of the owner, which only separates two equal paths. A position in this list is the cursor of a page. The hits by meaning come after them, ordered by the distance.

## Goals / Non-Goals

**Goals:**

- The work of this analysis comes before the work of another one when the words match equally well.

**Non-Goals:**

- A lower place for a hit by meaning. Its order is the similarity, and a fixed order by owner would put a weak note of this analysis before the note that fits.
- A different order in a session of a project or of an index root.

## Decisions

**The place of the words comes first, then the question if another analysis has the file, then the distance and the path.** A file of another analysis with the whole text in its name is still a better answer than an own file that holds the word somewhere in its note. With the owner first, a limit of 8 could hide the other analyses completely.

**The files of a drive stay with the own files.** They are the data of the project, not the result of an old approach.

**The statement computes the key from the owner.** The reach names the own analysis, thus one comparison gives the key for each row and for the position of a page. The cursor keeps its fields.

## Risks / Trade-offs

- A cursor holds no session. A cursor from before the update of the host, or from a session of another analysis, continues in the order of this session, thus one page can repeat or miss a file. → A new search gives the correct list.
- The outputs of an analysis that left the project stay in the drive, and there they are files of the drive. → They come with the own files, before the analyses of the project. The hit still gives their place under `/project/`.
