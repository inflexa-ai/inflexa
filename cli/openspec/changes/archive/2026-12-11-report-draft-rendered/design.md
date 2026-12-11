# Design

## Context

`toReportPageSummary` (`src/server/routes/conversation.ts`) gives the harness state as it is, and maps only the `recordedAt` of `recorded`. The wire type `ReportPageSummary` is a separate type, thus the compiler compares the two.

## Goals / Non-Goals

**Goals:**

- The list route gives `rendered` for each draft report, with no new request.

**Non-Goals:**

- No check of the disk in the list route. The field then means the same thing in each host.
- No change of the TUI.

## Decisions

### `API_VERSION` goes to 9

The version rises when a route changes the shape of an answer. A client of version 9 reads `rendered` as a required field, thus the compatibility check of the client must refuse a server of version 8.

## Risks / Trade-offs

- [The folder of the page went and its rows stayed, after a failed delete of the analysis] → accepted in the harness design: a request for the page gives 404.
