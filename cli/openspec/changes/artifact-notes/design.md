# Design

## Decisions

**One read for the page.** The route reads the page first, then the notes of its paths in one call. A page has at most 200 rows, and the harness reads 1,000 paths in one statement.

**Only the note of the one file.** A file can be in a group, and the note of the group says for example "one figure for each gene". As the title of one file it is wrong, thus such a file gets `null`.

**The title goes before the description.** `FileNote` has an optional title, and no agent writes one today. The order is in the route from the start, thus the clients need no change when the first title comes.

**The server sends the whole text.** The client knows its width, thus the client cuts.

**A failed read of the notes fails the request.** It uses the same database as the list. A `null` would tell the client that the file has no note.

## Risks

- Until an agent writes a title, a note is a sentence and not a short title.
