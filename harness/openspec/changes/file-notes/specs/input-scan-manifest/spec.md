# Spec Delta

## MODIFIED Requirements

### Requirement: The scan reports observations; the agent decides the grouping

The scan SHALL report **what is observable** about the staged input tree and SHALL NOT decide
how the tree is grouped. The scan reports `sets` — files matching one mined name template —
and, per set, its `slots`: the template positions whose token varies, each with a
distinct-value count and a bounded sample of observed values. Deciding which files
constitute a *group*, which slots evidence a *dimension*, and what any of them mean is the
profiler agent's responsibility (see the data-profile-init spec). This is the governing
constraint of this capability, and every requirement below is subordinate to it.

The two SHALL NOT share vocabulary. The manifest SHALL NOT emit a field named `groups` or
`dimensions`, and its output SHALL NOT be shaped so that copying it constitutes a valid
profile. A set is a mechanical fact: these names instantiate one template. A group is a
claim about meaning: these files are the same sort of thing. The scan can establish the
first and cannot establish the second.

The agent's groups SHALL NOT be required to correspond one-to-one with detected sets. The
targets of a note (see the file-notes spec) exist precisely because they do not: the agent MAY
make several groups of one set, one group of several sets, or a group of explicit paths.

#### Scenario: The manifest carries no groups or dimensions

- **WHEN** the scan returns a manifest
- **THEN** it SHALL NOT contain a field named `groups` or `dimensions`
- **AND** its sets SHALL be presented as observations of name structure, not as a grouping of the dataset

#### Scenario: The agent splits one set into two groups

- **GIVEN** a manifest reporting one set whose slot takes the values `treated` and `control`
- **WHEN** the agent determines these are two arms rather than members of one collection
- **THEN** it SHALL be able to author two groups over the one set

#### Scenario: The agent merges two sets into one group

- **GIVEN** a manifest reporting two sets whose files serve the same analytical role
- **WHEN** the agent determines they are one group
- **THEN** it SHALL be able to author one group covering both sets

### Requirement: The menu is both injected and callable

The data-profile body SHALL run the scan before the profiler agent loop and place the
resulting menu — the detected sets with their slots, the quarantine summary, and the
leftover aggregate — in the agent's briefing, in place of an enumeration of input paths.
The scan is always required and its result does not depend on agent judgement, so spending
an agent turn to request it is waste, and a briefing carrying thousands of bare paths
consumes context that carries no structure.

The menu SHALL be bounded. Its set list SHALL carry at most a fixed number of entries;
beyond the bound the remainder is aggregated with an explicit overflow note, so an elided
tail is a fact the agent can see and act on rather than a silent truncation. A walk that
stopped at its own file ceiling SHALL be stated on the menu prominently: every count on it
is then a count over part of the tree, and a grouping authored as though it were complete
is wrong in a way nothing later reveals.

A set small enough to describe member by member SHALL be listed member by member. A note on
a file is keyed by path, so an agent shown one example of five cannot write a note on
the other four — the bound is on the listing, not on the set.

The menu SHALL nudge toward several groups on any set that is residue rather than structure: one
no sharper template explained, or one whose format census says its members are not a single
substrate.

The harness SHALL additionally expose the scan as a `scan_inputs` tool accepting a path,
so the agent can re-scan a subtree. A re-scan is informational: it refines what the agent
knows, and the targets of the notes still address the menu the body rendered (see the
data-profile-init spec).

#### Scenario: The briefing carries the menu, not an enumeration

- **GIVEN** an analysis with thousands of staged input files
- **WHEN** the profiler's briefing is assembled
- **THEN** it SHALL carry the detected sets with their slots and value samples
- **AND** SHALL NOT carry one line per input file

#### Scenario: A menu past its bound says so

- **GIVEN** a tree producing more sets than the menu bound
- **WHEN** the briefing is assembled
- **THEN** the menu SHALL carry the bounded list plus an aggregate naming how many sets were elided

#### Scenario: A truncated walk says so before anything else

- **GIVEN** a tree larger than the walk's file ceiling
- **WHEN** the briefing is assembled
- **THEN** the menu SHALL state that it describes part of the tree
- **AND** the persisted accounting and the rendered orientation SHALL carry the same fact

#### Scenario: A small set is listed member by member

- **GIVEN** a set of a handful of members
- **WHEN** the menu renders it
- **THEN** it SHALL list every member's path rather than one example

#### Scenario: The agent re-scans a subtree

- **WHEN** the agent calls `scan_inputs` with a path beneath the analysis root
- **THEN** it SHALL receive a manifest scoped to that subtree
