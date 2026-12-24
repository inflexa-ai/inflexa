# plan-reads Specification

## Purpose

The reads of a stored plan: the plan with its lineage, the run ids of a plan, the graph of its steps, and its `data-plan` card. A host draws a plan and its replacement with no replay of a stream.

## Requirements

### Requirement: The plan store reads one plan with its lineage

The harness MUST give a read of one stored plan by its plan id, scoped to one analysis. The read MUST give these fields:

- the plan id
- the stored plan document, as the store holds it
- the parent plan id, or `null` for a plan with no parent
- `supersededBy`: the id of the newest plan of the same analysis that names this plan as its parent, or `null` when no plan names it
- the creation time of the plan

The newest plan is the plan with the latest creation time. Equal creation times MUST order by the plan id, highest first. A plan of a different analysis MUST NOT count for `supersededBy`.

The read MUST give `null` for an unknown plan id and for a plan of a different analysis. Absence is not an error. The read MUST send one statement.

#### Scenario: A revised plan names the newer plan

- **GIVEN** plan `pln-0000000a` of analysis `a1`, and plan `pln-0000000b` of `a1` whose parent is `pln-0000000a`
- **WHEN** a host reads `pln-0000000a` under `a1`
- **THEN** `supersededBy` is `pln-0000000b`, and the parent is `null`

#### Scenario: The newest of two revisions wins

- **GIVEN** plan `pln-0000000a`, and two plans whose parent is `pln-0000000a`, made at different times
- **WHEN** a host reads `pln-0000000a`
- **THEN** `supersededBy` is the plan with the later creation time

#### Scenario: The revision gives its parent

- **WHEN** a host reads `pln-0000000b`, whose parent is `pln-0000000a`
- **THEN** the parent is `pln-0000000a`, and `supersededBy` is `null`

#### Scenario: A plan of a different analysis

- **WHEN** a host reads a plan of analysis `a2` under analysis `a1`
- **THEN** the read gives `null`

### Requirement: The run store gives the run ids of one plan

The harness MUST give a read of the run ids of one plan of one analysis. The ids MUST be in the order of the start time, newest first, and the run id MUST break a tie, highest first. The caller MUST give a limit, and the read MUST give at most that count of ids. A plan with no run MUST give an empty list. The read MUST send one statement.

#### Scenario: The runs of a plan, newest first

- **GIVEN** plan `p1` with runs `r1` and `r2`, where `r2` started later, and a run `r3` of a different plan
- **WHEN** a host reads the run ids of `p1` with the limit 10
- **THEN** the read gives `r2`, then `r1`

#### Scenario: The limit bounds the ids

- **GIVEN** plan `p1` with three runs
- **WHEN** a host reads the run ids of `p1` with the limit 2
- **THEN** the read gives the two newest run ids

### Requirement: The plan store gives a page of the plans of an analysis

The harness MUST give a paged read of the plans of one analysis. The read takes a `Querier`, an analysis id, a limit, and an offset. It MUST give the entries of one page and `total`. `total` is the exact count of the plans of the analysis.

Each entry MUST carry these fields:

- `planId`, the plan id
- `createdAt`, the creation time of the plan, as the store holds it
- `title`, the `title` of the stored plan document when it is a string, else `null`. The read gives the string as the document holds it.
- `parentPlanId`, the parent plan id, or `null` for a plan with no parent
- `supersededBy`, by the rule of the lineage read of one plan
- `newestRunId`, the id of the newest run of the plan, or `null` for a plan with no run. The newest run is the first run of the order of the run id read of a plan.

The entries MUST be in the order of the creation time, newest first. Equal creation times MUST order by the plan id, highest first. The read MUST give at most `limit` entries, from the position `offset` of the order.

A plan of a different analysis MUST NOT be an entry, and it MUST NOT count in `total`. A plan or a run of a different analysis MUST NOT count for `supersededBy` or for `newestRunId`. A plan whose document does not parse is an entry.

The read MUST send at most two statements, whatever the limit and the count of the plans. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: The newest plan comes first

- **GIVEN** plan `pln-0000000a` of analysis `a1`, and plan `pln-0000000b` of `a1` that revised it later
- **WHEN** a host reads the page of `a1` with a limit of 10 and an offset of 0
- **THEN** the entries are `pln-0000000b`, then `pln-0000000a`, and `total` is 2
- **AND** `pln-0000000a` has `supersededBy` `pln-0000000b`, and `pln-0000000b` has `parentPlanId` `pln-0000000a`

#### Scenario: Equal creation times order by the plan id

