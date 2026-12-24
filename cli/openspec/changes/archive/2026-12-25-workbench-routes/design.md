# Design

## Context

The harness store keeps one row for each analysis and user: `revision`, `format`, `state`, and the time of the write. The managed deployment gives the same two routes, thus the page has one client.

## Goals / Non-Goals

**Goals:** the page gets back what it wrote, and a stale window cannot overwrite a newer one.

**Non-Goals:** the shape of `state`, the merge after a conflict (the page does it), and a command or a screen of the terminal.

## Decisions

**The server does not read `state`.** The route checks only that it is an object. The page owns the shape and its number `format`.

**The store decides on the revision, the size, and the depth.** The compare and the write are one step in the database, thus two first writes at the same time cannot both succeed. The limit of 256 KiB is a rule of the store, thus the two hosts refuse at the same size. The body limit of the server (1 MiB) is above it, thus the answer comes from the store for each body of compact JSON.

**The current revision is a field of the 409 body beside `error` and `message`**, not in `details`. The page of the managed deployment reads it there, and an error body can carry more fields.

**The user is `local`.** The local server has one user. The id is never in the path or the body.

**The routes need the runtime,** because the store is in Postgres. Before the runtime is ready, the answer is 503 `unavailable`, as for each route with a harness read.

**A write holds the lock of the project.** The delete of an analysis holds the same lock over its purge. Thus a write cannot come after the purge and leave a row of a deleted analysis.

**The read uses the read handle of the runtime.** The database stops it at the limit of each route read, and the handle refuses a write. The write uses the pool.

**A write records no activity of the analysis and no provenance.** A view is not work on the data, thus a click on a tab must not move the analysis to the top of the list.

## Risks / Trade-offs

- [Two windows change the same tab] → the later write wins for this tab, a rule of the page.
- [The page cannot save while the runtime starts] → it keeps the change and writes later.
