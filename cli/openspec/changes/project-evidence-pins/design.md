# Design

## Decisions

**The routes, the names, and the limits are the ones of the managed host.** Thus the shared pages have one form. Three things of the managed host have no local meaning, and the answer leaves them out:

- Who pinned: the local server has one person, and a made-up person would be a false value.
- An event for the other browsers: the server has no channel to the pages. A page reads the list again after its own write.
- The refusal of an archived project: a local project has no archived state.

**A pin holds its analysis, and not its project.** A person can move a local analysis to another project. The project of a pin comes from the row of its analysis, thus the pins move with it and no write can make the two disagree. A second column would need a rule that keeps it equal.

**A move can put a project over the limit.** The limit stops only a new pin. The alternatives are a refused move or lost pins, and both punish an action that has nothing to do with pins. The list gives each pin, thus a person can remove some.

**The server does not look for the finding or the file.** The findings are in Postgres, and the list must work while the runtime is not ready. A file can come back at its path. The page hides a pin that it cannot show.

**The limit has no code of its own.** It is a `conflict` with `details.reason`, as the other refusals of this server.
