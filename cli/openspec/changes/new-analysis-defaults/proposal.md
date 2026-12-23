# Proposal

## Why

A person starts an analysis with a question, not with a form. Today `POST /api/v1/analyses` refuses a request with no name and no folder, thus each client must ask for the two first.

## What Changes

- `name` is optional. An analysis with no name gets the first free `Untitled analysis` name of its project.
- `folder` is optional. The analysis goes into the home folder of its project, else into the folder of the newest analysis of the project.
- An analysis with such a name takes the name of its goal one time, at the end of a chat turn. A rename by a person always wins.

The terminal UI and `inflexa new` send a name and a folder, thus they do not change.

## Capabilities

### New Capabilities

None.

### Modified Capabilities
- `analysis-service`: the two defaults and the self-rename.

## Impact

- `POST /api/v1/analyses`, `createAnalysis`, the end of a chat turn, and one column of `analyses`.
- The harness change `goal-names-analysis` gives the name of a goal.
- `API_VERSION` stays 12. No release has the version 12 yet, thus no released client or server has the old shape of it. Each old request stays valid.
