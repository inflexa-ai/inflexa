# Design

## Context

`project.ts` builds the view of an analysis from three reads of SQLite. The siblings are the analyses of the project without the own one.

## Goals / Non-Goals

**Goals:** one reader for both scopes. **Non-Goals:** a route, and a view of the app.

## Decisions

The part of the reader after the check of the analysis takes the id of the project and the own analysis, or `null`. The two queries of the siblings compare with `IS NOT`, thus `null` leaves out no analysis, and the query keeps its index. A second pair of queries would hold the rules of the legacy mark two times.

## Risks / Trade-offs

- [A project scope names no analysis whose project the port can compare] → The host of the scope gives the project of its own page. The local server has one user, who reads each project.
