# Design

## Context

Refer to proposal.md for the reason. The provenance export has the same shape: a route writes a file into the workspace by default, or to a path of the caller, and the TUI and a command call it.

## Decisions

### The server writes the file
One route writes the file and gives its path, as the provenance export does. The TUI opens the path, and the command prints it. The alternative is a route that gives the bytes, and each client then writes them. It needs a second write path in each client, and a client does not know the workspace folder.

### An export gives the recorded version, and the draft is a separate choice
A recorded report passed the gate of the record, and it changes only at the next record. Thus the export and the command give the view of that version. A record is an act of the agent and no approval of a person. `draft` gives the last finished draft, and `current` says when the agent changed the draft after it. "Open report page" shows the draft, because a person reads it while the agent edits. A silent fallback from the version to the draft is not there: a person must know which of the two a file shows.

### One confined write for each path
An agent writes under `report-sessions/{threadId}/`. Each write uses `writeFileWithinRoot` of the harness. The root is the workspace for a path inside it, and the folder of the file for each other path. The real path of each folder decides, thus a link or a different case is no way around the workspace. With no workspace, no check is possible, and the route refuses the export. The write refuses a folder that leaves the root and a link at the file. It follows the confinement rule of the reads: the bytes of a file change only after the open descriptor is proven inside the root. Thus a folder that becomes a link during the write changes no outside file.

### The TUI opens a private copy
A file in the workspace can change between the write and the open. `preview` puts the file into the previews folder of the server (mode `0700`), which holds the private copies of agent documents already. The server removes it after 24 hours.

### No share and no device as the output
A write to a UNC share sends the credentials of the person to its server. The path rules of the CLI know a share and a device path, thus the route refuses the two. A mapped drive reads as a drive, and the route cannot tell it from a local one.

### The file opens with no server
The HTML file holds no script, and its content policy refuses each script and each request. Thus it opens from the disk, and it needs no sandbox, no grant, and no port.

## Risks / Trade-offs

- [The HTML file is static] → a web client gives the interactive report from the view.
- [Each export draws each chart again] → about 40 ms for each chart, thus no cache.
- [A session through SSH opens no window] → the notice gives the path, as for each other file.
