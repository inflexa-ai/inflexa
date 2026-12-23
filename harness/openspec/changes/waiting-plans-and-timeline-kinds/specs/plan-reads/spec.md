## ADDED Requirements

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
