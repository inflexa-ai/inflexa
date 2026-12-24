# Design

## Context

`images/data-reader/CONTRACT.md` gives the read, the grant, and the storage rules of the reader. The reader opens `http` on the machine only at the exact origin of `GRANT_KEYS_URL`.

A probe with the real image and a real H5AD on OrbStack: the reader reaches a listener on 127.0.0.1 of the host through `host.docker.internal` from a bridge network, and through 127.0.0.1 from the host network. It answers 1.0 s to 1.3 s after the start.

## Goals / Non-Goals

**Goals:** a person opens a file, and the reader is there. The reader gets no right on the machine and no path of the disk.

**Non-Goals:** datasets of more than one file, a progress of the image download, a reader that outlives the server, an image in a release.

## Decisions

**A plain container, not a compose service.** The engine picks the published port, and the listener picks its own. Thus there is no fixed port, no variable for a second dev stack, and no compose profile, and `compose up` cannot recreate or remove the reader. The name `<stack>-reader` is the one handle: each start, the stop of the server, and `inflexa down` remove it by that name.

**The network follows the engine.** Each engine on macOS and Windows, and Docker Desktop on Linux, runs in a VM.
- In a VM (macOS, Windows, Docker Desktop on Linux): the bridge network, the port published on 127.0.0.1, and the listener at `host.docker.internal`.
- On Linux without a VM: the host network, because a container in a bridge network does not reach 127.0.0.1 of the host. `HOST=127.0.0.1` and `PORT` keep the reader on the loopback address. `HOST` is not set in a bridge network, where it would cut the published port.

**A second listener for the bytes.** It binds 127.0.0.1 on a free port and serves the public key and the open files, never the API. The container thus needs no mount, and a sandbox that reaches the port finds only addresses of 256 random bits.

**The file opens when the server signs the grant.** The server holds the open file until the grant ends, thus a link that a script swaps in later changes nothing. Each range compares the stat of the open file with the version of the grant, and a changed file gives 412. At most 64 files are open, and a new grant closes the oldest one. A read with the closed grant gives `file_changed`, and the client opens the file again. A refusal of the new grant was the other choice, but the person asked for the new file last.

**One key for each server process.** The container gets the address of the key at its start and lives no longer than the process, thus no key is stored.

**The page reads through the server.** `readerUrl` is the relative path `/api/v1/reader/read`. The page needs no new origin in its policy, the browser sends its cookie, and an SSH port-forward works. The read passes as a stream in each direction, and it is not stored.

**A grant waits 5 s for a start.** A start with the image on the disk ends in that time, thus the client sees one answer. A longer start (a download) goes on, and the answer is 503 `reader_starting`.

**A dead container starts again at the next read.** The read route starts the reader as the grant route does. The key and the open files are of the server, thus a grant stays valid across a new container.

**The memory limit is 4 GiB, or the memory of the engine when it has less.** The reader reads the limit of its container and starts only the reads that fit.

## Risks / Trade-offs

- [The reader binds each address when its image does not know `HOST`] → a release names an image by digest that knows it. The test with the real image looks at the bound address.
- [Another process takes the free port of the host network between the choice and the start, and answers there] → the reader logs each read, and the start counts an answer only when the log of the container has it. The start fails, and the next grant tries again.
- [In the host network, the reader process shares the loopback addresses of the machine] → a bridge network does not reach the listener of the server. The decoder that parses a file can open no socket, and the reader connects only to the origin of its key set and to private networks.
- [A server that is killed leaves the container] → the next server start and `inflexa down` remove it.
- [Docker Desktop and Podman are not measured] → the test with the real image passed on OrbStack (bridge network) and on a Linux engine without a VM (host network).
- [A start with no network fails after the download fails] → the answer is `start_failed` with the text of the engine.
