# Design

## Decisions

**The body is the one of the managed host.** `{ preferences, nextCursor }` with four fields for each preference, thus one list component shows both.

**Only four fields leave.** A preference also has an author, which names the chat that taught it. The page does not show it.

**The route has no path of an analysis.** The preferences belong to the person, not to an analysis. The local server has one person.

**View only.** An agent replaces a preference in a chat. A change from the page is a new decision.
