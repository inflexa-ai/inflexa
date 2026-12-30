# Design

## Context

See `proposal.md` for the reason. `VIEW_CHARTS` holds one strict schema for each type, thus a wrong member of the chart itself is refused already. The settings `axes`, `camera`, `labels`, and `look` are shared by all types, and only two lists in `view-look.ts` say who draws them.

## Goals / Non-Goals

**Goals:**
- A new chart type and a new setting cannot join with no decision.
- A stored view opens with no refusal, and `VIEW_VERSION` stays.

**Non-Goals:**
- The drawings, the menu, and the panel of the app.
- Which column the app proposes first. That rule reads the names of the heads, and it stays in the app.

## Decisions

- **The kind of a role is in a registry beside the zod column.** `numbers("The effect.")` gives the schema and the kind in one line. A second list of roles would repeat each name.
- **A setting is named by its place in the view**, for example `look.opacity`. The type of the names comes from the schemas of the settings, thus the names cannot drift.
- **The refusal is in the call, and not in the schema of the view.** A refusal in the schema would break stored views.
- **The settings that a chart does not draw become their defaults before the drawing.** Thus one general path draws each setting, and no list of types is in the renderer. The same function gives the members that another chart type ends.
- **The check of the texts comes after the builder**, because some builders give a more exact reason.
- **`beside` is a member of the live view of the first card.** An alternative is a third card. The old app would show it as an unknown part, and here it shows two cards as today.
- **`beside` of the tool is one member with two values.** Two booleans would permit a link with no second view. In the contract, an absent `linked` changes nothing, because false could mean the end of a link that the person made.

## Risks / Trade-offs

- [Code cannot prove that the person asked for the link] → the description says it, and an eval with no such request must give `apart`.
- [The lists in the descriptions cost tokens in each request] → one list for each setting, and the text is constant, thus the prompt cache holds it.
- [A stored view can look different] → only when it holds a setting that its type ignored. The pull request names it.
