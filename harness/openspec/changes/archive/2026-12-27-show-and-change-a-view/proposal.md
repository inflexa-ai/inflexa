# Proposal

## Why

The agent knows the view that a person has open beside the chat, but it cannot give one back. `draw_chart` takes a view and keeps only its picture, and `show_file` names a file and no view. Thus the answer of the agent stays a card, and a request such as "color this by process" changes nothing on the screen.

## What Changes

- The card of a chart and the card of files can hold a live view: a complete view of one file, and whether the app opens it in a new tab, changes the open tab, or only links to it.
- `draw_chart` keeps the view that it drew, and `show_user` shows it with the picture.
- `show_file` takes a short form of a view: the kind and the top controls. For the open tab, the harness puts it over the view that the message holds, thus each control that the agent does not name stays as the person set it.
- A host gets one function that takes the live view out of each card whose file the reader cannot read.

## Capabilities

### New Capabilities

- `agent-view`: the view that the agent opens, the change of the open view, and who can read it.

### Modified Capabilities

- `chart-look`: the card of a drawn view holds the view, and `show_user` says where it opens.

## Impact

- `src/contracts/` (the two cards), `src/tools/workspace/show-file.ts`, `src/tools/display/`, `src/loop/tool-adapter.ts` (a tool can read the messages of its request), `src/app/open-view.ts`, `src/prompts/conversation.ts`.
- The contract is additive. An app that does not know the member shows the card as before.
- A host with more than one reader must call the new function on each frame and each transcript.
