# Design

## Context

The route validates `references` with the schema of the harness, and it gives them to the turn.

## Goals / Non-Goals

**Goals:** a message with a view, and a message of a newer app, start a turn.

**Non-Goals:** a view in the terminal interface.

## Decisions

**The rule for an unknown kind is in the schema of the harness, not in the route.** Thus the route, the stored message, and the live frame obey one rule.

**The version of the API goes up.** An older server refuses a message with a view, thus a client must know that it talks to a newer one.

## Risks / Trade-offs

- A person does not learn that a reference was ignored. → A client that lets a person attach a new kind compares the version first.