- **GIVEN** plans `pln-0000000a` and `pln-0000000b` of `a1` with the same creation time
- **WHEN** a host reads the page of `a1`
- **THEN** `pln-0000000b` comes first

#### Scenario: The newest run of each plan

- **GIVEN** plan `p1` with runs `r1` and `r2`, where `r2` started later, and plan `p2` with no run
- **WHEN** a host reads the page of the analysis
- **THEN** `p1` has `newestRunId` `r2`, and `p2` has `newestRunId` `null`

#### Scenario: The title of a plan

- **GIVEN** a plan whose document has the title `Liver DE`, and a plan whose document has no title
- **WHEN** a host reads the page of the analysis
- **THEN** the first plan has the title `Liver DE`, and the second plan has the title `null`

#### Scenario: The pages of the plans

- **GIVEN** three plans of `a1`, made at different times
- **WHEN** a host reads the page of `a1` with a limit of 2 and an offset of 2
- **THEN** it gives one entry, the oldest plan, and `total` is 3
- **AND** a read with an offset of 4 gives no entry, and `total` is 3

#### Scenario: The plans of a different analysis stay out

- **GIVEN** plan `p1` of `a1`, and plan `p2` of `a2`
- **WHEN** a host reads the page of `a1`
- **THEN** it gives only `p1`, and `total` is 1

#### Scenario: The statement count does not grow with the page

- **WHEN** a host reads the page with a limit of 1, and again with a limit of 200
- **THEN** each read sends the same count of statements, and the count is at most 2

### Requirement: An index serves each read by the parent of a plan and each read of the runs of a plan

A migration MUST index `cortex_plans` by `parent_plan_id`. Thus the `supersededBy` read uses the index. The check of the parent key, when a plan row goes away, also uses it. The same migration MUST index `cortex_runs` by the analysis id, the plan id, the start time newest first, and the run id. Thus the read of the run ids of a plan reads only the runs of that plan.

#### Scenario: A migrated database has the two indexes

- **WHEN** `initCortexState(pool)` runs against an empty database
- **THEN** an index of `cortex_plans` covers `parent_plan_id`
- **AND** an index of `cortex_runs` covers `analysis_id`, `plan_id`, and `started_at`
- **AND** `cortex_migration` records the new migration

### Requirement: The graph of a stored plan gives each step with its agent, its dependencies, and its level

The harness MUST give a pure function that takes a stored plan document and gives its graph. The graph MUST hold one entry for each step of the plan, in the order of the plan. Each entry MUST hold these fields:

- `id`, the step id
- `name`, the step name
- `agent`, the agent of the step, or `"unknown"` when the step names no agent
- `dependsOn`, the step ids that the step depends on
- `level`: 0 for a step with no dependency, else one more than the highest level of its dependencies

The `agent` fallback and the `level` MUST equal those of the `data-dag-state` part of a run of the same plan. The function MUST give `null` when the document fails the stored plan schema. A stored plan with an empty step list MUST give an empty graph. A document whose steps have a duplicate id, a missing dependency, or a cycle MUST also give `null`. The function MUST NOT throw.

#### Scenario: The levels of a diamond plan

- **GIVEN** a plan with `T1S1`, `T1S2` and `T2S1` that depend on `T1S1`, and `T1S3` that depends on `T1S2` and `T2S1`
- **WHEN** the function reads the plan
- **THEN** the levels are 0, 1, 1, and 2, in the order of the plan

#### Scenario: A step with no agent

- **GIVEN** a stored plan whose step names no agent
- **WHEN** the function reads the plan
- **THEN** the entry of that step has the agent `"unknown"`

#### Scenario: A plan with a cycle

- **GIVEN** a stored plan where `T1S1` depends on `T1S2` and `T1S2` depends on `T1S1`
- **WHEN** the function reads the plan
- **THEN** the function gives `null`

#### Scenario: A document that is not a plan

- **WHEN** the function reads a document with no `steps` field
- **THEN** the function gives `null`

#### Scenario: A plan with no step

- **WHEN** the function reads a stored plan whose step list is empty
- **THEN** the function gives an empty graph

### Requirement: The data-plan card names the parent of a revised plan

The `data-plan` part MUST have the optional field `parentPlanId`, with the plan id shape `pln-<8hex>`. The schema of the part MUST keep the field, thus the receipt check and the stored card hold it.

The plan card builder MUST set `parentPlanId` when the stored plan has a parent. It MUST omit the field when the plan has no parent. The stored card freezes the field, thus a reload shows the parent that the card showed.

#### Scenario: The card of a revision

