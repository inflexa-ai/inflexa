# Design

## Decisions

**Who can write the folder decides.** On the disk, a link of a script and a link of the person look the same. An agent can write only into the workspace and into the download folder. Thus the folder that holds the link tells who can have made it.

**The server walks the path link by link.** `realpath` gives the end of a path and not the places of its links. The walk reads each part with `lstat`, and it takes the parts of a target from left to right, thus a `..` after a link starts from the target of that link. The folder of a link counts in the spelling of the walk and in the spelling of the disk.

**The target can be in the workspace, the download folder, or the Local files.** The items of the Local files come from the database in one read (`sourcePlacesOf`).

**The open proves the path.** After the walk, the path holds no link. The walk gives this path and not its `realpath`, because `realpath` would obey a link that came after the walk. `openBelow` of the harness opens it and proves the path of the open descriptor. Thus a link that a script puts into the path after the walk fails the open. `openBelow` alone is not enough, because it refuses each link, also a good one inside the project.

**`error` stays `forbidden`.** The app reads `error` as a closed list. `details.code` already tells the reason of a 403 of the operating system, thus it also tells this one.

**`list` and `search` do not change.** The file picker sends an `analysisId` to them for the origin of the entries.

## Risks

- A path with no link that is outside the project still opens with an `analysisId`, as the read route specifies.
- On Windows, the open proves only that the path stays on its drive, thus a swap in the moment after the walk is possible there.
