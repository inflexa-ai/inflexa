# Design

## Context

The app of a person and the agent run apart, and each one deploys at its own time. The app keeps what is open as its state. `draw_chart` already names 14 figure types with their columns. A message can carry references that the person attached, with one limit for all of them, and one wrong reference refuses the message.

## Goals / Non-Goals

**Goals:**

- One description of a view for the app, the message, and the agent.
- A message that always arrives, whatever the view holds.
- No content of a file for a person who cannot read the file.

**Non-Goals:**

- `draw_chart` that takes a view, and a view that the agent sends into an open tab. Both build on this contract.
- A drawing for each kind. The cells, the images, and the genome have a view and no picture.

## Decisions

**A union by the kind, with strict objects.** Each kind has only its own members. An unknown member fails the parse, because a member that disappears in silence shows other data than the person sees.

**The chart types move from `draw_chart` into the contract.** The tool takes its 14 types from there, and its schema does not change. The six basic types are only in the view until `draw_chart` takes a view.

**Each default is null, false, or empty.** The agent reads the view with no such member, thus a plain view costs some 100 characters and not 700. The parse gives the members back.

**A selection is a rule and not a list of rows.** A box or a lasso of 20,000 points has the same length as one of 5. "Keep only" is a filter with the same rule.

**The holder keeps the version.** The version is in the reference and in the state of the app. A view that an agent writes has none, because an agent knows one shape only.

**`compare` is inside the open tab.** A comparison with no open tab cannot be written.

**The path alone tells the analysis or the project.** The path that an agent names already starts with the analysis or with the drive. A second member could disagree with it.

**The view has its own limit, and one function cuts it.** The app and the host both call `fitView`. It removes whole parts, the least useful first, and names each one in `cut`. A filter is never cut, because a part of a filter shows other rows. Such a view loses its open tab.

**An unsafe text goes with the smallest part that can go alone.** The alternative, a rule for each member, must change with each new member. The check tries the text itself, then its container, and it stops when the shape is correct.

**The view has a record of its own, `open-view`.** The record of the attached references tells the agent that they are the exact targets of the request. That is wrong for a view, which comes with each message.

**The access is decided before each request, in the middleware of the model.** The check at the send alone would miss an older message, a retry, and an access that ends during a long turn. The middleware is the one place that each request passes. It is the last one before the model, because the preempt adds the messages that come during a request. The decision reads no byte. For a file of the own analysis it makes no call of the host, and for the others it makes one for each request. When the host cannot decide, the view is withheld.

## Risks / Trade-offs

- Each message carries a view, and the thread keeps it. → The text is short, and it has a limit of 8,000 characters.
- An unknown kind disappears, and the person does not learn it. → An app sends a new kind only for what the person did not attach, or it asks the version of the host first.
- A withheld view changes an earlier part of the prompt, thus the cache of the provider misses. → It occurs only when an access ends or the host does not answer.
- The observation log can hold a name from a view that the person could read at that time. → The same is true for each tool result of the thread.