- **GIVEN** plan `pln-0000000b`, whose parent is `pln-0000000a`
- **WHEN** `show_plan` shows `pln-0000000b`
- **THEN** the `data-plan` part has `parentPlanId` `pln-0000000a`
- **AND** the stored card of the turn has the same `parentPlanId`

#### Scenario: The card of a first plan

- **WHEN** `show_plan` shows a plan with no parent
- **THEN** the `data-plan` part has no `parentPlanId` key

### Requirement: A stored plan record gives its data-plan part

The harness MUST give a pure function that takes a stored plan record and gives its `data-plan` part. The part MUST hold the card that the plan card builder gives for the same plan, with its `type`. The title is the title of the plan, with no title override of `show_plan`. The part schema MUST accept it, and the part MUST hold only the fields that the schema keeps. The function MUST give `null` when the plan document does not parse, or when the part schema refuses the part.

#### Scenario: The part of a stored revision

- **GIVEN** the record of plan `pln-0000000b`, whose parent is `pln-0000000a`
- **WHEN** the function reads the record
- **THEN** the part has the type `data-plan`, the plan id, the steps, and `parentPlanId` `pln-0000000a`

#### Scenario: A plan that does not parse

- **GIVEN** a record whose document fails the stored plan schema
- **WHEN** the function reads the record
- **THEN** the function gives `null`

### Requirement: The package root exports the plan reads

The package root MUST export these names and the types of their values:

- the lineage read of a plan
- the run id read of a plan
- the page read of the plans of an analysis, with the types of its page and its entry
- the graph function
- the part function

Thus an embedder reads a plan with no deep import.

#### Scenario: An embedder reads a plan from the root

- **WHEN** an embedder imports the lineage read and the graph function from `@inflexa-ai/harness`
- **THEN** the imports resolve, with the types of their values

#### Scenario: An embedder lists the plans from the root

- **WHEN** an embedder imports the page read of the plans and its types from `@inflexa-ai/harness`
- **THEN** the imports resolve, with the types of their values

### Requirement: The data-plan card carries the claim views of the plan

The `data-plan` part MUST have the optional field `claims`. It holds the view of each claim that a step of the plan cites: the id, the snapshot digest, the title, the statement, the strength, and the sources. A source MUST hold its DOI, its PubMed id, or its url, with its title and its year. The part schema MUST drop each other key of a stored view. The plan card builder MUST copy the views of the stored plan with the keys of the part schema. It MUST omit the field when the plan keeps no view. The type of a plan step of the part MUST also name its `grounding`. The `grounding` of a step of the part MUST keep the settings and the departures of the stored step.

#### Scenario: A stored plan with a claim view

- **GIVEN** a stored plan that keeps the view of `R-0028@d560`, with its rule, its severity, its license, and the direction of each source
- **WHEN** the plan card builder builds the card
- **THEN** the card holds the view with its id, snapshot, title, statement, strength, and sources
- **AND** the card holds no rule, no severity, no license, and no direction
- **AND** the `data-plan` part of the stored record holds the same views

#### Scenario: A stored plan with no claim view

- **WHEN** the plan card builder builds the card of a plan that keeps no view
- **THEN** the card has no `claims` key

#### Scenario: A stored step with a departure

- **GIVEN** a stored plan whose step holds the setting `n_top_genes_pca = 500` and a departure from `R-0001@e7d0` that gives 364
- **WHEN** the plan card builder builds the `data-plan` part
- **THEN** the grounding of the step in the part holds the setting and the departure

### Requirement: The data-plan card names the kind of each step

Each step of the `data-plan` part MUST have the optional field `kind`, `template` or `open`. The plan card builder MUST set it on each step. A step is a template step only when the stored step has the kind `template`. A step that names a template in its grounding with no such kind is an open step. A card that the store kept before the field has no `kind`, and the part schema MUST accept it.

#### Scenario: A template step and an open step with a template

- **GIVEN** a stored plan whose step `T1S1` has the kind `template`, and whose step `T1S2` names a template with no kind
- **WHEN** the plan card builder builds the `data-plan` part
- **THEN** `T1S1` has the kind `template`, and `T1S2` has the kind `open`

### Requirement: read_plan gives the text of a stored plan to the model

The conversation agent MUST hold a `read_plan` tool that reads a stored plan of the analysis of the session by its plan id. The input MUST be `{ planId, stepId? }`. The tool MUST show nothing to the user, because `show_plan` shows the card of a stored plan.

With no step id, the result MUST hold the outline of the plan: the title, the narrative, and for each step the id, the name, the kind, the agent, the question, and the dependencies. The outline of a grounded step MUST also give the grounding status, the template, the claim ids, and the departures. The outline MUST NOT hold the context, the criteria, the packages, or the settings of a step.

