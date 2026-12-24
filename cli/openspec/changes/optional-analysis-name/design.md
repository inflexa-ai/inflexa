## Context

`OpenableCard` gives the name of the marker to its row, and the row shows "from" with the name. The open uses the id only.

## Goals / Non-Goals

**Goals:** a file of another analysis always has a mark.

**Non-Goals:** the TUI does not look the name up. The harness of the CLI gives it.

## Decisions

**The row gets the text "another analysis" when the marker has no name.** The id is no text for a person. A lookup of the name would add a read for a card that the CLI does not make itself.

## Risks / Trade-offs

- An analysis with the name "another analysis" looks the same. → The open still uses the id.
