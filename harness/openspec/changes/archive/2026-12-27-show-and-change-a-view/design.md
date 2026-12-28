# Design

## Context

The message of a person carries the open tab as a `View` (`contracts/turn-references.ts`), and it holds the name of the tab, not its id. The agent sees no other tab.

## Goals / Non-Goals

**Goals:** open a file with a view, and change controls of the open view, with the `View` that exists.

**Non-Goals:** views of runs, plans, reports, and agents. The tab, the tint, and Undo, which the app draws. A tab that is not the open one.

## Decisions

**A complete view on the card, not a list of changes.** A closed tab, a reload, and an old chat need the whole view. The app compares it with the view that it sent, and the members that differ are the change of the agent.

**A short form in `show_file`.** The schema of each view of a file is 20,000 characters in each request of the chat. The short form has about 2,300, and it holds the controls that an answer sets. The other members stay as they are.

**The harness merges the short form.** It reads the open view from the metadata of its record in the messages of the request, which the AI SDK gives to each tool call. The text of the record leaves out the defaults, thus it is no source for a merge. The loop adds the messages that came during the request, because the SDK does not know them. The other way was a list of the given members on the card and a merge in each app, which is a second contract.

**A filter replaces the filters of its column.** The short form cannot express each filter of a person, for example a lasso. A list that replaces the whole list would remove it.

**No row selection and no drawn region on the card.** They belong to the person, and the app keeps its own.

**The harness filters by reader on request of the host.** The harness does not know who reads a frame. The function uses the same decision as the guard of the view of a message, and a failed decision withholds the view too.

## Risks / Trade-offs

- A host that does not call the function shows filter values to a reader with no right to the file. → The pull request names it, and the function is the only thing to call.
- The agent opens a tab too often. → The prompt permits one for an answer, and an eval grades it.