With a step id, the result MUST hold that step in full, with its settings. It MUST also hold the claim views of the stored plan that the step cites at the snapshot digest of its grounding. A step id that the plan does not hold MUST give `{ found: false, reason: "step_not_found" }`.

The result MUST name the parent plan of a revision, and the newest plan that names this plan as its parent. An absent plan and a stored plan that does not parse MUST give `plan_not_found` as data, and no error. The tool MUST take the result cap of the loop.

#### Scenario: The outline of a plan

- **GIVEN** a stored plan whose steps hold `grounding.settings` and cite claims
- **WHEN** `read_plan` reads the plan with no step id
- **THEN** the result holds the outline of each step, with its kind and its grounding status, template, claim ids, and departures
- **AND** the result holds no `grounding.settings`

#### Scenario: A named step in full

- **GIVEN** a stored plan with the steps `T1S1` and `T1S2`, and the claim views of the plan
- **WHEN** `read_plan` reads the plan with the step id `T1S2`
- **THEN** the result holds the step `T1S2` in full, with its `grounding.settings`
- **AND** the result holds the claim views that `T1S2` cites, and no other view

#### Scenario: An unknown step

- **WHEN** `read_plan` reads a stored plan with the step id `T9S9`, which the plan does not hold
- **THEN** the result is `{ found: false, reason: "step_not_found" }`

#### Scenario: A plan of another analysis is not found

- **WHEN** `read_plan` reads a plan id that the analysis of the session does not hold
- **THEN** the result is `{ found: false, reason: "plan_not_found" }`

### Requirement: A stored plan names its chat

A stored plan MUST keep the id of the thread in which a person can approve it, or no thread. The planner MUST write the thread of the session that asked for the plan, not the thread of the planner. The plan of an ad hoc run MUST name no thread. A versioned migration MUST add the value, and a plan that the migration finds MUST keep none. A second write of a plan id MUST NOT change the thread.

#### Scenario: A planner instance writes the thread of the chat

- **GIVEN** a chat in thread `t1` that starts a planner
- **WHEN** the planner submits a plan
- **THEN** the stored plan names `t1`

#### Scenario: An ad hoc run writes no thread

- **WHEN** a chat starts an ad hoc run
- **THEN** the stored plan names no thread

### Requirement: The plan store gives the waiting plans of a person

The harness MUST export `queryWaitingPlans`, which takes a list of analysis ids and the user id of a person. A plan MUST be in the answer only when each of these conditions is true:

- its analysis is in the list
- its thread is live and belongs to the person
- no run of any status names the plan
- no plan of the same analysis names the plan as its parent
- its chat is not silent
- it is no ad hoc plan

A message after the plan MUST NOT end the wait. The access to the analyses stays with the host.

#### Scenario: A plan with no run waits

- **GIVEN** a plan of the chat of `u1` with no run, and a later message in that chat
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is in the answer

#### Scenario: A run ends the wait

- **GIVEN** a plan whose only run failed
- **WHEN** a host reads the waiting plans
- **THEN** the plan is not in the answer

#### Scenario: A newer plan replaces the plan

- **GIVEN** plan `pln-0000000a`, and plan `pln-0000000b` whose parent is `pln-0000000a`
- **WHEN** a host reads the waiting plans
- **THEN** only `pln-0000000b` is in the answer

#### Scenario: The plan of a different person

- **GIVEN** a plan of the chat of `u2`
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is not in the answer

#### Scenario: A plan with no chat, and a plan of an archived chat

- **GIVEN** a plan with no thread, and a plan whose thread is archived
- **WHEN** a host reads the waiting plans
- **THEN** neither is in the answer

#### Scenario: An ad hoc plan does not wait

- **GIVEN** an ad hoc plan of a chat of `u1`, whose launch failed
- **WHEN** a host reads the waiting plans of `u1`
- **THEN** the plan is not in the answer

### Requirement: A silent chat hides its waiting plans

A chat MUST count as silent when its newest message is 14 days old or older. For a chat with no message, the age of the plan MUST count. The end of the 14 days MUST come from the clock of the database.

#### Scenario: A silent chat hides its plan

- **GIVEN** a plan whose chat had its newest message 15 days ago, and an older plan whose chat had its newest message yesterday
- **WHEN** a host reads the waiting plans
- **THEN** only the second plan is in the answer

#### Scenario: A new message shows the plan again

- **GIVEN** a plan that a silent chat hid
- **WHEN** a person writes in that chat, and a host reads the waiting plans
- **THEN** the plan is in the answer

