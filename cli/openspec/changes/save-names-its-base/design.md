# Design

## Context

The agents, the skills, and the templates are files in the config folder of the person. The page, the commands of the chat, and a text editor all change them. The server is the one process of the CLI that writes them.

## Goals / Non-Goals

**Goals:** no save removes a change that its writer did not see.

**Non-Goals:** a merge of two changes, a history of the files, a check of a deletion, and a check of an import with `--replace`. That import keeps the replaced version and prints its path.

## Decisions

**The base is a digest of the bytes on the disk, not a counter.** It is the SHA-256 in lowercase hex. A client compares it and does not interpret it. A text editor raises no counter. The digest needs no store beside the file.

**The digest comes from the same read as the text.** A second read for the digest could pair an old text with the digest of a newer file, and the compare would then pass over the newer file.

**One function compares for all saves, directly before the write.** The compare and the write run in one synchronous step, thus no other request of the server comes between them. A text editor can still write in the time between the two system calls. A lock cannot prevent that, because an editor takes no lock.

**`baseDigest` is required, and `null` names a new file.** A client that forgets the field gets 400, not a silent overwrite. With `null`, one compare also covers a new file whose name is taken, and a file that is gone.

**The digest of an agent covers the whole file.** `prompt` and `description` are two parts of one file, and each edit writes the file again. An attachment change reads the current file and changes one entry of it, thus it needs no base. `enabled` is in the config.

**A save to a pinned template compares with the file of the latest version.** The save makes the next version from the latest one, thus the latest one is what it builds on.

**The error is the `stale_revision` of the workbench.** The client does the same thing for both: it reads again and asks the person.

**The digest is an option of `inflexa agent set`, and required in the routes.** A person who types a new description replaces the old one on purpose. The chat gives the digest that `agent show` printed, because its change builds on that text. Without the option, the command reads the digest of the agent as it is now.

## Risks / Trade-offs

- [The chat leaves the option out] → its change goes over a newer agent. The help of the option tells when to give it.
- [Two saves of one page can cross] → each answer gives the new digest, and the page sends the saves of one agent one after the other.
