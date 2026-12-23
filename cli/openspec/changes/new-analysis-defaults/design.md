# Design

## Decisions

**The default folder is a folder that the project has already.** The workspace of an analysis is a folder of its own at `<folder>/.inflexa/analyses/<slug>`, thus several analyses share the project folder with no clash. A new folder beside it would become a file of the person, because the project folder is a source of the project.

**A project with no folder and no analysis has no default.** The server refuses with an error on `folder`, as the download folder of such a project does. The server makes no folder in the home of the person that the person did not name.

**The insert picks the neutral name.** The read of the taken names and the insert are one transaction, thus two creations cannot take one number. The slug comes from `Untitled analysis` and gets its own suffix in the folder, thus its number can differ from the number of the name.

**A creation holds a lock of its folder.** Two first creations in a new folder each minted an identity for the folder, and one analysis lost its workspace folder. The lock of the project does not cover this, because the project can be new, or different.

**One column says that the name waits for a goal.** `analyses.name_pending` is 1 only for a neutral name. A rename by a person sets it to 0. The self-rename writes only where it is 1, and sets it to 0. Thus the order of the two does not matter, and the self-rename occurs one time. A comparison of the name with `Untitled analysis` would take the name from a person who typed exactly that.

**The turn-start hook of the harness is the trigger.** The hook sees each turn: a turn of a request, a wake turn, and a turn that a restart continues. The server then waits for the outcome of the turn, apart from the turn. The chat route sees only the turns that it opens, thus it is the wrong place. The hook reads the flag first, thus a named analysis costs one read by primary key and no wait. A turn that starts during the boot waits for the runtime.

**A failure of the self-rename goes to the log.** The turn already ended, and the next turn tries again.

## Risks

- An empty project that a client made by name needs a folder one time.