### Requirement: Each waiting plan names its chat

Each entry of the waiting plans MUST carry `planId`, `analysisId`, `threadId`, `createdAt` in ISO 8601, and the trimmed `title` of the plan or `null`.

#### Scenario: The fields of a waiting plan

- **GIVEN** a plan with the title ` Liver DE ` in a chat
- **WHEN** a host reads the waiting plans
- **THEN** the entry has the title `Liver DE`, the thread of the chat, and the creation time of the plan

### Requirement: The waiting plans come in pages

`queryWaitingPlans` MUST take a limit and an optional cursor, and it MUST give `{ plans, nextCursor }`. The entries MUST be in the order of the creation time and then of the plan id, both descending. The limit MUST clamp to 1 to 200. A read with `nextCursor` MUST continue after the last entry, and `nextCursor` MUST be `null` on the last page.

#### Scenario: The pages hold each plan one time

- **GIVEN** three waiting plans in two analyses, two of them with the same creation time
- **WHEN** a host reads pages of one entry with the cursor of the page before
- **THEN** the pages hold the three plans, the newest first, and the last page has the cursor `null`

### Requirement: The read of the waiting plans sends one statement

`queryWaitingPlans` MUST send one statement for each length of the list, and none for an empty list. A cursor that no page gave MUST give the error `invalid_cursor` and send no statement. A failed query MUST ride the error channel as a `DbError`.

#### Scenario: A bad cursor of the waiting plans

- **WHEN** a host reads with a cursor that no page gave
- **THEN** the result is the error `invalid_cursor`, and the database receives no statement

#### Scenario: An empty list of analyses

- **WHEN** a host reads the waiting plans of an empty list
- **THEN** the result is an empty page, and the database receives no statement

### Requirement: A plan is a draft of its chat until a run names it

A read of a plan for a person MUST give the plan only when one of these conditions is true:

- the plan has no stored chat
- the chat of the plan is a chat of the same analysis, and it belongs to the person
- a run of the analysis names the plan

Each other read for a person MUST give the answer of an unknown plan. Each read MUST name its viewer: a person, or the system, which sees each plan.

#### Scenario: The person of the chat sees the draft

- **GIVEN** a plan of a chat of `u1` that no run names
- **WHEN** `u1` reads it from a different chat of the same analysis
- **THEN** the read gives the plan

#### Scenario: A plan with no stored chat

- **GIVEN** a plan with no stored chat that no run names
- **WHEN** `u2` reads it
- **THEN** the read gives the plan

### Requirement: Each act on a plan by its id reads it for a person

`read_plan`, `show_plan`, `execute_analysis`, the launch, the approval, and the retry MUST read the plan for the person of their session.

#### Scenario: A second person does not see a draft

- **GIVEN** a plan of a chat of `u1` that no run names
- **WHEN** `u2` reads it, shows it, starts it, or approves it by its id
- **THEN** each answer is the one of an unknown plan, and no run starts

#### Scenario: Each person sees a plan that ran

- **GIVEN** a plan of a chat of `u1` that a run names
- **WHEN** `u2` reads it or starts it
- **THEN** the read gives the plan, and the start gives a run

### Requirement: A read names no plan that the person does not see

`supersededBy` of a read for a person MUST count only a revision that the person sees. `parentPlanId` of a read for a person MUST be `null` when the person does not see the parent.

#### Scenario: A hidden revision does not replace a plan

- **GIVEN** a plan that a run names, and a revision of it in a chat of `u1` that no run names
- **WHEN** `u2` reads the plan
- **THEN** `supersededBy` is `null`
- **AND** for `u1` it is the id of the revision

#### Scenario: A hidden parent has no name

- **GIVEN** a draft of a chat of `u1`, and a revision of it that a run names
- **WHEN** `u2` reads the revision
- **THEN** `parentPlanId` is `null`

### Requirement: An ad hoc plan belongs to the chat of its call

An ad hoc plan MUST store the chat of its call. Thus a launch that fails leaves a draft of that chat. An ad hoc call MUST read its stored plan for the person of the call. A call MUST start no run when its plan id is the id of a draft of another person.

#### Scenario: The ad hoc plan of a failed launch

- **GIVEN** an ad hoc plan of a chat of `u1` whose launch the authorizer refused
- **WHEN** `u2` reads it
- **THEN** the read gives the answer of an unknown plan

#### Scenario: Two calls give one plan id

- **GIVEN** the ad hoc draft of a chat of `u1`
- **WHEN** an ad hoc call of `u2` gives the same plan id
- **THEN** the call fails, and no run starts
